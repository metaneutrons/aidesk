CREATE TABLE "email_design_logo" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"digest" text NOT NULL,
	"png" "bytea" NOT NULL,
	"bytes" integer NOT NULL,
	"colors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_design_logo_png_size_check" CHECK ("bytes" > 0 AND "bytes" <= 2097152 AND octet_length("png") = "bytes"),
	CONSTRAINT "email_design_logo_colors_size_check" CHECK (jsonb_array_length("colors") <= 8)
);
--> statement-breakpoint
ALTER TABLE "email_design_logo" ADD CONSTRAINT "email_design_logo_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "email_design_logo_project_digest_idx" ON "email_design_logo" USING btree ("project_id","digest");