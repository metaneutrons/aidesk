import { createDecipheriv, createECDH, createHmac, generateKeyPairSync, verify } from "node:crypto";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { resolveHost } from "../src/server/host-guard";
import { validateWebPushEndpoint } from "../src/server/operator-push";
import {
  sendApnsWakeup,
  sendWebPushWakeup,
  type PushTransportDependencies,
} from "../src/server/operator-push-transports";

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
      sendApnsWakeup("a".repeat(64), config, {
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
      "apns-push-type": "background",
      "apns-priority": "5",
      "apns-collapse-id": "refresh",
    });
    expect(JSON.parse(captured.body ?? "")).toEqual({ aps: { "content-available": 1 } });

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
    await expect(sendApnsWakeup("a".repeat(64), config, expired.dependencies)).resolves.toEqual({
      status: 410,
      permanent: true,
    });
    expect(expired.captured.origin).toBe("https://api.push.apple.com");

    const temporary = mockApnsResponse(503);
    await expect(
      sendApnsWakeup("a".repeat(64), config, temporary.dependencies),
    ).rejects.toMatchObject({ message: "apns_provider_error", status: 503 });
  });
});
