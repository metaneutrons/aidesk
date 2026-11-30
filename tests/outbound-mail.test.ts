import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { simpleParser } from "mailparser";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { outboundMailActions } from "../src/domain/outbound-mail";
import type { Principal } from "../src/domain/permissions";
import { db, sqlClient } from "../src/server/db";
import {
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
  findRecipients,
  listOutboundProjects,
  queueOutboundMail,
} from "../src/server/outbound-mail";
import { initializeStorage } from "../src/server/storage";
import { runNext } from "../src/worker/jobs";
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
    const input = newMail();
    const results = await Promise.all([
      queueOutboundMail(principal, projectId, input),
      queueOutboundMail(principal, projectId, input),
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
