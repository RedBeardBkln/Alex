import { beforeEach, describe, expect, it, vi } from "vitest";
import "./setup-env";
import { ReauthRequiredError } from "@/lib/accounts";

// inbox-dismiss-archive (coder), plan §10.1: the Gmail label change with a fake fetch (exact request,
// every outcome branch, the 401 retry, refused ids with no request), and the three Server Actions
// with next/*, the session and the inbox services mocked (guard first, field parsing, allowlisted
// notice keys and redirect targets, nothing echoed).

const state = vi.hoisted(() => ({
  origin: "https://alex.example.com" as string | null,
  user: { id: "00000000-0000-4000-8000-0000000000aa", email: "owner@example.com" } as { id: string; email: string } | null,
  calls: [] as { fn: string; args: unknown[] }[],
  results: {} as Record<string, unknown>,
  requests: [] as { url: string; timeoutMs: number | undefined; method: string | undefined; json: unknown }[],
}));

class Redirect extends Error {
  constructor(public readonly url: string) {
    super(`redirect ${url}`);
  }
}

vi.mock("next/headers", () => ({ headers: async () => new Headers(state.origin === null ? {} : { origin: state.origin }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirect(url);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/session", () => ({
  requireUser: async () => {
    if (!state.user) throw new Redirect("/login");
    return state.user;
  },
}));
vi.mock("@/db", async (orig) => ({
  ...(await orig<object>()),
  db: () => ({ fake: "db" }),
}));
vi.mock("@/lib/google-api", async (orig) => {
  const real = await orig<typeof import("@/lib/google-api")>();
  return {
    ...real,
    googleRequest: (url: string, token: string, init: { method?: string; json?: unknown; timeoutMs?: number }, fetchImpl: typeof fetch) => {
      state.requests.push({ url, timeoutMs: init.timeoutMs, method: init.method, json: init.json });
      return real.googleRequest(url, token, init as Parameters<typeof real.googleRequest>[2], fetchImpl);
    },
  };
});
vi.mock("@/lib/inbox/dismissals", async (orig) => {
  const real = await orig<typeof import("@/lib/inbox/dismissals")>();
  const fn = (name: string) => async (...args: unknown[]) => {
    state.calls.push({ fn: name, args: args.slice(1) });
    return state.results[name];
  };
  return { ...real, dismissThread: fn("dismissThread"), restoreDismissed: fn("restoreDismissed"), dismissalRow: fn("dismissalRow") };
});
vi.mock("@/lib/inbox/archive", async (orig) => {
  const real = await orig<typeof import("@/lib/inbox/archive")>();
  const fn = (name: string) => async (...args: unknown[]) => {
    state.calls.push({ fn: name, args: args.slice(1) });
    return state.results[name];
  };
  return { ...real, archiveThread: fn("archiveThread"), unarchiveThread: fn("unarchiveThread") };
});

import { modifyInboxLabel, validLabelChangeIds } from "@/lib/gmail/archive";
import { archiveThreadAction, dismissThreadAction, restoreThreadAction } from "@/app/(app)/inbox/actions";
import { DISMISS_NOTICES } from "@/app/(app)/inbox/dismiss-notices";

const URL_BATCH = "https://gmail.googleapis.com/gmail/v1/users/me/messages/batchModify";

describe("modifyInboxLabel (plan §4.2, §10.1)", () => {
  beforeEach(() => {
    state.requests = [];
  });

  function fakeFetch(statuses: (number | Error)[]) {
    const seen: { url: string; init: RequestInit }[] = [];
    const f = async (url: string, init?: RequestInit) => {
      seen.push({ url, init: init! });
      const next = statuses[seen.length - 1];
      if (next === undefined) throw new Error("unexpected extra request");
      if (next instanceof Error) throw next;
      return new Response(next === 204 ? null : "", { status: next });
    };
    return { f, seen };
  }
  function tokens(...values: (string | Error)[]) {
    const calls: ({ forceRefresh?: boolean } | undefined)[] = [];
    const get = async (opts?: { forceRefresh?: boolean }) => {
      calls.push(opts);
      const v = values[calls.length - 1] ?? values[values.length - 1]!;
      if (v instanceof Error) throw v;
      return v;
    };
    return { get, calls };
  }

  it("archive: exactly one POST to messages/batchModify removing only INBOX, 15 s timeout; empty 2xx body is ok", async () => {
    for (const status of [200, 204]) {
      state.requests = [];
      const { f, seen } = fakeFetch([status]);
      const t = tokens("tok");
      expect(await modifyInboxLabel(t.get, { ids: ["a1", "b2"], change: "archive" }, f)).toEqual({ kind: "ok" });
      expect(seen).toHaveLength(1);
      expect(seen[0]!.url).toBe(URL_BATCH);
      expect(seen[0]!.init.method).toBe("POST");
      expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ ids: ["a1", "b2"], removeLabelIds: ["INBOX"] });
      expect((seen[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
      expect(state.requests).toEqual([{ url: URL_BATCH, timeoutMs: 15_000, method: "POST", json: { ids: ["a1", "b2"], removeLabelIds: ["INBOX"] } }]);
      expect(t.calls).toEqual([undefined]);
    }
  });

  it("unarchive: adds only INBOX", async () => {
    const { f, seen } = fakeFetch([200]);
    expect(await modifyInboxLabel(tokens("tok").get, { ids: ["a1"], change: "unarchive" }, f)).toEqual({ kind: "ok" });
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ ids: ["a1"], addLabelIds: ["INBOX"] });
  });

  it("400, 403, 404 are failed; 429, 500, 503 and other statuses are unconfirmed; one request each", async () => {
    const cases: [number, string, string][] = [
      [400, "failed", "gmail_400"],
      [403, "failed", "gmail_403"],
      [404, "failed", "gmail_404"],
      [429, "unconfirmed", "gmail_429"],
      [500, "unconfirmed", "gmail_5xx"],
      [503, "unconfirmed", "gmail_5xx"],
      [409, "unconfirmed", "gmail_409"],
    ];
    for (const [status, kind, code] of cases) {
      const { f, seen } = fakeFetch([status]);
      expect(await modifyInboxLabel(tokens("tok").get, { ids: ["a1"], change: "archive" }, f), String(status)).toEqual({ kind, code });
      expect(seen, String(status)).toHaveLength(1);
    }
  });

  it("a timeout or network error is unconfirmed", async () => {
    const timeout = Object.assign(new Error("t"), { name: "TimeoutError" });
    const abort = Object.assign(new Error("a"), { name: "AbortError" });
    expect(await modifyInboxLabel(tokens("tok").get, { ids: ["a1"], change: "archive" }, fakeFetch([timeout]).f)).toEqual({ kind: "unconfirmed", code: "timeout" });
    expect(await modifyInboxLabel(tokens("tok").get, { ids: ["a1"], change: "archive" }, fakeFetch([abort]).f)).toEqual({ kind: "unconfirmed", code: "timeout" });
    expect(await modifyInboxLabel(tokens("tok").get, { ids: ["a1"], change: "archive" }, fakeFetch([new TypeError("fetch failed")]).f)).toEqual({ kind: "unconfirmed", code: "network" });
  });

  it("401 then 200: ok, exactly two requests, the second with a forced refresh token", async () => {
    const { f, seen } = fakeFetch([401, 200]);
    const t = tokens("old", "new");
    expect(await modifyInboxLabel(t.get, { ids: ["a1"], change: "archive" }, f)).toEqual({ kind: "ok" });
    expect(seen).toHaveLength(2);
    expect(t.calls).toEqual([undefined, { forceRefresh: true, rejected: "old" }]);
    expect((seen[1]!.init.headers as Record<string, string>).Authorization).toBe("Bearer new");
  });

  it("401 then 401: failed gmail_401 after two requests; a failing refresh is a token failure", async () => {
    const twice = fakeFetch([401, 401]);
    expect(await modifyInboxLabel(tokens("old", "new").get, { ids: ["a1"], change: "archive" }, twice.f)).toEqual({ kind: "failed", code: "gmail_401" });
    expect(twice.seen).toHaveLength(2);
    const refreshFails = fakeFetch([401]);
    expect(await modifyInboxLabel(tokens("old", new ReauthRequiredError("acc", "x")).get, { ids: ["a1"], change: "archive" }, refreshFails.f)).toEqual({ kind: "failed", code: "reauth_required" });
    expect(refreshFails.seen).toHaveLength(1);
  });

  it("token failures make no request: reauth_required or token_unavailable", async () => {
    const a = fakeFetch([]);
    expect(await modifyInboxLabel(tokens(new ReauthRequiredError("acc", "x")).get, { ids: ["a1"], change: "archive" }, a.f)).toEqual({ kind: "failed", code: "reauth_required" });
    expect(await modifyInboxLabel(tokens(new Error("boom")).get, { ids: ["a1"], change: "archive" }, a.f)).toEqual({ kind: "failed", code: "token_unavailable" });
    expect(a.seen).toHaveLength(0);
  });

  it("invalid ids give invalid_ids with zero requests and no token fetch", async () => {
    const bad: string[][] = [[], Array.from({ length: 1001 }, (_, i) => `m${i}`), ["../x"], ["a1", "a1"], ["x".repeat(257)], [""], ["a b"], ["a/b"]];
    for (const ids of bad) {
      const { f, seen } = fakeFetch([200]);
      const t = tokens("tok");
      expect(await modifyInboxLabel(t.get, { ids, change: "archive" }, f), JSON.stringify(ids).slice(0, 40)).toEqual({ kind: "failed", code: "invalid_ids" });
      expect(seen).toHaveLength(0);
      expect(t.calls).toHaveLength(0);
    }
    // The boundaries themselves are accepted.
    expect(validLabelChangeIds(Array.from({ length: 1000 }, (_, i) => `m${i}`))).toBe(true);
    expect(validLabelChangeIds(["x".repeat(256)])).toBe(true);
  });
});

describe("inbox Server Actions (plan §4.3, AC8, §10.1)", () => {
  const THREAD = "00000000-0000-4000-8000-000000000011";
  const SEEN = "2026-12-01T10:00:00.000Z";

  beforeEach(() => {
    state.calls = [];
    state.results = {};
    state.origin = "https://alex.example.com";
    state.user = { id: "00000000-0000-4000-8000-0000000000aa", email: "owner@example.com" };
  });

  const form = (fields: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    return f;
  };
  async function redirectOf(p: Promise<unknown>): Promise<string> {
    try {
      await p;
    } catch (err) {
      if (err instanceof Redirect) return err.url;
      throw err;
    }
    throw new Error("no redirect");
  }

  it("each action refuses a missing or foreign Origin and a signed-out user before any service call", async () => {
    for (const action of [dismissThreadAction, archiveThreadAction, restoreThreadAction]) {
      state.origin = null;
      await expect(action(form({ threadId: THREAD, seen: SEEN }))).rejects.toThrow();
      state.origin = "https://evil.example.org";
      await expect(action(form({ threadId: THREAD, seen: SEEN }))).rejects.toThrow();
      state.origin = "https://alex.example.com";
      state.user = null;
      expect(await redirectOf(action(form({ threadId: THREAD, seen: SEEN })))).toBe("/login");
      state.user = { id: "u", email: "owner@example.com" };
    }
    expect(state.calls).toEqual([]);
  });

  it("a malformed thread id goes to /inbox with no service call", async () => {
    for (const action of [dismissThreadAction, archiveThreadAction, restoreThreadAction]) {
      for (const id of ["", "x", "../x", `${THREAD} `]) expect(await redirectOf(action(form({ threadId: id, seen: SEEN })))).toBe("/inbox");
    }
    expect(state.calls).toEqual([]);
  });

  it("seen: missing, non-ISO or more than a minute in the future is refused with the invalid notice and no service call", async () => {
    const future = new Date(Date.now() + 5 * 60_000).toISOString();
    for (const action of [dismissThreadAction, archiveThreadAction]) {
      for (const seen of [undefined, "", "yesterday", "2026-12-01", "1733050000000", future]) {
        const fields: Record<string, string> = { threadId: THREAD, from: "needs_reply" };
        if (seen !== undefined) fields.seen = seen;
        expect(await redirectOf(action(form(fields))), String(seen)).toBe("/inbox?view=needs_reply&notice=invalid");
        fields.from = "thread";
        expect(await redirectOf(action(form(fields))), String(seen)).toBe(`/inbox/${THREAD}?notice=invalid`);
      }
    }
    expect(state.calls).toEqual([]);
    // Within a minute of now is accepted.
    state.results.dismissThread = "dismissed";
    await redirectOf(dismissThreadAction(form({ threadId: THREAD, seen: new Date(Date.now() + 30_000).toISOString() })));
    expect(state.calls.map((c) => c.fn)).toEqual(["dismissThread"]);
  });

  it("dismiss passes only the user, thread and seen; success goes to the view with notice and undo; unknown from is all", async () => {
    state.results.dismissThread = "dismissed";
    const url = await redirectOf(dismissThreadAction(form({ threadId: THREAD, seen: SEEN, from: "<script>", userId: "other", accountId: "x" })));
    expect(url).toBe(`/inbox?notice=dismissed&undo=${THREAD}`);
    expect(state.calls).toEqual([{ fn: "dismissThread", args: [{ userId: state.user!.id, threadId: THREAD, seen: new Date(SEEN) }] }]);
    state.results.dismissThread = "already_dismissed";
    expect(await redirectOf(dismissThreadAction(form({ threadId: THREAD, seen: SEEN, from: "dismissed" })))).toBe(`/inbox?view=dismissed&notice=dismissed&undo=${THREAD}`);
    state.results.dismissThread = "stale";
    expect(await redirectOf(dismissThreadAction(form({ threadId: THREAD, seen: SEEN, from: "thread" })))).toBe(`/inbox/${THREAD}?notice=stale`);
    state.results.dismissThread = "thread_gone";
    expect(await redirectOf(dismissThreadAction(form({ threadId: THREAD, seen: SEEN, from: "thread" })))).toBe("/inbox?notice=thread_gone");
  });

  it("archive: from the thread page success goes to the Inbox with Undo; every result has fixed notice text", async () => {
    const results = ["archived", "stale", "thread_gone", "account_gone", "archive_account_gone", "archive_thread_gone", "reconnect", "not_in_inbox", "already_archived", "too_large", "archive_failed", "archive_unconfirmed", "archive_unrecorded"];
    for (const r of results) {
      state.results.archiveThread = r;
      const url = await redirectOf(archiveThreadAction(form({ threadId: THREAD, seen: SEEN, from: "thread" })));
      const key = new URL(url, "https://x").searchParams.get("notice")!;
      expect(key, r).toBe(r);
      expect(Object.hasOwn(DISMISS_NOTICES, key), r).toBe(true);
      if (r === "archived") expect(url).toBe(`/inbox?notice=archived&undo=${THREAD}`);
      // Review SF1: the thread page would 404 once the thread or account is gone, so these go to the Inbox.
      if (r.endsWith("_gone")) expect(url, r).toBe(`/inbox?notice=${r}`);
      else if (r !== "archived") expect(url, r).toBe(`/inbox/${THREAD}?notice=${r}`);
    }
    const args = state.calls[0]!.args[0];
    expect(args).toEqual({ userId: state.user!.id, threadId: THREAD, seen: new Date(SEEN) });
  });

  it("restore: dismissed rows go to restoreDismissed, archived rows to unarchiveThread; nothing to restore without a row", async () => {
    state.results.dismissalRow = null;
    expect(await redirectOf(restoreThreadAction(form({ threadId: THREAD, from: "dismissed" })))).toBe("/inbox?view=dismissed&notice=nothing_to_restore");
    state.results.dismissalRow = { kind: "dismissed" };
    state.results.restoreDismissed = "restored";
    expect(await redirectOf(restoreThreadAction(form({ threadId: THREAD, from: "thread" })))).toBe(`/inbox/${THREAD}?notice=restored`);
    state.results.dismissalRow = { kind: "archived" };
    state.results.unarchiveThread = "restored";
    expect(await redirectOf(restoreThreadAction(form({ threadId: THREAD, from: "needs_reply" })))).toBe("/inbox?view=needs_reply&notice=restored");
    for (const r of ["unarchive_failed", "unarchive_unconfirmed", "unarchive_unrecorded", "reconnect", "nothing_to_restore", "removed", "restore_nothing_left", "thread_gone", "account_gone", "unarchive_account_gone", "unarchive_thread_gone"]) {
      state.results.unarchiveThread = r;
      const url = await redirectOf(restoreThreadAction(form({ threadId: THREAD, from: "dismissed" })));
      expect(url, r).toBe(`/inbox?view=dismissed&notice=${r}`);
      expect(Object.hasOwn(DISMISS_NOTICES, r), r).toBe(true);
    }
    // Review SF1: no reuse of the Inbox's account_disconnected text; a gone thread or account goes to the Inbox.
    state.results.unarchiveThread = "unarchive_thread_gone";
    expect(await redirectOf(restoreThreadAction(form({ threadId: THREAD, from: "thread" })))).toBe("/inbox?notice=unarchive_thread_gone");
    expect(state.calls.map((c) => c.fn)).toEqual([
      "dismissalRow",
      "dismissalRow",
      "restoreDismissed",
      "dismissalRow",
      "unarchiveThread",
      ...Array(11).fill(["dismissalRow", "unarchiveThread"]).flat(),
      "dismissalRow",
      "unarchiveThread",
    ]);
  });

  it("notice texts never contain markup or a placeholder, and inherited names aren't keys", () => {
    for (const [k, v] of Object.entries(DISMISS_NOTICES)) {
      expect(v, k).not.toMatch(/[<>{}]/);
      expect(v.length, k).toBeGreaterThan(10);
    }
    for (const k of ["constructor", "__proto__", "toString", "hasOwnProperty"]) expect(Object.hasOwn(DISMISS_NOTICES, k)).toBe(false);
  });
});
