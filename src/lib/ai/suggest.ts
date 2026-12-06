import { and, eq, sql } from "drizzle-orm";
import type { Executor } from "@/db";
import { mailMessages, mailThreads, replySuggestions, type AiCall } from "@/db/schema";
import { aiCaps, type Caps } from "@/lib/ai-ledger/config";
import { ambiguousFailureCost } from "@/lib/ai-ledger/pricing";
import { auditCapReachedOnce, auditProviderErrorDeduped, emptyUsage, finishAiCall, SPEND_LIMIT_CODE, startAiCall, type AiUsage } from "@/lib/ai-ledger/ledger";
import { replyContext } from "@/lib/approvals/service";
import { assistantFor } from "@/lib/assistant/store";
import { audit } from "@/lib/audit";
import { auditForAccount, lockAccountForWrite } from "@/lib/db-locks";
import { usableSuggestions } from "@/lib/quick-replies/suggestion-rules";
import { threadForDraft } from "./draft";
import { SUGGEST_ASSISTANT_PROMPT_VERSION, SUGGEST_MODEL, SUGGEST_PROMPT_VERSION } from "./prompts";
import type { SuggestOutcome, SuggestProvider } from "./types";

/**
 * "Suggest replies" (QR2, plan B.6): only when the owner clicks. One Haiku 5.5 call over this one
 * thread returns up to three short replies, which are stored as the thread's latest set
 * (reply_suggestions) and shown as text. Nothing is proposed or sent here: a click on a suggestion
 * goes through proposeSuggestedReply (src/lib/approvals/service.ts) and the approval queue.
 *
 * Mirrors draftReply: single-flight and caps in startAiCall, the account-locked audit before the
 * call, the ambiguous-failure reserve, and one closing transaction that locks the account first.
 */

export const SUGGEST_TIMEOUT_MS = 30_000;

export type SuggestDeps = { db: Executor; provider: SuggestProvider | null; now?: () => Date; caps?: Caps; timeoutMs?: number };

export type SuggestCode =
  | "not_configured"
  | "not_found"
  | "capped"
  | "in_flight"
  | "refused"
  | "invalid"
  | "error"
  | "no_usable"
  | "stale"
  | "account_disconnected"
  | "assistant_unavailable";

export type SuggestResult = { ok: true; count: number } | { ok: false; code: SuggestCode };

const DISCONNECTED = "account_disconnected";
/** The ai_calls code and audit code when the model answered but nothing was usable. */
export const NO_USABLE_CODE = "no_usable_suggestions";
/** The ai_calls code and audit code when the thread or the answered message was deleted during the call. */
export const STALE_CODE = "stale";

export type FinishSuggestInput = {
  callId: string;
  userId: string;
  accountId: string;
  threadId: string;
  parentMessageId: string;
  status: Exclude<AiCall["status"], "pending">;
  errorCode: string | null;
  usage: AiUsage;
  /** Audits `ai.provider_error {purpose: "suggest", status}` (deduped) first, when set. */
  providerError?: string | null;
  /** The usable suggestions to store (status ok only). */
  suggestions?: string[] | null;
  /** Send-as-assistant: who the set is for (stored with it). Omitted: the owner. */
  sender?: "me" | "assistant";
};

type Closed = { accountLive: boolean; stale: boolean; costUsdMicros: number | null };

async function closeSuggestCall(tx: Executor, input: FinishSuggestInput, accountLive: boolean): Promise<Closed> {
  const accountId = accountLive ? input.accountId : null;
  if (input.providerError) await auditProviderErrorDeduped(tx, input.userId, accountId, "suggest", input.providerError);
  const toStore = accountLive && input.status === "ok" && input.suggestions && input.suggestions.length > 0 ? input.suggestions : null;
  let stale = false;
  if (toStore) {
    // Lock order: account (above), thread, message, then the reply_suggestions row. A concurrent
    // deleteStoredMessage locks the message first and then cascades to the suggestions row, so
    // locking the message before touching reply_suggestions can't cross it. Gone: stale, no row.
    const [thread] = await tx
      .select({ id: mailThreads.id })
      .from(mailThreads)
      .where(and(eq(mailThreads.id, input.threadId), eq(mailThreads.userId, input.userId)))
      .for("key share");
    const [message] = thread
      ? await tx
          .select({ id: mailMessages.id })
          .from(mailMessages)
          .where(and(eq(mailMessages.id, input.parentMessageId), eq(mailMessages.threadId, input.threadId), eq(mailMessages.userId, input.userId)))
          .for("key share")
      : [];
    if (!thread || !message) {
      stale = true;
    } else {
      const now = new Date();
      const sender = input.sender === "assistant" ? "assistant" : "me";
      const promptVersion = sender === "assistant" ? SUGGEST_ASSISTANT_PROMPT_VERSION : SUGGEST_PROMPT_VERSION;
      // Only the latest set per thread (owner Q10): a new set replaces the old one, under a fresh id,
      // so a "Use this reply" form rendered for the old set gets suggestion_gone instead of picking
      // a text from the new set the owner never saw (QR2 round 2, D1).
      await tx
        .insert(replySuggestions)
        .values({
          userId: input.userId,
          accountId: input.accountId,
          threadId: input.threadId,
          parentMessageId: input.parentMessageId,
          suggestions: toStore,
          model: input.usage.model || SUGGEST_MODEL,
          promptVersion,
          sender,
          createdAt: now,
        })
        .onConflictDoUpdate({
          target: replySuggestions.threadId,
          set: {
            id: sql`gen_random_uuid()`,
            userId: input.userId,
            accountId: input.accountId,
            parentMessageId: input.parentMessageId,
            suggestions: toStore,
            model: input.usage.model || SUGGEST_MODEL,
            promptVersion,
            sender,
            createdAt: now,
          },
        });
    }
  }
  const errorCode = !accountLive && input.status === "ok" ? DISCONNECTED : stale ? STALE_CODE : input.errorCode;
  const call = await finishAiCall(tx, input.callId, { status: input.status, errorCode, usage: input.usage });
  const ready = !!toStore && !stale;
  await audit(
    ready
      ? {
          userId: input.userId,
          accountId,
          action: "ai.suggest_ready",
          detail: { threadId: input.threadId, count: toStore.length, model: input.usage.model || SUGGEST_MODEL, costUsdMicros: call.costUsdMicros },
        }
      : {
          userId: input.userId,
          accountId,
          action: "ai.suggest_failed",
          detail: { code: !accountLive ? DISCONNECTED : stale ? STALE_CODE : (input.errorCode ?? input.status) },
        },
    tx,
  );
  return { accountLive, stale, costUsdMicros: call.costUsdMicros };
}

/**
 * Finishes a started suggest call in one transaction that locks the account first (as
 * finishDraftCall): stores the set for an ok outcome (if the thread and the answered message still
 * exist), records the usage (real, or the reserve), and writes the closing audit. If the account was
 * disconnected meanwhile, the row is still finished, nothing is stored, and the audits carry a null
 * account id.
 */
export async function finishSuggestCall(ex: Executor, input: FinishSuggestInput): Promise<Closed> {
  return ex.transaction(async (tx) => {
    if (!(await lockAccountForWrite(tx, input.accountId))) return closeSuggestCall(tx, input, false);
    return closeSuggestCall(tx, input, true);
  });
}

export async function suggestReplies(deps: SuggestDeps, input: { userId: string; threadId: string; sendAs?: "me" | "assistant" }): Promise<SuggestResult> {
  const now = (deps.now ?? (() => new Date()))();
  if (!deps.provider) return { ok: false, code: "not_configured" };
  // No parent id: the newest visible message (not in Trash or Spam), as the page shows it.
  const ctx = await replyContext(deps.db, input.userId, input.threadId);
  if (!ctx) return { ok: false, code: "not_found" };
  const accountId = ctx.account.id;
  // Send-as-assistant (plan §4.6): as for drafts, refused before any ai_calls row or model call.
  const assistant = input.sendAs === "assistant" ? await assistantFor(deps.db, input.userId, accountId) : null;
  if (input.sendAs === "assistant" && !assistant) return { ok: false, code: "assistant_unavailable" };

  const start = await startAiCall(deps.db, {
    purpose: "suggest",
    userId: input.userId,
    accountId,
    threadId: input.threadId,
    provider: deps.provider.id,
    model: SUGGEST_MODEL,
    now,
    caps: deps.caps ?? aiCaps(),
  });
  if (start.kind === "not_found") return { ok: false, code: "account_disconnected" };
  if (start.kind === "in_flight") return { ok: false, code: "in_flight" };
  if (start.kind === "capped") {
    await auditCapReachedOnce(deps.db, input.userId, "suggest", start.cap, now);
    return { ok: false, code: "capped" };
  }
  const base = {
    callId: start.callId,
    userId: input.userId,
    accountId,
    threadId: input.threadId,
    parentMessageId: ctx.parent.id,
    ...(assistant ? { sender: "assistant" as const } : {}),
  };

  const requested = { threadId: input.threadId, ...(assistant ? { sender: "assistant" } : {}) };
  if (!(await auditForAccount(deps.db, { userId: input.userId, accountId, action: "ai.suggest_requested", detail: requested }))) {
    // Gone before the model call: none is made, so the row is finished at $0.
    await finishSuggestCall(deps.db, { ...base, status: "error", errorCode: DISCONNECTED, usage: emptyUsage(deps.provider.id, SUGGEST_MODEL) });
    return { ok: false, code: "account_disconnected" };
  }

  let out: SuggestOutcome;
  try {
    const messages = await threadForDraft(deps.db, input.userId, input.threadId);
    out = await deps.provider.suggest({ messages, ...(assistant ? { voice: assistant.voice } : {}) }, AbortSignal.timeout(deps.timeoutMs ?? SUGGEST_TIMEOUT_MS));
  } catch {
    out = { status: "error", suggestions: null, errorCode: "unexpected", usage: emptyUsage(deps.provider.id, SUGGEST_MODEL) };
  }
  // The gate applies the rules itself, whatever the provider did.
  const usable = out.status === "ok" ? usableSuggestions(out.suggestions ?? []) : [];
  if (out.status === "ok" && usable.length === 0) out = { ...out, status: "invalid", suggestions: null, errorCode: NO_USABLE_CODE };

  if (out.status !== "ok") {
    // A timeout, abort, network or 5xx error may still have been billed: record the reserve.
    const reserved = ambiguousFailureCost("suggest", out.status, out.errorCode);
    const usage = reserved !== null ? { ...out.usage, costUsdMicros: reserved } : out.usage;
    const closed = await finishSuggestCall(deps.db, {
      ...base,
      status: out.status,
      errorCode: out.errorCode,
      usage,
      providerError: out.status === "error" ? (out.errorCode ?? "error") : null,
    });
    if (out.errorCode === SPEND_LIMIT_CODE) await auditCapReachedOnce(deps.db, input.userId, "suggest", "spend_limit", now);
    if (!closed.accountLive) return { ok: false, code: "account_disconnected" };
    return { ok: false, code: out.errorCode === NO_USABLE_CODE ? "no_usable" : out.status };
  }

  const closed = await finishSuggestCall(deps.db, { ...base, status: "ok", errorCode: null, usage: out.usage, suggestions: usable });
  if (!closed.accountLive) return { ok: false, code: "account_disconnected" };
  if (closed.stale) return { ok: false, code: "stale" };
  return { ok: true, count: usable.length };
}
