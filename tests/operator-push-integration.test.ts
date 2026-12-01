import { randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Principal } from "../src/domain/permissions";
import { db, sqlClient } from "../src/server/db";
import {
  audit,
  jobs,
  memberships,
  notifications,
  operatorPushDevices,
  pairedDevices,
  projects,
  user,
} from "../src/server/db/schema";
import { resetEnv } from "../src/server/env";
import { runIdempotentJob } from "../src/server/jobs";
import { notifyKind } from "../src/server/notifications";
import {
  deliverOperatorPushWakeup,
  listOperatorPushDevices,
  operatorPushWakeupJobType,
  queueOperatorPushWakeups,
  registerOperatorPushDevice,
  revokeOperatorPushDevice,
} from "../src/server/operator-push";

const projectId = randomUUID();
const actorId = randomUUID();
const pairedId = randomUUID();
const otherPairedId = randomUUID();
const relayPairedId = randomUUID();
const human: Principal = {
  id: actorId,
  kind: "human",
  active: true,
  owner: false,
  grants: [{ projectId, actions: ["ticket.read", "ticket.reply"] }],
};
const device = { ...human, deviceId: pairedId };
const otherDevice = { ...human, deviceId: otherPairedId };
const relayDevice = { ...human, deviceId: relayPairedId };

beforeAll(async () => {
  await db()
    .insert(user)
    .values({ id: actorId, name: "Operator", email: `${actorId}@example.test` });
  await db()
    .insert(projects)
    .values({
      id: projectId,
      slug: `push-${projectId}`,
      name: "Desk",
      settings: { notifyNewTicket: "members" },
    });
  await db()
    .insert(memberships)
    .values({
      userId: actorId,
      projectId,
      actions: ["ticket.read", "ticket.reply"],
    });
  await db()
    .insert(pairedDevices)
    .values(
      [pairedId, otherPairedId, relayPairedId].map((id) => ({
        id,
        userId: actorId,
        name: "Apple device",
        tokenHash: randomBytes(32).toString("hex"),
      })),
    );
});

afterAll(async () => {
  await db().delete(jobs).where(eq(jobs.projectId, projectId));
  await db().delete(audit).where(eq(audit.actorId, actorId));
  await db().delete(projects).where(eq(projects.id, projectId));
  await db().delete(user).where(eq(user.id, actorId));
  await sqlClient().end();
});

it("encrypts registrations, queues one wakeup per event and device, and checks live permissions on delivery", async () => {
  const deviceToken = randomBytes(32).toString("hex");
  const registration = { platform: "apns", label: "iPhone", deviceToken };
  await expect(registerOperatorPushDevice(human, registration)).rejects.toMatchObject({
    code: "forbidden",
  });
  const first = await registerOperatorPushDevice(device, registration);
  const second = await registerOperatorPushDevice(otherDevice, { ...registration, label: "Mac" });
  expect(first).toMatchObject({ platform: "apns", label: "iPhone", revokedAt: null });
  expect(await listOperatorPushDevices(device)).toEqual([first]);
  expect(await listOperatorPushDevices(human)).toHaveLength(2);
  expect(JSON.stringify(first)).not.toContain(deviceToken);
  const [sealed] = await db().execute<{ credentials: string }>(sql`
    select credentials from ${operatorPushDevices} where id = ${first.id}
  `);
  expect(sealed?.credentials).toBeTruthy();
  expect(sealed?.credentials).not.toContain(deviceToken);

  vi.stubEnv("APNS_TEAM_ID", "test-team");
  vi.stubEnv("APNS_KEY_ID", "test-key");
  vi.stubEnv("APNS_PRIVATE_KEY", "placeholder-for-revocation-test");
  vi.stubEnv("APNS_TOPIC", "eu.example.aidesk");
  resetEnv();
  try {
    await db().transaction((tx) => notifyKind(tx, projectId, "new_ticket", {}));
    const [notice] = await db()
      .select()
      .from(notifications)
      .where(eq(notifications.projectId, projectId));
    expect(notice).toBeDefined();
    const queued = (await db().select().from(jobs).where(eq(jobs.projectId, projectId))).filter(
      (job) => job.type === operatorPushWakeupJobType,
    );
    expect(queued).toHaveLength(2);
    const notificationId = notice!.id;
    expect(
      await db().transaction((tx) =>
        queueOperatorPushWakeups(tx, [notificationId, notificationId]),
      ),
    ).toBe(0);
    const wake = (deviceId: string) => deliverOperatorPushWakeup({ notificationId, deviceId }, {});
    expect(await wake(first.id)).toEqual({ state: "unconfigured" });

    // Through a push relay: the device token and the notification go to the relay, "sent" counts as delivered
    // and "invalid_token" revokes the device like a 410 from Apple.
    const relayToken = randomBytes(32).toString("hex");
    const viaRelay = await registerOperatorPushDevice(relayDevice, {
      ...registration,
      label: "iPad",
      deviceToken: relayToken,
    });
    const relay = {
      relayUrl: "https://push.example.test",
      relayKey: "pr_test-key",
      relayApp: "aidesk",
      server: "desk.example.test",
    };
    const answers = [{ status: "sent" }, { status: "invalid_token" }];
    const requests: { url: string; body: Record<string, unknown> }[] = [];
    const fetch = vi.fn((url: URL | string, init?: RequestInit) => {
      requests.push({
        url: String(url),
        body: JSON.parse(init?.body as string) as Record<string, unknown>,
      });
      return Promise.resolve(Response.json(answers.shift()));
    });
    const relayWake = () =>
      deliverOperatorPushWakeup(
        { notificationId, deviceId: viaRelay.id },
        { apns: relay },
        { fetch: fetch as unknown as typeof globalThis.fetch },
      );
    expect(await relayWake()).toEqual({ state: "sent", status: 200 });
    expect(requests[0]).toEqual({
      url: "https://push.example.test/v1/push",
      body: {
        app: "aidesk",
        platform: "ios",
        token: relayToken,
        sandbox: false,
        event: "workspace.changed",
        id: notificationId,
        server: "desk.example.test",
        background: true,
      },
    });
    expect(await relayWake()).toEqual({ state: "revoked", status: 410 });
    const [gone] = await db()
      .select({ revokedAt: operatorPushDevices.revokedAt })
      .from(operatorPushDevices)
      .where(eq(operatorPushDevices.id, viaRelay.id));
    expect(gone?.revokedAt).not.toBeNull();
    expect(await relayWake()).toEqual({ state: "stale" });
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(revokeOperatorPushDevice(device, second.id)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await revokeOperatorPushDevice(device, first.id)).toEqual({ revoked: true });
    expect(await wake(first.id)).toEqual({ state: "stale" });
    expect(await wake(second.id)).toEqual({ state: "unconfigured" });

    await db().delete(memberships).where(eq(memberships.userId, actorId));
    expect(await wake(second.id)).toEqual({ state: "stale" });
    expect(await runIdempotentJob({ projectId })).toMatchObject({
      type: operatorPushWakeupJobType,
      outcome: "stale",
    });
    expect(await runIdempotentJob({ projectId })).toMatchObject({
      type: operatorPushWakeupJobType,
      outcome: "stale",
    });
    expect(await runIdempotentJob({ projectId })).toBeNull();
  } finally {
    vi.unstubAllEnvs();
    resetEnv();
  }
});

it("leaves a wake-up queued while delivery is paused and delivers it once the pause is lifted", async () => {
  const [queued] = await db()
    .insert(jobs)
    .values({
      projectId,
      type: operatorPushWakeupJobType,
      dedupKey: `paused-wakeup:${randomUUID()}`,
      payload: { notificationId: randomUUID(), deviceId: randomUUID() },
    })
    .returning();
  vi.stubEnv("DELIVERY_PAUSED", "true");
  resetEnv();
  try {
    expect(await runIdempotentJob({ projectId })).toBeNull();
    const [kept] = await db().select().from(jobs).where(eq(jobs.id, queued!.id));
    expect(kept).toMatchObject({ status: "queued", attempts: 0 });
  } finally {
    vi.unstubAllEnvs();
    resetEnv();
  }
  expect(await runIdempotentJob({ projectId })).toMatchObject({ type: operatorPushWakeupJobType });
});
