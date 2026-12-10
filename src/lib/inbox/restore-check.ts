import { ReauthRequiredError } from "@/lib/accounts";
import type { FetchLike, TokenProvider } from "@/lib/google-api";
import { GmailApiError, GmailShapeError, type GmailClient } from "@/lib/gmail/client";

/**
 * H2a (B35, owner Q5 option b): before Undo or Restore puts INBOX back, ask Gmail fresh where each
 * stored archived message is now. Read-only: users.messages.get with format=minimal (id and labels
 * only, 20 quota units each), through GmailClient.getMessageMinimal and nothing else. This module
 * makes no label change and doesn't name the label-change modules; src/lib/inbox/archive.ts calls
 * it and decides what to do with the result.
 *
 * Bounds (plan v1.1 A.2, owner Q-A1): at most MAX_RESTORE_CHECKS reads per click (the caller refuses
 * more before reading), at most RESTORE_CHECK_CONCURRENCY in flight, and RESTORE_CHECK_DEADLINE_MS
 * for the whole read phase. The first failure (or the deadline) aborts every read still running,
 * through the AbortSignal given to the reader, and nothing is changed: fail closed.
 */

/** Reads per Undo/Restore (owner Q-A1). More stored archived ids than this: refused, nothing read. */
export const MAX_RESTORE_CHECKS = 100;
/** Reads in flight at once (Gmail's per-user concurrent limit is shared with sync and undocumented). */
export const RESTORE_CHECK_CONCURRENCY = 5;
/** Deadline for the whole read phase, in ms. */
export const RESTORE_CHECK_DEADLINE_MS = 20_000;
/** After an abort, how long to wait for reads still running to settle before returning, in ms. */
const ABORT_SETTLE_MS = 1_000;

/** The one Gmail call the restore path may make before the label change. */
export type RestoreReader = Pick<GmailClient, "getMessageMinimal">;

/**
 * Content-free failure codes (plan v1.1 A.4). Never a Gmail `reason` or message. `reauth_required`
 * and `token_unavailable` come from the token provider, not from Gmail.
 */
export type RestoreCheckCode =
  | "gmail_401"
  | "gmail_403"
  | "gmail_429"
  | "gmail_5xx"
  | `gmail_${number}`
  | "timeout"
  | "network"
  | "shape"
  | "reauth_required"
  | "token_unavailable";

export type RestoreCheck =
  /** `keep`: the ids whose fresh labels have neither TRASH nor SPAM, in the given order. `skipped`: how many were left out (Trash, Spam or 404). */
  | { kind: "ok"; keep: string[]; skipped: number }
  | { kind: "failed"; code: RestoreCheckCode };

/** A token failure seen by a read, tagged so it isn't mistaken for a network error. */
export class RestoreTokenError extends Error {
  constructor(public readonly code: "reauth_required" | "token_unavailable") {
    super(`token ${code}`);
    this.name = "RestoreTokenError";
  }
}

/** Wraps a token provider so its failures reach the classifier as RestoreTokenError. The cache is shared. */
export function taggedTokens(getToken: TokenProvider): TokenProvider {
  return async (opts) => {
    try {
      return await getToken(opts);
    } catch (err) {
      throw new RestoreTokenError(err instanceof ReauthRequiredError ? "reauth_required" : "token_unavailable");
    }
  };
}

/**
 * A fetch whose requests are also aborted by `signal` (the deadline or the first failure), on top of
 * the per-request timeout googleRequest sets. The global fetch is looked up at call time.
 */
export function fetchWithSignal(signal: AbortSignal): FetchLike {
  return (input, init) => fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
}

type ReadOutcome = { kind: "keep" } | { kind: "skip" } | { kind: "fail"; code: RestoreCheckCode };

const SKIP_LABELS = ["TRASH", "SPAM"];

/** Classifies one read's error (plan v1.1 A.4). A 404 means the message no longer exists: skipped. */
export function classifyReadError(err: unknown): ReadOutcome {
  if (err instanceof RestoreTokenError) return { kind: "fail", code: err.code };
  if (err instanceof ReauthRequiredError) return { kind: "fail", code: "reauth_required" };
  if (err instanceof GmailApiError) {
    if (err.status === 404) return { kind: "skip" };
    if (err.status === 401 || err.status === 403 || err.status === 429) return { kind: "fail", code: `gmail_${err.status}` };
    if (err.status >= 500) return { kind: "fail", code: "gmail_5xx" };
    return { kind: "fail", code: `gmail_${err.status}` };
  }
  if (err instanceof GmailShapeError) return { kind: "fail", code: "shape" };
  const name = err instanceof Error ? err.name : "";
  if (name === "TimeoutError" || name === "AbortError") return { kind: "fail", code: "timeout" };
  return { kind: "fail", code: "network" };
}

/** Thrown into a read's race when the phase was aborted (deadline or an earlier failure). */
const ABORTED = Symbol("aborted");

/**
 * Reads the fresh labels of `ids` (already capped by the caller) and returns the ids to put back.
 * `open` builds the reader for the phase's AbortSignal, so the deadline and the first failure abort
 * the requests themselves, not only the wait. Returns only after every read has settled or the
 * short settle grace after an abort has passed.
 */
export async function checkArchivedLabels(
  open: (signal: AbortSignal) => RestoreReader,
  ids: readonly string[],
  opts: { concurrency?: number; deadlineMs?: number } = {},
): Promise<RestoreCheck> {
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? RESTORE_CHECK_CONCURRENCY, RESTORE_CHECK_CONCURRENCY));
  const deadlineMs = opts.deadlineMs ?? RESTORE_CHECK_DEADLINE_MS;
  const controller = new AbortController();
  const reader = open(controller.signal);
  // A holder object: the workers set it from inside closures.
  const state: { failure: RestoreCheckCode | null } = { failure: null };
  const fail = (code: RestoreCheckCode) => {
    if (state.failure === null) state.failure = code;
    controller.abort();
  };
  const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(ABORTED), { once: true }));
  aborted.catch(() => {});
  const timer = setTimeout(() => fail("timeout"), deadlineMs);

  const kept = new Set<string>();
  let skipped = 0;
  const running = new Set<Promise<unknown>>();
  let next = 0;

  const readOne = async (id: string): Promise<ReadOutcome> => {
    const read = Promise.resolve().then(() => reader.getMessageMinimal(id));
    running.add(read);
    // Settled reads leave the set; a late rejection after an abort is swallowed here.
    read.then(
      () => running.delete(read),
      () => running.delete(read),
    );
    try {
      const message = await Promise.race([read, aborted]);
      const labels = message.labelIds ?? [];
      return labels.some((l) => SKIP_LABELS.includes(l)) ? { kind: "skip" } : { kind: "keep" };
    } catch (err) {
      if (err === ABORTED) return { kind: "fail", code: state.failure ?? "timeout" };
      return classifyReadError(err);
    }
  };

  const worker = async () => {
    while (state.failure === null && next < ids.length) {
      const id = ids[next++]!;
      const outcome = await readOne(id);
      if (state.failure !== null) return;
      if (outcome.kind === "keep") kept.add(id);
      else if (outcome.kind === "skip") skipped += 1;
      else fail(outcome.code);
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
  } finally {
    clearTimeout(timer);
  }
  const failure = state.failure;
  if (failure !== null) {
    // Give the aborted requests a moment to settle, so none is still running after this returns.
    if (running.size > 0) {
      let grace: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.allSettled([...running]), new Promise((resolve) => (grace = setTimeout(resolve, ABORT_SETTLE_MS)))]);
      clearTimeout(grace);
    }
    return { kind: "failed", code: failure };
  }
  return { kind: "ok", keep: ids.filter((id) => kept.has(id)), skipped };
}
