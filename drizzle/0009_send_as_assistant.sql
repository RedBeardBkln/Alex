CREATE TABLE "assistant_identities" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"alias_address" text NOT NULL,
	"display_name" text NOT NULL,
	"title" text NOT NULL,
	"company" text NOT NULL,
	"website" text NOT NULL,
	"owner_reference" text,
	"alias_state" text,
	"alias_error_code" text,
	"alias_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assistant_identities_enabled_chk" CHECK (NOT "assistant_identities"."enabled" OR "assistant_identities"."alias_state" IS NOT DISTINCT FROM 'verified'),
	CONSTRAINT "assistant_identities_alias_state_chk" CHECK ("assistant_identities"."alias_state" IS NULL OR "assistant_identities"."alias_state" IN ('verified', 'pending', 'not_found', 'primary', 'mismatch')),
	CONSTRAINT "assistant_identities_alias_len_chk" CHECK (char_length("assistant_identities"."alias_address") BETWEEN 3 AND 254),
	CONSTRAINT "assistant_identities_display_name_len_chk" CHECK (char_length("assistant_identities"."display_name") BETWEEN 1 AND 40),
	CONSTRAINT "assistant_identities_title_len_chk" CHECK (char_length("assistant_identities"."title") BETWEEN 1 AND 60),
	CONSTRAINT "assistant_identities_company_len_chk" CHECK (char_length("assistant_identities"."company") BETWEEN 1 AND 100),
	CONSTRAINT "assistant_identities_website_len_chk" CHECK (char_length("assistant_identities"."website") BETWEEN 1 AND 200),
	CONSTRAINT "assistant_identities_owner_reference_len_chk" CHECK ("assistant_identities"."owner_reference" IS NULL OR char_length("assistant_identities"."owner_reference") BETWEEN 1 AND 60),
	CONSTRAINT "assistant_identities_error_code_chk" CHECK ("assistant_identities"."alias_error_code" IS NULL OR "assistant_identities"."alias_error_code" ~ '^[A-Za-z0-9_.:-]{1,80}$')
);
--> statement-breakpoint
ALTER TABLE "reply_suggestions" ADD COLUMN "sender" text DEFAULT 'me' NOT NULL;--> statement-breakpoint
ALTER TABLE "assistant_identities" ADD CONSTRAINT "assistant_identities_account_id_connected_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."connected_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_identities" ADD CONSTRAINT "assistant_identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_identities_user_alias_uidx" ON "assistant_identities" USING btree ("user_id",lower("alias_address"));--> statement-breakpoint
ALTER TABLE "reply_suggestions" ADD CONSTRAINT "reply_suggestions_sender_chk" CHECK ("reply_suggestions"."sender" IN ('me', 'assistant'));