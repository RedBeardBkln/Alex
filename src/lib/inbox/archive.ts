import { and, eq } from "drizzle-orm";
import type { Executor } from "@/db";
import { connectedAccounts, type ConnectedAccount } from "@/db/schema";
import { auditForAccount } from "@/lib/db-locks";
import { MAX_LABEL_CHANGE_IDS, modifyInboxLabel, type InboxLabelChange, type LabelOutcome } from "@/lib/gmail/archive";
import { createGmailClient } from "@/lib/gmail/client";
import { googleTokenProvider, type TokenProvider } from "@/lib/google-api";
import { GOOGLE_SCOPES } from "@/lib/google";
import { errorName, sqlState } from "@/lib/pg-errors";
import {
  deleteArchivedRow,
  dismissalRow,
  hasNewerIncoming,
  inboxMessageIds,
  ownThread,
  recordArchived,
  recordUnarchived,
  storedIdsInThread,
  threadDismissalState,
} from "./dismissals";
import { checkArchivedLabels, fetchWithSignal, MAX_RESTORE_CHECKS, taggedTokens, type RestoreReader } from "./restore-check";

/**
 * The owner's Archive, Undo and Restore of an archived conversation (inbox-dismiss-archive, plan
 * §4.3). The click is the approval (owner's decision); every request is audited before the Gmail
 * call and its outcome after it. The only caller is src/app/(app)/inbox/actions.ts, and this is the
 * only importer of the Gmail label change (src/lib/gmail/archive.ts). No lock is held across the
 * network call: the reads come first, then the call, then one recording transaction.
 *
 * Results map one to one to the Inbox notice keys.
 */

export type ArchiveDeps = {
  db: Executor;
  modify: typeof modifyInboxLabel;
  tokenFor: (account: ConnectedAccount) => TokenProvider;
  /**
   * H2a (B35): the read-only label check before Undo/Restore (users.messages.get, format=minimal).
   * Typed as the one GET method, so the restore path can't reach watch or stop. `signal` aborts
   * every read still running at the deadline or the first failure.
   */
  reader: (getToken: TokenProvider, signal: AbortSignal) => RestoreReader;
};

/** Production wiring: the real Gmail calls and token provider. */
export function archiveDeps(database: Executor): ArchiveDeps {
  return {
    db: database,
    modify: modifyInboxLabel,
    tokenFor: googleTokenProvider,
    reader: (getToken, signal) => createGmailClient(getToken, fetchWithSignal(signal)),
  };
}

export type ArchiveResult =
  | "archived"
  | "stale"
  | "thread_gone"
  /** The account was disconnected before the Gmail call: nothing changed. */
  | "account_gone"
  /** Gmail archived it, but the account was disconnected before Alex could record it (review SF1). */
  | "archive_account_gone"
  /** Gmail archived it, but the thread was removed from Alex before Alex could record it (review SF1). */
  | "archive_thread_gone"
  | "reconnect"
  | "not_in_inbox"
  | "already_archived"
  | "too_large"
  | "archive_failed"
  | "archive_unconfirmed"
  | "archive_unrecorded";

export type UnarchiveResult =
  | "restored"
  /** Restored, but messages now in Gmail Trash or Spam, or deleted, were left where they are (H2a). */
  | "restored_partly"
  /** Gmail couldn't be asked where the messages are now: nothing changed, still archived (H2a). */
  | "restore_check_failed"
  /** More stored archived messages than the read cap: nothing read or changed (H2a, owner Q-A1). */
  | "restore_too_large"
  /** Every archived message is now in Gmail Trash or Spam, or deleted: removed with no Gmail change (H2a, Q-A2). */
  | "restore_all_skipped"
  /** The row no longer counted (not under Dismissed): removed, nothing visible changed (review SF2). */
  | "removed"
  /** Listed, but none of the archived messages are stored any more: removed with no Gmail call. */
  | "restore_nothing_left"
  | "nothing_to_restore"
  | "thread_gone"
  | "account_gone"
  | "unarchive_account_gone"
  | "unarchive_thread_gone"
  | "reconnect"
  | "unarchive_failed"
  | "unarchive_unconfirmed"
  | "unarchive_unrecorded";

/** The thread's account row, if it can make the change: Google, active, and granted gmail.modify. */
async function usableAccount(ex: Executor, userId: string, accountId: string): Promise<ConnectedAccount | "reconnect"> {
  const [account] = await ex
    .select()
    .from(connectedAccounts)
    .where(and(eq(connectedAccounts.id, accountId), eq(connectedAccounts.userId, userId)))
    .limit(1);
  if (!account || account.provider !== "google" || account.status !== "active" || !account.scopes.includes(GOOGLE_SCOPES.gmailModify)) return "reconnect";
  return account;
}

/** Calls Gmail, never throwing (an unexpected throw counts as unconfirmed: the change may have been applied). */
async function callGmail(deps: ArchiveDeps, tokens: TokenProvider, ids: string[], change: InboxLabelChange): Promise<LabelOutcome> {
  try {
    return await deps.modify(tokens, { ids, change });
  } catch (err) {
    return { kind: "unconfirmed", code: errorName(err) };
  }
}

/** Best-effort audit of a failed recording transaction (content-free code: SQLSTATE or class name). */
async function auditRecordFailure(ex: Executor, ref: { userId: string; accountId: string; threadId: string }, action: string, err: unknown): Promise<void> {
  try {
    await auditForAccount(ex, { userId: ref.userId, accountId: ref.accountId, action, detail: { threadId: ref.threadId, code: sqlState(err) ?? errorName(err) } });
  } catch (auditErr) {
    console.error("archive audit failed", { action, error: errorName(auditErr), code: sqlState(auditErr) });
  }
}

/**
 * Archive: removes INBOX in Gmail from the thread's stored messages that carry it, then records it.
 * Refused without a Gmail call when: the thread isn't the user's (`thread_gone`); a newer incoming
 * message exists (`stale`); the account can't make the change (`reconnect`); no stored message
 * carries INBOX (`already_archived` when Alex already archived it, else `not_in_inbox`); or more
 * than 1,000 do (`too_large`).
 */
export async function archiveThread(deps: ArchiveDeps, input: { userId: string; threadId: string; seen: Date }): Promise<ArchiveResult> {
  const thread = await ownThread(deps.db, input.userId, input.threadId);
  if (!thread) return "thread_gone";
  if (await hasNewerIncoming(deps.db, { userId: input.userId, threadId: input.threadId, seen: input.seen })) return "stale";
  const account = await usableAccount(deps.db, input.userId, thread.accountId);
  if (account === "reconnect") return "reconnect";
  const ids = await inboxMessageIds(deps.db, input.userId, input.threadId);
  if (ids.length === 0) return (await threadDismissalState(deps.db, input.userId, input.threadId)) === "archived" ? "already_archived" : "not_in_inbox";
  if (ids.length > MAX_LABEL_CHANGE_IDS) return "too_large";

  const ref = { userId: input.userId, accountId: account.id, threadId: input.threadId };
  // Q6: recorded before the call, so even a crash during it leaves a record.
  const present = await auditForAccount(deps.db, { ...ref, action: "thread.archive_requested", detail: { threadId: input.threadId, messages: ids.length } });
  if (!present) return "account_gone";

  const outcome = await callGmail(deps, deps.tokenFor(account), ids, "archive");
  if (outcome.kind === "failed") {
    await auditForAccount(deps.db, { ...ref, action: "thread.archive_failed", detail: { threadId: input.threadId, code: outcome.code } });
    return outcome.code === "reauth_required" ? "reconnect" : "archive_failed";
  }
  if (outcome.kind === "unconfirmed") {
    await auditForAccount(deps.db, { ...ref, action: "thread.archive_unconfirmed", detail: { threadId: input.threadId, code: outcome.code } });
    return "archive_unconfirmed";
  }
  try {
    const recorded = await recordArchived(deps.db, { ...ref, ids, seen: input.seen });
    if (recorded === "account_gone") return "archive_account_gone";
    if (recorded === "thread_gone") return "archive_thread_gone";
    return "archived";
  } catch (err) {
    // Gmail archived it but Alex couldn't record it: ingestion converges at the next sync (§4.3 step 7).
    await auditRecordFailure(deps.db, ref, "thread.archive_record_failed", err);
    return "archive_unrecorded";
  }
}

/**
 * Undo, and Restore of an archived conversation (Q2): adds INBOX back in Gmail to the archived
 * messages that are still stored, then deletes the row. A row that no longer counts (superseded, or
 * the conversation is already back in the Gmail Inbox) or whose messages are all gone is just
 * removed, without a Gmail call. On a failed or unconfirmed call the row stays.
 *
 * H2a (B35, owner Q5 option b): before the change, each stored archived message's current labels
 * are read fresh from Gmail (read-only, restore-check.ts). Messages now in Trash or Spam, or deleted
 * (404), are left out. More than MAX_RESTORE_CHECKS ids: refused, nothing read. Any other read
 * failure: nothing changed, the row stays (fail closed). If every message is left out, the row is
 * removed with no Gmail change. A message moved to Trash between the read and the change still gets
 * INBOX back: Gmail has no conditional modify.
 */
export async function unarchiveThread(deps: ArchiveDeps, input: { userId: string; threadId: string }): Promise<UnarchiveResult> {
  const row = await dismissalRow(deps.db, input.userId, input.threadId);
  if (!row || row.kind !== "archived") return "nothing_to_restore";
  const ref = { userId: input.userId, accountId: row.accountId, threadId: input.threadId };
  const listed = (await threadDismissalState(deps.db, input.userId, input.threadId)) === "archived";
  const ids = listed ? await storedIdsInThread(deps.db, input.userId, input.threadId, row.archivedMessageIds ?? []) : [];
  if (ids.length === 0) {
    const removed = await deleteArchivedRow(deps.db, ref);
    // Still listed but nothing left to move back: say so rather than "back in the Inbox".
    return listed && removed === "restored" ? "restore_nothing_left" : removed;
  }
  const account = await usableAccount(deps.db, input.userId, row.accountId);
  if (account === "reconnect") return "reconnect";

  // H2a (B35): the fresh label read, capped and fail-closed. Nothing is changed before it passes.
  if (ids.length > MAX_RESTORE_CHECKS) {
    const present = await auditForAccount(deps.db, { ...ref, action: "thread.unarchive_check_failed", detail: { threadId: input.threadId, code: "too_many" } });
    return present ? "restore_too_large" : "account_gone";
  }
  // One token provider for the reads and the change: at most one refresh per click.
  const tokens = deps.tokenFor(account);
  const check = await checkArchivedLabels((signal) => deps.reader(taggedTokens(tokens), signal), ids);
  if (check.kind === "failed") {
    const present = await auditForAccount(deps.db, { ...ref, action: "thread.unarchive_check_failed", detail: { threadId: input.threadId, code: check.code } });
    if (!present) return "account_gone";
    return check.code === "reauth_required" ? "reconnect" : "restore_check_failed";
  }
  const kept = check.keep;
  if (kept.length === 0) {
    // Owner Q-A2: nothing left to put back, so it leaves the Dismissed list; Gmail isn't changed.
    const removed = await deleteArchivedRow(deps.db, ref);
    return removed === "restored" ? "restore_all_skipped" : removed;
  }

  const requested = check.skipped > 0 ? { threadId: input.threadId, messages: kept.length, skipped: check.skipped } : { threadId: input.threadId, messages: kept.length };
  const present = await auditForAccount(deps.db, { ...ref, action: "thread.unarchive_requested", detail: requested });
  if (!present) return "account_gone";

  const outcome = await callGmail(deps, tokens, kept, "unarchive");
  if (outcome.kind === "failed") {
    await auditForAccount(deps.db, { ...ref, action: "thread.unarchive_failed", detail: { threadId: input.threadId, code: outcome.code } });
    return outcome.code === "reauth_required" ? "reconnect" : "unarchive_failed";
  }
  if (outcome.kind === "unconfirmed") {
    await auditForAccount(deps.db, { ...ref, action: "thread.unarchive_unconfirmed", detail: { threadId: input.threadId, code: outcome.code } });
    return "unarchive_unconfirmed";
  }
  try {
    const recorded = await recordUnarchived(deps.db, { ...ref, ids: kept });
    if (recorded === "account_gone") return "unarchive_account_gone";
    if (recorded === "thread_gone") return "unarchive_thread_gone";
    return check.skipped > 0 ? "restored_partly" : "restored";
  } catch (err) {
    await auditRecordFailure(deps.db, ref, "thread.unarchive_record_failed", err);
    return "unarchive_unrecorded";
  }
}
