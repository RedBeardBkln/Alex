import { beforeEach, describe, expect, it, vi } from "vitest";
import "./setup-env";

// H2a (coder), plan §4.8 "Action-level": every wrapped Server Action write in queue/actions.ts,
// (app)/actions.ts and ai-actions.ts, with a service mock that throws an error carrying a marker in
// its message and cause. Asserts exactly one content-free console.error ({action, error, code}) and a
// thrown ActionError with the fixed message and no cause (AC2, AC3). Plus the Accounts-page guards
// (B10, Q4; AC1): no Origin or a foreign one is refused before any read or write. No database, no
// Google, no SDK: all mocked.

const MARKER = "MARKER-7f3c <secret@example.test> Lunch on Wednesday";
const ITEM = "55555555-5555-4555-8555-555555555555";
const THREAD = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = "44444444-4444-4444-8444-444444444444";
const PARENT = "66666666-6666-4666-8666-666666666666";
const HASH = "a".repeat(64);

const state = vi.hoisted(() => ({
  origin: "https://alex.example.com" as string | null,
  user: { id: "33333333-3333-4333-8333-333333333333", email: "owner@example.test" } as { id: string; email: string } | null,
  /** Which mocked call throws the marker error (by name), or null. */
  throwIn: null as string | null,
  calls: [] as string[],
}));

function markerError(): Error {
  return Object.assign(new Error(`Failed query: insert ${"MARKER-7f3c <secret@example.test> Lunch on Wednesday"}`), {
    cause: Object.assign(new Error("MARKER-7f3c <secret@example.test> Lunch on Wednesday"), { code: "23505" }),
  });
}

/** A mocked service function: records the call, throws the marker error if chosen, else returns `ok`. */
function svc<T>(name: string, ok: T) {
  return async (..._args: unknown[]) => {
    state.calls.push(name);
    if (state.throwIn === name) throw markerError();
    return ok;
  };
}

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
    throw new Error("not found");
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/session", () => ({
  requireUser: async () => {
    if (!state.user) throw new Redirect("/login");
    return state.user;
  },
  destroySession: async () => undefined,
}));
vi.mock("@/db", async (orig) => ({ ...(await orig<object>()), db: () => ({ mocked: true }) }));
vi.mock("@/lib/approvals/service", async (orig) => ({
  ...(await orig<object>()),
  proposeReply: svc("proposeReply", { ok: true, itemId: "11111111-1111-4111-8111-111111111111" }),
  proposeNewMessage: svc("proposeNewMessage", { ok: true, itemId: "11111111-1111-4111-8111-111111111111" }),
  editItem: svc("editItem", { ok: true }),
  rejectItem: svc("rejectItem", true),
  cancelItem: svc("cancelItem", true),
  markNotSent: svc("markNotSent", true),
}));
vi.mock("@/lib/approvals/execute", () => ({ approveAndSend: svc("approveAndSend", { kind: "executed", outcome: { kind: "succeeded" } }) }));
vi.mock("@/lib/approvals/reconcile", () => ({ reconcileApprovals: svc("reconcileApprovals", { checked: 1, found: 1, markedUnknown: 0, errors: 0 }) }));
vi.mock("@/lib/approvals/runtime", () => ({
  approvalExecutorDeps: () => ({}),
  approvalReconcileDeps: () => ({}),
  messageIdHost: () => "alex.example.com",
}));
vi.mock("@/lib/ai/runtime", () => ({
  draftReplyNow: svc("draftReplyNow", { ok: true, itemId: "11111111-1111-4111-8111-111111111111" }),
  triageThreadOnDemand: svc("triageThreadOnDemand", "triaged"),
  suggestRepliesNow: svc("suggestRepliesNow", { ok: true }),
}));
vi.mock("@/lib/accounts", async (orig) => ({
  ...(await orig<object>()),
  getAccount: async () => {
    state.calls.push("getAccount");
    return { id: ACCOUNT, userId: "33333333-3333-4333-8333-333333333333", email: "work@example.test", provider: "google", label: "personal", refreshTokenEnc: null, accessTokenEnc: null };
  },
  setLabel: svc("setLabel", true),
  deleteAccount: svc("deleteAccount", undefined),
}));
vi.mock("@/lib/audit", () => ({ audit: svc("audit", undefined) }));
vi.mock("@/lib/gmail/watch-stop", () => ({ stopWatchBeforeDisconnect: svc("stopWatch", undefined) }));
vi.mock("@/lib/gmail/runtime", () => ({ gmailClientFor: () => ({}) }));
vi.mock("@/lib/google-api", async (orig) => ({ ...(await orig<object>()), checkGoogleConnection: svc("checkGoogleConnection", { gmailMessagesTotal: 1, calendars: 1 }) }));

const queue = await import("@/app/(app)/queue/actions");
const app = await import("@/app/(app)/actions");
const ai = await import("@/app/(app)/inbox/[threadId]/ai-actions");
const { ActionError, ACTION_ERROR_MESSAGE } = await import("@/lib/action-errors");

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

beforeEach(() => {
  state.origin = "https://alex.example.com";
  state.user = { id: "33333333-3333-4333-8333-333333333333", email: "owner@example.test" };
  state.throwIn = null;
  state.calls = [];
});

/** Runs `run` with console.error captured; returns what it threw and the console calls. */
async function capture(run: () => Promise<unknown>): Promise<{ thrown: unknown; logs: unknown[][] }> {
  const logs: unknown[][] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void logs.push(a));
  try {
    const thrown = await run().then(
      () => null,
      (e: unknown) => e,
    );
    return { thrown, logs };
  } finally {
    spy.mockRestore();
  }
}

function expectContentFree(result: { thrown: unknown; logs: unknown[][] }, action: string) {
  expect(result.thrown, action).toBeInstanceOf(ActionError);
  const e = result.thrown as Error;
  expect(e.message).toBe(ACTION_ERROR_MESSAGE);
  expect(e.cause).toBeUndefined();
  expect(e.name).toBe("ActionError");
  expect(JSON.stringify({ m: e.message, s: e.stack })).not.toContain("MARKER");
  expect(result.logs, action).toHaveLength(1);
  expect(result.logs[0]).toEqual(["server action failed", { action, error: "Error", code: "23505" }]);
  expect(JSON.stringify(result.logs)).not.toMatch(/MARKER|secret@|Wednesday/);
}

const replyFields = { threadId: THREAD, parentMessageId: PARENT, to: "a@example.org", cc: "", subject: "Re: x", bodyText: "ok" };

describe("AC2: every wrapped write is logged content-free and replaced by ActionError", () => {
  const cases: [string, string, () => Promise<unknown>][] = [
    ["proposeReply", "proposeReply", () => queue.proposeReplyAction(form(replyFields))],
    ["proposeReply", "proposeReply", () => queue.proposeReplyFormAction(null, form(replyFields))],
    ["proposeNewMessage", "proposeNewMessage", () => queue.proposeNewMessageFormAction(null, form({ accountId: ACCOUNT, to: "a@example.org", subject: "s", bodyText: "b" }))],
    ["editItem", "editItem", () => queue.editItemAction(form({ itemId: ITEM, revision: "1", to: "a@example.org", subject: "s", bodyText: "b" }))],
    ["approveAndSend", "approveItem", () => queue.approveItemAction(form({ itemId: ITEM, revision: "1", contentHash: HASH }))],
    ["rejectItem", "rejected", () => queue.rejectItemAction(form({ itemId: ITEM }))],
    ["cancelItem", "cancelled", () => queue.cancelItemAction(form({ itemId: ITEM }))],
    ["markNotSent", "marked_not_sent", () => queue.markNotSentAction(form({ itemId: ITEM }))],
    ["reconcileApprovals", "recheckItem", () => queue.recheckItemAction(form({ itemId: ITEM }))],
    ["setLabel", "updateLabel", () => app.updateLabel(form({ accountId: ACCOUNT, label: "business" }))],
    ["audit", "updateLabel", () => app.updateLabel(form({ accountId: ACCOUNT, label: "business" }))],
    ["audit", "disconnect", () => app.disconnect(form({ accountId: ACCOUNT }))],
    ["draftReplyNow", "draftReply", () => ai.draftReplyAction(form({ threadId: THREAD }))],
    ["triageThreadOnDemand", "triageThread", () => ai.triageThreadAction(form({ threadId: THREAD }))],
  ];
  for (const [throwIn, action, run] of cases) {
    it(`${action} (${throwIn} throws)`, async () => {
      state.throwIn = throwIn;
      const result = await capture(run);
      expect(state.calls).toContain(throwIn);
      expectContentFree(result, action);
    });
  }

  it("disconnect: deleteAccount throws 40P01 every time: one content-free log, the failure audit, then ActionError (AC3)", async () => {
    state.throwIn = "deleteAccount";
    const result = await capture(() => app.disconnect(form({ accountId: ACCOUNT })));
    expect(result.thrown).toBeInstanceOf(ActionError);
    expect((result.thrown as Error).cause).toBeUndefined();
    expect(result.logs).toEqual([["server action failed", { action: "disconnect", error: "Error", code: "23505" }]]);
    // The failure audit ran after the delete, and nothing after it (no account.disconnected).
    expect(state.calls.slice(state.calls.indexOf("deleteAccount"))).toEqual(["deleteAccount", "audit"]);
  });

  it("the success paths still redirect (the wrapper doesn't swallow redirects)", async () => {
    await expect(queue.rejectItemAction(form({ itemId: ITEM }))).rejects.toMatchObject({ url: `/queue/${ITEM}?notice=rejected` });
    await expect(queue.approveItemAction(form({ itemId: ITEM, revision: "1", contentHash: HASH }))).rejects.toMatchObject({ url: `/queue/${ITEM}?notice=sent` });
    await expect(queue.recheckItemAction(form({ itemId: ITEM }))).rejects.toMatchObject({ url: `/queue/${ITEM}?notice=found` });
    await expect(ai.triageThreadAction(form({ threadId: THREAD }))).rejects.toMatchObject({ url: `/inbox/${THREAD}?ai_triage=triaged#ai` });
    await expect(ai.draftReplyAction(form({ threadId: THREAD }))).rejects.toMatchObject({ url: "/queue/11111111-1111-4111-8111-111111111111" });
    await app.updateLabel(form({ accountId: ACCOUNT, label: "business" }));
    await app.disconnect(form({ accountId: ACCOUNT }));
    expect(state.calls.filter((c) => c === "audit")).toHaveLength(2);
  });

  it("a zod refusal is not wrapped and reaches no service (thrown before any write)", async () => {
    const result = await capture(() => queue.rejectItemAction(form({ itemId: "not-a-uuid" })));
    expect(result.thrown).not.toBeInstanceOf(ActionError);
    expect(result.logs).toEqual([]);
    expect(state.calls).toEqual([]);
  });
});

describe("AC1: the Accounts-page actions check sign-in and the Origin first (B10, Q4)", () => {
  const run = {
    updateLabel: () => app.updateLabel(form({ accountId: ACCOUNT, label: "business" })),
    disconnect: () => app.disconnect(form({ accountId: ACCOUNT })),
    testConnection: () => app.testConnection(null, form({ accountId: ACCOUNT })),
  };
  for (const [name, call] of Object.entries(run)) {
    it(`${name}: no Origin or a foreign Origin is refused before any read or write; signed out goes to /login`, async () => {
      for (const origin of [null, "https://evil.example.net", "null", "https://alex.example.com.evil.example.net"]) {
        state.origin = origin;
        await expect(call(), String(origin)).rejects.toThrow("Request origin not allowed");
      }
      state.origin = "https://alex.example.com";
      state.user = null;
      await expect(call()).rejects.toMatchObject({ url: "/login" });
      expect(state.calls).toEqual([]);
    });
  }

  it("with the app's Origin each one proceeds", async () => {
    await app.updateLabel(form({ accountId: ACCOUNT, label: "business" }));
    expect(state.calls).toEqual(["setLabel", "audit"]);
    state.calls = [];
    expect(await app.testConnection(null, form({ accountId: ACCOUNT }))).toMatchObject({ ok: true });
    expect(state.calls).toEqual(["getAccount", "checkGoogleConnection"]);
  });

  it("testConnection logs only the class name when the check fails (B4)", async () => {
    state.throwIn = "checkGoogleConnection";
    const result = await capture(() => app.testConnection(null, form({ accountId: ACCOUNT })));
    expect(result.thrown).toBeNull();
    expect(result.logs).toEqual([["Connection check failed", { accountId: ACCOUNT, error: "Error" }]]);
  });

  it("signOut keeps working without the Origin check (it must work with an expired session)", async () => {
    state.origin = null;
    state.user = null;
    await expect(app.signOut()).rejects.toMatchObject({ url: "/login" });
  });
});
