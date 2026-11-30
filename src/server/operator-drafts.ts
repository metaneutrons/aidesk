import { createHash } from "node:crypto";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { allowedProjectIds, permits, type Action, type Principal } from "../domain/permissions";
import { db } from "./db";
import { operatorDrafts, projects, tickets } from "./db/schema";
import { DomainError } from "./errors";
import { outboundMailActions, outboundMailLimits } from "../domain/outbound-mail";
import type { Tx } from "./changes";

const revision = z.number().int().min(1).max(2_147_483_647);
const timestamp = z.iso.datetime({ offset: true });
const draftContent = {
  contentMarkdown: z.string().max(outboundMailLimits.markdown),
  snoozedUntil: timestamp.nullable(),
};
const ticketDraft = {
  ...draftContent,
  kind: z.enum(["reply", "note"]),
  ticketId: z.uuid(),
  baseTicketRevision: revision,
};
const firstEmail = {
  ...draftContent,
  kind: z.literal("firstEmail"),
  subject: z.string().max(outboundMailLimits.subject),
  recipientEmail: z.union([z.email().max(254), z.literal("")]),
  recipientName: z.string().max(outboundMailLimits.name),
};
const writeFields = { projectId: z.uuid(), expectedVersion: revision.nullable() };
export const operatorDraftWrite = z.discriminatedUnion("kind", [
  z.strictObject({ ...writeFields, ...ticketDraft }),
  z.strictObject({ ...writeFields, ...firstEmail }),
]);
export const operatorDraftDiscard = z.strictObject({ expectedVersion: revision });
export const operatorDraftResponse = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  kind: z.enum(["reply", "note", "firstEmail"]),
  ticketId: z.uuid().nullable(),
  baseTicketRevision: revision.nullable(),
  contentMarkdown: draftContent.contentMarkdown,
  subject: firstEmail.subject.nullable(),
  recipientEmail: firstEmail.recipientEmail.nullable(),
  recipientName: firstEmail.recipientName.nullable(),
  snoozedUntil: timestamp.nullable(),
  version: revision,
  createdAt: timestamp,
  lastHumanEditAt: timestamp,
  discardedAt: timestamp.nullable(),
});

type Draft = typeof operatorDrafts.$inferSelect;

function draftView({ operatorId: _operatorId, change: _change, ...draft }: Draft) {
  return {
    ...draft,
    createdAt: draft.createdAt.toISOString(),
    lastHumanEditAt: draft.lastHumanEditAt.toISOString(),
    discardedAt: draft.discardedAt?.toISOString() ?? null,
    snoozedUntil: draft.snoozedUntil?.toISOString() ?? null,
  };
}

const draftActions = {
  reply: ["ticket.read", "ticket.reply"],
  note: ["ticket.read", "ticket.note"],
  firstEmail: outboundMailActions,
} satisfies Record<Draft["kind"], readonly Action[]>;

export function canReadOperatorDraft(
  principal: Principal,
  draft: Pick<Draft, "projectId" | "kind">,
) {
  return permits(principal, draft.projectId, "ticket.read");
}

export function requireOperator(principal: Principal) {
  if (!principal.active || principal.kind !== "human") throw new DomainError("forbidden", 403);
}

async function lockOperatorDrafts(tx: Tx, operatorId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${"operator-drafts:" + operatorId}, 0))`,
  );
}

export async function listOperatorDrafts(principal: Principal) {
  requireOperator(principal);
  const projectIds = allowedProjectIds(principal, "ticket.read");
  if (projectIds.length === 0) return [];
  const rows = await db()
    .select()
    .from(operatorDrafts)
    .where(
      and(
        eq(operatorDrafts.operatorId, principal.id),
        inArray(operatorDrafts.projectId, projectIds),
        isNull(operatorDrafts.discardedAt),
      ),
    )
    .orderBy(operatorDrafts.createdAt, operatorDrafts.id);
  return rows.filter((draft) => canReadOperatorDraft(principal, draft)).map(draftView);
}

export const operatorDraftSyncQuery = z.object({
  cursor: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{43}\.[0-9]{1,16}$/)
    .optional(),
});

export const operatorDraftSyncResponse = z.object({
  cursor: z.string(),
  reset: z.boolean(),
  activeIds: z.array(z.uuid()),
  changes: z.array(operatorDraftResponse),
});

export async function syncOperatorDrafts(principal: Principal, rawCursor: string | undefined) {
  requireOperator(principal);
  const { cursor } = operatorDraftSyncQuery.parse({ cursor: rawCursor });
  const projectIds = allowedProjectIds(principal, "ticket.read").sort();
  const scope = createHash("sha256")
    .update(JSON.stringify([principal.id, projectIds]))
    .digest("base64url");
  const [requestedScope, requestedChange] = cursor?.split(".") ?? [];
  const reset = requestedScope !== scope;
  const after = reset ? 0 : Number(requestedChange);
  if (!Number.isSafeInteger(after)) throw new DomainError("invalid_input", 400);
  if (!projectIds.length) return { cursor: `${scope}.0`, reset, activeIds: [], changes: [] };

  return db().transaction(
    async (tx) => {
      // Read the manifest and changed content from one snapshot. The manifest
      // also reconciles drafts removed by a ticket/project erasure or scope loss.
      const visible = and(
        eq(operatorDrafts.operatorId, principal.id),
        inArray(operatorDrafts.projectId, projectIds),
      );
      const live = and(visible, isNull(operatorDrafts.discardedAt));
      const [latestRow] = await tx
        .select({ change: sql<number>`max(${operatorDrafts.change})`.mapWith(Number) })
        .from(operatorDrafts)
        .where(visible);
      const latest = latestRow?.change ?? 0;
      const resetSnapshot = reset || after > latest;
      const [manifest, rows] = await Promise.all([
        tx
          .select({ id: operatorDrafts.id })
          .from(operatorDrafts)
          .where(live)
          .orderBy(operatorDrafts.change),
        tx
          .select()
          .from(operatorDrafts)
          .where(resetSnapshot ? live : and(visible, gt(operatorDrafts.change, after)))
          .orderBy(operatorDrafts.change),
      ]);
      return {
        cursor: `${scope}.${String(latest)}`,
        reset: resetSnapshot,
        activeIds: manifest.map((row) => row.id),
        changes: rows.map(draftView),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function findDraft(tx: Tx, principal: Principal, id: string) {
  const [row] = await tx
    .select()
    .from(operatorDrafts)
    .where(eq(operatorDrafts.id, id))
    .for("update");
  if (row && (row.operatorId !== principal.id || !canReadOperatorDraft(principal, row)))
    throw new DomainError("not_found", 404);
  return row;
}

export async function putOperatorDraft(principal: Principal, rawId: string, input: unknown) {
  requireOperator(principal);
  const id = z.uuid().parse(rawId);
  const draft = operatorDraftWrite.parse(input);
  if (!draftActions[draft.kind].every((action) => permits(principal, draft.projectId, action)))
    throw new DomainError("forbidden", 403);

  return db().transaction(async (tx) => {
    await lockOperatorDrafts(tx, principal.id);
    const [project] = await tx
      .select({ archivedAt: projects.archivedAt })
      .from(projects)
      .where(eq(projects.id, draft.projectId))
      .for("share");
    if (!project) throw new DomainError("not_found", 404);
    if (project.archivedAt) throw new DomainError("project_archived", 409);

    const ticketId = draft.kind === "firstEmail" ? null : draft.ticketId;
    if (draft.kind !== "firstEmail") {
      const [ticket] = await tx
        .select({ revision: tickets.revision })
        .from(tickets)
        .where(and(eq(tickets.id, draft.ticketId), eq(tickets.projectId, draft.projectId)));
      if (!ticket) throw new DomainError("not_found", 404);
      if (draft.baseTicketRevision > ticket.revision) throw new DomainError("invalid_input", 400);
    }

    const before = await findDraft(tx, principal, id);
    const values = {
      subject: draft.kind === "firstEmail" ? draft.subject : null,
      recipientName: draft.kind === "firstEmail" ? draft.recipientName : null,
      recipientEmail: draft.kind === "firstEmail" ? draft.recipientEmail : null,
      baseTicketRevision: draft.kind === "firstEmail" ? null : draft.baseTicketRevision,
      contentMarkdown: draft.contentMarkdown,
      snoozedUntil: draft.snoozedUntil ? new Date(draft.snoozedUntil) : null,
    };

    if (!before) {
      if (draft.expectedVersion !== null) throw new DomainError("not_found", 404);
      const [created] = await tx
        .insert(operatorDrafts)
        .values({
          id,
          operatorId: principal.id,
          projectId: draft.projectId,
          kind: draft.kind,
          ticketId,
          ...values,
        })
        .onConflictDoNothing()
        .returning();
      if (!created) throw new DomainError("conflict", 409);
      return { outcome: "saved" as const, draft: draftView(created) };
    }
    if (
      before.projectId !== draft.projectId ||
      before.kind !== draft.kind ||
      before.ticketId !== ticketId
    )
      throw new DomainError("conflict", 409);

    const humanEdit =
      before.contentMarkdown !== values.contentMarkdown ||
      before.subject !== values.subject ||
      before.recipientEmail !== values.recipientEmail ||
      before.recipientName !== values.recipientName;
    const identical =
      !humanEdit &&
      before.baseTicketRevision === values.baseTicketRevision &&
      before.snoozedUntil?.getTime() === values.snoozedUntil?.getTime();
    if (
      !before.discardedAt &&
      identical &&
      ((draft.expectedVersion === null && before.version === 1) ||
        (draft.expectedVersion !== null && before.version === draft.expectedVersion + 1))
    )
      return { outcome: "saved" as const, draft: draftView(before) };
    if (before.discardedAt || before.version !== draft.expectedVersion)
      return { outcome: "conflict" as const, draft: draftView(before) };
    if (identical) return { outcome: "saved" as const, draft: draftView(before) };

    const [saved] = await tx
      .update(operatorDrafts)
      .set({
        ...values,
        version: before.version + 1,
        change: sql`nextval('operator_draft_change')`,
        lastHumanEditAt: humanEdit ? new Date() : before.lastHumanEditAt,
      })
      .where(eq(operatorDrafts.id, id))
      .returning();
    if (!saved) throw new DomainError("conflict", 409);
    return { outcome: "saved" as const, draft: draftView(saved) };
  });
}

export async function discardOperatorDraft(principal: Principal, rawId: string, input: unknown) {
  requireOperator(principal);
  const id = z.uuid().parse(rawId);
  const { expectedVersion } = operatorDraftDiscard.parse(input);
  return db().transaction(async (tx) => {
    await lockOperatorDrafts(tx, principal.id);
    const before = await findDraft(tx, principal, id);
    if (!before) throw new DomainError("not_found", 404);
    if (before.discardedAt && before.version === expectedVersion + 1)
      return { outcome: "discarded" as const, draft: draftView(before) };
    if (before.discardedAt || before.version !== expectedVersion)
      return { outcome: "conflict" as const, draft: draftView(before) };

    const [discarded] = await tx
      .update(operatorDrafts)
      .set({
        contentMarkdown: "",
        subject: null,
        recipientEmail: null,
        recipientName: null,
        snoozedUntil: null,
        discardedAt: new Date(),
        version: before.version + 1,
        change: sql`nextval('operator_draft_change')`,
      })
      .where(eq(operatorDrafts.id, id))
      .returning();
    if (!discarded) throw new DomainError("conflict", 409);
    return { outcome: "discarded" as const, draft: draftView(discarded) };
  });
}
