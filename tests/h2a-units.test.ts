import { afterEach, describe, expect, it, vi } from "vitest";
import "./setup-env";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { ACTION_ERROR_MESSAGE, ActionError, guardedAction, logActionError } from "@/lib/action-errors";
import { getAccessToken, ReauthRequiredError, TOKEN_REFRESH_TIMEOUT_MS, TokenRefreshTimeoutError } from "@/lib/accounts";
import { encrypt } from "@/lib/crypto";
import { GmailApiError, GmailShapeError } from "@/lib/gmail/client";
import { oauthErrorCode } from "@/lib/google";
import {
  checkArchivedLabels,
  classifyReadError,
  MAX_RESTORE_CHECKS,
  RESTORE_CHECK_CONCURRENCY,
  RESTORE_CHECK_DEADLINE_MS,
  RestoreTokenError,
  taggedTokens,
  type RestoreReader,
} from "@/lib/inbox/restore-check";
import { noticeText } from "@/lib/notice-text";
import { TEST_KEY } from "./setup-env";

// H2a (coder), plan §4.8 "Unit": the content-free action wrapper (B1), the own-property notice
// lookups (B34), the console-argument scan (B4), the approve/claim callers pin (B20), the token
// refresh timeout (B11), the fresh label check before Undo/Restore (B35, v1.1 A.3/A.4) and its
// "only getMessageMinimal" pin (AC17). No database, no network.

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("not found");
  },
}));
vi.mock("@/lib/session", () => ({ currentUser: async () => null, requireUser: async () => null }));

const SRC = path.resolve(import.meta.dirname, "..", "src");
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}
type Src = { file: string; text: string };
/** True if `list` differs from the real sources in some file text (a mutant that didn't apply is caught). */
const changed = (list: Src[]) => list.length !== sources.length || list.some((s) => sources.find((o) => o.file === s.file)?.text !== s.text);
const sources: Src[] = files(SRC).map((f) => ({ file: path.relative(SRC, f).replace(/\\/g, "/"), text: readFileSync(f, "utf8").replace(/\r\n/g, "\n") }));
const get = (file: string) => sources.find((s) => s.file === file)!;
const swap = (list: Src[], file: string, text: string) => [...list.filter((s) => s.file !== file), { file, text }];
/** Source without comments (string contents are kept). */
const code = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/** The argument text of every call `name(` in `text` (balanced parentheses; strings are not special-cased). */
function callArgs(text: string, name: RegExp): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(name)) {
    let i = m.index! + m[0].length;
    let depth = 1;
    const start = i;
    while (i < text.length && depth > 0) {
      const c = text[i]!;
      if (c === "(") depth++;
      else if (c === ")") depth--;
      i++;
    }
    out.push(text.slice(start, i - 1));
  }
  return out;
}
/** Splits an argument list at top-level commas. */
function topLevelArgs(args: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const c of args) {
    if ("([{".includes(c)) depth++;
    if (")]}".includes(c)) depth--;
    if (c === "," && depth === 0) {
      parts.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

describe("action-errors (B1)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("guardedAction returns the result on success and logs nothing", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await guardedAction("x", async () => 42)).toBe(42);
    expect(spy).not.toHaveBeenCalled();
  });

  it("on failure: one log with only action/error/code, a fresh ActionError with the fixed message and no cause", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const original = Object.assign(new Error("Failed query: insert <bob@example.org> SECRET"), { cause: { code: "40P01", message: "SECRET" } });
    const thrown = await guardedAction("approveItem", async () => {
      throw original;
    }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(ActionError);
    expect(thrown).not.toBe(original);
    expect((thrown as Error).message).toBe(ACTION_ERROR_MESSAGE);
    expect((thrown as Error).name).toBe("ActionError");
    expect((thrown as Error).cause).toBeUndefined();
    expect(spy.mock.calls).toEqual([["server action failed", { action: "approveItem", error: "Error", code: "40P01" }]]);
    expect(JSON.stringify(spy.mock.calls)).not.toMatch(/SECRET|bob@/);
  });

  it("odd thrown values: a string, null, an object with a bad name and a bad code are logged as unknown/null", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    logActionError("a", "a string <x@example.org>");
    logActionError("b", null);
    logActionError("c", Object.assign(new Error("m"), { name: "has space <x@example.org>", code: "not-a-sqlstate" }));
    expect(spy.mock.calls.map((c) => c[1])).toEqual([
      { action: "a", error: "unknown", code: null },
      { action: "b", error: "unknown", code: null },
      { action: "c", error: "unknown", code: null },
    ]);
  });

  it("no redirect() or notFound() inside a guardedAction(...) call in the three action modules (they would be wrapped)", () => {
    const problems = (list: Src[]) =>
      ["app/(app)/queue/actions.ts", "app/(app)/actions.ts", "app/(app)/inbox/[threadId]/ai-actions.ts"].flatMap((f) => {
        const c = code(list.find((s) => s.file === f)!.text);
        const calls = callArgs(c, /guardedAction\(/g);
        return calls.length === 0 ? [`${f}: no guardedAction`] : calls.filter((a) => /\b(redirect|notFound)\(/.test(a)).map(() => f);
      });
    expect(problems(sources)).toEqual([]);
    const q = get("app/(app)/queue/actions.ts");
    const mutant = q.text.replace('guardedAction("recheckItem", () => reconcileApprovals(', 'guardedAction("recheckItem", () => redirect("/x") ?? reconcileApprovals(');
    expect(mutant).not.toBe(q.text);
    expect(problems(swap(sources, q.file, mutant))).toEqual([q.file]);
  });
});

describe("own-property notice lookups (B34, Q3)", () => {
  const BAD = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "isPrototypeOf"];
  const MAP = { sent: "Sent.", stale: "Stale." };

  it("noticeText returns the text for own keys only, null otherwise (prototype names, non-strings, missing)", () => {
    expect(noticeText(MAP, "sent")).toBe("Sent.");
    for (const k of BAD) expect(noticeText(MAP, k), k).toBeNull();
    for (const k of [undefined, null, 1, ["sent"], { toString: () => "sent" }]) expect(noticeText(MAP, k)).toBeNull();
  });

  it("the six sites from B34 (and the triage outcome on the AI panel) use noticeText, not a bare MAP[key] lookup", () => {
    const sites: Record<string, string[]> = {
      "app/(app)/queue/[itemId]/page.tsx": ["NOTICES", "EDIT_ERRORS"],
      "app/(app)/page.tsx": ["ERRORS"],
      "app/login/page.tsx": ["ERRORS"],
      "app/(app)/inbox/[threadId]/ai-panel.tsx": ["DRAFT_ERRORS", "TRIAGE_OUTCOMES"],
      "app/(app)/inbox/[threadId]/reply-form.tsx": ["REPLY_ERRORS"],
    };
    const problems = (list: Src[]) =>
      Object.entries(sites).flatMap(([file, maps]) => {
        const c = code(list.find((s) => s.file === file)!.text);
        return maps.flatMap((m) => {
          const bare = new RegExp(`\\b${m}\\[(notice|error|aiError|aiTriage|params\\.error)\\]`).test(c);
          const helper = new RegExp(`noticeText\\(${m},`).test(c);
          return bare || !helper ? [`${file}: ${m}`] : [];
        });
      });
    expect(problems(sources)).toEqual([]);
    const login = get("app/login/page.tsx");
    expect(problems(swap(sources, login.file, login.text.replace("{errorText}", "{ERRORS[error]}")))).toEqual(["app/login/page.tsx: ERRORS"]);
  });

  it("renders: login, the AI panel and the reply form show their fallback (or nothing) for prototype keys and don't throw", async () => {
    const { default: LoginPage } = (await import("@/app/login/page")) as unknown as { default: (p: { searchParams: Promise<{ error?: string }> }) => Promise<never> };
    const { AiPanel } = await import("@/app/(app)/inbox/[threadId]/ai-panel");
    const { ReplyForm } = await import("@/app/(app)/inbox/[threadId]/reply-form");
    const base = renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve({}) }));
    expect(renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve({ error: "cancelled" }) }))).toContain("Sign-in was cancelled.");
    const panel = { threadId: "00000000-0000-4000-8000-000000000001", configured: true, draftCapped: false, triage: null };
    const reply = {
      threadId: "00000000-0000-4000-8000-000000000001",
      parentMessageId: "00000000-0000-4000-8000-000000000002",
      mode: "reply" as const,
      account: { email: "work@example.com", label: "business" as const },
      defaults: { to: ["alice@example.org"], cc: [], subject: "Re: x", unreadable: 0, hasQuote: false },
    };
    for (const k of BAD) {
      expect(renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve({ error: k }) })), k).toBe(base);
      const html = renderToStaticMarkup(createElement(AiPanel, { ...panel, aiError: k, aiTriage: k } as never));
      expect(html, k).toContain("AI draft failed; try again or write it yourself.");
      expect(html, k).not.toContain('role="status"');
      expect(renderToStaticMarkup(createElement(ReplyForm, { ...reply, error: k } as never)), k).toContain("The reply couldn&#x27;t be saved.");
    }
  });
});

describe("console arguments carry no error object (B4)", () => {
  const ERRORISH = /^(e|err|error|[A-Za-z]+Err|[A-Za-z]+Error)$/;
  function problems(list: Src[]): string[] {
    const out: string[] = [];
    for (const s of list) {
      const c = code(s.text);
      for (const args of callArgs(c, /console\.(error|warn|log|info|debug)\(/g)) {
        for (const a of topLevelArgs(args)) if (ERRORISH.test(a) || /\.(message|stack)\b/.test(a)) out.push(`${s.file}: ${a}`);
      }
    }
    return out;
  }

  it("no console call in src gets a bare error identifier (or a message/stack) as an argument", () => {
    expect(problems(sources)).toEqual([]);
  });

  it("positive controls: the old B4 forms and variants fail the scan", () => {
    const app = get("app/(app)/actions.ts");
    const route = get("app/api/auth/google/callback/route.ts");
    const mutants: Record<string, Src[]> = {
      "revoke warn with err": swap(sources, app.file, app.text.replace("{ accountId: id, error: errorName(err) }));", "err));")),
      "connection check with err": swap(sources, app.file, app.text.replace('console.error("Connection check failed", { accountId: id, error: errorName(err) });', 'console.error("Connection check failed", err);')),
      "login callback with err": swap(sources, route.file, route.text.replace("{ error: errorName(err), code: oauthErrorCode(err) }", "err")),
      "multi-line call, error last": [...sources, { file: "lib/zz.ts", text: 'try {} catch (error) {\n  console.warn(\n    "x",\n    { a: 1 },\n    error,\n  );\n}\n' }],
      "named fooError": [...sources, { file: "lib/zz.ts", text: "console.log(auditError);" }],
      "err.message": [...sources, { file: "lib/zz.ts", text: 'console.error("x", { m: err.message });' }],
    };
    for (const [name, list] of Object.entries(mutants)) {
      expect(changed(list), name).toBe(true);
      expect(problems(list).length, name).toBeGreaterThan(0);
    }
  });

  it("oauthErrorCode returns only a short lowercase OAuth code from arctic's OAuth2RequestError", async () => {
    const { OAuth2RequestError } = await import("arctic");
    expect(oauthErrorCode(new OAuth2RequestError("invalid_grant", "Bad Request <x@example.org>", null, null))).toBe("invalid_grant");
    expect(oauthErrorCode(new OAuth2RequestError("Invalid Grant <x@example.org>", null, null, null))).toBeNull();
    expect(oauthErrorCode(new OAuth2RequestError("a".repeat(65), null, null, null))).toBeNull();
    expect(oauthErrorCode(Object.assign(new Error("x"), { code: "invalid_grant" }))).toBeNull();
    expect(oauthErrorCode("invalid_grant")).toBeNull();
  });
});

describe("approveItem and claimItem are called only in lib/approvals/execute.ts (B20)", () => {
  function callers(list: Src[]): string[] {
    const out: string[] = [];
    for (const s of list) {
      const lines = code(s.text).split("\n");
      for (const line of lines) {
        if (/export async function (approveItem|claimItem)\(/.test(line)) continue;
        if (/(^|[^A-Za-z0-9_$.])(approveItem|claimItem)\s*\(/.test(line) || /\.(approveItem|claimItem)\s*\(/.test(line)) out.push(s.file);
      }
    }
    return [...new Set(out)].sort();
  }

  it("the only callers are in execute.ts", () => {
    expect(callers(sources)).toEqual(["lib/approvals/execute.ts"]);
    // Both are really called there (the pin isn't vacuous).
    const exec = code(get("lib/approvals/execute.ts").text);
    expect(exec).toMatch(/await approveItem\(/);
    expect(exec).toMatch(/await claimItem\(/);
  });

  it("positive controls: a call in a page, in an action, in service.ts itself, and via a namespace fail the pin", () => {
    const page = get("app/(app)/queue/[itemId]/page.tsx");
    const act = get("app/(app)/queue/actions.ts");
    const svc = get("lib/approvals/service.ts");
    const mutants: Record<string, Src[]> = {
      "page calls approveItem": swap(sources, page.file, `${page.text}\nconst x = () => approveItem(db(), {} as never);\n`),
      "action calls claimItem": swap(sources, act.file, act.text.replace("  revalidatePath(\"/queue\");\n  let notice", "  await claimItem(db(), user.id, input.itemId);\n  revalidatePath(\"/queue\");\n  let notice")),
      "service calls approveItem": swap(sources, svc.file, svc.text.replace("export async function getOwnItem(", "async function sneaky(ex: Executor) {\n  return approveItem(ex, {} as never);\n}\n\nexport async function getOwnItem(")),
      "namespace call": [...sources, { file: "lib/zz.ts", text: 'import * as svc from "@/lib/approvals/service";\nexport const z = () => svc.claimItem({} as never, "u", "i");\n' }],
    };
    for (const [name, list] of Object.entries(mutants)) {
      expect(changed(list), name).toBe(true);
      expect(callers(list), name).not.toEqual(["lib/approvals/execute.ts"]);
    }
  });
});

describe("token refresh timeout (B11)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const account = (): ConnectedAccount =>
    ({
      id: "acc-1",
      userId: "u-1",
      accessTokenEnc: null,
      accessTokenExpiresAt: null,
      refreshTokenEnc: encrypt("refresh-token", TEST_KEY),
      status: "active",
    }) as unknown as ConnectedAccount;

  /** A Database stand-in that records the `set` values of every update. */
  function fakeDb() {
    const updates: Record<string, unknown>[] = [];
    const database = { update: () => ({ set: (v: Record<string, unknown>) => ({ where: async () => void updates.push(v) }) }) } as unknown as Database;
    return { database, updates };
  }

  it("a refresher that never settles: TokenRefreshTimeoutError at the timeout, account status not touched", async () => {
    vi.useFakeTimers();
    const { database, updates } = fakeDb();
    const p = getAccessToken(database, account(), TEST_KEY, () => new Promise(() => {}), { timeoutMs: 5_000 });
    const settled = p.then(
      () => "resolved",
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(4_999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    const err = await settled;
    expect(err).toBeInstanceOf(TokenRefreshTimeoutError);
    expect((err as Error).name).toBe("TokenRefreshTimeoutError");
    expect(err).not.toBeInstanceOf(ReauthRequiredError);
    expect(updates).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the default timeout is 30 s", async () => {
    vi.useFakeTimers();
    expect(TOKEN_REFRESH_TIMEOUT_MS).toBe(30_000);
    const { database } = fakeDb();
    const settled = getAccessToken(database, account(), TEST_KEY, () => new Promise(() => {})).then(
      () => "resolved",
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(29_999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await settled).toBeInstanceOf(TokenRefreshTimeoutError);
  });

  it("a refresher that rejects after the timeout causes no unhandled rejection (even with invalid_grant), and changes nothing", async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => void unhandled.push(r);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { database, updates } = fakeDb();
      const refresher = () => new Promise<never>((_, reject) => setTimeout(() => reject(Object.assign(new Error("invalid_grant"), { code: "invalid_grant" })), 10_000));
      const settled = getAccessToken(database, account(), TEST_KEY, refresher, { timeoutMs: 5_000 }).then(
        () => "resolved",
        (e: unknown) => e,
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await settled).toBeInstanceOf(TokenRefreshTimeoutError);
      await vi.advanceTimersByTimeAsync(10_000);
      vi.useRealTimers();
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
      expect(updates).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("a normal refresh works as before and clears the timer; invalid_grant before the timeout still marks reauth", async () => {
    vi.useFakeTimers();
    const { database, updates } = fakeDb();
    const exp = new Date(Date.now() + 3_600_000);
    expect(await getAccessToken(database, account(), TEST_KEY, async () => ({ accessToken: "new-at", accessTokenExpiresAt: exp }), { timeoutMs: 5_000 })).toBe("new-at");
    expect(vi.getTimerCount()).toBe(0);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ status: "active", accessTokenExpiresAt: exp });
    const second = fakeDb();
    await expect(getAccessToken(second.database, account(), TEST_KEY, async () => Promise.reject(Object.assign(new Error("x"), { code: "invalid_grant" })), { timeoutMs: 5_000 })).rejects.toBeInstanceOf(ReauthRequiredError);
    expect(second.updates).toMatchObject([{ status: "reauth_required" }]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("fresh label check before Undo/Restore (B35, v1.1 A.4)", () => {
  afterEach(() => vi.useRealTimers());

  /** A reader over a label table; ids not in it 404. Records the max concurrency and the abort signal. */
  function tableReader(labels: Record<string, string[]>, opts: { delayMs?: number } = {}) {
    const seen = { reads: [] as string[], inFlight: 0, max: 0, signal: null as AbortSignal | null };
    const open = (signal: AbortSignal): RestoreReader => {
      seen.signal = signal;
      return {
        getMessageMinimal: async (id) => {
          seen.reads.push(id);
          seen.inFlight++;
          seen.max = Math.max(seen.max, seen.inFlight);
          try {
            await new Promise((r) => setTimeout(r, opts.delayMs ?? 1));
            if (!(id in labels)) throw new GmailApiError(404, "notFound", "messages.get");
            return { id, threadId: "t", labelIds: labels[id] };
          } finally {
            seen.inFlight--;
          }
        },
      };
    };
    return { open, seen };
  }

  it("keeps ids without TRASH/SPAM, skips TRASH, SPAM (also with SENT) and 404, in the given order; at most 5 in flight", async () => {
    const labels: Record<string, string[]> = {};
    const ids: string[] = [];
    for (let i = 0; i < 23; i++) {
      ids.push(`m${i}`);
      labels[`m${i}`] = i % 7 === 0 ? ["TRASH"] : i % 7 === 1 ? ["SPAM", "UNREAD"] : i % 7 === 2 ? ["SENT", "TRASH"] : ["IMPORTANT"];
    }
    delete labels.m5;
    const { open, seen } = tableReader(labels, { delayMs: 5 });
    const r = await checkArchivedLabels(open, ids);
    const expected = ids.filter((id, i) => id !== "m5" && i % 7 > 2);
    expect(r).toEqual({ kind: "ok", keep: expected, skipped: ids.length - expected.length });
    expect(seen.reads.sort()).toEqual([...ids].sort());
    expect(seen.max).toBe(RESTORE_CHECK_CONCURRENCY);
    expect(RESTORE_CHECK_CONCURRENCY).toBe(5);
    expect(MAX_RESTORE_CHECKS).toBe(100);
    expect(RESTORE_CHECK_DEADLINE_MS).toBe(20_000);
  });

  it("a missing labelIds field counts as no labels (kept)", async () => {
    const r = await checkArchivedLabels(() => ({ getMessageMinimal: async (id) => ({ id, threadId: "t" }) }), ["a"]);
    expect(r).toEqual({ kind: "ok", keep: ["a"], skipped: 0 });
  });

  it("classification of read errors (fixed codes only)", () => {
    const api = (s: number) => classifyReadError(new GmailApiError(s, "rateLimitExceeded <x@example.org>", "messages.get"));
    expect(api(404)).toEqual({ kind: "skip" });
    expect(api(401)).toEqual({ kind: "fail", code: "gmail_401" });
    expect(api(403)).toEqual({ kind: "fail", code: "gmail_403" });
    expect(api(429)).toEqual({ kind: "fail", code: "gmail_429" });
    expect(api(500)).toEqual({ kind: "fail", code: "gmail_5xx" });
    expect(api(503)).toEqual({ kind: "fail", code: "gmail_5xx" });
    expect(api(400)).toEqual({ kind: "fail", code: "gmail_400" });
    expect(api(410)).toEqual({ kind: "fail", code: "gmail_410" });
    expect(classifyReadError(new GmailShapeError("messages.get"))).toEqual({ kind: "fail", code: "shape" });
    expect(classifyReadError(Object.assign(new Error("t"), { name: "TimeoutError" }))).toEqual({ kind: "fail", code: "timeout" });
    expect(classifyReadError(Object.assign(new Error("t"), { name: "AbortError" }))).toEqual({ kind: "fail", code: "timeout" });
    expect(classifyReadError(new TypeError("fetch failed"))).toEqual({ kind: "fail", code: "network" });
    expect(classifyReadError("weird")).toEqual({ kind: "fail", code: "network" });
    expect(classifyReadError(new RestoreTokenError("reauth_required"))).toEqual({ kind: "fail", code: "reauth_required" });
    expect(classifyReadError(new RestoreTokenError("token_unavailable"))).toEqual({ kind: "fail", code: "token_unavailable" });
    expect(classifyReadError(new ReauthRequiredError("a", "r"))).toEqual({ kind: "fail", code: "reauth_required" });
  });

  it("taggedTokens: ReauthRequiredError -> reauth_required, anything else -> token_unavailable; success passes through with its options", async () => {
    const asked: unknown[] = [];
    expect(await taggedTokens(async (o) => (asked.push(o), "tok"))({ forceRefresh: true })).toBe("tok");
    expect(asked).toEqual([{ forceRefresh: true }]);
    await expect(taggedTokens(async () => Promise.reject(new ReauthRequiredError("a", "r")))()).rejects.toMatchObject({ code: "reauth_required" });
    await expect(taggedTokens(async () => Promise.reject(new TokenRefreshTimeoutError()))()).rejects.toMatchObject({ code: "token_unavailable" });
  });

  it("the first failure stops everything: the remaining reads are aborted, none starts after it, and the reader saw the abort", async () => {
    let started = 0;
    const aborts: string[] = [];
    let signal: AbortSignal | null = null;
    const open = (s: AbortSignal): RestoreReader => {
      signal = s;
      return {
        getMessageMinimal: (id) => {
          started++;
          if (id === "bad") return Promise.reject(new GmailApiError(429, null, "messages.get"));
          // Never answers until aborted (it honours the signal, as fetch does).
          return new Promise((_, reject) => s.addEventListener("abort", () => (aborts.push(id), reject(Object.assign(new Error("aborted"), { name: "AbortError" }))), { once: true }));
        },
      };
    };
    const ids = ["a", "b", "bad", "c", "d", "e", "f", "g"];
    const r = await checkArchivedLabels(open, ids);
    expect(r).toEqual({ kind: "failed", code: "gmail_429" });
    expect(signal!.aborted).toBe(true);
    expect(started).toBe(5);
    expect(aborts.sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("the deadline: never-answering reads fail as timeout at 20 s, aborted, with no timer left", async () => {
    vi.useFakeTimers();
    const aborted: string[] = [];
    const open = (s: AbortSignal): RestoreReader => ({
      getMessageMinimal: (id) => new Promise((_, reject) => s.addEventListener("abort", () => (aborted.push(id), reject(new Error("aborted"))), { once: true })),
    });
    const settled = checkArchivedLabels(open, ["a", "b", "c"]).then((r) => r);
    await vi.advanceTimersByTimeAsync(RESTORE_CHECK_DEADLINE_MS - 1);
    expect(aborted).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await settled).toEqual({ kind: "failed", code: "timeout" });
    expect(aborted.sort()).toEqual(["a", "b", "c"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a reader that ignores the abort doesn't hold the check past the settle grace; its late rejection is swallowed", async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => void unhandled.push(r);
    process.on("unhandledRejection", onUnhandled);
    try {
      const open = (): RestoreReader => ({
        getMessageMinimal: (id) =>
          id === "bad" ? Promise.reject(new GmailShapeError("messages.get")) : new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 60_000)),
      });
      const settled = checkArchivedLabels(open, ["a", "bad"]).then((r) => r);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await settled).toEqual({ kind: "failed", code: "shape" });
      await vi.advanceTimersByTimeAsync(60_000);
      vi.useRealTimers();
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("a synchronous throw from the reader is classified, not thrown", async () => {
    const r = await checkArchivedLabels(() => ({ getMessageMinimal: () => { throw new GmailShapeError("messages.get"); } }), ["a"]);
    expect(r).toEqual({ kind: "failed", code: "shape" });
  });
});

describe("the restore path reads Gmail only through getMessageMinimal (AC17, v1.1 A.3)", () => {
  const OTHER_METHODS = ["getProfile", "watch", "stop", "listHistory", "listMessages", "getMessageFull", "getBodyPartData", "getSendAs"];
  function problems(list: Src[]): string[] {
    const out: string[] = [];
    for (const f of ["lib/inbox/restore-check.ts", "lib/inbox/archive.ts"]) {
      const c = code(list.find((s) => s.file === f)!.text);
      for (const m of OTHER_METHODS) if (new RegExp(`\\.${m}\\s*\\(`).test(c) || new RegExp(`["'\`]${m}["'\`]`).test(c)) out.push(`${f}: ${m}`);
      if (/googleRequest|gmail\.googleapis\.com|method:/.test(c)) out.push(`${f}: direct request`);
    }
    const rc = code(list.find((s) => s.file === "lib/inbox/restore-check.ts")!.text);
    if (!/\.getMessageMinimal\(/.test(rc)) out.push("restore-check.ts: no getMessageMinimal call");
    if (/inbox\/archive|gmail\/archive|\.\/archive|modifyInboxLabel|batchModify|addLabelIds|removeLabelIds/.test(rc)) out.push("restore-check.ts: names the label change");
    if (!/Pick<GmailClient, "getMessageMinimal">/.test(rc)) out.push("restore-check.ts: reader type isn't the one-method Pick");
    return out;
  }

  it("holds on the real sources", () => {
    expect(problems(sources)).toEqual([]);
  });

  it("positive controls", () => {
    const rc = get("lib/inbox/restore-check.ts");
    const ia = get("lib/inbox/archive.ts");
    const mutants: Record<string, Src[]> = {
      "restore-check calls getMessageFull": swap(sources, rc.file, rc.text.replace("reader.getMessageMinimal(id)", "reader.getMessageMinimal(id) ?? (reader as never as { getMessageFull: (x: string) => unknown }).getMessageFull(id)")),
      "archive.ts calls watch": swap(sources, ia.file, ia.text.replace("  const tokens = deps.tokenFor(account);", "  const tokens = deps.tokenFor(account);\n  void (deps.reader(tokens, new AbortController().signal) as never as { watch: () => void }).watch();")),
      "restore-check imports the label change": swap(sources, rc.file, `import { archiveDeps } from "./archive";\n${rc.text}`),
      "restore-check widens the reader type": swap(sources, rc.file, rc.text.replace('Pick<GmailClient, "getMessageMinimal">', "GmailClient")),
      "restore-check makes its own request": swap(sources, rc.file, `${rc.text}\nexport const x = () => fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile");\n`),
    };
    for (const [name, list] of Object.entries(mutants)) {
      expect(changed(list), name).toBe(true);
      expect(problems(list).length, name).toBeGreaterThan(0);
    }
  });
});
