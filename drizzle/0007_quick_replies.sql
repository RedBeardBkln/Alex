CREATE TYPE "public"."approval_origin" AS ENUM('template', 'ai_draft', 'ai_suggestion');--> statement-breakpoint
CREATE TABLE "reply_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reply_templates_title_len_chk" CHECK (char_length("reply_templates"."title") BETWEEN 1 AND 60),
	CONSTRAINT "reply_templates_body_len_chk" CHECK (char_length("reply_templates"."body") BETWEEN 1 AND 2000),
	CONSTRAINT "reply_templates_position_chk" CHECK ("reply_templates"."position" >= 0)
);
--> statement-breakpoint
ALTER TABLE "approval_items" ADD COLUMN "origin" "approval_origin";--> statement-breakpoint
ALTER TABLE "reply_templates" ADD CONSTRAINT "reply_templates_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reply_templates_user_position_idx" ON "reply_templates" USING btree ("user_id","position");--> statement-breakpoint
ALTER TABLE "approval_items" ADD CONSTRAINT "approval_items_origin_source_chk" CHECK ("approval_items"."origin" IS NULL OR ("approval_items"."origin" = 'template' AND "approval_items"."source"::text = 'owner') OR ("approval_items"."origin" IN ('ai_draft', 'ai_suggestion') AND "approval_items"."source"::text = 'ai'));