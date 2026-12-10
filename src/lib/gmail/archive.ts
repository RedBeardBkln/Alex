import { ReauthRequiredError } from "@/lib/accounts";
import { googleRequest, type FetchLike, type TokenProvider } from "@/lib/google-api";
import { GMAIL_BASE, GMAIL_ID_PATTERN } from "./client";

/**
 * The only Gmail label change in Alex (inbox-dismiss-archive, plan §4.2): users.messages.batchModify,
 * removing or adding the INBOX label only. Called only by src/lib/inbox/archive.ts, which is called
 * only by the owner's Archive, Undo and Restore Server Actions (src/app/(app)/inbox/actions.ts).
 * Not part of GmailClient, so the sync engine, its pacing and the test fake can't reach it.
 *
 * Reference (developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/batchModify,
 * read 2026-12-04): `POST https://gmail.googleapis.com/gmail/v1/users/{userId}/messages/batchModify`
 * with `{ids[] (up to 1000), addLabelIds[], removeLabelIds[]}`; "If successful, the response body is
 * empty." gmail.modify is one of the accepted scopes. Not documented: whether the call is atomic, and
 * what it does with an id that no longer exists.
 */

export type LabelOutcome =
  | { kind: "ok" }
  /** Definitely not applied (Gmail refused it, or no request was made). */
  | { kind: "failed"; code: string }
  /** May or may not have been applied (429, 5xx, timeout, network). Safe to try again. */
  | { kind: "unconfirmed"; code: string };

export type InboxLabelChange = "archive" | "unarchive";

/** batchModify's documented limit on `ids`. */
export const MAX_LABEL_CHANGE_IDS = 1000;

/** Per-request timeout. The request runs inside the owner's Server Action. */
export const LABEL_CHANGE_TIMEOUT_MS = 15_000;

const INBOX = "INBOX";

/** 1 to 1,000 distinct ids, each in Gmail's id charset and at most 256 characters. */
export function validLabelChangeIds(ids: readonly string[]): boolean {
  if (ids.length < 1 || ids.length > MAX_LABEL_CHANGE_IDS) return false;
  if (new Set(ids).size !== ids.length) return false;
  return ids.every((id) => typeof id === "string" && id.length <= 256 && GMAIL_ID_PATTERN.test(id));
}

const tokenCode = (err: unknown) => (err instanceof ReauthRequiredError ? "reauth_required" : "token_unavailable");

/**
 * Archives (removes INBOX from) or unarchives (adds INBOX to) exactly `ids`. Never throws: every
 * outcome is classified.
 * - Invalid ids: `failed: invalid_ids`, no request.
 * - The token is fetched before any request; a token failure means nothing was changed.
 * - 2xx: `ok`. 400, 403, 404: `failed: gmail_<status>`. 401: one retry with a forced token refresh
 *   (safe: unlike a send, a label change is idempotent); a second 401 is `failed: gmail_401`.
 * - 429, 5xx, any other status, a timeout or a network error: `unconfirmed`.
 */
export async function modifyInboxLabel(
  getToken: TokenProvider,
  req: { ids: string[]; change: InboxLabelChange },
  fetchImpl: FetchLike = fetch,
): Promise<LabelOutcome> {
  if (!validLabelChangeIds(req.ids)) return { kind: "failed", code: "invalid_ids" };
  const ids = [...req.ids];
  const body = req.change === "archive" ? { ids, removeLabelIds: [INBOX] } : { ids, addLabelIds: [INBOX] };

  let token: string;
  try {
    token = await getToken();
  } catch (err) {
    return { kind: "failed", code: tokenCode(err) };
  }

  for (let attempt = 0; ; attempt++) {
    let status: number;
    try {
      status = (await googleRequest(`${GMAIL_BASE}/messages/batchModify`, token, { method: "POST", json: body, timeoutMs: LABEL_CHANGE_TIMEOUT_MS }, fetchImpl)).status;
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      return { kind: "unconfirmed", code: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network" };
    }
    if (status >= 200 && status < 300) return { kind: "ok" };
    if (status === 401 && attempt === 0) {
      try {
        token = await getToken({ forceRefresh: true, rejected: token });
      } catch (err) {
        return { kind: "failed", code: tokenCode(err) };
      }
      continue;
    }
    if (status === 400 || status === 401 || status === 403 || status === 404) return { kind: "failed", code: `gmail_${status}` };
    return { kind: "unconfirmed", code: status >= 500 ? "gmail_5xx" : `gmail_${status}` };
  }
}
