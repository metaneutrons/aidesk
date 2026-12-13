import { checkScanner } from "./malware-scan";
import { redactRecord } from "../domain/audit";
import { isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { ImapFlow } from "imapflow";
import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import nodemailer from "nodemailer";
import { and, asc, eq } from "drizzle-orm";
import { z, ZodError } from "zod";
import {
  aiProviderBase,
  anthropicConfig,
  aiSecret,
  cloudflareInboundConfig,
  cloudflareInboundSecret,
  cloudflareOutboundConfig,
  cloudflareOutboundSecret,
  mailjetOutboundConfig,
  mailjetOutboundSecret,
  pushInboundConfig,
  pushInboundSecret,
  smtpInboundConfig,
  connectionDisable,
  connectionTypes,
  contextConfig,
  contextSecret,
  docsConfig,
  docsSecret,
  githubConfig,
  githubSecret,
  parseConnectionCreate,
  connectionUpdate,
  imapConfig,
  imapSecret,
  smtpConfig,
  smtpSecret,
  typeKey,
  type AiKind,
  type ConnectionTypeKey,
} from "../domain/connections";
import { checkHost, developmentStack } from "./host-guard";
import { probeMailjet } from "./mailjet";
import { permits, type Principal } from "../domain/permissions";
import type { ConfigDiffEntry } from "../domain/configuration";
import { db } from "./db";
import { audit, connections, projects } from "./db/schema";
import { defaultProtection, isInboundKind, protectionOf } from "../domain/inbound-protection";
import { pingFilter } from "./spam-filter";
import { submitChange } from "./changes";
import { DomainError } from "./errors";
import { sealSecret, unsealSecret } from "./secrets";
const id = z.uuid();
type AiKey = "anthropic:ai" | "openai:ai" | "google:ai";
const isAi = (key: ConnectionTypeKey): key is AiKey => key.endsWith(":ai");
// Where a provider is reached unless a connection names another address, and the
// cheapest request that needs the key: the list of models, which costs nothing.
const providers = {
  "anthropic:ai": {
    path: "/models",
    headers: (apiKey: string, workspaceId?: string) => ({
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      ...(workspaceId ? { "anthropic-workspace-id": workspaceId } : {}),
    }),
  },
  "openai:ai": {
    path: "/models",
    headers: (apiKey: string, _workspaceId?: string) => ({ authorization: `Bearer ${apiKey}` }),
  },
  "google:ai": {
    path: "/models",
    headers: (apiKey: string, _workspaceId?: string) => ({ "x-goog-api-key": apiKey }),
  },
} as const;
type Tx = Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];
type Row = typeof connections.$inferSelect;
function manageable(principal: Principal, project: string): void {
  if (!permits(principal, project, "integration.manage")) throw new DomainError("not_found", 404);
}
// An error in the request body, with the field named as a JSON pointer.
function invalid(path: (string | number)[], message: string): never {
  throw new ZodError([{ code: "custom", path, message }]);
}
export function connectionView(row: Row, outboundId: unknown) {
  return {
    id: row.id,
    projectId: row.projectId,
    kind: row.kind,
    direction: row.direction,
    name: row.name,
    status: row.status,
    lastErrorCode: row.lastErrorCode,
    version: row.version,
    config: row.config,
    secretSet: row.secretCiphertext !== null,
    usedForOutgoingMail: row.direction === "outbound" && outboundId === row.id,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
export async function listConnections(principal: Principal, projectId: string) {
  const project = id.parse(projectId);
  manageable(principal, project);
  const [row] = await db()
    .select({ settings: projects.settings })
    .from(projects)
    .where(eq(projects.id, project));
  if (!row) throw new DomainError("not_found", 404);
  const rows = await db()
    .select()
    .from(connections)
    .where(eq(connections.projectId, project))
    .orderBy(asc(connections.createdAt));
  return rows.map((entry) => connectionView(entry, row.settings.outboundConnectionId));
}
// What a definition has to satisfy on top of its field types: the transport
// rules the adapters enforce, so a connection that is saved can be used, and
// the hosts a connection may not point at. A development stack may use plain
// connections to its local services.
async function checkDefinition(key: ConnectionTypeKey, config: Record<string, unknown>) {
  const development = developmentStack();
  if (config.developmentOnly === true && !development)
    invalid(["config", "developmentOnly"], "Only a development stack accepts this");
  if (key === "push:inbound" || key === "smtp:inbound")
    for (const [index, range] of (config.allowedSources as string[]).entries()) {
      const [base = "", prefix = ""] = range.split("/");
      const family = isIP(base);
      const bits = family === 4 ? 32 : 128;
      if (family === 0 || !Number.isInteger(Number(prefix)) || Number(prefix) > bits)
        invalid(["config", "allowedSources", index], "This is not a network range");
    }
  const plain = config.developmentOnly === true;
  if (plain) return;
  if (key === "imap:inbound" && config.secure !== true)
    invalid(["config", "secure"], "TLS is required");
  if (key === "smtp:outbound" && config.secure !== true && config.port !== 587)
    invalid(["config", "port"], "Use TLS, or port 587 with STARTTLS");
  if (key === "cloudflare:inbound" || (isAi(key) && config.endpoint !== undefined)) {
    const url = new URL(String(config.endpoint));
    if (url.protocol !== "https:") invalid(["config", "endpoint"], "HTTPS is required");
  }
  for (const target of knowledgeAddresses(key, config))
    if (new URL(target.url).protocol !== "https:") invalid(target.path, "HTTPS is required");
  for (const target of hostsOf(key, config)) {
    const verdict = await checkHost(target.host);
    if (verdict === "refused") invalid(target.path, "This host is not allowed");
    if (verdict === "unresolved") invalid(target.path, "This host does not resolve");
  }
}
// The addresses of a source of knowledge, and the field that names each.
function knowledgeAddresses(
  key: ConnectionTypeKey,
  config: Record<string, unknown>,
): { url: string; path: (string | number)[] }[] {
  if (key === "github:knowledge")
    return typeof config.endpoint === "string"
      ? [{ url: config.endpoint, path: ["config", "endpoint"] }]
      : [];
  if (key === "context:knowledge")
    return typeof config.endpoint === "string"
      ? [{ url: config.endpoint, path: ["config", "endpoint"] }]
      : [];
  if (key === "docs:knowledge")
    return (Array.isArray(config.pages) ? config.pages : []).map(
      (page: { url?: unknown }, index) => ({
        url: String(page.url),
        path: ["config", "pages", index, "url"],
      }),
    );
  return [];
}
// The hosts a connection reaches, and the field that names each.
function hostsOf(
  key: ConnectionTypeKey,
  config: Record<string, unknown>,
): { host: string; path: (string | number)[] }[] {
  if (key === "imap:inbound" || key === "smtp:outbound")
    return [{ host: String(config.host), path: ["config", "host"] }];
  if (key === "cloudflare:inbound" || (isAi(key) && config.endpoint !== undefined))
    return [{ host: new URL(String(config.endpoint)).hostname, path: ["config", "endpoint"] }];
  return knowledgeAddresses(key, config).map((target) => ({
    host: new URL(target.url).hostname,
    path: target.path,
  }));
}
async function parseConfig(
  key: ConnectionTypeKey,
  value: unknown,
): Promise<Record<string, unknown>> {
  const parsed: Record<string, unknown> = connectionTypes[key].config.parse(value);
  await checkDefinition(key, parsed);
  return parsed;
}
function parseSecret(key: ConnectionTypeKey, value: unknown): Record<string, unknown> {
  const parsed: Record<string, unknown> = connectionTypes[key].secret.parse(value);
  return parsed;
}
const sealed = (secret: Record<string, unknown>) => sealSecret(JSON.stringify(secret));
function fieldDiff(
  prefix: string,
  from: Record<string, unknown>,
  to: Record<string, unknown>,
): ConfigDiffEntry[] {
  const keys = [...new Set([...Object.keys(from), ...Object.keys(to)])].sort();
  return keys
    .filter((key) => !isDeepStrictEqual(from[key], to[key]))
    .map((key) => ({ pointer: `${prefix}/${key}`, from: from[key] ?? null, to: to[key] ?? null }));
}
export interface ConnectionResult {
  outcome: "unchanged" | "applied" | "proposed";
  connectionId: string | null;
  version: number | null;
  changeId: string | null;
  diff: ConfigDiffEntry[];
  validated: boolean;
}
interface Plan {
  kind: "connection.create" | "connection.update" | "connection.disable";
  // Version the writer read, for update and disable.
  expectedVersion: number | null;
  idempotencyKey: string | undefined;
  // What the change does to the stored row, and the payload that a proposal keeps.
  build: (row: Row | null) => { payload: Record<string, unknown>; diff: ConfigDiffEntry[] };
}
// Applies a change to a connection inside a transaction. The payload carries
// the sealed secret, never the plain one.
export async function applyConnectionPayload(
  tx: Tx,
  project: string,
  kind: string,
  target: string | null,
  payload: Record<string, unknown>,
  actor: string,
  diff: ConfigDiffEntry[],
): Promise<{ connectionId: string; version: number }> {
  if (kind === "connection.create") {
    const [created] = await tx
      .insert(connections)
      .values({
        projectId: project,
        kind: String(payload.kind),
        direction: String(payload.direction),
        name: String(payload.name),
        config: payload.config as Record<string, unknown>,
        secretCiphertext: typeof payload.secret === "string" ? payload.secret : null,
        status: "draft",
      })
      .returning({ id: connections.id, version: connections.version });
    if (!created) throw new DomainError("conflict", 409);
    await tx.insert(audit).values({
      projectId: project,
      actorId: actor,
      action: "connection.create",
      targetId: created.id,
      detail: redactRecord({ diff }),
    });
    return { connectionId: created.id, version: created.version };
  }
  if (!target) throw new DomainError("conflict", 409);
  // A changed definition has to pass a test before it is used again. A change of the protection alone
  // changes how mail is judged, not how it is reached, so the connection stays in use.
  // The diff names only what differs (an unchanged name sent along is not in it); a new secret is.
  const protectionOnly =
    diff.length > 0 &&
    diff.every((entry) => entry.pointer === "/config/protection") &&
    payload.secret === undefined;
  const set: Partial<typeof connections.$inferInsert> =
    kind === "connection.disable"
      ? { status: "disabled" }
      : {
          ...(protectionOnly ? {} : { status: "draft", lastErrorCode: null }),
          ...(typeof payload.name === "string" ? { name: payload.name } : {}),
          ...(payload.config ? { config: payload.config as Record<string, unknown> } : {}),
          ...(typeof payload.secret === "string" ? { secretCiphertext: payload.secret } : {}),
        };
  const [current] = await tx.select().from(connections).where(eq(connections.id, target));
  if (!current) throw new DomainError("not_found", 404);
  const [changed] = await tx
    .update(connections)
    .set({ ...set, version: current.version + 1, updatedAt: new Date() })
    .where(eq(connections.id, target))
    .returning({ id: connections.id, version: connections.version });
  if (!changed) throw new DomainError("conflict", 409);
  await tx.insert(audit).values({
    projectId: project,
    actorId: actor,
    action: kind,
    targetId: target,
    detail: redactRecord({ diff }),
  });
  return { connectionId: changed.id, version: changed.version };
}
// Every write goes through submitChange, so a connection is changed by the
// same rule as the project configuration.
async function submit(
  principal: Principal,
  projectId: string,
  target: string | null,
  plan: Plan,
  options: { validate?: boolean },
): Promise<ConnectionResult> {
  const project = id.parse(projectId);
  manageable(principal, project);
  const result = await submitChange(
    principal,
    project,
    {
      kind: plan.kind,
      idempotencyKey: plan.idempotencyKey,
      prepare: async (tx) => {
        let row: Row | null = null;
        if (target) {
          [row = null] = await tx
            .select()
            .from(connections)
            .where(and(eq(connections.id, id.parse(target)), eq(connections.projectId, project)))
            .for("update");
          if (!row) throw new DomainError("not_found", 404);
          if (plan.expectedVersion !== row.version) throw new DomainError("stale_version", 409);
        }
        const built = plan.build(row);
        return { target: row?.id ?? null, version: row?.version ?? null, ...built };
      },
      apply: (tx, change) =>
        applyConnectionPayload(
          tx,
          project,
          plan.kind,
          change.target,
          change.payload,
          principal.id,
          change.diff,
        ).then((applied) => ({ target: applied.connectionId, version: applied.version })),
    },
    options,
  );
  const { target: connectionId, ...rest } = result;
  return { ...rest, connectionId };
}
export async function createConnection(
  principal: Principal,
  projectId: string,
  input: unknown,
  options: { validate?: boolean } = {},
) {
  const request = parseConnectionCreate(input);
  const key = typeKey(request.kind, request.direction);
  if (!key) throw new DomainError("invalid_input", 400);
  const parsed = await parseConfig(key, request.config);
  // A new inbound connection that names no protection starts with the defaults of its kind.
  const config =
    request.direction === "inbound" &&
    isInboundKind(request.kind) &&
    parsed.protection === undefined
      ? { ...parsed, protection: defaultProtection(request.kind) }
      : parsed;
  const secret = request.secret === undefined ? null : parseSecret(key, request.secret);
  return submit(
    principal,
    projectId,
    null,
    {
      kind: "connection.create",
      expectedVersion: null,
      idempotencyKey: request.idempotencyKey,
      build: () => ({
        payload: {
          kind: request.kind,
          direction: request.direction,
          name: request.name,
          config,
          secret: secret ? sealed(secret) : null,
        },
        diff: [
          { pointer: "/kind", from: null, to: request.kind },
          { pointer: "/direction", from: null, to: request.direction },
          { pointer: "/name", from: null, to: request.name },
          ...fieldDiff("/config", {}, config),
          ...(secret ? [{ pointer: "/secret", from: "unset", to: "set" }] : []),
        ],
      }),
    },
    options,
  );
}
export async function updateConnection(
  principal: Principal,
  projectId: string,
  connectionId: string,
  input: unknown,
  options: { validate?: boolean } = {},
) {
  const request = connectionUpdate.parse(input);
  // The definition is checked before the write starts, because resolving a host
  // takes a moment and the project is locked while a change is made. The kind of
  // a connection never changes.
  const project = id.parse(projectId);
  manageable(principal, project);
  const [existing] = await db()
    .select({ kind: connections.kind, direction: connections.direction })
    .from(connections)
    .where(and(eq(connections.id, id.parse(connectionId)), eq(connections.projectId, project)));
  if (!existing) throw new DomainError("not_found", 404);
  const key = typeKey(existing.kind, existing.direction);
  if (!key) throw new DomainError("conflict", 409);
  const config = request.config === undefined ? undefined : await parseConfig(key, request.config);
  const secret = request.secret === undefined ? undefined : parseSecret(key, request.secret);
  return submit(
    principal,
    projectId,
    connectionId,
    {
      kind: "connection.update",
      expectedVersion: request.expectedVersion,
      idempotencyKey: request.idempotencyKey,
      build: (row) => {
        if (!row) throw new DomainError("not_found", 404);
        const diff: ConfigDiffEntry[] = [
          ...(request.name !== undefined && request.name !== row.name
            ? [{ pointer: "/name", from: row.name, to: request.name }]
            : []),
          ...(config ? fieldDiff("/config", row.config, config) : []),
          // A replaced secret is a change even if it were equal; it is not compared.
          ...(secret ? [{ pointer: "/secret", from: "set", to: "replaced" }] : []),
        ];
        return {
          payload: {
            ...(request.name !== undefined ? { name: request.name } : {}),
            ...(config ? { config } : {}),
            ...(secret ? { secret: sealed(secret) } : {}),
          },
          diff,
        };
      },
    },
    options,
  );
}
export async function disableConnection(
  principal: Principal,
  projectId: string,
  connectionId: string,
  input: unknown,
  options: { validate?: boolean } = {},
) {
  const request = connectionDisable.parse(input);
  return submit(
    principal,
    projectId,
    connectionId,
    {
      kind: "connection.disable",
      expectedVersion: request.expectedVersion,
      idempotencyKey: request.idempotencyKey,
      build: (row) => ({
        payload: {},
        diff:
          row && row.status !== "disabled"
            ? [{ pointer: "/status", from: row.status, to: "disabled" }]
            : [],
      }),
    },
    options,
  );
}
// What went wrong, as a code that carries neither a host nor a credential.
export function failureCode(error: unknown): string {
  const info = error as {
    code?: unknown;
    authenticationFailed?: unknown;
    providerStatus?: unknown;
    cause?: { code?: unknown };
  };
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const code = text(info.code) || text(info.cause?.code);
  if (code === "HOST_REFUSED") return "host_refused";
  // The filter service of the installation, which a connection that uses it needs as well.
  if (code.startsWith("filter_") || code.startsWith("malware_")) return code;
  // A model provider answered with a status: the key was refused, the provider asks
  // for fewer requests, or it failed in another way.
  if (typeof info.providerStatus === "number") {
    if (info.providerStatus === 401 || info.providerStatus === 403) return "auth_failed";
    return info.providerStatus === 429 ? "rate_limited" : "provider_error";
  }
  if (info.authenticationFailed === true || code === "EAUTH" || code === "AUTHENTICATIONFAILED")
    return "auth_failed";
  if (
    ["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ECONNRESET", "ESOCKET", "ECONNECTION"].includes(
      code,
    )
  )
    return "connect_failed";
  if (["ETIMEDOUT", "ETIMEOUT", "TimeoutError"].includes(code)) return "timeout";
  if (/CERT|TLS|SSL/i.test(code)) return "tls_failed";
  const name = error instanceof Error ? error.name : "";
  if (name === "InvalidAccessKeyId" || name === "SignatureDoesNotMatch" || name === "AccessDenied")
    return "auth_failed";
  if (name === "NoSuchBucket") return "not_found";
  if (name === "TimeoutError") return "timeout";
  return "failed";
}
const timeout = 15_000;
// A test checks the host again, so an address that changed since the connection
// was saved is caught here. A development-only connection is exempt.
async function guardHost(row: Row): Promise<void> {
  const key = typeKey(row.kind, row.direction);
  if (!key || row.config.developmentOnly === true) return;
  for (const target of hostsOf(key, row.config))
    if ((await checkHost(target.host)) !== "allowed")
      throw Object.assign(new Error("host"), { code: "HOST_REFUSED" });
}
// An inbound connection that sends its mail to the filter service is ready only when the service answers.
async function probeFilter(row: Row): Promise<void> {
  if (row.direction !== "inbound") return;
  const filter = protectionOf(row.config).filter;
  if (!filter || filter.service === "none" || filter.mode === "off") return;
  try {
    await pingFilter();
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    throw Object.assign(new Error("filter"), {
      code: typeof code === "string" && code.startsWith("filter_") ? code : "filter_unreachable",
    });
  }
}
// The malware scanner, for a connection that scans: it answers, and its signatures are recent.
async function probeMalwareScan(row: Row): Promise<void> {
  if (row.direction !== "inbound") return;
  if (protectionOf(row.config).malware?.scan !== "on") return;
  await checkScanner();
}
async function probe(row: Row): Promise<void> {
  const key = typeKey(row.kind, row.direction);
  if (!key) throw new Error("unknown_kind");
  const secretText = row.secretCiphertext
    ? (JSON.parse(unsealSecret(row.secretCiphertext)) as unknown)
    : undefined;
  if (key === "imap:inbound") {
    const config = imapConfig.parse(row.config);
    const secret = imapSecret.parse(secretText);
    const client = new ImapFlow({
      host: config.host,
      port: config.port,
      secure: config.secure,
      auth: { user: config.user, pass: secret.pass },
      logger: false,
      tls: { rejectUnauthorized: true },
      socketTimeout: timeout,
      greetingTimeout: timeout,
      connectionTimeout: timeout,
    });
    try {
      await client.connect();
      const lock = await client.getMailboxLock(config.mailbox);
      lock.release();
    } finally {
      await client.logout().catch(() => undefined);
    }
    return;
  }
  if (key === "cloudflare:inbound") {
    const config = cloudflareInboundConfig.parse(row.config);
    const secret = cloudflareInboundSecret.parse(secretText);
    const client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: true,
      credentials: secret,
    });
    await client.send(new ListObjectsV2Command({ Bucket: config.bucket, MaxKeys: 1 }), {
      abortSignal: AbortSignal.timeout(timeout),
    });
    return;
  }
  if (key === "smtp:inbound") {
    // The receiver runs in the worker of the installation and is switched on there; a test checks the definition.
    smtpInboundConfig.parse(row.config);
    return;
  }
  if (key === "push:inbound") {
    // Nothing outside is called: the sender calls the product. A test checks what a delivery needs.
    pushInboundConfig.parse(row.config);
    pushInboundSecret.parse(secretText);
    return;
  }
  if (key === "smtp:outbound") {
    const config = smtpConfig.parse(row.config);
    const secret = secretText === undefined ? undefined : smtpSecret.parse(secretText);
    const transport = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      requireTLS: !config.developmentOnly && !config.secure,
      auth: secret ? { user: secret.user, pass: secret.pass } : undefined,
      connectionTimeout: timeout,
      greetingTimeout: timeout,
      socketTimeout: timeout,
    });
    try {
      await transport.verify();
    } finally {
      transport.close();
    }
    return;
  }
  if (isAi(key)) {
    const config = anthropicConfig.parse(row.config);
    const secret = aiSecret.parse(secretText);
    const provider = providers[key];
    const kind = key.slice(0, key.indexOf(":")) as AiKind;
    // The key goes in a header, never in the address, and a redirect is not followed
    // because it would take the key to another host.
    const response = await fetch(`${aiProviderBase(kind, config.endpoint)}${provider.path}`, {
      headers: provider.headers(secret.apiKey, config.workspaceId),
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok)
      throw Object.assign(new Error("provider"), { providerStatus: response.status });
    return;
  }
  if (key === "github:knowledge" || key === "docs:knowledge" || key === "context:knowledge") {
    // The source answers a request that reads one thing: a repository, a page, or the endpoint.
    // A key goes in a header and a redirect is not followed, because it would take it elsewhere.
    const requests: { url: string; headers: Record<string, string> }[] = [];
    if (key === "github:knowledge") {
      const config = githubConfig.parse(row.config);
      const secret = githubSecret.parse(secretText);
      const base = (config.endpoint ?? "https://api.github.com").replace(/\/+$/, "");
      for (const repository of config.repositories)
        requests.push({
          url: `${base}/repos/${repository}`,
          headers: {
            Authorization: `Bearer ${secret.token}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "PostAIngang",
          },
        });
    } else if (key === "docs:knowledge") {
      const config = docsConfig.parse(row.config);
      const secret = secretText === undefined ? undefined : docsSecret.parse(secretText);
      for (const page of config.pages)
        requests.push({
          url: page.url,
          headers: secret ? { Authorization: `Bearer ${secret.token}` } : {},
        });
    } else {
      const config = contextConfig.parse(row.config);
      const secret = contextSecret.parse(secretText);
      requests.push({
        url: config.endpoint,
        headers: { Authorization: `Bearer ${secret.apiKey}`, Accept: "application/json" },
      });
    }
    for (const request of requests) {
      const response = await fetch(request.url, {
        headers: request.headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeout),
      });
      // A system of customer data may answer a request without a customer with an error of the
      // request; what shows that it is not reachable or refuses the key is the rest.
      const reachable =
        response.ok || (key === "context:knowledge" && [400, 404, 422].includes(response.status));
      if (!reachable) throw Object.assign(new Error("source"), { providerStatus: response.status });
    }
    return;
  }
  if (key === "mailjet:outbound") {
    // The sandbox mode of the Send API checks the keys, the sender and the headers of a reply and
    // delivers nothing.
    await probeMailjet(
      mailjetOutboundConfig.parse(row.config),
      mailjetOutboundSecret.parse(secretText),
      timeout,
    );
    return;
  }
  // Cloudflare outbound: the token has to be active. Whether it may send is
  // known only by sending, which a test does not do.
  const config = cloudflareOutboundConfig.parse(row.config);
  const secret = cloudflareOutboundSecret.parse(secretText);
  for (const path of [`/accounts/${config.accountId}/tokens/verify`, "/user/tokens/verify"]) {
    const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
      headers: { Authorization: `Bearer ${secret.apiToken}` },
      signal: AbortSignal.timeout(timeout),
    });
    const body = (await response.json().catch(() => null)) as {
      success?: boolean;
      result?: { status?: string };
    } | null;
    if (response.ok && body?.success === true && body.result?.status === "active") return;
  }
  throw Object.assign(new Error("token"), { authenticationFailed: true });
}
// Checks that the connection can be used, and records the outcome: ready, or
// degraded with a code. A result for a version that has changed in the meantime
// is dropped. The test sends no mail and reads none.
export async function testConnection(
  principal: Principal,
  projectId: string,
  connectionId: string,
) {
  const project = id.parse(projectId);
  manageable(principal, project);
  const [row] = await db()
    .select()
    .from(connections)
    .where(and(eq(connections.id, id.parse(connectionId)), eq(connections.projectId, project)));
  if (!row) throw new DomainError("not_found", 404);
  if (row.status === "disabled") throw new DomainError("conflict", 409);
  let code: string | null = null;
  try {
    await guardHost(row);
    await probe(row);
    await probeFilter(row);
    await probeMalwareScan(row);
  } catch (error) {
    code = failureCode(error);
  }
  const [updated] = await db()
    .update(connections)
    .set({
      status: code === null ? "ready" : "degraded",
      lastErrorCode: code,
      updatedAt: new Date(),
    })
    .where(and(eq(connections.id, row.id), eq(connections.version, row.version)))
    .returning({ status: connections.status });
  if (!updated) throw new DomainError("stale_version", 409);
  await db()
    .insert(audit)
    .values({
      projectId: project,
      actorId: principal.id,
      action: "connection.test",
      targetId: row.id,
      detail: { result: code ?? "ready" },
    });
  return { id: row.id, status: updated.status, lastErrorCode: code };
}
