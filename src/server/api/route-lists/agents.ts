import { z } from "zod";
import {
  createManagedAgent,
  issueAgentToken,
  issueInput,
  listAgentTokens,
  managedInput,
  revokeAgentToken,
} from "../../operations";
import * as out from "../schemas";
import type { Route } from "../route-types";
import { list } from "../route-helpers";

export const AgentsRoutes: Route[] = [
  {
    id: "agents.list",
    mcp: { not: "Tokens are managed by people" },
    method: "GET",
    path: "/projects/{projectId}/agents",
    tag: "Agents",
    summary: "List the agent tokens of a project (never the token itself)",
    access: "agent.manage",
    response: list(out.agentOut),
    run: ({ principal, params }) => listAgentTokens(principal, params.projectId ?? ""),
  },
  {
    id: "agents.issue",
    mcp: { not: "An agent cannot issue tokens, not even for itself" },
    method: "POST",
    path: "/projects/{projectId}/agents",
    tag: "Agents",
    summary: "Issue an agent token; it is shown once",
    access: "agent.manage",
    body: issueInput,
    response: out.issuedToken,
    status: 201,
    run: ({ principal, params, input }) =>
      issueAgentToken(principal, params.projectId ?? "", input),
  },
  {
    id: "agents.create_managed",
    mcp: { not: "An agent cannot create agents, not even one that the product runs" },
    method: "POST",
    path: "/projects/{projectId}/agents/managed",
    tag: "Agents",
    summary:
      "Create an agent that the product runs itself: it has no token, its grants are what a model working for it may do, and a ticket that is assigned to it queues a run",
    access: "agent.manage",
    body: managedInput,
    response: out.managedAgentOut,
    status: 201,
    run: ({ principal, params, input }) =>
      createManagedAgent(principal, params.projectId ?? "", input),
  },
  {
    id: "agents.revoke",
    mcp: { not: "Tokens are managed by people" },
    method: "POST",
    path: "/agents/{agentId}/revoke",
    tag: "Agents",
    summary: "Revoke an agent token",
    access: "agent.manage",
    response: z.object({ revoked: z.boolean() }),
    run: ({ principal, params }) => revokeAgentToken(principal, params.agentId ?? ""),
  },
];
