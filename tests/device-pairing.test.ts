import { createHmac, createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { Principal } from "../src/domain/permissions";
import { db, sqlClient } from "../src/server/db";
import {
  audit,
  devicePairingAttempts,
  devicePairingChallenges,
  pairedDevices,
  user,
} from "../src/server/db/schema";
import {
  cancelDevicePairing,
  createDevicePairing,
  listPairedDevices,
  redeemDevicePairing,
  revokePairedDevice,
} from "../src/server/device-pairing";
import { identify } from "../src/server/principal";
import { resetEnv } from "../src/server/env";
import { dispatch } from "../src/server/api/router";

const run = randomUUID().slice(0, 8);
const operatorId = "pairing-" + run;
const otherOperatorId = "pairing-other-" + run;
const addresses = new Set<string>();
const ipHash = (address: string) =>
  createHmac("sha256", process.env.BETTER_AUTH_SECRET ?? "")
    .update(address)
    .digest("hex");
const principal = (id = operatorId, deviceId?: string): Principal => ({
  id,
  kind: "human",
  ...(deviceId ? { deviceId } : {}),
  active: true,
  owner: false,
  grants: [],
});
const request = (address: string, headers: Record<string, string> = {}) => {
  addresses.add(ipHash(address));
  return new Request("https://aidesk.example/api/v1/pairings/redeem", {
    method: "POST",
    headers: { "x-forwarded-for": address, ...headers },
  });
};
const rawHash = (value: string) => createHash("sha256").update(value).digest("hex");
const redeem = (code: string, name: string, address: string) =>
  redeemDevicePairing({ code, deviceName: name }, request(address));

beforeAll(async () => {
  await migrate(db(), { migrationsFolder: "drizzle" });
  await db()
    .insert(user)
    .values([
      {
        id: operatorId,
        name: "Pairing operator " + run,
        email: "pairing-" + run + "@example.test",
        emailVerified: true,
      },
      {
        id: otherOperatorId,
        name: "Other operator " + run,
        email: "pairing-other-" + run + "@example.test",
        emailVerified: true,
      },
    ]);
}, 60_000);

afterAll(async () => {
  await db()
    .delete(audit)
    .where(inArray(audit.actorId, [operatorId, otherOperatorId]));
  await db()
    .delete(user)
    .where(inArray(user.id, [operatorId, otherOperatorId]));
  if (addresses.size > 0)
    await db()
      .delete(devicePairingAttempts)
      .where(inArray(devicePairingAttempts.ipHash, [...addresses]));
  await sqlClient().end();
});

describe("human device pairing", () => {
  it("creates an origin-bound challenge and stores only its code digest", async () => {
    const challenge = await createDevicePairing(principal());
    const [stored] = await db()
      .select()
      .from(devicePairingChallenges)
      .where(eq(devicePairingChallenges.userId, operatorId));
    expect(challenge.serverOrigin).toBe("http://localhost:3000");
    expect(challenge.code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(challenge.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(challenge.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    expect(challenge.operator).toMatchObject({ id: operatorId, name: "Pairing operator " + run });
    expect(stored).toMatchObject({
      codeHash: rawHash(challenge.code),
      userId: operatorId,
      serverOrigin: challenge.serverOrigin,
      consumedAt: null,
    });
    expect(JSON.stringify(stored)).not.toContain(challenge.code);
    await expect(createDevicePairing(principal(operatorId, randomUUID()))).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(createDevicePairing({ ...principal(), kind: "agent" })).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("cancels only the current operator’s unused challenge", async () => {
    const challenge = await createDevicePairing(principal());
    expect(challenge.pairingId).toMatch(/^[0-9a-f-]{36}$/);
    await expect(
      cancelDevicePairing(principal(otherOperatorId), challenge.pairingId),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await cancelDevicePairing(principal(), challenge.pairingId)).toEqual({
      cancelled: true,
    });
    await expect(
      redeem(challenge.code, "Cancelled device", "pairing-test-" + run + "-cancelled"),
    ).rejects.toMatchObject({ code: "unauthenticated" });
    const events = await db()
      .select({ action: audit.action })
      .from(audit)
      .where(and(eq(audit.actorId, operatorId), eq(audit.action, "device_pairing.cancel")));
    expect(events).toHaveLength(1);
  });

  it("redeems once, scopes the bearer to its human, and revokes only one device", async () => {
    const challenge = await createDevicePairing(principal());
    const first = await redeem(challenge.code, "Fabian’s iPhone", "pairing-test-" + run + "-one");
    expect(first.operator).toMatchObject({
      id: operatorId,
      email: "pairing-" + run + "@example.test",
    });
    expect(first.serverOrigin).toBe(challenge.serverOrigin);
    expect(first.token).toMatch(/^aidesk_device_[A-Za-z0-9_-]{43}$/);

    const [stored] = await db()
      .select()
      .from(pairedDevices)
      .where(eq(pairedDevices.id, first.device.id));
    expect(stored?.tokenHash).toBe(rawHash(first.token));
    expect(JSON.stringify(stored)).not.toContain(first.token);
    expect(JSON.stringify(await listPairedDevices(principal()))).not.toContain(first.token);
    await expect(
      identify(new Headers({ authorization: "Bearer " + first.token })),
    ).rejects.toMatchObject({
      code: "unauthenticated",
    });
    expect(
      await identify(new Headers({ authorization: "Bearer " + first.token }), {
        pairedDevices: true,
      }),
    ).toMatchObject({ id: operatorId, kind: "human", deviceId: first.device.id });

    const secondChallenge = await createDevicePairing(principal());
    const second = await redeem(
      secondChallenge.code,
      "Fabian’s Mac",
      "pairing-test-" + run + "-two",
    );
    expect(await revokePairedDevice(principal(), first.device.id)).toEqual({ revoked: true });
    expect(await revokePairedDevice(principal(), first.device.id)).toEqual({ revoked: false });
    await expect(
      identify(new Headers({ authorization: "Bearer " + first.token }), { pairedDevices: true }),
    ).rejects.toMatchObject({ code: "unauthenticated" });
    expect(
      await identify(new Headers({ authorization: "Bearer " + second.token }), {
        pairedDevices: true,
      }),
    ).toMatchObject({ id: operatorId, deviceId: second.device.id });
    expect(await listPairedDevices(principal())).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: first.device.id, revokedAt: expect.any(Date) }),
        expect.objectContaining({ id: second.device.id, revokedAt: null }),
      ]),
    );

    const events = await db()
      .select({ action: audit.action })
      .from(audit)
      .where(
        and(
          eq(audit.actorId, operatorId),
          inArray(audit.action, [
            "device_pairing.create",
            "device_pairing.redeem",
            "device_pairing.revoke",
          ]),
        ),
      );
    expect(events.map((event) => event.action)).toEqual(
      expect.arrayContaining([
        "device_pairing.create",
        "device_pairing.redeem",
        "device_pairing.revoke",
      ]),
    );
  });

  it("consumes a challenge atomically across simultaneous redeems", async () => {
    const challenge = await createDevicePairing(principal());
    const outcomes = await Promise.allSettled([
      redeem(challenge.code, "First", "pairing-test-" + run + "-race-a"),
      redeem(challenge.code, "Second", "pairing-test-" + run + "-race-b"),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
    const [stored] = await db()
      .select({ consumedAt: devicePairingChallenges.consumedAt })
      .from(devicePairingChallenges)
      .where(eq(devicePairingChallenges.codeHash, rawHash(challenge.code)));
    expect(stored?.consumedAt).toBeInstanceOf(Date);
  });

  it("expires a challenge promptly and removes it on the next redeem attempt", async () => {
    const challenge = await createDevicePairing(principal());
    await db()
      .update(devicePairingChallenges)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(devicePairingChallenges.id, challenge.pairingId));
    await expect(
      redeem(challenge.code, "Expired", "pairing-test-" + run + "-expired"),
    ).rejects.toMatchObject({ code: "unauthenticated" });
    const expired = await db()
      .select({ id: devicePairingChallenges.id })
      .from(devicePairingChallenges)
      .where(eq(devicePairingChallenges.id, challenge.pairingId));
    const device = await db()
      .select({ id: pairedDevices.id })
      .from(pairedDevices)
      .where(and(eq(pairedDevices.userId, operatorId), eq(pairedDevices.name, "Expired")));
    expect(expired).toHaveLength(0);
    expect(device).toHaveLength(0);
  });

  it("rejects ambient credentials, inactive operators, replay, and excessive guesses", async () => {
    const challenge = await createDevicePairing(principal());
    const cookieAddress = "pairing-test-" + run + "-cookie";
    await expect(
      redeemDevicePairing(
        { code: challenge.code, deviceName: "Browser" },
        request(cookieAddress, { cookie: "better-auth.session_token=ambient" }),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    const [cookieBucket] = await db()
      .select()
      .from(devicePairingAttempts)
      .where(eq(devicePairingAttempts.ipHash, ipHash(cookieAddress)));
    expect(cookieBucket).toBeUndefined();

    const inactiveAddress = "pairing-test-" + run + "-inactive";
    await db().update(user).set({ active: false }).where(eq(user.id, operatorId));
    await expect(redeem(challenge.code, "Inactive", inactiveAddress)).rejects.toMatchObject({
      code: "unauthenticated",
    });
    await db().update(user).set({ active: true }).where(eq(user.id, operatorId));
    await expect(
      redeem(challenge.code, "Replay", "pairing-test-" + run + "-replay"),
    ).rejects.toMatchObject({
      code: "unauthenticated",
    });

    const address = "pairing-test-" + run + "-limited";
    for (let attempt = 0; attempt < 20; attempt++)
      await expect(redeem("wrong", "Unknown", address)).rejects.toMatchObject({
        code: "unauthenticated",
      });
    await expect(redeem("wrong", "Unknown", address)).rejects.toMatchObject({
      code: "rate_limited",
      status: 429,
      retryAfterSeconds: expect.any(Number),
    });
    const [bucket] = await db()
      .select()
      .from(devicePairingAttempts)
      .where(eq(devicePairingAttempts.ipHash, ipHash(address)));
    expect(bucket?.attempts).toBe(21);
    expect(JSON.stringify(bucket)).not.toContain(address);
  });

  it("rejects redemption on another configured server origin", async () => {
    const challenge = await createDevicePairing(principal());
    const original = process.env.APP_URL;
    process.env.APP_URL = "https://other.example.test";
    resetEnv();
    try {
      await expect(
        redeem(challenge.code, "Other server", "pairing-test-" + run + "-origin"),
      ).rejects.toMatchObject({ code: "unauthenticated" });
    } finally {
      process.env.APP_URL = original;
      resetEnv();
    }
  });

  it("dispatches public redemption without session authority and limits device bearers to native routes", async () => {
    const challenge = await createDevicePairing(principal());
    const original = process.env.OPERATOR_WORKSPACE_ENABLED;
    process.env.OPERATOR_WORKSPACE_ENABLED = "true";
    resetEnv();
    try {
      const response = await dispatch(
        new Request("https://localhost:3000/api/v1/pairings/redeem", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": "pairing-test-" + run + "-dispatch",
          },
          body: JSON.stringify({ code: challenge.code, deviceName: "Native test" }),
        }),
      );
      expect(response.status).toBe(201);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const issued = (await response.json()) as { token: string };

      const allowed = await dispatch(
        new Request("https://localhost:3000/api/v1/me/paired-devices", {
          headers: { authorization: "Bearer " + issued.token },
        }),
      );
      expect(allowed.status).toBe(200);

      const admin = await dispatch(
        new Request("https://localhost:3000/api/v1/operators", {
          headers: { authorization: "Bearer " + issued.token },
        }),
      );
      expect(admin.status).toBe(403);

      const ambient = await dispatch(
        new Request("https://localhost:3000/api/v1/pairings/redeem", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: "better-auth.session_token=ambient",
          },
          body: JSON.stringify({ code: "wrong", deviceName: "Browser" }),
        }),
      );
      expect(ambient.status).toBe(403);
    } finally {
      process.env.OPERATOR_WORKSPACE_ENABLED = original;
      resetEnv();
    }
  });
});
