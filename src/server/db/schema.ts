import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgSequence,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { Action } from "../../domain/permissions";
import { sealSecret, unsealSecret } from "../secrets";
const encryptedText = customType<{ data: string; driverData: string }>({
  dataType: () => "text",
  toDriver: (value) => sealSecret(value),
  fromDriver: (value) => unsealSecret(value),
});
const binary = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});
const created = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updated = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();
export const user = pgTable("auth_user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: created(),
  updatedAt: updated(),
  active: boolean("active").notNull().default(true),
  owner: boolean("owner").notNull().default(false),
  locale: text("locale"),
  assignmentColor: text("assignment_color"),
  // The name that customers read on a reply, and the text under it; the name of the account is used when there is none.
  displayName: text("display_name"),
  signature: text("signature"),
  // The time zone in which this person sees times in the desk; none means the one of the device.
  timeZone: text("time_zone"),
  twoFactorEnabled: boolean("two_factor_enabled").notNull().default(false),
});
export const session = pgTable(
  "auth_session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: created(),
    updatedAt: updated(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [index("session_user_idx").on(t.userId)],
);
export const account = pgTable(
  "auth_account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [
    index("account_user_idx").on(t.userId),
    uniqueIndex("account_provider_idx").on(t.providerId, t.accountId),
  ],
);
export const verification = pgTable(
  "auth_verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [index("verification_identifier_idx").on(t.identifier)],
);
// Better Auth two-factor plugin. The secret and backup codes are encrypted by
// Better Auth itself with BETTER_AUTH_SECRET, so these are plain text columns.
export const twoFactor = pgTable(
  "auth_two_factor",
  {
    id: text("id").primaryKey(),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    verified: boolean("verified").default(true),
    failedVerificationCount: integer("failed_verification_count").default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
  },
  (t) => [index("two_factor_user_idx").on(t.userId), index("two_factor_secret_idx").on(t.secret)],
);
// Discoverable owner credentials for direct sign-in or password confirmation.
export const passkey = pgTable(
  "auth_passkey",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    publicKey: text("public_key").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    credentialID: text("credential_id").notNull(),
    counter: integer("counter").notNull(),
    deviceType: text("device_type").notNull(),
    backedUp: boolean("backed_up").notNull(),
    transports: text("transports"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    aaguid: text("aaguid"),
  },
  (t) => [
    index("passkey_user_idx").on(t.userId),
    uniqueIndex("passkey_credential_idx").on(t.credentialID),
  ],
);
export const ssoProvider = pgTable("sso_provider", {
  id: text("id").primaryKey(),
  issuer: text("issuer").notNull(),
  oidcConfig: encryptedText("oidc_config"),
  samlConfig: encryptedText("saml_config"),
  userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
  providerId: text("provider_id").notNull().unique(),
  organizationId: text("organization_id"),
  domain: text("domain").notNull(),
  domainVerified: boolean("domain_verified").default(false),
});
// The state of an identity provider that the plugin does not know: a provider that is switched off. The plugin has no
// switch, and it refuses a provider whose domain is not verified, so switching off sets the domain to not verified and
// remembers here whether it was verified, and switching on gives that back.
export const ssoProviderState = pgTable("sso_provider_state", {
  providerId: text("provider_id").primaryKey(),
  disabledAt: timestamp("disabled_at", { withTimezone: true }).notNull().defaultNow(),
  disabledBy: text("disabled_by").notNull(),
  verifiedBefore: boolean("verified_before").notNull().default(false),
});
// A provider that creates an operator when a person signs in who has none. Without a row here a provider only signs in
// the operators that exist: the plugin has one switch for the whole installation, so the decision per provider is kept
// here and read when the plugin is about to create the user (see `sso-provisioning.ts`).
export const ssoProviderProvisioning = pgTable("sso_provider_provisioning", {
  providerId: text("provider_id").primaryKey(),
  enabledAt: timestamp("enabled_at", { withTimezone: true }).notNull().defaultNow(),
  enabledBy: text("enabled_by").notNull(),
});
export const projects = pgTable("project", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  color: text("color").notNull().default("#5167ed"),
  defaultLanguage: text("default_language").notNull().default("en"),
  portalDomain: text("portal_domain"),
  portalDomainVerified: boolean("portal_domain_verified").notNull().default(false),
  settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
  // Raised by every applied configuration change; a writer names the version it
  // read, so a change made in between is never overwritten unseen.
  configVersion: integer("config_version").notNull().default(1),
  // An archived project keeps all its data and is read-only: it takes no mail, nothing is sent from it, its
  // jobs wait, and it is left out of lists unless a list asks for it. Restoring takes it back as it was.
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  archivedBy: text("archived_by"),
  // Increased under the project lock on each archive. Exports record the generation they observed so a
  // pre-archive or pre-restore export cannot authorize deletion in a later archived state.
  archiveGeneration: integer("archive_generation").notNull().default(0),
  createdAt: created(),
  updatedAt: updated(),
});
// The exports of a project: a file in the storage that holds its rows and its objects, with the digest of the
// file and what it holds. There is no reference to the project, so that the record of an export outlives the
// project that it was made of; a project is deleted only after an export of it that was made after it was
// archived.
export const projectExports = pgTable(
  "project_export",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").notNull(),
    projectName: text("project_name").notNull(),
    digest: text("digest").notNull(),
    bytes: integer("bytes").notNull(),
    counts: jsonb("counts").$type<Record<string, number>>().notNull(),
    objectKey: text("object_key").notNull(),
    createdBy: text("created_by").notNull(),
    // Null provenance and false completeness are conservative defaults for exports made before this gate existed.
    archiveGeneration: integer("archive_generation"),
    complete: boolean("complete").notNull().default(false),
    createdAt: created(),
  },
  (t) => [index("project_export_project_idx").on(t.projectId, t.createdAt)],
);
export const memberships = pgTable(
  "membership",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    actions: jsonb("actions").$type<Action[]>().notNull().default([]),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex("membership_user_project_idx").on(t.userId, t.projectId),
    index("membership_project_idx").on(t.projectId),
  ],
);
// How the customer page of a project looks: the name, a line of text, the colour of the buttons, the language and the
// logo (an object in the storage). A project without a row looks as it did before.
export const portalBranding = pgTable(
  "portal_branding",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    displayName: text("display_name"),
    headerText: text("header_text"),
    accentColor: text("accent_color"),
    language: text("language"),
    logoKey: text("logo_key"),
    logoType: text("logo_type"),
    updatedBy: text("updated_by").notNull(),
    updatedAt: updated(),
  },
  (t) => [uniqueIndex("portal_branding_project_idx").on(t.projectId)],
);
// The lists of senders of a project: always taken, or always kept out as junk (see `domain/sender-rules.ts`).
export const senderRules = pgTable(
  "sender_rule",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    type: text("type").notNull(),
    value: text("value").notNull(),
    note: text("note"),
    createdBy: text("created_by").notNull(),
    createdAt: created(),
  },
  (t) => [uniqueIndex("sender_rule_value_idx").on(t.projectId, t.value)],
);
// A saved view of the inbox of one operator (see `domain/views.ts`): a name and the filters that the desk applies. At most
// one view of a person is the one that the desk opens with.
export const savedViews = pgTable(
  "saved_view",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    list: text("list").notNull(),
    projects: jsonb("projects").$type<string[]>().notNull().default([]),
    tag: text("tag"),
    priority: text("priority"),
    category: text("category"),
    isStart: boolean("is_start").notNull().default(false),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [
    uniqueIndex("saved_view_name_idx").on(t.userId, sql`lower(${t.name})`),
    uniqueIndex("saved_view_start_idx")
      .on(t.userId)
      .where(sql`${t.isStart}`),
  ],
);
// The colour of a tag in one project; a tag without a row has none (see `domain/tags.ts`).
export const projectTags = pgTable(
  "project_tag",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    tag: text("tag").notNull(),
    color: text("color").notNull(),
    updatedAt: updated(),
  },
  (t) => [uniqueIndex("project_tag_idx").on(t.projectId, t.tag)],
);
// The canned replies of a project (see `domain/canned.ts`); `version` counts the changes, for the proposals of agents.
export const cannedReplies = pgTable(
  "canned_reply",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    language: text("language").notNull(),
    body: text("body").notNull(),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").notNull(),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [uniqueIndex("canned_reply_name_idx").on(t.projectId, t.language, t.name)],
);
// The rules that route a new ticket of a project to an assignee and give it a priority and a category (see
// `domain/routing.ts`). The first enabled rule in order that matches wins; `cursor` counts the tickets that a rule gave
// to the members of a group, for the round robin.
export const routingRules = pgTable(
  "routing_rule",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    name: text("name").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    conditions: jsonb("conditions")
      .$type<{ senders: string[]; languages: string[]; subjectWords: string[] }>()
      .notNull(),
    target: jsonb("target").$type<{ kind: "user" | "group" | "agent"; id: string } | null>(),
    priority: text("priority"),
    category: text("category"),
    cursor: integer("cursor").notNull().default(0),
    createdBy: text("created_by").notNull(),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [index("routing_rule_project_idx").on(t.projectId, t.position)],
);
// A group of operators in one project with the actions that every member holds there, in addition to what each
// holds by their own membership.
export const operatorGroups = pgTable(
  "operator_group",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    actions: jsonb("actions").$type<Action[]>().notNull().default([]),
    createdBy: text("created_by").notNull(),
    createdAt: created(),
  },
  (t) => [uniqueIndex("operator_group_name_idx").on(t.projectId, t.name)],
);
export const operatorGroupMembers = pgTable(
  "operator_group_member",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    groupId: uuid("group_id")
      .notNull()
      .references(() => operatorGroups.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    addedBy: text("added_by").notNull(),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex("operator_group_member_idx").on(t.groupId, t.userId),
    index("operator_group_member_user_idx").on(t.userId),
  ],
);
export const agents = pgTable(
  "agent",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    active: boolean("active").notNull().default(true),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    actions: jsonb("actions").$type<Action[]>().notNull().default([]),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    profileId: uuid("profile_id"),
    // The product runs this agent itself (a model works the tickets assigned to it); it
    // has no token that anyone knows, and its grants cap what the runner may do.
    managed: boolean("managed").notNull().default(false),
    createdAt: created(),
  },
  (t) => [index("agent_project_idx").on(t.projectId)],
);
export const ticketStatus = pgEnum("ticket_status", ["open", "waiting", "resolved"]);
export const tickets = pgTable(
  "ticket",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    number: integer("number").generatedAlwaysAsIdentity().unique(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    subject: text("subject").notNull(),
    status: ticketStatus("status").notNull().default("open"),
    // A ticket in junk keeps its status and history but leaves the inbox
    // until a person restores it.
    junkAt: timestamp("junk_at", { withTimezone: true }),
    junkReason: text("junk_reason"),
    // Trash is separate from junk: the ticket keeps its exact status, junk
    // marker and reminder so restoring it only needs to clear this timestamp.
    trashedAt: timestamp("trashed_at", { withTimezone: true }),
    requesterEmail: text("requester_email").notNull(),
    requesterName: text("requester_name").notNull(),
    language: text("language").notNull().default("en"),
    channel: text("channel").notNull().default("email"),
    assigneeUserId: text("assignee_user_id").references(() => user.id),
    assigneeAgentId: uuid("assignee_agent_id").references(() => agents.id),
    revision: integer("revision").notNull().default(1),
    // A person took the ticket over, or stopped the agent on it: no managed agent sends
    // for it until a person resumes it.
    agentPausedAt: timestamp("agent_paused_at", { withTimezone: true }),
    pendingSince: timestamp("pending_since", { withTimezone: true }),
    // The cycle (its `pending_since`) for which the warning and the overdue event were sent:
    // an event is sent once per cycle, and a new cycle has a new start.
    warnedFor: timestamp("warned_for", { withTimezone: true }),
    overdueFor: timestamp("overdue_for", { withTimezone: true }),
    // When the ticket began to wait for the customer (the team's answer was sent), and the start of the wait for
    // which the reminder before the automatic resolve was sent: a reminder is sent once for each wait.
    waitingSince: timestamp("waiting_since", { withTimezone: true }),
    autoRemindedFor: timestamp("auto_reminded_for", { withTimezone: true }),
    // When the team wants to look at the ticket again; private to the team.
    remindAt: timestamp("remind_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    // The priority, one of low, normal, high and urgent (see `triage.ts`), and the category from the list of the project.
    priority: text("priority").notNull().default("normal"),
    category: text("category"),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [
    index("ticket_project_idx").on(t.projectId),
    index("ticket_pending_idx").on(t.pendingSince),
    index("ticket_trash_idx")
      .on(t.projectId, t.trashedAt)
      .where(sql`${t.trashedAt} is not null`),
  ],
);
export const messages = pgTable(
  "message",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    authorType: text("author_type").notNull(),
    authorName: text("author_name").notNull(),
    authorEmail: text("author_email"),
    internal: boolean("internal").notNull().default(false),
    markdown: text("markdown").notNull(),
    language: text("language").notNull().default("en"),
    revision: integer("revision").notNull().default(1),
    rawObjectKey: text("raw_object_key"),
    receivedMessageId: text("received_message_id"),
    deliveryState: text("delivery_state").notNull().default("received"),
    source: jsonb("source").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: created(),
  },
  (t) => [index("message_ticket_idx").on(t.ticketId)],
);
// Files received with a message. Stored files are private and
// content-addressed; a refused file keeps only its metadata and the reason.
export const attachments = pgTable(
  "attachment",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    // Order within the message as received.
    position: integer("position").notNull(),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    size: integer("size").notNull(),
    checksum: text("checksum").notNull(),
    objectKey: text("object_key"),
    inline: boolean("inline").notNull().default(false),
    contentId: text("content_id"),
    refusal: text("refusal"),
    createdAt: created(),
  },
  (t) => [index("attachment_message_idx").on(t.messageId)],
);
// The text of a file, read once by the worker and kept with the file: a derived
// record, not the file itself. It follows the attachment (and so the message)
// when that is deleted. `failure` says why no text exists; the extractor version
// lets a better reader replace an older result.
export const attachmentTexts = pgTable("attachment_text", {
  attachmentId: uuid("attachment_id")
    .primaryKey()
    .references(() => attachments.id, { onDelete: "cascade" }),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  method: text("method"),
  text: text("text"),
  unit: text("unit"),
  units: integer("units").notNull().default(0),
  truncated: boolean("truncated").notNull().default(false),
  hidden: integer("hidden").notNull().default(0),
  failure: text("failure"),
  createdAt: created(),
});
// What a task of the product asks of a model, per project: which connection and
// model, the limits, and whether the task may run at all. Off by default; a
// profile that is on sends ticket content to the provider of its connection.
export const aiProfiles = pgTable(
  "ai_profile",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    task: text("task").notNull(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id),
    model: text("model").notNull(),
    // A second model, approved with the profile, that is tried once after a refusal that did
    // nothing (a model the provider no longer has, or a request that it refused).
    fallbackConnectionId: uuid("fallback_connection_id").references(() => connections.id),
    fallbackModel: text("fallback_model"),
    timeoutSeconds: integer("timeout_seconds").notNull(),
    maxOutputTokens: integer("max_output_tokens").notNull(),
    dailyTokenBudget: integer("daily_token_budget").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    // Raised by every change; a writer names the version it read.
    version: integer("version").notNull().default(1),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [uniqueIndex("ai_profile_project_task_unique").on(t.projectId, t.task)],
);
// The tokens a task of a project has used on a day, and those held for calls that
// are running or whose outcome is not known. A run reserves its share before it
// calls the provider and settles it after, so concurrent runs cannot spend more
// than the daily budget of the profile.
export const aiBudgets = pgTable(
  "ai_budget",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    task: text("task").notNull(),
    day: text("day").notNull(),
    charged: integer("charged").notNull().default(0),
    // Set when the day's use first reached the share at which the event `ai.budget_low` is sent, so that it is sent once.
    warnedAt: timestamp("warned_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("ai_budget_day_unique").on(t.projectId, t.task, t.day)],
);
// What each run of a task was, without what it was about: no prompt, no ticket
// content and no answer are kept.
export const aiRuns = pgTable(
  "ai_run",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    task: text("task").notNull(),
    profileVersion: integer("profile_version"),
    connectionId: uuid("connection_id"),
    model: text("model"),
    // ok, or the code of the failure.
    outcome: text("outcome").notNull(),
    // The failure of the profile's own model after which this run used the fallback.
    fallbackOf: text("fallback_of"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    durationMs: integer("duration_ms").notNull(),
    actorKind: text("actor_kind").notNull(),
    actorId: text("actor_id").notNull(),
    createdAt: created(),
  },
  (t) => [index("ai_run_project_idx").on(t.projectId, t.task)],
);
export const participants = pgTable(
  "participant",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    verified: boolean("verified").notNull().default(false),
    // Raised to replace the earlier link; the link itself is derived, not stored.
    portalEpoch: integer("portal_epoch").notNull().default(0),
    grantExpiresAt: timestamp("grant_expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: created(),
  },
  (t) => [uniqueIndex("participant_ticket_email_idx").on(t.ticketId, t.email)],
);
// The names under which the customer page is reached next to the shared address. A name belongs to one
// project, or to the whole installation (no project): the name of the installation serves every project that
// has no name of its own. A name is claimed first and belongs to its owner only after the owner of the name
// has proved it with a record in the DNS that holds the token of this claim (so a claim on a name that someone
// else holds never becomes valid). The names are the configuration of an installation: they are kept here and
// in no file of the code.
export const portalDomains = pgTable(
  "portal_domain",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    host: text("host").notNull(),
    token: text("token").notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    createdBy: text("created_by").notNull(),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex("portal_domain_project_host_idx").on(t.projectId, t.host),
    // A claim of the installation is one per name (a null project is not equal to another in the index above).
    uniqueIndex("portal_domain_workspace_host_idx")
      .on(t.host)
      .where(sql`${t.projectId} is null`),
    // One verified owner for a name, a project or the installation; any number of claims wait for their proof.
    uniqueIndex("portal_domain_verified_host_idx")
      .on(t.host)
      .where(sql`${t.verifiedAt} is not null`),
  ],
);
export const connections = pgTable(
  "connection",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    direction: text("direction").notNull(),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    secretCiphertext: text("secret_ciphertext"),
    // draft (not tested), ready, degraded (the last test or poll failed) or disabled.
    status: text("status").notNull().default("draft"),
    lastErrorCode: text("last_error_code"),
    // Raised by every change; a writer names the version it read.
    version: integer("version").notNull().default(1),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [index("connection_project_idx").on(t.projectId)],
);
// Position of an inbound mailbox adapter. A changed UIDVALIDITY restarts
// reading; duplicate Message-IDs are recognised by the inbound core.
export const syncCursors = pgTable("sync_cursor", {
  connectionId: uuid("connection_id")
    .primaryKey()
    .references(() => connections.id, { onDelete: "cascade" }),
  mailbox: text("mailbox").notNull(),
  uidValidity: text("uid_validity").notNull(),
  lastUid: integer("last_uid").notNull().default(0),
  updatedAt: updated(),
});
export const ingress = pgTable(
  "ingress",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    connectionId: uuid("connection_id").references(() => connections.id),
    externalKey: text("external_key").notNull(),
    rawObjectKey: text("raw_object_key").notNull(),
    checksum: text("checksum").notNull(),
    state: text("state").notNull().default("queued"),
    parsed: jsonb("parsed").$type<Record<string, unknown>>(),
    classification: jsonb("classification").$type<Record<string, unknown>>(),
    // Where the adapter found the message and where it is now, for example
    // IMAP mailbox, UIDVALIDITY and UID, and the state of a pending move.
    origin: jsonb("origin").$type<Record<string, unknown>>(),
    ticketId: uuid("ticket_id").references(() => tickets.id),
    receivedAt: created(),
  },
  (t) => [
    index("ingress_project_idx").on(t.projectId),
    // An adapter's key is only unique within the project it delivers to, so a
    // colliding key of another account or project can never swallow a mail.
    uniqueIndex("ingress_project_key_idx").on(t.projectId, t.externalKey),
  ],
);
export const jobStatus = pgEnum("job_status", [
  "queued",
  "running",
  "retry",
  "succeeded",
  "review",
  // Taken back before it ran, because what it was for no longer holds.
  "cancelled",
]);
export const jobs = pgTable(
  "job",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    type: text("type").notNull(),
    dedupKey: text("dedup_key").notNull().unique(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: jobStatus("status").notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    runAfter: timestamp("run_after", { withTimezone: true }).notNull().defaultNow(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    leaseToken: uuid("lease_token"),
    lastErrorCode: text("last_error_code"),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [index("job_due_idx").on(t.status, t.runAfter)],
);
// The erasures that people asked for, to be done again after a backup that still holds what they removed was
// restored (see src/server/erasure-journal.ts). A row names ids and the digest of an address, never content; the
// worker copies it to the storage, which a restore of the database does not replace, and marks it exported.
export const erasureJournal = pgTable(
  "erasure_journal",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // No reference: the entry of a deleted project outlives the project.
    projectId: uuid("project_id").notNull(),
    kind: text("kind").notNull(),
    entry: jsonb("entry").$type<Record<string, unknown>>().notNull(),
    createdAt: created(),
    exportedAt: timestamp("exported_at", { withTimezone: true }),
  },
  (t) => [index("erasure_journal_pending_idx").on(t.exportedAt, t.createdAt)],
);
export const audit = pgTable(
  "audit",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").references(() => projects.id),
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(),
    targetId: text("target_id"),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: created(),
  },
  (t) => [index("audit_project_idx").on(t.projectId)],
);
// What an operator is told about (see `domain/notifications.ts`). A row holds the kind, the ticket and the time; the
// subject of the ticket is read when the list is shown. It goes with the ticket, the project and the person.
export const notifications = pgTable(
  "notification",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "cascade" }),
    createdAt: created(),
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (t) => [index("notification_user_idx").on(t.userId, t.readAt, t.createdAt)],
);
// The channels an operator chose for a kind of notification; without a row both are on.
export const notificationPreferences = pgTable(
  "notification_preference",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    desk: boolean("desk").notNull(),
    mail: boolean("mail").notNull(),
    updatedAt: updated(),
  },
  (t) => [uniqueIndex("notification_preference_idx").on(t.userId, t.kind)],
);
// Versioned email designs of a project. A version is never changed; a new
// one is added and then selected, so a mail that was sent can always name the
// design it was rendered with.
export const emailDesigns = pgTable(
  "email_design",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    config: jsonb("config").$type<Record<string, unknown>>().notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: created(),
  },
  (t) => [uniqueIndex("email_design_version_idx").on(t.projectId, t.version)],
);
// Validated, immutable PNGs used by outgoing email designs. The SVG source is
// discarded after rasterization; colors are a small derived palette for
// presets made from an existing logo.
export const emailDesignLogos = pgTable(
  "email_design_logo",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    digest: text("digest").notNull(),
    png: binary("png").notNull(),
    bytes: integer("bytes").notNull(),
    colors: jsonb("colors").$type<string[]>().notNull().default([]),
    createdBy: text("created_by").notNull(),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex("email_design_logo_project_digest_idx").on(t.projectId, t.digest),
    check(
      "email_design_logo_png_size_check",
      sql.raw('"bytes" > 0 AND "bytes" <= 2097152 AND octet_length("png") = "bytes"'),
    ),
    check("email_design_logo_colors_size_check", sql.raw('jsonb_array_length("colors") <= 8')),
  ],
);
export const translations = pgTable(
  "translation",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    sourceRevision: integer("source_revision").notNull(),
    language: text("language").notNull(),
    markdown: text("markdown"),
    status: text("status").notNull().default("queued"),
    profileId: uuid("profile_id"),
    profileRevision: integer("profile_revision"),
    provenance: jsonb("provenance").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: created(),
  },
  (t) => [uniqueIndex("translation_revision_idx").on(t.messageId, t.sourceRevision, t.language)],
);
// A change to a project's configuration: applied at once, or proposed by an
// agent and waiting for a person with config.approve. The diff is what the
// change does to the configuration the writer read; it carries no secrets.
export const configChanges = pgTable(
  "config_change",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    // "config" for the project configuration; "connection.create", "connection.update"
    // and "connection.disable" for connections, whose id is the target (none for create).
    kind: text("kind").notNull().default("config"),
    target: text("target"),
    // The version of the thing changed: the project's configuration or the connection.
    baseVersion: integer("base_version").notNull(),
    status: text("status").$type<"pending" | "applied" | "rejected" | "superseded">().notNull(),
    proposedBy: text("proposed_by").notNull(),
    proposerKind: text("proposer_kind").$type<"human" | "agent">().notNull(),
    idempotencyKey: uuid("idempotency_key"),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    diff: jsonb("diff").$type<{ pointer: string; from: unknown; to: unknown }[]>().notNull(),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    reason: text("reason"),
    appliedVersion: integer("applied_version"),
    createdAt: created(),
  },
  (t) => [
    index("config_change_project_idx").on(t.projectId, t.createdAt),
    uniqueIndex("config_change_key_idx").on(t.projectId, t.idempotencyKey),
  ],
);
// Wording that a project sets in place of the built-in text, per key and
// language. Every change is a new version; the latest version is in use, and a
// version without text returns to the built-in wording.
export const projectTexts = pgTable(
  "project_text",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    language: text("language").notNull(),
    version: integer("version").notNull(),
    text: text("text"),
    createdBy: text("created_by").notNull(),
    createdAt: created(),
  },
  (t) => [uniqueIndex("project_text_version_idx").on(t.projectId, t.key, t.language, t.version)],
);
// An HTTPS endpoint of a project that receives events as signed requests. The
// signing secret is stored sealed and is never returned.
export const webhooks = pgTable(
  "webhook",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    url: text("url").notNull(),
    events: jsonb("events").$type<string[]>().notNull(),
    // Allows a plain or local endpoint on a development stack only.
    developmentOnly: boolean("development_only").notNull().default(false),
    // How a delivery is written: `aidesk` is the signed JSON body of the event, any other format is a channel of a
    // messenger. Fixed when the webhook is made.
    format: text("format").notNull().default("aidesk"),
    // A channel names the subject of the ticket only when this is on. It needs config.approve to switch it on.
    withSubject: boolean("with_subject").notNull().default(false),
    // The signing secret; for a channel it holds the address, which carries the key of the messenger, and `url` shows
    // the host only.
    secretCiphertext: text("secret_ciphertext").notNull(),
    // active or disabled
    status: text("status").notNull().default("active"),
    version: integer("version").notNull().default(1),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [index("webhook_project_idx").on(t.projectId)],
);
// One row per attempt to deliver an event, for the log of a webhook. It holds
// the outcome, never the body of the event or of the answer.
export const webhookDeliveries = pgTable(
  "webhook_delivery",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    webhookId: uuid("webhook_id")
      .notNull()
      .references(() => webhooks.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    eventId: uuid("event_id").notNull(),
    event: text("event").notNull(),
    attempt: integer("attempt").notNull(),
    // succeeded, retry (another attempt follows) or failed (no more attempts)
    outcome: text("outcome").notNull(),
    responseStatus: integer("response_status"),
    code: text("code"),
    durationMs: integer("duration_ms").notNull(),
    createdAt: created(),
  },
  (t) => [index("webhook_delivery_idx").on(t.webhookId, t.createdAt)],
);
// One run of a managed agent on a ticket, for one customer revision. The job executes it;
// this row is what a person sees and what the worker checks again before it acts, so a
// cancelled run stops even while its job is running.
export const agentRuns = pgTable(
  "agent_run",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    jobId: uuid("job_id").references(() => jobs.id, { onDelete: "set null" }),
    // The revision of the ticket that the run answers.
    revision: integer("revision").notNull(),
    // The revision that the run expects the ticket to be at: its own note raises the revision
    // of the ticket, and any other change makes the run stale.
    currentRevision: integer("current_revision").notNull(),
    // assignment or message.
    trigger: text("trigger").notNull(),
    // queued, running, draft_ready, sent, resolved, noted, nothing_to_do, cancelled,
    // failed, needs_person.
    state: text("state").notNull().default("queued"),
    // Why a run was cancelled, or the code of a failure.
    reason: text("reason"),
    steps: integer("steps").notNull().default(0),
    replies: integer("replies").notNull().default(0),
    notes: integer("notes").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    createdAt: created(),
  },
  (t) => [
    index("agent_run_ticket_idx").on(t.ticketId, t.createdAt),
    uniqueIndex("agent_run_revision_idx").on(t.agentId, t.ticketId, t.revision),
  ],
);
// Switches of the whole installation that only an owner sets: they apply to every project.
// The row `controls` holds `stopAutonomous` (no managed agent acts) and `pauseOutgoing` (no
// mail is sent); a missing row means that both are off.
export const workspaceSettings = pgTable("workspace_setting", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull(),
  updatedBy: text("updated_by"),
  updatedAt: updated(),
});
// Issues of a project's repositories that a ticket is linked to. Status is read from the
// repository; closing an issue changes nothing about the ticket.
export const ticketIssues = pgTable(
  "ticket_issue",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id),
    repository: text("repository").notNull(),
    number: integer("number").notNull(),
    url: text("url").notNull(),
    title: text("title").notNull(),
    // open or closed, as the repository last said; null until it was read.
    state: text("state"),
    // linked by a person, or created from a draft of this ticket.
    origin: text("origin").notNull().default("linked"),
    linkedBy: text("linked_by").notNull(),
    linkedAt: created(),
    refreshedAt: timestamp("refreshed_at", { withTimezone: true }),
    // Why the last refresh failed, when it did; the state shown is then the last known.
    refreshError: text("refresh_error"),
  },
  (t) => [uniqueIndex("ticket_issue_unique_idx").on(t.ticketId, t.repository, t.number)],
);
// What a person writes to be published as an issue: nothing is taken from the ticket, so no
// private note and no customer data gets in by itself. A draft is published once. A publication
// whose outcome is unknown is `uncertain` and is not repeated until it was looked up by its marker.
export const issueDrafts = pgTable("issue_draft", {
  id: uuid("id").primaryKey().defaultRandom(),
  ticketId: uuid("ticket_id")
    .notNull()
    .references(() => tickets.id, { onDelete: "cascade" }),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projects.id),
  connectionId: uuid("connection_id")
    .notNull()
    .references(() => connections.id),
  repository: text("repository").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  // draft, publishing, published, failed, uncertain or discarded
  state: text("state").notNull().default("draft"),
  version: integer("version").notNull().default(1),
  errorCode: text("error_code"),
  publishedNumber: integer("published_number"),
  publishedUrl: text("published_url"),
  createdBy: text("created_by").notNull(),
  publishedBy: text("published_by"),
  createdAt: created(),
  updatedAt: updated(),
});

export const operatorDraftChange = pgSequence("operator_draft_change");
export const operatorDrafts = pgTable(
  "operator_draft",
  {
    id: uuid("id").primaryKey(),
    change: bigint("change", { mode: "number" })
      .notNull()
      .default(sql`nextval('operator_draft_change')`),
    operatorId: text("operator_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"reply" | "note" | "firstEmail">().notNull(),
    attachments: jsonb("attachments")
      .$type<import("../../domain/compose-attachments").ComposeFile[]>()
      .notNull()
      .default([]),
    contentMarkdown: text("content_markdown").notNull(),
    subject: text("subject"),
    recipientEmail: text("recipient_email"),
    recipientName: text("recipient_name"),
    baseTicketRevision: integer("base_ticket_revision"),
    snoozedUntil: timestamp("snoozed_until", { withTimezone: true }),
    version: integer("version").notNull().default(1),
    createdAt: created(),
    lastHumanEditAt: timestamp("last_human_edit_at", { withTimezone: true }).notNull().defaultNow(),
    discardedAt: timestamp("discarded_at", { withTimezone: true }),
  },
  (table) => [
    index("operator_draft_operator_project_idx").on(table.operatorId, table.projectId),
    index("operator_draft_operator_change_idx").on(table.operatorId, table.change),
    index("operator_draft_ticket_idx").on(table.ticketId),
  ],
);

export { devicePairingAttempts, devicePairingChallenges, pairedDevices } from "./device-schema";
export { apiTokens } from "./api-token-schema";

export const operatorSuggestions = pgTable("operator_suggestion", {
  ticketId: uuid("ticket_id")
    .primaryKey()
    .references(() => tickets.id, { onDelete: "cascade" }),
  ticketRevision: integer("ticket_revision").notNull(),
  promptVersion: integer("prompt_version").notNull(),
  markdown: text("markdown").notNull(),
  truncated: boolean("truncated").notNull(),
  preparedAt: timestamp("prepared_at", { withTimezone: true }).notNull().defaultNow(),
});

export { operatorQueueSnapshots, operatorQueueSnapshotItems } from "./operator-queue-schema";

export { operatorPushConfig, operatorPushDevices } from "./operator-push-schema";
