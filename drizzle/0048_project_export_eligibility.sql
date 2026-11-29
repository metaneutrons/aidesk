ALTER TABLE "project_export" ADD COLUMN "archive_generation" integer;--> statement-breakpoint
ALTER TABLE "project_export" ADD COLUMN "complete" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "archive_generation" integer DEFAULT 0 NOT NULL;