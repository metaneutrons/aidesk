import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Principal } from "../src/domain/permissions";
import { db, sqlClient } from "../src/server/db";
import {
  audit,
  connections,
  ingress,
  jobs,
  messages,
  projects,
  tickets,
} from "../src/server/db/schema";
import { resetEnv } from "../src/server/env";
import { getWorkHealth, resumeJob } from "../src/server/work-health";

const projectId = randomUUID();
const otherProjectId = randomUUID();
const actorId = randomUUID();
const manager: Principal = {
  id: actorId,
  kind: "human",
  active: true,
  owner: false,
  grants: [{ projectId, actions: ["project.read", "project.manage"] }],
};
const reader: Principal = {
  ...manager,
  grants: [{ projectId, actions: ["project.read", "ticket.read"] }],
};
const stranger: Principal = {
  ...manager,
  grants: [{ projectId: otherProjectId, actions: ["project.manage"] }],
};
const agent: Principal = { ...manager, kind: "agent" };
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const ids = {
  stuck: randomUUID(),
  backlog: randomUUID(),
  fresh: randomUUID(),
  uncertainMail: randomUUID(),
  webhookA: randomUUID(),
  webhookB: randomUUID(),
  agentRun: randomUUID(),
  done: randomUUID(),
};
let messageId = "";

beforeAll(async () => {
  await db()
    .insert(projects)
    .values([
      { id: projectId, slug: `work-${projectId}`, name: "Work health" },
      { id: otherProjectId, slug: `work-${otherProjectId}`, name: "Other" },
    ]);
  const [ticket] = await db()
    .insert(tickets)
    .values({
      projectId,
      subject: "Order",
      requesterEmail: "customer@example.test",
      requesterName: "Customer",
    })
    .returning();
  const [message] = await db()
    .insert(messages)
    .values({
      ticketId: ticket!.id,
      authorType: "operator",
      authorName: "Operator",
      markdown: "Reply",
      deliveryState: "review",
      source: { deliveryError: "transport_acceptance_unknown" },
    })
    .returning();
  messageId = message!.id;
  const job = (id: string, values: Partial<typeof jobs.$inferInsert>) => ({
    id,
    projectId,
    type: "webhook.deliver",
    dedupKey: `work-health:${id}`,
    payload: {},
    ...values,
  });
  await db()
    .insert(jobs)
    .values([
      job(ids.stuck, { status: "running", leaseUntil: ago(2), leaseToken: randomUUID() }),
      job(ids.backlog, { type: "notify.mail", status: "queued", runAfter: ago(60) }),
      job(ids.fresh, { type: "notify.mail", status: "queued", runAfter: ago(1) }),
      job(ids.uncertainMail, {
        type: "mail.send",
        status: "review",
        lastErrorCode: "transport_acceptance_unknown",
        payload: { messageId, handoffStartedAt: ago(5).toISOString() },
      }),
      job(ids.webhookA, { status: "review", lastErrorCode: "webhook_http_500" }),
      job(ids.webhookB, { status: "review", lastErrorCode: "webhook_http_500" }),
      job(ids.agentRun, {
        type: "agent.run",
        status: "review",
        lastErrorCode: "ai_provider_error",
      }),
      job(ids.done, { status: "succeeded" }),
      {
        projectId: otherProjectId,
        type: "webhook.deliver",
        dedupKey: `work-health:${randomUUID()}`,
        payload: {},
        status: "review" as const,
      },
    ]);
  const mail = (state: string, receivedAt: Date) => ({
    projectId,
    externalKey: randomUUID(),
    rawObjectKey: `raw/${randomUUID()}`,
    checksum: randomUUID(),
    state,
    receivedAt,
  });
  await db()
    .insert(ingress)
    .values([
      mail("queued", ago(60)),
      mail("queued", ago(1)),
      mail("review", ago(2)),
      mail("processed", ago(90)),
    ]);
  await db().insert(connections).values({
    projectId,
    kind: "imap",
    name: "Support mailbox",
    direction: "inbound",
    status: "degraded",
    lastErrorCode: "imap_auth_failed",
  });
});

afterAll(async () => {
  for (const id of [projectId, otherProjectId]) {
    await db().delete(audit).where(eq(audit.projectId, id));
    await db().delete(jobs).where(eq(jobs.projectId, id));
    await db().delete(ingress).where(eq(ingress.projectId, id));
    await db().delete(connections).where(eq(connections.projectId, id));
    const own = await db().select().from(tickets).where(eq(tickets.projectId, id));
    if (own.length)
      await db()
        .delete(messages)
        .where(
          inArray(
            messages.ticketId,
            own.map((ticket) => ticket.id),
          ),
        );
    await db().delete(tickets).where(eq(tickets.projectId, id));
    await db().delete(projects).where(eq(projects.id, id));
  }
  await sqlClient().end();
});

describe("the health of the work", () => {
  it("counts what needs a person in the projects the caller manages, and nothing else", async () => {
    const health = await getWorkHealth(manager);
    // A dispatch that may have been sent, an hour of backlog and a failed sign-in are each urgent.
    expect(health.status).toBe("urgent");
    expect(health.projects.map((project) => project.projectId)).toEqual([projectId]);
    const [project] = health.projects;
    expect(project?.counts).toEqual({
      stuck: 1,
      backlog: 1,
      review: 4,
      uncertain: 1,
      unprocessedMail: 2,
      failedReplies: 1,
      failingConnections: 1,
    });
    expect(project?.oldestBacklogSeconds).toBeGreaterThanOrEqual(59 * 60);
    expect(project?.oldestUnprocessedMailSeconds).toBeGreaterThanOrEqual(59 * 60);
    expect(project?.level).toBe("urgent");
    expect(project?.failingConnections).toEqual([
      expect.objectContaining({ name: "Support mailbox", kind: "imap", code: "imap_auth_failed" }),
    ]);
    expect(await getWorkHealth(reader)).toMatchObject({ projects: [] });
  });

  it("groups failures of one kind and cause into one incident that names its jobs", async () => {
    const [project] = (await getWorkHealth(manager)).projects;
    const incidents = project?.incidents ?? [];
    expect(incidents[0]).toMatchObject({
      kind: "review",
      type: "webhook.deliver",
      code: "webhook_http_500",
      count: 2,
      resumable: true,
    });
    expect([...(incidents[0]?.jobIds ?? [])].sort()).toEqual([ids.webhookA, ids.webhookB].sort());
    expect(incidents).toContainEqual(
      expect.objectContaining({
        kind: "uncertain",
        type: "mail.send",
        jobIds: [ids.uncertainMail],
      }),
    );
    expect(incidents).toContainEqual(
      expect.objectContaining({ kind: "stuck", jobIds: [ids.stuck], resumable: true }),
    );
    expect(incidents).toContainEqual(
      expect.objectContaining({ type: "agent.run", resumable: false }),
    );
  });

  it("says that the installation is isolated, which is attention even with nothing failed", async () => {
    vi.stubEnv("ISOLATED", "true");
    resetEnv();
    try {
      expect(await getWorkHealth(stranger)).toMatchObject({ isolated: true, status: "attention" });
    } finally {
      vi.unstubAllEnvs();
      resetEnv();
    }
  });

  it("calls work attention after five minutes and urgent after fifteen", async () => {
    const levelOf = async () =>
      (await getWorkHealth(stranger)).projects.find((entry) => entry.projectId === otherProjectId)
        ?.level;
    await db().delete(jobs).where(eq(jobs.projectId, otherProjectId));
    expect(await levelOf()).toBe("ok");
    const [waiting] = await db()
      .insert(jobs)
      .values({
        projectId: otherProjectId,
        type: "notify.mail",
        dedupKey: `work-health:${randomUUID()}`,
        payload: {},
        runAfter: ago(3),
      })
      .returning();
    expect(await levelOf()).toBe("ok");
    await db()
      .update(jobs)
      .set({ runAfter: ago(10) })
      .where(eq(jobs.id, waiting!.id));
    expect(await levelOf()).toBe("attention");
    await db()
      .update(jobs)
      .set({ runAfter: ago(20) })
      .where(eq(jobs.id, waiting!.id));
    expect(await levelOf()).toBe("urgent");
    await db().delete(jobs).where(eq(jobs.id, waiting!.id));
    const [connection] = await db()
      .insert(connections)
      .values({
        projectId: otherProjectId,
        kind: "smtp",
        name: "Outgoing",
        direction: "outbound",
        status: "degraded",
        lastErrorCode: "smtp_timeout",
      })
      .returning();
    expect(await levelOf()).toBe("attention");
    await db()
      .update(connections)
      .set({ lastErrorCode: "auth_failed" })
      .where(eq(connections.id, connection!.id));
    expect(await levelOf()).toBe("urgent");
  });
});

describe("resuming a job", () => {
  const stateOf = async (id: string) => (await db().select().from(jobs).where(eq(jobs.id, id)))[0];

  it("queues a failed job again from zero attempts and records who did it", async () => {
    await db().update(jobs).set({ attempts: 6 }).where(eq(jobs.id, ids.webhookA));
    expect(await resumeJob(manager, ids.webhookA, {})).toEqual({
      id: ids.webhookA,
      type: "webhook.deliver",
      status: "queued",
    });
    expect(await stateOf(ids.webhookA)).toMatchObject({
      status: "queued",
      attempts: 0,
      lastErrorCode: null,
      leaseToken: null,
    });
    const [entry] = await db().select().from(audit).where(eq(audit.targetId, ids.webhookA));
    expect(entry).toMatchObject({
      action: "job.resume",
      actorId,
      detail: { type: "webhook.deliver", status: "review", code: "webhook_http_500" },
    });
  });

  it("takes back a job whose process went away", async () => {
    expect(await resumeJob(manager, ids.stuck, {})).toMatchObject({ status: "queued" });
    expect(await stateOf(ids.stuck)).toMatchObject({ status: "queued", leaseUntil: null });
  });

  it("asks for consent before a dispatch that may have arrived runs again, and queues its reply", async () => {
    await expect(resumeJob(manager, ids.uncertainMail, {})).rejects.toMatchObject({
      code: "duplicate_risk",
      status: 409,
    });
    expect(await stateOf(ids.uncertainMail)).toMatchObject({ status: "review" });
    await resumeJob(manager, ids.uncertainMail, { acceptDuplicate: true });
    expect(await stateOf(ids.uncertainMail)).toMatchObject({ status: "queued" });
    const [message] = await db().select().from(messages).where(eq(messages.id, messageId));
    expect(message?.deliveryState).toBe("queued");
    expect(message?.source).not.toHaveProperty("deliveryError");
    const [entry] = await db().select().from(audit).where(eq(audit.targetId, ids.uncertainMail));
    expect(entry?.detail).toMatchObject({ acceptedDuplicate: true });
  });

  it("refuses work that is done, waiting, resumed elsewhere or not the caller's", async () => {
    await expect(resumeJob(manager, ids.done, {})).rejects.toMatchObject({ code: "conflict" });
    await expect(resumeJob(manager, ids.fresh, {})).rejects.toMatchObject({ code: "conflict" });
    await expect(resumeJob(manager, ids.agentRun, {})).rejects.toMatchObject({ code: "conflict" });
    await expect(resumeJob(stranger, ids.webhookB, {})).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(resumeJob(reader, ids.webhookB, {})).rejects.toMatchObject({ code: "not_found" });
    await expect(resumeJob(agent, ids.webhookB, {})).rejects.toMatchObject({ code: "not_found" });
    await expect(resumeJob(manager, randomUUID(), {})).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(resumeJob(manager, ids.webhookB, { force: true })).rejects.toThrow();
    expect(await stateOf(ids.webhookB)).toMatchObject({ status: "review" });
  });
});
