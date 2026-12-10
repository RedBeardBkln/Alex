import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { Executor } from "@/db";
import { connectedAccounts, mailMessages, mailThreads, threadDismissals, type ThreadDismissal } from "@/db/schema";
import { audit } from "@/lib/audit";
import { lockAccountForWrite } from "@/lib/db-locks";
import { recomputeThread } from "@/lib/gmail/store";
import { dismissalListed } from "./visibility";

/**
 * Database side of Dismiss and Archive (inbox-dismiss-archive, plan §4.3 and §4.5). Page-safe: no
 * Gmail or Google import. Dismiss and the restore of a dismissed conversation happen only here; the
 * archive and unarchive records are written here after src/lib/inbox/archive.ts made the Gmail call.
 *
 * Every write is one transaction whose first statement locks the account row (lockAccountForWrite:
 * the row and its audit carry the account id, and Disconnect cascades to them), then takes a
 * per-thread advisory lock so two clicks on the same conversation are applied one after the other.
 *
 * Audit details hold only `threadId` (Alex's uuid), `kind`, `messages` (a count) and `code` (a fixed
 * token). Never Gmail ids, subjects, addresses or text.
 */

export type DismissalKind = ThreadDismissal["kind"];
export type DismissalState = "none" | DismissalKind;

/** Upper bound on how far in the future the page's `seen` value may be (rejects forged values). */
export const SEEN_FUTURE_MS = 60_000;

/** Serialises the dismissal writes of one conversation (only these functions take it). */
async function lockThreadDismissal(tx: Executor, threadId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`thread-dismissal:${threadId}`}))`);
}

// ---------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------

/** The thread (scoped to the user) with its account, or null. */
export async function ownThread(
  ex: Executor,
  userId: string,
  threadId: string,
): Promise<{ id: string; accountId: string; inInbox: boolean; lastMessageAt: Date } | null> {
  const [row] = await ex
    .select({ id: mailThreads.id, accountId: mailThreads.accountId, inInbox: mailThreads.inInbox, lastMessageAt: mailThreads.lastMessageAt })
    .from(mailThreads)
    .where(and(eq(mailThreads.id, threadId), eq(mailThreads.userId, userId)))
    .limit(1);
  return row ?? null;
}

/** The thread's dismissal row (current or not), scoped to the user, or null. */
export async function dismissalRow(ex: Executor, userId: string, threadId: string): Promise<ThreadDismissal | null> {
  const [row] = await ex
    .select()
    .from(threadDismissals)
    .where(and(eq(threadDismissals.threadId, threadId), eq(threadDismissals.userId, userId)))
    .limit(1);
  return row ?? null;
}

/**
 * Whether the conversation is currently under Dismissed (`dismissed` or `archived`), or `none`
 * (no row, or a row that no longer counts: superseded, or a dismissed thread later archived in Gmail).
 */
export async function threadDismissalState(ex: Executor, userId: string, threadId: string): Promise<DismissalState> {
  const [row] = await ex
    .select({ kind: threadDismissals.kind })
    .from(threadDismissals)
    .innerJoin(mailThreads, eq(mailThreads.id, threadDismissals.threadId))
    .where(and(eq(threadDismissals.threadId, threadId), eq(threadDismissals.userId, userId), eq(mailThreads.userId, userId), dismissalListed(userId)))
    .limit(1);
  return row?.kind ?? "none";
}

/**
 * True if the thread has a stored incoming message newer than `seen` (the stale-page guard, Q4).
 * H2a (B37): one object argument, so the two adjacent string ids can't be swapped silently.
 */
export async function hasNewerIncoming(ex: Executor, { userId, threadId, seen }: { userId: string; threadId: string; seen: Date }): Promise<boolean> {
  const rows = await ex
    .select({ one: sql<number>`1` })
    .from(mailMessages)
    .where(and(eq(mailMessages.threadId, threadId), eq(mailMessages.userId, userId), eq(mailMessages.isSent, false), sql`${mailMessages.internalDate} > ${seen.toISOString()}::timestamptz`))
    .limit(1);
  return rows.length > 0;
}

/** Gmail ids of the thread's stored messages that carry INBOX, in a stable order. */
export async function inboxMessageIds(ex: Executor, userId: string, threadId: string): Promise<string[]> {
  const rows = await ex
    .select({ gmailMessageId: mailMessages.gmailMessageId })
    .from(mailMessages)
    .where(and(eq(mailMessages.threadId, threadId), eq(mailMessages.userId, userId), sql`'INBOX' = any(${mailMessages.labelIds})`))
    .orderBy(asc(mailMessages.internalDate), asc(mailMessages.id));
  return rows.map((r) => r.gmailMessageId);
}

/** Which of `ids` are still stored in this thread (a message deleted in Gmail meanwhile is dropped). */
export async function storedIdsInThread(ex: Executor, userId: string, threadId: string, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await ex
    .select({ gmailMessageId: mailMessages.gmailMessageId })
    .from(mailMessages)
    .where(and(eq(mailMessages.threadId, threadId), eq(mailMessages.userId, userId), sql`${mailMessages.gmailMessageId} = any(${sqlTextArray(ids)})`));
  const stored = new Set(rows.map((r) => r.gmailMessageId));
  return ids.filter((id) => stored.has(id));
}

const sqlTextArray = (ids: string[]) => sql`array[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::text[]`;

export type DismissedCursor = { createdAt: Date; threadId: string };

export type DismissedThreadRow = {
  id: string;
  accountId: string;
  accountEmail: string;
  accountLabel: "personal" | "business";
  subject: string | null;
  snippet: string | null;
  sender: string | null;
  lastMessageAt: Date;
  messageCount: number;
  hasUnread: boolean;
  kind: DismissalKind;
  dismissedAt: Date;
};

/** The Dismissed tab: conversations currently dismissed or archived in Alex, latest click first, keyset-paged. */
export async function listDismissedThreads(
  ex: Executor,
  userId: string,
  opts: { before?: DismissedCursor; limit: number },
): Promise<DismissedThreadRow[]> {
  const conditions = [eq(threadDismissals.userId, userId), eq(mailThreads.userId, userId), dismissalListed(userId)];
  if (opts.before) {
    conditions.push(
      sql`(${threadDismissals.createdAt}, ${threadDismissals.threadId}) < (${opts.before.createdAt.toISOString()}::timestamptz, ${opts.before.threadId}::uuid)`,
    );
  }
  return ex
    .select({
      id: mailThreads.id,
      accountId: mailThreads.accountId,
      accountEmail: connectedAccounts.email,
      accountLabel: connectedAccounts.label,
      subject: mailThreads.subject,
      snippet: mailThreads.snippet,
      sender: sql<string | null>`(select m.from_header from mail_messages m where m.thread_id = ${mailThreads.id} and m.user_id = ${userId}::uuid order by m.internal_date desc, m.id desc limit 1)`,
      lastMessageAt: mailThreads.lastMessageAt,
      messageCount: mailThreads.messageCount,
      hasUnread: mailThreads.hasUnread,
      kind: threadDismissals.kind,
      dismissedAt: threadDismissals.createdAt,
    })
    .from(threadDismissals)
    .innerJoin(mailThreads, eq(mailThreads.id, threadDismissals.threadId))
    .innerJoin(connectedAccounts, eq(connectedAccounts.id, mailThreads.accountId))
    .where(and(...conditions))
    .orderBy(desc(threadDismissals.createdAt), desc(threadDismissals.threadId))
    .limit(opts.limit);
}

// ---------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------

type ThreadRef = { userId: string; threadId: string };

/** Re-reads the thread inside the transaction (FOR KEY SHARE: a concurrent delete waits, phase T rule). */
async function lockedThread(tx: Executor, ref: ThreadRef): Promise<{ accountId: string; inInbox: boolean } | null> {
  const [row] = await tx
    .select({ accountId: mailThreads.accountId, inInbox: mailThreads.inInbox })
    .from(mailThreads)
    .where(and(eq(mailThreads.id, ref.threadId), eq(mailThreads.userId, ref.userId)))
    .for("key share");
  return row ?? null;
}

export type DismissResult = "dismissed" | "already_dismissed" | "stale" | "thread_gone" | "not_in_inbox";

/**
 * Dismiss (no Gmail call). Refused if a newer incoming message than `seen` exists (stale page), or
 * if the conversation isn't in the Gmail Inbox (nothing to hide; an archived row's ids are kept).
 * Dismissing a conversation that is already currently dismissed changes nothing and isn't audited
 * again.
 */
export async function dismissThread(ex: Executor, input: ThreadRef & { seen: Date }): Promise<DismissResult> {
  const thread = await ownThread(ex, input.userId, input.threadId);
  if (!thread) return "thread_gone";
  const accountId = thread.accountId;
  return ex.transaction(async (tx) => {
    if (!(await lockAccountForWrite(tx, accountId))) return "thread_gone";
    return dismissLocked(tx, input, accountId);
  });
}

async function dismissLocked(tx: Executor, input: ThreadRef & { seen: Date }, accountId: string): Promise<DismissResult> {
  await lockThreadDismissal(tx, input.threadId);
  const thread = await lockedThread(tx, input);
  if (!thread || thread.accountId !== accountId) return "thread_gone";
  if (await hasNewerIncoming(tx, { userId: input.userId, threadId: input.threadId, seen: input.seen })) return "stale";
  if (!thread.inInbox) return "not_in_inbox";
  if ((await threadDismissalState(tx, input.userId, input.threadId)) === "dismissed") return "already_dismissed";
  const values = { kind: "dismissed" as const, throughAt: input.seen, archivedMessageIds: null, createdAt: new Date() };
  await tx
    .insert(threadDismissals)
    .values({ threadId: input.threadId, userId: input.userId, accountId, ...values })
    .onConflictDoUpdate({ target: threadDismissals.threadId, set: values });
  await audit({ userId: input.userId, accountId, action: "thread.dismissed", detail: { threadId: input.threadId } }, tx);
  return "dismissed";
}

/**
 * `restored`: the row was listed under Dismissed and is removed. `removed` (review SF2): the row no
 * longer counted (superseded, or the conversation left or came back to the Gmail Inbox meanwhile), so
 * it is removed but nothing visible changes. `thread_gone`: the account was disconnected; nothing changed.
 */
export type RestoreDismissedResult = "restored" | "removed" | "nothing_to_restore" | "thread_gone";

/** Restore (or Undo) of a dismissed conversation: deletes the row. No Gmail call. */
export async function restoreDismissed(ex: Executor, input: ThreadRef): Promise<RestoreDismissedResult> {
  const row = await dismissalRow(ex, input.userId, input.threadId);
  if (!row || row.kind !== "dismissed") return "nothing_to_restore";
  const accountId = row.accountId;
  return ex.transaction(async (tx) => {
    if (!(await lockAccountForWrite(tx, accountId))) return "thread_gone";
    return deleteRowLocked(tx, input, accountId, "dismissed");
  });
}

/**
 * Restore of an archived row that needs no Gmail call: the row no longer counts (superseded, or the
 * conversation is back in the Gmail Inbox), or none of its messages are stored any more.
 */
export async function deleteArchivedRow(ex: Executor, input: ThreadRef & { accountId: string }): Promise<RestoreDismissedResult> {
  return ex.transaction(async (tx) => {
    if (!(await lockAccountForWrite(tx, input.accountId))) return "thread_gone";
    return deleteRowLocked(tx, input, input.accountId, "archived");
  });
}

async function deleteRowLocked(tx: Executor, input: ThreadRef, accountId: string, kind: DismissalKind): Promise<RestoreDismissedResult> {
  await lockThreadDismissal(tx, input.threadId);
  const listed = (await threadDismissalState(tx, input.userId, input.threadId)) === kind;
  const deleted = await tx
    .delete(threadDismissals)
    .where(and(eq(threadDismissals.threadId, input.threadId), eq(threadDismissals.userId, input.userId), eq(threadDismissals.kind, kind)))
    .returning({ threadId: threadDismissals.threadId });
  if (deleted.length === 0) return "nothing_to_restore";
  const detail = kind === "dismissed" ? { threadId: input.threadId, kind } : { threadId: input.threadId, kind, messages: 0 };
  await audit({ userId: input.userId, accountId, action: "thread.restored", detail }, tx);
  return listed ? "restored" : "removed";
}

export type RecordResult = "recorded" | "account_gone" | "thread_gone";

type LabelRecord = ThreadRef & { accountId: string; ids: string[] };

/**
 * After Gmail confirmed the archive: removes INBOX from exactly `ids` (where still present), recomputes
 * the thread, stores the `archived` row and audits `thread.archived`. Locks the thread's messages
 * before the thread (the order changeLabels uses), so it can't deadlock with a history sync.
 * If the history record already applied the change, only the row and the audit are written.
 */
export async function recordArchived(ex: Executor, input: LabelRecord & { seen: Date }): Promise<RecordResult> {
  return ex.transaction(async (tx) => {
    if (!(await lockAccountForWrite(tx, input.accountId))) return recordAccountGone(tx, input, "thread.archive_record_failed");
    return recordArchivedLocked(tx, input);
  });
}

async function recordArchivedLocked(tx: Executor, input: LabelRecord & { seen: Date }): Promise<RecordResult> {
  await lockThreadDismissal(tx, input.threadId);
  await lockThreadMessages(tx, input);
  const thread = await lockedThread(tx, input);
  if (!thread || thread.accountId !== input.accountId) return recordThreadGone(tx, input, "thread.archive_record_failed");
  const changed = await tx.execute(sql`
    update mail_messages set label_ids = array_remove(label_ids, 'INBOX'), updated_at = now()
    where thread_id = ${input.threadId}::uuid and user_id = ${input.userId}::uuid
      and gmail_message_id = any(${sqlTextArray(input.ids)}) and 'INBOX' = any(label_ids)
  `);
  if (rowCount(changed) > 0) await recomputeThread(tx, input.threadId);
  const values = { kind: "archived" as const, throughAt: input.seen, archivedMessageIds: input.ids, createdAt: new Date() };
  await tx
    .insert(threadDismissals)
    .values({ threadId: input.threadId, userId: input.userId, accountId: input.accountId, ...values })
    .onConflictDoUpdate({ target: threadDismissals.threadId, set: values });
  await audit({ userId: input.userId, accountId: input.accountId, action: "thread.archived", detail: { threadId: input.threadId, messages: input.ids.length } }, tx);
  return "recorded";
}

/**
 * After Gmail confirmed the unarchive (Undo or Restore): adds INBOX back to exactly `ids` (where
 * missing), recomputes the thread, deletes the row and audits `thread.unarchived`.
 */
export async function recordUnarchived(ex: Executor, input: LabelRecord): Promise<RecordResult> {
  return ex.transaction(async (tx) => {
    if (!(await lockAccountForWrite(tx, input.accountId))) return recordAccountGone(tx, input, "thread.unarchive_record_failed");
    return recordUnarchivedLocked(tx, input);
  });
}

async function recordUnarchivedLocked(tx: Executor, input: LabelRecord): Promise<RecordResult> {
  await lockThreadDismissal(tx, input.threadId);
  await lockThreadMessages(tx, input);
  const thread = await lockedThread(tx, input);
  if (!thread || thread.accountId !== input.accountId) return recordThreadGone(tx, input, "thread.unarchive_record_failed");
  const changed = await tx.execute(sql`
    update mail_messages
    set label_ids = (select array_agg(l order by l) from unnest(array_append(label_ids, 'INBOX')) as l), updated_at = now()
    where thread_id = ${input.threadId}::uuid and user_id = ${input.userId}::uuid
      and gmail_message_id = any(${sqlTextArray(input.ids)}) and not ('INBOX' = any(label_ids))
  `);
  if (rowCount(changed) > 0) await recomputeThread(tx, input.threadId);
  await tx.delete(threadDismissals).where(and(eq(threadDismissals.threadId, input.threadId), eq(threadDismissals.userId, input.userId)));
  await audit({ userId: input.userId, accountId: input.accountId, action: "thread.unarchived", detail: { threadId: input.threadId, messages: input.ids.length } }, tx);
  return "recorded";
}

/** Row locks on the thread's messages, in id order (messages before the thread, as changeLabels does). */
async function lockThreadMessages(tx: Executor, ref: ThreadRef): Promise<void> {
  await tx
    .select({ id: mailMessages.id })
    .from(mailMessages)
    .where(and(eq(mailMessages.threadId, ref.threadId), eq(mailMessages.userId, ref.userId)))
    .orderBy(asc(mailMessages.id))
    .for("update");
}

/** The account was disconnected while Gmail was being called: audited with a null account id (the row it would have become). */
async function recordAccountGone(tx: Executor, ref: ThreadRef, action: string): Promise<RecordResult> {
  await audit({ userId: ref.userId, accountId: null, action, detail: { threadId: ref.threadId, code: "account_disconnected" } }, tx);
  return "account_gone";
}

/** The thread was deleted (all its messages removed in Gmail) while Gmail was being called. */
async function recordThreadGone(tx: Executor, ref: ThreadRef & { accountId: string }, action: string): Promise<RecordResult> {
  await audit({ userId: ref.userId, accountId: ref.accountId, action, detail: { threadId: ref.threadId, code: "thread_gone" } }, tx);
  return "thread_gone";
}

const rowCount = (result: unknown) => (result as { count?: number }).count ?? 0;
