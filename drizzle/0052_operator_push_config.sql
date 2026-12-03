CREATE TABLE "operator_push_config" (
	"id" text PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"registration_install_id" text NOT NULL,
	"hosted_relay_key" text,
	"custom_relay_url" text,
	"custom_relay_app" text,
	"custom_relay_key" text,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operator_push_config_singleton_check" CHECK ("id" = 'installation'),
	CONSTRAINT "operator_push_config_mode_check" CHECK ("mode" IN ('environment', 'off', 'hosted', 'custom')),
	CONSTRAINT "operator_push_config_custom_check" CHECK (
		"mode" <> 'custom' OR (
			"custom_relay_url" IS NOT NULL AND
			"custom_relay_app" IS NOT NULL AND
			"custom_relay_key" IS NOT NULL
		)
	)
);
