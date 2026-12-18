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
} from "../src/server/db/schema";

vi.mock("../src/server/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/server/storage")>();
  return { ...actual, putObject: vi.fn(() => Promise.resolve()) };
});

const projectId = randomUUID();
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

  it("discovers the atomic send feature for paired native devices", async () => {
    expect(nativeOperations.has("operator.drafts_send")).toBe(true);
    const response = await call(principal, "GET", "/client-capabilities");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ features: { drafts: true, draftSend: true } });
  });
});
