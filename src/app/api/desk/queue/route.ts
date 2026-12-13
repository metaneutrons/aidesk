import { and, eq, inArray, isNull } from "drizzle-orm";
import { failure } from "../../../../server/api/router";
import { db } from "../../../../server/db";
import { operatorDrafts, tickets } from "../../../../server/db/schema";
import { DomainError } from "../../../../server/errors";
import { operatorWorkspaceEnabled } from "../../../../server/env";
import { listOperatorQueue } from "../../../../server/operator-queue";
import { identify } from "../../../../server/principal";

export async function GET(request: Request) {
  try {
    if (!operatorWorkspaceEnabled()) throw new DomainError("not_found", 404);
    const principal = await identify(request.headers);
    const query = new URL(request.url).searchParams;
    const projectIds = query.getAll("project");
    const page = await listOperatorQueue(principal, {
      assignment: query.get("assignment") ?? undefined,
      projects: projectIds,
      cursor: query.get("cursor") ?? undefined,
      limit: 30,
      sort: query.get("sort") === "newest" ? "newest" : undefined,
    });
    const ticketIds = page.items.flatMap(({ ticketId }) => (ticketId ? [ticketId] : []));
    const draftIds = page.items.flatMap(({ ticketId, draftId }) =>
      !ticketId && draftId ? [draftId] : [],
    );
    const [ticketRows, draftRows] = await Promise.all([
      ticketIds.length
        ? db()
            .select()
            .from(tickets)
            .where(and(inArray(tickets.id, ticketIds), isNull(tickets.junkAt)))
        : [],
      draftIds.length
        ? db()
            .select({
              id: operatorDrafts.id,
              subject: operatorDrafts.subject,
              name: operatorDrafts.recipientName,
              email: operatorDrafts.recipientEmail,
            })
            .from(operatorDrafts)
            .where(
              and(
                inArray(operatorDrafts.id, draftIds),
                eq(operatorDrafts.operatorId, principal.id),
                isNull(operatorDrafts.discardedAt),
              ),
            )
        : [],
    ]);
    const visibleTickets = new Map(ticketRows.map((ticket) => [ticket.id, ticket]));
    const visibleDrafts = new Map(draftRows.map((draft) => [draft.id, draft]));
    const items = page.items.flatMap((item) => {
      const row = item.ticketId ? visibleTickets.get(item.ticketId) : undefined;
      const draft = !item.ticketId && item.draftId ? visibleDrafts.get(item.draftId) : undefined;
      if (row?.projectId !== item.projectId && !draft) return [];
      return [
        {
          ...item,
          ticket: row ? { ...row, snippet: null } : null,
          draftSubject: draft?.subject?.trim() ? draft.subject : null,
          draftRecipient: (draft?.name?.trim() ? draft.name : draft?.email?.trim()) ?? null,
        },
      ];
    });
    return Response.json({ ...page, items }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return failure(error);
  }
}
