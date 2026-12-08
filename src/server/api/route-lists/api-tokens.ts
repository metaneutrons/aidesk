import { z } from "zod";
import {
  apiTokenCreate,
  createApiToken,
  listAllApiTokens,
  listApiTokens,
  revokeAnyApiToken,
  revokeApiToken,
} from "../../api-tokens";
import type { Route } from "../route-types";

const isoDate = z.iso.datetime();
const token = z.object({
  id: z.uuid(),
  name: z.string(),
  hint: z.string(),
  createdAt: isoDate,
  expiresAt: isoDate,
  lastUsedAt: isoDate.nullable(),
  revokedAt: isoDate.nullable(),
});
const privateAnswer = { "Cache-Control": "private, no-store" };

export const ApiTokenRoutes: Route[] = [
  {
    id: "api_tokens.list",
    mcp: { not: "API tokens are managed by people" },
    method: "GET",
    path: "/me/api-tokens",
    tag: "API tokens",
    summary: "List the personal API tokens of the signed-in person, without the tokens",
    access: "human",
    response: z.array(token),
    headers: privateAnswer,
    run: ({ principal }) => listApiTokens(principal),
  },
  {
    id: "api_tokens.create",
    mcp: { not: "API tokens are managed by people" },
    method: "POST",
    path: "/me/api-tokens",
    tag: "API tokens",
    summary:
      "Make a personal API token that acts with the rights of the signed-in person until it expires (one year at most). The token is in this answer only. Only in a browser session, not with a token or a paired device",
    access: "human",
    body: apiTokenCreate,
    response: token.extend({ token: z.string() }),
    status: 201,
    headers: privateAnswer,
    run: ({ principal, input }) => createApiToken(principal, input),
  },
  {
    id: "api_tokens.revoke",
    mcp: { not: "API tokens are managed by people" },
    method: "DELETE",
    path: "/me/api-tokens/{tokenId}",
    tag: "API tokens",
    summary: "Revoke one of the person's own API tokens; a token can revoke itself",
    access: "human",
    response: z.object({ revoked: z.boolean() }),
    run: ({ principal, params }) => revokeApiToken(principal, params.tokenId ?? ""),
  },
  {
    id: "api_tokens.list_all",
    mcp: { not: "API tokens are managed by people" },
    method: "GET",
    path: "/api-tokens",
    tag: "API tokens",
    summary: "The API tokens of every person, for the owner, without the tokens",
    access: "owner",
    response: z.array(
      token.extend({ userId: z.string(), userName: z.string(), userEmail: z.string() }),
    ),
    headers: privateAnswer,
    run: ({ principal }) => listAllApiTokens(principal),
  },
  {
    id: "api_tokens.revoke_any",
    mcp: { not: "API tokens are managed by people" },
    method: "DELETE",
    path: "/api-tokens/{tokenId}",
    tag: "API tokens",
    summary: "The owner revokes the API token of any person",
    access: "owner",
    response: z.object({ revoked: z.boolean() }),
    run: ({ principal, params }) => revokeAnyApiToken(principal, params.tokenId ?? ""),
  },
];
