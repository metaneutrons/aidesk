import { and, eq, inArray, isNull } from "drizzle-orm";
import { createECDH } from "node:crypto";
import { z } from "zod";
import { applePushContract } from "../domain/apple-push-contract";
import { applePushContentOf } from "../domain/configuration";
import type { Principal } from "../domain/permissions";
import { db } from "./db";
import { audit, jobs, notifications, projects, tickets, user } from "./db/schema";
import { operatorPushDevices } from "./db/operator-push-schema";
import { pairedDevices } from "./db/device-schema";
import { DomainError } from "./errors";
import { resolveHost } from "./host-guard";
import { operatorPushConfig } from "./operator-push-config";
import { grantsOf, peopleWith } from "./grants";
import {
  sendApnsWakeup,
  sendApnsWakeupViaRelay,
  sendFcmWakeupViaRelay,
  viaRelay,
  sendWebPushWakeup,
  type OperatorPushTransportConfig,
  type PushTransportDependencies,
  type WebPushSubscription,
} from "./operator-push-transports";

const label = z.string().trim().min(1).max(100);
const base64Url = z.string().regex(/^[A-Za-z0-9_-]+$/);
const fcmToken = z
  .string()
  .regex(/^[A-Za-z0-9:_-]{20,1000}$/)
  .describe("Firebase Cloud Messaging registration token, 20 to 1000 allowed characters");
export const operatorPushRegistration = z.discriminatedUnion("platform", [
  z
    .object({
      platform: z.literal("webpush"),
      installationId: z.uuid(),
      label,
      subscription: z
        .object({
          endpoint: z.url().max(2048),
          keys: z.object({ p256dh: base64Url, auth: base64Url }).strict(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      platform: z.literal("apns"),
      label,
      deviceToken: z.string().regex(/^[a-f0-9]{64}$/i),
    })
    .strict(),
  z
    .object({
      platform: z.literal("android"),
      label,
      fcmToken,
    })
    .strict(),
]);

export { operatorPushDeviceOut } from "../domain/push-device";
export const operatorPushWakeupJob = z.object({
  notificationId: z.uuid(),
  deviceId: z.uuid(),
  // Old queued rows have no revision and are safely dropped after the upgrade;
  // they must never be delivered through a relay selected later.
  configRevision: z.string().optional(),
});

type PushDevice = typeof operatorPushDevices.$inferSelect;
type PushTx = Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];
const deviceProjection = {
  id: operatorPushDevices.id,
  platform: operatorPushDevices.platform,
  label: operatorPushDevices.label,
  createdAt: operatorPushDevices.createdAt,
  updatedAt: operatorPushDevices.updatedAt,
  lastDeliveredAt: operatorPushDevices.lastDeliveredAt,
  revokedAt: operatorPushDevices.revokedAt,
};

function requireHuman(principal: Principal) {
  if (principal.kind !== "human" || !principal.active) throw new DomainError("forbidden", 403);
}

function deviceView(row: Pick<PushDevice, keyof typeof deviceProjection>) {
  return {
    ...row,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastDeliveredAt: row.lastDeliveredAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}

function validPublicKey(subscription: WebPushSubscription) {
  const point = Buffer.from(subscription.keys.p256dh, "base64url");
  const auth = Buffer.from(subscription.keys.auth, "base64url");
  if (point.length !== 65 || point[0] !== 4 || auth.length < 16 || auth.length > 64)
    throw new DomainError("invalid_input", 400);
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    ecdh.computeSecret(point);
  } catch {
    throw new DomainError("invalid_input", 400);
  }
}

async function validateWebPushEndpoint(endpointText: string) {
  let endpoint: URL;
  try {
    endpoint = new URL(endpointText);
  } catch {
    throw new DomainError("invalid_input", 400);
  }
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username !== "" ||
    endpoint.password !== "" ||
    endpoint.hash !== "" ||
    (endpoint.port !== "" && endpoint.port !== "443")
  )
    throw new DomainError("invalid_input", 400);
  const host = await resolveHost(endpoint.hostname, { publicOnly: true });
  if (host.verdict === "unresolved") throw new DomainError("invalid_input", 400);
  if (host.verdict !== "allowed" || host.addresses.length === 0)
    throw new DomainError("invalid_input", 400);
}

export async function listOperatorPushDevices(principal: Principal) {
  requireHuman(principal);
  const ownDevice = principal.deviceId ? z.uuid().parse(principal.deviceId) : null;
  const rows = await db()
    .select(deviceProjection)
    .from(operatorPushDevices)
    .where(
      and(
        eq(operatorPushDevices.userId, principal.id),
        ownDevice ? eq(operatorPushDevices.installationId, ownDevice) : undefined,
      ),
    )
    .orderBy(operatorPushDevices.createdAt);
  return rows.map(deviceView);
}

export async function registerOperatorPushDevice(principal: Principal, input: unknown) {
  requireHuman(principal);
  const registration = operatorPushRegistration.parse(input);
  let installationId: string;
  let credentials: string;
  if (registration.platform === "apns" || registration.platform === "android") {
    if (!principal.deviceId) throw new DomainError("forbidden", 403);
    installationId = z.uuid().parse(principal.deviceId);
    const [paired] = await db()
      .select({ id: pairedDevices.id })
      .from(pairedDevices)
      .where(
        and(
          eq(pairedDevices.id, installationId),
          eq(pairedDevices.userId, principal.id),
          isNull(pairedDevices.revokedAt),
        ),
      );
    if (!paired) throw new DomainError("forbidden", 403);
    if (registration.platform === "apns") {
      credentials = JSON.stringify({ deviceToken: registration.deviceToken.toLowerCase() });
    } else {
      if (!(await operatorPushConfig()).android) throw new DomainError("forbidden", 403);
      credentials = JSON.stringify({ fcmToken: registration.fcmToken });
    }
  } else {
    if (principal.deviceId) throw new DomainError("forbidden", 403);
    installationId = registration.installationId;
    const subscription = registration.subscription;
    validPublicKey(subscription);
    await validateWebPushEndpoint(subscription.endpoint);
    credentials = JSON.stringify(subscription);
  }

  const now = new Date();
  const result = await db().transaction(async (tx) => {
    const [operator] = await tx
      .select({ active: user.active })
      .from(user)
      .where(eq(user.id, principal.id))
      .for("update");
    if (!operator?.active) throw new DomainError("unauthenticated", 401);

    const [saved] = await tx
      .insert(operatorPushDevices)
      .values({
        userId: principal.id,
        installationId,
        platform: registration.platform,
        label: registration.label,
        credentials,
        revokedAt: null,
        lastDeliveredAt: null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [operatorPushDevices.userId, operatorPushDevices.installationId],
        set: {
          platform: registration.platform,
          label: registration.label,
          credentials,
          revokedAt: null,
          lastDeliveredAt: null,
          updatedAt: now,
        },
      })
      .returning(deviceProjection);
    if (!saved) throw new DomainError("conflict", 409);
    await tx.insert(audit).values({
      actorId: principal.id,
      action: "operator_push.register",
      targetId: saved.id,
      detail: { platform: registration.platform, label: registration.label },
    });
    return saved;
  });
  return deviceView(result);
}

async function revokeDevice(
  tx: PushTx,
  device: Pick<PushDevice, "id" | "userId" | "installationId" | "revokedAt">,
  actorId: string,
) {
  if (device.revokedAt) return false;
  const now = new Date();
  const [revoked] = await tx
    .update(operatorPushDevices)
    .set({ revokedAt: now, updatedAt: now })
    .where(and(eq(operatorPushDevices.id, device.id), isNull(operatorPushDevices.revokedAt)))
    .returning({ id: operatorPushDevices.id });
  if (!revoked) return false;
  await tx.insert(audit).values({
    actorId,
    action: "operator_push.revoke",
    targetId: device.id,
    detail: actorId === device.userId ? {} : { operatorId: device.userId },
  });
  return true;
}

export async function revokeOperatorPushDevice(principal: Principal, rawId: string) {
  requireHuman(principal);
  const id = z.uuid().parse(rawId);
  return db().transaction(async (tx) => {
    const [device] = await tx
      .select({
        id: operatorPushDevices.id,
        userId: operatorPushDevices.userId,
        installationId: operatorPushDevices.installationId,
        revokedAt: operatorPushDevices.revokedAt,
      })
      .from(operatorPushDevices)
      .where(and(eq(operatorPushDevices.id, id), eq(operatorPushDevices.userId, principal.id)))
      .for("update");
    if (!device) throw new DomainError("not_found", 404);
    if (principal.deviceId && device.installationId !== principal.deviceId)
      throw new DomainError("not_found", 404);
    return { revoked: await revokeDevice(tx, device, principal.id) };
  });
}

export async function listOperatorPushDevicesForOwner(principal: Principal, operatorId: string) {
  requireHuman(principal);
  if (!principal.owner || principal.deviceId) throw new DomainError("forbidden", 403);
  const rows = await db()
    .select(deviceProjection)
    .from(operatorPushDevices)
    .where(eq(operatorPushDevices.userId, z.string().min(1).parse(operatorId)))
    .orderBy(operatorPushDevices.createdAt);
  return rows.map(deviceView);
}

export async function revokeOperatorPushDeviceForOwner(
  principal: Principal,
  operatorId: string,
  rawId: string,
) {
  requireHuman(principal);
  if (!principal.owner || principal.deviceId) throw new DomainError("forbidden", 403);
  const id = z.uuid().parse(rawId);
  const userId = z.string().min(1).parse(operatorId);
  return db().transaction(async (tx) => {
    const [device] = await tx
      .select({
        id: operatorPushDevices.id,
        userId: operatorPushDevices.userId,
        installationId: operatorPushDevices.installationId,
        revokedAt: operatorPushDevices.revokedAt,
      })
      .from(operatorPushDevices)
      .where(and(eq(operatorPushDevices.id, id), eq(operatorPushDevices.userId, userId)))
      .for("update");
    if (!device) throw new DomainError("not_found", 404);
    return { revoked: await revokeDevice(tx, device, principal.id) };
  });
}

// Called in the transaction that inserted these exact notification rows. The
// generated job payload contains only the two opaque row IDs needed by the
// worker, and its dedup key is stable per notification and push installation.
export async function queueOperatorPushWakeups(
  tx: PushTx,
  notificationIds: readonly string[],
  configRevision: string,
): Promise<number> {
  const ids = [...new Set(notificationIds.map((id) => z.uuid().parse(id)))];
  if (ids.length === 0) return 0;
  const notices = await tx
    .select({
      id: notifications.id,
      userId: notifications.userId,
      projectId: notifications.projectId,
    })
    .from(notifications)
    .leftJoin(tickets, eq(tickets.id, notifications.ticketId))
    .where(and(inArray(notifications.id, ids), isNull(tickets.trashedAt)));
  if (notices.length === 0) return 0;

  const readable = new Map<string, Set<string>>();
  for (const projectId of new Set(notices.map((notice) => notice.projectId))) {
    readable.set(
      projectId,
      new Set((await peopleWith(projectId, "ticket.read", tx)).map((person) => person.id)),
    );
  }
  const eligibleNotices = notices.filter((notice) =>
    readable.get(notice.projectId)?.has(notice.userId),
  );
  const recipientIds = [...new Set(eligibleNotices.map((notice) => notice.userId))];
  if (recipientIds.length === 0) return 0;

  const devices = await tx
    .select({
      id: operatorPushDevices.id,
      userId: operatorPushDevices.userId,
      platform: operatorPushDevices.platform,
      installationId: operatorPushDevices.installationId,
      pairedUserId: pairedDevices.userId,
      pairedRevokedAt: pairedDevices.revokedAt,
    })
    .from(operatorPushDevices)
    .innerJoin(user, eq(user.id, operatorPushDevices.userId))
    .leftJoin(pairedDevices, eq(pairedDevices.id, operatorPushDevices.installationId))
    .where(
      and(
        inArray(operatorPushDevices.userId, recipientIds),
        eq(user.active, true),
        isNull(operatorPushDevices.revokedAt),
      ),
    );
  const byUser = new Map<string, typeof devices>();
  for (const device of devices) {
    if (
      (device.platform === "apns" || device.platform === "android") &&
      (device.pairedUserId !== device.userId || device.pairedRevokedAt !== null)
    )
      continue;
    const found = byUser.get(device.userId) ?? [];
    found.push(device);
    byUser.set(device.userId, found);
  }
  const values = eligibleNotices.flatMap((notice) =>
    (byUser.get(notice.userId) ?? []).map((device) => ({
      projectId: notice.projectId,
      type: operatorPushWakeupJobType,
      dedupKey: `operator-push:${notice.id}:${device.id}`,
      payload: {
        notificationId: notice.id,
        deviceId: device.id,
        ...(device.platform === "apns" || device.platform === "android" ? { configRevision } : {}),
      },
    })),
  );
  if (values.length === 0) return 0;
  const inserted = await tx
    .insert(jobs)
    .values(values)
    .onConflictDoNothing({ target: jobs.dedupKey })
    .returning({ id: jobs.id });
  return inserted.length;
}

export const operatorPushWakeupJobType = "operator.push-wakeup";

export type OperatorPushWakeupResult =
  | { state: "sent"; status: number }
  | { state: "stale" | "unconfigured" }
  | { state: "revoked"; status: number };

export async function deliverOperatorPushWakeup(
  rawJob: unknown,
  configOverride?: OperatorPushTransportConfig & { revision?: string },
  dependencies: PushTransportDependencies = {},
): Promise<OperatorPushWakeupResult> {
  const job = operatorPushWakeupJob.parse(rawJob);
  const [delivery] = await db()
    .select({
      device: operatorPushDevices,
      noticeUserId: notifications.userId,
      notificationKind: notifications.kind,
      projectId: notifications.projectId,
      readAt: notifications.readAt,
      userActive: user.active,
      archivedAt: projects.archivedAt,
      projectSettings: projects.settings,
      ticketNumber: tickets.number,
      ticketSubject: tickets.subject,
      requesterEmail: tickets.requesterEmail,
    })
    .from(operatorPushDevices)
    .innerJoin(
      notifications,
      and(
        eq(notifications.id, job.notificationId),
        eq(notifications.userId, operatorPushDevices.userId),
      ),
    )
    .innerJoin(user, eq(user.id, operatorPushDevices.userId))
    .innerJoin(projects, eq(projects.id, notifications.projectId))
    .leftJoin(tickets, eq(tickets.id, notifications.ticketId))
    .where(and(eq(operatorPushDevices.id, job.deviceId), isNull(tickets.trashedAt)))
    .limit(1);
  const device = delivery?.device;
  if (
    !delivery ||
    !device ||
    device.revokedAt ||
    !delivery.userActive ||
    delivery.readAt ||
    delivery.archivedAt
  )
    return { state: "stale" };

  const grants = await grantsOf(device.userId);
  if (
    !grants.some(
      (grant) => grant.projectId === delivery.projectId && grant.actions.includes("ticket.read"),
    )
  )
    return { state: "stale" };

  if (device.platform === "apns" || device.platform === "android") {
    const [paired] = await db()
      .select({ id: pairedDevices.id })
      .from(pairedDevices)
      .where(
        and(
          eq(pairedDevices.id, device.installationId),
          eq(pairedDevices.userId, device.userId),
          isNull(pairedDevices.revokedAt),
        ),
      );
    if (!paired) return { state: "stale" };
  }

  // Load the selected transport after current user/project checks. A queued
  // wake-up is dropped when the owner switched providers after it was queued.
  const config = configOverride ?? (await operatorPushConfig());
  if (
    (device.platform === "apns" || device.platform === "android") &&
    ((job.configRevision && job.configRevision !== config.revision) ||
      (!job.configRevision && config.revision !== "environment"))
  )
    return { state: "stale" };

  const pushEvent = applePushContract.keys.find(
    (key) => key === `aidesk.push.${delivery.notificationKind}`,
  );
  const credentials = JSON.parse(device.credentials) as
    { deviceToken: string } | { fcmToken: string } | WebPushSubscription;
  const contentMode = applePushContentOf(delivery.projectSettings);
  const ticketAlert =
    contentMode !== "generic" && delivery.ticketNumber !== null && delivery.ticketSubject !== null
      ? {
          number: delivery.ticketNumber,
          subject: delivery.ticketSubject,
          requesterEmail: contentMode === "ticket_with_email" ? delivery.requesterEmail : null,
        }
      : undefined;
  const result =
    device.platform === "apns"
      ? config.apns && pushEvent
        ? viaRelay(config.apns)
          ? await sendApnsWakeupViaRelay(
              pushEvent,
              (credentials as { deviceToken: string }).deviceToken,
              job.notificationId,
              config.apns,
              dependencies,
            )
          : await sendApnsWakeup(
              pushEvent,
              (credentials as { deviceToken: string }).deviceToken,
              config.apns,
              dependencies,
              ticketAlert,
            )
        : null
      : device.platform === "android"
        ? config.android && pushEvent
          ? await sendFcmWakeupViaRelay(
              pushEvent,
              (credentials as { fcmToken: string }).fcmToken,
              job.notificationId,
              config.android,
              dependencies,
            )
          : null
        : config.webPush
          ? await sendWebPushWakeup(
              credentials as WebPushSubscription,
              config.webPush,
              dependencies,
            )
          : null;
  if (!result) return { state: "unconfigured" };

  const now = new Date();
  if (result.permanent) {
    await db()
      .update(operatorPushDevices)
      .set({ revokedAt: now, updatedAt: now })
      .where(and(eq(operatorPushDevices.id, device.id), isNull(operatorPushDevices.revokedAt)));
    return { state: "revoked", status: result.status };
  }
  await db()
    .update(operatorPushDevices)
    .set({ lastDeliveredAt: now, updatedAt: now })
    .where(and(eq(operatorPushDevices.id, device.id), isNull(operatorPushDevices.revokedAt)));
  return { state: "sent", status: result.status };
}

// Exported only so transport validation can be exercised without a database.
export { validateWebPushEndpoint };
