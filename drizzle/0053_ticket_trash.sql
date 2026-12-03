ALTER TABLE "ticket" ADD COLUMN "trashed_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "ticket_trash_idx" ON "ticket" USING btree ("project_id","trashed_at") WHERE "ticket"."trashed_at" is not null;
