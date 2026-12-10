import { beforeEach, describe, expect, it, vi } from "vitest";
import "./setup-env";

// H2a (tester, round 1), no database:
// - the four approved notice texts (01a Round 2, word for word from plan v1.1 A.5): tripwire;
// - restoreThreadAction's redirect for each new UnarchiveResult, from every view;
// - checkArchivedLabels with the REAL createGmailClient + fetchWithSignal + googleRequest (only global
//   fetch faked): the deadline and the first failure abort the fetch itself; fetchWithSignal keeps
//   googleRequest's own per-request signal; edge inputs (empty, duplicate ids).

const state = vi.hoisted(() => ({
  row: null as null | { kind: "dismissed" | "archived" },
  result: "restored" as string,
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ origin: "https://alex.example.com" }) }));
vi.mock("next/navigation", () => ({
  redirect: (u: string) => {
    throw new Error(`REDIRECT ${u}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/session", () => ({ requireUser: async () => ({ id: "33333333-3333-4333-8333-333333333333", email: "owner@example.test" }) }));
vi.mock("@/db", async (orig) => ({ ...(await orig<object>()), db: () => ({ mocked: true }) }));
vi.mock("@/lib/inbox/dismissals", async (orig) => ({ ...(await orig<object>()), dismissalRow: async () => state.row, restoreDismissed: async () => state.result }));
vi.mock("@/lib/inbox/archive", async (orig) => ({ ...(await orig<object>()), unarchiveThread: async () => state.result }));

const THREAD = "22222222-2222-4222-8222-222222222222";

describe("approved notice texts (01a Round 2, plan v1.1 A.5) - tripwire", () => {
  it("the four keys carry exactly the approved words", async () => {
    const { DISMISS_NOTICES, UNDO_NOTICES } = await import("@/app/(app)/inbox/dismiss-notices");
    expect({
      restore_check_failed: DISMISS_NOTICES.restore_check_failed,
      restore_too_large: DISMISS_NOTICES.restore_too_large,
      restore_all_skipped: DISMISS_NOTICES.restore_all_skipped,
      restored_partly: DISMISS_NOTICES.restored_partly,
    }).toEqual({
      restore_check_failed:
        "Alex couldn't check with Gmail where this conversation's messages are now, so nothing was moved back to the Gmail Inbox. It's still archived, in Gmail and in Alex. Try again in a few minutes.",
      restore_too_large:
        "This conversation has more than 100 archived messages, too many for Alex to check before moving them back. Nothing was changed; you can move it back to the Inbox in Gmail.",
      restore_all_skipped:
        "Every archived message in this conversation is now in Gmail's Trash or Spam, or was deleted, so Alex didn't move anything back to the Gmail Inbox. It's no longer listed under Dismissed.",
      restored_partly:
        "Restored. The conversation is back in the Inbox, in Gmail and in Alex. Messages from it that are now in Gmail's Trash or Spam, or were deleted, were left where they are.",
    });
    expect(UNDO_NOTICES.has("restored_partly")).toBe(false);
  });
});

describe("restoreThreadAction redirects for the new results (v1.1 A.5 wiring)", () => {
  const form = (from: string) => {
    const f = new FormData();
    f.set("threadId", THREAD);
    f.set("from", from);
    return f;
  };
  async function urlFor(result: string, from: string) {
    state.row = { kind: "archived" };
    state.result = result;
    const { restoreThreadAction } = await import("@/app/(app)/inbox/actions");
    const err = await restoreThreadAction(form(from)).then(
      () => null,
      (e: unknown) => e as Error,
    );
    return /^REDIRECT (.*)$/.exec(err?.message ?? "")?.[1] ?? `no redirect: ${String(err)}`;
  }
  beforeEach(() => {
    state.row = null;
  });

  it("restored_partly lands exactly where restored does, from every view", async () => {
    for (const from of ["all", "needs_reply", "dismissed", "thread"]) {
      expect(await urlFor("restored_partly", from), from).toBe((await urlFor("restored", from)).replace("notice=restored", "notice=restored_partly"));
    }
    expect(await urlFor("restored_partly", "dismissed")).toBe("/inbox?view=dismissed&notice=restored_partly");
    expect(await urlFor("restored_partly", "thread")).toBe(`/inbox/${THREAD}?notice=restored_partly`);
  });

  it("restore_check_failed, restore_too_large and restore_all_skipped are shown as notices (thread page or the list view)", async () => {
    for (const r of ["restore_check_failed", "restore_too_large", "restore_all_skipped"]) {
      expect(await urlFor(r, "thread")).toBe(`/inbox/${THREAD}?notice=${r}`);
      expect(await urlFor(r, "dismissed")).toBe(`/inbox?view=dismissed&notice=${r}`);
      expect(await urlFor(r, "all")).toBe(`/inbox?notice=${r}`);
    }
  });
});

describe("checkArchivedLabels with the real Gmail client and fetchWithSignal (only fetch faked)", () => {
  type Hang = { id: string; signal: AbortSignal | null | undefined; aborted: boolean };
  let hangs: Hang[];
  let answers: Map<string, number | "hang">;
  beforeEach(() => {
    hangs = [];
    answers = new Map();
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const id = /\/messages\/([^/?]+)/.exec(String(url))?.[1] ?? "?";
      const a = answers.get(id) ?? 200;
      if (a === "hang") {
        const h: Hang = { id, signal: init?.signal, aborted: false };
        hangs.push(h);
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener("abort", () => {
            h.aborted = true;
            reject(init.signal!.reason);
          }),
        );
      }
      return new Response(JSON.stringify({ id, threadId: "t", labelIds: [] }), { status: a });
    });
    return () => vi.unstubAllGlobals();
  });
  async function check(ids: string[], opts: { deadlineMs?: number } = {}) {
    const { checkArchivedLabels, fetchWithSignal } = await import("@/lib/inbox/restore-check");
    const { createGmailClient } = await import("@/lib/gmail/client");
    return checkArchivedLabels((signal) => createGmailClient(async () => "tok", fetchWithSignal(signal)), ids, opts);
  }

  it("deadline: the fetch's own signal is aborted (not only the wait), code timeout", async () => {
    answers.set("a1", "hang");
    answers.set("a2", "hang");
    const t0 = Date.now();
    expect(await check(["a1", "a2"], { deadlineMs: 150 })).toEqual({ kind: "failed", code: "timeout" });
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(hangs.map((h) => [h.id, h.aborted])).toEqual([
      ["a1", true],
      ["a2", true],
    ]);
  });

  it("first failure (403) aborts the other running fetches; none starts after it", async () => {
    for (const id of ["b1", "b2", "b3", "b4"]) answers.set(id, "hang");
    answers.set("b5", 403);
    for (const id of ["b6", "b7"]) answers.set(id, 200);
    expect(await check(["b1", "b2", "b3", "b4", "b5", "b6", "b7"])).toEqual({ kind: "failed", code: "gmail_403" });
    expect(hangs.every((h) => h.aborted)).toBe(true);
    expect(hangs).toHaveLength(4);
  });

  it("fetchWithSignal keeps the request's own signal (googleRequest's per-request timeout) as well as the phase signal", async () => {
    const { fetchWithSignal } = await import("@/lib/inbox/restore-check");
    let got: AbortSignal | undefined;
    vi.stubGlobal("fetch", async (_u: string, init?: RequestInit) => {
      got = init?.signal ?? undefined;
      return new Response("{}");
    });
    const phase = new AbortController();
    const own = new AbortController();
    await fetchWithSignal(phase.signal)("https://gmail.googleapis.com/x", { signal: own.signal });
    expect(got!.aborted).toBe(false);
    own.abort();
    expect(got!.aborted).toBe(true);
    await fetchWithSignal(phase.signal)("https://gmail.googleapis.com/x", { signal: new AbortController().signal });
    phase.abort();
    expect(got!.aborted).toBe(true);
    // No init signal at all: the phase signal alone.
    const p2 = new AbortController();
    await fetchWithSignal(p2.signal)("https://gmail.googleapis.com/x");
    expect(got).toBe(p2.signal);
  });

  it("edge inputs: no ids -> ok with nothing kept and no fetch; duplicate ids are read twice and kept twice (recorded)", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      calls++;
      const id = /\/messages\/([^/?]+)/.exec(String(url))?.[1];
      return new Response(JSON.stringify({ id, threadId: "t", labelIds: [] }));
    });
    expect(await check([])).toEqual({ kind: "ok", keep: [], skipped: 0 });
    expect(calls).toBe(0);
    const dup = await check(["d1", "d1"]);
    expect(dup.kind).toBe("ok");
    expect(calls).toBe(2);
  });
});
