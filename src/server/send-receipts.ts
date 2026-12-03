import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { permits, type Principal } from "../domain/permissions";
import { outboundDedupKey, replyDedupKey } from "../domain/send-receipts";
import { db } from "./db";
import { jobs, tickets } from "./db/schema";
import { DomainError } from "./errors";
import { mayCompose } from "./outbound-mail";

export const sendReceiptResponse = z.object({
  receipt: z.object({ ticketId: z.uuid(), draft: z.boolean() }).nullable(),
});

// A receipt confirms acceptance by AIdesk, independently of mail delivery. Looking one up never creates a message.
export async function getSendReceipt(
  principal: Principal,
  rawProjectId: string,
  rawKey: string,
  rawTicketId: string | null,
) {
  const projectId = z.uuid().parse(rawProjectId);
  const key = z.uuid().parse(rawKey);
  const ticketId = rawTicketId === null ? null : z.uuid().parse(rawTicketId);
  if (principal.kind !== "human" || !permits(principal, projectId, "ticket.read")) {
    throw new DomainError("not_found", 404);
  }
  if (ticketId === null && !mayCompose(principal, projectId)) {
    throw new DomainError("forbidden", 403);
  }
  const dedupKey =
    ticketId === null ? outboundDedupKey(principal, projectId, key) : replyDedupKey(principal, key);
  const [record] = await db()
    .select({ payload: jobs.payload, type: jobs.type })
    .from(jobs)
    .where(and(eq(jobs.projectId, projectId), eq(jobs.dedupKey, dedupKey)));
  if (record?.payload.actorKind !== "human" || record.payload.actorId !== principal.id) {
    return { receipt: null };
  }
  const stored = z.uuid().safeParse(record.payload.ticketId);
  if (!stored.success || (ticketId !== null && stored.data !== ticketId)) {
    return { receipt: null };
  }
  if (
    ticketId !== null &&
    !permits(principal, projectId, record.type === "note.recorded" ? "ticket.note" : "ticket.reply")
  ) {
    throw new DomainError("forbidden", 403);
  }
  const [ticket] = await db()
    .select({ id: tickets.id })
    .from(tickets)
    .where(and(eq(tickets.id, stored.data), eq(tickets.projectId, projectId)));
  return {
    receipt: ticket ? { ticketId: ticket.id, draft: record.type === "draft.recorded" } : null,
  };
}
