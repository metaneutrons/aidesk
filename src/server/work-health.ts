import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  attentionMinutes,
  dispatchJobTypes,
  jobResumeInput,
  notResumableJobTypes,
  uncertainCodes,
  urgentConnectionCode,
  urgentMinutes,
  type projectWork,
  type workHealth,
  type workIncident,
} from "../domain/work-health";
import { allowedProjectIds, permits, type Principal } from "../domain/permissions";
import { workspaceControls } from "./controls";
import { db } from "./db";
import { audit, connections, ingress, jobs, messages, projects, tickets } from "./db/schema";
import { isolated } from "./env";
import { DomainError } from "./errors";

// The work that needs a person (see domain/work-health.ts), for the projects that the caller manages.
const overdue = sql`now() - make_interval(mins => ${attentionMinutes})`;
const expiredLease = and(eq(jobs.status, "running"), lt(jobs.leaseUntil, sql`now()`));
const waiting = and(inArray(jobs.status, ["queued", "retry"]), lt(jobs.runAfter, overdue));
const uncertainDispatch = and(
  inArray(jobs.type, [...dispatchJobTypes]),
  inArray(jobs.lastErrorCode, [...uncertainCodes]),
);
const iso = (value: unknown): string => new Date(value as string | Date).toISOString();
const resumable = (type: string) => !(notResumableJobTypes as readonly string[]).includes(type);

export async function getWorkHealth(principal: Principal): Promise<z.infer<typeof workHealth>> {
  const ids = allowedProjectIds(principal, "project.manage");
  const controls = await workspaceControls();
  const open = ids.length
    ? await db()
        .select({ id: projects.id, name: projects.name })
        .from(projects)
        .where(and(inArray(projects.id, ids), isNull(projects.archivedAt)))
    : [];
  const projectIds = open.map((project) => project.id);
  const result: z.infer<typeof projectWork>[] = [];
  if (projectIds.length) {
    const [jobCounts, incidents, mail, replies, failing] = await Promise.all([
      db()
        .select({
          projectId: jobs.projectId,
          stuck: sql<number>`count(*) filter (where ${expiredLease})::int`,
          backlog: sql<number>`count(*) filter (where ${waiting})::int`,
          oldest: sql<string | null>`min(${jobs.runAfter}) filter (where ${waiting})`,
          review: sql<number>`count(*) filter (where ${jobs.status} = 'review')::int`,
          uncertain: sql<number>`count(*) filter (where ${jobs.status} = 'review' and ${uncertainDispatch})::int`,
        })
        .from(jobs)
        .where(inArray(jobs.projectId, projectIds))
        .groupBy(jobs.projectId),
      db()
        .select({
          projectId: jobs.projectId,
          kind: sql<
            z.infer<typeof workIncident>["kind"]
          >`case when ${jobs.status} = 'running' then 'stuck' when ${uncertainDispatch} then 'uncertain' else 'review' end`,
          type: jobs.type,
          code: jobs.lastErrorCode,
          count: sql<number>`count(*)::int`,
          firstAt: sql<string>`min(${jobs.updatedAt})`,
          lastAt: sql<string>`max(${jobs.updatedAt})`,
          jobIds: sql<
            string[]
          >`(array_agg(${jobs.id} order by ${jobs.updatedAt}, ${jobs.id}))[1:5]`,
        })
        .from(jobs)
        .where(
          and(inArray(jobs.projectId, projectIds), or(eq(jobs.status, "review"), expiredLease)),
        )
        .groupBy(sql`1, 2, 3, 4`)
        .orderBy(sql`5 desc, 7 desc`),
      db()
        .select({
          projectId: ingress.projectId,
          count: sql<number>`count(*)::int`,
          oldest: sql<
            string | null
          >`min(${ingress.receivedAt}) filter (where ${ingress.state} = 'queued')`,
        })
        .from(ingress)
        .where(
          and(
            inArray(ingress.projectId, projectIds),
            or(
              eq(ingress.state, "review"),
              and(eq(ingress.state, "queued"), lt(ingress.receivedAt, overdue)),
            ),
          ),
        )
        .groupBy(ingress.projectId),
      db()
        .select({ projectId: tickets.projectId, count: sql<number>`count(*)::int` })
        .from(messages)
        .innerJoin(tickets, eq(tickets.id, messages.ticketId))
        .where(and(inArray(tickets.projectId, projectIds), eq(messages.deliveryState, "review")))
        .groupBy(tickets.projectId),
      db()
        .select({
          projectId: connections.projectId,
          id: connections.id,
          name: connections.name,
          kind: connections.kind,
          code: connections.lastErrorCode,
          since: connections.updatedAt,
        })
        .from(connections)
        .where(and(inArray(connections.projectId, projectIds), eq(connections.status, "degraded")))
        .orderBy(connections.name),
    ]);
    const byProject = <T extends { projectId: string }>(rows: T[], id: string) =>
      rows.filter((row) => row.projectId === id);
    const age = (value: string | null | undefined) =>
      value ? Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 1000)) : null;
    for (const project of open) {
      const counted = byProject(jobCounts, project.id)[0];
      const failingHere = byProject(failing, project.id);
      const waitingMail = byProject(mail, project.id)[0];
      const oldestBacklogSeconds = age(counted?.oldest);
      const oldestUnprocessedMailSeconds = age(waitingMail?.oldest);
      const counts = {
        stuck: counted?.stuck ?? 0,
        backlog: counted?.backlog ?? 0,
        review: counted?.review ?? 0,
        uncertain: counted?.uncertain ?? 0,
        unprocessedMail: waitingMail?.count ?? 0,
        failedReplies: byProject(replies, project.id)[0]?.count ?? 0,
        failingConnections: failingHere.length,
      };
      const urgent =
        counts.uncertain > 0 ||
        (oldestBacklogSeconds ?? 0) >= urgentMinutes * 60 ||
        (oldestUnprocessedMailSeconds ?? 0) >= urgentMinutes * 60 ||
        failingHere.some((row) => urgentConnectionCode.test(row.code ?? ""));
      const level = urgent
        ? ("urgent" as const)
        : Object.values(counts).some((value) => value > 0)
          ? ("attention" as const)
          : ("ok" as const);
      result.push({
        projectId: project.id,
        name: project.name,
        counts,
        oldestBacklogSeconds,
        oldestUnprocessedMailSeconds,
        level,
        incidents: byProject(incidents, project.id).map((row) => ({
          kind: row.kind,
          type: row.type,
          code: row.code,
          count: row.count,
          firstAt: iso(row.firstAt),
          lastAt: iso(row.lastAt),
          jobIds: row.jobIds,
          resumable: resumable(row.type),
        })),
        failingConnections: failingHere.map((row) => ({
          id: row.id,
          name: row.name,
          kind: row.kind,
          code: row.code,
          since: iso(row.since),
        })),
      });
    }
  }
  const alone = isolated();
  const status = result.some((project) => project.level === "urgent")
    ? ("urgent" as const)
    : alone || controls.pauseOutgoing || result.some((project) => project.level === "attention")
      ? ("attention" as const)
      : ("ok" as const);
  return {
    checkedAt: new Date().toISOString(),
    status,
    isolated: alone,
    outgoingPaused: controls.pauseOutgoing,
    projects: result.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

// Runs a job again that failed for good or whose process went away: it is queued with its attempts counted from
// zero, and a reply that it was to send is queued again. The worker checks everything again before it acts, as for
// any job. A dispatch that may have reached its provider is resumed only when the person accepts that it may arrive
// twice; the audit keeps that.
export async function resumeJob(principal: Principal, jobId: string, input: unknown) {
  const id = z.uuid().parse(jobId);
  const { acceptDuplicate } = jobResumeInput.parse(input);
  return db().transaction(async (tx) => {
    const [job] = await tx.select().from(jobs).where(eq(jobs.id, id)).for("update");
    if (!job || principal.kind !== "human" || !permits(principal, job.projectId, "project.manage"))
      throw new DomainError("not_found", 404);
    const stuck =
      job.status === "running" && job.leaseUntil !== null && job.leaseUntil.getTime() < Date.now();
    if ((job.status !== "review" && !stuck) || !resumable(job.type))
      throw new DomainError("conflict", 409);
    const uncertain =
      (dispatchJobTypes as readonly string[]).includes(job.type) &&
      ((uncertainCodes as readonly (string | null)[]).includes(job.lastErrorCode) ||
        (stuck && job.payload.handoffStartedAt != null));
    if (uncertain && acceptDuplicate !== true) throw new DomainError("duplicate_risk", 409);
    await tx
      .update(jobs)
      .set({
        status: "queued",
        attempts: 0,
        lastErrorCode: null,
        leaseToken: null,
        leaseUntil: null,
        runAfter: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(jobs.id, job.id));
    const messageId = job.type === "mail.send" ? job.payload.messageId : undefined;
    if (typeof messageId === "string")
      await tx
        .update(messages)
        .set({ deliveryState: "queued", source: sql`${messages.source} - 'deliveryError'` })
        .where(and(eq(messages.id, messageId), eq(messages.deliveryState, "review")));
    await tx.insert(audit).values({
      projectId: job.projectId,
      actorId: principal.id,
      action: "job.resume",
      targetId: job.id,
      detail: {
        type: job.type,
        status: job.status,
        code: job.lastErrorCode,
        ...(uncertain ? { acceptedDuplicate: true } : {}),
      },
    });
    return { id: job.id, type: job.type, status: "queued" as const };
  });
}
