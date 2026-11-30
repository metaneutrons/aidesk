import type { Action, Principal } from "../../domain/permissions";
import type { z } from "zod";

export interface RouteContext {
  principal: Principal;
  params: Record<string, string>;
  query: URLSearchParams;
  input: unknown;
  request: Request;
}

export type McpOffer =
  | { tool: string; input?: z.ZodRawShape; requires?: readonly Action[] }
  | { legacy: string }
  | { not: string };
export type Access = Action | "owner" | "human" | "any";
interface Base {
  id: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  public?: true;
  operatorWorkspace?: true;
  tag: string;
  summary: string;
  access: Access;
  mcp: McpOffer;
  query?: z.ZodObject;
}
export interface JsonRoute extends Base {
  binary?: false;
  body?: z.ZodType;
  response: z.ZodType;
  conflict?: z.ZodType;
  rateLimited?: true;
  status?: number;
  alsoStatus?: number[];
  headers?: Record<string, string>;
  run: (context: RouteContext) => Promise<unknown>;
}
export interface BinaryRoute extends Base {
  binary: true;
  body?: z.ZodType;
  run: (context: RouteContext) => Promise<Response>;
}
export type Route = JsonRoute | BinaryRoute;
