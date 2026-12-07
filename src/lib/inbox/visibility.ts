import { sql } from "drizzle-orm";
import { mailThreads, threadDismissals } from "@/db/schema";

/**
 * The read-time rule for dismissed and archived conversations (inbox-dismiss-archive, plan §4.5).
 * Import-free apart from drizzle and the schema, so both the Inbox query (gmail/store.ts) and the
 * dismissal writes (inbox/dismissals.ts) can use it without an import cycle.
 *
 * A row is **superseded** when its thread has a stored incoming message (`is_sent = false`) newer
 * than `through_at`. Incoming mail is stored only if it carried INBOX at ingest, so this means "a
 * new Inbox message after what the owner saw". The owner's own replies (`is_sent`) and older
 * backfilled messages never bring a conversation back. Strictly newer: an equal time doesn't.
 */

/**
 * Every fragment takes the owner's `userId` and filters the rows it reads by it (security review N2,
 * defence in depth: callers already scope the outer query to the user).
 */

/** The `thread_dismissals` row in scope (by its table name) is superseded. */
export const dismissalSuperseded = (userId: string) => sql`exists (
  select 1 from mail_messages sm
  where sm.thread_id = ${threadDismissals.threadId} and sm.user_id = ${userId}::uuid and not sm.is_sent and sm.internal_date > ${threadDismissals.throughAt}
)`;

/**
 * For a query over `mail_threads`: the thread is currently dismissed (a `dismissed` row that isn't
 * superseded). The Inbox (All and Needs reply) shows `in_inbox and not <this>`. An `archived` row
 * needs no clause there: Alex's archive leaves `in_inbox` false, and anything Gmail puts back in the
 * Inbox makes it true again.
 */
export const threadCurrentlyDismissed = (userId: string) => sql`exists (
  select 1 from thread_dismissals vd
  where vd.thread_id = ${mailThreads.id} and vd.user_id = ${userId}::uuid and vd.kind = 'dismissed'
    and not exists (
      select 1 from mail_messages vm
      where vm.thread_id = vd.thread_id and vm.user_id = ${userId}::uuid and not vm.is_sent and vm.internal_date > vd.through_at
    )
)`;

/**
 * For a query joining `thread_dismissals` to `mail_threads`: the row is currently listed under
 * Dismissed, i.e. the conversation would be in the Inbox but for the owner's click. A dismissed
 * thread still in the Gmail Inbox, or an archived thread still out of it, neither superseded.
 */
export const dismissalListed = (userId: string) => sql`(not ${dismissalSuperseded(userId)} and (
  (${threadDismissals.kind} = 'dismissed' and ${mailThreads.inInbox}) or (${threadDismissals.kind} = 'archived' and not ${mailThreads.inInbox})
))`;
