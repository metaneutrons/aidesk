import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Principal } from "../src/domain/permissions";
import { db, sqlClient } from "../src/server/db";
import {
  audit,
  erasureJournal,
  ingress,
  jobs,
  messages,
  operatorDrafts,
  participants,
  projects,
  tickets,
  user,
} from "../src/server/db/schema";
import {
  eraseJunkIngress,
  eraseRequester,
  eraseTicket,
  previewRequesterErasure,
  previewTicketErasure,
} from "../src/server/erasure";
import {
  exportErasureJournal,
  journalErasure,
  journalPrefix,
  readErasureJournal,
} from "../src/server/erasure-journal";
import { reapplyErasures } from "../src/server/erasure-reapply";
import { eraseMessage, previewMessageErasure } from "../src/server/message-erasure";
import { sweepObjects } from "../src/server/object-sweep";
import {
  deleteObjects,
  initializeStorage,
  listObjects,
  objectExists,
  putObject,
} from "../src/server/storage";

const projectId: string = randomUUID();
const goneProjectId: string = randomUUID();
const actorId = randomUUID();
const person: Principal = {
  id: actorId,
  kind: "human",
  active: true,
  owner: false,
  grants: [{ projectId, actions: ["project.read", "ticket.read", "data.erase"] }],
};
const started = new Date(Date.now() - 1000);
const spamObjectKey = `test/erasure-journal/${projectId}/spam.eml`;
const ticketRow = (email: string, subject: string) => ({
  id: randomUUID(),
  projectId,
  subject,
  requesterEmail: email,
  requesterName: "Customer",
});
const restore = (rows: (typeof tickets.$inferInsert)[]) => db().insert(tickets).values(rows);
const exists = async (id: string) =>
  (await db().select({ id: tickets.id }).from(tickets).where(eq(tickets.id, id))).length === 1;
const own = () =>
  readErasureJournal(started).then((entries) =>
    entries.filter((entry) => [projectId, goneProjectId].includes(entry.projectId)),
  );

beforeAll(async () => {
  await initializeStorage();
  await db()
    .insert(user)
    .values({
      id: actorId,
      name: "Journal test operator",
      email: `journal-${projectId}@example.test`,
      emailVerified: true,
    });
  await db()
    .insert(projects)
    .values([
      { id: projectId, slug: `journal-${projectId}`, name: "Journal" },
      { id: goneProjectId, slug: `journal-${goneProjectId}`, name: "Gone" },
    ]);
});

afterAll(async () => {
  const keys: string[] = [];
  for await (const object of listObjects(journalPrefix)) keys.push(object.key);
  const mine = (await own()).map((entry) => entry.id);
  await deleteObjects(keys.filter((key) => mine.some((id) => key.endsWith(`${id}.json`))));
  await deleteObjects([spamObjectKey]);
  await db()
    .delete(jobs)
    .where(inArray(jobs.projectId, [projectId, goneProjectId]));
  await db()
    .delete(ingress)
    .where(inArray(ingress.projectId, [projectId, goneProjectId]));
  await db()
    .delete(operatorDrafts)
    .where(inArray(operatorDrafts.projectId, [projectId, goneProjectId]));
  await db()
    .delete(erasureJournal)
    .where(inArray(erasureJournal.projectId, [projectId, goneProjectId]));
  await db()
    .delete(audit)
    .where(inArray(audit.projectId, [projectId, goneProjectId]));
  await db().delete(audit).where(eq(audit.targetId, goneProjectId));
  for (const id of [projectId, goneProjectId]) {
    const rows = await db()
      .select({ id: tickets.id })
      .from(tickets)
      .where(eq(tickets.projectId, id));
    if (rows.length)
      await db()
        .delete(tickets)
        .where(
          inArray(
            tickets.id,
            rows.map((row) => row.id),
          ),
        );
    await db().delete(projects).where(eq(projects.id, id));
  }
  await db().delete(user).where(eq(user.id, actorId));
  await sqlClient().end();
});

describe("the erasure journal", () => {
  it("writes what a person erased to the storage, without content, and erases it again after a restore", async () => {
    const first = ticketRow("kim@example.test", "First");
    const second = ticketRow("kim@example.test", "Second");
    const other = ticketRow("lee@example.test", "Other");
    await restore([first, second, other]);
    const portalBefore = {
      id: randomUUID(),
      ticketId: other.id,
      email: "kim@example.test",
    };
    const [savedParticipant] = await db().insert(participants).values(portalBefore).returning();
    const draftBefore = {
      id: randomUUID(),
      operatorId: actorId,
      projectId,
      ticketId: null,
      kind: "firstEmail" as const,
      contentMarkdown: "private requester draft",
      subject: "First reply",
      recipientEmail: "kim@example.test",
    };
    const [savedDraft] = await db().insert(operatorDrafts).values(draftBefore).returning();
    const ingressBefore = {
      id: randomUUID(),
      projectId,
      externalKey: `requester:${randomUUID()}`,
      rawObjectKey: `test/erasure-journal/${projectId}/requester.eml`,
      checksum: randomUUID(),
      state: "junk",
      parsed: { from: "kim@example.test", subject: "Requester spam" },
      classification: { reason: "spam" },
    };
    const [savedIngress] = await db().insert(ingress).values(ingressBefore).returning();
    const [savedJob] = await db()
      .insert(jobs)
      .values({
        projectId,
        type: "mail.ingest",
        dedupKey: `requester:${savedIngress!.id}`,
        payload: { ingressId: savedIngress!.id },
      })
      .returning();
    const preview = await previewRequesterErasure(person, projectId, { email: "kim@example.test" });
    await eraseRequester(person, projectId, {
      email: "kim@example.test",
      expected: preview.counts,
    });
    const single = ticketRow("max@example.test", "Single");
    await restore([single]);
    const ticketPreview = await previewTicketErasure(person, single.id);
    await eraseTicket(person, single.id, { expected: ticketPreview.counts });

    const rows = await db()
      .select()
      .from(erasureJournal)
      .where(eq(erasureJournal.projectId, projectId));
    expect(rows.map((row) => row.exportedAt)).not.toContain(null);
    const entries = await own();
    const digest = createHash("sha256").update("kim@example.test").digest("hex");
    expect(entries).toEqual([
      expect.objectContaining({
        kind: "requester",
        scopeVersion: 2,
        requester: digest,
        ingressIds: [savedIngress!.id],
        draftIds: [savedDraft!.id],
        participantIds: [savedParticipant!.id],
      }),
      expect.objectContaining({ kind: "tickets", scopeVersion: 2, ticketIds: [single.id] }),
    ]);
    expect([...(entries[0]?.ticketIds ?? [])].sort()).toEqual([first.id, second.id].sort());
    expect(JSON.stringify(entries)).not.toContain("kim@example.test");
    expect(JSON.stringify(entries)).not.toContain("First");
    expect(JSON.stringify(entries)).not.toContain("private requester draft");

    // A restore brings the exact old rows back. New requester content after the erasure must remain.
    await restore([first, second, single]);
    await db().insert(participants).values(savedParticipant!);
    await db().insert(operatorDrafts).values(savedDraft!);
    await db().insert(ingress).values(savedIngress!);
    await db().insert(jobs).values(savedJob!);
    const lateTicket = ticketRow("kim@example.test", "Late customer request");
    await restore([lateTicket]);
    const lateDraft = await db()
      .insert(operatorDrafts)
      .values({
        id: randomUUID(),
        operatorId: actorId,
        projectId,
        ticketId: null,
        kind: "firstEmail",
        contentMarkdown: "new requester draft",
        subject: "New reply",
        recipientEmail: "kim@example.test",
      })
      .returning({ id: operatorDrafts.id });
    const lateIngress = await db()
      .insert(ingress)
      .values({
        id: randomUUID(),
        projectId,
        externalKey: `requester:late:${randomUUID()}`,
        rawObjectKey: `test/erasure-journal/${projectId}/late.eml`,
        checksum: randomUUID(),
        parsed: { from: "kim@example.test", subject: "New spam" },
      })
      .returning({ id: ingress.id });
    const lateParticipant = await db()
      .insert(participants)
      .values({ ticketId: lateTicket.id, email: "kim@example.test" })
      .returning({ id: participants.id });
    const replayResult = await reapplyErasures({ since: started, projectIds: [projectId] });
    expect(replayResult).toMatchObject({
      tickets: 3,
      ingress: 1,
      drafts: 1,
      portalRecords: 1,
      failed: [],
    });
    for (const id of [first.id, second.id, single.id]) expect(await exists(id)).toBe(false);
    expect(await exists(other.id)).toBe(true);
    expect(
      await db().select().from(participants).where(eq(participants.ticketId, other.id)),
    ).toEqual([]);
    expect(await exists(lateTicket.id)).toBe(true);
    expect(
      await db().select().from(operatorDrafts).where(eq(operatorDrafts.id, lateDraft[0]!.id)),
    ).toHaveLength(1);
    expect(
      await db().select().from(ingress).where(eq(ingress.id, lateIngress[0]!.id)),
    ).toHaveLength(1);
    expect(
      await db().select().from(participants).where(eq(participants.id, lateParticipant[0]!.id)),
    ).toHaveLength(1);
    expect(await reapplyErasures({ since: started, projectIds: [projectId] })).toMatchObject({
      tickets: 0,
    });
    const [reappliedAudit] = await db()
      .select()
      .from(audit)
      .where(eq(audit.action, "erasure.reapply"))
      .then((list) => list.filter((entry) => entry.projectId === projectId));
    expect(reappliedAudit).toMatchObject({ actorId: "system" });
  });

  it("erases a single message again and leaves its ticket", async () => {
    const ticket = ticketRow("ann@example.test", "Kept");
    await restore([ticket]);
    const [kept, erased] = await db()
      .insert(messages)
      .values([
        { ticketId: ticket.id, authorType: "customer", authorName: "Ann", markdown: "Hello" },
        {
          ticketId: ticket.id,
          authorType: "operator",
          authorName: "Op",
          markdown: "Note",
          internal: true,
        },
      ])
      .returning();
    const preview = await previewMessageErasure(person, erased!.id);
    await eraseMessage(person, erased!.id, {
      expected: {
        counts: preview.counts,
        outOfReach: preview.outOfReach,
        pendingReplies: preview.pendingReplies,
      },
    });
    expect((await own()).at(-1)).toMatchObject({
      kind: "message",
      messageId: erased!.id,
      ticketIds: [ticket.id],
    });
    await db()
      .insert(messages)
      .values({ ...erased!, id: erased!.id });
    expect(await reapplyErasures({ since: started, projectIds: [projectId] })).toMatchObject({
      messages: 1,
    });
    const left = await db()
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.ticketId, ticket.id));
    expect(left.map((row) => row.id)).toEqual([kept!.id]);
  });

  it("replays a quarantined ingress by id after a backup restores it and keeps shared objects", async () => {
    const erasedId = randomUUID();
    const sharedId = randomUUID();
    await putObject(spamObjectKey, Buffer.from("quarantined spam"), "message/rfc822");
    const original = {
      id: erasedId,
      projectId,
      externalKey: `spam:${erasedId}`,
      rawObjectKey: spamObjectKey,
      checksum: randomUUID(),
      state: "junk",
      parsed: { from: "advert@example.test", subject: "Offer" },
      classification: { reason: "spam" },
    };
    await db()
      .insert(ingress)
      .values([
        original,
        {
          ...original,
          id: sharedId,
          externalKey: `spam:${sharedId}`,
        },
      ]);
    const [backupRow] = await db().select().from(ingress).where(eq(ingress.id, erasedId));

    expect(await eraseJunkIngress(person, erasedId)).toMatchObject({
      erased: true,
      objects: { removed: 0, shared: 1, failed: 0 },
    });
    expect(await objectExists(spamObjectKey)).toBe(true);
    const [journalRow] = await db()
      .select()
      .from(erasureJournal)
      .where(and(eq(erasureJournal.projectId, projectId), eq(erasureJournal.kind, "junk-ingress")));
    expect(journalRow?.entry).toMatchObject({ scopeVersion: 2, ingressIds: [erasedId] });
    expect(
      (await own()).some(
        (entry) => entry.kind === "junk-ingress" && entry.ingressIds[0] === erasedId,
      ),
    ).toBe(true);

    // Restoring the pre-erasure backup removes the database journal row but brings the ingress back. The exported
    // object in storage remains the authority for replay.
    await db().delete(erasureJournal).where(eq(erasureJournal.id, journalRow!.id));
    await db().insert(ingress).values(backupRow!);
    const replayed = await reapplyErasures({ since: started, projectIds: [projectId] });
    expect(replayed).toMatchObject({ ingress: 1, failed: [] });
    expect(await db().select().from(ingress).where(eq(ingress.id, erasedId))).toEqual([]);
    expect(await db().select().from(ingress).where(eq(ingress.id, sharedId))).toHaveLength(1);
    expect(await objectExists(spamObjectKey)).toBe(true);
    await db().delete(ingress).where(eq(ingress.id, sharedId));
    await deleteObjects([spamObjectKey]);
    expect(await objectExists(spamObjectKey)).toBe(false);
  });

  it("bounds legacy requester digest replay to records created by the original erasure time", async () => {
    const requester = "legacy@example.test";
    const digest = createHash("sha256").update(requester).digest("hex");
    const erasedAt = new Date(Date.now() - 500);
    const older = new Date(erasedAt.getTime() - 10_000);
    const newer = new Date(erasedAt.getTime() + 10_000);
    const beforeTicket = ticketRow("unrelated@example.test", "Before");
    const afterTicket = ticketRow("unrelated@example.test", "After");
    await restore([beforeTicket, afterTicket]);
    const oldDraftId = randomUUID();
    const newDraftId = randomUUID();
    const oldIngressId = randomUUID();
    const newIngressId = randomUUID();
    const oldParticipantId = randomUUID();
    const newParticipantId = randomUUID();
    await db()
      .insert(operatorDrafts)
      .values([
        {
          id: oldDraftId,
          operatorId: actorId,
          projectId,
          kind: "firstEmail",
          contentMarkdown: "legacy draft",
          recipientEmail: requester,
          createdAt: older,
        },
        {
          id: newDraftId,
          operatorId: actorId,
          projectId,
          kind: "firstEmail",
          contentMarkdown: "new draft",
          recipientEmail: requester,
          createdAt: newer,
        },
      ]);
    await db()
      .insert(ingress)
      .values([
        {
          id: oldIngressId,
          projectId,
          externalKey: `legacy:${oldIngressId}`,
          rawObjectKey: `test/erasure-journal/${projectId}/legacy-old.eml`,
          checksum: randomUUID(),
          state: "junk",
          parsed: { from: requester, subject: "Old" },
          receivedAt: older,
        },
        {
          id: newIngressId,
          projectId,
          externalKey: `legacy:${newIngressId}`,
          rawObjectKey: `test/erasure-journal/${projectId}/legacy-new.eml`,
          checksum: randomUUID(),
          state: "junk",
          parsed: { from: requester, subject: "New" },
          receivedAt: newer,
        },
      ]);
    await db()
      .insert(participants)
      .values([
        { id: oldParticipantId, ticketId: beforeTicket.id, email: requester, createdAt: older },
        { id: newParticipantId, ticketId: afterTicket.id, email: requester, createdAt: newer },
      ]);

    const entryId = randomUUID();
    const legacyEntry = {
      id: entryId,
      projectId,
      kind: "requester",
      at: erasedAt.toISOString(),
      ticketIds: [],
      requester: digest,
    };
    await putObject(
      `${journalPrefix}${legacyEntry.at}-${entryId}.json`,
      Buffer.from(JSON.stringify(legacyEntry)),
      "application/json",
    );

    const replayResult = await reapplyErasures({ since: started, projectIds: [projectId] });
    expect(replayResult).toMatchObject({ ingress: 1, drafts: 1, portalRecords: 1, failed: [] });
    expect(
      await db().select().from(operatorDrafts).where(eq(operatorDrafts.id, oldDraftId)),
    ).toEqual([]);
    expect(await db().select().from(ingress).where(eq(ingress.id, oldIngressId))).toEqual([]);
    expect(
      await db().select().from(participants).where(eq(participants.id, oldParticipantId)),
    ).toEqual([]);
    expect(
      await db().select().from(operatorDrafts).where(eq(operatorDrafts.id, newDraftId)),
    ).toHaveLength(1);
    expect(await db().select().from(ingress).where(eq(ingress.id, newIngressId))).toHaveLength(1);
    expect(
      await db().select().from(participants).where(eq(participants.id, newParticipantId)),
    ).toHaveLength(1);
  });

  it("deletes a deleted project again", async () => {
    await db()
      .insert(tickets)
      .values({ ...ticketRow("x@example.test", "Gone"), projectId: goneProjectId });
    await db().transaction((tx) => journalErasure(tx, goneProjectId, "project", {}));
    await exportErasureJournal();
    expect(await reapplyErasures({ since: started, projectIds: [goneProjectId] })).toMatchObject({
      projects: 1,
    });
    expect(await db().select().from(projects).where(eq(projects.id, goneProjectId))).toEqual([]);
  });

  it("is kept by the sweep of the storage, which no row names it in", async () => {
    const sweep = await sweepObjects({ prefix: journalPrefix, remove: true, graceMs: 0 });
    expect(sweep.deleted).toBe(0);
    expect(sweep.unreferenced).toEqual([]);
    expect((await own()).length).toBeGreaterThanOrEqual(4);
  });
});
