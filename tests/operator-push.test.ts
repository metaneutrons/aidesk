import { applePushContract } from "../src/domain/apple-push-contract";
import { createDecipheriv, createECDH, createHmac, generateKeyPairSync, verify } from "node:crypto";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { resolveHost } from "../src/server/host-guard";
import { validateWebPushEndpoint } from "../src/server/operator-push";
import {
  sendApnsWakeup,
  sendApnsWakeupViaRelay,
  sendFcmWakeupViaRelay,
  sendWebPushWakeup,
  type PushTransportDependencies,
} from "../src/server/operator-push-transports";
import { environmentOperatorPushConfig } from "../src/server/operator-push-config";
import { resetEnv } from "../src/server/env";

const encode = (value: Buffer) => value.toString("base64url");
const expand = (prk: Buffer, info: Buffer, length: number) => {
  const blocks: Buffer[] = [];
  let previous = Buffer.alloc(0);
  for (let counter = 1; Buffer.concat(blocks).length < length; counter += 1) {
    previous = createHmac("sha256", prk)
      .update(Buffer.concat([previous, info, Buffer.from([counter])]))
      .digest();
    blocks.push(previous);
  }
  return Buffer.concat(blocks).subarray(0, length);
};
const extract = (salt: Buffer, value: Buffer) => createHmac("sha256", salt).update(value).digest();

describe("operator push endpoint protection", () => {
  it("keeps the shared connection policy stable while rejecting private Web Push targets", async () => {
    expect((await resolveHost("10.0.0.1")).verdict).toBe("allowed");
    expect((await resolveHost("10.0.0.1", { publicOnly: true })).verdict).toBe("refused");
    expect((await resolveHost("2001:db8::1", { publicOnly: true })).verdict).toBe("refused");
    await expect(validateWebPushEndpoint("https://127.0.0.1/push-token")).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      validateWebPushEndpoint("https://169.254.169.254/latest/meta-data"),
    ).rejects.toMatchObject({
      status: 400,
    });
  });

  it("rejects private and limited IPv4/IPv6 ranges and accepts global addresses", async () => {
    const blocked = [
      "0.1.2.3",
      "10.0.0.1",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.1.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "fc00::1",
      "fe80::1",
      "ff02::1",
      "2001:db8::1",
      "2001:20::1",
      "2002::1",
    ];
    for (const address of blocked)
      expect((await resolveHost(address, { publicOnly: true })).verdict, address).toBe("refused");
    for (const address of ["8.8.8.8", "2606:4700:4700::1111"])
      expect((await resolveHost(address, { publicOnly: true })).verdict, address).toBe("allowed");
    await expect(validateWebPushEndpoint("https://8.8.8.8/push-token")).resolves.toBeUndefined();
  });

  it("requires HTTPS without credentials, fragments or nonstandard ports", async () => {
    await expect(validateWebPushEndpoint("http://8.8.8.8/push")).rejects.toMatchObject({
      status: 400,
    });
    await expect(validateWebPushEndpoint("https://user:pass@8.8.8.8/push")).rejects.toMatchObject({
      status: 400,
    });
    await expect(validateWebPushEndpoint("https://8.8.8.8:8443/push")).rejects.toMatchObject({
      status: 400,
    });
    await expect(validateWebPushEndpoint("https://8.8.8.8/push#fragment")).rejects.toMatchObject({
      status: 400,
    });
  });
});

describe("the Web Push transport", () => {
  it("sends a signed, encrypted opaque refresh payload to a pinned public endpoint", async () => {
    const vapid = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const vapidJwk = vapid.privateKey.export({ format: "jwk" });
    const vapidPublic = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(vapidJwk.x ?? "", "base64url"),
      Buffer.from(vapidJwk.y ?? "", "base64url"),
    ]);
    const client = createECDH("prime256v1");
    client.generateKeys();
    const auth = Buffer.alloc(16, 7);
    const subscription = {
      endpoint: "https://push.example.test/endpoint/secret-path?key=secret",
      keys: { p256dh: encode(client.getPublicKey()), auth: encode(auth) },
    };
    const body = {
      subject: "mailto:push@example.test",
      publicKey: encode(vapidPublic),
      privateKey: vapidJwk.d ?? "",
    };
    let sent:
      | { endpoint: URL; headers: Record<string, string>; body: Buffer; addresses: unknown }
      | undefined;
    const dependencies: PushTransportDependencies = {
      now: () => 1_800_000_000_000,
      resolveHost: (host, options) => {
        expect(host).toBe("push.example.test");
        expect(options?.publicOnly).toBe(true);
        return Promise.resolve({
          verdict: "allowed",
          addresses: [{ address: "8.8.8.8", family: 4 }],
        });
      },
      postWebPush: (endpoint, headers, encrypted, addresses) => {
        sent = { endpoint, headers, body: encrypted, addresses };
        return Promise.resolve({ status: 201 });
      },
    };

    await expect(sendWebPushWakeup(subscription, body, dependencies)).resolves.toEqual({
      status: 201,
      permanent: false,
    });
    expect(sent?.endpoint.href).toBe(subscription.endpoint);
    expect(sent?.addresses).toEqual([{ address: "8.8.8.8", family: 4 }]);
    expect(sent?.headers).toMatchObject({
      "content-encoding": "aes128gcm",
      topic: "refresh",
      ttl: "60",
    });

    const authorization = sent?.headers.authorization ?? "";
    const token = /^vapid t=([^,]+), k=(.+)$/.exec(authorization)?.[1] ?? "";
    const [header, claims, signature] = token.split(".");
    const signedInput = `${header ?? ""}.${claims ?? ""}`;
    expect(JSON.parse(Buffer.from(header ?? "", "base64url").toString("utf8"))).toMatchObject({
      alg: "ES256",
      typ: "JWT",
    });
    expect(JSON.parse(Buffer.from(claims ?? "", "base64url").toString("utf8"))).toMatchObject({
      aud: "https://push.example.test",
      sub: body.subject,
    });
    expect(
      verify(
        "sha256",
        Buffer.from(signedInput),
        { key: vapid.publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature ?? "", "base64url"),
      ),
    ).toBe(true);

    const encrypted = sent?.body ?? Buffer.alloc(0);
    const salt = encrypted.subarray(0, 16);
    expect(encrypted.readUInt32BE(16)).toBe(4096);
    const keyLength = encrypted[20] ?? 0;
    const serverPublicKey = encrypted.subarray(21, 21 + keyLength);
    expect(keyLength).toBe(65);
    const payloadAndTag = encrypted.subarray(21 + keyLength);
    const ciphertext = payloadAndTag.subarray(0, -16);
    const authTag = payloadAndTag.subarray(-16);
    const sharedSecret = client.computeSecret(serverPublicKey);
    const authPrk = createHmac("sha256", auth).update(sharedSecret).digest();
    const keyInfo = Buffer.concat([
      Buffer.from("WebPush: info\0", "utf8"),
      client.getPublicKey(),
      serverPublicKey,
    ]);
    const inputKeyMaterial = expand(authPrk, keyInfo, 32);
    const contentPrk = extract(salt, inputKeyMaterial);
    const contentKey = expand(contentPrk, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
    const nonce = expand(contentPrk, Buffer.from("Content-Encoding: nonce\0"), 12);
    const decipher = createDecipheriv("aes-128-gcm", contentKey, nonce);
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    expect(plaintext.at(-1)).toBe(2);
    expect(JSON.parse(plaintext.subarray(0, -1).toString("utf8"))).toEqual({ type: "refresh" });
  });

  it("marks expired subscriptions for revocation", async () => {
    const vapid = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const key = vapid.privateKey.export({ format: "jwk" });
    const publicKey = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(key.x ?? "", "base64url"),
      Buffer.from(key.y ?? "", "base64url"),
    ]);
    const client = createECDH("prime256v1");
    client.generateKeys();
    const result = await sendWebPushWakeup(
      {
        endpoint: "https://push.example.test/send",
        keys: { p256dh: encode(client.getPublicKey()), auth: encode(Buffer.alloc(16, 2)) },
      },
      {
        subject: "mailto:push@example.test",
        publicKey: encode(publicKey),
        privateKey: key.d ?? "",
      },
      {
        resolveHost: () =>
          Promise.resolve({
            verdict: "allowed",
            addresses: [{ address: "8.8.8.8", family: 4 }],
          }),
        postWebPush: () => Promise.resolve({ status: 410 }),
      },
    );
    expect(result).toEqual({ status: 410, permanent: true });
  });

  it("surfaces transient provider errors for retry", async () => {
    const vapid = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const key = vapid.privateKey.export({ format: "jwk" });
    const publicKey = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(key.x ?? "", "base64url"),
      Buffer.from(key.y ?? "", "base64url"),
    ]);
    const client = createECDH("prime256v1");
    client.generateKeys();
    await expect(
      sendWebPushWakeup(
        {
          endpoint: "https://push.example.test/send",
          keys: { p256dh: encode(client.getPublicKey()), auth: encode(Buffer.alloc(16, 2)) },
        },
        {
          subject: "mailto:push@example.test",
          publicKey: encode(publicKey),
          privateKey: key.d ?? "",
        },
        {
          resolveHost: () =>
            Promise.resolve({ verdict: "allowed", addresses: [{ address: "8.8.8.8", family: 4 }] }),
          postWebPush: () => Promise.resolve({ status: 503 }),
        },
      ),
    ).rejects.toMatchObject({ message: "webpush_provider_error", status: 503 });
  });
});

function mockApnsResponse(status: number, responseBody = "") {
  const captured: { origin?: string; headers?: Record<string, unknown>; sentBody?: string } = {};
  const session = new EventEmitter() as EventEmitter & {
    request: (headers: Record<string, unknown>) => EventEmitter & {
      end: (body: string) => void;
      destroy: (error: Error) => void;
    };
    close: () => void;
  };
  session.request = (headers) => {
    captured.headers = headers;
    const stream = new EventEmitter() as EventEmitter & {
      end: (body: string) => void;
      destroy: (error: Error) => void;
    };
    stream.end = (body) => {
      captured.sentBody = body;
      queueMicrotask(() => {
        stream.emit("response", { ":status": status });
        if (responseBody) stream.emit("data", responseBody);
        stream.emit("end");
      });
    };
    stream.destroy = (error) => stream.emit("error", error);
    return stream;
  };
  session.close = () => undefined;
  const dependencies: PushTransportDependencies = {
    connectHttp2: (origin) => {
      captured.origin = String(origin);
      return session as never;
    },
  };
  return { captured, dependencies };
}

describe("the APNs transport", () => {
  it("sends a bounded subject and ticket number for an opted-in project", async () => {
    const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const provider = mockApnsResponse(200);
    await sendApnsWakeup(
      "aidesk.push.new_ticket",
      "a".repeat(64),
      {
        teamId: "TEAM123456",
        keyId: "KEY1234567",
        privateKeyPem: key.privateKey.export({ type: "pkcs8", format: "pem" }),
        topic: "test.example.aidesk",
        environment: "production",
      },
      provider.dependencies,
      { number: 42, subject: `  Test\n${"😊".repeat(250)}  ` },
    );
    expect(JSON.parse(provider.captured.sentBody ?? "")).toEqual({
      aps: { alert: { title: "PostAIngang", body: `#42 · Test ${"😊".repeat(175)}` } },
    });
  });
  it("uses the sender address as a subtitle only when supplied", async () => {
    const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const provider = mockApnsResponse(200);
    await sendApnsWakeup(
      "aidesk.push.new_ticket",
      "a".repeat(64),
      {
        teamId: "TEAM123456",
        keyId: "KEY1234567",
        privateKeyPem: key.privateKey.export({ type: "pkcs8", format: "pem" }),
        topic: "test.example.aidesk",
        environment: "production",
      },
      provider.dependencies,
      { number: 42, subject: "Support request", requesterEmail: "sender@example.test" },
    );
    expect(JSON.parse(provider.captured.sentBody ?? "")).toEqual({
      aps: {
        alert: {
          title: "PostAIngang",
          subtitle: "sender@example.test",
          body: "#42 · Support request",
        },
      },
    });
  });
  it("uses the fixed Apple HTTP/2 endpoint, signs its provider token and collapses refreshes", async () => {
    const apns = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const config = {
      teamId: "TEAM123456",
      keyId: "KEY1234567",
      privateKeyPem: apns.privateKey.export({ type: "pkcs8", format: "pem" }),
      topic: "test.example.aidesk",
      environment: "production" as const,
    };
    const captured: { origin?: string; headers?: Record<string, unknown>; body?: string } = {};
    const session = new EventEmitter() as EventEmitter & {
      request: (headers: Record<string, unknown>) => EventEmitter & {
        end: (body: string) => void;
        destroy: (error: Error) => void;
      };
      close: () => void;
    };
    session.request = (headers) => {
      captured.headers = headers;
      const stream = new EventEmitter() as EventEmitter & {
        end: (body: string) => void;
        destroy: (error: Error) => void;
      };
      stream.end = (body) => {
        captured.body = body;
        queueMicrotask(() => {
          stream.emit("response", { ":status": 200 });
          stream.emit("end");
        });
      };
      stream.destroy = (error) => stream.emit("error", error);
      return stream;
    };
    session.close = () => undefined;

    await expect(
      sendApnsWakeup("aidesk.push.new_ticket", "a".repeat(64), config, {
        now: () => 1_800_000_000_000,
        connectHttp2: (origin) => {
          captured.origin = String(origin);
          return session as never;
        },
      }),
    ).resolves.toEqual({ status: 200, permanent: false });
    expect(captured.origin).toBe("https://api.push.apple.com");
    expect(captured.headers).toMatchObject({
      ":method": "POST",
      ":path": `/3/device/${"a".repeat(64)}`,
      "apns-topic": config.topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-collapse-id": "refresh",
    });
    expect(JSON.parse(captured.body ?? "")).toEqual({
      aps: { alert: { title: "PostAIngang", "loc-key": "aidesk.push.new_ticket" } },
    });

    const rawAuthorization = captured.headers?.authorization;
    const authorization = typeof rawAuthorization === "string" ? rawAuthorization : "";
    const token = authorization.replace(/^bearer /, "");
    const [header, claims, signature] = token.split(".");
    const signedInput = `${header ?? ""}.${claims ?? ""}`;
    expect(JSON.parse(Buffer.from(header ?? "", "base64url").toString("utf8"))).toEqual({
      alg: "ES256",
      kid: config.keyId,
    });
    expect(JSON.parse(Buffer.from(claims ?? "", "base64url").toString("utf8"))).toMatchObject({
      iss: config.teamId,
    });
    expect(
      verify(
        "sha256",
        Buffer.from(signedInput),
        { key: apns.publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature ?? "", "base64url"),
      ),
    ).toBe(true);
  });

  it("marks an unregistered token for revocation and retries temporary failures", async () => {
    const apns = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const config = {
      teamId: "TEAM123456",
      keyId: "KEY1234567",
      privateKeyPem: apns.privateKey.export({ type: "pkcs8", format: "pem" }),
      topic: "test.example.aidesk",
    };
    const expired = mockApnsResponse(410, JSON.stringify({ reason: "Unregistered" }));
    await expect(
      sendApnsWakeup("aidesk.push.new_ticket", "a".repeat(64), config, expired.dependencies),
    ).resolves.toEqual({
      status: 410,
      permanent: true,
    });
    expect(expired.captured.origin).toBe("https://api.push.apple.com");

    const temporary = mockApnsResponse(503);
    await expect(
      sendApnsWakeup("aidesk.push.new_ticket", "a".repeat(64), config, temporary.dependencies),
    ).rejects.toMatchObject({ message: "apns_provider_error", status: 503 });
  });
});

describe("the APNs transport through a push relay", () => {
  const relay = {
    relayUrl: "https://push.example.test/",
    relayKey: "pr_test-key",
    relayApp: "aidesk",
    server: "desk.example.test",
  };
  const answer = (status: number, body: unknown) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = vi.fn((url: URL | string, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return Promise.resolve(Response.json(body, { status }));
    });
    return {
      calls,
      dependencies: {
        fetch: fetch as unknown as typeof globalThis.fetch,
        resolveHost: () =>
          Promise.resolve({
            verdict: "allowed" as const,
            addresses: [{ address: "8.8.8.8", family: 4 }],
          }),
      },
    };
  };

  it("requests the generic relay alert with the relay key and follows no redirect", async () => {
    const sent = answer(200, { status: "sent" });
    await expect(
      sendApnsWakeupViaRelay(
        "aidesk.push.new_ticket",
        "A".repeat(64),
        "notice-1",
        { ...relay, environment: "sandbox" },
        sent.dependencies,
      ),
    ).resolves.toEqual({ status: 200, permanent: false });
    const [call] = sent.calls;
    expect(call?.url).toBe("https://push.example.test/v1/push");
    expect(call?.init.method).toBe("POST");
    expect(call?.init.redirect).toBe("manual");
    expect(new Headers(call?.init.headers).get("authorization")).toBe("Bearer pr_test-key");
    expect(JSON.parse(call?.init.body as string)).toEqual({
      app: "aidesk",
      platform: "ios",
      token: "a".repeat(64),
      sandbox: true,
      event: "aidesk.push.new_ticket",
      catalogVersion: applePushContract.version,
      catalogSha256: applePushContract.sha256,
      id: "notice-1",
      server: "desk.example.test",
    });
  });

  it("routes an Android catalog event through FCM without sending ticket content", async () => {
    const sent = answer(200, { status: "sent" });
    const fcmToken = "fcm-token_12345678901234567890";
    await expect(
      sendFcmWakeupViaRelay(
        "aidesk.push.new_ticket",
        fcmToken,
        "notice-2",
        relay,
        sent.dependencies,
      ),
    ).resolves.toEqual({ status: 200, permanent: false });
    const [call] = sent.calls;
    const body = JSON.parse(call?.init.body as string) as Record<string, unknown>;
    expect(call?.url).toBe("https://push.example.test/v1/push");
    expect(call?.init.redirect).toBe("manual");
    expect(body).toEqual({
      app: "aidesk",
      platform: "android",
      token: fcmToken,
      event: "aidesk.push.new_ticket",
      catalogVersion: applePushContract.version,
      catalogSha256: applePushContract.sha256,
      id: "notice-2",
      server: "desk.example.test",
    });
    expect(body).not.toHaveProperty("title");
    expect(body).not.toHaveProperty("body");
    expect(applePushContract.androidKeys["aidesk.push.new_ticket"]).toBe("push_new_ticket");

    await expect(
      sendFcmWakeupViaRelay("aidesk.push.new_ticket", "too-short", "notice-2", relay, {
        ...sent.dependencies,
      }),
    ).rejects.toMatchObject({ message: "invalid_fcm_token" });
    await expect(
      sendFcmWakeupViaRelay(
        "aidesk.push.new_ticket",
        fcmToken,
        "notice-2",
        relay,
        answer(200, { status: "invalid_token" }).dependencies,
      ),
    ).resolves.toEqual({ status: 410, permanent: true });
    await expect(
      sendFcmWakeupViaRelay(
        "aidesk.push.new_ticket",
        fcmToken,
        "notice-2",
        relay,
        answer(429, { status: "rate_limited" }).dependencies,
      ),
    ).rejects.toMatchObject({ message: "push_relay_rate_limited", status: 429 });
  });

  it("revokes a device that the relay reports as gone and retries everything else", async () => {
    const send = (status: number, body: unknown) =>
      sendApnsWakeupViaRelay(
        "aidesk.push.new_ticket",
        "a".repeat(64),
        "notice-1",
        relay,
        answer(status, body).dependencies,
      );
    await expect(send(200, { status: "invalid_token" })).resolves.toEqual({
      status: 410,
      permanent: true,
    });
    await expect(send(429, { status: "rate_limited", retryAfter: 30 })).rejects.toMatchObject({
      message: "push_relay_rate_limited",
      status: 429,
    });
    await expect(send(401, { error: "unauthorized" })).rejects.toMatchObject({
      message: "push_relay_refused",
      status: 401,
    });
    await expect(send(502, { status: "error" })).rejects.toMatchObject({
      message: "push_relay_error",
      status: 502,
    });
    // A 200 without a known status is not taken as delivered.
    await expect(send(200, { status: "queued" })).rejects.toMatchObject({
      message: "push_relay_error",
    });
    await expect(
      sendApnsWakeupViaRelay("aidesk.push.new_ticket", "a".repeat(64), "notice-1", relay, {
        fetch: (() => Promise.reject(new Error("offline"))) as unknown as typeof globalThis.fetch,
        resolveHost: () =>
          Promise.resolve({
            verdict: "allowed" as const,
            addresses: [{ address: "8.8.8.8", family: 4 }],
          }),
      }),
    ).rejects.toMatchObject({ message: "push_relay_unreachable" });
  });

  it("refuses a token that is not one and a relay that is not HTTPS", async () => {
    const unused = answer(200, { status: "sent" });
    await expect(
      sendApnsWakeupViaRelay(
        "aidesk.push.new_ticket",
        "nope",
        "notice-1",
        relay,
        unused.dependencies,
      ),
    ).rejects.toMatchObject({
      message: "invalid_apns_token",
    });
    await expect(
      sendApnsWakeupViaRelay(
        "aidesk.push.new_ticket",
        "a".repeat(64),
        "notice-1",
        { ...relay, relayUrl: "http://push.example.test" },
        unused.dependencies,
      ),
    ).rejects.toMatchObject({ message: "invalid_push_relay_url" });
    expect(unused.calls).toHaveLength(0);
  });

  it("refuses a relay whose resolved address is private", async () => {
    const sent = answer(200, { status: "sent" });
    await expect(
      sendApnsWakeupViaRelay("aidesk.push.new_ticket", "a".repeat(64), "notice-1", relay, {
        ...sent.dependencies,
        resolveHost: () => Promise.resolve({ verdict: "refused", addresses: [] }),
      }),
    ).rejects.toMatchObject({ message: "refused_push_relay_host" });
    expect(sent.calls).toHaveLength(0);
  });

  it("keeps deployment-configured private relays while requiring public UI relays", async () => {
    vi.stubEnv("OPERATOR_WORKSPACE_ENABLED", "true");
    vi.stubEnv("APP_URL", "https://desk.example.test");
    vi.stubEnv("PUSH_RELAY_URL", "https://relay.intranet.example:8443");
    vi.stubEnv("PUSH_RELAY_KEY", "pr_env-key");
    resetEnv();
    try {
      const configured = environmentOperatorPushConfig().apns;
      expect(configured).toMatchObject({ relayUrl: "https://relay.intranet.example:8443" });
      if (!configured || !("relayUrl" in configured)) throw new Error("relay config missing");
      expect(configured.publicOnly).toBeUndefined();

      const calls: string[] = [];
      const result = await sendApnsWakeupViaRelay(
        "aidesk.push.new_ticket",
        "a".repeat(64),
        "notice-1",
        configured,
        {
          resolveHost: (_host, options) => {
            expect(options?.publicOnly).toBe(false);
            return Promise.resolve({
              verdict: "allowed" as const,
              addresses: [{ address: "10.20.30.40", family: 4 }],
            });
          },
          fetch: vi.fn((url: URL | string, init?: RequestInit) => {
            calls.push(String(url));
            expect(init?.redirect).toBe("manual");
            return Promise.resolve(Response.json({ status: "sent" }));
          }) as unknown as typeof globalThis.fetch,
        },
      );
      expect(result).toEqual({ status: 200, permanent: false });
      expect(calls).toEqual(["https://relay.intranet.example:8443/v1/push"]);

      const denied = answer(200, { status: "sent" });
      await expect(
        sendApnsWakeupViaRelay(
          "aidesk.push.new_ticket",
          "a".repeat(64),
          "notice-1",
          { ...configured, publicOnly: true },
          {
            ...denied.dependencies,
            resolveHost: (_host, options) => {
              expect(options?.publicOnly).toBe(true);
              return Promise.resolve({ verdict: "refused" as const, addresses: [] });
            },
          },
        ),
      ).rejects.toMatchObject({ message: "refused_push_relay_host" });
      expect(denied.calls).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
      resetEnv();
    }
  });
});

describe("the choice of the APNs transport", () => {
  it("derives Android push from the configured relay unless the master switch is off", () => {
    vi.stubEnv("APP_URL", "https://desk.example.test");
    vi.stubEnv("PUSH_RELAY_URL", "https://push.example.test");
    vi.stubEnv("PUSH_RELAY_KEY", "pr_test-key");
    try {
      vi.stubEnv("ANDROID_PUSH_ENABLED", undefined);
      resetEnv();
      expect(environmentOperatorPushConfig().android).toEqual({
        relayUrl: "https://push.example.test",
        relayKey: "pr_test-key",
        relayApp: "aidesk",
        server: "desk.example.test",
      });
      vi.stubEnv("ANDROID_PUSH_ENABLED", "false");
      resetEnv();
      expect(environmentOperatorPushConfig().android).toBeUndefined();
      vi.stubEnv("ANDROID_PUSH_ENABLED", "true");
      resetEnv();
      expect(environmentOperatorPushConfig().android).toEqual({
        relayUrl: "https://push.example.test",
        relayKey: "pr_test-key",
        relayApp: "aidesk",
        server: "desk.example.test",
      });
      vi.stubEnv("PUSH_RELAY_KEY", "");
      resetEnv();
      expect(environmentOperatorPushConfig().android).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      resetEnv();
    }
  });

  it("uses a configured relay before the installation's own key, with the host of APP_URL", () => {
    vi.stubEnv("APP_URL", "https://desk.example.test");
    vi.stubEnv("APNS_TEAM_ID", "TEAM123456");
    vi.stubEnv("APNS_KEY_ID", "KEY1234567");
    vi.stubEnv("APNS_PRIVATE_KEY", "unused");
    vi.stubEnv("APNS_TOPIC", "eu.example.aidesk");
    vi.stubEnv("APNS_ENVIRONMENT", "sandbox");
    try {
      resetEnv();
      expect(environmentOperatorPushConfig().apns).toMatchObject({
        teamId: "TEAM123456",
        environment: "sandbox",
      });
      vi.stubEnv("PUSH_RELAY_URL", "https://push.example.test");
      vi.stubEnv("PUSH_RELAY_KEY", "pr_test-key");
      resetEnv();
      expect(environmentOperatorPushConfig().apns).toEqual({
        relayUrl: "https://push.example.test",
        relayKey: "pr_test-key",
        relayApp: "aidesk",
        server: "desk.example.test",
        environment: "sandbox",
      });
      // A relay URL without the key is not a relay.
      vi.stubEnv("PUSH_RELAY_KEY", "");
      resetEnv();
      expect(environmentOperatorPushConfig().apns).toMatchObject({ teamId: "TEAM123456" });
    } finally {
      vi.unstubAllEnvs();
      resetEnv();
    }
  });
});
