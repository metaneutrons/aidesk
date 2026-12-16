import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { identify } from "./principal";
import { DomainError } from "./errors";
import { env } from "./env";
import { allowedProjectIds, isAction, permits, type Principal } from "../domain/permissions";
import { errorOf } from "./api/router";
import { Reply } from "./api/reply";
import { agentGuide } from "./api/guide";
import { routes, type Route } from "./api/routes";
// The tools of the route table: every route that offers a tool becomes one, for
// a caller who holds its action in at least one project. A tool takes the path
// parameters, the query and the body of its route as one set of arguments, runs
// the same operation as REST and answers with the same JSON. A failure comes
// back as a result that names the field, so a client can correct its call.
function registerRouteTools(server: McpServer, principal: Principal) {
  for (const route of routes) {
    // A file is not a tool result; no binary route is offered.
    if (route.binary || !("tool" in route.mcp)) continue;
    const { requires } = route.mcp;
    if (
      !isAction(route.access) ||
      !allowedProjectIds(principal, route.access).some((projectId) =>
        (requires ?? []).every((action) => permits(principal, projectId, action)),
      )
    )
      continue;
    const names = [...route.path.matchAll(/\{(\w+)\}/g)].map((found) => found[1] ?? "");
    const queryShape = route.query?.shape ?? {};
    const bodyShape = route.body instanceof z.ZodObject ? route.body.shape : {};
    const shape: z.ZodRawShape = {
      ...Object.fromEntries(
        names.map((name) => [name, name.endsWith("Id") ? z.uuid() : z.string()]),
      ),
      ...queryShape,
      ...(route.mcp.input ?? bodyShape),
    };
    server.registerTool(
      route.mcp.tool,
      { description: route.summary, inputSchema: shape },
      async (args: Record<string, unknown>) => {
        try {
          return await callRoute(route, principal, args, names, Object.keys(queryShape));
        } catch (error) {
          const { body } = errorOf(error);
          return {
            isError: true,
            content: [{ type: "text" as const, text: JSON.stringify(body) }],
          };
        }
      },
    );
  }
}
const legacyAdapters: Record<
  string,
  {
    aliases?: Record<string, string>;
    query?: string[];
    description?: string;
  }
> = {
  "projects.list": {
    // `projects_list` has always taken no arguments. The route's archived
    // query stays available to REST without changing this tool contract.
    query: [],
    description: "List projects explicitly granted to this agent.",
  },
  "tickets.list": {
    aliases: { projectIds: "project" },
    description: "List authorized tickets by oldest unanswered receipt.",
  },
  "tickets.search": {
    aliases: { query: "q", projectIds: "project" },
    description: "Search authorized tickets by subject, requester or message text.",
  },
  "tickets.get": {
    description: "Read an authorized ticket and its staff conversation.",
  },
  "tickets.reply": {
    description:
      "Queue a Markdown reply or record an internal note with optional file attachments, revision and idempotency protection. Transport acceptance is asynchronous.",
  },
};
function registerLegacyRouteTools(server: McpServer, principal: Principal) {
  const routeById = new Map(routes.map((route) => [route.id, route]));
  for (const [routeId, adapter] of Object.entries(legacyAdapters)) {
    const route = routeById.get(routeId);
    if (!route || !("legacy" in route.mcp))
      throw new Error(`Missing legacy MCP route for ${routeId}`);
    const mayUseReply =
      route.id === "tickets.reply" &&
      (allowedProjectIds(principal, "ticket.reply").length > 0 ||
        allowedProjectIds(principal, "ticket.note").length > 0);
    if (
      !mayUseReply &&
      (!isAction(route.access) || allowedProjectIds(principal, route.access).length === 0)
    )
      continue;
    const aliases = adapter.aliases ?? {};
    const pathNames = [...route.path.matchAll(/\{(\w+)\}/g)].map((found) => found[1] ?? "");
    const routeQuery = route.query?.shape ?? {};
    const queryNames = Object.keys(routeQuery).filter((name) =>
      adapter.query ? adapter.query.includes(name) : true,
    );
    const shape: z.ZodRawShape = {
      ...Object.fromEntries(
        pathNames.map((name) => [name, name.endsWith("Id") ? z.uuid() : z.string()]),
      ),
      ...Object.fromEntries(
        queryNames.map((name) => [
          Object.entries(aliases).find(([, target]) => target === name)?.[0] ?? name,
          routeQuery[name] as z.ZodType,
        ]),
      ),
      ...(route.body instanceof z.ZodObject ? route.body.shape : {}),
    };
    server.registerTool(
      route.mcp.legacy,
      {
        description: adapter.description ?? route.summary,
        inputSchema: shape,
      },
      async (args: Record<string, unknown>) => {
        try {
          const canonicalArgs = Object.fromEntries(
            Object.entries(args).map(([name, value]) => [aliases[name] ?? name, value]),
          );
          return await callRoute(route, principal, canonicalArgs, pathNames, queryNames);
        } catch (error) {
          const { body } = errorOf(error);
          return {
            isError: true,
            content: [{ type: "text" as const, text: JSON.stringify(body) }],
          };
        }
      },
    );
  }
}
async function callRoute(
  route: Route,
  principal: Principal,
  args: Record<string, unknown>,
  names: string[],
  queryNames: string[],
) {
  const text = (value: unknown) =>
    typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      ? String(value)
      : "";
  const params = Object.fromEntries(names.map((name) => [name, text(args[name])]));
  const query = new URLSearchParams();
  for (const name of queryNames) {
    const value = args[name];
    if (Array.isArray(value)) for (const entry of value) query.append(name, text(entry));
    else if (value !== undefined) query.set(name, text(value));
  }
  const input = Object.fromEntries(
    Object.entries(args).filter(([name]) => !names.includes(name) && !queryNames.includes(name)),
  );
  const outcome = await route.run({
    principal,
    params,
    query,
    input,
    request: new Request("http://mcp.invalid/"),
  });
  return textResult(outcome instanceof Reply ? outcome.value : outcome);
}
const textResult = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
});
export async function mcpRequest(request: Request): Promise<Response> {
  try {
    if (!request.headers.get("authorization")?.startsWith("Bearer "))
      throw new DomainError("unauthenticated", 401);
    const origin = request.headers.get("origin");
    if (origin && origin !== new URL(env().APP_URL).origin) throw new DomainError("forbidden", 403);
    const principal = await identify(request.headers);
    const server = new McpServer(
      { name: "PostAIngang", version: "0.1.0" },
      { instructions: agentGuide },
    );
    registerLegacyRouteTools(server, principal);
    registerRouteTools(server, principal);
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: 200_000,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close();
    }
  } catch (error) {
    if (error instanceof DomainError)
      return Response.json({ error: error.code }, { status: error.status });
    return Response.json({ error: "unavailable" }, { status: 503 });
  }
}
