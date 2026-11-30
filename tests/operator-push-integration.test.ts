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
const human: Principal = {
  id: actorId,
  kind: "human",
  active: true,
  owner: false,
  grants: [{ projectId, actions: ["ticket.read", "ticket.reply"] }],
};
const device = { ...human, deviceId: pairedId };
const otherDevice = { ...human, deviceId: otherPairedId };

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
      [pairedId, otherPairedId].map((id) => ({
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
