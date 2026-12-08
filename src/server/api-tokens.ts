import { randomBytes } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Principal } from "../domain/permissions";
import { db } from "./db";
import { apiTokens } from "./db/api-token-schema";
import { audit, user } from "./db/schema";
import { DomainError } from "./errors";
import { tokenHash } from "./principal";

// Personal API tokens. A token acts with the rights of the person who made it, as the browser does, so that all
// administration can go through the API (see docs/api.md). It always expires (one year at most), and only its digest
// is stored. A token is made in a signed-in browser session, never with a token or a paired device: a token that leaks
// cannot make itself a new one, and it ends when it expires or is revoked.
export const apiTokenPrefix = "aidesk_pat_";
export const maxTokenDays = 365;

export const apiTokenCreate = z
  .object({
    name: z.string().trim().min(1).max(100),
    expiresInDays: z.number().int().min(1).max(maxTokenDays),
  })
  .strict();

export const apiTokenView = z.object({
  id: z.uuid(),
  name: z.string(),
  hint: z.string(),
  createdAt: z.date(),
  expiresAt: z.date(),
  lastUsedAt: z.date().nullable(),
  revokedAt: z.date().nullable(),
});

const columns = {
  id: apiTokens.id,
  name: apiTokens.name,
  hint: apiTokens.hint,
  createdAt: apiTokens.createdAt,
  expiresAt: apiTokens.expiresAt,
  lastUsedAt: apiTokens.lastUsedAt,
  revokedAt: apiTokens.revokedAt,
};

function requireHuman(principal: Principal): void {
  if (principal.kind !== "human" || !principal.active) throw new DomainError("forbidden", 403);
}

function requireBrowserSession(principal: Principal): void {
  requireHuman(principal);
  if (principal.tokenId || principal.deviceId) throw new DomainError("forbidden", 403);
}

function requireOwner(principal: Principal): void {
  requireHuman(principal);
  if (!principal.owner) throw new DomainError("forbidden", 403);
}

export async function listApiTokens(principal: Principal) {
  requireHuman(principal);
  return db()
    .select(columns)
    .from(apiTokens)
    .where(eq(apiTokens.userId, principal.id))
    .orderBy(desc(apiTokens.createdAt));
}

/** Makes a token and returns it once, with its record. */
export async function createApiToken(principal: Principal, input: unknown, now = new Date()) {
  requireBrowserSession(principal);
  const values = apiTokenCreate.parse(input);
  const secret = randomBytes(32).toString("base64url");
  const token = `${apiTokenPrefix}${secret}`;
  const expiresAt = new Date(now.getTime() + values.expiresInDays * 86_400_000);
  const row = await db().transaction(async (tx) => {
    const [created] = await tx
      .insert(apiTokens)
      .values({
        userId: principal.id,
        name: values.name,
        tokenHash: tokenHash(token),
        hint: secret.slice(0, 4),
        createdAt: now,
        expiresAt,
      })
      .returning(columns);
    if (!created) throw new Error("api_token_not_created");
    await tx.insert(audit).values({
      actorId: principal.id,
      action: "api_token.create",
      targetId: created.id,
      detail: { name: values.name, expiresAt: expiresAt.toISOString() },
    });
    return created;
  });
  return { ...row, token };
}

async function revoke(principal: Principal, tokenId: string, onlyOwn: boolean) {
  const id = z.uuid().parse(tokenId);
  const [found] = await db()
    .select({ id: apiTokens.id, userId: apiTokens.userId, revokedAt: apiTokens.revokedAt })
    .from(apiTokens)
    .where(
      onlyOwn
        ? and(eq(apiTokens.id, id), eq(apiTokens.userId, principal.id))
        : eq(apiTokens.id, id),
    )
    .limit(1);
  if (!found) throw new DomainError("not_found", 404);
  if (found.revokedAt) return { revoked: false };
  const revoked = await db().transaction(async (tx) => {
    const [done] = await tx
      .update(apiTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiTokens.id, found.id), isNull(apiTokens.revokedAt)))
      .returning({ id: apiTokens.id });
    if (!done) return false;
    await tx.insert(audit).values({
      actorId: principal.id,
      action: "api_token.revoke",
      targetId: found.id,
      detail: found.userId === principal.id ? {} : { userId: found.userId },
    });
    return true;
  });
  return { revoked };
}

/** Revokes one of the person's own tokens; a token can revoke itself. */
export async function revokeApiToken(principal: Principal, tokenId: string) {
  requireHuman(principal);
  return revoke(principal, tokenId, true);
}

/** The tokens of every person, for the owner: who has one, when it was last used, until when it is valid. */
export async function listAllApiTokens(principal: Principal) {
  requireOwner(principal);
  return db()
    .select({ ...columns, userId: apiTokens.userId, userName: user.name, userEmail: user.email })
    .from(apiTokens)
    .innerJoin(user, eq(user.id, apiTokens.userId))
    .orderBy(desc(apiTokens.createdAt));
}

/** The owner revokes the token of any person. */
export async function revokeAnyApiToken(principal: Principal, tokenId: string) {
  requireOwner(principal);
  return revoke(principal, tokenId, false);
}
