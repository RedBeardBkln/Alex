ALTER TYPE "public"."ai_purpose" ADD VALUE 'suggest';--> statement-breakpoint
CREATE TABLE "reply_suggestions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"parent_message_id" uuid NOT NULL,
	"suggestions" jsonb NOT NULL,
	"model" text NOT NULL,
	"prompt_version" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reply_suggestions_shape_chk" CHECK (CASE WHEN jsonb_typeof("reply_suggestions"."suggestions") = 'array' THEN jsonb_array_length("reply_suggestions"."suggestions") BETWEEN 1 AND 3 ELSE false END)
);
--> statement-breakpoint
ALTER TABLE "reply_suggestions" ADD CONSTRAINT "reply_suggestions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_suggestions" ADD CONSTRAINT "reply_suggestions_account_id_connected_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."connected_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_suggestions" ADD CONSTRAINT "reply_suggestions_thread_id_mail_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."mail_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_suggestions" ADD CONSTRAINT "reply_suggestions_parent_message_id_mail_messages_id_fk" FOREIGN KEY ("parent_message_id") REFERENCES "public"."mail_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reply_suggestions_thread_uidx" ON "reply_suggestions" USING btree ("thread_id");--> statement-breakpoint
CREATE INDEX "reply_suggestions_parent_idx" ON "reply_suggestions" USING btree ("parent_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_calls_in_flight_uidx" ON "ai_calls" USING btree ("user_id","thread_id","purpose") WHERE "ai_calls"."status" = 'pending';