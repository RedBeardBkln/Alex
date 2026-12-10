import { db } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { getAccessToken } from "@/lib/accounts";
import { env } from "@/lib/env";
import { googleClient } from "@/lib/google";

/** Access token for a connected Google account, refreshed if needed. */
export async function googleAccessToken(account: ConnectedAccount): Promise<string> {
  return getAccessToken(db(), account, env().ALEX_ENCRYPTION_KEY, async (refreshToken) => {
    const tokens = await googleClient("connect").refreshAccessToken(refreshToken);
    return { accessToken: tokens.accessToken(), accessTokenExpiresAt: tokens.accessTokenExpiresAt() };
  });
}

/**
 * `forceRefresh` asks for a token refreshed at Google even if it looks unexpired (after a 401).
 * `rejected` is the token that got the 401: if the provider already holds a different one (another
 * caller refreshed meanwhile), that one is returned instead of refreshing again.
 */
export type TokenProvider = (opts?: { forceRefresh?: boolean; rejected?: string }) => Promise<string>;

/**
 * Access-token source for a run of API calls on one account (a sync run, a send, one Undo/Restore
 * click). The token is cached in memory. Single-flight (H2a, plan v1.1 A.3): concurrent callers
 * share one in-flight token fetch, so parallel requests with an expired token cause one refresh,
 * and parallel 401s on the same token cause one forced refresh. A later 401 on a newer token still
 * forces a new refresh. A rejected refresh token marks the account `reauth_required` and throws
 * ReauthRequiredError (to every caller sharing that fetch).
 */
export function googleTokenProvider(account: ConnectedAccount): TokenProvider {
  let cached: string | null = null;
  let inflight: { forced: boolean; promise: Promise<string> } | null = null;

  const start = (forced: boolean): Promise<string> => {
    const entry: { forced: boolean; promise: Promise<string> } = { forced, promise: Promise.resolve("") };
    entry.promise = (async () => {
      try {
        const token = await googleAccessToken(forced ? { ...account, accessTokenExpiresAt: null } : account);
        cached = token;
        return token;
      } finally {
        if (inflight === entry) inflight = null;
      }
    })();
    inflight = entry;
    return entry.promise;
  };

  return async (opts = {}) => {
    if (!opts.forceRefresh) {
      if (cached) return cached;
      return inflight ? inflight.promise : start(false);
    }
    for (;;) {
      if (inflight?.forced) return inflight.promise;
      if (inflight) {
        // A plain fetch is running; its token may already be newer than the rejected one.
        await inflight.promise.catch(() => undefined);
        continue;
      }
      if (opts.rejected !== undefined && cached !== null && cached !== opts.rejected) return cached;
      return start(true);
    }
  };
}

/** Default timeout of one Google API request, in ms. */
export const GOOGLE_REQUEST_TIMEOUT_MS = 30_000;

export type GoogleResponse = { status: number; ok: boolean; body: unknown };

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Status-aware Google API call. Never throws on an HTTP error: callers decide what each status
 * means. The parsed JSON body (or null) is returned as-is; validate it before use.
 */
export async function googleRequest(
  url: string,
  accessToken: string,
  init: { method?: "GET" | "POST"; json?: unknown; timeoutMs?: number } = {},
  fetchImpl: FetchLike = fetch,
): Promise<GoogleResponse> {
  const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}` };
  if (init.json !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetchImpl(url, {
    method: init.method ?? "GET",
    headers,
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
    cache: "no-store",
    signal: AbortSignal.timeout(init.timeoutMs ?? GOOGLE_REQUEST_TIMEOUT_MS),
  });
  const text = await res.text().catch(() => "");
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: res.status, ok: res.ok, body };
}

async function getJson<T>(url: string, accessToken: string): Promise<T> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store" });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${new URL(url).host} returned ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
  }
  return (await res.json()) as T;
}

export type ConnectionCheck = { gmailMessagesTotal: number; calendars: number };

/** Read-only check that the stored tokens work for Gmail and Calendar. */
export async function checkGoogleConnection(account: ConnectedAccount): Promise<ConnectionCheck> {
  const token = await googleAccessToken(account);
  const [profile, calendars] = await Promise.all([
    getJson<{ messagesTotal: number }>("https://gmail.googleapis.com/gmail/v1/users/me/profile", token),
    getJson<{ items?: unknown[] }>("https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=250", token),
  ]);
  return { gmailMessagesTotal: profile.messagesTotal, calendars: calendars.items?.length ?? 0 };
}
