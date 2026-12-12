import { heldObjectKey } from "./attachment-objects";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  messageErasureConfirm,
  messageErasureCounts,
  messageErasureOutOfReach,
} from "../domain/message-erasure";
import { permits, type Principal } from "../domain/permissions";
import { db } from "./db";
import {
  attachments,
  audit,
  ingress,
  jobs,
  messages,
  projectExports,
  tickets,
  translations,
} from "./db/schema";
import { DomainError } from "./errors";
import { lockErasureProject, removeObjects } from "./erasure";
import { exportJournalSoon, journalErasure } from "./erasure-journal";

type Tx = Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];
type Reader = Pick<Tx, "select">;
const id = z.uuid();

interface Scope {
  message: typeof messages.$inferSelect;
  ticket: typeof tickets.$inferSelect;
  attachments: (typeof attachments.$inferSelect)[];
  translations: (typeof translations.$inferSelect)[];
  ingress: (typeof ingress.$inferSelect)[];
  jobs: (typeof jobs.$inferSelect)[];
  outboundJobs: (typeof jobs.$inferSelect)[];
  counts: z.infer<typeof messageErasureCounts>;
  outOfReach: z.infer<typeof messageErasureOutOfReach>;
  pendingReplies: number;
}

function mayErase(principal: Principal, projectId: string): void {
  if (principal.kind !== "human" || !principal.active) throw new DomainError("forbidden", 403);
  if (!permits(principal, projectId, "data.erase")) throw new DomainError("not_found", 404);
}

const textArray = (values: string[]) =>
  sql`array[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;

async function readScope(reader: Reader, messageId: string): Promise<Scope | null> {
  const [found] = await reader
    .select({ message: messages, ticket: tickets })
    .from(messages)
    .innerJoin(tickets, eq(tickets.id, messages.ticketId))
    .where(eq(messages.id, messageId));
  if (!found) return null;
  const attachmentRows = await reader
    .select()
    .from(attachments)
    .where(eq(attachments.messageId, messageId))
    .orderBy(asc(attachments.position));
  const translationRows = await reader
    .select()
    .from(translations)
    .where(eq(translations.messageId, messageId));
  const ingressRows = found.message.rawObjectKey
    ? await reader
        .select()
        .from(ingress)
        .where(
          and(
            eq(ingress.projectId, found.ticket.projectId),
            eq(ingress.ticketId, found.ticket.id),
            eq(ingress.rawObjectKey, found.message.rawObjectKey),
          ),
        )
    : [];
  const attachmentIds = attachmentRows.map((row) => row.id);
  const translationIds = translationRows.map((row) => row.id);
  const ingressIds = ingressRows.map((row) => row.id);
  const related = or(
    sql`${jobs.payload}->>'messageId' = ${messageId}`,
    sql`${jobs.payload}->'event'->'data'->>'messageId' = ${messageId}`,
    attachmentIds.length
      ? sql`${jobs.payload}->>'attachmentId' = any(${textArray(attachmentIds)})`
      : undefined,
    translationIds.length
      ? sql`${jobs.payload}->>'translationId' = any(${textArray(translationIds)})`
      : undefined,
    ingressIds.length
      ? sql`${jobs.payload}->>'ingressId' = any(${textArray(ingressIds)})`
      : undefined,
  );
  const jobRows = await reader
    .select()
    .from(jobs)
    .where(and(eq(jobs.projectId, found.ticket.projectId), related))
    .orderBy(asc(jobs.id));
  const outboundRows = await reader
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.projectId, found.ticket.projectId),
        eq(jobs.type, "mail.send"),
        inArray(jobs.status, ["queued", "retry", "running"]),
        sql`${jobs.payload}->>'actorKind' is distinct from 'system'`,
        sql`${jobs.payload}->>'ticketId' = ${found.ticket.id}`,
      ),
    )
    .orderBy(asc(jobs.id));

  const originalKeys = [
    ...(found.message.rawObjectKey ? [found.message.rawObjectKey] : []),
    ...ingressRows.map((row) => row.rawObjectKey),
  ];
  const mailJobs = jobRows.filter((job) => job.type === "mail.send");
  const handedOff = mailJobs.some(
    (job) => typeof job.payload.handoffStartedAt === "string" && job.payload.handoffStartedAt,
  );
  const ambiguousLegacy = mailJobs.some(
    (job) => job.status === "running" && job.payload.handoffTracked !== true,
  );
  const mail =
    found.message.deliveryState === "sent"
      ? "sent"
      : handedOff || ambiguousLegacy
        ? "unknown"
        : "not_sent";
  const webhooks = jobRows.filter(
    (job) => job.type === "webhook.deliver" && ["running", "succeeded"].includes(job.status),
  ).length;
  const [exportsRow] = await reader
    .select({ count: sql<number>`count(*)::int` })
    .from(projectExports)
    .where(eq(projectExports.projectId, found.ticket.projectId));

  return {
    message: found.message,
    ticket: found.ticket,
    attachments: attachmentRows,
    translations: translationRows,
    ingress: ingressRows,
    jobs: jobRows,
    outboundJobs: outboundRows,
    counts: {
      attachments: attachmentRows.length,
      originals: new Set(originalKeys).size,
      translations: translationRows.length,
      ingress: ingressRows.length,
      jobs: jobRows.length,
    },
    outOfReach: {
      mail,
      webhooks,
      projectExports: exportsRow?.count ?? 0,
    },
    pendingReplies: outboundRows.filter(
      (job) => job.payload.messageId !== messageId && ["queued", "retry"].includes(job.status),
    ).length,
  };
}

async function findMessage(reader: Reader, messageId: string) {
  const [found] = await reader
    .select({ message: messages, ticket: tickets })
    .from(messages)
    .innerJoin(tickets, eq(tickets.id, messages.ticketId))
    .where(eq(messages.id, messageId));
  return found;
}

export async function previewMessageErasure(principal: Principal, messageId: string) {
  const message = id.parse(messageId);
  const found = await findMessage(db(), message);
  if (!found) throw new DomainError("not_found", 404);
  mayErase(principal, found.ticket.projectId);
  const scope = await readScope(db(), message);
  if (!scope) throw new DomainError("not_found", 404);
  return {
    ticket: {
      id: scope.ticket.id,
      number: scope.ticket.number,
      subject: scope.ticket.subject,
    },
    message: {
      id: scope.message.id,
      internal: scope.message.internal,
      deliveryState: scope.message.deliveryState,
      createdAt: scope.message.createdAt.toISOString(),
    },
    counts: scope.counts,
    outOfReach: scope.outOfReach,
    pendingReplies: scope.pendingReplies,
  };
}

export async function eraseMessage(principal: Principal, messageId: string, input: unknown) {
  const messageIdValue = id.parse(messageId);
  const { expected } = messageErasureConfirm.parse(input);

  const outcome = await db().transaction(async (tx) => {
    const found = await findMessage(tx, messageIdValue);
    if (!found) throw new DomainError("not_found", 404);
    mayErase(principal, found.ticket.projectId);
    await lockErasureProject(tx, found.ticket.projectId);
    const initial = await readScope(tx, messageIdValue);
    if (!initial) throw new DomainError("not_found", 404);

    // Lock the jobs before the ticket and message. A mail worker locks its job
    // before it updates the message after sending. Removing a queued job while
    // holding that lock prevents a worker from claiming it; a running job is
    // left alone and the person can retry after its outcome is known.
    const jobIds = [...new Set([...initial.jobs, ...initial.outboundJobs].map((job) => job.id))];
    const lockedJobs = jobIds.length
      ? await tx
          .select()
          .from(jobs)
          .where(inArray(jobs.id, jobIds))
          .orderBy(asc(jobs.id))
          .for("update")
      : [];
    const [lockedTicket] = await tx
      .select()
      .from(tickets)
      .where(eq(tickets.id, initial.ticket.id))
      .for("update");
    const [lockedMessage] = await tx
      .select()
      .from(messages)
      .where(and(eq(messages.id, messageIdValue), eq(messages.ticketId, initial.ticket.id)))
      .for("update");
    if (!lockedTicket || !lockedMessage) throw new DomainError("not_found", 404);

    const current = await readScope(tx, messageIdValue);
    if (!current) throw new DomainError("not_found", 404);
    // A draft may have been sent between the first read and the ticket lock.
    // Require a fresh preview instead of leaving a new outbound job behind.
    const lockedIds = new Set(lockedJobs.map((job) => job.id));
    if ([...current.jobs, ...current.outboundJobs].some((job) => !lockedIds.has(job.id)))
      throw new DomainError("stale_version", 409);
    if (
      JSON.stringify({
        counts: current.counts,
        outOfReach: current.outOfReach,
        pendingReplies: current.pendingReplies,
      }) !== JSON.stringify(expected)
    )
      throw new DomainError("stale_version", 409);
    if (
      current.jobs.some((job) => job.status === "running") ||
      current.outboundJobs.some((job) => job.status === "running")
    )
      throw new DomainError("conflict", 409);

    return removeMessage(tx, current, principal.id, "message.erase");
  });
  await exportJournalSoon();

  const objects = await removeObjects([...outcome.attachmentKeys, ...outcome.originalKeys]);
  return {
    counts: outcome.counts,
    objects,
    outOfReach: outcome.outOfReach,
    pendingReplies: outcome.pendingReplies,
  };
}

// Removes the message of a scope that was read under the lock of the project, with its jobs and ingress, wipes the
// detail of audit entries that name it, raises the revision of its ticket (queued replies that were written against
// the old one go to review) and records the erasure; a person's erasure also writes an entry of the journal.
async function removeMessage(
  tx: Tx,
  current: Scope,
  actor: string,
  action: "message.erase" | "erasure.reapply",
) {
  const messageIdValue = current.message.id;
  if (current.jobs.length)
    await tx.delete(jobs).where(
      inArray(
        jobs.id,
        current.jobs.map((job) => job.id),
      ),
    );
  if (current.ingress.length)
    await tx.delete(ingress).where(
      inArray(
        ingress.id,
        current.ingress.map((row) => row.id),
      ),
    );
  await tx
    .update(tickets)
    .set({ revision: sql`${tickets.revision} + 1`, updatedAt: new Date() })
    .where(eq(tickets.id, current.ticket.id));
  // Audit entries stay as facts, with details that name the erased content removed.
  await tx
    .update(audit)
    .set({ detail: {} })
    .where(
      and(
        eq(audit.projectId, current.ticket.projectId),
        or(
          eq(audit.targetId, messageIdValue),
          sql`${audit.detail}->>'messageId' = ${messageIdValue}`,
        ),
      ),
    );
  const [removed] = await tx
    .delete(messages)
    .where(and(eq(messages.id, messageIdValue), eq(messages.ticketId, current.ticket.id)))
    .returning({ id: messages.id });
  if (!removed) throw new DomainError("conflict", 409);
  await tx.insert(audit).values({
    projectId: current.ticket.projectId,
    actorId: actor,
    action,
    targetId: messageIdValue,
    detail: {
      ...(action === "erasure.reapply" ? { scope: "message" } : {}),
      counts: current.counts,
      outOfReach: current.outOfReach,
      pendingReplies: current.pendingReplies,
    },
  });
  if (action === "message.erase")
    await journalErasure(tx, current.ticket.projectId, "message", {
      ticketIds: [current.ticket.id],
      messageId: messageIdValue,
    });
  return {
    counts: current.counts,
    outOfReach: current.outOfReach,
    pendingReplies: current.pendingReplies,
    attachmentKeys: current.attachments.flatMap((row) => {
      const key = heldObjectKey(row);
      return key ? [key] : [];
    }),
    originalKeys: [
      ...(current.message.rawObjectKey ? [current.message.rawObjectKey] : []),
      ...current.ingress.map((row) => row.rawObjectKey),
    ],
  };
}

// After a restore: erases again a message of the journal that the restored database still holds.
export async function reapplyMessageErasure(messageId: string): Promise<{ messages: number }> {
  const outcome = await db().transaction(async (tx) => {
    const found = await findMessage(tx, messageId);
    if (!found) return null;
    await lockErasureProject(tx, found.ticket.projectId);
    const current = await readScope(tx, messageId);
    return current ? removeMessage(tx, current, "system", "erasure.reapply") : null;
  });
  if (!outcome) return { messages: 0 };
  await removeObjects([...outcome.attachmentKeys, ...outcome.originalKeys]);
  return { messages: 1 };
}
