import { assignmentFilter } from "../../../domain/inbox";
import { z } from "zod";
import { listOperatorQueue, operatorQueuePage } from "../../operator-queue";
import type { Route } from "../route-types";
import { projects } from "../route-helpers";
import { operatorInstance } from "./client-capabilities";

const operatorQueueResponse = operatorQueuePage.extend({ instanceId: z.string() });

export const OperatorQueueRoutes: Route[] = [
  {
    id: "tickets.queue",
    mcp: { not: "The queue is paged and merged by the client" },
    method: "GET",
    path: "/tickets/queue",
    tag: "Tickets",
    summary:
      "A stable page of due snoozes, stale human drafts, AI suggestions, unanswered tickets and first-email drafts",
    access: "ticket.read",
    query: z.object({
      assignment: assignmentFilter.optional(),
      project: projects,
      cursor: z.string().min(1).max(256).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
      sort: z.enum(["urgent", "newest"]).optional(),
    }),
    response: operatorQueueResponse,
    headers: { "Cache-Control": "private, no-store" },
    run: async ({ principal, query }) => ({
      ...(await listOperatorQueue(principal, {
        assignment: query.get("assignment") ?? undefined,
        projects: query.getAll("project").length ? query.getAll("project") : undefined,
        cursor: query.get("cursor") ?? undefined,
        limit: query.has("limit") ? Number(query.get("limit")) : undefined,
        sort: query.get("sort") === "newest" ? "newest" : undefined,
      })),
      instanceId: operatorInstance().id,
    }),
  },
];
