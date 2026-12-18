import { saveMessageFiles, checkedFiles } from "./compose-attachments";
import { isDeepStrictEqual } from "node:util";
import {
  operatorDraftDiscard,
  operatorDraftSend,
  operatorDraftSyncQuery,
  operatorDraftWrite,
} from "../domain/operator-drafts";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { allowedProjectIds, permits, type Action, type Principal } from "../domain/permissions";
import { composeFiles } from "../domain/compose-attachments";
import { latestIncomingLanguage } from "../domain/translation";
import { supportedLocale } from "../domain/locale";
import { signed } from "../domain/profile";
import {
  outboundMailActions,
  outboundMailInput,
  outboundMailLimits,
  outboundStartKind,
} from "../domain/outbound-mail";
import { outboundDedupKey, replyDedupKey } from "../domain/send-receipts";
import { takeOver } from "./agent-runs";
import { workspaceControls } from "./controls";
import { composeConnection, composeProject } from "./outbound-mail";
import { emitEvent } from "./webhooks";
import { db } from "./db";
import {
  audit,
  connections,
  jobs,
  messages,
  operatorDrafts,
  projects,
  tickets,
  user,
} from "./db/schema";
import { DomainError } from "./errors";
import type { Tx } from "./changes";

type Draft = typeof operatorDrafts.$inferSelect;

function operatorDraftView({ operatorId: _operatorId, change: _change, ...draft }: Draft) {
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

export async function lockOperatorDrafts(tx: Tx, operatorId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${"operator-drafts:" + operatorId}, 0))`,
  );
}

// First emails have no ticket. Replies and notes follow the ticket's folder.
const outsideTrash = sql`not exists (select 1 from ${tickets} where ${tickets.id} = ${operatorDrafts.ticketId} and ${tickets.trashedAt} is not null)`;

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
        outsideTrash,
        isNull(operatorDrafts.discardedAt),
      ),
    )
    .orderBy(operatorDrafts.createdAt, operatorDrafts.id);
  return rows.filter((draft) => canReadOperatorDraft(principal, draft)).map(operatorDraftView);
}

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
        outsideTrash,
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
        changes: rows.map(operatorDraftView),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function findDraft(tx: Tx, principal: Principal, id: string) {
  const [row] = await tx
    .select()
    .from(operatorDrafts)
    .where(and(eq(operatorDrafts.id, id), outsideTrash))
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
        .where(
          and(
            eq(tickets.id, draft.ticketId),
            eq(tickets.projectId, draft.projectId),
            isNull(tickets.trashedAt),
          ),
        )
        .for("share");
      if (!ticket) throw new DomainError("not_found", 404);
      if (draft.baseTicketRevision > ticket.revision) throw new DomainError("invalid_input", 400);
    }

    const before = await findDraft(tx, principal, id);
    const attachments = draft.attachments ?? [];
    const filesChanged = !isDeepStrictEqual(before?.attachments ?? [], attachments);
    if (before?.attachments.length && draft.attachments === undefined)
      throw new DomainError("conflict", 409);
    if (filesChanged) await checkedFiles(attachments, tx, draft.projectId);
    const values = {
      attachments,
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
      return { outcome: "saved" as const, draft: operatorDraftView(created) };
    }
    if (
      before.projectId !== draft.projectId ||
      before.kind !== draft.kind ||
      before.ticketId !== ticketId
    )
      throw new DomainError("conflict", 409);

    const humanEdit =
      filesChanged ||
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
      return { outcome: "saved" as const, draft: operatorDraftView(before) };
    if (before.discardedAt || before.version !== draft.expectedVersion)
      return { outcome: "conflict" as const, draft: operatorDraftView(before) };
    if (identical) return { outcome: "saved" as const, draft: operatorDraftView(before) };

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
    return { outcome: "saved" as const, draft: operatorDraftView(saved) };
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
      return { outcome: "discarded" as const, draft: operatorDraftView(before) };
    if (before.discardedAt || before.version !== expectedVersion)
      return { outcome: "conflict" as const, draft: operatorDraftView(before) };

    const [discarded] = await tx
      .update(operatorDrafts)
      .set({
        contentMarkdown: "",
        attachments: [],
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
    return { outcome: "discarded" as const, draft: operatorDraftView(discarded) };
  });
}

// Claim a saved composition and create its existing message/job/receipt records
// in one transaction. A lost HTTP response can be replayed with the same key,
// while a different send of the consumed draft version conflicts.
export async function sendOperatorDraft(principal: Principal, rawId: string, input: unknown) {
  requireOperator(principal);
  const id = z.uuid().parse(rawId);
  const values = operatorDraftSend.parse(input);
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        draftId: id,
        expectedVersion: values.expectedVersion,
        expectedTicketRevision: values.expectedTicketRevision,
        language: values.language ?? null,
        resolve: values.resolve,
      }),
    )
    .digest("hex");

  return db().transaction(async (tx) => {
    await lockOperatorDrafts(tx, principal.id);
    const [locator] = await tx
      .select({
        projectId: operatorDrafts.projectId,
        kind: operatorDrafts.kind,
        ticketId: operatorDrafts.ticketId,
      })
      .from(operatorDrafts)
      .where(and(eq(operatorDrafts.id, id), eq(operatorDrafts.operatorId, principal.id)));
    if (!locator) throw new DomainError("not_found", 404);
    if (!canReadOperatorDraft(principal, locator)) throw new DomainError("not_found", 404);
    if (
      !draftActions[locator.kind].every((action) => permits(principal, locator.projectId, action))
    )
      throw new DomainError("forbidden", 403);
    if (values.resolve && locator.kind !== "reply") throw new DomainError("invalid_input", 400);
    if (values.resolve && !permits(principal, locator.projectId, "ticket.resolve"))
      throw new DomainError("forbidden", 403);

    const dedupKey =
      locator.kind === "firstEmail"
        ? outboundDedupKey(principal, locator.projectId, values.idempotencyKey)
        : replyDedupKey(principal, values.idempotencyKey);
    const [existing] = await tx
      .select({ projectId: jobs.projectId, payload: jobs.payload })
      .from(jobs)
      .where(eq(jobs.dedupKey, dedupKey));
    if (existing) {
      const ticketId = z.uuid().safeParse(existing.payload.ticketId);
      const messageId = z.uuid().safeParse(existing.payload.messageId);
      if (
        existing.projectId !== locator.projectId ||
        existing.payload.actorId !== principal.id ||
        existing.payload.actorKind !== "human" ||
        existing.payload.operatorDraftId !== id ||
        existing.payload.operatorDraftVersion !== values.expectedVersion ||
        existing.payload.fingerprint !== fingerprint ||
        !ticketId.success ||
        !messageId.success
      )
        throw new DomainError("conflict", 409);
      return {
        outcome: "sent" as const,
        id: messageId.data,
        ticketId: ticketId.data,
        duplicate: true,
      };
    }

    let project: typeof projects.$inferSelect | undefined;
    let ticket: typeof tickets.$inferSelect | undefined;
    let firstEmailConnection: string | null = null;
    if (locator.kind === "firstEmail") {
      const [sender] = await tx
        .select({ project: projects, connectionId: connections.id })
        .from(projects)
        .innerJoin(connections, composeConnection)
        .where(and(eq(projects.id, locator.projectId), composeProject))
        .for("share", { of: [projects, connections] });
      const controls = await workspaceControls(tx);
      if (!sender || controls.pauseOutgoing) throw new DomainError("conflict", 409);
      project = sender.project;
      firstEmailConnection = sender.connectionId;
    } else {
      const [foundProject] = await tx
        .select()
        .from(projects)
        .where(eq(projects.id, locator.projectId))
        .for("share");
      if (!foundProject) throw new DomainError("not_found", 404);
      if (foundProject.archivedAt) throw new DomainError("project_archived", 409);
      if (!locator.ticketId) throw new DomainError("not_found", 404);
      const [foundTicket] = await tx
        .select()
        .from(tickets)
        .where(
          and(
            eq(tickets.id, locator.ticketId),
            eq(tickets.projectId, locator.projectId),
            isNull(tickets.trashedAt),
          ),
        )
        .for("update");
      if (!foundTicket) throw new DomainError("not_found", 404);
      project = foundProject;
      ticket = foundTicket;
    }

    const [before] = await tx
      .select()
      .from(operatorDrafts)
      .where(and(eq(operatorDrafts.id, id), eq(operatorDrafts.operatorId, principal.id)))
      .for("update");
    if (!before) throw new DomainError("not_found", 404);
    if (
      before.projectId !== locator.projectId ||
      before.kind !== locator.kind ||
      before.ticketId !== locator.ticketId
    )
      throw new DomainError("conflict", 409);
    if (before.discardedAt || before.version !== values.expectedVersion)
      return { outcome: "conflict" as const, draft: operatorDraftView(before) };

    const files = composeFiles.parse(before.attachments);
    const markdown = z
      .string()
      .trim()
      .min(1)
      .max(outboundMailLimits.markdown)
      .parse(before.contentMarkdown);
    const messageId = randomUUID();
    let ticketId: string;
    let deliveryMarkdown: string;
    let expectedRevision: number;
    let connectionId: string | null;

    if (before.kind === "firstEmail") {
      if (
        values.expectedTicketRevision !== null ||
        values.language !== undefined ||
        values.resolve ||
        before.subject === null ||
        before.recipientEmail === null ||
        before.recipientName === null
      )
        throw new DomainError("invalid_input", 400);
      const email = outboundMailInput.parse({
        email: before.recipientEmail,
        ...(before.recipientName ? { name: before.recipientName } : {}),
        subject: before.subject,
        markdown,
        attachments: files,
        idempotencyKey: values.idempotencyKey,
      });
      const [author] = await tx
        .select({ name: user.name, displayName: user.displayName, signature: user.signature })
        .from(user)
        .where(eq(user.id, principal.id));
      if (!author) throw new DomainError("forbidden", 403);

      const [created] = await tx
        .insert(tickets)
        .values({
          projectId: before.projectId,
          subject: email.subject,
          requesterEmail: email.email,
          requesterName: email.name ?? email.email,
          language: project.defaultLanguage,
        })
        .returning({ id: tickets.id, number: tickets.number, revision: tickets.revision });
      if (!created) throw new DomainError("conflict", 409);
      ticketId = created.id;
      expectedRevision = created.revision;
      connectionId = firstEmailConnection;
      deliveryMarkdown = signed(email.markdown, author.signature);
      await tx.insert(messages).values({
        id: messageId,
        ticketId,
        authorType: "human",
        authorName: author.displayName ?? author.name,
        markdown: deliveryMarkdown,
        language: project.defaultLanguage,
        deliveryState: "queued",
        source: { kind: outboundStartKind },
      });
      await saveMessageFiles(tx, before.projectId, messageId, email.attachments);
      await tx.insert(jobs).values({
        projectId: before.projectId,
        type: "mail.send",
        status: "queued",
        dedupKey,
        payload: {
          fingerprint,
          ticketId,
          messageId,
          markdown: deliveryMarkdown,
          actorId: principal.id,
          actorKind: "human",
          expectedRevision,
          connectionId,
          resolve: false,
          operatorDraftId: id,
          operatorDraftVersion: values.expectedVersion,
        },
      });
      await tx.insert(audit).values({
        projectId: before.projectId,
        actorId: principal.id,
        action: "ticket.outbound",
        targetId: ticketId,
      });
      await emitEvent(tx, before.projectId, "ticket.created", {
        ticketId,
        number: created.number,
        subject: email.subject,
      });
    } else {
      if (
        !ticket ||
        values.expectedTicketRevision !== before.baseTicketRevision ||
        values.expectedTicketRevision !== ticket.revision ||
        before.baseTicketRevision !== ticket.revision
      )
        return { outcome: "conflict" as const, draft: operatorDraftView(before) };
      if (before.kind === "reply" && ticket.junkAt) throw new DomainError("conflict", 409);
      const currentProjectConnection = project.settings.outboundConnectionId;
      if (before.kind === "reply" && typeof currentProjectConnection !== "string")
        throw new DomainError("invalid_input", 400);
      const conversation = await tx
        .select({ authorType: messages.authorType, language: messages.language })
        .from(messages)
        .where(eq(messages.ticketId, ticket.id))
        .orderBy(messages.createdAt);
      const incomingLanguage = latestIncomingLanguage(conversation, ticket.language);
      if (
        before.kind === "reply" &&
        values.language !== undefined &&
        values.language !== ticket.language &&
        values.language !== incomingLanguage &&
        values.language !== supportedLocale(incomingLanguage)
      )
        throw new DomainError("invalid_input", 400);
      const language =
        values.language ?? (before.kind === "reply" ? incomingLanguage : ticket.language);
      const [author] = await tx
        .select({ name: user.name, displayName: user.displayName, signature: user.signature })
        .from(user)
        .where(eq(user.id, principal.id));
      if (!author) throw new DomainError("forbidden", 403);

      const [current] = await tx
        .update(tickets)
        .set({ revision: sql`${tickets.revision} + 1`, updatedAt: new Date() })
        .where(and(eq(tickets.id, ticket.id), eq(tickets.revision, values.expectedTicketRevision)))
        .returning({ revision: tickets.revision });
      if (!current) return { outcome: "conflict" as const, draft: operatorDraftView(before) };
      ticketId = ticket.id;
      expectedRevision = current.revision;
      connectionId =
        before.kind === "reply" && typeof currentProjectConnection === "string"
          ? currentProjectConnection
          : null;
      deliveryMarkdown = before.kind === "reply" ? signed(markdown, author.signature) : markdown;
      await tx.insert(messages).values({
        id: messageId,
        ticketId,
        authorType: "human",
        authorName: author.displayName ?? author.name,
        internal: before.kind === "note",
        markdown: deliveryMarkdown,
        language,
        deliveryState: before.kind === "note" ? "internal" : "queued",
      });
      await saveMessageFiles(tx, before.projectId, messageId, files);
      await tx.insert(jobs).values({
        projectId: before.projectId,
        type: before.kind === "note" ? "note.recorded" : "mail.send",
        status: before.kind === "note" ? "succeeded" : "queued",
        dedupKey,
        payload: {
          fingerprint,
          ticketId,
          messageId,
          markdown: deliveryMarkdown,
          actorId: principal.id,
          actorKind: "human",
          expectedRevision,
          connectionId,
          resolve: values.resolve,
          operatorDraftId: id,
          operatorDraftVersion: values.expectedVersion,
        },
      });
      await tx.insert(audit).values({
        projectId: before.projectId,
        actorId: principal.id,
        action: before.kind === "note" ? "ticket.note" : "ticket.reply",
        targetId: messageId,
      });
      if (before.kind === "reply") await takeOver(tx, ticket.id);
    }

    const [claimed] = await tx
      .update(operatorDrafts)
      .set({
        contentMarkdown: "",
        attachments: [],
        subject: null,
        recipientEmail: null,
        recipientName: null,
        snoozedUntil: null,
        discardedAt: new Date(),
        version: before.version + 1,
        change: sql`nextval('operator_draft_change')`,
      })
      .where(
        and(
          eq(operatorDrafts.id, id),
          eq(operatorDrafts.version, values.expectedVersion),
          isNull(operatorDrafts.discardedAt),
        ),
      )
      .returning({ id: operatorDrafts.id });
    if (!claimed) throw new DomainError("conflict", 409);
    return { outcome: "sent" as const, id: messageId, ticketId, duplicate: false };
  });
}
