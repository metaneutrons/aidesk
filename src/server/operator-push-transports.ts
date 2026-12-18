import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  randomBytes,
  sign,
} from "node:crypto";
import { request as httpsRequest } from "node:https";
import { connect as http2Connect, type ClientHttp2Session } from "node:http2";
import { isIP } from "node:net";
import { applePushContract, type ApplePushEventKey } from "../domain/apple-push-contract";
import type { HostResolution } from "./host-guard";
import { resolveHost } from "./host-guard";

export interface ApnsPushConfig {
  teamId: string;
  keyId: string;
  privateKeyPem: string;
  topic: string;
  environment?: "production" | "sandbox";
}

// APNs through a push relay (https://github.com/Rombond/push-relay or a compatible service) that holds the
// publisher's APNs key, for an installation that does not have that key itself. The relay key authorises this
// installation for one app of the relay.
export interface PushRelayConfig {
  relayUrl: string;
  relayKey: string;
  relayApp: string;
  // The host (and port) of this installation, so an app paired with several servers knows which one changed.
  server: string;
  // Deployment environment relays are operator-managed and may be private.
  // UI-supplied relays are marked publicOnly and checked on every delivery.
  publicOnly?: boolean;
}

export interface ApnsRelayConfig extends PushRelayConfig {
  environment?: "production" | "sandbox";
}

export type AndroidFcmRelayConfig = PushRelayConfig;

export interface WebPushConfig {
  subject: string;
  publicKey: string;
  privateKey: string;
}

export interface OperatorPushTransportConfig {
  apns?: ApnsPushConfig | ApnsRelayConfig;
  android?: AndroidFcmRelayConfig;
  webPush?: WebPushConfig;
}

export const viaRelay = (config: ApnsPushConfig | ApnsRelayConfig): config is ApnsRelayConfig =>
  "relayUrl" in config;

export interface PushTransportResult {
  status: number;
  permanent: boolean;
}

export interface WebPushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushTransportDependencies {
  resolveHost?: (host: string, options?: { publicOnly?: boolean }) => Promise<HostResolution>;
  postWebPush?: (
    endpoint: URL,
    headers: Record<string, string>,
    body: Buffer,
    addresses: HostResolution["addresses"],
  ) => Promise<{ status: number }>;
  postRelay?: (
    endpoint: URL,
    headers: Record<string, string>,
    body: string,
    addresses: HostResolution["addresses"],
    timeoutMs: number,
  ) => Promise<{ status: number; body: string }>;
  connectHttp2?: typeof http2Connect;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

export class PushTransportError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "PushTransportError";
  }
}

const b64url = (value: Buffer | string) => Buffer.from(value).toString("base64url");
const fromB64url = (value: string) => Buffer.from(value, "base64url");
const signJwt = (
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  key: ReturnType<typeof createPrivateKey>,
) => {
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  return `${input}.${sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
};

function vapidPrivateKey(config: WebPushConfig) {
  const point = fromB64url(config.publicKey);
  const privateScalar = fromB64url(config.privateKey);
  if (point.length !== 65 || point[0] !== 4 || privateScalar.length !== 32)
    throw new PushTransportError("invalid_vapid_key");
  return createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: b64url(point.subarray(1, 33)),
      y: b64url(point.subarray(33, 65)),
      d: b64url(privateScalar),
    },
    format: "jwk",
  });
}

function vapidToken(endpoint: URL, config: WebPushConfig, now: number) {
  const key = vapidPrivateKey(config);
  return signJwt(
    { typ: "JWT", alg: "ES256" },
    { aud: endpoint.origin, exp: Math.floor(now / 1000) + 12 * 60 * 60, sub: config.subject },
    key,
  );
}

function hkdfExpand(prk: Buffer, info: Buffer, length: number) {
  let previous = Buffer.alloc(0);
  const blocks: Buffer[] = [];
  for (let counter = 1; Buffer.concat(blocks).length < length; counter += 1) {
    previous = createHmac("sha256", prk)
      .update(Buffer.concat([previous, info, Buffer.from([counter])]))
      .digest();
    blocks.push(previous);
  }
  return Buffer.concat(blocks).subarray(0, length);
}
function hkdf(secret: Buffer, salt: Buffer, info: Buffer, length: number) {
  return hkdfExpand(createHmac("sha256", salt).update(secret).digest(), info, length);
}

function webPushBody(subscription: WebPushSubscription, payload: Buffer) {
  const userPublicKey = fromB64url(subscription.keys.p256dh);
  const authSecret = fromB64url(subscription.keys.auth);
  if (userPublicKey.length !== 65 || userPublicKey[0] !== 4 || authSecret.length < 16)
    throw new PushTransportError("invalid_webpush_subscription");

  const ephemeral = createECDH("prime256v1");
  const serverPublicKey = ephemeral.generateKeys();
  const sharedSecret = ephemeral.computeSecret(userPublicKey);
  const authPrk = createHmac("sha256", authSecret).update(sharedSecret).digest();
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    userPublicKey,
    serverPublicKey,
  ]);
  const inputKeyMaterial = hkdfExpand(authPrk, keyInfo, 32);
  const salt = randomBytes(16);
  const contentKey = hkdf(inputKeyMaterial, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(inputKeyMaterial, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const cipher = createCipheriv("aes-128-gcm", contentKey, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([payload, Buffer.from([2])])),
    cipher.final(),
  ]);
  const encrypted = Buffer.concat([
    salt,
    Buffer.from([0, 0, 16, 0]),
    Buffer.from([serverPublicKey.length]),
    serverPublicKey,
    ciphertext,
    cipher.getAuthTag(),
  ]);
  return encrypted;
}

function endpointResolutionHost(endpoint: URL) {
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username !== "" ||
    endpoint.password !== "" ||
    endpoint.hash !== "" ||
    (endpoint.port !== "" && endpoint.port !== "443")
  )
    throw new PushTransportError("invalid_webpush_endpoint");
  return endpoint.hostname;
}

async function pinnedWebPushPost(
  endpoint: URL,
  headers: Record<string, string>,
  body: Buffer,
  addresses: HostResolution["addresses"],
  timeoutMs: number,
) {
  let lastError: unknown;
  for (const address of addresses) {
    try {
      return await new Promise<{ status: number }>((resolve, reject) => {
        const request = httpsRequest(
          {
            hostname: address.address,
            family: address.family,
            port: 443,
            servername: endpoint.hostname,
            method: "POST",
            path: `${endpoint.pathname}${endpoint.search}`,
            headers: { ...headers, host: endpoint.host },
            timeout: timeoutMs,
          },
          (response) => {
            response.resume();
            response.once("end", () => {
              resolve({ status: response.statusCode ?? 0 });
            });
          },
        );
        request.once("timeout", () => request.destroy(new Error("push_timeout")));
        request.once("error", reject);
        request.end(body);
      });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new PushTransportError("webpush_network_error");
}

export async function sendWebPushWakeup(
  subscription: WebPushSubscription,
  config: WebPushConfig,
  dependencies: PushTransportDependencies = {},
): Promise<PushTransportResult> {
  const endpoint = new URL(subscription.endpoint);
  const hostname = endpointResolutionHost(endpoint);
  const resolution = await (dependencies.resolveHost ?? resolveHost)(hostname, {
    publicOnly: true,
  });
  if (resolution.verdict !== "allowed" || resolution.addresses.length === 0)
    throw new PushTransportError("refused_webpush_endpoint");

  const headers = {
    authorization: `vapid t=${vapidToken(endpoint, config, (dependencies.now ?? Date.now)())}, k=${config.publicKey}`,
    "content-encoding": "aes128gcm",
    "content-type": "application/octet-stream",
    topic: "refresh",
    ttl: "60",
    urgency: "normal",
  };
  const body = webPushBody(subscription, Buffer.from(JSON.stringify({ type: "refresh" }), "utf8"));
  const response = await (
    dependencies.postWebPush ??
    ((url, requestHeaders, bytes, addresses) =>
      pinnedWebPushPost(url, requestHeaders, bytes, addresses, dependencies.timeoutMs ?? 8_000))
  )(endpoint, headers, body, resolution.addresses);
  if (response.status >= 200 && response.status < 300)
    return { status: response.status, permanent: false };
  if (response.status === 404 || response.status === 410)
    return { status: response.status, permanent: true };
  throw new PushTransportError("webpush_provider_error", response.status);
}

const apnsHost = (environment: ApnsPushConfig["environment"]) =>
  environment === "sandbox" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";

function apnsProviderToken(config: ApnsPushConfig, now: number) {
  const key = createPrivateKey(config.privateKeyPem);
  return signJwt(
    { alg: "ES256", kid: config.keyId },
    { iss: config.teamId, iat: Math.floor(now / 1000) },
    key,
  );
}

function permanentApnsFailure(status: number, body: string): boolean {
  if (status === 410) return true;
  if (status !== 400) return false;
  try {
    const payload = JSON.parse(body) as { reason?: unknown };
    return payload.reason === "BadDeviceToken" || payload.reason === "Unregistered";
  } catch {
    return false;
  }
}

async function postApns(
  session: ClientHttp2Session,
  path: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const stream = session.request({ ":method": "POST", ":path": path, ...headers });
    const chunks: Buffer[] = [];
    let status = 0;
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    const timer = setTimeout(() => {
      fail(new Error("push_timeout"));
    }, timeoutMs).unref();
    session.once("error", fail);
    stream.on("response", (responseHeaders) => {
      const responseStatus = responseHeaders[":status"];
      status =
        typeof responseStatus === "number"
          ? responseStatus
          : typeof responseStatus === "string"
            ? Number.parseInt(responseStatus, 10) || 0
            : 0;
    });
    stream.on("data", (chunk: Buffer | string) => {
      const bytes = Buffer.from(chunk);
      if (Buffer.concat(chunks).length < 8_192) chunks.push(bytes.subarray(0, 8_192));
    });
    stream.once("error", (error) => {
      fail(error);
    });
    stream.once("end", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, body: Buffer.concat(chunks).toString("utf8") });
    });
    stream.end(body);
  });
}

export async function sendApnsWakeup(
  event: ApplePushEventKey,
  deviceToken: string,
  config: ApnsPushConfig,
  dependencies: PushTransportDependencies = {},
  ticket?: { number: number; subject: string; requesterEmail?: string | null },
): Promise<PushTransportResult> {
  if (!/^[a-f0-9]{64}$/i.test(deviceToken)) throw new PushTransportError("invalid_apns_token");
  if (!/^[A-Za-z0-9.-]{1,255}$/.test(config.topic))
    throw new PushTransportError("invalid_apns_topic");
  const subject = ticket?.subject.replace(/\s+/gu, " ").trim();
  const preview = subject ? Array.from(subject).slice(0, 180).join("") : "";
  const email = ticket?.requesterEmail?.trim();
  const subtitle = email ? Array.from(email).slice(0, 254).join("") : "";
  const alert =
    ticket && preview
      ? {
          title: applePushContract.title,
          ...(subtitle ? { subtitle } : {}),
          body: `#${String(ticket.number)} · ${preview}`,
        }
      : { title: applePushContract.title, "loc-key": event };
  const origin = apnsHost(config.environment);
  const session = (dependencies.connectHttp2 ?? http2Connect)(origin);
  try {
    const response = await postApns(
      session,
      `/3/device/${deviceToken.toLowerCase()}`,
      {
        authorization: `bearer ${apnsProviderToken(config, (dependencies.now ?? Date.now)())}`,
        "apns-topic": config.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-collapse-id": "refresh",
        "content-type": "application/json",
      },
      // The alert is presented by the OS even when it cannot wake the app.
      JSON.stringify({ aps: { alert } }),
      dependencies.timeoutMs ?? 8_000,
    );
    if (response.status >= 200 && response.status < 300)
      return { status: response.status, permanent: false };
    if (permanentApnsFailure(response.status, response.body))
      return { status: response.status, permanent: true };
    throw new PushTransportError("apns_provider_error", response.status);
  } finally {
    session.close();
  }
}

const relayAnswer = (body: unknown) =>
  typeof body === "object" && body !== null && "status" in body && typeof body.status === "string"
    ? body.status
    : null;

// The HTTPS host is resolved once, checked as public, and the connection is
// pinned to one of those addresses. TLS still verifies the requested hostname.
// This prevents a custom relay name from changing to a private address between
// validation and the request, and redirects are never followed.
export async function postPinnedHttps(
  endpoint: URL,
  headers: Record<string, string>,
  body: string,
  addresses: HostResolution["addresses"],
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  const address = addresses[0];
  if (!address) throw new PushTransportError("push_relay_unreachable");
  const hostname = endpoint.hostname.replace(/^\[|\]$/g, "");
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = httpsRequest(
      {
        hostname: address.address,
        family: address.family,
        port: Number(endpoint.port || "443"),
        servername: isIP(hostname) === 0 ? hostname : undefined,
        method: "POST",
        path: `${endpoint.pathname}${endpoint.search}`,
        headers: { ...headers, host: endpoint.host },
        timeout: timeoutMs,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer | string) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > 16_384) {
            response.destroy(new Error("push_relay_response_too_large"));
            return;
          }
          chunks.push(bytes);
        });
        response.once("error", reject);
        response.once("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    request.once("timeout", () => request.destroy(new Error("push_relay_timeout")));
    request.once("error", reject);
    request.end(body);
  });
}

// Send a fixed catalog event through a relay. The relay answers 200 with "sent" or
// "invalid_token", 429 when a limit is reached, 502 when a provider fails, and 4xx
// for a request or key it refuses.
async function sendPushRelayRequest(
  body: Record<string, unknown>,
  config: PushRelayConfig,
  dependencies: PushTransportDependencies,
): Promise<PushTransportResult> {
  let base: URL;
  try {
    base = new URL(config.relayUrl);
  } catch {
    throw new PushTransportError("invalid_push_relay_url");
  }
  if (
    base.protocol !== "https:" ||
    base.username !== "" ||
    base.password !== "" ||
    base.search !== "" ||
    base.hash !== ""
  )
    throw new PushTransportError("invalid_push_relay_url");
  const url = new URL("v1/push", base.href.endsWith("/") ? base : `${base.href}/`);
  const resolution = await (dependencies.resolveHost ?? resolveHost)(base.hostname, {
    publicOnly: config.publicOnly ?? false,
  });
  if (resolution.verdict !== "allowed" || resolution.addresses.length === 0)
    throw new PushTransportError("refused_push_relay_host");
  let status: number;
  let answer: unknown;
  const headers = {
    authorization: `Bearer ${config.relayKey}`,
    "content-type": "application/json",
  };
  const encodedBody = JSON.stringify(body);
  try {
    if (dependencies.fetch) {
      const response = await dependencies.fetch(url, {
        method: "POST",
        headers,
        body: encodedBody,
        // A redirect would take the relay key to another host.
        redirect: "manual",
        signal: AbortSignal.timeout(dependencies.timeoutMs ?? 8_000),
      });
      status = response.status;
      answer = await response.json().catch(() => null);
    } else {
      const response = await (dependencies.postRelay ?? postPinnedHttps)(
        url,
        headers,
        encodedBody,
        resolution.addresses,
        dependencies.timeoutMs ?? 8_000,
      );
      status = response.status;
      answer = parseRelayJson(response.body);
    }
  } catch {
    throw new PushTransportError("push_relay_unreachable");
  }
  const relayStatus = relayAnswer(answer);
  if (status === 200 && relayStatus === "sent") return { status: 200, permanent: false };
  if (status === 200 && relayStatus === "invalid_token") return { status: 410, permanent: true };
  if (status === 429) throw new PushTransportError("push_relay_rate_limited", 429);
  if (status >= 400 && status < 500) throw new PushTransportError("push_relay_refused", status);
  throw new PushTransportError("push_relay_error", status);
}

// Forward an app-owned notification key through APNs. Relay catalog validation
// ensures only this app's fixed, generic alert can reach the device.
export async function sendApnsWakeupViaRelay(
  event: ApplePushEventKey,
  deviceToken: string,
  id: string,
  config: ApnsRelayConfig,
  dependencies: PushTransportDependencies = {},
): Promise<PushTransportResult> {
  if (!/^[a-f0-9]{64}$/i.test(deviceToken)) throw new PushTransportError("invalid_apns_token");
  return sendPushRelayRequest(
    {
      app: config.relayApp,
      platform: "ios",
      token: deviceToken.toLowerCase(),
      sandbox: config.environment === "sandbox",
      event,
      catalogVersion: applePushContract.version,
      catalogSha256: applePushContract.sha256,
      id,
      server: config.server,
    },
    config,
    dependencies,
  );
}

// Android uses the same relay app and catalog contract. Its FCM notification
// body is resolved by Android resource name, with no ticket content in the request.
export async function sendFcmWakeupViaRelay(
  event: ApplePushEventKey,
  fcmToken: string,
  id: string,
  config: AndroidFcmRelayConfig,
  dependencies: PushTransportDependencies = {},
): Promise<PushTransportResult> {
  if (!/^[A-Za-z0-9:_-]{20,1000}$/.test(fcmToken))
    throw new PushTransportError("invalid_fcm_token");
  return sendPushRelayRequest(
    {
      app: config.relayApp,
      platform: "android",
      token: fcmToken,
      event,
      catalogVersion: applePushContract.version,
      catalogSha256: applePushContract.sha256,
      id,
      server: config.server,
    },
    config,
    dependencies,
  );
}

function parseRelayJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return null;
  }
}
