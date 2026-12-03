import { operatorWorkspaceEnabled } from "../env";
import { ZodError } from "zod";
import { identify, requireMutationOrigin } from "../principal";
import type { Principal } from "../../domain/permissions";
import { DomainError } from "../errors";
import { Reply } from "./reply";
import { routes, type Route } from "./routes";
import { openApiDocument } from "./openapi";
import { agentGuide } from "./guide";
// Turns a path template such as /tickets/{ticketId} into a matcher. A path has
// exactly the segments of its template; a trailing slash matches nothing.
function compile(route: Route) {
  const names: string[] = [];
  const pattern = route.path
    .split("/")
    .map((segment) => {
      const name = /^\{(\w+)\}$/.exec(segment)?.[1];
      if (name === undefined) return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      names.push(name);
      return "([^/]+)";
    })
    .join("/");
  return { route, names, expression: new RegExp(`^${pattern}$`) };
}
const cache = new Map<Route, ReturnType<typeof compile>>();
const compiledOf = (route: Route) => {
  let entry = cache.get(route);
  if (!entry) cache.set(route, (entry = compile(route)));
  return entry;
};
export function matchRoute(method: string, path: string) {
  for (const entry of routes.map(compiledOf)) {
    if (entry.route.method !== method) continue;
    const found = entry.expression.exec(path);
    if (!found) continue;
    const params: Record<string, string> = {};
    entry.names.forEach((name, index) => {
      params[name] = decodeURIComponent(found[index + 1] ?? "");
    });
    return { route: entry.route, params };
  }
  return null;
}
const prefix = "/api/v1";
const anonymous: Principal = { id: "", kind: "human", active: false, owner: false, grants: [] };
// A native device is a personal workspace credential. Administration and sign-in
// management continue to require the browser session, even for the same operator.
const nativeOperations = new Set([
  "projects.list",
  "tags.list",
  "tickets.list",
  "tickets.search",
  "tickets.queue",
  "tickets.get",
  "tickets.reply",
  "tickets.recipients",
  "tickets.outbound",
  "tickets.status",
  "tickets.assign",
  "tickets.assignees",
  "tickets.triage",
  "tickets.reminder",
  "tickets.tags",
  "tickets.assist_draft",
  "tickets.translate_draft",
  "translations.list",
  "translations.request",
  "attachments.get",
  "attachments.read",
  "messages.original_text",
  "messages.original_preview",
  "overview.get",
  "operator.profile_get",
  "notifications.list",
  "notifications.read",
  "notifications.preferences_get",
  "operator.drafts_list",
  "operator.drafts_sync",
  "operator.send_receipt",
  "operator.drafts_put",
  "operator.drafts_discard",
  "operator.inbound_suggestion",
  "tickets.composer_context",
  "tickets.outbound_assist",
  "trash.list",
  "tickets.trash",
  "trash.restore",
  "trash.erase",
  "junk.list",
  "junk.get",
  "junk.restore",
  "junk.erase",
  "tickets.junk",
  "tickets.restore",
  "erasure.ticket_preview",
  "erasure.ticket",
  "operator.push_devices_list",
  "operator.push_devices_register",
  "operator.push_devices_revoke",
  "device_pairing.list",
  "device_pairing.revoke",
]);

export async function dispatch(request: Request): Promise<Response> {
  try {
    // The definition is public: it describes the API, not data.
    if (request.method === "GET" && new URL(request.url).pathname === `${prefix}/openapi.json`)
      return Response.json(openApiDocument(), {
        headers: { "Cache-Control": "public, max-age=300" },
      });
    if (request.method === "GET" && new URL(request.url).pathname === `${prefix}/guide.md`)
      return new Response(agentGuide, {
        headers: {
          "Content-Type": "text/markdown; charset=utf-8",
          "Cache-Control": "public, max-age=300",
        },
      });
    const path = new URL(request.url).pathname;
    if (!path.startsWith(prefix + "/")) return failure(new DomainError("not_found", 404));
    const route = matchRoute(request.method, path.slice(prefix.length))?.route;
    return await handle(
      request,
      route?.public ? anonymous : await identify(request.headers, { pairedDevices: true }),
    );
  } catch (error) {
    return failure(error);
  }
}
// What a failure looks like to a caller, over REST and over MCP alike.
export function errorOf(error: unknown): {
  status: number;
  body: Record<string, unknown>;
  retryAfterSeconds?: number;
} {
  if (error instanceof DomainError)
    return {
      status: error.status,
      body: { error: error.code },
      ...(error.retryAfterSeconds === undefined
        ? {}
        : { retryAfterSeconds: error.retryAfterSeconds }),
    };
  if (error instanceof ZodError)
    return {
      status: 400,
      body: {
        error: "invalid_input",
        issues: error.issues.map((issue) => ({
          pointer: `/${issue.path.map((part) => String(part)).join("/")}`,
          message: issue.message,
          code: issue.code,
        })),
      },
    };
  if (error instanceof SyntaxError) return { status: 400, body: { error: "invalid_input" } };
  return { status: 503, body: { error: "unavailable" } };
}
// A wait that a provider asked for goes in the standard header, not in the body, which
// the published error shape does not have a place for.
// Answers of the API describe one caller's data, so no browser or proxy may keep them for anybody else, nor
// reuse them after the data changed. A route sets other headers where it needs them; this is the default.
const privateAnswer = { "Cache-Control": "private, no-store" } as const;
function keptPrivate(response: Response): Response {
  if (response.headers.has("Cache-Control")) return response;
  // The headers of a response that came from fetch cannot be changed; such a response is copied.
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", privateAnswer["Cache-Control"]);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
export function failure(error: unknown): Response {
  const { status, body, retryAfterSeconds } = errorOf(error);
  return Response.json(body, {
    status,
    headers: {
      ...privateAnswer,
      ...(retryAfterSeconds === undefined ? {} : { "Retry-After": String(retryAfterSeconds) }),
    },
  });
}
// Runs a request for an identified caller against the route table.
export async function handle(request: Request, principal: Principal): Promise<Response> {
  try {
    const url = new URL(request.url);
    const path = url.pathname.slice(prefix.length);
    const matched = matchRoute(request.method, path);
    if (!matched)
      return Response.json({ error: "not_found" }, { status: 404, headers: privateAnswer });
    const { route, params } = matched;
    if (principal.deviceId && !nativeOperations.has(route.id))
      throw new DomainError("forbidden", 403);
    if (route.operatorWorkspace && !operatorWorkspaceEnabled())
      throw new DomainError("not_found", 404);
    let input: unknown = {};
    if (request.method !== "GET") {
      if (!route.public) requireMutationOrigin(request);
      // Commands such as revoke carry no body.
      const text = await request.text();
      input = text ? JSON.parse(text) : {};
    }
    const result = await route.run({ principal, params, query: url.searchParams, input, request });
    if (route.binary) return keptPrivate(result as Response);
    const status = result instanceof Reply ? result.status : (route.status ?? 200);
    const value = result instanceof Reply ? result.value : result;
    // Outside production a response that differs from its published schema is
    // an error, so the definition cannot drift unnoticed.
    if (process.env.NODE_ENV !== "production") {
      const schema = status === 409 ? (route.conflict ?? route.response) : route.response;
      const checked = schema.safeParse(JSON.parse(JSON.stringify(value)));
      if (!checked.success)
        return Response.json(
          { error: "response_mismatch", route: route.id, issues: checked.error.issues.slice(0, 5) },
          { status: 500 },
        );
    }
    return Response.json(value, { status, headers: { ...privateAnswer, ...route.headers } });
  } catch (error) {
    return failure(error);
  }
}
