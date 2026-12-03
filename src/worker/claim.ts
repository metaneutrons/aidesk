import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../server/db";
import { jobOfOpenProject } from "../server/archive";
import { jobs, messages, projects, tickets } from "../server/db/schema";
// The queue of one kind of job that is read file by file: take the next due job under
// a lease, give it back when its worker disappeared, and finish it with a status.
// A failure of the machinery around a job (the storage does not answer) is tried
// again after a pause, and after the last attempt the job goes to review.
export const maxAttempts = 5;
export const backoffSeconds = [30, 120, 600, 3600];
export type Job = typeof jobs.$inferSelect;
type Tx = Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];
export interface Claimed {
  job: Job;
  finish: (set: Partial<typeof jobs.$inferInsert>, outcome: string) => Promise<void>;
  // The machinery failed: queue the job again after a pause, or send it to review.
  retry: (code: string) => Promise<void>;
  // The project was archived after this job was claimed but before its mail handoff.
  deferForArchive: () => Promise<void>;
  beginHandoff: () => Promise<boolean>;
}

// Serialize the point at which a worker commits to handing mail to a provider
// with archiveProject's project-row lock. The durable marker makes a lost
// worker lease conservative: once this point has been crossed, do not replay.
export async function beginMailHandoff(
  job: Pick<Job, "id" | "projectId" | "payload" | "type">,
  leaseToken: string,
): Promise<boolean> {
  return db().transaction(async (tx) => {
    const [project] = await tx
      .select({ archivedAt: projects.archivedAt })
      .from(projects)
      .where(eq(projects.id, job.projectId))
      .for("update");
    if (!project || project.archivedAt) return false;
    if (job.type === "mail.send") {
      const payload = z
        .object({
          ticketId: z.uuid(),
          messageId: z.uuid(),
          expectedRevision: z.number().int(),
          actorKind: z.enum(["human", "agent", "system"]),
        })
        .safeParse(job.payload);
      if (!payload.success) throw new Error("ticket_changed_before_handoff");
      const [ticket] = await tx
        .select({
          revision: tickets.revision,
          junkAt: tickets.junkAt,
          trashedAt: tickets.trashedAt,
        })
        .from(tickets)
        .where(and(eq(tickets.id, payload.data.ticketId), eq(tickets.projectId, job.projectId)))
        .for("update");
      const [message] = await tx
        .select({ internal: messages.internal, deliveryState: messages.deliveryState })
        .from(messages)
        .where(
          and(
            eq(messages.id, payload.data.messageId),
            eq(messages.ticketId, payload.data.ticketId),
          ),
        )
        .for("update");
      if (
        !ticket ||
        !message ||
        message.internal ||
        message.deliveryState !== "queued" ||
        ticket.junkAt !== null ||
        ticket.trashedAt !== null ||
        (payload.data.actorKind !== "system" && ticket.revision !== payload.data.expectedRevision)
      )
        throw new Error("ticket_changed_before_handoff");
    }
    if (job.type === "notify.mail") {
      const ticketId = z.uuid().safeParse(job.payload.ticketId);
      if (!ticketId.success) throw new Error("notification_ticket_unavailable");
      const [ticket] = await tx
        .select({ trashedAt: tickets.trashedAt })
        .from(tickets)
        .where(and(eq(tickets.id, ticketId.data), eq(tickets.projectId, job.projectId)))
        .for("share");
      if (!ticket || ticket.trashedAt) throw new Error("notification_ticket_unavailable");
    }
    const [owned] = await tx
      .update(jobs)
      .set({
        payload: { ...job.payload, handoffStartedAt: new Date().toISOString() },
        updatedAt: new Date(),
      })
      .where(and(eq(jobs.id, job.id), eq(jobs.leaseToken, leaseToken), eq(jobs.status, "running")))
      .returning({ id: jobs.id });
    if (!owned) throw new Error("dispatch_lease_lost");
    return true;
  });
}

// Archive holds an otherwise safe, unstarted job. Do not count a lock wait as
// an attempt or consume its retry budget.
export async function deferMailBeforeHandoff(jobId: string, leaseToken: string): Promise<void> {
  await db()
    .update(jobs)
    .set({
      status: "queued",
      attempts: sql`greatest(${jobs.attempts} - 1, 0)`,
      leaseToken: null,
      leaseUntil: null,
      runAfter: sql`now()`,
      lastErrorCode: null,
      payload: sql`jsonb_set(jsonb_set(${jobs.payload}, '{handoffTracked}', 'true'::jsonb, true), '{handoffStartedAt}', 'null'::jsonb, true)`,
      updatedAt: new Date(),
    })
    .where(and(eq(jobs.id, jobId), eq(jobs.leaseToken, leaseToken), eq(jobs.status, "running")));
}
// Recover expired claims consistently for all worker types. A mail job from
// before tracking was added is ambiguous and goes to review. New claims that
// expired before the boundary are safe to retry, within the normal attempt cap.
export async function recoverExpiredClaims(
  type: string,
  scope?: { projectId: string },
  onReview?: (tx: Tx, job: Job) => Promise<void>,
): Promise<Job[]> {
  return db().transaction(async (tx) => {
    const inScope = scope ? eq(jobs.projectId, scope.projectId) : undefined;
    const expired = and(
      eq(jobs.status, "running"),
      eq(jobs.type, type),
      sql`${jobs.leaseUntil} < now()`,
      inScope,
    );
    const tracksHandoff = ["mail.send", "mail.test", "notify.mail"].includes(type);
    const uncertain = tracksHandoff
      ? sql`((${jobs.payload}->>'handoffTracked') is distinct from 'true' or (${jobs.payload}->>'handoffStartedAt') is not null)`
      : sql`false`;
    const unstarted = tracksHandoff
      ? sql`(${jobs.payload}->>'handoffTracked') = 'true' and (${jobs.payload}->>'handoffStartedAt') is null`
      : sql`true`;
    const ambiguous = await tx
      .update(jobs)
      .set({
        status: "review",
        leaseToken: null,
        leaseUntil: null,
        lastErrorCode: "expired_dispatch_lease",
        updatedAt: new Date(),
      })
      .where(and(expired, uncertain))
      .returning();
    const exhausted = await tx
      .update(jobs)
      .set({
        status: "review",
        leaseToken: null,
        leaseUntil: null,
        lastErrorCode: "expired_lease_attempt_limit",
        updatedAt: new Date(),
      })
      .where(and(expired, unstarted, sql`${jobs.attempts} >= ${maxAttempts}`))
      .returning();
    await tx
      .update(jobs)
      .set({ status: "queued", leaseToken: null, leaseUntil: null, runAfter: sql`now()` })
      .where(and(expired, unstarted, sql`${jobs.attempts} < ${maxAttempts}`));
    const review = [...ambiguous, ...exhausted];
    for (const job of review) await onReview?.(tx, job);
    return review;
  });
}
export async function claimJob(
  type: string,
  leaseMs: number,
  scope?: { projectId: string },
): Promise<Claimed | null> {
  const inScope = scope ? eq(jobs.projectId, scope.projectId) : undefined;
  await recoverExpiredClaims(type, scope);
  const leaseToken = randomUUID();
  const job = await db().transaction(async (tx) => {
    const [due] = await tx
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.status, "queued"),
          eq(jobs.type, type),
          sql`${jobs.runAfter} <= now()`,
          jobOfOpenProject,
          inScope,
        ),
      )
      .orderBy(jobs.runAfter)
      .limit(1)
      .for("update", { skipLocked: true });
    if (!due) return null;
    const [claimed] = await tx
      .update(jobs)
      .set({
        status: "running",
        leaseToken,
        leaseUntil: new Date(Date.now() + leaseMs),
        attempts: due.attempts + 1,
        ...(type === "notify.mail"
          ? { payload: { ...due.payload, handoffTracked: true, handoffStartedAt: null } }
          : {}),
      })
      .where(eq(jobs.id, due.id))
      .returning();
    return claimed ?? null;
  });
  if (!job) return null;
  const owned = and(
    eq(jobs.id, job.id),
    eq(jobs.leaseToken, leaseToken),
    eq(jobs.status, "running"),
  );
  const finish: Claimed["finish"] = async (set, outcome) => {
    await db().update(jobs).set(set).where(owned);
    console.log(JSON.stringify({ event: type, jobId: job.id, outcome }));
  };
  const retry: Claimed["retry"] = async (code) => {
    const last = job.attempts >= maxAttempts;
    await finish(
      last
        ? {
            status: "review",
            leaseUntil: null,
            lastErrorCode: code,
            payload: { ...job.payload, handoffTracked: true, handoffStartedAt: null },
          }
        : {
            status: "queued",
            leaseUntil: null,
            lastErrorCode: code,
            payload: { ...job.payload, handoffTracked: true, handoffStartedAt: null },
            runAfter: new Date(
              Date.now() + 1000 * (backoffSeconds[job.attempts - 1] ?? backoffSeconds.at(-1) ?? 60),
            ),
          },
      last ? "review" : "retry",
    );
  };
  const deferForArchive: Claimed["deferForArchive"] = () =>
    deferMailBeforeHandoff(job.id, leaseToken);
  const beginHandoff: Claimed["beginHandoff"] = () => beginMailHandoff(job, leaseToken);
  return { job, finish, retry, deferForArchive, beginHandoff };
}
