import { eq, isNull, isNotNull, and, ne } from "drizzle-orm";
import { tickets } from "./db/schema";
import type { Principal } from "../domain/permissions";
import { assignmentFilter } from "../domain/inbox";

export function assignmentWhere(principal: Principal, input?: string) {
  if (!input) return undefined;
  const value = assignmentFilter.parse(input);
  switch (value) {
    case "mine":
      return eq(
        principal.kind === "human" ? tickets.assigneeUserId : tickets.assigneeAgentId,
        principal.id,
      );
    case "others":
      return principal.kind === "human"
        ? ne(tickets.assigneeUserId, principal.id)
        : isNotNull(tickets.assigneeUserId);
    case "unassigned":
      return and(isNull(tickets.assigneeUserId), isNull(tickets.assigneeAgentId));
    case "agents":
      return isNotNull(tickets.assigneeAgentId);
    default:
      return value.startsWith("user:")
        ? eq(tickets.assigneeUserId, value.slice(5))
        : eq(tickets.assigneeAgentId, value.slice(6));
  }
}
