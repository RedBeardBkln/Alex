import { and, eq } from "drizzle-orm";
import type { z } from "zod";
import type { Executor } from "@/db";
import { approvalItems, connectedAccounts, mailThreads, type ApprovalItem, type ConnectedAccount } from "@/db/schema";
import type { AliasCheck } from "@/lib/assistant/check";
import { recordAliasCheck } from "@/lib/assistant/service";
import { assistantFor, matchesSender } from "@/lib/assistant/store";
import { buildMessage, ComposeError, toRaw } from "@/lib/gmail/compose";
import type { SendOutcome } from "@/lib/gmail/send";
import { contentHash, emailSendPayload, outgoingBody } from "./payload";
import { approveItem, claimItem, EMAIL_SEND, recordOutcome, type ApproveResult, type ExecutionOutcome } from "./service";

/**
 * The executor (plan §5.2–5.3): the only path from an approval to a Gmail send.
 *
 * `executeClaimed` acts only on a row that is `executing` with the caller's execution_id, which
 * only `claimItem` (approved -> executing, one winner) hands out. It re-checks the approved hash,
 * then builds the RFC 2822 bytes only from approved_payload, the account and message_id_header,
 * and calls the kind's sender once. An ambiguous outcome is recorded as `unknown` and never retried.
 */

export type Sender = (account: ConnectedAccount, req: { raw: string; threadId: string | null }) => Promise<SendOutcome>;

export type ExecutorDeps = {
  db: Executor;
  /** Sends through Gmail messages.send (src/lib/gmail/send.ts); tests pass a fake. */
  send: Sender;
  /**
   * Send-as-assistant (owner Q3 a): the live check of the alias right before an assistant send
   * (production: liveAliasCheck, one settings.sendAs.get; tests pass a fake). Without it an
   * assistant item fails closed (sender_check_failed) and nothing is sent.
   */
  checkSendAs?: (account: ConnectedAccount, alias: string) => Promise<AliasCheck>;
  now?: () => Date;
};

type KindExecutor = (deps: ExecutorDeps, item: ApprovalItem) => Promise<ExecutionOutcome>;

/** A kind's registry entry: the schema its payload must match, and its executor. */
export type KindDefinition = { schema: z.ZodType; execute: KindExecutor };

/** The kind registry (plan §4): one entry per approval_kind value; a new kind is a new entry. */
export const KINDS: Record<ApprovalItem["kind"], KindDefinition> = {
  [EMAIL_SEND]: { schema: emailSendPayload, execute: executeEmailSend },
};

async function executeEmailSend(deps: ExecutorDeps, item: ApprovalItem): Promise<ExecutionOutcome> {
  const parsed = emailSendPayload.safeParse(item.approvedPayload);
  if (!parsed.success || !item.approvedHash || contentHash(item.kind, item.accountId, item.approvedPayload) !== item.approvedHash) {
    return { kind: "failed", code: "hash_mismatch", status: null };
  }
  if (!item.accountId || !item.messageIdHeader) return { kind: "failed", code: "stale_account", status: null };
  const [account] = await deps.db
    .select()
    .from(connectedAccounts)
    .where(and(eq(connectedAccounts.id, item.accountId), eq(connectedAccounts.userId, item.userId)))
    .limit(1);
  if (!account || account.provider !== "google") return { kind: "failed", code: "stale_account", status: null };
  if (account.status !== "active") return { kind: "failed", code: "reauth_required", status: null };
  if (parsed.data.threading === null) {
    // Phase 2d: a new message is never linked to a thread or a parent (also a DB check constraint).
    if (item.threadId !== null || item.parentMessageId !== null) return { kind: "failed", code: "stale_account", status: null };
  } else {
    // A reply's sending account is always its thread's account.
    if (!item.threadId) return { kind: "failed", code: "stale_account", status: null };
    const [thread] = await deps.db.select({ accountId: mailThreads.accountId }).from(mailThreads).where(eq(mailThreads.id, item.threadId)).limit(1);
    if (!thread || thread.accountId !== account.id) return { kind: "failed", code: "stale_account", status: null };
  }

  const p = parsed.data;
  if (p.sender) {
    const refused = await assistantSendRefused(deps, item, account, p.sender.address);
    if (refused) return refused;
  }
  let raw: string;
  try {
    raw = toRaw(
      buildMessage({
        // Send-as-assistant: the alias and the assistant's name from the approved snapshot only.
        from: p.sender ? p.sender.address : account.email,
        fromName: p.sender ? p.sender.name : null,
        to: p.to,
        cc: p.cc,
        subject: p.subject,
        bodyText: outgoingBody(p),
        messageId: item.messageIdHeader,
        inReplyTo: p.threading?.inReplyTo ?? null,
        references: p.threading?.references ?? [],
        date: (deps.now ?? (() => new Date()))(),
      }),
    );
  } catch (err) {
    return { kind: "failed", code: err instanceof ComposeError ? `compose_${err.code}` : "compose", status: null };
  }
  return deps.send(account, { raw, threadId: p.threading?.gmailThreadId ?? null });
}

/**
 * Send-as-assistant (plan §4.4): before any send of an assistant item. (1) The database: the
 * account's assistant must be available and still on the payload's alias, else `sender_unavailable`.
 * (2) Gmail, live (owner Q3 a): only `verified` continues. A definite negative records the new state
 * (which turns the assistant off) and gives `sender_unavailable`; a failed request (or no checker)
 * gives `sender_check_failed` and changes nothing. All of these are definite "not sent" outcomes,
 * returned before the one send request. Returns null when the send may go ahead.
 */
async function assistantSendRefused(deps: ExecutorDeps, item: ApprovalItem, account: ConnectedAccount, alias: string): Promise<ExecutionOutcome | null> {
  if (!matchesSender(await assistantFor(deps.db, item.userId, account.id), alias)) return { kind: "failed", code: "sender_unavailable", status: null };
  let check: AliasCheck;
  try {
    check = deps.checkSendAs ? await deps.checkSendAs(account, alias) : { ok: false, code: "no_checker" };
  } catch {
    check = { ok: false, code: "error" };
  }
  if (!check.ok) return { kind: "failed", code: "sender_check_failed", status: null };
  if (check.state === "verified") return null;
  try {
    await recordAliasCheck(deps.db, { userId: item.userId, accountId: account.id, alias, check, now: (deps.now ?? (() => new Date()))() });
  } catch (err) {
    // The item still fails as not sent; the identity is re-checked at the next save, check or send.
    console.error("assistant check record failed", { accountId: account.id, error: err instanceof Error ? err.name : "unknown" });
  }
  return { kind: "failed", code: "sender_unavailable", status: null };
}

/**
 * Runs the claimed execution. Returns null, and sends nothing, unless the row is `executing` with
 * this execution_id.
 */
export async function executeClaimed(deps: ExecutorDeps, itemId: string, executionId: string): Promise<ExecutionOutcome | null> {
  const [item] = await deps.db
    .select()
    .from(approvalItems)
    .where(and(eq(approvalItems.id, itemId), eq(approvalItems.executionId, executionId), eq(approvalItems.status, "executing")))
    .limit(1);
  if (!item) return null;
  let outcome: ExecutionOutcome;
  try {
    outcome = await KINDS[item.kind].execute(deps, item);
  } catch {
    // Something failed around the send itself: it may have happened.
    outcome = { kind: "unknown", code: "executor_error", status: null };
  }
  await recordOutcome(deps.db, item, executionId, outcome);
  return outcome;
}

export type ApproveAndSendResult =
  | { kind: "approval"; result: Exclude<ApproveResult, { kind: "approved" } | { kind: "already_approved" }> }
  /** Approved, but another caller holds (or held) the execution. */
  | { kind: "not_claimed" }
  | { kind: "executed"; outcome: ExecutionOutcome };

/**
 * The approve button: approve exactly the displayed revision and hash, claim, execute. A replay,
 * double click or parallel tab either finds the item changed (stale) or loses the claim, so the
 * message is sent at most once.
 */
export async function approveAndSend(
  deps: ExecutorDeps,
  input: Parameters<typeof approveItem>[1],
): Promise<ApproveAndSendResult> {
  const approval = await approveItem(deps.db, input);
  if (approval.kind !== "approved" && approval.kind !== "already_approved") return { kind: "approval", result: approval };
  const claim = await claimItem(deps.db, input.userId, input.itemId);
  if (!claim) return { kind: "not_claimed" };
  const outcome = await executeClaimed(deps, input.itemId, claim.executionId);
  return outcome ? { kind: "executed", outcome } : { kind: "not_claimed" };
}
