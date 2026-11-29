import { z } from "zod";
import {
  connectionCreate,
  connectionDirections,
  connectionDisable,
  connectionKinds,
  connectionUpdate,
} from "../../../domain/connections";
import {
  createConnection,
  disableConnection,
  listConnections,
  testConnection,
  updateConnection,
} from "../../connections";
import * as out from "../schemas";
import type { Route } from "../route-types";
import { list, validateQuery, changeReply } from "../route-helpers";

export const ConnectionsRoutes: Route[] = [
  {
    id: "connections.list",
    mcp: { tool: "connections_list" },
    method: "GET",
    path: "/projects/{projectId}/connections",
    tag: "Connections",
    summary: "The connections of a project; secrets are never returned",
    access: "integration.manage",
    response: list(out.connectionOut),
    run: ({ principal, params }) => listConnections(principal, params.projectId ?? ""),
  },
  {
    id: "connections.create",
    mcp: {
      tool: "connections_create",
      input: {
        kind: z.enum(connectionKinds),
        direction: z.enum(connectionDirections),
        name: z.string(),
        config: z.record(z.string(), z.unknown()),
        secret: z.record(z.string(), z.unknown()).optional(),
        idempotencyKey: z.uuid().optional(),
      },
    },
    method: "POST",
    path: "/projects/{projectId}/connections",
    tag: "Connections",
    summary:
      "Define a connection. Applies at once (201) or becomes a proposal (202) for an agent under the review policy; with validate=true nothing is written (200). A new connection is a draft until a test succeeds",
    access: "integration.manage",
    query: validateQuery,
    body: connectionCreate,
    response: out.connectionResult,
    status: 201,
    alsoStatus: [200, 202],
    run: async ({ principal, params, query, input }) =>
      changeReply(
        await createConnection(principal, params.projectId ?? "", input, {
          validate: query.get("validate") === "true",
        }),
        201,
      ),
  },
  {
    id: "connections.update",
    mcp: { tool: "connections_update" },
    method: "PUT",
    path: "/projects/{projectId}/connections/{connectionId}",
    tag: "Connections",
    summary:
      "Change a connection: name, configuration and secret replace the stored values when present. The connection becomes a draft and has to pass a test again",
    access: "integration.manage",
    query: validateQuery,
    body: connectionUpdate,
    response: out.connectionResult,
    alsoStatus: [202],
    run: async ({ principal, params, query, input }) =>
      changeReply(
        await updateConnection(
          principal,
          params.projectId ?? "",
          params.connectionId ?? "",
          input,
          {
            validate: query.get("validate") === "true",
          },
        ),
        200,
      ),
  },
  {
    id: "connections.disable",
    mcp: { tool: "connections_disable" },
    method: "POST",
    path: "/projects/{projectId}/connections/{connectionId}/disable",
    tag: "Connections",
    summary: "Disable a connection so that nothing is read or sent through it",
    access: "integration.manage",
    query: validateQuery,
    body: connectionDisable,
    response: out.connectionResult,
    alsoStatus: [202],
    run: async ({ principal, params, query, input }) =>
      changeReply(
        await disableConnection(
          principal,
          params.projectId ?? "",
          params.connectionId ?? "",
          input,
          {
            validate: query.get("validate") === "true",
          },
        ),
        200,
      ),
  },
  {
    id: "connections.test",
    mcp: { tool: "connections_test" },
    method: "POST",
    path: "/projects/{projectId}/connections/{connectionId}/test",
    tag: "Connections",
    summary:
      "Check that the connection can be used (login, mailbox or bucket, token) and record ready or degraded with a code. Sends and reads no mail",
    access: "integration.manage",
    response: out.connectionTest,
    run: ({ principal, params }) =>
      testConnection(principal, params.projectId ?? "", params.connectionId ?? ""),
  },
];
