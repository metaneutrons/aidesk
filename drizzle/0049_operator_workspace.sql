CREATE SEQUENCE "public"."operator_draft_change" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "device_pairing_attempt" (
	"ip_hash" text PRIMARY KEY NOT NULL,
	"window_started_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "device_pairing_challenge" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code_hash" text NOT NULL,
	"user_id" text NOT NULL,
	"server_origin" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "operator_draft" (
	"id" uuid PRIMARY KEY NOT NULL,
	"change" bigint DEFAULT nextval('operator_draft_change') NOT NULL,
	"operator_id" text NOT NULL,
	"project_id" uuid NOT NULL,
	"ticket_id" uuid,
	"kind" text NOT NULL,
	"content_markdown" text NOT NULL,
	"subject" text,
	"recipient_email" text,
	"recipient_name" text,
	"base_ticket_revision" integer,
	"snoozed_until" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_human_edit_at" timestamp with time zone DEFAULT now() NOT NULL,
	"discarded_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "operator_push_device" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"installation_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"label" text NOT NULL,
	"credentials" text NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "operator_queue_snapshot_item" (
	"snapshot_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"project_id" uuid NOT NULL,
	"item" jsonb NOT NULL,
	CONSTRAINT "operator_queue_snapshot_item_snapshot_id_position_pk" PRIMARY KEY("snapshot_id","position")
);
--> statement-breakpoint
CREATE TABLE "operator_queue_snapshot" (
	"id" uuid PRIMARY KEY NOT NULL,
	"operator_id" text NOT NULL,
	"project_ids" jsonb NOT NULL,
	"item_count" integer NOT NULL,
	"snapshot_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "operator_suggestion" (
	"ticket_id" uuid PRIMARY KEY NOT NULL,
	"ticket_revision" integer NOT NULL,
	"prompt_version" integer NOT NULL,
	"markdown" text NOT NULL,
	"truncated" boolean NOT NULL,
	"prepared_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "paired_device" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "device_pairing_challenge" ADD CONSTRAINT "device_pairing_challenge_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operator_draft" ADD CONSTRAINT "operator_draft_operator_id_auth_user_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operator_draft" ADD CONSTRAINT "operator_draft_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operator_draft" ADD CONSTRAINT "operator_draft_ticket_id_ticket_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."ticket"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operator_push_device" ADD CONSTRAINT "operator_push_device_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operator_queue_snapshot_item" ADD CONSTRAINT "operator_queue_snapshot_item_snapshot_id_operator_queue_snapshot_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."operator_queue_snapshot"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operator_queue_snapshot_item" ADD CONSTRAINT "operator_queue_snapshot_item_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operator_queue_snapshot" ADD CONSTRAINT "operator_queue_snapshot_operator_id_auth_user_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operator_suggestion" ADD CONSTRAINT "operator_suggestion_ticket_id_ticket_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."ticket"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paired_device" ADD CONSTRAINT "paired_device_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "device_pairing_attempt_window_idx" ON "device_pairing_attempt" USING btree ("window_started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "device_pairing_challenge_code_idx" ON "device_pairing_challenge" USING btree ("code_hash");--> statement-breakpoint
CREATE INDEX "device_pairing_challenge_user_idx" ON "device_pairing_challenge" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "device_pairing_challenge_expiry_idx" ON "device_pairing_challenge" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "operator_draft_operator_project_idx" ON "operator_draft" USING btree ("operator_id","project_id");--> statement-breakpoint
CREATE INDEX "operator_draft_operator_change_idx" ON "operator_draft" USING btree ("operator_id","change");--> statement-breakpoint
CREATE INDEX "operator_draft_ticket_idx" ON "operator_draft" USING btree ("ticket_id");--> statement-breakpoint
CREATE UNIQUE INDEX "operator_push_device_install_idx" ON "operator_push_device" USING btree ("user_id","installation_id");--> statement-breakpoint
CREATE INDEX "operator_push_device_user_idx" ON "operator_push_device" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "operator_push_device_active_idx" ON "operator_push_device" USING btree ("user_id") WHERE "operator_push_device"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "operator_queue_snapshot_project_idx" ON "operator_queue_snapshot_item" USING btree ("snapshot_id","project_id");--> statement-breakpoint
CREATE INDEX "operator_queue_snapshot_owner_expiry_idx" ON "operator_queue_snapshot" USING btree ("operator_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "paired_device_token_idx" ON "paired_device" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "paired_device_user_idx" ON "paired_device" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "paired_device_active_idx" ON "paired_device" USING btree ("user_id") WHERE "paired_device"."revoked_at" is null;