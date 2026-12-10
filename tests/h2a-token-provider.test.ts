import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectedAccount } from "@/db/schema";

// H2a round 2 (tester D1, plan v1.1 A.3 "at most one token refresh per click"): googleTokenProvider
// is single-flight. getAccessToken is replaced by a counted fake; forced = called with a null expiry.

const state = vi.hoisted(() => ({
  calls: [] as { forced: boolean }[],
  next: [] as (() => Promise<string>)[],
  n: 0,
}));
vi.mock("@/db", () => ({ db: () => ({}) }));
vi.mock("@/lib/env", () => ({ env: () => ({ ALEX_ENCRYPTION_KEY: "k" }) }));
vi.mock("@/lib/google", () => ({ googleClient: () => ({}) }));
vi.mock("@/lib/accounts", () => ({
  getAccessToken: async (_db: unknown, account: { accessTokenExpiresAt: Date | null }) => {
    state.calls.push({ forced: account.accessTokenExpiresAt === null });
    const step = state.next.shift();
    if (step) return step();
    await new Promise((r) => setTimeout(r, 5));
    return `tok${++state.n}`;
  },
}));

const { googleTokenProvider } = await import("@/lib/google-api");
const account = { id: "a", accessTokenExpiresAt: new Date(Date.now() - 1000) } as unknown as ConnectedAccount;

beforeEach(() => {
  state.calls = [];
  state.next = [];
  state.n = 0;
});

describe("googleTokenProvider single-flight", () => {
  it("parallel first calls share one fetch; later calls use the cache", async () => {
    const p = googleTokenProvider(account);
    const got = await Promise.all([p(), p(), p(), p(), p()]);
    expect(new Set(got)).toEqual(new Set(["tok1"]));
    expect(await p()).toBe("tok1");
    expect(state.calls).toEqual([{ forced: false }]);
  });

  it("parallel 401s on the same token share one forced refresh; a later 401 on that stale token reuses the new one", async () => {
    const p = googleTokenProvider(account);
    const t = await p();
    const forced = await Promise.all(Array.from({ length: 5 }, () => p({ forceRefresh: true, rejected: t })));
    expect(new Set(forced)).toEqual(new Set(["tok2"]));
    expect(await p({ forceRefresh: true, rejected: t })).toBe("tok2");
    expect(state.calls).toEqual([{ forced: false }, { forced: true }]);
    // A 401 on the new token forces a new refresh (long runs keep working).
    expect(await p({ forceRefresh: true, rejected: "tok2" })).toBe("tok3");
    expect(state.calls).toHaveLength(3);
  });

  it("a forced call during a plain fetch waits for it, then refreshes only if the token is still the rejected one", async () => {
    const p = googleTokenProvider(account);
    const first = p();
    const forcedOld = p({ forceRefresh: true, rejected: "older" });
    expect(await first).toBe("tok1");
    expect(await forcedOld).toBe("tok1");
    expect(state.calls).toEqual([{ forced: false }]);
    const forcedSame = await Promise.all([p(), p({ forceRefresh: true, rejected: "tok1" })]);
    expect(forcedSame).toEqual(["tok1", "tok2"]);
  });

  it("a failing fetch rejects every sharer once, isn't cached, and the next call tries again", async () => {
    const p = googleTokenProvider(account);
    const boom = Object.assign(new Error("x"), { name: "ReauthRequiredError" });
    state.next.push(async () => {
      await new Promise((r) => setTimeout(r, 5));
      throw boom;
    });
    const results = await Promise.allSettled([p(), p(), p()]);
    expect(results.every((r) => r.status === "rejected" && r.reason === boom)).toBe(true);
    expect(state.calls).toHaveLength(1);
    expect(await p()).toBe("tok1");
    expect(state.calls).toHaveLength(2);
  });

  it("a forced call without `rejected` still forces (unless one is already in flight)", async () => {
    const p = googleTokenProvider(account);
    await p();
    const both = await Promise.all([p({ forceRefresh: true }), p({ forceRefresh: true })]);
    expect(both).toEqual(["tok2", "tok2"]);
    expect(await p({ forceRefresh: true })).toBe("tok3");
    expect(state.calls.map((c) => c.forced)).toEqual([false, true, true]);
  });
});

describe("the 401 retries pass the rejected token", () => {
  it("Gmail client: five parallel reads that all get a 401 on one token (staggered, some after the refresh) cause one forced refresh", async () => {
    const { createGmailClient } = await import("@/lib/gmail/client");
    const p = googleTokenProvider(account);
    let first = 0;
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string>).Authorization;
      // The 401s on tok1 arrive 0, 15, 30, 45, 60 ms apart; a refresh takes about 5 ms.
      await new Promise((r) => setTimeout(r, auth === "Bearer tok1" ? 2 + 15 * first++ : 1));
      return auth === "Bearer tok1"
        ? new Response("{}", { status: 401 })
        : new Response(JSON.stringify({ id: "m1", threadId: "t1", labelIds: ["INBOX"] }), { status: 200 });
    };
    const client = createGmailClient(p, fetchImpl);
    const got = await Promise.all(Array.from({ length: 5 }, () => client.getMessageMinimal("m1")));
    expect(got).toHaveLength(5);
    expect(state.calls).toEqual([{ forced: false }, { forced: true }]);
  });

  it("label change: a 401 passes the token it used as `rejected`", async () => {
    const { modifyInboxLabel } = await import("@/lib/gmail/archive");
    const asked: unknown[] = [];
    let n = 0;
    const getToken = async (o?: unknown) => (asked.push(o), `t${++n}`);
    const statuses = [401, 204];
    const fetchImpl = async () => new Response(null, { status: statuses.shift()! });
    expect(await modifyInboxLabel(getToken, { ids: ["a1"], change: "unarchive" }, fetchImpl)).toEqual({ kind: "ok" });
    expect(asked).toEqual([undefined, { forceRefresh: true, rejected: "t1" }]);
  });
});
