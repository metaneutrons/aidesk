import { createHash } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import { auth } from "./auth";
import { db } from "./db";
import { pairedDevices } from "./db/device-schema";
import { apiTokens } from "./db/api-token-schema";
import { agents, projects, user } from "./db/schema";
import { grantsOf } from "./grants";
import { DomainError } from "./errors";
import { env } from "./env";
import type { Grant, Principal } from "../domain/permissions";
import { archivedActions } from "./archive";
export function tokenHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
// In an archived project a person or a token keeps only the rights that read, so that nothing in it can be
// changed; every check of a right already refuses the rest.
async function readOnlyWhenArchived(grants: Grant[]): Promise<Grant[]> {
  if (grants.length === 0) return grants;
  const archived = await db()
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        inArray(
          projects.id,
          grants.map((grant) => grant.projectId),
        ),
        isNotNull(projects.archivedAt),
      ),
    );
  if (archived.length === 0) return grants;
  const shut = new Set(archived.map((row) => row.id));
  return grants.map((grant) =>
    shut.has(grant.projectId)
      ? { ...grant, actions: grant.actions.filter((action) => archivedActions.includes(action)) }
      : grant,
  );
}
export async function identify(
  headers: Headers,
  options: { pairedDevices?: boolean } = {},
): Promise<Principal> {
  const bearer = headers.get("authorization");
  if (bearer) {
    if (!bearer.startsWith("Bearer ")) throw new DomainError("unauthenticated", 401);
    const credential = bearer.slice(7);
    if (credential.startsWith("aidesk_device_")) {
      if (!options.pairedDevices) throw new DomainError("unauthenticated", 401);
      const [device] = await db()
        .select({
          id: pairedDevices.id,
          userId: user.id,
          active: user.active,
          owner: user.owner,
        })
        .from(pairedDevices)
        .innerJoin(user, eq(pairedDevices.userId, user.id))
        .where(
          and(
            eq(pairedDevices.tokenHash, tokenHash(credential)),
            isNull(pairedDevices.revokedAt),
            eq(user.active, true),
          ),
        )
        .limit(1);
      if (!device) throw new DomainError("unauthenticated", 401);

      const now = new Date();
      await db()
        .update(pairedDevices)
        .set({ lastUsedAt: now })
        .where(
          and(
            eq(pairedDevices.id, device.id),
            isNull(pairedDevices.revokedAt),
            or(
              isNull(pairedDevices.lastUsedAt),
              lt(pairedDevices.lastUsedAt, new Date(now.getTime() - 5 * 60_000)),
            ),
          ),
        );

      return {
        id: device.userId,
        deviceId: device.id,
        kind: "human",
        active: device.active,
        owner: device.owner,
        grants: await readOnlyWhenArchived(await grantsOf(device.userId)),
      };
    }
    // A personal API token acts with the rights of its person, as long as it is neither expired nor revoked.
    if (credential.startsWith("aidesk_pat_")) {
      const now = new Date();
      const [token] = await db()
        .select({ id: apiTokens.id, userId: user.id, active: user.active, owner: user.owner })
        .from(apiTokens)
        .innerJoin(user, eq(apiTokens.userId, user.id))
        .where(
          and(
            eq(apiTokens.tokenHash, tokenHash(credential)),
            isNull(apiTokens.revokedAt),
            gt(apiTokens.expiresAt, now),
            eq(user.active, true),
          ),
        )
        .limit(1);
      if (!token) throw new DomainError("unauthenticated", 401);
      await db()
        .update(apiTokens)
        .set({ lastUsedAt: now })
        .where(
          and(
            eq(apiTokens.id, token.id),
            or(
              isNull(apiTokens.lastUsedAt),
              lt(apiTokens.lastUsedAt, new Date(now.getTime() - 5 * 60_000)),
            ),
          ),
        );
      return {
        id: token.userId,
        tokenId: token.id,
        kind: "human",
        active: token.active,
        owner: token.owner,
        grants: await readOnlyWhenArchived(await grantsOf(token.userId)),
      };
    }
    const [agent] = await db()
      .select()
      .from(agents)
      .where(
        and(
          eq(agents.tokenHash, tokenHash(credential)),
          eq(agents.active, true),
          gt(agents.expiresAt, new Date()),
        ),
      )
      .limit(1);
    if (!agent) throw new DomainError("unauthenticated", 401);
    return {
      id: agent.id,
      kind: "agent",
      active: true,
      owner: false,
      grants: await readOnlyWhenArchived([{ projectId: agent.projectId, actions: agent.actions }]),
    };
  }
  const authenticated = await auth().api.getSession({ headers });
  if (!authenticated) throw new DomainError("unauthenticated", 401);
  const [operator] = await db()
    .select()
    .from(user)
    .where(eq(user.id, authenticated.user.id))
    .limit(1);
  if (!operator?.active) throw new DomainError("unauthenticated", 401);
  const grants = await readOnlyWhenArchived(await grantsOf(operator.id));
  return { id: operator.id, kind: "human", active: operator.active, owner: operator.owner, grants };
}
export function requireMutationOrigin(request: Request): void {
  if (
    !request.headers.has("authorization") &&
    request.headers.get("origin") !== new URL(env().APP_URL).origin
  )
    throw new DomainError("forbidden", 403);
}
