import { sql } from "drizzle-orm";
import { index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { user } from "./schema";

const created = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

// The challenge and device tables contain only digests of credentials. A code
// or bearer is returned once to its caller and cannot be recovered from them.
export const devicePairingChallenges = pgTable(
  "device_pairing_challenge",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    codeHash: text("code_hash").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    serverOrigin: text("server_origin").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: created(),
  },
  (table) => [
    uniqueIndex("device_pairing_challenge_code_idx").on(table.codeHash),
    index("device_pairing_challenge_user_idx").on(table.userId, table.createdAt),
    index("device_pairing_challenge_expiry_idx").on(table.expiresAt),
  ],
);

export const pairedDevices = pgTable(
  "paired_device",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    createdAt: created(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("paired_device_token_idx").on(table.tokenHash),
    index("paired_device_user_idx").on(table.userId, table.createdAt),
    index("paired_device_active_idx")
      .on(table.userId)
      .where(sql`${table.revokedAt} is null`),
  ],
);

// One rolling attempt bucket per one-way IP digest. This is only rate-limit
// state; it stores neither the submitted code nor the address itself.
export const devicePairingAttempts = pgTable(
  "device_pairing_attempt",
  {
    ipHash: text("ip_hash").primaryKey(),
    windowStartedAt: timestamp("window_started_at", { withTimezone: true }).notNull(),
    attempts: integer("attempts").notNull().default(1),
  },
  (table) => [index("device_pairing_attempt_window_idx").on(table.windowStartedAt)],
);
