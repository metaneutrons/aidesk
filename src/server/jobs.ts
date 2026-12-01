import { deliverOperatorPushWakeup, operatorPushWakeupJobType } from "./operator-push";
import { operatorPushConfig } from "./operator-push-config";
import { prepareInboundSuggestion } from "./operator-suggestions";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db";
import { deliveryPaused } from "./env";
import { jobOfOpenProject } from "./archive";
import { ingress, jobs } from "./db/schema";
import { processIngress } from "./inbound";
import { syncImapJunk } from "./imap";
// Safe jobs can resume an expired lease. An automatic draft is optional, and
// a lost lease leaves its model call uncertain. Transient failures retry with
// jittered backoff, at most six
// attempts in about a day; permanent failures go to review.
const backoffMinutes = [1, 5, 30, 120, 360, 1440];
const leaseMs = 120_000;
const ingressPayload = z.object({ ingressId: z.uuid() });
const suggestionPayload = z.object({ ticketId: z.uuid() });
const ingressIdOf = (data: unknown) => {
  const result = ingressPayload.safeParse(data);
  if (!result.success) throw new Error("ingress_missing");
  return result.data.ingressId;
};
const handlers = {
  "mail.ingest": (data: unknown) => processIngress(ingressIdOf(data)),
  "mail.junk_sync": (data: unknown) => syncImapJunk(ingressIdOf(data)),
  "operator.suggestion": (data: unknown, projectId: string) =>
    prepareInboundSuggestion(projectId, suggestionPayload.parse(data).ticketId),
  [operatorPushWakeupJobType]: async (data: unknown) =>
    (await deliverOperatorPushWakeup(data, operatorPushConfig())).state,
} as const;
type IdempotentJob = keyof typeof handlers;
const types = Object.keys(handlers) as IdempotentJob[];
const retryAfterLease = types.filter((type) => type !== "operator.suggestion");
// A wake-up leaves the installation, so it waits while delivery is paused (DELIVERY_PAUSED, see env.ts).
const delivering: readonly IdempotentJob[] = [operatorPushWakeupJobType];
const permanent = new Set([
  "inbound_sender_missing",
  "ingress_missing",
  "invalid_job_payload",
  "imap_uidvalidity_changed",
  "imap_message_missing",
]);
// The state of an IMAP junk move is kept on the mail, so the junk view can
// show whether the original has followed.
async function recordJunkSync(ingressId: string, state: string, code?: string) {
  await db()
    .update(ingress)
    .set({
      origin: sql`coalesce(${ingress.origin}, '{}'::jsonb) || ${JSON.stringify({
        junkSync: { state, ...(code ? { code } : {}), at: new Date().toISOString() },
      })}::jsonb`,
    })
    .where(eq(ingress.id, ingressId));
}
// The worker runs any due job; a project scope keeps parallel tests apart.
export async function runIdempotentJob(
  scope: { projectId?: string } = {},
): Promise<{ type: string; outcome: string } | null> {
  const inScope = scope.projectId ? eq(jobs.projectId, scope.projectId) : undefined;
  await db()
    .update(jobs)
    .set({
      status: "review",
      leaseToken: null,
      leaseUntil: null,
      lastErrorCode: "expired_lease_attempt_limit",
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(jobs.status, "running"),
        inArray(jobs.type, types),
        sql`${jobs.leaseUntil} < now()`,
        or(eq(jobs.type, "operator.suggestion"), sql`${jobs.attempts} >= ${backoffMinutes.length}`),
        inScope,
      ),
    );
  // An expired lease is safe to resume for ingest, junk moves and opaque wakeups.
  // With retry budget remaining, requeue immediately. Other failures still use
  // the jittered backoff below.
  await db()
    .update(jobs)
    .set({ status: "retry", leaseToken: null, leaseUntil: null, updatedAt: new Date() })
    .where(
      and(
        eq(jobs.status, "running"),
        inArray(jobs.type, retryAfterLease),
        sql`${jobs.leaseUntil} < now()`,
        sql`${jobs.attempts} < ${backoffMinutes.length}`,
        inScope,
      ),
    );
  const claimable = deliveryPaused() ? types.filter((type) => !delivering.includes(type)) : types;
  const leaseToken = randomUUID();
  const job = await db().transaction(async (tx) => {
    const [due] = await tx
      .select()
      .from(jobs)
      .where(
        and(
          inArray(jobs.status, ["queued", "retry"]),
          inArray(jobs.type, claimable),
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
      })
      .where(eq(jobs.id, due.id))
      .returning();
    return claimed ?? null;
  });
  if (!job) return null;
  const type = job.type as IdempotentJob;
  const owned = and(eq(jobs.id, job.id), eq(jobs.leaseToken, leaseToken));
  const parsed = ingressPayload.safeParse(job.payload);
  try {
    const outcome = await handlers[type](job.payload, job.projectId);
    await db()
      .update(jobs)
      .set({ status: "succeeded", leaseUntil: null, updatedAt: new Date() })
      .where(owned);
    if (type === "mail.junk_sync" && parsed.success)
      await recordJunkSync(parsed.data.ingressId, "done");
    return { type, outcome };
  } catch (error) {
    const code =
      error instanceof z.ZodError
        ? "invalid_job_payload"
        : type === operatorPushWakeupJobType
          ? "push_delivery_failed"
          : error instanceof Error
            ? error.message.slice(0, 64)
            : "job_failed";
    const delay = backoffMinutes[job.attempts - 1];
    const final = permanent.has(code) || delay === undefined;
    await db()
      .update(jobs)
      .set(
        final
          ? { status: "review", lastErrorCode: code, leaseUntil: null, updatedAt: new Date() }
          : {
              status: "retry",
              lastErrorCode: code,
              leaseUntil: null,
              runAfter: new Date(Date.now() + delay * 60_000 * (0.8 + Math.random() * 0.4)),
              updatedAt: new Date(),
            },
      )
      .where(owned);
    if (type === "mail.junk_sync" && parsed.success)
      await recordJunkSync(parsed.data.ingressId, final ? "failed" : "retrying", code);
    return { type, outcome: `failed:${code}` };
  }
}
