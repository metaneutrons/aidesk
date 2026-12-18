import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { db, sqlClient } from "../src/server/db";
import {
  attachments,
  audit,
  erasureJournal,
  jobs,
  messages,
  operatorDrafts,
  projects,
  tickets,
  user,
  workspaceSettings,
} from "../src/server/db/schema";
import { getTicket, getTrashedTicket } from "../src/server/operations";
import { handle } from "../src/server/api/router";
import { listTickets, searchTickets } from "../src/server/ticket-queries";
import {
  emptyTrash,
  getProjectTrashPolicy,
  getTrashPolicy,
  listTrash,
  moveTicketToTrash,
  purgeTrashedTicket,
  restoreTrashedTicket,
  scanTrash,
  setProjectTrashPolicy,
  setTrashPolicy,
  useTrashPolicyKey,
} from "../src/server/trash";
import { deleteObjects, getObject, initializeStorage, putObject } from "../src/server/storage";
import type { Principal } from "../src/domain/permissions";
import { beginMailHandoff } from "../src/worker/claim";
import { lockOperatorDrafts, syncOperatorDrafts } from "../src/server/operator-drafts";

const run = randomUUID().slice(0, 8);
const projectId = randomUUID();
const otherProjectId = randomUUID();
const testProjects = [projectId, otherProjectId];
const day = 86_400_000;
const policyKey = `ticket-trash-test-${run}`;
const objectKeys = new Set<string>();
const reader: Principal = {
  id: `trash-reader-${run}`,
  kind: "human",
  active: true,
  owner: false,
  grants: [{ projectId, actions: ["project.read", "ticket.read"] }],
};
const operator: Principal = {
  ...reader,
  id: `trash-operator-${run}`,
  grants: [{ projectId, actions: ["project.read", "ticket.read", "data.erase"] }],
};
const owner: Principal = {
  id: `trash-owner-${run}`,
  kind: "human",
  active: true,
  owner: true,
  grants: [],
};

async function freshTicket(values: Partial<typeof tickets.$inferInsert> = {}) {
  const [ticket] = await db()
    .insert(tickets)
    .values({
      projectId,
      subject: "Keep me hidden",
      requesterEmail: "alex@example.test",
      requesterName: "Alex",
      language: "en",
      ...values,
    })
    .returning();
  if (!ticket) throw new Error("ticket_not_created");
  return ticket;
}

async function attach(ticketId: string, key: string) {
  const [message] = await db()
    .insert(messages)
    .values({
      ticketId,
      authorType: "customer",
      authorName: "Alex",
      markdown: "Question",
    })
    .returning({ id: messages.id });
  if (!message) throw new Error("message_not_created");
  await db().insert(attachments).values({
    messageId: message.id,
    projectId,
    position: 0,
    filename: "shared.txt",
    contentType: "text/plain",
    size: 6,
    checksum: "shared",
    objectKey: key,
  });
}

beforeAll(async () => {
  useTrashPolicyKey(policyKey);
  await migrate(db(), { migrationsFolder: "drizzle" });
  await initializeStorage();
  await db()
    .insert(projects)
    .values([
      { id: projectId, name: "Trash", slug: `trash-${run}` },
      { id: otherProjectId, name: "Other trash", slug: `trash-other-${run}` },
    ]);
  await db()
    .insert(user)
    .values({
      id: reader.id,
      name: "Trash reader",
      email: `${reader.id}@example.test`,
      emailVerified: true,
    });
});

afterAll(async () => {
  await db().delete(jobs).where(inArray(jobs.projectId, testProjects));
  await db().delete(audit).where(inArray(audit.projectId, testProjects));
  await db().delete(erasureJournal).where(inArray(erasureJournal.projectId, testProjects));
  await db().delete(operatorDrafts).where(inArray(operatorDrafts.projectId, testProjects));
  await db().delete(tickets).where(inArray(tickets.projectId, testProjects));
  await db().delete(workspaceSettings).where(eq(workspaceSettings.key, policyKey));
  await db().delete(projects).where(inArray(projects.id, testProjects));
  await db().delete(user).where(eq(user.id, reader.id));
  await deleteObjects([...objectKeys]);
  await sqlClient().end();
});

describe("ticket trash lifecycle", () => {
  it("hides a trashed ticket and restores its status, junk marker and reminder", async () => {
    const remindAt = new Date(Date.now() + 3_600_000);
    const ticket = await freshTicket({
      status: "waiting",
      remindAt,
    });
    const found = await searchTickets(reader, "hidden", [projectId]);
    expect(found.map(({ id }) => id)).toContain(ticket.id);
    const beforeRevision = ticket.revision;
    await db()
      .insert(messages)
      .values({
        ticketId: ticket.id,
        authorType: "customer",
        authorName: "Alex",
        markdown: "Synthetic protected message",
      });
    await expect(getTrashedTicket(reader, ticket.id)).rejects.toMatchObject({ code: "not_found" });

    expect(await moveTicketToTrash(operator, ticket.id)).toEqual({ trashed: true });
    expect(await listTickets(reader, [projectId])).toEqual([]);
    expect(await searchTickets(reader, "hidden", [projectId])).toEqual([]);
    await expect(getTicket(reader, ticket.id)).rejects.toMatchObject({ code: "not_found" });
    const paired = { ...reader, deviceId: randomUUID() };
    const nativeRequest = new Request(`http://localhost:3000/api/v1/trash/${ticket.id}`, {
      headers: { "X-AIdesk-Protocol": "1" },
    });
    const protectedDetail = await handle(nativeRequest, paired);
    expect(protectedDetail.status).toBe(200);
    expect(await protectedDetail.json()).toMatchObject({
      ticket: { id: ticket.id },
      messages: [{ markdown: "Synthetic protected message", hasOriginal: false }],
      actions: ["ticket.read"],
      aiWork: null,
      sender: null,
      recipients: [],
    });
    const operatorDetail = await getTrashedTicket(
      {
        ...operator,
        grants: [{ projectId, actions: ["ticket.read", "ticket.reply", "data.erase"] }],
      },
      ticket.id,
    );
    expect(operatorDetail.actions).toEqual(["ticket.read", "data.erase"]);
    await expect(getTrashedTicket({ ...reader, grants: [] }, ticket.id)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(getTrashedTicket({ ...reader, kind: "agent" }, ticket.id)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(getTrashedTicket({ ...reader, active: false }, ticket.id)).rejects.toMatchObject({
      code: "forbidden",
    });

    expect(await listTrash(reader, [projectId])).toMatchObject([
      {
        id: ticket.id,
        projectId,
        number: ticket.number,
        subject: ticket.subject,
        canErase: false,
      },
    ]);
    const [trashed] = await db().select().from(tickets).where(eq(tickets.id, ticket.id));
    expect(trashed).toMatchObject({
      status: "waiting",
      junkAt: null,
      junkReason: null,
      remindAt,
      revision: beforeRevision + 1,
    });
    expect(trashed?.trashedAt).toBeInstanceOf(Date);
    await expect(moveTicketToTrash(reader, ticket.id)).rejects.toMatchObject({ code: "not_found" });

    expect(await restoreTrashedTicket(operator, ticket.id)).toEqual({ restored: true });
    await expect(getTrashedTicket(reader, ticket.id)).rejects.toMatchObject({ code: "not_found" });
    const junkAt = new Date(Date.now() - 3_600_000);
    await db()
      .update(tickets)
      .set({ junkAt, junkReason: "operator" })
      .where(eq(tickets.id, ticket.id));
    await moveTicketToTrash(operator, ticket.id);
    const [trashedAgain] = await db().select().from(tickets).where(eq(tickets.id, ticket.id));
    expect(trashedAgain).toMatchObject({
      status: "waiting",
      junkAt,
      junkReason: "operator",
      remindAt,
      revision: beforeRevision + 2,
    });
    expect(trashedAgain?.trashedAt).toBeInstanceOf(Date);
    expect(await restoreTrashedTicket(operator, ticket.id)).toEqual({ restored: true });
    const [restored] = await db().select().from(tickets).where(eq(tickets.id, ticket.id));
    expect(restored).toMatchObject({
      status: "waiting",
      junkAt,
      junkReason: "operator",
      remindAt,
      trashedAt: null,
      revision: beforeRevision + 2,
    });
    expect(await listTrash(reader, [projectId])).toEqual([]);
  });

  it("rejects stale purge confirmations after a restore and re-trash", async () => {
    const ticket = await freshTicket({ status: "resolved", resolvedAt: new Date() });
    await moveTicketToTrash(operator, ticket.id);
    const first = (await listTrash(reader, [projectId])).find((entry) => entry.id === ticket.id);
    if (!first) throw new Error("trash_entry_missing");
    await restoreTrashedTicket(operator, ticket.id);
    await moveTicketToTrash(operator, ticket.id);
    const current = (await listTrash(reader, [projectId])).find((entry) => entry.id === ticket.id);
    if (!current) throw new Error("trash_entry_missing_after_restore");
    expect(current.trashedAt).not.toBe(first.trashedAt);
    await expect(purgeTrashedTicket(operator, ticket.id, first.trashedAt)).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("purges only the confirmed trash row, journals it and keeps a shared object", async () => {
    const ticket = await freshTicket();
    const shared = await freshTicket({ subject: "Still here" });
    const key = `attachments/${projectId}/${run}-shared.txt`;
    objectKeys.add(key);
    await putObject(key, Buffer.from("shared"), "text/plain");
    await attach(ticket.id, key);
    await attach(shared.id, key);

    await moveTicketToTrash(operator, ticket.id);
    const entry = (await listTrash(reader, [projectId])).find(
      (candidate) => candidate.id === ticket.id,
    );
    if (!entry) throw new Error("trash_entry_missing");
    await expect(purgeTrashedTicket(reader, ticket.id, entry.trashedAt)).rejects.toMatchObject({
      code: "not_found",
    });
    const result = await purgeTrashedTicket(operator, ticket.id, entry.trashedAt);
    expect(result.counts.tickets).toBe(1);
    expect(result.objects.shared).toBe(1);
    await expect(getObject(key)).resolves.toBeTruthy();
    const journal = await db()
      .select()
      .from(erasureJournal)
      .where(and(eq(erasureJournal.projectId, projectId), eq(erasureJournal.kind, "tickets")));
    expect(
      journal.some(
        (row) => Array.isArray(row.entry.ticketIds) && row.entry.ticketIds.includes(ticket.id),
      ),
    ).toBe(true);
    await expect(purgeTrashedTicket(operator, ticket.id, entry.trashedAt)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("empties the trash as listed and keeps what changed or is out of reach", async () => {
    const first = await freshTicket({ subject: "Empty one" });
    const second = await freshTicket({ subject: "Empty two" });
    const moved = await freshTicket({ subject: "Moved again" });
    const foreign = await freshTicket({ projectId: otherProjectId, subject: "Elsewhere" });
    const elsewhere: Principal = {
      ...operator,
      id: `trash-elsewhere-${run}`,
      grants: [
        { projectId: otherProjectId, actions: ["project.read", "ticket.read", "data.erase"] },
      ],
    };
    for (const ticket of [first, second, moved]) await moveTicketToTrash(operator, ticket.id);
    await moveTicketToTrash(elsewhere, foreign.id);
    const listed = [
      ...(await listTrash(operator, [projectId])),
      ...(await listTrash(elsewhere, [otherProjectId])),
    ];
    const entryOf = (ticketId: string) => {
      const entry = listed.find((candidate) => candidate.id === ticketId);
      if (!entry) throw new Error("trash_entry_missing");
      return { ticketId, expectedTrashedAt: entry.trashedAt };
    };
    const entries = [first, second, moved, foreign].map((ticket) => entryOf(ticket.id));
    // Restored and moved to the bin again after the list was read: the listed time no longer matches.
    await restoreTrashedTicket(operator, moved.id);
    await moveTicketToTrash(operator, moved.id);

    await expect(emptyTrash(reader, { entries })).resolves.toEqual({ erased: 0, skipped: 4 });
    await expect(emptyTrash({ ...operator, kind: "agent" }, { entries })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(emptyTrash(operator, { entries: [] })).rejects.toThrow();
    await expect(emptyTrash(operator, { entries })).resolves.toEqual({ erased: 2, skipped: 2 });
    const left = await db()
      .select({ id: tickets.id })
      .from(tickets)
      .where(inArray(tickets.id, [first.id, second.id, moved.id, foreign.id]));
    expect(left.map((row) => row.id).sort()).toEqual([moved.id, foreign.id].sort());
  });

  it("refuses an outbound handoff for a trashed ticket or a stale revision", async () => {
    const makeJob = async (ticketId: string, messageId: string, expectedRevision: number) => {
      const leaseToken = randomUUID();
      const [job] = await db()
        .insert(jobs)
        .values({
          projectId,
          type: "mail.send",
          dedupKey: `trash-mail-${randomUUID()}`,
          status: "running",
          leaseToken,
          leaseUntil: new Date(Date.now() + 60_000),
          payload: { ticketId, messageId, expectedRevision, actorKind: "human" },
        })
        .returning();
      if (!job) throw new Error("mail_job_not_created");
      return { job, leaseToken };
    };
    const trashed = await freshTicket({ trashedAt: new Date() });
    const [trashedMessage] = await db()
      .insert(messages)
      .values({
        ticketId: trashed.id,
        authorType: "human",
        authorName: "Operator",
        markdown: "Answer",
        language: "en",
        deliveryState: "queued",
      })
      .returning({ id: messages.id });
    if (!trashedMessage) throw new Error("message_not_created");
    const trashedJob = await makeJob(trashed.id, trashedMessage.id, trashed.revision);
    await expect(beginMailHandoff(trashedJob.job, trashedJob.leaseToken)).rejects.toThrow(
      "ticket_changed_before_handoff",
    );

    const active = await freshTicket();
    const [activeMessage] = await db()
      .insert(messages)
      .values({
        ticketId: active.id,
        authorType: "human",
        authorName: "Operator",
        markdown: "Answer",
        language: "en",
        deliveryState: "queued",
      })
      .returning({ id: messages.id });
    if (!activeMessage) throw new Error("message_not_created");
    const staleJob = await makeJob(active.id, activeMessage.id, active.revision - 1);
    await expect(beginMailHandoff(staleJob.job, staleJob.leaseToken)).rejects.toThrow(
      "ticket_changed_before_handoff",
    );
  });

  it("serializes restore behind a concurrent draft cursor update", async () => {
    const trashedTicket = await freshTicket();
    const otherTicket = await freshTicket({ subject: "Concurrent draft" });
    const humanEditAt = new Date(Date.now() - 10_000);
    const makeDraft = async (ticketId: string, contentMarkdown: string) => {
      const [draft] = await db()
        .insert(operatorDrafts)
        .values({
          id: randomUUID(),
          operatorId: reader.id,
          projectId,
          ticketId,
          kind: "reply",
          contentMarkdown,
          lastHumanEditAt: humanEditAt,
        })
        .returning();
      if (!draft) throw new Error("operator_draft_not_created");
      return draft;
    };
    const draftToRestore = await makeDraft(trashedTicket.id, "A reply draft");
    const concurrentDraft = await makeDraft(otherTicket.id, "A concurrent edit");
    const before = await syncOperatorDrafts(reader, undefined);
    expect(before.activeIds).toContain(draftToRestore.id);
    expect(before.activeIds).toContain(concurrentDraft.id);
    await moveTicketToTrash(operator, trashedTicket.id);

    let updateStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      updateStarted = resolve;
    });
    let finishUpdate!: () => void;
    const finish = new Promise<void>((resolve) => {
      finishUpdate = resolve;
    });
    const concurrentUpdate = db().transaction(async (tx) => {
      await lockOperatorDrafts(tx, reader.id);
      await tx
        .update(operatorDrafts)
        .set({ change: sql`nextval('operator_draft_change')` })
        .where(eq(operatorDrafts.id, concurrentDraft.id));
      updateStarted();
      await finish;
    });
    await started;

    let restoreFinished = false;
    const restoring = restoreTrashedTicket(operator, trashedTicket.id).then((result) => {
      restoreFinished = true;
      return result;
    });
    let waiting = false;
    const deadline = Date.now() + 3_000;
    try {
      while (!waiting && Date.now() < deadline) {
        const [row] = await db().execute<{ waiting: boolean }>(sql`
          select exists (
            select 1 from pg_locks
            where locktype = 'advisory' and not granted and objsubid = 1
              and classid::bigint = ((hashtextextended(${"operator-drafts:" + reader.id}, 0) >> 32) & 4294967295)
              and objid::bigint = (hashtextextended(${"operator-drafts:" + reader.id}, 0) & 4294967295)
          ) as waiting
        `);
        waiting = row?.waiting === true;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      expect(restoreFinished).toBe(false);
    } finally {
      finishUpdate();
      await Promise.all([concurrentUpdate, restoring]);
    }

    const restored = await syncOperatorDrafts(reader, before.cursor);
    expect(restored.activeIds).toContain(draftToRestore.id);
    expect(restored.changes.map((change) => change.id)).toContain(draftToRestore.id);
    expect(restored.changes.map((change) => change.id)).toContain(concurrentDraft.id);
    const [restoredDraft] = await db()
      .select()
      .from(operatorDrafts)
      .where(eq(operatorDrafts.id, draftToRestore.id));
    const [editedDraft] = await db()
      .select()
      .from(operatorDrafts)
      .where(eq(operatorDrafts.id, concurrentDraft.id));
    expect(restoredDraft).toMatchObject({
      version: draftToRestore.version,
      lastHumanEditAt: humanEditAt,
    });
    expect(editedDraft).toMatchObject({
      version: concurrentDraft.version,
      lastHumanEditAt: humanEditAt,
    });
    expect(restoredDraft?.change).toBeGreaterThan(editedDraft?.change ?? 0);
  });

  it("uses an owner-only installation policy and the worker journals expired trash", async () => {
    expect(await getTrashPolicy(owner)).toEqual({ days: 30 });
    await expect(setTrashPolicy(reader, { days: 1 })).rejects.toMatchObject({ code: "forbidden" });
    expect(await setTrashPolicy(owner, { days: 1 })).toEqual({ days: 1 });
    await expect(setTrashPolicy(owner, { days: 0 })).rejects.toThrow();

    const old = await freshTicket({ trashedAt: new Date(Date.now() - 2 * day) });
    const recent = await freshTicket({ trashedAt: new Date() });
    const result = await scanTrash(new Date(), 100);
    expect(result.purged).toBeGreaterThanOrEqual(1);
    expect(
      await db().select({ id: tickets.id }).from(tickets).where(eq(tickets.id, old.id)),
    ).toEqual([]);
    expect(
      await db().select({ id: tickets.id }).from(tickets).where(eq(tickets.id, recent.id)),
    ).toHaveLength(1);
    const journal = await db()
      .select()
      .from(erasureJournal)
      .where(and(eq(erasureJournal.projectId, projectId), eq(erasureJournal.kind, "tickets")));
    expect(
      journal.some(
        (row) => Array.isArray(row.entry.ticketIds) && row.entry.ticketIds.includes(old.id),
      ),
    ).toBe(true);
  });

  it("inherits the previous default and expires tickets by each project's confirmed policy", async () => {
    const now = new Date();
    await setTrashPolicy(owner, { days: 7 });
    expect(await getProjectTrashPolicy(operator, projectId)).toEqual({ days: 7 });
    await expect(getProjectTrashPolicy(operator, otherProjectId)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      setProjectTrashPolicy(reader, projectId, { days: 1, expectedDays: 7 }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      setProjectTrashPolicy(operator, projectId, { days: 1, expectedDays: 7 }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      setProjectTrashPolicy(operator, projectId, {
        days: 1,
        expectedDays: 30,
        confirmShorten: true,
      }),
    ).rejects.toMatchObject({ code: "stale_version" });
    await expect(
      setProjectTrashPolicy(operator, projectId, {
        days: 1,
        expectedDays: 7,
        confirmShorten: true,
      }),
    ).resolves.toEqual({ days: 1 });

    const trashDate = { trashedAt: new Date(now.getTime() - 3 * day) };
    const expired = await freshTicket(trashDate);
    const retained = await freshTicket({ ...trashDate, projectId: otherProjectId });
    await scanTrash(now);
    const rows = await db()
      .select({ id: tickets.id })
      .from(tickets)
      .where(inArray(tickets.id, [expired.id, retained.id]));
    expect(rows).toEqual([{ id: retained.id }]);
  });
});
