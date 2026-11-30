import {
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { projects, user } from "./schema";

// A short-lived materialized view of the operator's queue. Items are stored in
// their final order so a later page cannot move when tickets or drafts change.
// The owning operator and project ids are checked against current grants on
// every read; the snapshot itself never grants access.
export const operatorQueueSnapshots = pgTable(
  "operator_queue_snapshot",
  {
    id: uuid("id").primaryKey(),
    operatorId: text("operator_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    projectIds: jsonb("project_ids").$type<string[]>().notNull(),
    itemCount: integer("item_count").notNull(),
    snapshotAt: timestamp("snapshot_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("operator_queue_snapshot_owner_expiry_idx").on(table.operatorId, table.expiresAt),
  ],
);

export const operatorQueueSnapshotItems = pgTable(
  "operator_queue_snapshot_item",
  {
    snapshotId: uuid("snapshot_id")
      .notNull()
      .references(() => operatorQueueSnapshots.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    item: jsonb("item").$type<Record<string, unknown>>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.snapshotId, table.position] }),
    index("operator_queue_snapshot_project_idx").on(table.snapshotId, table.projectId),
  ],
);
