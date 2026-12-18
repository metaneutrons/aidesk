import { sql } from "drizzle-orm";
import {
  customType,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sealSecret, unsealSecret } from "../secrets";
import { user } from "./schema";

const encryptedText = customType<{ data: string; driverData: string }>({
  dataType: () => "text",
  toDriver: (value) => sealSecret(value),
  fromDriver: (value) => unsealSecret(value),
});
const created = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updated = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

// A row is one independently revocable push installation. `installationId` is
// a browser-generated UUID for Web Push and the paired-device UUID for APNs.
// Provider credentials are always encrypted at rest and never part of a public
// projection.
export const operatorPushDevices = pgTable(
  "operator_push_device",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    installationId: uuid("installation_id").notNull(),
    platform: text("platform").$type<"webpush" | "apns" | "android">().notNull(),
    label: text("label").notNull(),
    credentials: encryptedText("credentials").notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastDeliveredAt: timestamp("last_delivered_at", { withTimezone: true }),
    createdAt: created(),
    updatedAt: updated(),
  },
  (table) => [
    uniqueIndex("operator_push_device_install_idx").on(table.userId, table.installationId),
    index("operator_push_device_user_idx").on(table.userId, table.createdAt),
    index("operator_push_device_active_idx")
      .on(table.userId)
      .where(sql`${table.revokedAt} is null`),
  ],
);

// Installation-wide APNs relay selection. Secrets for the hosted and custom
// relays are kept separately so changing providers never destroys a working
// credential that the owner may later select again.
export const operatorPushConfig = pgTable("operator_push_config", {
  id: text("id").primaryKey(),
  mode: text("mode").$type<"environment" | "off" | "hosted" | "custom">().notNull(),
  registrationInstallId: text("registration_install_id").notNull(),
  hostedRelayKey: encryptedText("hosted_relay_key"),
  customRelayUrl: text("custom_relay_url"),
  customRelayApp: text("custom_relay_app"),
  customRelayKey: encryptedText("custom_relay_key"),
  // Keep the attribution/version marker even after an owner account is deleted.
  updatedBy: text("updated_by"),
  createdAt: created(),
  updatedAt: updated(),
});
