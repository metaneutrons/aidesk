import { z } from "zod";
const optionalSetting = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.string().min(1).optional(),
);
const schema = z
  .object({
    APP_URL: z.url().default("http://localhost:3000"),
    OPERATOR_WORKSPACE_ENABLED: z.enum(["true", "false"]).default("true"),
    // Isolates the installation: nothing leaves it. The worker sends no mail, notification, webhook or push, reads no
    // mailbox, calls no model and no other service; every call of a model is refused (ai_paused). Only work that stays
    // inside goes on (time limits, reminders, retention, local text extraction). It is set while a backup is restored,
    // so that a restored database neither sends again what it sent before nor hands data to a provider before the
    // owner has checked it, and lives in the environment because a restore replaces the switches kept in the database.
    ISOLATED: z.enum(["true", "false"]).default("false"),
    // A demonstration installation, for a review of the native app: a pairing code that does not expire and can be
    // redeemed again and again, for the operator DEMO_OPERATOR_EMAIL. It is accepted only together with ISOLATED=true
    // (checked below), so that an installation that sends mail or calls a model never has a door without a one-use code.
    // Same form as a one-use code (22 base64url characters), because the native app rejects any other form before
    // it asks the server.
    DEMO_WEB_LOGIN: z.enum(["true", "false"]).default("false"),
    DEMO_PAIRING_CODE: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z
        .string()
        .regex(/^[A-Za-z0-9_-]{22}$/)
        .optional(),
    ),
    DEMO_OPERATOR_EMAIL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.email().optional(),
    ),
    APNS_TEAM_ID: optionalSetting,
    APNS_KEY_ID: optionalSetting,
    APNS_PRIVATE_KEY: optionalSetting,
    APNS_TOPIC: optionalSetting,
    APNS_ENVIRONMENT: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.enum(["production", "sandbox"]).default("production"),
    ),
    // Master opt-out for FCM through the selected native push relay. Installations have no
    // Android registrations until a paired device explicitly opts in.
    ANDROID_PUSH_ENABLED: z.enum(["true", "false"]).default("true"),
    // The Rspamd filter service of the installation, usually the controller of the Compose service `rspamd`
    // (http://rspamd:11334). Inbound connections that choose it send their mail there to be judged, and moving to
    // junk or restoring teaches it. RSPAMD_PASSWORD is the controller password, needed for learning.
    RSPAMD_URL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.url({ protocol: /^https?$/ }).optional(),
    ),
    RSPAMD_PASSWORD: optionalSetting,
    // The malware scanner of the installation, clamd, as tcp://host:port (tcp://clamd:3310 in the Compose profile
    // malware-scan). Without it a connection that asks for the scan cannot have its files scanned, and they wait.
    MALWARE_SCAN_URL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z
        .string()
        .regex(/^tcp:\/\/[A-Za-z0-9.-]+:\d{1,5}$/, "tcp://host:port")
        .optional(),
    ),
    // A push relay that holds the publisher's APNs key (PUSH_RELAY_URL and PUSH_RELAY_KEY together). When set, APNs
    // pushes go through it instead of the APNS_* key; APNS_ENVIRONMENT still says whether the devices use sandbox.
    PUSH_RELAY_URL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.url({ protocol: /^https$/ }).optional(),
    ),
    PUSH_RELAY_KEY: optionalSetting,
    PUSH_RELAY_APP: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,64}$/)
        .default("aidesk"),
    ),
    VAPID_SUBJECT: optionalSetting,
    VAPID_PUBLIC_KEY: optionalSetting,
    VAPID_PRIVATE_KEY: optionalSetting,
    DATABASE_URL: z.string().min(1),
    // A platform that starts many short-lived instances needs few connections for each, and a pooler
    // in transaction mode does not keep prepared statements: DATABASE_POOL_MAX=1 and
    // DATABASE_PREPARE=false. An empty value is the default.
    DATABASE_POOL_MAX: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.coerce.number().int().min(1).max(50).default(10),
    ),
    DATABASE_PREPARE: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.enum(["true", "false"]).default("true"),
    ),
    BETTER_AUTH_SECRET: z.string().min(32),
    // While the secret is rotated the previous one stays here, so that nothing that it protects is lost before the
    // keys job has re-protected it; `BETTER_AUTH_SECRET_VERSION` numbers the current secret (the previous one is one
    // less) and is raised by one with each rotation. An empty value is no previous secret.
    BETTER_AUTH_SECRET_PREVIOUS: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(32).optional(),
    ),
    BETTER_AUTH_SECRET_VERSION: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.coerce.number().int().min(1).max(1_000_000).default(1),
    ),
    ENCRYPTION_KEY: z.string().regex(/^[a-f0-9]{64}$/),
    // The key that sealed the stored secrets before the last rotation; it is only used to read what the keys job has not
    // re-sealed yet. An empty value is no previous key.
    ENCRYPTION_KEY_PREVIOUS: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    ),
    S3_ENDPOINT: z.url(),
    S3_REGION: z.string().default("us-east-1"),
    S3_BUCKET: z.string().min(1),
    S3_ACCESS_KEY: z.string().min(1),
    S3_SECRET_KEY: z.string().min(1),
    // One-time secret for claiming the first owner; remove it after the claim.
    // An empty value, as in the example file, is no token.
    OWNER_CLAIM_TOKEN: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(32).optional(),
    ),
    // Lets an owner who lost the password set a new one at /recover, together with a code of the
    // authenticator or a backup code. It can stay set; without it the recovery does not exist.
    OWNER_RECOVERY_TOKEN: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(32).optional(),
    ),
    // The updater of a Compose installation (profile `updater` of compose.production.yaml), which the owner talks to on the
    // settings page. Without a token there is no updater and the page says so; the address is the service of the same
    // project. The token is the one the updater was started with. An empty value is none.
    UPDATER_URL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.url().default("http://updater:8080"),
    ),
    UPDATER_TOKEN: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(32).optional(),
    ),
    // Set by Coolify in the containers of an application that it deploys itself. Such an installation is updated by
    // deploying it again there, and the updates of the settings do not apply (see src/server/updates.ts).
    COOLIFY_RESOURCE_UUID: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().optional(),
    ),
  })
  .superRefine((values, context) => {
    if (
      values.DEMO_WEB_LOGIN === "true" &&
      (!values.DEMO_PAIRING_CODE ||
        !values.DEMO_OPERATOR_EMAIL ||
        values.ISOLATED !== "true" ||
        values.OWNER_CLAIM_TOKEN)
    ) {
      context.addIssue({
        code: "custom",
        path: ["DEMO_WEB_LOGIN"],
        message: "Web demo requires isolated demo pairing and no owner claim token",
      });
    }
    if (values.DEMO_PAIRING_CODE === undefined && values.DEMO_OPERATOR_EMAIL === undefined) return;
    if (values.DEMO_PAIRING_CODE === undefined || values.DEMO_OPERATOR_EMAIL === undefined)
      context.addIssue({
        code: "custom",
        path: ["DEMO_PAIRING_CODE"],
        message: "DEMO_PAIRING_CODE and DEMO_OPERATOR_EMAIL are set together",
      });
    if (values.ISOLATED !== "true")
      context.addIssue({
        code: "custom",
        path: ["DEMO_PAIRING_CODE"],
        message: "A demonstration pairing code needs ISOLATED=true",
      });
  });
let cached: z.infer<typeof schema> | undefined;
// The values are read once; a test that changes the environment reads them again.
export function resetEnv(): void {
  cached = undefined;
}
export function env(): z.infer<typeof schema> {
  cached ??= schema.parse(process.env);
  return cached;
}

export const operatorWorkspaceEnabled = () => env().OPERATOR_WORKSPACE_ENABLED === "true";
export const isolated = () => env().ISOLATED === "true";
// The schema accepts the demonstration code only on an isolated installation; this repeats the check where it is used.
export const demoPairing = () => {
  const { DEMO_PAIRING_CODE: code, DEMO_OPERATOR_EMAIL: email } = env();
  return code && email && isolated() ? { code, email } : null;
};

// An isolated review deployment can provision a password for its non-administrative operator.
export const demoWebEmail = () =>
  env().DEMO_WEB_LOGIN === "true" ? demoPairing()?.email.toLowerCase() : undefined;
