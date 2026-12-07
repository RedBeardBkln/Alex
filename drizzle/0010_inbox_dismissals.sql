CREATE TYPE "public"."thread_dismissal_kind" AS ENUM('dismissed', 'archived');--> statement-breakpoint
CREATE TABLE "thread_dismissals" (
	"thread_id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"kind" "thread_dismissal_kind" NOT NULL,
	"through_at" timestamp with time zone NOT NULL,
	"archived_message_ids" text[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "thread_dismissals_ids_kind_chk" CHECK (("thread_dismissals"."kind"::text = 'archived') = ("thread_dismissals"."archived_message_ids" IS NOT NULL)),
	CONSTRAINT "thread_dismissals_ids_count_chk" CHECK ("thread_dismissals"."archived_message_ids" IS NULL OR cardinality("thread_dismissals"."archived_message_ids") BETWEEN 1 AND 1000)
);
--> statement-breakpoint
ALTER TABLE "thread_dismissals" ADD CONSTRAINT "thread_dismissals_thread_id_mail_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."mail_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread_dismissals" ADD CONSTRAINT "thread_dismissals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread_dismissals" ADD CONSTRAINT "thread_dismissals_account_id_connected_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."connected_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "thread_dismissals_user_created_idx" ON "thread_dismissals" USING btree ("user_id","created_at" DESC NULLS LAST,"thread_id");