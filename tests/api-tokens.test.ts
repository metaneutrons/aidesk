import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { Principal } from "../src/domain/permissions";
import { db } from "../src/server/db";
import { apiTokens, audit, user } from "../src/server/db/schema";
import {
  createApiToken,
  listAllApiTokens,
  listApiTokens,
  revokeAnyApiToken,
  revokeApiToken,
} from "../src/server/api-tokens";
import { createDevicePairing } from "../src/server/device-pairing";
import { identify } from "../src/server/principal";

const run = randomUUID().slice(0, 8);
const ownerId = "token-owner-" + run;
const operatorId = "token-operator-" + run;
const person = (id: string, extra: Partial<Principal> = {}): Principal => ({
  id,
  kind: "human",
  active: true,
  owner: id === ownerId,
  grants: [],
  ...extra,
});
const bearer = (token: string) => new Headers({ authorization: `Bearer ${token}` });

beforeAll(async () => {
  await migrate(db(), { migrationsFolder: "drizzle" });
  await db()
    .insert(user)
    .values([
      {
        id: ownerId,
        name: "Token owner " + run,
        email: `token-owner-${run}@example.test`,
        emailVerified: true,
        owner: true,
      },
      {
        id: operatorId,
        name: "Token operator " + run,
        email: `token-operator-${run}@example.test`,
        emailVerified: true,
      },
    ]);
});

afterAll(async () => {
  const ids = [ownerId, operatorId];
  const made = await db()
    .select({ id: apiTokens.id })
    .from(apiTokens)
    .where(inArray(apiTokens.userId, ids));
  if (made.length)
    await db()
      .delete(audit)
      .where(
        inArray(
          audit.targetId,
          made.map((row) => row.id),
        ),
      );
  await db().delete(user).where(inArray(user.id, ids));
});

describe("personal API tokens", () => {
  it("acts with the rights of its person, is shown once and stored only as a digest", async () => {
    const made = await createApiToken(person(ownerId), { name: "Admin script", expiresInDays: 30 });
    expect(made.token).toMatch(/^aidesk_pat_[A-Za-z0-9_-]{43}$/);
    expect(made.token.slice(11, 15)).toBe(made.hint);
    const [stored] = await db().select().from(apiTokens).where(eq(apiTokens.id, made.id));
    expect(stored?.tokenHash).not.toContain(made.token.slice(11));
    const caller = await identify(bearer(made.token));
    expect(caller).toMatchObject({ id: ownerId, kind: "human", owner: true, tokenId: made.id });
    const listed = await listApiTokens(person(ownerId));
    expect(listed.map((row) => row.id)).toContain(made.id);
    expect(JSON.stringify(listed)).not.toContain(made.token);
    const [entry] = await db().select().from(audit).where(eq(audit.targetId, made.id));
    expect(entry).toMatchObject({ action: "api_token.create", actorId: ownerId });
    // It is used: the time is recorded.
    const [used] = await db().select().from(apiTokens).where(eq(apiTokens.id, made.id));
    expect(used?.lastUsedAt).not.toBeNull();
  });

  it("is made only in a browser session, never with a token or a paired device", async () => {
    const made = await createApiToken(person(operatorId), { name: "One", expiresInDays: 1 });
    const viaToken = await identify(bearer(made.token));
    await expect(createApiToken(viaToken, { name: "Two", expiresInDays: 1 })).rejects.toMatchObject(
      { status: 403 },
    );
    await expect(
      createApiToken(person(operatorId, { deviceId: randomUUID() }), {
        name: "Three",
        expiresInDays: 1,
      }),
    ).rejects.toMatchObject({ status: 403 });
    // Nor can a token start the pairing of a device, which would make a credential of its own.
    await expect(createDevicePairing(viaToken)).rejects.toMatchObject({ status: 403 });
    await expect(
      createApiToken(person(operatorId), { name: "Too long", expiresInDays: 366 }),
    ).rejects.toThrow();
  });

  it("stops working when it is revoked or expired", async () => {
    const made = await createApiToken(person(operatorId), { name: "Revoke me", expiresInDays: 1 });
    expect(await revokeApiToken(person(operatorId), made.id)).toEqual({ revoked: true });
    expect(await revokeApiToken(person(operatorId), made.id)).toEqual({ revoked: false });
    await expect(identify(bearer(made.token))).rejects.toMatchObject({ status: 401 });
    const old = await createApiToken(
      person(operatorId),
      { name: "Expired", expiresInDays: 1 },
      new Date(Date.now() - 2 * 86_400_000),
    );
    await expect(identify(bearer(old.token))).rejects.toMatchObject({ status: 401 });
    // Someone else's token is not found among one's own.
    const other = await createApiToken(person(ownerId), { name: "Not yours", expiresInDays: 1 });
    await expect(revokeApiToken(person(operatorId), other.id)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("lets the owner see and revoke the tokens of every person, and nobody else", async () => {
    const made = await createApiToken(person(operatorId), { name: "Seen", expiresInDays: 5 });
    const all = await listAllApiTokens(person(ownerId));
    expect(all.find((row) => row.id === made.id)).toMatchObject({
      userId: operatorId,
      userName: "Token operator " + run,
    });
    await expect(listAllApiTokens(person(operatorId))).rejects.toMatchObject({ status: 403 });
    await expect(revokeAnyApiToken(person(operatorId), made.id)).rejects.toMatchObject({
      status: 403,
    });
    expect(await revokeAnyApiToken(person(ownerId), made.id)).toEqual({ revoked: true });
    await expect(identify(bearer(made.token))).rejects.toMatchObject({ status: 401 });
  });

  it("ends with its person: an inactive person's token is refused", async () => {
    const made = await createApiToken(person(operatorId), { name: "Inactive", expiresInDays: 1 });
    await db().update(user).set({ active: false }).where(eq(user.id, operatorId));
    try {
      await expect(identify(bearer(made.token))).rejects.toMatchObject({ status: 401 });
    } finally {
      await db().update(user).set({ active: true }).where(eq(user.id, operatorId));
    }
  });
});
