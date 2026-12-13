import {
  nativeProtocolHeader,
  nativeProtocolRejection,
  serverVersion,
} from "../src/server/api/native-protocol";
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
  ingress,
  jobs,
  memberships,
  pairedDevices,
  projects,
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
import { env, resetEnv } from "../src/server/env";
import { dispatch } from "../src/server/api/router";
import { deleteObjects, initializeStorage, objectExists, putObject } from "../src/server/storage";

const run = randomUUID().slice(0, 8);
const operatorId = "pairing-" + run;
const otherOperatorId = "pairing-other-" + run;
const junkProjectId = randomUUID();
const outOfScopeProjectId = randomUUID();
const addresses = new Set<string>();
const junkObjectKeys = [
  `test/pairing-${run}/restore.eml`,
  `test/pairing-${run}/erase.eml`,
  `test/pairing-${run}/out-of-scope.eml`,
];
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
  await initializeStorage();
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
  await db()
    .insert(projects)
    .values([
      { id: junkProjectId, name: "Pairing junk", slug: `pairing-junk-${run}` },
      { id: outOfScopeProjectId, name: "Out of scope", slug: `pairing-outside-${run}` },
    ]);
  await db()
    .insert(memberships)
    .values({
      userId: operatorId,
      projectId: junkProjectId,
      actions: ["project.read", "ticket.read", "ticket.junk", "data.erase"],
    });
}, 60_000);

afterAll(async () => {
  await db()
    .delete(jobs)
    .where(inArray(jobs.projectId, [junkProjectId, outOfScopeProjectId]));
  await db()
    .delete(ingress)
    .where(inArray(ingress.projectId, [junkProjectId, outOfScopeProjectId]));
  await db()
    .delete(audit)
    .where(inArray(audit.actorId, [operatorId, otherOperatorId]));
  await db()
    .delete(projects)
    .where(inArray(projects.id, [junkProjectId, outOfScopeProjectId]));
  await db()
    .delete(user)
    .where(inArray(user.id, [operatorId, otherOperatorId]));
  await deleteObjects(junkObjectKeys);
  if (addresses.size > 0)
    await db()
      .delete(devicePairingAttempts)
      .where(inArray(devicePairingAttempts.ipHash, [...addresses]));
  await sqlClient().end();
});

describe("human device pairing", () => {
  it("binds browser approval to the app verifier and displayed device, once", async () => {
    const codeVerifier = "x".repeat(43);
    const challenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const deviceName = "Mac";
    const { code } = await createDevicePairing(principal(), { challenge, deviceName });
    const attempt = (name: string, verifier?: string) =>
      redeemDevicePairing(
        { code, deviceName: name, codeVerifier: verifier },
        request("browser-" + run),
      );
    for (const invalid of [
      () => attempt(deviceName),
      () => attempt("Other", codeVerifier),
      () => attempt(deviceName, "z".repeat(43)),
    ]) {
      await expect(invalid()).rejects.toMatchObject({ code: "unauthenticated" });
    }
    await expect(attempt(deviceName, codeVerifier)).resolves.toMatchObject({
      operator: { id: operatorId },
    });
    await expect(attempt(deviceName, codeVerifier)).rejects.toMatchObject({
      code: "unauthenticated",
    });
  });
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

  describe("demonstration code", () => {
    const code = "demo_" + run + "_".repeat(9);
    const saved = {
      code: process.env.DEMO_PAIRING_CODE,
      email: process.env.DEMO_OPERATOR_EMAIL,
      isolated: process.env.ISOLATED,
    };
    const configure = (values: {
      code?: string | undefined;
      email?: string | undefined;
      isolated?: string | undefined;
    }) => {
      for (const [key, value] of [
        ["DEMO_PAIRING_CODE", values.code],
        ["DEMO_OPERATOR_EMAIL", values.email],
        ["ISOLATED", values.isolated],
      ] as const) {
        // An empty setting counts as unset; ISOLATED has no empty value.
        process.env[key] = value ?? (key === "ISOLATED" ? "false" : "");
      }
      resetEnv();
    };
    const restore = () => {
      configure(saved);
    };

    it("pairs any number of devices with the demonstration operator on an isolated installation", async () => {
      configure({ code, email: "pairing-" + run + "@example.test", isolated: "true" });
      try {
        const first = await redeem(code, "Review iPhone", "pairing-test-" + run + "-demo");
        const second = await redeem(code, "Review iPad", "pairing-test-" + run + "-demo");
        expect(first.operator.id).toBe(operatorId);
        expect(second.operator.id).toBe(operatorId);
        expect(first.token).not.toBe(second.token);
        const devices = await db()
          .select()
          .from(pairedDevices)
          .where(inArray(pairedDevices.id, [first.device.id, second.device.id]));
        expect(devices.map((device) => device.tokenHash).sort()).toEqual(
          [rawHash(first.token), rawHash(second.token)].sort(),
        );
        const [entry] = await db()
          .select()
          .from(audit)
          .where(
            and(eq(audit.targetId, first.device.id), eq(audit.action, "device_pairing.redeem")),
          );
        expect(entry?.detail).toMatchObject({ demonstration: true });
        await expect(
          redeem(code.slice(0, -1) + "x", "Wrong code", "pairing-test-" + run + "-demo"),
        ).rejects.toMatchObject({ code: "unauthenticated" });
      } finally {
        restore();
      }
    });

    it("refuses to start with a demonstration code unless the installation is isolated", () => {
      configure({ code, email: "pairing-" + run + "@example.test", isolated: "false" });
      try {
        expect(() => env()).toThrow(/ISOLATED=true/);
      } finally {
        restore();
      }
      configure({ code, isolated: "true" });
      try {
        expect(() => env()).toThrow(/set together/);
      } finally {
        restore();
      }
    });

    it("refuses a demonstration code that the native app would not accept", () => {
      configure({
        code: code + "x".repeat(26),
        email: "pairing-" + run + "@example.test",
        isolated: "true",
      });
      try {
        expect(() => env()).toThrow(/DEMO_PAIRING_CODE/);
      } finally {
        restore();
      }
    });

    it("ignores the code where no demonstration is configured", async () => {
      restore();
      await expect(
        redeem(code, "No demo", "pairing-test-" + run + "-nodemo"),
      ).rejects.toMatchObject({ code: "unauthenticated" });
    });

    it("offers no model features while the installation is isolated", async () => {
      const capabilities = async () =>
        (await (
          await dispatch(new Request("https://aidesk.example/api/v1/client-capabilities"))
        ).json()) as { features: Record<string, boolean> };
      const workspace = process.env.OPERATOR_WORKSPACE_ENABLED;
      process.env.OPERATOR_WORKSPACE_ENABLED = "true";
      configure({ isolated: "false" });
      try {
        expect((await capabilities()).features).toMatchObject({
          draftAssist: true,
          rewrite: true,
          messageTranslations: true,
        });
        configure({ isolated: "true" });
        expect((await capabilities()).features).toMatchObject({
          pairing: true,
          drafts: true,
          draftAssist: false,
          firstEmailAssist: false,
          rewrite: false,
          inboundSuggestions: false,
          messageTranslations: false,
        });
      } finally {
        if (workspace === undefined) delete process.env.OPERATOR_WORKSPACE_ENABLED;
        else process.env.OPERATOR_WORKSPACE_ENABLED = workspace;
        restore();
      }
    });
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
      if (original === undefined) delete process.env.OPERATOR_WORKSPACE_ENABLED;
      else process.env.OPERATOR_WORKSPACE_ENABLED = original;
      resetEnv();
    }
  });

  it("rejects an incompatible protocol before redemption or any paired-device operation", async () => {
    const challenge = await createDevicePairing(principal());
    const endpoint = "https://localhost:3000/api/v1";
    const versioned = (version: string, token?: string) => ({
      [nativeProtocolHeader]: version,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    });
    const redeem = (version: string) =>
      dispatch(
        new Request(`${endpoint}/pairings/redeem`, {
          method: "POST",
          headers: {
            ...versioned(version),
            "content-type": "application/json",
            "x-forwarded-for": `pairing-test-${run}-protocol`,
          },
          body: JSON.stringify({ code: challenge.code, deviceName: "Native protocol test" }),
        }),
      );
    const rejected = await redeem("2");
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toEqual({
      error: "server_update_required",
      clientProtocol: { min: 1, max: 1 },
      serverVersion,
    });

    const accepted = await redeem("1");
    expect(accepted.status).toBe(201);
    const { token } = (await accepted.json()) as { token: string };
    const refusal = await dispatch(
      new Request(`${endpoint}/tickets/${randomUUID()}/status`, {
        method: "POST",
        headers: versioned("2", token),
        body: "{invalid-json",
      }),
    );
    expect(refusal.status).toBe(409);
    expect(await refusal.json()).toMatchObject({ error: "server_update_required" });
    expect(
      (
        await dispatch(
          new Request(`${endpoint}/projects`, {
            headers: versioned("garbage", token),
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await dispatch(
          new Request(`${endpoint}/projects`, {
            headers: versioned("1", token),
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await dispatch(
          new Request(`${endpoint}/projects`, {
            headers: { authorization: `Bearer ${token}` },
          }),
        )
      ).status,
    ).toBe(200);

    expect(nativeProtocolRejection(null, { min: 2, max: 2 })).toMatchObject({
      status: 409,
      body: { error: "client_update_required" },
    });
    expect(
      (
        await dispatch(
          new Request(`${endpoint}/client-capabilities`, {
            headers: versioned("2"),
          }),
        )
      ).status,
    ).toBe(200);
  });

  it("uses a paired bearer through dispatch for junk listing, restore, erase, and scope denial", async () => {
    const challenge = await createDevicePairing(principal());
    const baseUrl = process.env.APP_URL ?? "http://localhost:3000";
    const address = "pairing-test-" + run + "-junk-smoke";
    addresses.add(ipHash(address));
    const issuedResponse = await dispatch(
      new Request(`${baseUrl}/api/v1/pairings/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": address },
        body: JSON.stringify({ code: challenge.code, deviceName: "Junk smoke device" }),
      }),
    );
    expect(issuedResponse.status).toBe(201);
    const issued = (await issuedResponse.json()) as { token: string };
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const checksums = [randomUUID(), randomUUID(), randomUUID()];
    for (let index = 0; index < junkObjectKeys.length; index++) {
      await putObject(
        junkObjectKeys[index] ?? "",
        Buffer.from(`pairing junk fixture ${run} ${String(index)}`),
        "message/rfc822",
      );
    }
    await db()
      .insert(ingress)
      .values([
        {
          id: ids[0]!,
          projectId: junkProjectId,
          externalKey: `pairing:${run}:restore`,
          rawObjectKey: junkObjectKeys[0]!,
          checksum: checksums[0]!,
          state: "junk",
          parsed: { from: "restore@example.test", subject: "Restore me" },
          classification: { reason: "spam" },
        },
        {
          id: ids[1]!,
          projectId: junkProjectId,
          externalKey: `pairing:${run}:erase`,
          rawObjectKey: junkObjectKeys[1]!,
          checksum: checksums[1]!,
          state: "junk",
          parsed: { from: "erase@example.test", subject: "Erase me" },
          classification: { reason: "spam" },
        },
        {
          id: ids[2]!,
          projectId: outOfScopeProjectId,
          externalKey: `pairing:${run}:outside`,
          rawObjectKey: junkObjectKeys[2]!,
          checksum: checksums[2]!,
          state: "junk",
          parsed: { from: "outside@example.test", subject: "Out of scope" },
          classification: { reason: "spam" },
        },
      ]);

    const bearer = { authorization: `Bearer ${issued.token}` };
    const listing = await dispatch(
      new Request(`${baseUrl}/api/v1/junk?project=${junkProjectId}`, { headers: bearer }),
    );
    expect(listing.status).toBe(200);
    const rows = (await listing.json()) as { id: string; kind: string; canErase: boolean }[];
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: ids[0], kind: "mail", canErase: true }),
        expect.objectContaining({ id: ids[1], kind: "mail", canErase: true }),
      ]),
    );

    const restored = await dispatch(
      new Request(`${baseUrl}/api/v1/junk/${ids[0]!}/restore`, { method: "POST", headers: bearer }),
    );
    expect(restored.status).toBe(200);
    expect(await restored.json()).toEqual({ restored: true });
    const [restoredEntry] = await db()
      .select({ state: ingress.state })
      .from(ingress)
      .where(eq(ingress.id, ids[0]!));
    expect(restoredEntry?.state).toBe("queued");

    const erased = await dispatch(
      new Request(`${baseUrl}/api/v1/junk/${ids[1]!}/erase`, { method: "POST", headers: bearer }),
    );
    expect(erased.status).toBe(200);
    expect(await erased.json()).toMatchObject({ erased: true, objects: { removed: 1 } });
    expect(await db().select().from(ingress).where(eq(ingress.id, ids[1]!))).toEqual([]);
    expect(await objectExists(junkObjectKeys[1]!)).toBe(false);

    const denied = await dispatch(
      new Request(`${baseUrl}/api/v1/junk/${ids[2]!}/erase`, { method: "POST", headers: bearer }),
    );
    expect(denied.status).toBe(404);
    expect(await db().select().from(ingress).where(eq(ingress.id, ids[2]!))).toHaveLength(1);
  });
});
