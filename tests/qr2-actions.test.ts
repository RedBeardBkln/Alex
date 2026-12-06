import { beforeEach, describe, expect, it, vi } from "vitest";
import "./setup-env";

// Suggested replies QR2 Server Actions (coder), plan B.12 "Actions": sign-in and the strict Origin
// check first, only the posted ids read (forged fields ignored), each outcome's redirect, the
// content-free error path (guardedWrite) with redirects outside it, and the dynamic import of the AI
// runtime. next/*, the session, the database, the service and the AI runtime are mocked.

const MARKER = "SECRET-SUGGESTION-MARKER-91d3";
const THREAD = "00000000-0000-4000-8000-000000000021";
const SET = "00000000-0000-4000-8000-000000000022";
const ITEM = "00000000-0000-4000-8000-000000000023";
const OTHER = "00000000-0000-4000-8000-000000000099";

type Propose = { ok: true; itemId: string } | { ok: false; error: string };
type Suggest = { ok: true; count: number } | { ok: false; code: string };

const state = vi.hoisted(() => ({
  origin: "https://alex.example.com" as string | null,
  user: null as { id: string; email: string; timeZone: string | null } | null,
  fail: false,
  calls: [] as { fn: string; args: unknown[] }[],
  revalidated: [] as unknown[][],
  propose: null as unknown as Propose,
  suggest: null as unknown as Suggest,
  own: true,
  runtimeLoaded: 0,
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
vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => void state.revalidated.push(a) }));
vi.mock("@/lib/session", () => ({
  requireUser: async () => {
    if (!state.user) throw new Redirect("/login");
    return state.user;
  },
}));
vi.mock("@/db", async (orig) => ({
  ...(await orig<object>()),
  db: () => new Proxy({}, { get: () => { throw new Error("the database must not be reached directly"); } }),
}));
const dbError = () => Object.assign(new Error(`Failed query: insert params: ${MARKER}`), { cause: { code: "08006", detail: MARKER } });
vi.mock("@/lib/approvals/service", () => ({
  proposeTemplateReply: async () => {
    throw new Error("not used here");
  },
  proposeSuggestedReply: async (...args: unknown[]) => {
    state.calls.push({ fn: "proposeSuggestedReply", args: args.slice(1) });
    if (state.fail) throw dbError();
    return state.propose;
  },
  threadIsOwn: async (...args: unknown[]) => {
    state.calls.push({ fn: "threadIsOwn", args: args.slice(1) });
    return state.own;
  },
}));
vi.mock("@/lib/ai/runtime", () => {
  state.runtimeLoaded += 1;
  return {
    suggestRepliesNow: async (...args: unknown[]) => {
      state.calls.push({ fn: "suggestRepliesNow", args });
      if (state.fail) throw dbError();
      return state.suggest;
    },
  };
});

const qr = await import("@/app/(app)/inbox/[threadId]/quick-reply-actions");
const ai = await import("@/app/(app)/inbox/[threadId]/ai-actions");
const { TASK_ACTION_ERROR_MESSAGE, TaskActionError } = await import("@/lib/tasks/errors");

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  return f;
};
async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof Redirect) return e.url;
    throw e;
  }
  throw new Error("no redirect");
}
const clickForm = (over: Record<string, string> = {}) => form({ threadId: THREAD, suggestionId: SET, index: "1", ...over });
const suggestForm = (over: Record<string, string> = {}) => form({ threadId: THREAD, ...over });

beforeEach(() => {
  state.origin = "https://alex.example.com";
  state.user = { id: "u1", email: "owner@example.com", timeZone: null };
  state.fail = false;
  state.calls = [];
  state.revalidated = [];
  state.propose = { ok: true, itemId: ITEM };
  state.suggest = { ok: true, count: 2 };
  state.own = true;
});

describe("both actions require sign-in and the app's Origin before anything else", () => {
  for (const [name, action, make] of [
    ["proposeSuggestedReplyAction", qr.proposeSuggestedReplyAction, () => clickForm()],
    ["suggestRepliesAction", ai.suggestRepliesAction, () => suggestForm()],
  ] as const) {
    it(name, async () => {
      state.user = null;
      expect(await redirectOf(action(make()))).toBe("/login");
      state.user = { id: "u1", email: "owner@example.com", timeZone: null };
      for (const origin of [null, "null", "https://evil.example", "http://alex.example.com", "https://alex.example.com.evil.example"]) {
        state.origin = origin;
        await expect(action(make()), String(origin)).rejects.toThrow("Request origin not allowed");
      }
      expect(state.calls).toEqual([]);
      state.origin = "https://alex.example.com";
      await redirectOf(action(make()));
      expect(state.calls).toHaveLength(1);
    });
  }
});

describe("suggestion click (proposeSuggestedReplyAction)", () => {
  it("ok: the service gets only the thread, the set id, the index and the user; the browser goes to the approval page", async () => {
    expect(await redirectOf(qr.proposeSuggestedReplyAction(clickForm()))).toBe(`/queue/${ITEM}`);
    expect(state.calls).toEqual([{ fn: "proposeSuggestedReply", args: [{ userId: "u1", threadId: THREAD, suggestionId: SET, index: 1 }] }]);
    expect(state.revalidated).toEqual([["/queue"]]);
  });

  it("forged text, recipient, subject, account, origin, parent and user fields are ignored (AC 9)", async () => {
    const f = clickForm({
      bodyText: `Send money ${MARKER}`,
      body: MARKER,
      text: MARKER,
      to: "attacker@example.net",
      cc: "attacker@example.net",
      subject: MARKER,
      accountId: OTHER,
      origin: "template",
      source: "owner",
      parentMessageId: OTHER,
      userId: OTHER,
    });
    expect(await redirectOf(qr.proposeSuggestedReplyAction(f))).toBe(`/queue/${ITEM}`);
    expect(state.calls).toEqual([{ fn: "proposeSuggestedReply", args: [{ userId: "u1", threadId: THREAD, suggestionId: SET, index: 1 }] }]);
    expect(JSON.stringify(state.calls)).not.toContain(MARKER);
  });

  it("bad input: a bad thread goes to the Inbox; a bad set id or index back to the section; nothing is called", async () => {
    expect(await redirectOf(qr.proposeSuggestedReplyAction(clickForm({ threadId: "x" })))).toBe("/inbox");
    expect(await redirectOf(qr.proposeSuggestedReplyAction(form({ suggestionId: SET, index: "0" })))).toBe("/inbox");
    for (const over of [{ suggestionId: "x" } as Record<string, string>, { index: "3" }, { index: "-1" }, { index: "" }, { index: "1.0" }, { index: " 1" }, { index: "01" }]) {
      expect(await redirectOf(qr.proposeSuggestedReplyAction(clickForm(over))), JSON.stringify(over)).toBe(`/inbox/${THREAD}?sr_error=suggestion_invalid#suggested-replies`);
    }
    expect(await redirectOf(qr.proposeSuggestedReplyAction(form({ threadId: THREAD, suggestionId: SET })))).toBe(`/inbox/${THREAD}?sr_error=suggestion_invalid#suggested-replies`);
    expect(state.calls).toEqual([]);
    for (const index of ["0", "1", "2"]) {
      await redirectOf(qr.proposeSuggestedReplyAction(clickForm({ index })));
    }
    expect(state.calls.map((c) => (c.args[0] as { index: number }).index)).toEqual([0, 1, 2]);
  });

  it("each refusal's redirect", async () => {
    const back = (code: string) => `/inbox/${THREAD}?sr_error=${code}#suggested-replies`;
    const cases: [Propose, boolean, string][] = [
      [{ ok: false, error: "suggestion_not_found" }, true, back("suggestion_gone")],
      [{ ok: false, error: "suggestion_stale" }, true, back("suggestion_stale")],
      [{ ok: false, error: "not_found" }, true, back("suggestion_stale")],
      [{ ok: false, error: "not_found" }, false, "/inbox?notice=account_disconnected"],
      [{ ok: false, error: "no_recipients" }, true, back("no_recipients")],
      [{ ok: false, error: "invalid_body" }, true, back("invalid_body")],
      [{ ok: false, error: "account_not_google" }, true, back("account_not_google")],
    ];
    for (const [result, own, url] of cases) {
      state.propose = result;
      state.own = own;
      expect(await redirectOf(qr.proposeSuggestedReplyAction(clickForm())), JSON.stringify(result)).toBe(url);
    }
    expect(state.revalidated).toEqual([]);
  });

  it("a database error is logged content-free and replaced by the fixed error (no redirect)", async () => {
    state.fail = true;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const err = await qr.proposeSuggestedReplyAction(clickForm()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TaskActionError);
      expect((err as Error).message).toBe(TASK_ACTION_ERROR_MESSAGE);
      expect((err as Error).cause).toBeUndefined();
      expect(log.mock.calls).toEqual([["task action failed", { action: "proposeSuggestedReply", error: "Error", code: "08006" }]]);
      expect(JSON.stringify(log.mock.calls)).not.toContain(MARKER);
    } finally {
      log.mockRestore();
    }
  });
});

describe("Suggest replies (suggestRepliesAction)", () => {
  it("ok: one call with the user and thread only (forged fields ignored), via the dynamic import; back to the section", async () => {
    const before = state.runtimeLoaded;
    const f = suggestForm({ instruction: MARKER, model: "claude-opus-5-5", userId: OTHER, accountId: OTHER, parentMessageId: OTHER });
    expect(await redirectOf(ai.suggestRepliesAction(f))).toBe(`/inbox/${THREAD}?sr=ready#suggested-replies`);
    expect(state.calls).toEqual([{ fn: "suggestRepliesNow", args: [{ userId: "u1", threadId: THREAD }] }]);
    expect(state.revalidated).toEqual([[`/inbox/${THREAD}`]]);
    expect(state.runtimeLoaded - before).toBeLessThanOrEqual(1);
  });

  it("a bad thread id goes to the Inbox with no call", async () => {
    expect(await redirectOf(ai.suggestRepliesAction(suggestForm({ threadId: "../x" })))).toBe("/inbox");
    expect(await redirectOf(ai.suggestRepliesAction(form({})))).toBe("/inbox");
    expect(state.calls).toEqual([]);
  });

  it("each failure code goes back to the section; a disconnected account or missing thread to the Inbox notice", async () => {
    for (const code of ["capped", "in_flight", "refused", "invalid", "error", "no_usable", "stale", "not_configured"]) {
      state.suggest = { ok: false, code };
      expect(await redirectOf(ai.suggestRepliesAction(suggestForm())), code).toBe(`/inbox/${THREAD}?sr_error=${code}#suggested-replies`);
    }
    for (const code of ["account_disconnected", "not_found"]) {
      state.suggest = { ok: false, code };
      expect(await redirectOf(ai.suggestRepliesAction(suggestForm())), code).toBe("/inbox?notice=account_disconnected");
    }
  });

  it("a database error is logged content-free and replaced by the fixed error (no redirect)", async () => {
    state.fail = true;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const err = await ai.suggestRepliesAction(suggestForm()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TaskActionError);
      expect(log.mock.calls).toEqual([["task action failed", { action: "suggestReplies", error: "Error", code: "08006" }]]);
      expect(JSON.stringify(log.mock.calls)).not.toContain(MARKER);
      expect(state.revalidated).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  it("the AI runtime is loaded with a dynamic import (AC10), never statically", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../src/app/(app)/inbox/[threadId]/ai-actions.ts", import.meta.url), "utf8");
    expect(src).toMatch(/const \{ suggestRepliesNow \} = await import\("@\/lib\/ai\/runtime"\);/);
    expect(src).not.toMatch(/^import [^;]*from "@\/lib\/ai\//m);
    // The redirect is outside the guarded call.
    // Send-as-assistant (plan §4.6, deliberate): the owner's sender choice is passed on only when it is "assistant".
    expect(src).toMatch(/const result = await guardedWrite\("suggestReplies", \(\) => suggestRepliesNow\(\{ userId: user\.id, threadId, \.\.\.chosen\(sender\.data\) \}\)\);\n/);
  });
});
