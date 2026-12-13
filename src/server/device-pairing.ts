import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, desc, eq, gt, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Principal } from "../domain/permissions";
import { db } from "./db";
import { devicePairingAttempts, devicePairingChallenges, pairedDevices } from "./db/device-schema";
import { audit, user } from "./db/schema";
import { DomainError } from "./errors";
import { demoPairing, env } from "./env";

const challengeLifetimeMs = 5 * 60_000;
const attemptWindowMs = 10 * 60_000;
const maxRedeemAttempts = 20;
const codePattern = /^[A-Za-z0-9_-]{22}$/;
const proof = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const deviceName = z.string().trim().min(1).max(100);
export const browserRequest = z.object({ state: proof, challenge: proof, deviceName }).strict();
type Binding = Pick<z.infer<typeof browserRequest>, "challenge" | "deviceName">;

export const redeemInput = z.object({
  codeVerifier: proof.optional(),
  code: z.string().max(64),
  deviceName,
});

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function requireHuman(principal: Principal): void {
  if (principal.kind !== "human" || !principal.active) throw new DomainError("forbidden", 403);
}

function requireBrowserHuman(principal: Principal): void {
  requireHuman(principal);
  // A code to pair a device is made in the browser: not by a paired device, not with an API token.
  if (principal.deviceId || principal.tokenId) throw new DomainError("forbidden", 403);
}

function publicOrigin(): string {
  return new URL(env().APP_URL).origin;
}

// Domain separation keeps a browser approval unusable on the manual redemption path.
function pairingHash(code: string, binding?: Binding): string {
  return binding
    ? hash(JSON.stringify(["browser-s256", code, binding.challenge, binding.deviceName]))
    : hash(code);
}

export async function createDevicePairing(principal: Principal, binding?: Binding) {
  requireBrowserHuman(principal);
  const code = randomBytes(16).toString("base64url");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + challengeLifetimeMs);
  const serverOrigin = publicOrigin();

  const { operator, pairingId } = await db().transaction(async (tx) => {
    const [operator] = await tx
      .select({ id: user.id, name: user.name, email: user.email, active: user.active })
      .from(user)
      .where(eq(user.id, principal.id))
      .for("update");
    if (!operator?.active) throw new DomainError("unauthenticated", 401);

    await tx
      .delete(devicePairingChallenges)
      .where(
        or(
          lte(devicePairingChallenges.expiresAt, now),
          isNotNull(devicePairingChallenges.consumedAt),
        ),
      );

    const [challenge] = await tx
      .insert(devicePairingChallenges)
      .values({
        codeHash: pairingHash(code, binding),
        userId: principal.id,
        serverOrigin,
        expiresAt,
      })
      .returning({ id: devicePairingChallenges.id });
    if (!challenge) throw new DomainError("conflict", 409);

    await tx.insert(audit).values({
      actorId: principal.id,
      action: "device_pairing.create",
      targetId: challenge.id,
      detail: { serverOrigin, expiresAt: expiresAt.toISOString() },
    });

    return {
      operator: { id: operator.id, name: operator.name, email: operator.email },
      pairingId: challenge.id,
    };
  });

  return { code, serverOrigin, expiresAt, operator, pairingId };
}

function clientAddress(request: Request): string {
  // Match the deployment's existing forwarded-address rule: the nearest proxy
  // is the last address it appended, while earlier values came from the client.
  const forwarded = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  const address = [
    forwarded,
    request.headers.get("x-real-ip"),
    request.headers.get("cf-connecting-ip"),
  ]
    .map((value) => value?.trim())
    .find((value) => value !== undefined && value.length > 0);
  return (address ?? "unknown").slice(0, 200);
}

async function countRedeemAttempt(request: Request, now: Date): Promise<void> {
  const ipHash = createHmac("sha256", env().BETTER_AUTH_SECRET)
    .update(clientAddress(request))
    .digest("hex");
  const windowCutoff = new Date(now.getTime() - attemptWindowMs);
  const [bucket] = await db()
    .insert(devicePairingAttempts)
    .values({ ipHash, windowStartedAt: now, attempts: 1 })
    .onConflictDoUpdate({
      target: devicePairingAttempts.ipHash,
      set: {
        windowStartedAt: sql`case when ${devicePairingAttempts.windowStartedAt} <= ${sql.param(windowCutoff, devicePairingAttempts.windowStartedAt)} then ${sql.param(now, devicePairingAttempts.windowStartedAt)} else ${devicePairingAttempts.windowStartedAt} end`,
        attempts: sql`case when ${devicePairingAttempts.windowStartedAt} <= ${sql.param(windowCutoff, devicePairingAttempts.windowStartedAt)} then 1 else ${devicePairingAttempts.attempts} + 1 end`,
      },
    })
    .returning({
      attempts: devicePairingAttempts.attempts,
      windowStartedAt: devicePairingAttempts.windowStartedAt,
    });

  // Keep old hashed buckets from accumulating. The current request has already
  // been counted, so this cleanup does not weaken the concurrent rate check.
  await db()
    .delete(devicePairingAttempts)
    .where(lt(devicePairingAttempts.windowStartedAt, new Date(now.getTime() - 24 * 60 * 60_000)));

  if (bucket && bucket.attempts > maxRedeemAttempts) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((bucket.windowStartedAt.getTime() + attemptWindowMs - now.getTime()) / 1000),
    );
    throw new DomainError("rate_limited", 429, retryAfterSeconds);
  }
}

function sameCode(given: string, expected: string): boolean {
  return timingSafeEqual(Buffer.from(hash(given), "hex"), Buffer.from(hash(expected), "hex"));
}

// The demonstration code pairs any number of devices with one operator and is never used up. Only an isolated
// installation accepts it (see DEMO_PAIRING_CODE in env.ts).
async function redeemDemoPairing(email: string, deviceName: string) {
  const token = `aidesk_device_${randomBytes(32).toString("base64url")}`;
  const redeemed = await db().transaction(async (tx) => {
    const [operator] = await tx
      .select({ id: user.id, name: user.name, email: user.email, active: user.active })
      .from(user)
      .where(eq(user.email, email))
      .for("update");
    if (!operator?.active) return null;
    const [device] = await tx
      .insert(pairedDevices)
      .values({ userId: operator.id, name: deviceName, tokenHash: hash(token) })
      .returning({
        id: pairedDevices.id,
        name: pairedDevices.name,
        createdAt: pairedDevices.createdAt,
      });
    if (!device) throw new DomainError("conflict", 409);
    await tx.insert(audit).values({
      actorId: operator.id,
      action: "device_pairing.redeem",
      targetId: device.id,
      detail: { demonstration: true, deviceName: device.name },
    });
    return { device, operator };
  });
  if (!redeemed) throw new DomainError("unauthenticated", 401);
  return {
    device: redeemed.device,
    serverOrigin: publicOrigin(),
    operator: {
      id: redeemed.operator.id,
      name: redeemed.operator.name,
      email: redeemed.operator.email,
    },
    token,
  };
}

export async function redeemDevicePairing(input: unknown, request: Request) {
  if (request.headers.has("cookie") || request.headers.has("authorization"))
    throw new DomainError("forbidden", 403);

  const values = redeemInput.parse(input);
  const now = new Date();
  await countRedeemAttempt(request, now);
  const demo = demoPairing();
  if (!values.codeVerifier && demo && sameCode(values.code, demo.code))
    return redeemDemoPairing(demo.email, values.deviceName);
  if (!codePattern.test(values.code)) throw new DomainError("unauthenticated", 401);
  const binding = values.codeVerifier
    ? {
        challenge: createHash("sha256").update(values.codeVerifier).digest("base64url"),
        deviceName: values.deviceName,
      }
    : undefined;

  const token = `aidesk_device_${randomBytes(32).toString("base64url")}`;
  const redeemed = await db().transaction(async (tx) => {
    await tx.delete(devicePairingChallenges).where(lte(devicePairingChallenges.expiresAt, now));
    const [challenge] = await tx
      .select()
      .from(devicePairingChallenges)
      .where(eq(devicePairingChallenges.codeHash, pairingHash(values.code, binding)))
      .for("update")
      .limit(1);

    if (
      !challenge ||
      challenge.consumedAt ||
      challenge.expiresAt <= now ||
      challenge.serverOrigin !== publicOrigin()
    )
      return null;

    const [consumed] = await tx
      .update(devicePairingChallenges)
      .set({ consumedAt: now })
      .where(
        and(
          eq(devicePairingChallenges.id, challenge.id),
          isNull(devicePairingChallenges.consumedAt),
          gt(devicePairingChallenges.expiresAt, now),
        ),
      )
      .returning({ id: devicePairingChallenges.id, userId: devicePairingChallenges.userId });
    if (!consumed) return null;

    const [operator] = await tx
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        owner: user.owner,
        active: user.active,
      })
      .from(user)
      .where(eq(user.id, consumed.userId))
      .for("update");
    if (!operator?.active) return null;

    const [device] = await tx
      .insert(pairedDevices)
      .values({ userId: operator.id, name: values.deviceName, tokenHash: hash(token) })
      .returning({
        id: pairedDevices.id,
        name: pairedDevices.name,
        createdAt: pairedDevices.createdAt,
      });
    if (!device) throw new DomainError("conflict", 409);

    await tx.insert(audit).values({
      actorId: operator.id,
      action: "device_pairing.redeem",
      targetId: device.id,
      detail: { challengeId: consumed.id, deviceName: device.name },
    });

    return { device, operator };
  });

  if (!redeemed) throw new DomainError("unauthenticated", 401);
  return {
    device: redeemed.device,
    serverOrigin: publicOrigin(),
    operator: {
      id: redeemed.operator.id,
      name: redeemed.operator.name,
      email: redeemed.operator.email,
    },
    token,
  };
}

export async function listPairedDevices(principal: Principal) {
  requireHuman(principal);
  return db()
    .select({
      id: pairedDevices.id,
      name: pairedDevices.name,
      createdAt: pairedDevices.createdAt,
      lastUsedAt: pairedDevices.lastUsedAt,
      revokedAt: pairedDevices.revokedAt,
    })
    .from(pairedDevices)
    .where(eq(pairedDevices.userId, principal.id))
    .orderBy(desc(pairedDevices.createdAt));
}

export async function revokePairedDevice(principal: Principal, deviceId: string) {
  requireHuman(principal);
  const parsedId = z.uuid().parse(deviceId);
  const [device] = await db()
    .select({ id: pairedDevices.id, revokedAt: pairedDevices.revokedAt })
    .from(pairedDevices)
    .where(and(eq(pairedDevices.id, parsedId), eq(pairedDevices.userId, principal.id)))
    .limit(1);
  if (!device) throw new DomainError("not_found", 404);
  if (device.revokedAt) return { revoked: false };

  const now = new Date();
  const result = await db().transaction(async (tx) => {
    const [revoked] = await tx
      .update(pairedDevices)
      .set({ revokedAt: now })
      .where(
        and(
          eq(pairedDevices.id, device.id),
          eq(pairedDevices.userId, principal.id),
          isNull(pairedDevices.revokedAt),
        ),
      )
      .returning({ id: pairedDevices.id });
    if (!revoked) return false;

    await tx.insert(audit).values({
      actorId: principal.id,
      action: "device_pairing.revoke",
      targetId: device.id,
    });
    return true;
  });
  return { revoked: result };
}

export async function cancelDevicePairing(principal: Principal, pairingId: string) {
  requireBrowserHuman(principal);
  const parsedId = z.uuid().parse(pairingId);
  const now = new Date();
  return db().transaction(async (tx) => {
    const [challenge] = await tx
      .delete(devicePairingChallenges)
      .where(
        and(
          eq(devicePairingChallenges.id, parsedId),
          eq(devicePairingChallenges.userId, principal.id),
          isNull(devicePairingChallenges.consumedAt),
          gt(devicePairingChallenges.expiresAt, now),
        ),
      )
      .returning({ id: devicePairingChallenges.id });
    if (!challenge) throw new DomainError("not_found", 404);

    await tx.insert(audit).values({
      actorId: principal.id,
      action: "device_pairing.cancel",
      targetId: challenge.id,
    });
    return { cancelled: true };
  });
}
