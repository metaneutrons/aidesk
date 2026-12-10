import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { projectTrashPolicyWrite, trashEntry, trashPolicy } from "../domain/trash";
import { allowedProjectIds, permits, type Principal } from "../domain/permissions";
import { db } from "./db";
import {
  audit,
  jobs,
  messages,
  operatorDrafts,
  projects,
  tickets,
  workspaceSettings,
} from "./db/schema";
import { cancelAgentRuns } from "./agent-runs";
import { lockErasureProject, eraseTrashedTicket, eraseTrashedTicketAsSystem } from "./erasure";
import { lockOperatorDrafts } from "./operator-drafts";
import { DomainError } from "./errors";
import { installationTrashPolicy, lockTrashPolicy, projectTrashDays } from "./trash-retention";

const id = z.uuid();
let policyKey = "ticket_trash_policy";
export const trashPolicyKey = (): string => policyKey;
// Test suites have separate workspaces in one database. They can isolate this
// installation setting just as the workspace controls do.
export function useTrashPolicyKey(name: string): void {
  policyKey = name;
}

function human(principal: Principal): void {
  if (principal.kind !== "human" || !principal.active) throw new DomainError("forbidden", 403);
}

function eraseAccess(principal: Principal, projectId: string): void {
  human(principal);
  if (!permits(principal, projectId, "data.erase")) throw new DomainError("not_found", 404);
}

// `projects` may name archived projects too. Trash stays readable in an
// archived project, while the normal active-project filters intentionally hide
// those projects from the inbox.
export async function listTrash(principal: Principal, requested: string[] = []) {
  const allowed = allowedProjectIds(principal, "ticket.read");
  const projects = requested.map((value) => id.parse(value));
  if (projects.some((project) => !allowed.includes(project)))
    throw new DomainError("not_found", 404);
  const visible = projects.length ? projects : allowed;
  if (!visible.length) return [];
  const rows = await db()
    .select({
      id: tickets.id,
      projectId: tickets.projectId,
      number: tickets.number,
      subject: tickets.subject,
      trashedAt: tickets.trashedAt,
    })
    .from(tickets)
    .where(and(inArray(tickets.projectId, visible), isNotNull(tickets.trashedAt)))
    .orderBy(asc(tickets.trashedAt), asc(tickets.number));
  return rows.flatMap(({ trashedAt, ...ticket }) =>
    trashedAt
      ? [
          trashEntry.parse({
            ...ticket,
            trashedAt: trashedAt.toISOString(),
            canErase:
              principal.kind === "human" && permits(principal, ticket.projectId, "data.erase"),
          }),
        ]
      : [],
  );
}

async function ticketProject(ticketId: string) {
  const [row] = await db()
    .select({ projectId: tickets.projectId })
    .from(tickets)
    .where(eq(tickets.id, id.parse(ticketId)));
  if (!row) throw new DomainError("not_found", 404);
  return row.projectId;
}

export async function moveTicketToTrash(principal: Principal, ticketId: string) {
  const parsed = id.parse(ticketId);
  const projectId = await ticketProject(parsed);
  eraseAccess(principal, projectId);
  return db().transaction(async (tx) => {
    await lockErasureProject(tx, projectId);
    const [ticket] = await tx
      .select({ trashedAt: tickets.trashedAt })
      .from(tickets)
      .where(and(eq(tickets.id, parsed), eq(tickets.projectId, projectId)))
      .for("update");
    if (!ticket) throw new DomainError("not_found", 404);
    if (ticket.trashedAt) return { trashed: true as const };
    const [lastTrash] = await tx
      .select({ detail: audit.detail })
      .from(audit)
      .where(
        and(
          eq(audit.projectId, projectId),
          eq(audit.targetId, parsed),
          eq(audit.action, "ticket.trash"),
        ),
      )
      .orderBy(desc(audit.createdAt))
      .limit(1);
    const previous =
      typeof lastTrash?.detail.trashedAt === "string"
        ? Date.parse(lastTrash.detail.trashedAt)
        : Number.NaN;
    const now = new Date(Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0));
    await tx
      .update(tickets)
      .set({
        trashedAt: now,
        revision: sql`${tickets.revision} + 1`,
        updatedAt: now,
      })
      .where(eq(tickets.id, parsed));
    const pendingMail = await tx
      .select({ id: jobs.id, payload: jobs.payload })
      .from(jobs)
      .where(
        and(
          eq(jobs.projectId, projectId),
          eq(jobs.type, "mail.send"),
          inArray(jobs.status, ["queued", "retry", "running"]),
          sql`${jobs.payload}->>'ticketId' = ${parsed}`,
          sql`(${jobs.payload}->>'handoffStartedAt' is null or ${jobs.payload}->>'handoffStartedAt' = 'null')`,
        ),
      );
    const pendingMessageIds = pendingMail.flatMap((job) => {
      const parsedMessageId = id.safeParse(job.payload.messageId);
      return parsedMessageId.success ? [parsedMessageId.data] : [];
    });
    if (pendingMail.length)
      await tx
        .update(jobs)
        .set({
          status: "cancelled",
          leaseToken: null,
          leaseUntil: null,
          lastErrorCode: "ticket_trashed",
          updatedAt: new Date(),
        })
        .where(
          inArray(
            jobs.id,
            pendingMail.map((job) => job.id),
          ),
        );
    if (pendingMessageIds.length)
      await tx
        .update(messages)
        .set({
          deliveryState: "skipped",
          source: sql`${messages.source} || '{"deliveryError":"ticket_trashed"}'::jsonb`,
        })
        .where(and(inArray(messages.id, pendingMessageIds), eq(messages.deliveryState, "queued")));
    await cancelAgentRuns(tx, parsed, "ticket_trashed");
    await tx.insert(audit).values({
      projectId,
      actorId: principal.id,
      action: "ticket.trash",
      targetId: parsed,
      detail: { trashedAt: now.toISOString() },
    });
    return { trashed: true as const };
  });
}

export async function restoreTrashedTicket(principal: Principal, ticketId: string) {
  const parsed = id.parse(ticketId);
  const projectId = await ticketProject(parsed);
  eraseAccess(principal, projectId);
  return db().transaction(async (tx) => {
    await lockErasureProject(tx, projectId);
    const operators = await tx
      .selectDistinct({ operatorId: operatorDrafts.operatorId })
      .from(operatorDrafts)
      .where(and(eq(operatorDrafts.ticketId, parsed), isNull(operatorDrafts.discardedAt)))
      .orderBy(asc(operatorDrafts.operatorId));
    for (const { operatorId } of operators) await lockOperatorDrafts(tx, operatorId);
    const [ticket] = await tx
      .select({ trashedAt: tickets.trashedAt })
      .from(tickets)
      .where(and(eq(tickets.id, parsed), eq(tickets.projectId, projectId)))
      .for("update");
    if (!ticket) throw new DomainError("not_found", 404);
    if (!ticket.trashedAt) return { restored: true as const };
    await tx
      .update(tickets)
      .set({ trashedAt: null, updatedAt: new Date() })
      .where(eq(tickets.id, parsed));
    await tx
      .update(operatorDrafts)
      .set({ change: sql`nextval('operator_draft_change')` })
      .where(and(eq(operatorDrafts.ticketId, parsed), isNull(operatorDrafts.discardedAt)));
    await tx.insert(audit).values({
      projectId,
      actorId: principal.id,
      action: "ticket.restore_from_trash",
      targetId: parsed,
      detail: { trashedAt: ticket.trashedAt.toISOString() },
    });
    return { restored: true as const };
  });
}

export async function purgeTrashedTicket(
  principal: Principal,
  ticketId: string,
  expectedTrashedAt: string,
) {
  return eraseTrashedTicket(principal, ticketId, expectedTrashedAt);
}

export const emptyTrashInput = z.strictObject({
  entries: z
    .array(z.strictObject({ ticketId: z.uuid(), expectedTrashedAt: z.iso.datetime() }))
    .min(1)
    .max(500),
});

// Empties the recycle bin as the person saw it: every listed ticket is erased with
// the same check as a single erasure, so a ticket that was restored, moved to the
// bin again or is out of the person's reach in the meantime stays and is counted
// as skipped.
export async function emptyTrash(principal: Principal, input: unknown) {
  if (principal.kind !== "human" || !principal.active) throw new DomainError("forbidden", 403);
  const { entries } = emptyTrashInput.parse(input);
  let erased = 0;
  let skipped = 0;
  for (const entry of entries) {
    try {
      await eraseTrashedTicket(principal, entry.ticketId, entry.expectedTrashedAt);
      erased += 1;
    } catch (error) {
      if (!(error instanceof DomainError) || !["conflict", "not_found"].includes(error.code))
        throw error;
      skipped += 1;
    }
  }
  return { erased, skipped };
}

export async function getTrashPolicy(principal: Principal) {
  human(principal);
  if (!principal.owner) throw new DomainError("forbidden", 403);
  return installationTrashPolicy(db(), policyKey);
}

export async function setTrashPolicy(principal: Principal, input: unknown) {
  human(principal);
  if (!principal.owner) throw new DomainError("forbidden", 403);
  const values = trashPolicy.parse(input);
  return db().transaction(async (tx) => {
    await lockTrashPolicy(tx);
    const before = await installationTrashPolicy(tx, policyKey);
    await tx
      .insert(workspaceSettings)
      .values({ key: policyKey, value: values, updatedBy: principal.id })
      .onConflictDoUpdate({
        target: workspaceSettings.key,
        set: { value: values, updatedBy: principal.id, updatedAt: new Date() },
      });
    await tx.insert(audit).values({
      actorId: principal.id,
      action: "workspace.trash_policy",
      targetId: policyKey,
      detail: { before, after: values },
    });
    return values;
  });
}

export async function getProjectTrashPolicy(principal: Principal, projectId: string) {
  const project = id.parse(projectId);
  eraseAccess(principal, project);
  const inherited = await installationTrashPolicy(db(), policyKey);
  const [policy] = await db()
    .select({ days: projectTrashDays(inherited.days) })
    .from(projects)
    .where(eq(projects.id, project));
  if (!policy) throw new DomainError("not_found", 404);
  return policy;
}

export async function setProjectTrashPolicy(
  principal: Principal,
  projectId: string,
  input: unknown,
) {
  const project = id.parse(projectId);
  eraseAccess(principal, project);
  const { days, expectedDays, confirmShorten } = projectTrashPolicyWrite.parse(input);
  return db().transaction(async (tx) => {
    await lockErasureProject(tx, project);
    await lockTrashPolicy(tx);
    const inherited = await installationTrashPolicy(tx, policyKey);
    const [before] = await tx
      .select({ days: projectTrashDays(inherited.days), archivedAt: projects.archivedAt })
      .from(projects)
      .where(eq(projects.id, project))
      .for("update");
    if (!before) throw new DomainError("not_found", 404);
    if (before.archivedAt) throw new DomainError("project_archived", 409);
    if (before.days !== expectedDays) throw new DomainError("stale_version", 409);
    if (days < before.days && !confirmShorten) throw new DomainError("conflict", 409);
    const after = { days };
    await tx
      .update(projects)
      .set({
        settings: sql`jsonb_set(${projects.settings}, '{trashPolicy}', ${JSON.stringify(after)}::jsonb)`,
        configVersion: sql`${projects.configVersion} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(projects.id, project));
    await tx.insert(audit).values({
      actorId: principal.id,
      projectId: project,
      action: "project.trash_policy",
      targetId: project,
      detail: { before: { days: before.days }, after },
    });
    return after;
  });
}

const cleanupBatch = 100;

// The worker removes a bounded number of tickets from the trash each pass. The
// deletion transaction repeats the timestamp check under the same row lock as
// erasure, so a restore that wins the race keeps the ticket.
export async function scanTrash(now: Date = new Date(), limit = cleanupBatch) {
  const inherited = await installationTrashPolicy(db(), policyKey);
  const before = sql`(${now.toISOString()}::timestamptz - ${projectTrashDays(inherited.days)} * interval '24 hours')`;
  const candidates = await db()
    .select({ id: tickets.id, projectId: tickets.projectId })
    .from(tickets)
    .innerJoin(projects, eq(tickets.projectId, projects.id))
    .where(and(isNotNull(tickets.trashedAt), lt(tickets.trashedAt, before)))
    .orderBy(asc(tickets.trashedAt), asc(tickets.id))
    .limit(Math.max(1, Math.min(1000, limit)));
  let purged = 0;
  for (const ticket of candidates) {
    try {
      const result = await eraseTrashedTicketAsSystem(ticket.projectId, ticket.id, policyKey, now);
      purged += result.counts.tickets;
    } catch (error) {
      if (!(error instanceof DomainError) || error.code !== "conflict") throw error;
    }
  }
  return { purged, candidates: candidates.length };
}
