import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { operatorPushSetupOut, type OperatorPushSetupOut } from "../domain/operator-push-setup";
import { operatorPushConfig as operatorPushConfigTable, audit } from "./db/schema";
import { db } from "./db";
import { DomainError } from "./errors";
import { env, operatorWorkspaceEnabled } from "./env";
import { resolveHost } from "./host-guard";
import { postPinnedHttps, viaRelay } from "./operator-push-transports";
import type {
  AndroidFcmRelayConfig,
  ApnsRelayConfig,
  OperatorPushTransportConfig,
} from "./operator-push-transports";
import type { Principal } from "../domain/permissions";

const singletonId = "installation";
const hostedRelayUrl = "https://push.metaneutrons.cc/";
const appName = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
const relayKey = z.string().trim().min(1).max(4096);
const expectedUpdatedAt = z.iso.datetime({ offset: true }).nullable();

export const operatorPushSetupInput = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("off"), expectedUpdatedAt }).strict(),
  z.object({ mode: z.literal("environment"), expectedUpdatedAt }).strict(),
  z.object({ mode: z.literal("hosted"), expectedUpdatedAt }).strict(),
  z
    .object({
      mode: z.literal("custom"),
      expectedUpdatedAt,
      relayUrl: z.url().max(2048),
      relayApp: appName.optional(),
      relayKey: relayKey.optional().or(z.literal("")),
    })
    .strict(),
]);

type StoredConfig = typeof operatorPushConfigTable.$inferSelect;
type PushMode = OperatorPushSetupOut["mode"];
type PushConfigTx = Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];

const hasEnvironmentRelay = (settings: ReturnType<typeof env>) =>
  Boolean(settings.PUSH_RELAY_URL && settings.PUSH_RELAY_KEY);
const hasEnvironmentDirectApns = (settings: ReturnType<typeof env>) =>
  Boolean(
    settings.APNS_TEAM_ID &&
    settings.APNS_KEY_ID &&
    settings.APNS_PRIVATE_KEY &&
    settings.APNS_TOPIC,
  );
const hasEnvironmentApns = (settings: ReturnType<typeof env>) =>
  hasEnvironmentRelay(settings) || hasEnvironmentDirectApns(settings);

function androidRelayFor(
  apns: OperatorPushTransportConfig["apns"],
): AndroidFcmRelayConfig | undefined {
  if (env().ANDROID_PUSH_ENABLED !== "true" || !apns || !viaRelay(apns)) return undefined;
  return {
    relayUrl: apns.relayUrl,
    relayKey: apns.relayKey,
    relayApp: apns.relayApp,
    server: apns.server,
    ...(apns.publicOnly ? { publicOnly: true } : {}),
  };
}

export function environmentOperatorPushConfig(): OperatorPushTransportConfig {
  if (!operatorWorkspaceEnabled()) return {};
  const {
    APNS_TEAM_ID: teamId,
    APNS_KEY_ID: keyId,
    APNS_PRIVATE_KEY: privateKeyPem,
    APNS_TOPIC: topic,
    APNS_ENVIRONMENT: environment,
    VAPID_SUBJECT: subject,
    VAPID_PUBLIC_KEY: publicKey,
    VAPID_PRIVATE_KEY: privateKey,
    PUSH_RELAY_URL: relayUrl,
    PUSH_RELAY_KEY: relayKeyValue,
    PUSH_RELAY_APP: relayApp,
    APP_URL: appUrl,
  } = env();
  const apns =
    relayUrl && relayKeyValue
      ? {
          relayUrl,
          relayKey: relayKeyValue,
          relayApp,
          server: new URL(appUrl).host,
          environment,
        }
      : teamId && keyId && privateKeyPem && topic
        ? {
            teamId,
            keyId,
            privateKeyPem: privateKeyPem.replaceAll("\\n", "\n"),
            topic,
            environment,
          }
        : undefined;
  const android = androidRelayFor(apns);
  return {
    ...(apns ? { apns } : {}),
    ...(android ? { android } : {}),
    ...(subject && publicKey && privateKey ? { webPush: { subject, publicKey, privateKey } } : {}),
  };
}

function revision(row: Pick<StoredConfig, "updatedAt" | "updatedBy"> | undefined) {
  return row?.updatedBy ? `stored:${row.updatedAt.toISOString()}` : "environment";
}

export interface OperatorPushRuntimeConfig extends OperatorPushTransportConfig {
  revision: string;
}

// Persisted selections replace the native push relay. Browser Web Push remains
// configured by the deployment environment.
async function operatorPushConfigIn(tx: PushConfigTx): Promise<OperatorPushRuntimeConfig> {
  if (!operatorWorkspaceEnabled()) return { revision: "disabled" };
  const [selection] = await tx
    .select({
      mode: operatorPushConfigTable.mode,
      updatedAt: operatorPushConfigTable.updatedAt,
      updatedBy: operatorPushConfigTable.updatedBy,
    })
    .from(operatorPushConfigTable)
    .where(eq(operatorPushConfigTable.id, singletonId))
    .for("share");
  const environment = environmentOperatorPushConfig();
  const webPush = environment.webPush;
  let apns: OperatorPushTransportConfig["apns"];
  if (!selection || selection.mode === "environment") apns = environment.apns;
  else if (selection.mode === "off") apns = undefined;
  else if (selection.mode === "hosted") {
    const [credential] = await tx
      .select({ key: operatorPushConfigTable.hostedRelayKey })
      .from(operatorPushConfigTable)
      .where(eq(operatorPushConfigTable.id, singletonId));
    apns = credential?.key ? hostedRelay(credential.key) : undefined;
  } else {
    const [credential] = await tx
      .select({
        relayUrl: operatorPushConfigTable.customRelayUrl,
        relayApp: operatorPushConfigTable.customRelayApp,
        relayKey: operatorPushConfigTable.customRelayKey,
      })
      .from(operatorPushConfigTable)
      .where(eq(operatorPushConfigTable.id, singletonId));
    apns =
      credential?.relayUrl && credential.relayApp && credential.relayKey
        ? {
            relayUrl: credential.relayUrl,
            relayKey: credential.relayKey,
            relayApp: credential.relayApp,
            server: new URL(env().APP_URL).host,
            environment: env().APNS_ENVIRONMENT,
            publicOnly: true,
          }
        : undefined;
  }
  const android = androidRelayFor(apns);
  return {
    ...(apns ? { apns } : {}),
    ...(android ? { android } : {}),
    ...(webPush ? { webPush } : {}),
    revision: revision(selection),
  };
}

export async function operatorPushConfig(tx?: PushConfigTx): Promise<OperatorPushRuntimeConfig> {
  if (tx) return operatorPushConfigIn(tx);
  return db().transaction(operatorPushConfigIn);
}

function hostedRelay(key: string): ApnsRelayConfig {
  return {
    relayUrl: hostedRelayUrl,
    relayKey: key,
    relayApp: "aidesk",
    server: new URL(env().APP_URL).host,
    environment: env().APNS_ENVIRONMENT,
    publicOnly: true,
  };
}

function ownerId(principal: Principal) {
  if (principal.kind !== "human" || !principal.active || !principal.owner)
    throw new DomainError("forbidden", 403);
  return principal.id;
}

function expectedVersion(row: Pick<StoredConfig, "updatedAt" | "updatedBy"> | undefined) {
  return row?.updatedBy ? row.updatedAt.toISOString() : null;
}

async function setupView(): Promise<OperatorPushSetupOut> {
  const [row] = await db()
    .select({
      mode: operatorPushConfigTable.mode,
      customRelayUrl: operatorPushConfigTable.customRelayUrl,
      customRelayApp: operatorPushConfigTable.customRelayApp,
      hasHostedKey: sql<boolean>`${operatorPushConfigTable.hostedRelayKey} is not null`,
      hasCustomKey: sql<boolean>`${operatorPushConfigTable.customRelayKey} is not null`,
      updatedBy: operatorPushConfigTable.updatedBy,
      updatedAt: operatorPushConfigTable.updatedAt,
    })
    .from(operatorPushConfigTable)
    .where(eq(operatorPushConfigTable.id, singletonId));
  const settings = env();
  const environment = environmentOperatorPushConfig();
  const mode: PushMode = row?.updatedBy
    ? row.mode
    : hasEnvironmentApns(settings)
      ? "environment"
      : "off";
  const source = row?.updatedBy
    ? row.mode === "environment"
      ? "environment"
      : "stored"
    : hasEnvironmentApns(settings)
      ? "environment"
      : "default";
  const relay =
    row?.updatedBy && row.mode === "hosted"
      ? { url: hostedRelayUrl.slice(0, -1), app: "aidesk", ready: row.hasHostedKey }
      : row?.updatedBy && row.mode === "custom"
        ? {
            url: row.customRelayUrl ?? null,
            app: row.customRelayApp ?? null,
            ready: row.hasCustomKey,
          }
        : mode === "environment" && environment.apns && "relayUrl" in environment.apns
          ? {
              url: environment.apns.relayUrl,
              app: environment.apns.relayApp,
              ready: true,
            }
          : { url: null, app: null, ready: Boolean(environment.apns) && mode === "environment" };
  return operatorPushSetupOut.parse({
    mode,
    source,
    relayUrl: relay.url,
    relayApp: relay.app,
    secretConfigured: relay.ready,
    updatedAt: row?.updatedBy ? row.updatedAt.toISOString() : null,
    ready: relay.ready,
  });
}

export async function getOperatorPushSetup(principal: Principal) {
  ownerId(principal);
  return setupView();
}

function normalizedRelayUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new DomainError("invalid_input", 400);
  }
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  )
    throw new DomainError("invalid_input", 400);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  return url.href;
}

async function ensureSeedRow() {
  await db()
    .insert(operatorPushConfigTable)
    .values({
      id: singletonId,
      mode: "environment",
      registrationInstallId: randomBytes(24).toString("base64url"),
    })
    .onConflictDoNothing({ target: operatorPushConfigTable.id });
}

interface RegistrationAnswer {
  key?: string;
  error?: string;
}
async function registerHosted(
  installId: string,
  currentKey: string | null,
  dependencies: OperatorPushConfigDependencies,
) {
  const endpoint = new URL("v1/register", hostedRelayUrl);
  const resolution = await (dependencies.resolveHost ?? resolveHost)(endpoint.hostname, {
    publicOnly: true,
  });
  if (resolution.verdict !== "allowed" || resolution.addresses.length === 0)
    throw new DomainError("source_unavailable", 502);
  const post = dependencies.post ?? postPinnedHttps;
  const send = (identity: string, authorization?: string) =>
    post(
      endpoint,
      {
        "content-type": "application/json",
        ...(authorization ? { authorization: `Bearer ${authorization}` } : {}),
      },
      JSON.stringify({ app: "aidesk", installId: identity }),
      resolution.addresses,
      8_000,
    );

  let identity = installId;
  let response = await send(identity, currentKey ?? undefined);
  let answer = parseRegistrationAnswer(response.body);
  if (response.status === 409 && answer.error === "install_id_in_use") {
    // A previous registration may have succeeded at the relay but its response
    // may not have reached us. Recover once with a new opaque identity; never
    // spin or silently replace a key on a read/startup path.
    identity = randomBytes(24).toString("base64url");
    response = await send(identity);
    answer = parseRegistrationAnswer(response.body);
  }
  if ((response.status !== 200 && response.status !== 201) || !answer.key)
    throw new DomainError(
      response.status === 429 ? "rate_limited" : "source_unavailable",
      response.status === 429 ? 429 : 502,
    );
  return { installId: identity, key: answer.key };
}

function parseRegistrationAnswer(body: string): RegistrationAnswer {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null) return {};
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record.key === "string" && record.key.length > 0 ? { key: record.key } : {}),
      ...(typeof record.error === "string" ? { error: record.error } : {}),
    };
  } catch {
    return {};
  }
}

export interface OperatorPushConfigDependencies {
  resolveHost?: typeof resolveHost;
  post?: typeof postPinnedHttps;
}

export async function setOperatorPushSetup(
  principal: Principal,
  rawInput: unknown,
  dependencies: OperatorPushConfigDependencies = {},
) {
  const actorId = ownerId(principal);
  const input = operatorPushSetupInput.parse(rawInput);
  const customUrl = input.mode === "custom" ? normalizedRelayUrl(input.relayUrl) : undefined;

  await ensureSeedRow();
  await db().transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(operatorPushConfigTable)
      .where(eq(operatorPushConfigTable.id, singletonId))
      .for("update");
    if (!current) throw new DomainError("conflict", 409);
    if (expectedVersion(current) !== input.expectedUpdatedAt)
      throw new DomainError("conflict", 409);

    let update: Partial<typeof operatorPushConfigTable.$inferInsert>;
    let auditDetail: Record<string, unknown>;
    if (input.mode === "hosted") {
      const registered = await registerHosted(
        current.registrationInstallId,
        current.hostedRelayKey,
        dependencies,
      );
      update = {
        mode: "hosted",
        registrationInstallId: registered.installId,
        hostedRelayKey: registered.key,
      };
      auditDetail = { mode: "hosted", relayHost: new URL(hostedRelayUrl).host };
    } else if (input.mode === "custom") {
      const app = input.relayApp ?? "aidesk";
      const targetUrl = customUrl ?? normalizedRelayUrl(input.relayUrl);
      const resolution = await (dependencies.resolveHost ?? resolveHost)(
        new URL(targetUrl).hostname,
        { publicOnly: true },
      );
      if (resolution.verdict !== "allowed" || resolution.addresses.length === 0)
        throw new DomainError("invalid_input", 400);
      const sameTarget = current.customRelayUrl === targetUrl && current.customRelayApp === app;
      const key = input.relayKey
        ? input.relayKey.trim()
        : sameTarget
          ? current.customRelayKey
          : null;
      if (!key) throw new DomainError("invalid_input", 400);
      update = {
        mode: "custom",
        customRelayUrl: targetUrl,
        customRelayApp: app,
        customRelayKey: key,
      };
      auditDetail = {
        mode: "custom",
        relayHost: new URL(targetUrl).host,
        relayApp: app,
        secretChanged: Boolean(input.relayKey?.trim()),
      };
    } else {
      update = { mode: input.mode };
      auditDetail = { mode: input.mode };
    }
    const now = new Date();
    await tx
      .update(operatorPushConfigTable)
      .set({ ...update, updatedBy: actorId, updatedAt: now })
      .where(eq(operatorPushConfigTable.id, singletonId));
    await tx.insert(audit).values({
      actorId,
      action: "operator_push.config",
      targetId: singletonId,
      detail: auditDetail,
    });
  });
  return setupView();
}
