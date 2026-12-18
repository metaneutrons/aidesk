import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Principal } from "../src/domain/permissions";
import { operatorDraftSendResponse } from "../src/domain/operator-drafts";
import { handle } from "../src/server/api/router";
import { nativeOperations } from "../src/server/api/native-protocol";
import { db, sqlClient } from "../src/server/db";
import {
  attachments,
  audit,
  connections,
  jobs,
  messages,
  operatorDrafts,
  projects,
  tickets,
  user,
  workspaceSettings,
} from "../src/server/db/schema";
import { controlsKey, useControlsKey } from "../src/server/controls";

vi.mock("../src/server/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/server/storage")>();
  return { ...actual, putObject: vi.fn(() => Promise.resolve()) };
});

const projectId = randomUUID();
const controlsSettingKey = `operator-draft-send-${projectId}`;
useControlsKey(controlsSettingKey);
const connectionId = randomUUID();
const operatorId = randomUUID();
const principal: Principal = {
  id: operatorId,
  kind: "human",
  active: true,
  owner: false,
  grants: [
    {
      projectId,
      actions: ["project.read", "ticket.read", "ticket.reply", "ticket.note", "ticket.resolve"],
    },
  ],
};
const device: Principal = { ...principal, deviceId: randomUUID() };
const attachment = {
  filename: "note.txt",
  contentType: "text/plain",
  base64: "bm90ZQ==",
};

function call(
  actor: Principal,
  method: "GET" | "PUT" | "POST" | "DELETE",
  path: string,
  body?: unknown,
) {
  return handle(
    new Request(`http://localhost:3000/api/v1${path}`, {
      method,
      headers: {
        origin: "http://localhost:3000",
        ...(actor.deviceId ? { "X-AIdesk-Protocol": "1" } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    actor,
  );
}

async function newTicket() {
  const [ticket] = await db()
    .insert(tickets)
    .values({
      projectId,
      subject: `Draft send ${randomUUID()}`,
      requesterName: "Customer",
      requesterEmail: "customer@example.test",
    })
    .returning();
  if (!ticket) throw new Error("ticket_fixture_missing");
  return ticket;
}

async function saveDraft(id: string, values: Record<string, unknown>) {
  const response = await call(device, "PUT", `/me/drafts/${id}`, {
    projectId,
    snoozedUntil: null,
    expectedVersion: null,
    ...values,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { id: string; version: number; contentMarkdown: string };
}

async function send(id: string, values: Record<string, unknown>) {
  return call(device, "POST", `/me/drafts/${id}/send`, values);
}

async function setOutboundConnection(id: string | null) {
  await db()
    .update(projects)
    .set({ settings: { outboundConnectionId: id } })
    .where(eq(projects.id, projectId));
}

beforeAll(async () => {
  await db()
    .insert(user)
    .values({
      id: operatorId,
      email: `${operatorId}@example.test`,
      name: "Operator",
      displayName: "Support Team",
      signature: "Kind regards",
    });
  await db()
    .insert(projects)
    .values({
      id: projectId,
      slug: `draft-send-${projectId}`,
      name: "Draft send",
      settings: { outboundConnectionId: connectionId },
    });
  await db()
    .insert(connections)
    .values({
      id: connectionId,
      projectId,
      kind: "smtp",
      direction: "outbound",
      name: "Synthetic SMTP",
      status: "ready",
      config: { host: "smtp.invalid", port: 25, secure: false, from: "desk@example.test" },
    });
});

afterAll(async () => {
  await db().delete(workspaceSettings).where(eq(workspaceSettings.key, controlsKey()));
  await db().delete(operatorDrafts).where(eq(operatorDrafts.operatorId, operatorId));
  await db().delete(jobs).where(eq(jobs.projectId, projectId));
  await db().delete(audit).where(eq(audit.projectId, projectId));
  await db().delete(attachments).where(eq(attachments.projectId, projectId));
  await db().delete(tickets).where(eq(tickets.projectId, projectId));
  await db().delete(connections).where(eq(connections.projectId, projectId));
  await db().delete(projects).where(eq(projects.id, projectId));
  await db().delete(user).where(eq(user.id, operatorId));
  await sqlClient().end();
});

describe("native operator draft send", () => {
  it("atomically claims a reply with its attachments and replays its send receipt", async () => {
    const ticket = await newTicket();
    const draftId = randomUUID();
    const saved = await saveDraft(draftId, {
      kind: "reply",
      ticketId: ticket.id,
      baseTicketRevision: ticket.revision,
      contentMarkdown: "A saved reply",
      attachments: [attachment],
    });
    const request = {
      expectedVersion: saved.version,
      expectedTicketRevision: ticket.revision,
      idempotencyKey: randomUUID(),
      language: "en",
    };

    const response = await send(draftId, request);
    expect(response.status).toBe(202);
    const result = operatorDraftSendResponse.parse(await response.json());
    expect(result).toMatchObject({ ticketId: ticket.id, duplicate: false });
    const messageId = result.id;
    const [message] = await db().select().from(messages).where(eq(messages.id, messageId));
    expect(message).toMatchObject({
      ticketId: ticket.id,
      deliveryState: "queued",
      markdown: "A saved reply\n\nKind regards",
    });
    const files = await db()
      .select({ filename: attachments.filename, size: attachments.size })
      .from(attachments)
      .where(eq(attachments.messageId, messageId));
    expect(files).toEqual([{ filename: attachment.filename, size: 4 }]);
    const [job] = await db()
      .select()
      .from(jobs)
      .where(eq(jobs.dedupKey, `reply:${operatorId}:${request.idempotencyKey}`));
    expect(job).toMatchObject({ type: "mail.send", status: "queued" });

    const replay = await send(draftId, request);
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual({ id: messageId, ticketId: ticket.id, duplicate: true });
    const receiptUrl = `/projects/${projectId}/send-receipts/${request.idempotencyKey}?ticket=${ticket.id}`;
    expect(await (await call(device, "GET", receiptUrl)).json()).toEqual({
      receipt: { ticketId: ticket.id, draft: false },
    });
    expect(await db().select().from(jobs).where(eq(jobs.dedupKey, job!.dedupKey))).toHaveLength(1);
    const [consumed] = await db()
      .select()
      .from(operatorDrafts)
      .where(eq(operatorDrafts.id, draftId));
    expect(consumed).toMatchObject({ contentMarkdown: "", attachments: [], version: 2 });
    expect(consumed?.discardedAt).toBeInstanceOf(Date);
  });

  it("keeps a note after a stale ticket revision, then accepts the corrected version", async () => {
    const ticket = await newTicket();
    const draftId = randomUUID();
    const saved = await saveDraft(draftId, {
      kind: "note",
      ticketId: ticket.id,
      baseTicketRevision: ticket.revision,
      contentMarkdown: "A saved internal note",
    });
    await db()
      .update(tickets)
      .set({ revision: ticket.revision + 1 })
      .where(eq(tickets.id, ticket.id));

    const stale = await send(draftId, {
      expectedVersion: saved.version,
      expectedTicketRevision: ticket.revision,
      idempotencyKey: randomUUID(),
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: "stale_version",
      draft: {
        contentMarkdown: "A saved internal note",
        version: saved.version,
        discardedAt: null,
      },
    });
    const [unchanged] = await db()
      .select()
      .from(operatorDrafts)
      .where(eq(operatorDrafts.id, draftId));
    expect(unchanged).toMatchObject({
      contentMarkdown: "A saved internal note",
      version: saved.version,
    });
    expect(unchanged?.discardedAt).toBeNull();

    const updated = await call(device, "PUT", `/me/drafts/${draftId}`, {
      kind: "note",
      projectId,
      ticketId: ticket.id,
      baseTicketRevision: ticket.revision + 1,
      contentMarkdown: "A saved internal note",
      snoozedUntil: null,
      expectedVersion: saved.version,
    });
    expect(updated.status).toBe(200);
    const currentDraft = (await updated.json()) as { version: number };
    const staleVersion = await send(draftId, {
      expectedVersion: saved.version,
      expectedTicketRevision: ticket.revision + 1,
      idempotencyKey: randomUUID(),
    });
    expect(staleVersion.status).toBe(409);
    expect(await staleVersion.json()).toMatchObject({
      error: "stale_version",
      draft: {
        contentMarkdown: "A saved internal note",
        version: currentDraft.version,
        discardedAt: null,
      },
    });
    const accepted = await send(draftId, {
      expectedVersion: currentDraft.version,
      expectedTicketRevision: ticket.revision + 1,
      idempotencyKey: randomUUID(),
    });
    expect(accepted.status).toBe(202);
    const result = operatorDraftSendResponse.parse(await accepted.json());
    const [message] = await db().select().from(messages).where(eq(messages.id, result.id));
    expect(message).toMatchObject({
      internal: true,
      deliveryState: "internal",
      markdown: "A saved internal note",
    });
    const job = (await db().select().from(jobs).where(eq(jobs.projectId, projectId))).find(
      (entry) => entry.payload.messageId === result.id,
    );
    expect(job).toMatchObject({ type: "note.recorded", status: "succeeded" });
  });

  it("queues a first email once and makes its receipt recoverable", async () => {
    const draftId = randomUUID();
    const saved = await saveDraft(draftId, {
      kind: "firstEmail",
      subject: "A first email",
      recipientEmail: "customer@example.test",
      recipientName: "Customer",
      contentMarkdown: "A saved first email",
      attachments: [attachment],
    });
    const request = {
      expectedVersion: saved.version,
      expectedTicketRevision: null,
      idempotencyKey: randomUUID(),
    };
    const response = await send(draftId, request);
    expect(response.status).toBe(202);
    const result = operatorDraftSendResponse.parse(await response.json());
    const [ticket] = await db().select().from(tickets).where(eq(tickets.id, result.ticketId));
    expect(ticket).toMatchObject({
      subject: "A first email",
      requesterEmail: "customer@example.test",
    });
    const [message] = await db().select().from(messages).where(eq(messages.id, result.id));
    expect(message).toMatchObject({
      deliveryState: "queued",
      markdown: "A saved first email\n\nKind regards",
    });
    const job = (await db().select().from(jobs).where(eq(jobs.projectId, projectId))).find(
      (entry) => entry.payload.messageId === result.id,
    );
    expect(job).toMatchObject({ type: "mail.send", status: "queued" });
    const receiptUrl = `/projects/${projectId}/send-receipts/${request.idempotencyKey}`;
    expect(await (await call(device, "GET", receiptUrl)).json()).toEqual({
      receipt: { ticketId: result.ticketId, draft: false },
    });
    const replay = await send(draftId, request);
    expect(await replay.json()).toEqual({
      id: result.id,
      ticketId: result.ticketId,
      duplicate: true,
    });
    expect(await db().select().from(jobs).where(eq(jobs.dedupKey, job!.dedupKey))).toHaveLength(1);
    expect(
      await db().select().from(attachments).where(eq(attachments.messageId, result.id)),
    ).toHaveLength(1);
  });

  it("accepts one of two concurrent sends for the same draft version", async () => {
    const ticket = await newTicket();
    const draftId = randomUUID();
    const saved = await saveDraft(draftId, {
      kind: "reply",
      ticketId: ticket.id,
      baseTicketRevision: ticket.revision,
      contentMarkdown: "One concurrent send",
    });
    const requests = [randomUUID(), randomUUID()].map((idempotencyKey) => ({
      expectedVersion: saved.version,
      expectedTicketRevision: ticket.revision,
      idempotencyKey,
    }));
    const responses = await Promise.all(requests.map((request) => send(draftId, request)));
    expect(responses.map((response) => response.status).sort()).toEqual([202, 409]);
    const accepted = operatorDraftSendResponse.parse(
      await responses.find((response) => response.status === 202)!.json(),
    );
    const rejected = await responses.find((response) => response.status === 409)!.json();
    expect(rejected).toMatchObject({
      error: "stale_version",
      draft: { version: 2, discardedAt: expect.any(String) },
    });
    const acceptedJobs = (
      await db().select().from(jobs).where(eq(jobs.projectId, projectId))
    ).filter((entry) => entry.payload.ticketId === ticket.id);
    expect(acceptedJobs).toHaveLength(1);
    expect(accepted.ticketId).toBe(ticket.id);
  });

  it("leaves a draft untouched when the paired operator lacks its send permission", async () => {
    const ticket = await newTicket();
    const draftId = randomUUID();
    const saved = await saveDraft(draftId, {
      kind: "reply",
      ticketId: ticket.id,
      baseTicketRevision: ticket.revision,
      contentMarkdown: "A protected reply",
    });
    const reader: Principal = {
      ...device,
      grants: [{ projectId, actions: ["ticket.read"] }],
    };
    const response = await call(reader, "POST", `/me/drafts/${draftId}/send`, {
      expectedVersion: saved.version,
      expectedTicketRevision: ticket.revision,
      idempotencyKey: randomUUID(),
    });
    expect(response.status).toBe(403);
    const [unchanged] = await db()
      .select()
      .from(operatorDrafts)
      .where(eq(operatorDrafts.id, draftId));
    expect(unchanged).toMatchObject({
      contentMarkdown: "A protected reply",
      version: saved.version,
    });
    expect(unchanged?.discardedAt).toBeNull();
  });

  it("hides drafts when the operator cannot read them and returns not found for an unknown ID", async () => {
    const ticket = await newTicket();
    const draftId = randomUUID();
    const saved = await saveDraft(draftId, {
      kind: "reply",
      ticketId: ticket.id,
      baseTicketRevision: ticket.revision,
      contentMarkdown: "A private reply",
    });
    const request = {
      expectedVersion: saved.version,
      expectedTicketRevision: ticket.revision,
      idempotencyKey: randomUUID(),
    };

    const missing = await send(randomUUID(), request);
    expect(missing.status).toBe(404);

    const noRead: Principal = {
      ...device,
      grants: [{ projectId, actions: ["ticket.reply"] }],
    };
    const hidden = await call(noRead, "POST", `/me/drafts/${draftId}/send`, request);
    expect(hidden.status).toBe(404);
    const [unchanged] = await db()
      .select()
      .from(operatorDrafts)
      .where(eq(operatorDrafts.id, draftId));
    expect(unchanged).toMatchObject({ contentMarkdown: "A private reply", discardedAt: null });
  });

  it("rejects resolving a note, checks resolve access, and queues an authorized resolved reply", async () => {
    const noteTicket = await newTicket();
    const noteId = randomUUID();
    const note = await saveDraft(noteId, {
      kind: "note",
      ticketId: noteTicket.id,
      baseTicketRevision: noteTicket.revision,
      contentMarkdown: "A note cannot resolve a ticket",
    });
    const invalidNoteSend = await send(noteId, {
      expectedVersion: note.version,
      expectedTicketRevision: noteTicket.revision,
      idempotencyKey: randomUUID(),
      resolve: true,
    });
    expect(invalidNoteSend.status).toBe(400);

    const replyTicket = await newTicket();
    const replyId = randomUUID();
    const reply = await saveDraft(replyId, {
      kind: "reply",
      ticketId: replyTicket.id,
      baseTicketRevision: replyTicket.revision,
      contentMarkdown: "Resolve after sending",
    });
    const request = {
      expectedVersion: reply.version,
      expectedTicketRevision: replyTicket.revision,
      idempotencyKey: randomUUID(),
      resolve: true,
    };
    const noResolve: Principal = {
      ...device,
      grants: [{ projectId, actions: ["ticket.read", "ticket.reply"] }],
    };
    const forbidden = await call(noResolve, "POST", `/me/drafts/${replyId}/send`, request);
    expect(forbidden.status).toBe(403);

    const accepted = await send(replyId, request);
    expect(accepted.status).toBe(202);
    const result = operatorDraftSendResponse.parse(await accepted.json());
    const [job] = await db()
      .select()
      .from(jobs)
      .where(eq(jobs.projectId, projectId))
      .then((rows) => rows.filter((entry) => entry.payload.messageId === result.id));
    expect(job?.payload).toMatchObject({ resolve: true, ticketId: replyTicket.id });
  });

  it("rejects reuse of a reply idempotency key for another saved draft", async () => {
    const firstTicket = await newTicket();
    const firstId = randomUUID();
    const first = await saveDraft(firstId, {
      kind: "reply",
      ticketId: firstTicket.id,
      baseTicketRevision: firstTicket.revision,
      contentMarkdown: "The first reply",
    });
    const secondTicket = await newTicket();
    const secondId = randomUUID();
    const second = await saveDraft(secondId, {
      kind: "reply",
      ticketId: secondTicket.id,
      baseTicketRevision: secondTicket.revision,
      contentMarkdown: "A different reply",
    });
    const idempotencyKey = randomUUID();

    expect(
      (
        await send(firstId, {
          expectedVersion: first.version,
          expectedTicketRevision: firstTicket.revision,
          idempotencyKey,
        })
      ).status,
    ).toBe(202);
    const reused = await send(secondId, {
      expectedVersion: second.version,
      expectedTicketRevision: secondTicket.revision,
      idempotencyKey,
    });
    expect(reused.status).toBe(409);
    const [unchanged] = await db()
      .select()
      .from(operatorDrafts)
      .where(eq(operatorDrafts.id, secondId));
    expect(unchanged).toMatchObject({ contentMarkdown: "A different reply", discardedAt: null });
  });

  it("honors missing outbound setup and the workspace outgoing-mail pause for first emails", async () => {
    const draftId = randomUUID();
    const saved = await saveDraft(draftId, {
      kind: "firstEmail",
      subject: "A first email",
      recipientEmail: "customer@example.test",
      recipientName: "Customer",
      contentMarkdown: "A saved first email",
    });
    const request = {
      expectedVersion: saved.version,
      expectedTicketRevision: null,
      idempotencyKey: randomUUID(),
    };

    await setOutboundConnection(null);
    const unconfigured = await send(draftId, request);
    expect(unconfigured.status).toBe(409);

    await setOutboundConnection(connectionId);
    await db()
      .insert(workspaceSettings)
      .values({ key: controlsKey(), value: { pauseOutgoing: true } });
    const paused = await send(draftId, request);
    expect(paused.status).toBe(409);
    await db().delete(workspaceSettings).where(eq(workspaceSettings.key, controlsKey()));
    const [unchanged] = await db()
      .select()
      .from(operatorDrafts)
      .where(eq(operatorDrafts.id, draftId));
    expect(unchanged).toMatchObject({ contentMarkdown: "A saved first email", discardedAt: null });
  });

  it("refuses a junk ticket, an unsupported reply language, and a missing reply sender", async () => {
    const junkTicket = await newTicket();
    const junkDraftId = randomUUID();
    const junkDraft = await saveDraft(junkDraftId, {
      kind: "reply",
      ticketId: junkTicket.id,
      baseTicketRevision: junkTicket.revision,
      contentMarkdown: "A saved reply",
    });
    await db().update(tickets).set({ junkAt: new Date() }).where(eq(tickets.id, junkTicket.id));
    const junk = await send(junkDraftId, {
      expectedVersion: junkDraft.version,
      expectedTicketRevision: junkTicket.revision,
      idempotencyKey: randomUUID(),
    });
    expect(junk.status).toBe(409);

    const languageTicket = await newTicket();
    const languageDraftId = randomUUID();
    const languageDraft = await saveDraft(languageDraftId, {
      kind: "reply",
      ticketId: languageTicket.id,
      baseTicketRevision: languageTicket.revision,
      contentMarkdown: "A saved reply",
    });
    const invalidLanguage = await send(languageDraftId, {
      expectedVersion: languageDraft.version,
      expectedTicketRevision: languageTicket.revision,
      idempotencyKey: randomUUID(),
      language: "fr",
    });
    expect(invalidLanguage.status).toBe(400);

    const senderTicket = await newTicket();
    const senderDraftId = randomUUID();
    const senderDraft = await saveDraft(senderDraftId, {
      kind: "reply",
      ticketId: senderTicket.id,
      baseTicketRevision: senderTicket.revision,
      contentMarkdown: "A saved reply",
    });
    await setOutboundConnection(null);
    const noSender = await send(senderDraftId, {
      expectedVersion: senderDraft.version,
      expectedTicketRevision: senderTicket.revision,
      idempotencyKey: randomUUID(),
    });
    expect(noSender.status).toBe(400);
    await setOutboundConnection(connectionId);
  });

  it("refuses archived projects and trashed tickets without consuming their drafts", async () => {
    const archivedTicket = await newTicket();
    const archivedDraftId = randomUUID();
    const archivedDraft = await saveDraft(archivedDraftId, {
      kind: "reply",
      ticketId: archivedTicket.id,
      baseTicketRevision: archivedTicket.revision,
      contentMarkdown: "Keep this reply",
    });
    await db().update(projects).set({ archivedAt: new Date() }).where(eq(projects.id, projectId));
    const archived = await send(archivedDraftId, {
      expectedVersion: archivedDraft.version,
      expectedTicketRevision: archivedTicket.revision,
      idempotencyKey: randomUUID(),
    });
    expect(archived.status).toBe(409);
    expect(await archived.json()).toMatchObject({ error: "project_archived" });
    await db().update(projects).set({ archivedAt: null }).where(eq(projects.id, projectId));

    const trashedTicket = await newTicket();
    const trashedDraftId = randomUUID();
    const trashedDraft = await saveDraft(trashedDraftId, {
      kind: "reply",
      ticketId: trashedTicket.id,
      baseTicketRevision: trashedTicket.revision,
      contentMarkdown: "Keep this reply too",
    });
    await db()
      .update(tickets)
      .set({ trashedAt: new Date() })
      .where(eq(tickets.id, trashedTicket.id));
    const trashed = await send(trashedDraftId, {
      expectedVersion: trashedDraft.version,
      expectedTicketRevision: trashedTicket.revision,
      idempotencyKey: randomUUID(),
    });
    expect(trashed.status).toBe(404);
    const [unchanged] = await db()
      .select()
      .from(operatorDrafts)
      .where(eq(operatorDrafts.id, trashedDraftId));
    expect(unchanged).toMatchObject({ contentMarkdown: "Keep this reply too", discardedAt: null });
  });

  it("rejects first-email-only send options and falls back to the email when the name is blank", async () => {
    const draftId = randomUUID();
    const saved = await saveDraft(draftId, {
      kind: "firstEmail",
      subject: "A first email without a name",
      recipientEmail: "customer@example.test",
      recipientName: "",
      contentMarkdown: "A saved first email",
    });
    const request = {
      expectedVersion: saved.version,
      expectedTicketRevision: null,
      idempotencyKey: randomUUID(),
    };
    expect((await send(draftId, { ...request, language: "fr" })).status).toBe(400);
    expect((await send(draftId, { ...request, resolve: true })).status).toBe(400);

    const accepted = await send(draftId, request);
    expect(accepted.status).toBe(202);
    const result = operatorDraftSendResponse.parse(await accepted.json());
    const [ticket] = await db().select().from(tickets).where(eq(tickets.id, result.ticketId));
    expect(ticket?.requesterName).toBe("customer@example.test");
  });

  it("uses the operator account name when no display name is configured", async () => {
    await db().update(user).set({ displayName: null }).where(eq(user.id, operatorId));
    try {
      const ticket = await newTicket();
      const draftId = randomUUID();
      const saved = await saveDraft(draftId, {
        kind: "reply",
        ticketId: ticket.id,
        baseTicketRevision: ticket.revision,
        contentMarkdown: "A reply from the account name",
      });
      const response = await send(draftId, {
        expectedVersion: saved.version,
        expectedTicketRevision: ticket.revision,
        idempotencyKey: randomUUID(),
      });
      expect(response.status).toBe(202);
      const result = operatorDraftSendResponse.parse(await response.json());
      const [message] = await db().select().from(messages).where(eq(messages.id, result.id));
      expect(message?.authorName).toBe("Operator");
    } finally {
      await db().update(user).set({ displayName: "Support Team" }).where(eq(user.id, operatorId));
    }
  });

  it("discovers the atomic send feature for paired native devices", async () => {
    expect(nativeOperations.has("operator.drafts_send")).toBe(true);
    const response = await call(principal, "GET", "/client-capabilities");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ features: { drafts: true, draftSend: true } });
  });
});
