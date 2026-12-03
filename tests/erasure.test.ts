import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import MailComposer from "nodemailer/lib/mail-composer";
import { db, sqlClient } from "../src/server/db";
import {
  agentRuns,
  agents,
  attachments,
  audit,
  connections,
  ingress,
  issueDrafts,
  jobs,
  messages,
  operatorDrafts,
  participants,
  projectExports,
  projects,
  ticketIssues,
  tickets,
  translations,
  user,
} from "../src/server/db/schema";
import { acceptInbound, processIngress } from "../src/server/inbound";
import {
  eraseRequester,
  eraseJunkIngress,
  eraseTicket,
  removeObjects,
  previewRequesterErasure,
  previewTicketErasure,
} from "../src/server/erasure";
import { getObject, initializeStorage } from "../src/server/storage";
import { erasureCounts, erasureConfirm, requesterQuery } from "../src/domain/erasure";
import { operatorRoles } from "../src/domain/roles";
import { actions, type Action, type Principal } from "../src/domain/permissions";
import { listJunk, moveTicketToJunk, restoreJunkMail } from "../src/server/operations";
import { handle } from "../src/server/api/router";
import { env } from "../src/server/env";
const run = randomUUID().slice(0, 8);
const projectId = randomUUID();
const otherProject = randomUUID();
const eraser = (held: Action[], project = projectId): Principal => ({
  id: `eraser-${run}`,
  kind: "human",
  active: true,
  owner: false,
  grants: [{ projectId: project, actions: held }],
});
const canErase = eraser(["project.read", "ticket.read", "data.erase"]);
const spamManager = eraser(["project.read", "ticket.read", "ticket.junk", "data.erase"]);
const pairedEraser: Principal = { ...canErase, deviceId: `paired-${run}` };
const noErase = eraser(["project.read", "ticket.read", "ticket.reply", "config.read"]);
const outsider = eraser(["data.erase"], otherProject);
const everything = eraser([...operatorRoles.manage]);
let agentId = "";
let connectionId = "";
const draftOperatorId = `erase-operator-${run}`;
const shared = Buffer.from(`shared attachment ${run}`);
const own = (name: string) => Buffer.from(`${name} ${run}`);
async function compose(
  from: string,
  subject: string,
  files: { filename: string; content: Buffer }[],
  headers: Record<string, string> = {},
) {
  return new MailComposer({
    from: `Person <${from}>`,
    to: "support@example.test",
    subject,
    text: "Hello",
    messageId: `<${randomUUID()}@example.test>`,
    headers,
    attachments: files,
  })
    .compile()
    .build();
}
async function arrive(
  from: string,
  subject: string,
  files: { filename: string; content: Buffer }[] = [],
  headers: Record<string, string> = {},
) {
  const { ingressId } = await acceptInbound({
    projectId,
    connectionId: null,
    externalKey: `test:${randomUUID()}`,
    raw: await compose(from, subject, files, headers),
  });
  const outcome = await processIngress(ingressId);
  const [entry] = await db().select().from(ingress).where(eq(ingress.id, ingressId));
  return { ingressId, outcome, ticketId: entry?.ticketId ?? "" };
}
const countOf = async (table: typeof tickets | typeof messages, where: ReturnType<typeof eq>) =>
  (await db().select().from(table).where(where)).length;
const keyOf = async (ticketId: string) => {
  const [message] = await db().select().from(messages).where(eq(messages.ticketId, ticketId));
  const [file] = message
    ? await db().select().from(attachments).where(eq(attachments.messageId, message.id))
    : [];
  return {
    original: message?.rawObjectKey ?? "",
    file: file?.objectKey ?? "",
    messageId: message?.id ?? "",
  };
};
const exists = (key: string) =>
  getObject(key).then(
    () => true,
    () => false,
  );
const clear = async () => {
  await db().delete(jobs).where(eq(jobs.projectId, projectId));
  await db().delete(audit).where(eq(audit.projectId, projectId));
  await db().delete(ingress).where(eq(ingress.projectId, projectId));
  await db().delete(operatorDrafts).where(eq(operatorDrafts.projectId, projectId));
  await db().delete(tickets).where(eq(tickets.projectId, projectId));
  await db().delete(projectExports).where(eq(projectExports.projectId, projectId));
};
beforeAll(async () => {
  await migrate(db(), { migrationsFolder: "drizzle" });
  await initializeStorage();
  await db()
    .insert(projects)
    .values([
      { id: projectId, name: "Erasure", slug: `erase-${run}` },
      { id: otherProject, name: "Other", slug: `erase-other-${run}` },
    ]);
  await db()
    .insert(user)
    .values({
      id: draftOperatorId,
      name: "Draft operator",
      email: `${draftOperatorId}@example.test`,
      emailVerified: true,
    });
  const [agent] = await db()
    .insert(agents)
    .values({
      name: "Erasing agent",
      projectId,
      actions: ["ticket.read"],
      tokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + 3_600_000),
      managed: true,
    })
    .returning({ id: agents.id });
  agentId = agent?.id ?? "";
  const [connection] = await db()
    .insert(connections)
    .values({
      projectId,
      kind: "github",
      direction: "knowledge",
      name: "Issues",
      config: {},
      status: "ready",
    })
    .returning({ id: connections.id });
  connectionId = connection?.id ?? "";
}, 60_000);
afterAll(async () => {
  await clear();
  await db().delete(agents).where(eq(agents.projectId, projectId));
  await db().delete(connections).where(eq(connections.projectId, projectId));
  await db()
    .delete(projects)
    .where(inArray(projects.id, [projectId, otherProject]));
  await db().delete(user).where(eq(user.id, draftOperatorId));
  await sqlClient().end();
});
describe("who may erase", () => {
  it("is an action that no preset holds", () => {
    expect(actions).toContain("data.erase");
    for (const preset of Object.values(operatorRoles)) expect(preset).not.toContain("data.erase");
    expect(everything.grants[0]?.actions).not.toContain("data.erase");
  });
  it("needs data.erase in the project, and a person", async () => {
    await clear();
    const one = await arrive("kim@example.test", "Mine");
    for (const call of [
      () => previewTicketErasure(noErase, one.ticketId),
      () => previewTicketErasure(outsider, one.ticketId),
      () => previewRequesterErasure(noErase, projectId, { email: "kim@example.test" }),
      () => previewRequesterErasure(outsider, projectId, { email: "kim@example.test" }),
    ])
      await expect(call()).rejects.toMatchObject({ code: "not_found" });
    const counts = (await previewTicketErasure(canErase, one.ticketId)).counts;
    for (const call of [
      () => eraseTicket({ ...canErase, kind: "agent" }, one.ticketId, { expected: counts }),
      () => eraseTicket({ ...canErase, active: false }, one.ticketId, { expected: counts }),
      () =>
        eraseRequester({ ...canErase, kind: "agent" }, projectId, {
          email: "kim@example.test",
          expected: counts,
        }),
    ])
      await expect(call()).rejects.toMatchObject({ code: "forbidden" });
    await expect(eraseTicket(noErase, one.ticketId, { expected: counts })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(previewTicketErasure(canErase, randomUUID())).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await countOf(tickets, eq(tickets.id, one.ticketId))).toBe(1);
  });
  it("reads the confirmation and the address in their form", () => {
    expect(erasureConfirm.safeParse({ expected: { tickets: 1 } }).success).toBe(false);
    expect(requesterQuery.parse({ email: "  Kim@Example.TEST " }).email).toBe("kim@example.test");
    expect(requesterQuery.safeParse({ email: "not an address" }).success).toBe(false);
    expect(erasureCounts.safeParse({ tickets: -1 }).success).toBe(false);
  });
});
describe("erasing a ticket", () => {
  it("removes the rows and the files of the ticket, keeps what another ticket shares, and says what is out of reach", async () => {
    await clear();
    const mine = await arrive("kim@example.test", "Mine", [
      { filename: "own.txt", content: own("own") },
      { filename: "shared.txt", content: shared },
    ]);
    const other = await arrive("lee@example.test", "Other", [
      { filename: "shared.txt", content: shared },
    ]);
    const mineKeys = await keyOf(mine.ticketId);
    const otherKeys = await keyOf(other.ticketId);
    // A translation, a portal record, an issue link, a draft of an issue and a run.
    await db().insert(translations).values({
      messageId: mineKeys.messageId,
      sourceRevision: 1,
      language: "de",
      markdown: "Hallo",
      status: "ready",
    });
    await db().insert(participants).values({ ticketId: mine.ticketId, email: "kim@example.test" });
    await db().insert(ticketIssues).values({
      ticketId: mine.ticketId,
      projectId,
      connectionId,
      repository: "acme/app",
      number: 1,
      url: "https://git.example.test/1",
      title: "Linked",
      linkedBy: "x",
      origin: "created",
    });
    await db()
      .insert(issueDrafts)
      .values({
        ticketId: mine.ticketId,
        projectId,
        connectionId,
        repository: "acme/app",
        title: "Draft",
        body: "b",
        createdBy: "x",
      } as never);
    await db()
      .insert(agentRuns)
      .values({
        projectId,
        ticketId: mine.ticketId,
        agentId,
        revision: 1,
        currentRevision: 1,
        trigger: "message",
        state: "queued",
      } as never);
    // A queued mail and a delivered event of the ticket, and an event of the other ticket.
    await db()
      .insert(jobs)
      .values([
        {
          projectId,
          type: "mail.send",
          dedupKey: `m:${randomUUID()}`,
          payload: { ticketId: mine.ticketId },
        },
        {
          projectId,
          type: "webhook.deliver",
          dedupKey: `w:${randomUUID()}`,
          status: "succeeded",
          payload: { event: { type: "ticket.created", data: { ticketId: mine.ticketId } } },
        },
        {
          projectId,
          type: "webhook.deliver",
          dedupKey: `w:${randomUUID()}`,
          payload: { event: { type: "ticket.created", data: { ticketId: other.ticketId } } },
        },
      ]);
    await db()
      .insert(audit)
      .values([
        {
          projectId,
          actorId: "x",
          action: "ticket.tags",
          targetId: mine.ticketId,
          detail: { tags: ["private"] },
        },
        {
          projectId,
          actorId: "x",
          action: "ticket.tags",
          targetId: other.ticketId,
          detail: { tags: ["kept"] },
        },
      ]);
    await db()
      .insert(projectExports)
      .values({
        projectId,
        projectName: "Erasure",
        digest: "d",
        bytes: 1,
        counts: {},
        objectKey: `exports/${projectId}/${run}.zip`,
        createdBy: "x",
      });
    const files = await db()
      .select()
      .from(attachments)
      .where(eq(attachments.messageId, mineKeys.messageId));
    const ownKey = files.find((file) => file.filename === "own.txt")?.objectKey ?? "";
    const sharedKey = files.find((file) => file.filename === "shared.txt")?.objectKey ?? "";
    expect(ownKey).not.toBe("");
    const preview = await previewTicketErasure(canErase, mine.ticketId);
    expect(preview.counts).toEqual({
      tickets: 1,
      messages: 1,
      attachments: 2,
      originals: 1,
      translations: 1,
      issueLinks: 2,
      portalRecords: 1,
      runs: 1,
      // The queued mail, the delivered event, and the job that read the incoming mail.
      jobs: 3,
      ingress: 1,
    });
    expect(preview.outOfReach).toEqual({ webhookEvents: 1, issuesCreated: 1, exports: 1 });
    expect(preview.tickets.map((entry) => entry.subject)).toEqual(["Mine"]);
    // Nothing happens before the confirmation.
    expect(await countOf(tickets, eq(tickets.id, mine.ticketId))).toBe(1);
    const result = await eraseTicket(canErase, mine.ticketId, { expected: preview.counts });
    expect(result.counts).toEqual(preview.counts);
    expect(result.outOfReach).toEqual(preview.outOfReach);
    expect(result.objects).toMatchObject({ failed: 0 });
    expect(await countOf(tickets, eq(tickets.id, mine.ticketId))).toBe(0);
    expect(await countOf(messages, eq(messages.id, mineKeys.messageId))).toBe(0);
    const byMessage = (table: typeof translations | typeof attachments) =>
      db().select().from(table).where(eq(table.messageId, mineKeys.messageId));
    const byTicket = (
      table: typeof participants | typeof ticketIssues | typeof issueDrafts | typeof agentRuns,
    ) => db().select().from(table).where(eq(table.ticketId, mine.ticketId));
    expect(await byMessage(translations)).toEqual([]);
    expect(await byMessage(attachments)).toEqual([]);
    for (const table of [participants, ticketIssues, issueDrafts, agentRuns] as const)
      expect(await byTicket(table)).toEqual([]);
    expect(await db().select().from(ingress).where(eq(ingress.id, mine.ingressId))).toEqual([]);
    // The files: the original and the own file are gone, the shared file stays for the other ticket.
    expect(await exists(mineKeys.original)).toBe(false);
    expect(await exists(ownKey)).toBe(false);
    expect(await exists(sharedKey)).toBe(true);
    expect(sharedKey).toBe(otherKeys.file);
    expect(result.objects.shared).toBe(1);
    expect(result.objects.removed).toBe(2);
    // The other ticket and its event are untouched; the audit entries of the erased one lost their detail.
    expect(await countOf(tickets, eq(tickets.id, other.ticketId))).toBe(1);
    const remaining = await db().select().from(jobs).where(eq(jobs.projectId, projectId));
    expect(remaining.filter((job) => job.type === "webhook.deliver")).toHaveLength(1);
    expect(remaining.some((job) => job.type === "mail.send")).toBe(false);
    const entries = await db().select().from(audit).where(eq(audit.projectId, projectId));
    expect(entries.find((entry) => entry.targetId === mine.ticketId)?.detail).toEqual({});
    expect(entries.find((entry) => entry.targetId === other.ticketId)?.detail).toEqual({
      tags: ["kept"],
    });
    const made = entries.find((entry) => entry.action === "data.erase");
    expect(made).toMatchObject({
      actorId: canErase.id,
      detail: { scope: "ticket", counts: preview.counts },
    });
  });
  it("is a conflict when the numbers are no longer the ones that were shown, and removes nothing", async () => {
    await clear();
    const one = await arrive("kim@example.test", "Count");
    const preview = await previewTicketErasure(canErase, one.ticketId);
    await db().insert(participants).values({ ticketId: one.ticketId, email: "late@example.test" });
    await expect(
      eraseTicket(canErase, one.ticketId, { expected: preview.counts }),
    ).rejects.toMatchObject({ code: "stale_version", status: 409 });
    expect(await countOf(tickets, eq(tickets.id, one.ticketId))).toBe(1);
    const fresh = await previewTicketErasure(canErase, one.ticketId);
    expect(fresh.counts.portalRecords).toBe(1);
    await eraseTicket(canErase, one.ticketId, { expected: fresh.counts });
    expect(await countOf(tickets, eq(tickets.id, one.ticketId))).toBe(0);
  });
  it("rechecks spam status under the ticket lock and preserves paired-device ticket erasure", async () => {
    await clear();
    const ticket = await arrive("ticket-spam@example.test", "Ticket spam");
    await moveTicketToJunk(spamManager, ticket.ticketId);
    const preview = await previewTicketErasure(canErase, ticket.ticketId);
    let releaseRestore!: () => void;
    let reportLocked!: () => void;
    const restoreGate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    const rowLocked = new Promise<void>((resolve) => {
      reportLocked = resolve;
    });
    const restoring = db().transaction(async (tx) => {
      await tx
        .update(tickets)
        .set({ junkAt: null, junkReason: null })
        .where(eq(tickets.id, ticket.ticketId));
      reportLocked();
      await restoreGate;
    });
    await rowLocked;
    const baseUrl = env().APP_URL;
    const guardedDelete = handle(
      new Request(`${baseUrl}/api/v1/tickets/${ticket.ticketId}/erase`, {
        method: "POST",
        headers: { origin: baseUrl, "content-type": "application/json" },
        body: JSON.stringify({ expected: preview.counts, requireJunk: true }),
      }),
      pairedEraser,
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseRestore();
    await restoring;
    const guardedResponse = await guardedDelete;
    expect(guardedResponse.status).toBe(409);
    expect(await countOf(tickets, eq(tickets.id, ticket.ticketId))).toBe(1);
    const [restored] = await db()
      .select({ junkAt: tickets.junkAt })
      .from(tickets)
      .where(eq(tickets.id, ticket.ticketId));
    expect(restored?.junkAt).toBeNull();

    // Both the preview and an ordinary, unguarded ticket deletion remain available to a paired human device.
    const previewResponse = await handle(
      new Request(`${baseUrl}/api/v1/tickets/${ticket.ticketId}/erasure`),
      pairedEraser,
    );
    expect(previewResponse.status).toBe(200);
    const ordinaryDelete = await handle(
      new Request(`${baseUrl}/api/v1/tickets/${ticket.ticketId}/erase`, {
        method: "POST",
        headers: { origin: baseUrl, "content-type": "application/json" },
        body: JSON.stringify({ expected: preview.counts }),
      }),
      pairedEraser,
    );
    expect(ordinaryDelete.status).toBe(200);
    expect(await countOf(tickets, eq(tickets.id, ticket.ticketId))).toBe(0);
  });
});
describe("erasing one quarantined inbound mail", () => {
  it("marks ticket and mail rows with their individual erase permission", async () => {
    await clear();
    const spamTicket = await arrive("ticket-spam@example.test", "Ticket spam");
    await moveTicketToJunk(spamManager, spamTicket.ticketId);
    const spamMail = await arrive("mail-spam@example.test", "Mail spam", [], {
      "X-Spam-Flag": "YES",
    });
    expect(spamMail.outcome).toBe("junk");
    const rows = await listJunk(canErase, [projectId]);
    expect(
      rows.find((row) => row.kind === "ticket" && row.id === spamTicket.ticketId),
    ).toMatchObject({
      canErase: true,
    });
    expect(rows.find((row) => row.kind === "mail" && row.id === spamMail.ingressId)).toMatchObject({
      canErase: true,
    });
    const baseUrl = env().APP_URL;
    const pairedList = await handle(
      new Request(`${baseUrl}/api/v1/junk?project=${projectId}`),
      pairedEraser,
    );
    expect(pairedList.status).toBe(200);
    const pairedRows = (await pairedList.json()) as {
      kind: string;
      id: string;
      canErase: boolean;
    }[];
    expect(
      pairedRows.find((row) => row.kind === "ticket" && row.id === spamTicket.ticketId),
    ).toMatchObject({
      canErase: true,
    });
    expect(
      pairedRows.find((row) => row.kind === "mail" && row.id === spamMail.ingressId),
    ).toMatchObject({
      canErase: true,
    });
    const withoutErase = await listJunk(noErase, [projectId]);
    expect(
      withoutErase.find((row) => row.kind === "ticket" && row.id === spamTicket.ticketId),
    ).toMatchObject({ canErase: false });
    expect(
      withoutErase.find((row) => row.kind === "mail" && row.id === spamMail.ingressId),
    ).toMatchObject({ canErase: false });
    await db()
      .update(ingress)
      .set({ ticketId: spamTicket.ticketId })
      .where(eq(ingress.id, spamMail.ingressId));
    const linkedRows = await listJunk(canErase, [projectId]);
    expect(
      linkedRows.find((row) => row.kind === "mail" && row.id === spamMail.ingressId),
    ).toMatchObject({
      canErase: false,
    });
    await db().update(ingress).set({ ticketId: null }).where(eq(ingress.id, spamMail.ingressId));
    const ticketPreview = await previewTicketErasure(canErase, spamTicket.ticketId);
    await eraseTicket(canErase, spamTicket.ticketId, { expected: ticketPreview.counts });
    await eraseJunkIngress(canErase, spamMail.ingressId);
  });
  it("allows a paired human with data.erase and safely removes a raw object only after its last reference", async () => {
    await clear();
    const spam = await arrive("mail-spam@example.test", "Offer", [], { "X-Spam-Flag": "YES" });
    expect(spam.outcome).toBe("junk");
    const [entry] = await db().select().from(ingress).where(eq(ingress.id, spam.ingressId));
    expect(entry?.rawObjectKey).toBeTruthy();
    const sharedIngressId = randomUUID();
    await db()
      .insert(ingress)
      .values({
        id: sharedIngressId,
        projectId,
        externalKey: `shared:${run}:${sharedIngressId}`,
        rawObjectKey: entry?.rawObjectKey ?? "",
        checksum: randomUUID(),
        state: "junk",
        parsed: { from: "other@example.test", subject: "Same stored object" },
        classification: { verdict: "junk", reason: "advertising" },
      });
    await expect(eraseJunkIngress(noErase, spam.ingressId)).rejects.toMatchObject({
      code: "not_found",
    });
    const agentEraser: Principal = { ...canErase, kind: "agent" };
    await expect(eraseJunkIngress(agentEraser, spam.ingressId)).rejects.toMatchObject({
      code: "forbidden",
    });
    const baseUrl = env().APP_URL;
    const response = await handle(
      new Request(`${baseUrl}/api/v1/junk/${spam.ingressId}/erase`, {
        method: "POST",
        headers: { origin: baseUrl },
      }),
      pairedEraser,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      erased: true,
      objects: { removed: 0, shared: 1, failed: 0 },
    });
    expect(await exists(entry?.rawObjectKey ?? "")).toBe(true);
    expect(await db().select().from(ingress).where(eq(ingress.id, spam.ingressId))).toEqual([]);
    expect(
      await db()
        .select()
        .from(jobs)
        .where(sql`${jobs.payload}->>'ingressId' = ${spam.ingressId}`),
    ).toEqual([]);
    await eraseJunkIngress(canErase, sharedIngressId);
    expect(await exists(entry?.rawObjectKey ?? "")).toBe(false);
    const erased = (await db().select().from(audit).where(eq(audit.projectId, projectId))).find(
      (row) => row.action === "data.erase" && row.targetId === spam.ingressId,
    );
    expect(erased).toMatchObject({ detail: { scope: "junk-ingress" } });
    expect(JSON.stringify(erased)).not.toContain("mail-spam@example.test");
    expect(JSON.stringify(erased)).not.toContain(entry?.rawObjectKey ?? "");
  });
  it("refuses a restored or ticket-linked ingress and serializes with a concurrent restore", async () => {
    await clear();
    const spam = await arrive("mail-spam@example.test", "Offer", [], { "X-Spam-Flag": "YES" });
    const ticket = await arrive("person@example.test", "Ticket");
    await db()
      .update(ingress)
      .set({ ticketId: ticket.ticketId })
      .where(eq(ingress.id, spam.ingressId));
    await expect(eraseJunkIngress(canErase, spam.ingressId)).rejects.toMatchObject({
      code: "conflict",
      status: 409,
    });
    await db().update(ingress).set({ ticketId: null }).where(eq(ingress.id, spam.ingressId));
    const [entry] = await db()
      .select({ rawObjectKey: ingress.rawObjectKey })
      .from(ingress)
      .where(eq(ingress.id, spam.ingressId));
    let releaseRestore!: () => void;
    let reportLocked!: () => void;
    const restoreGate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    const rowLocked = new Promise<void>((resolve) => {
      reportLocked = resolve;
    });
    const restoring = db().transaction(async (tx) => {
      await tx.update(ingress).set({ state: "queued" }).where(eq(ingress.id, spam.ingressId));
      reportLocked();
      await restoreGate;
    });
    await rowLocked;
    const deleting = eraseJunkIngress(canErase, spam.ingressId).then(
      () => null,
      (error: unknown) => error,
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseRestore();
    await restoring;
    expect(await deleting).toMatchObject({ code: "conflict", status: 409 });
    const [restored] = await db()
      .select({ state: ingress.state })
      .from(ingress)
      .where(eq(ingress.id, spam.ingressId));
    expect(restored?.state).toBe("queued");
    expect(await exists(entry?.rawObjectKey ?? "")).toBe(true);

    await expect(restoreJunkMail(spamManager, spam.ingressId)).rejects.toMatchObject({
      code: "conflict",
      status: 409,
    });
    await db()
      .delete(jobs)
      .where(sql`${jobs.payload}->>'ingressId' = ${spam.ingressId}`);
    await db().delete(ingress).where(eq(ingress.id, spam.ingressId));
    expect(await removeObjects([entry?.rawObjectKey ?? ""])).toMatchObject({ failed: 0 });
  });
});
describe("erasing everything about a requester", () => {
  it("removes their tickets, their portal records and the mail that no ticket holds, and nobody else's", async () => {
    await clear();
    const a = await arrive("Kim@Example.test", "First", [{ filename: "a.txt", content: own("a") }]);
    const b = await arrive("kim@example.test", "Second");
    const lee = await arrive("lee@example.test", "Lee");
    const junk = await arrive("kim@example.test", "Offer", [], { "X-Spam-Flag": "YES" });
    expect(junk.outcome).toBe("junk");
    const note = await arrive("lee@example.test", "Copy");
    // A worker of another test file may have answered these tickets by now, which gives the requester a portal record.
    // The count below is about the one record that this test adds.
    await db().delete(jobs).where(eq(jobs.projectId, projectId));
    await db()
      .delete(participants)
      .where(inArray(participants.ticketId, [a.ticketId, b.ticketId, lee.ticketId, note.ticketId]));
    await db().insert(participants).values({ ticketId: lee.ticketId, email: "kim@example.test" });
    const aKeys = await keyOf(a.ticketId);
    const preview = await previewRequesterErasure(canErase, projectId, {
      email: "  KIM@example.test ",
    });
    expect(preview.counts).toMatchObject({
      tickets: 2,
      messages: 2,
      attachments: 1,
      originals: 3,
      portalRecords: 1,
      ingress: 3,
    });
    expect(preview.tickets.map((entry) => entry.subject).sort()).toEqual(["First", "Second"]);
    const result = await eraseRequester(canErase, projectId, {
      email: "kim@example.test",
      expected: preview.counts,
    });
    expect(result.counts).toEqual(preview.counts);
    for (const gone of [a.ticketId, b.ticketId])
      expect(await countOf(tickets, eq(tickets.id, gone))).toBe(0);
    expect((await db().select().from(ingress).where(eq(ingress.id, junk.ingressId))).length).toBe(
      0,
    );
    expect(await exists(aKeys.file)).toBe(false);
    expect(await countOf(tickets, eq(tickets.id, lee.ticketId))).toBe(1);
    expect(await countOf(tickets, eq(tickets.id, note.ticketId))).toBe(1);
    expect(
      (await db().select().from(participants).where(eq(participants.ticketId, lee.ticketId)))
        .length,
    ).toBe(0);
    // The audit keeps a digest of the address, never the address.
    const entry = (await db().select().from(audit).where(eq(audit.projectId, projectId))).find(
      (row) => row.action === "data.erase",
    );
    expect(entry?.detail).toMatchObject({
      scope: "requester",
      requester: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(JSON.stringify(entry)).not.toContain("kim@example.test");
  });
  it("can remove a requester whose only retained data is an operator first-email draft", async () => {
    await clear();
    const [draft] = await db()
      .insert(operatorDrafts)
      .values({
        id: randomUUID(),
        operatorId: draftOperatorId,
        projectId,
        kind: "firstEmail",
        contentMarkdown: `Welcome ${run}`,
        subject: "Welcome",
        recipientEmail: "only-draft@example.test",
        recipientName: "Draft recipient",
      })
      .returning({ id: operatorDrafts.id });
    const preview = await previewRequesterErasure(canErase, projectId, {
      email: "only-draft@example.test",
    });
    expect(preview.tickets).toEqual([]);
    expect(preview.counts).toMatchObject({
      tickets: 0,
      ingress: 0,
      portalRecords: 0,
      compositionDrafts: 1,
    });
    const result = await eraseRequester(canErase, projectId, {
      email: "only-draft@example.test",
      expected: preview.counts,
    });
    expect(result.counts).toEqual(preview.counts);
    expect(
      await db()
        .select()
        .from(operatorDrafts)
        .where(eq(operatorDrafts.id, draft?.id ?? "")),
    ).toEqual([]);
  });
  it("says nothing was found for an address without data, and removes nothing", async () => {
    await clear();
    const keep = await arrive("lee@example.test", "Keep");
    const preview = await previewRequesterErasure(canErase, projectId, {
      email: "nobody@example.test",
    });
    expect(preview.counts).toEqual({
      tickets: 0,
      messages: 0,
      attachments: 0,
      originals: 0,
      translations: 0,
      issueLinks: 0,
      portalRecords: 0,
      runs: 0,
      jobs: 0,
      ingress: 0,
    });
    expect(preview.tickets).toEqual([]);
    await eraseRequester(canErase, projectId, {
      email: "nobody@example.test",
      expected: preview.counts,
    });
    expect(await countOf(tickets, eq(tickets.id, keep.ticketId))).toBe(1);
  });
  it("stays within its project: the same address in another project keeps its tickets", async () => {
    await clear();
    const mine = await arrive("kim@example.test", "Here");
    const [theirs] = await db()
      .insert(tickets)
      .values({
        projectId: otherProject,
        subject: "There",
        requesterEmail: "kim@example.test",
        requesterName: "Kim",
        language: "en",
      })
      .returning({ id: tickets.id });
    // The portal record of the same address in the other project is not counted and not removed either.
    await db()
      .insert(participants)
      .values({ ticketId: theirs?.id ?? "", email: "kim@example.test" });
    const preview = await previewRequesterErasure(canErase, projectId, {
      email: "kim@example.test",
    });
    expect(preview.counts.tickets).toBe(1);
    expect(preview.counts.portalRecords).toBe(0);
    await eraseRequester(canErase, projectId, {
      email: "kim@example.test",
      expected: preview.counts,
    });
    expect(await countOf(tickets, eq(tickets.id, mine.ticketId))).toBe(0);
    expect(await countOf(tickets, eq(tickets.id, theirs?.id ?? ""))).toBe(1);
    expect(
      await db()
        .select()
        .from(participants)
        .where(eq(participants.ticketId, theirs?.id ?? "")),
    ).toHaveLength(1);
    await db().delete(tickets).where(eq(tickets.projectId, otherProject));
  });
});
