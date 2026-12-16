import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { simpleParser } from "mailparser";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { agentOutboundMailActions, outboundMailActions } from "../src/domain/outbound-mail";
import type { Principal } from "../src/domain/permissions";
import { db, sqlClient } from "../src/server/db";
import {
  agents,
  attachments,
  audit,
  connections,
  ingress,
  jobs,
  memberships,
  messages,
  projects,
  tickets,
  user,
} from "../src/server/db/schema";
import { acceptInbound, processIngress } from "../src/server/inbound";
import {
  composerContext,
  findRecipients,
  listOutboundProjects,
  queueOutboundMail,
} from "../src/server/outbound-mail";
import { handle } from "../src/server/api/router";
import { getTicket, issueAgentToken, reply, sendDraft } from "../src/server/operations";
import { initializeStorage } from "../src/server/storage";
import { resetEnv } from "../src/server/env";
import { provisionDemoMailbox } from "../src/server/demo-mail";
import { runDemoMail, runNext } from "../src/worker/jobs";
import { startFakeSmtp, type FakeSmtp } from "./support/smtp";

const projectId = randomUUID();
const otherProject = randomUUID();
const connectionId = randomUUID();
const principal: Principal = {
  id: randomUUID(),
  kind: "human",
  active: true,
  owner: false,
  grants: [{ projectId, actions: outboundMailActions }],
};
const from = "desk@example.test";
const newMail = () => ({
  email: "New.Customer@Example.Test",
  name: "New Customer",
  subject: "An update for you",
  markdown: "Hello, your order is ready.",
  idempotencyKey: randomUUID(),
});
let smtp: FakeSmtp | undefined;

beforeAll(async () => {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("DEV_BOOTSTRAP", "true");
  await initializeStorage();
  smtp = await startFakeSmtp();
  await db()
    .insert(user)
    .values({
      id: principal.id,
      email: `${principal.id}@example.test`,
      name: "Operator",
      displayName: "Support Team",
      signature: "Kind regards",
    });
  await db()
    .insert(projects)
    .values([
      {
        id: projectId,
        slug: `outbound-${projectId}`,
        name: "Outbound",
        settings: { outboundConnectionId: connectionId },
      },
      { id: otherProject, slug: `outbound-${otherProject}`, name: "Other" },
    ]);
  await db()
    .insert(memberships)
    .values({
      projectId,
      userId: principal.id,
      actions: [...outboundMailActions],
    });
  await db()
    .insert(connections)
    .values({
      id: connectionId,
      projectId,
      kind: "smtp",
      direction: "outbound",
      name: "Local test SMTP",
      status: "ready",
      config: {
        host: "127.0.0.1",
        port: smtp.port,
        secure: false,
        from,
        replyTo: from,
        developmentOnly: true,
      },
    });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await smtp?.close();
  const ids = [projectId, otherProject];
  await db().delete(jobs).where(inArray(jobs.projectId, ids));
  await db().delete(audit).where(inArray(audit.projectId, ids));
  await db().delete(ingress).where(inArray(ingress.projectId, ids));
  await db().delete(tickets).where(inArray(tickets.projectId, ids));
  await db().delete(projects).where(inArray(projects.id, ids));
  await db().delete(user).where(eq(user.id, principal.id));
  await sqlClient().end();
});

describe("starting a conversation by email", () => {
  it("reads only the paired operator's committed sends without sending again", async () => {
    const input = newMail();
    const device = {
      ...principal,
      deviceId: randomUUID(),
      grants: [{ projectId, actions: [...outboundMailActions, "ticket.note"] }],
    } satisfies Principal;
    function receipt(key: string, ticketId?: string, caller = device, project = projectId) {
      const url = new URL(`http://localhost:3000/api/v1/projects/${project}/send-receipts/${key}`);
      if (ticketId) url.searchParams.set("ticket", ticketId);
      return handle(new Request(url), caller);
    }
    const before = await receipt(input.idempotencyKey);
    expect(before.status).toBe(200);
    expect(await before.json()).toEqual({ receipt: null });

    const sent = await queueOutboundMail(device, projectId, input);
    expect(await (await receipt(input.idempotencyKey)).json()).toEqual({
      receipt: { ticketId: sent.ticketId, draft: false },
    });
    const anotherOperator = { ...device, id: randomUUID() };
    expect(await (await receipt(input.idempotencyKey, undefined, anotherOperator)).json()).toEqual({
      receipt: null,
    });
    expect((await receipt(input.idempotencyKey, undefined, device, otherProject)).status).toBe(404);

    const noteKey = randomUUID();
    await reply(device, sent.ticketId, {
      markdown: "An internal note",
      attachments: [{ filename: "note.txt", contentType: "text/plain", base64: "bm90ZQ==" }],
      internal: true,
      expectedRevision: 1,
      idempotencyKey: noteKey,
      language: "en",
    });
    const noteFiles = await db()
      .select({ filename: attachments.filename, internal: messages.internal })
      .from(attachments)
      .innerJoin(messages, eq(attachments.messageId, messages.id))
      .where(eq(messages.ticketId, sent.ticketId));
    expect(noteFiles).toEqual([{ filename: "note.txt", internal: true }]);
    expect(await (await receipt(noteKey, sent.ticketId)).json()).toEqual({
      receipt: { ticketId: sent.ticketId, draft: false },
    });
    expect(await (await receipt(noteKey, randomUUID())).json()).toEqual({ receipt: null });
    expect(await (await receipt(noteKey)).json()).toEqual({ receipt: null });
    const found = await db().select().from(jobs).where(eq(jobs.projectId, projectId));
    expect(found.filter((job) => job.payload.ticketId === sent.ticketId)).toHaveLength(2);
    expect(
      found.filter((job) => job.type === "mail.send" && job.payload.ticketId === sent.ticketId),
    ).toHaveLength(1);
    expect(JSON.stringify(found)).not.toContain("bm90ZQ==");
    // Keep this test's queued email out of the transport assertions below.
    await db().delete(tickets).where(eq(tickets.id, sent.ticketId));
    await db()
      .delete(jobs)
      .where(
        inArray(
          jobs.id,
          found.filter((job) => job.payload.ticketId === sent.ticketId).map((job) => job.id),
        ),
      );
  });

  it("offers recent known contacts only from the selected project", async () => {
    await db()
      .insert(tickets)
      .values([
        {
          projectId,
          subject: "Earlier help",
          requesterName: "Kim Earlier",
          requesterEmail: "Kim@example.test",
          updatedAt: new Date(0),
        },
        {
          projectId,
          subject: "Latest help",
          requesterName: "Kim Known",
          requesterEmail: "kim@example.test",
        },
        {
          projectId,
          subject: "Junk",
          requesterName: "Kim Junk",
          requesterEmail: "junk@example.test",
          junkAt: new Date(),
        },
        {
          projectId: otherProject,
          subject: "Private help",
          requesterName: "Kim Other",
          requesterEmail: "other@example.test",
        },
      ]);
    expect(await listOutboundProjects(principal)).toEqual([
      { id: projectId, name: "Outbound", from },
    ]);
    expect(await findRecipients(principal, projectId, "KiM")).toEqual({
      recipients: [{ email: "kim@example.test", name: "Kim Known" }],
    });
    expect(await findRecipients(principal, projectId, "%_")).toEqual({ recipients: [] });
    await expect(findRecipients(principal, otherProject, "Kim")).rejects.toMatchObject({
      status: 403,
    });
    const agent = { ...principal, kind: "agent" } as const;
    await expect(queueOutboundMail(agent, projectId, newMail())).rejects.toMatchObject({
      status: 403,
    });
    const reader = {
      ...principal,
      grants: [{ projectId, actions: ["project.read", "ticket.read"] }],
    } satisfies Principal;
    await expect(queueOutboundMail(reader, projectId, newMail())).rejects.toMatchObject({
      status: 403,
    });
  });

  it("queues one mail for a new address, sends it without a reply prefix and threads a response", async () => {
    expect(await composerContext(principal, projectId)).toMatchObject({
      from: { address: from, name: "Outbound" },
      canSend: true,
      defaultLanguage: "en",
    });
    const input = {
      ...newMail(),
      attachments: [{ filename: "order.txt", contentType: "text/plain", base64: "YWJj" }],
    };
    const results = await Promise.all([
      queueOutboundMail(principal, projectId, input),
      queueOutboundMail({ ...principal, deviceId: randomUUID() }, projectId, input),
    ]);
    expect(results[1].ticketId).toBe(results[0].ticketId);
    expect(results.map((result) => result.duplicate).sort()).toEqual([false, true]);
    const ticketId = results[0].ticketId;
    const [queued] = await db().select().from(messages).where(eq(messages.ticketId, ticketId));
    expect(queued).toMatchObject({ deliveryState: "queued", authorName: "Support Team" });
    expect(queued?.markdown).toContain("Kind regards");
    const [created] = await db().select().from(tickets).where(eq(tickets.id, ticketId));
    expect(created).toMatchObject({
      status: "open",
      pendingSince: null,
      requesterEmail: "new.customer@example.test",
    });
    await expect(
      queueOutboundMail(principal, projectId, { ...input, subject: "Different subject" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(smtp?.messages).toHaveLength(0);
    expect(await runNext({ projectId })).toBe(true);
    const wire = smtp?.messages[0] ?? "";
    expect(wire).toContain("To: new.customer@example.test");
    const sent = await simpleParser(wire);
    expect(sent.attachments).toHaveLength(1);
    expect(sent.attachments[0]).toMatchObject({
      filename: "order.txt",
      content: Buffer.from("abc"),
    });
    expect(sent.subject).toBe(input.subject);
    expect(sent.inReplyTo).toBeUndefined();
    expect(sent.text).toContain(input.markdown);
    const [waiting] = await db().select().from(tickets).where(eq(tickets.id, ticketId));
    expect(waiting).toMatchObject({ status: "waiting", pendingSince: null });
    expect(await runNext({ projectId })).toBe(false);
    expect(smtp?.messages).toHaveLength(1);
    if (!sent.messageId) throw new Error("The outgoing message has no Message-ID");
    const incoming = await acceptInbound({
      projectId,
      connectionId: null,
      externalKey: randomUUID(),
      raw: Buffer.from(
        [
          "From: New Customer <new.customer@example.test>",
          `To: ${from}`,
          `Subject: Re: ${input.subject}`,
          `Message-ID: <${randomUUID()}@example.test>`,
          `In-Reply-To: ${sent.messageId}`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          "Thanks for the update.",
        ].join("\r\n"),
      ),
    });
    expect(await processIngress(incoming.ingressId)).toBe("appended");
    const [entry] = await db().select().from(ingress).where(eq(ingress.id, incoming.ingressId));
    expect(entry?.ticketId).toBe(ticketId);
    const [reopened] = await db().select().from(tickets).where(eq(tickets.id, ticketId));
    expect(reopened?.status).toBe("open");
    expect(reopened?.pendingSince).not.toBeNull();
  });

  it("lets a project agent manager delegate first-email access only if they can compose", async () => {
    const manager: Principal = {
      ...principal,
      grants: [{ projectId, actions: [...outboundMailActions, "agent.manage"] }],
    };
    const properties = { name: "Outbound integration", actions: [...agentOutboundMailActions] };
    expect(await issueAgentToken(manager, projectId, properties)).toMatchObject({
      actions: [...agentOutboundMailActions],
    });
    await expect(
      issueAgentToken(
        { ...manager, grants: [{ projectId, actions: ["agent.manage", "ticket.outbound"] }] },
        projectId,
        { ...properties, actions: ["ticket.outbound"] },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("holds an initial agent email for approval under review, preserving the original subject", async () => {
    const [agent] = await db()
      .insert(agents)
      .values({
        name: "Dispatch agent",
        projectId,
        actions: [...agentOutboundMailActions],
        tokenHash: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      })
      .returning({ id: agents.id });
    const sender: Principal = {
      id: agent!.id,
      kind: "agent",
      active: true,
      owner: false,
      grants: [{ projectId, actions: agentOutboundMailActions }],
    };
    const input = { ...newMail(), subject: "An initial draft" };
    const sentBefore = smtp?.messages.length ?? 0;
    const { ticketId, draft } = await queueOutboundMail(sender, projectId, input);
    expect(draft).toBe(true);
    expect(await queueOutboundMail(sender, projectId, input)).toEqual({
      ticketId,
      draft: true,
      duplicate: true,
    });
    const [message] = await db().select().from(messages).where(eq(messages.ticketId, ticketId));
    expect(message).toMatchObject({
      deliveryState: "draft",
      authorType: "agent",
      authorName: "Dispatch agent",
    });
    expect(await runNext({ projectId })).toBe(false);
    await sendDraft(principal, message!.id);
    expect(await runNext({ projectId })).toBe(true);
    const mail = await simpleParser(smtp?.messages[sentBefore] ?? "");
    expect(mail.subject).toBe(input.subject);
    expect(mail.inReplyTo).toBeUndefined();
  });

  it("queues direct agent mail and checks the outbound grant again before handoff", async () => {
    const [agent] = await db()
      .insert(agents)
      .values({
        name: "Direct agent",
        projectId,
        actions: [...agentOutboundMailActions],
        tokenHash: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      })
      .returning({ id: agents.id });
    const sender: Principal = {
      id: agent!.id,
      kind: "agent",
      active: true,
      owner: false,
      grants: [{ projectId, actions: agentOutboundMailActions }],
    };
    const setSettings = (settings: { approvalPolicy?: "direct"; stopAutonomous?: boolean }) =>
      db()
        .update(projects)
        .set({ settings: { outboundConnectionId: connectionId, ...settings } })
        .where(eq(projects.id, projectId));
    await setSettings({ approvalPolicy: "direct", stopAutonomous: true });
    try {
      await expect(queueOutboundMail(sender, projectId, newMail())).rejects.toMatchObject({
        status: 403,
      });
      await setSettings({ approvalPolicy: "direct" });
      const input = { ...newMail(), subject: "Direct outreach" };
      const sentBefore = smtp?.messages.length ?? 0;
      const queued = await queueOutboundMail(sender, projectId, input);
      expect(queued.draft).toBeUndefined();
      const [ticket] = await db().select().from(tickets).where(eq(tickets.id, queued.ticketId));
      expect(ticket?.assigneeAgentId).toBe(sender.id);
      expect(await runNext({ projectId })).toBe(true);
      expect((await simpleParser(smtp?.messages[sentBefore] ?? "")).subject).toBe(input.subject);

      const revoked = await queueOutboundMail(sender, projectId, newMail());
      await db()
        .update(agents)
        .set({ actions: [...outboundMailActions] })
        .where(eq(agents.id, sender.id));
      expect(await runNext({ projectId })).toBe(true);
      const [message] = await db()
        .select()
        .from(messages)
        .where(eq(messages.ticketId, revoked.ticketId));
      expect(message).toMatchObject({
        deliveryState: "review",
        source: { deliveryError: "autonomous_dispatch_not_enabled" },
      });
      expect(smtp?.messages).toHaveLength(sentBefore + 1);
    } finally {
      await setSettings({});
    }
  });

  it("validates header fields and refuses an unavailable outgoing connection", async () => {
    await expect(
      queueOutboundMail(principal, projectId, {
        ...newMail(),
        subject: "Hello\r\nCc: text",
      }),
    ).rejects.toBeInstanceOf(ZodError);
    await db()
      .update(connections)
      .set({ status: "disabled" })
      .where(eq(connections.id, connectionId));
    try {
      const input = { ...newMail(), subject: "This stays unqueued" };
      expect(await listOutboundProjects(principal)).toEqual([]);
      await expect(queueOutboundMail(principal, projectId, input)).rejects.toMatchObject({
        status: 409,
      });
      expect(
        await db()
          .select()
          .from(tickets)
          .where(and(eq(tickets.projectId, projectId), eq(tickets.subject, input.subject))),
      ).toEqual([]);
    } finally {
      await db()
        .update(connections)
        .set({ status: "ready" })
        .where(eq(connections.id, connectionId));
    }
  });
});

it("completes demo sends and replies locally without contacting the SMTP server", async () => {
  const calls = smtp?.connections;
  const demo = "hello@example.test";
  vi.stubEnv("ISOLATED", "true");
  vi.stubEnv("DEMO_PAIRING_CODE", "a".repeat(22));
  vi.stubEnv("DEMO_OPERATOR_EMAIL", demo);
  resetEnv();
  try {
    await expect(db().transaction((tx) => provisionDemoMailbox(tx, projectId))).rejects.toThrow(
      "unconfigured",
    );
    expect(await runDemoMail()).toBe(false);
    await db()
      .update(projects)
      .set({ settings: { demonstration: true } })
      .where(eq(projects.id, projectId));
    await db().transaction((tx) => provisionDemoMailbox(tx, projectId));
    expect(await composerContext(principal, projectId)).toMatchObject({
      canSend: true,
      from: { address: demo },
    });
    const { ticketId } = await queueOutboundMail(principal, projectId, newMail());
    expect(await runDemoMail()).toBe(true);
    const detail = await getTicket(principal, ticketId);
    expect(detail.sender?.address).toBe(demo);
    expect(detail.ticket.status).toBe("waiting");
    const input = {
      markdown: "Demo response",
      language: "en",
      expectedRevision: detail.ticket.revision,
      idempotencyKey: randomUUID(),
    };
    await reply(principal, ticketId, input);
    expect(await runDemoMail()).toBe(true);
    expect(await reply(principal, ticketId, input)).toMatchObject({ duplicate: true });
    const sent = await db().select().from(messages).where(eq(messages.ticketId, ticketId));
    expect(sent).toHaveLength(2);
    for (const row of sent)
      expect(row).toMatchObject({
        deliveryState: "sent",
        source: { sent: { transport: "demo", from: demo } },
      });
    expect(await runDemoMail()).toBe(false);
    expect(smtp?.connections).toBe(calls);
  } finally {
    vi.unstubAllEnvs();
    resetEnv();
  }
});
