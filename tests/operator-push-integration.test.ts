import { applePushContract } from "../src/domain/apple-push-contract";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Principal } from "../src/domain/permissions";
import { db, sqlClient } from "../src/server/db";
import {
  audit,
  jobs,
  memberships,
  notifications,
  operatorPushConfig as operatorPushConfigTable,
  operatorPushDevices,
  pairedDevices,
  projects,
  tickets,
  user,
} from "../src/server/db/schema";
import { resetEnv } from "../src/server/env";
import { runIdempotentJob } from "../src/server/jobs";
import { notifyKind } from "../src/server/notifications";
import { operatorPushConfig } from "../src/server/operator-push-config";
import { getOperatorPushSetup, setOperatorPushSetup } from "../src/server/operator-push-config";
import { keyStatus } from "../src/server/key-rotation";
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
const configOwnerId = randomUUID();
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
  await db().delete(operatorPushConfigTable).where(eq(operatorPushConfigTable.id, "installation"));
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
  await db().delete(operatorPushConfigTable).where(eq(operatorPushConfigTable.id, "installation"));
  await db().delete(jobs).where(eq(jobs.projectId, projectId));
  await db().delete(audit).where(eq(audit.actorId, actorId));
  await db().delete(projects).where(eq(projects.id, projectId));
  await db().delete(user).where(eq(user.id, actorId));
  await db().delete(user).where(eq(user.id, configOwnerId));
  await sqlClient().end();
});

it("reads the current project preference before sending ticket details to Apple", async () => {
  const installation = await registerOperatorPushDevice(device, {
    platform: "apns",
    label: "iPhone",
    deviceToken: randomBytes(32).toString("hex"),
  });
  const ticketId = randomUUID();
  await db().insert(tickets).values({
    id: ticketId,
    projectId,
    subject: "Delivery update",
    requesterEmail: "sender@example.test",
    requesterName: "Sender",
    language: "en",
  });
  const [notice] = await db()
    .insert(notifications)
    .values({ userId: actorId, projectId, ticketId, kind: "new_ticket" })
    .returning({ id: notifications.id });
  if (!notice) throw new Error("Missing test notification");

  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const apns = {
    teamId: "TEAM123456",
    keyId: "KEY1234567",
    privateKeyPem: key.privateKey.export({ type: "pkcs8", format: "pem" }),
    topic: "eu.example.aidesk",
  };
  const alerts: string[] = [];
  const connectHttp2 = () =>
    Object.assign(new EventEmitter(), {
      close: vi.fn(),
      request() {
        const stream = Object.assign(new EventEmitter(), {
          end(body: string) {
            alerts.push(body);
            queueMicrotask(() => {
              stream.emit("response", { ":status": 200 });
              stream.emit("end");
            });
          },
        });
        return stream;
      },
    }) as never;

  try {
    for (const mode of ["ticket_with_email", "ticket", "generic"]) {
      await db()
        .update(projects)
        .set({ settings: { notifyNewTicket: "members", applePushContent: mode } })
        .where(eq(projects.id, projectId));
      await expect(
        deliverOperatorPushWakeup(
          { notificationId: notice.id, deviceId: installation.id },
          { apns, revision: "environment" },
          { connectHttp2 },
        ),
      ).resolves.toEqual({ state: "sent", status: 200 });
    }
    expect(alerts).toHaveLength(3);
    expect(alerts[0]).toContain("sender@example.test");
    expect(alerts[0]).toContain("Delivery update");
    expect(alerts[1]).toContain("Delivery update");
    expect(alerts[1]).not.toContain("sender@example.test");
    expect(alerts[2]).toContain("aidesk.push.new_ticket");
    expect(alerts[2]).not.toContain("Delivery update");
    expect(alerts[2]).not.toContain("sender@example.test");
  } finally {
    await db().delete(notifications).where(eq(notifications.id, notice.id));
    await db().delete(tickets).where(eq(tickets.id, ticketId));
    await db().delete(operatorPushDevices).where(eq(operatorPushDevices.id, installation.id));
    await db()
      .update(projects)
      .set({ settings: { notifyNewTicket: "members" } })
      .where(eq(projects.id, projectId));
  }
});

it("registers paired Android FCM tokens, queues generic relay alerts, and revokes stale tokens", async () => {
  vi.stubEnv("OPERATOR_WORKSPACE_ENABLED", "true");
  vi.stubEnv("APP_URL", "https://desk.example.test");
  vi.stubEnv("ANDROID_PUSH_ENABLED", "true");
  vi.stubEnv("PUSH_RELAY_URL", "https://push.example.test");
  vi.stubEnv("PUSH_RELAY_KEY", "pr_test-key");
  resetEnv();
  const firstToken = `fcm:${randomBytes(32).toString("base64url")}`;
  const refreshedToken = `fcm:${randomBytes(32).toString("base64url")}`;
  let registrationId: string | null = null;
  let noticeId: string | null = null;
  let ticketId: string | null = null;
  const queuedIds: string[] = [];
  try {
    vi.stubEnv("ANDROID_PUSH_ENABLED", "false");
    resetEnv();
    await expect(
      registerOperatorPushDevice(device, {
        platform: "android",
        label: "Pixel 10 Pro",
        fcmToken: firstToken,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    vi.stubEnv("ANDROID_PUSH_ENABLED", "true");
    resetEnv();
    await expect(
      registerOperatorPushDevice(human, {
        platform: "android",
        label: "Pixel",
        fcmToken: firstToken,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      registerOperatorPushDevice(device, {
        platform: "android",
        label: "Pixel",
        fcmToken: "too-short",
      }),
    ).rejects.toThrow();

    const first = await registerOperatorPushDevice(device, {
      platform: "android",
      label: "Pixel 10 Pro",
      fcmToken: firstToken,
    });
    registrationId = first.id;
    expect(first).toMatchObject({ platform: "android", label: "Pixel 10 Pro", revokedAt: null });
    expect(JSON.stringify(first)).not.toContain(firstToken);
    const [sealed] = await db().execute<{ credentials: string }>(sql`
      select credentials from ${operatorPushDevices} where id = ${first.id}
    `);
    expect(sealed?.credentials).toBeTruthy();
    expect(sealed?.credentials).not.toContain(firstToken);
    expect(await listOperatorPushDevices(device)).toEqual([first]);
    expect(await listOperatorPushDevices(otherDevice)).toEqual([]);

    const refreshed = await registerOperatorPushDevice(device, {
      platform: "android",
      label: "Pixel 10 Pro",
      fcmToken: refreshedToken,
    });
    expect(refreshed.id).toBe(first.id);
    expect(refreshed.revokedAt).toBeNull();

    ticketId = randomUUID();
    await db().insert(tickets).values({
      id: ticketId,
      projectId,
      subject: "Private customer subject",
      requesterEmail: "private-sender@example.test",
      requesterName: "Customer",
      language: "en",
    });
    await db()
      .update(projects)
      .set({ settings: { notifyNewTicket: "members", applePushContent: "ticket_with_email" } })
      .where(eq(projects.id, projectId));
    await expect(
      db().transaction((tx) => notifyKind(tx, projectId, "new_ticket", { ticketId })),
    ).resolves.toEqual([{ userId: actorId, kind: "new_ticket", ticketId }]);
    const [notice] = await db()
      .select()
      .from(notifications)
      .where(eq(notifications.projectId, projectId));
    if (!notice) throw new Error("Missing test notification");
    noticeId = notice.id;

    const config = await operatorPushConfig();
    const relay = config.android;
    if (!relay) throw new Error("Missing Android relay configuration");
    expect(relay).toMatchObject({ relayUrl: "https://push.example.test", relayApp: "aidesk" });
    const queued = (await db().select().from(jobs).where(eq(jobs.projectId, projectId))).filter(
      (job) =>
        job.type === operatorPushWakeupJobType &&
        (job.payload as { notificationId?: string }).notificationId === notice.id,
    );
    expect(queued).toHaveLength(1);
    queuedIds.push(...queued.map((job) => job.id));
    expect(queued[0]?.payload).toMatchObject({ notificationId: notice.id, deviceId: first.id });
    expect(queued[0]?.payload).toMatchObject({ configRevision: config.revision });

    const answers = [{ status: "sent" }, { status: "invalid_token" }];
    const requests: Record<string, unknown>[] = [];
    const dependencies = {
      fetch: vi.fn((_url: URL | string, init?: RequestInit) => {
        requests.push(JSON.parse(init?.body as string) as Record<string, unknown>);
        return Promise.resolve(Response.json(answers.shift()));
      }) as unknown as typeof globalThis.fetch,
      resolveHost: () =>
        Promise.resolve({
          verdict: "allowed" as const,
          addresses: [{ address: "8.8.8.8", family: 4 }],
        }),
    };
    const queuedPayload = queued[0]?.payload;
    if (!queuedPayload) throw new Error("Missing queued Android push payload");
    expect(
      await deliverOperatorPushWakeup(
        queuedPayload,
        { android: relay, revision: "stored:changed" },
        dependencies,
      ),
    ).toEqual({ state: "stale" });
    expect(dependencies.fetch).not.toHaveBeenCalled();
    const wake = () =>
      deliverOperatorPushWakeup(
        queuedPayload,
        { android: relay, revision: config.revision },
        dependencies,
      );
    expect(await wake()).toEqual({ state: "sent", status: 200 });
    expect(requests[0]).toEqual({
      app: "aidesk",
      platform: "android",
      token: refreshedToken,
      event: "aidesk.push.new_ticket",
      catalogVersion: applePushContract.version,
      catalogSha256: applePushContract.sha256,
      id: notice.id,
      server: "desk.example.test",
    });
    expect(JSON.stringify(requests[0])).not.toContain("Private customer subject");
    expect(JSON.stringify(requests[0])).not.toContain("private-sender@example.test");
    expect(await wake()).toEqual({ state: "revoked", status: 410 });
    expect(await listOperatorPushDevices(device)).toMatchObject([
      { revokedAt: expect.any(String) },
    ]);

    const recovered = await registerOperatorPushDevice(device, {
      platform: "android",
      label: "Pixel 10 Pro",
      fcmToken: firstToken,
    });
    expect(recovered).toMatchObject({ id: first.id, revokedAt: null });
    expect(await revokeOperatorPushDevice(device, first.id)).toEqual({ revoked: true });
  } finally {
    if (registrationId)
      await db().delete(operatorPushDevices).where(eq(operatorPushDevices.id, registrationId));
    if (noticeId) await db().delete(notifications).where(eq(notifications.id, noticeId));
    if (ticketId) await db().delete(tickets).where(eq(tickets.id, ticketId));
    if (queuedIds.length > 0) await db().delete(jobs).where(inArray(jobs.id, queuedIds));
    await db()
      .update(projects)
      .set({ settings: { notifyNewTicket: "members" } })
      .where(eq(projects.id, projectId));
    vi.unstubAllEnvs();
    resetEnv();
  }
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
    const activeConfig = await operatorPushConfig();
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
        queueOperatorPushWakeups(tx, [notificationId, notificationId], activeConfig.revision),
      ),
    ).toBe(0);
    const wake = (deviceId: string) =>
      deliverOperatorPushWakeup(
        { notificationId, deviceId, configRevision: activeConfig.revision },
        { revision: activeConfig.revision },
      );
    expect(
      await deliverOperatorPushWakeup(
        { notificationId, deviceId: first.id },
        { revision: "environment" },
      ),
    ).toEqual({ state: "unconfigured" });
    expect(
      await deliverOperatorPushWakeup(
        { notificationId, deviceId: first.id },
        { revision: "stored:changed" },
      ),
    ).toEqual({ state: "stale" });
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
        { notificationId, deviceId: viaRelay.id, configRevision: activeConfig.revision },
        { apns: relay, revision: activeConfig.revision },
        {
          fetch: fetch as unknown as typeof globalThis.fetch,
          resolveHost: () =>
            Promise.resolve({
              verdict: "allowed" as const,
              addresses: [{ address: "8.8.8.8", family: 4 }],
            }),
        },
      );
    expect(await relayWake()).toEqual({ state: "sent", status: 200 });
    expect(requests[0]).toEqual({
      url: "https://push.example.test/v1/push",
      body: {
        app: "aidesk",
        platform: "ios",
        token: relayToken,
        sandbox: false,
        event: "aidesk.push.new_ticket",
        catalogVersion: applePushContract.version,
        catalogSha256: applePushContract.sha256,
        id: notificationId,
        server: "desk.example.test",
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

it("keeps owner relay selection encrypted, versioned, and isolated from environment settings", async () => {
  const owner: Principal = {
    id: configOwnerId,
    kind: "human",
    active: true,
    owner: true,
    grants: [],
  };
  await db()
    .insert(user)
    .values({ id: configOwnerId, name: "Owner", email: `${configOwnerId}@example.test` });
  vi.stubEnv("OPERATOR_WORKSPACE_ENABLED", "true");
  vi.stubEnv("APP_URL", "https://desk.example.test");
  vi.stubEnv("ANDROID_PUSH_ENABLED", "true");
  vi.stubEnv("PUSH_RELAY_URL", "");
  vi.stubEnv("PUSH_RELAY_KEY", "");
  resetEnv();

  const resolver = vi.fn((_host: string, options?: { publicOnly?: boolean }) => {
    expect(options?.publicOnly).toBe(true);
    return Promise.resolve({
      verdict: "allowed" as const,
      addresses: [{ address: "8.8.8.8", family: 4 }],
    });
  });
  const refusedResolver = () => Promise.resolve({ verdict: "refused" as const, addresses: [] });
  const serverKey = "pr_custom-secret";
  try {
    await expect(getOperatorPushSetup(human)).rejects.toMatchObject({ code: "forbidden" });
    const initial = await getOperatorPushSetup(owner);
    expect(initial).toMatchObject({
      mode: "off",
      source: "default",
      ready: false,
      updatedAt: null,
    });

    await expect(
      setOperatorPushSetup(
        owner,
        {
          mode: "custom",
          expectedUpdatedAt: null,
          relayUrl: "https://127.0.0.1:8080",
          relayApp: "aidesk",
          relayKey: serverKey,
        },
        { resolveHost: refusedResolver },
      ),
    ).rejects.toMatchObject({ code: "invalid_input", status: 400 });

    const custom = await setOperatorPushSetup(
      owner,
      {
        mode: "custom",
        expectedUpdatedAt: null,
        relayUrl: "https://relay.example.test/base",
        relayApp: "aidesk",
        relayKey: serverKey,
      },
      { resolveHost: resolver },
    );
    expect(custom).toMatchObject({
      mode: "custom",
      source: "stored",
      relayUrl: "https://relay.example.test/base/",
      relayApp: "aidesk",
      secretConfigured: true,
      ready: true,
    });
    expect(JSON.stringify(custom)).not.toContain(serverKey);
    const [rawCustom] = await db().execute<{ custom_relay_key: string }>(sql`
      select custom_relay_key from ${operatorPushConfigTable} where id = 'installation'
    `);
    expect(rawCustom?.custom_relay_key).toBeTruthy();
    expect(rawCustom?.custom_relay_key).not.toContain(serverKey);
    expect(await operatorPushConfig()).toMatchObject({
      apns: {
        relayUrl: "https://relay.example.test/base/",
        relayApp: "aidesk",
        relayKey: serverKey,
        publicOnly: true,
      },
      android: {
        relayUrl: "https://relay.example.test/base/",
        relayApp: "aidesk",
        relayKey: serverKey,
        publicOnly: true,
      },
    });

    const preserved = await setOperatorPushSetup(
      owner,
      {
        mode: "custom",
        expectedUpdatedAt: custom.updatedAt,
        relayUrl: "https://relay.example.test/base/",
        relayApp: "aidesk",
      },
      { resolveHost: resolver },
    );
    expect(preserved.secretConfigured).toBe(true);
    await expect(
      setOperatorPushSetup(
        owner,
        {
          mode: "custom",
          expectedUpdatedAt: preserved.updatedAt,
          relayUrl: "https://other.example.test/base",
          relayApp: "aidesk",
        },
        { resolveHost: resolver },
      ),
    ).rejects.toMatchObject({ code: "invalid_input", status: 400 });
    await expect(
      setOperatorPushSetup(owner, { mode: "off", expectedUpdatedAt: custom.updatedAt }),
    ).rejects.toMatchObject({ code: "conflict", status: 409 });
    expect(resolver).toHaveBeenCalledTimes(3);

    const off = await setOperatorPushSetup(owner, {
      mode: "off",
      expectedUpdatedAt: preserved.updatedAt,
    });
    expect(off).toMatchObject({ mode: "off", source: "stored", ready: false });
    const offConfig = await operatorPushConfig();
    expect(offConfig.apns).toBeUndefined();
    expect(offConfig.android).toBeUndefined();
    await expect(
      registerOperatorPushDevice(device, {
        platform: "android",
        label: "Pixel while push is off",
        fcmToken: `fcm:${randomBytes(32).toString("base64url")}`,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });

    vi.stubEnv("APNS_TEAM_ID", "ENVTEAM123");
    vi.stubEnv("APNS_KEY_ID", "ENVKEY123");
    vi.stubEnv("APNS_PRIVATE_KEY", "env-private-key-placeholder");
    vi.stubEnv("APNS_TOPIC", "cc.metaneutrons.aidesk");
    resetEnv();
    const environment = await setOperatorPushSetup(owner, {
      mode: "environment",
      expectedUpdatedAt: off.updatedAt,
    });
    expect(environment).toMatchObject({ mode: "environment", source: "environment", ready: true });
    expect(environment.relayUrl).toBeNull();
    expect((await operatorPushConfig()).apns).toMatchObject({ teamId: "ENVTEAM123" });
    expect((await operatorPushConfig()).android).toBeUndefined();

    vi.stubEnv("PUSH_RELAY_URL", "https://environment-relay.example.test");
    vi.stubEnv("PUSH_RELAY_KEY", "pr_environment-key");
    resetEnv();
    await setOperatorPushSetup(owner, {
      mode: "environment",
      expectedUpdatedAt: environment.updatedAt,
    });
    expect(await operatorPushConfig()).toMatchObject({
      apns: { relayUrl: "https://environment-relay.example.test", relayKey: "pr_environment-key" },
      android: {
        relayUrl: "https://environment-relay.example.test",
        relayKey: "pr_environment-key",
      },
    });

    const beforeHosted = await getOperatorPushSetup(owner);
    const registrationCalls: {
      authorization: string | undefined;
      body: Record<string, unknown>;
    }[] = [];
    const responses = [
      { status: 201, body: JSON.stringify({ key: "pr_hosted_first" }) },
      { status: 409, body: JSON.stringify({ error: "install_id_in_use" }) },
      { status: 201, body: JSON.stringify({ key: "pr_hosted_second" }) },
      { status: 200, body: JSON.stringify({ key: "pr_hosted_third" }) },
    ];
    const post = vi.fn((_url: URL, headers: Record<string, string>, body: string) => {
      registrationCalls.push({
        authorization: headers.authorization,
        body: JSON.parse(body) as Record<string, unknown>,
      });
      const response = responses.shift();
      if (!response) throw new Error("unexpected_registration");
      return Promise.resolve(response);
    });
    expect(registrationCalls).toHaveLength(0);
    const hosted = await setOperatorPushSetup(
      owner,
      { mode: "hosted", expectedUpdatedAt: beforeHosted.updatedAt },
      { resolveHost: resolver, post },
    );
    expect(hosted).toMatchObject({ mode: "hosted", source: "stored", relayApp: "aidesk" });
    expect(await operatorPushConfig()).toMatchObject({
      apns: { relayUrl: "https://push.metaneutrons.cc/", relayKey: "pr_hosted_first" },
      android: { relayUrl: "https://push.metaneutrons.cc/", relayKey: "pr_hosted_first" },
    });
    vi.stubEnv("ANDROID_PUSH_ENABLED", "false");
    resetEnv();
    expect((await operatorPushConfig()).android).toBeUndefined();
    await expect(
      registerOperatorPushDevice(device, {
        platform: "android",
        label: "Pixel with FCM disabled",
        fcmToken: `fcm:${randomBytes(32).toString("base64url")}`,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    vi.stubEnv("ANDROID_PUSH_ENABLED", "true");
    resetEnv();
    expect((await operatorPushConfig()).android).toMatchObject({ relayKey: "pr_hosted_first" });
    expect(registrationCalls[0]).toMatchObject({
      authorization: undefined,
      body: { app: "aidesk" },
    });
    expect(Object.keys(registrationCalls[0]?.body ?? {}).sort()).toEqual(["app", "installId"]);

    const recovered = await setOperatorPushSetup(
      owner,
      { mode: "hosted", expectedUpdatedAt: hosted.updatedAt },
      { resolveHost: resolver, post },
    );
    expect(registrationCalls[1]?.authorization).toBe("Bearer pr_hosted_first");
    expect(registrationCalls[2]?.authorization).toBeUndefined();
    expect(registrationCalls[2]?.body.installId).not.toBe(registrationCalls[1]?.body.installId);
    expect(recovered.mode).toBe("hosted");

    const selectCustom = await setOperatorPushSetup(
      owner,
      {
        mode: "custom",
        expectedUpdatedAt: recovered.updatedAt,
        relayUrl: "https://relay.example.test/base/",
        relayApp: "aidesk",
      },
      { resolveHost: resolver },
    );
    expect(await operatorPushConfig()).toMatchObject({
      apns: { relayUrl: "https://relay.example.test/base/", relayKey: serverKey },
      android: { relayUrl: "https://relay.example.test/base/", relayKey: serverKey },
    });
    const returnHosted = await setOperatorPushSetup(
      owner,
      { mode: "hosted", expectedUpdatedAt: selectCustom.updatedAt },
      { resolveHost: resolver, post },
    );
    expect(registrationCalls[3]?.authorization).toBe("Bearer pr_hosted_second");
    expect(returnHosted.mode).toBe("hosted");

    const status = await keyStatus(owner);
    expect(status.groups.find(({ name }) => name === "push_config")).toMatchObject({
      total: 2,
      current: 2,
      previous: 0,
      unreadable: 0,
    });
    const auditRows = await db()
      .select({ detail: audit.detail })
      .from(audit)
      .where(eq(audit.actorId, configOwnerId));
    expect(JSON.stringify(auditRows)).not.toContain(serverKey);
    expect(JSON.stringify(auditRows)).not.toContain("pr_hosted_first");

    await db().delete(user).where(eq(user.id, configOwnerId));
    const [retained] = await db().execute<{ mode: string; updated_by: string }>(sql`
      select mode, updated_by from ${operatorPushConfigTable} where id = 'installation'
    `);
    expect(retained).toMatchObject({ mode: "hosted", updated_by: configOwnerId });
    expect((await operatorPushConfig()).apns).toMatchObject({ relayKey: "pr_hosted_third" });
    expect((await operatorPushConfig()).android).toMatchObject({ relayKey: "pr_hosted_third" });
  } finally {
    vi.unstubAllEnvs();
    resetEnv();
  }
});
