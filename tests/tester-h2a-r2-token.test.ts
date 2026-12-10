import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_KEY } from "./setup-env";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { ReauthRequiredError } from "@/lib/accounts";
import { decrypt, encrypt } from "@/lib/crypto";
import { modifyInboxLabel } from "@/lib/gmail/archive";
import { createGmailClient, GmailApiError } from "@/lib/gmail/client";
import { sendRawMessage } from "@/lib/gmail/send";
import { GOOGLE_SCOPES } from "@/lib/google";
import { googleTokenProvider } from "@/lib/google-api";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// H2a round 2 (tester): the single-flight googleTokenProvider with the REAL getAccessToken and the
// database (only arctic's refresh and global fetch are faked). The provider is shared by sync runs,
// sends and Undo/Restore, so this probes the wider behaviour: shared failures, invalid_grant,
// stale `rejected`, a 401 on the new token, per-account isolation, the client's one retry, the
// label change's one retry, and the send path's single request. Constructed data only.

const state = vi.hoisted(() => ({
  db: null as unknown,
  /** Every refresh: the refresh token it used. */
  refreshes: [] as string[],
  /** Queue of behaviours for the next refreshes; default: succeed after 20 ms. */
  plan: [] as ("ok" | "fail" | "invalid_grant")[],
  gate: null as Promise<void> | null,
}));
vi.mock("@/db", async (orig) => ({ ...(await orig<object>()), db: () => state.db }));
vi.mock("@/lib/google", async (orig) => {
  const real = await orig<typeof import("@/lib/google")>();
  return {
    ...real,
    googleClient: () => ({
      refreshAccessToken: async (rt: string) => {
        state.refreshes.push(rt);
        const n = state.refreshes.length;
        const step = state.plan.shift() ?? "ok";
        if (state.gate) await state.gate;
        await new Promise((r) => setTimeout(r, 20));
        if (step === "fail") throw new Error("network down");
        if (step === "invalid_grant") throw Object.assign(new Error("invalid_grant"), { code: "invalid_grant" });
        return { accessToken: () => `${rt}-new${n}`, accessTokenExpiresAt: () => new Date(Date.now() + 3600_000) };
      },
      revokeToken: async () => undefined,
    }),
  };
});

describe.skipIf(!testDbUrl)("H2a round 2: single-flight token provider (real getAccessToken, Postgres)", () => {
  let client: Awaited<ReturnType<typeof openTestDb>>["client"];
  let database: Database;
  let a: ConnectedAccount;
  let b: ConnectedAccount;

  beforeAll(async () => {
    ({ client, database } = await openTestDb());
    state.db = database;
  });
  afterAll(async () => {
    await client.end();
  });
  beforeEach(async () => {
    await database.delete(schema.users);
    const u = await makeUser(database);
    a = await account(u.id, "work@example.com", "rtA");
    b = await account(u.id, "home@example.com", "rtB");
    state.refreshes = [];
    state.plan = [];
    state.gate = null;
  });
  afterEach(() => vi.unstubAllGlobals());

  /** An account whose stored access token ("acc-<rt>") has expired, with its own refresh token. */
  async function account(uid: string, email: string, rt: string, expired = true) {
    const acc = await makeGoogleAccount(database, uid, { email });
    const [row] = await database
      .update(schema.connectedAccounts)
      .set({
        scopes: Object.values(GOOGLE_SCOPES),
        refreshTokenEnc: encrypt(rt, TEST_KEY),
        accessTokenEnc: encrypt(`acc-${rt}`, TEST_KEY),
        accessTokenExpiresAt: new Date(Date.now() + (expired ? -60_000 : 3600_000)),
      })
      .where(eq(schema.connectedAccounts.id, acc.id))
      .returning();
    return row!;
  }
  const row = async (id: string) => (await database.select().from(schema.connectedAccounts).where(eq(schema.connectedAccounts.id, id)))[0]!;
  const settle = <T>(p: Promise<T>) => p.then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e }));

  it("a failed shared refresh fails every sharer with the same error and isn't cached; the next call refreshes again", async () => {
    const p = googleTokenProvider(a);
    state.plan = ["fail"];
    const r = await Promise.all(Array.from({ length: 6 }, () => settle(p())));
    expect(state.refreshes).toEqual(["rtA"]);
    expect(r.every((x) => !x.ok)).toBe(true);
    expect(new Set(r.map((x) => (x as { e: unknown }).e)).size).toBe(1);
    expect((await row(a.id)).status).toBe("active");
    expect(await p()).toBe("rtA-new2");
    expect(await Promise.all([p(), p()])).toEqual(["rtA-new2", "rtA-new2"]);
    expect(state.refreshes).toHaveLength(2);
    expect(decrypt((await row(a.id)).accessTokenEnc!, TEST_KEY)).toBe("rtA-new2");
  });

  it("a failed shared FORCED refresh fails every sharer and isn't cached: a later 401 with the same rejected token forces again", async () => {
    const p = googleTokenProvider(await account((await row(a.id)).userId, "fresh@example.com", "rtF", false));
    const t = await p();
    expect(t).toBe("acc-rtF");
    expect(state.refreshes).toEqual([]);
    state.plan = ["fail"];
    const r = await Promise.all(Array.from({ length: 5 }, () => settle(p({ forceRefresh: true, rejected: t }))));
    expect(r.every((x) => !x.ok)).toBe(true);
    expect(state.refreshes).toHaveLength(1);
    // The rejected token is still the cached one: a plain call returns it (no refresh), a forced one refreshes.
    expect(await p()).toBe("acc-rtF");
    expect(await p({ forceRefresh: true, rejected: t })).toBe("rtF-new2");
    expect(state.refreshes).toHaveLength(2);
  });

  it("invalid_grant: parallel plain and parallel forced callers -> ONE refresh, all get ReauthRequiredError, account reauth_required", async () => {
    const p = googleTokenProvider(a);
    state.plan = ["invalid_grant"];
    const r = await Promise.all(Array.from({ length: 5 }, () => settle(p())));
    expect(r.every((x) => !x.ok && x.e instanceof ReauthRequiredError)).toBe(true);
    expect(state.refreshes).toHaveLength(1);
    expect((await row(a.id)).status).toBe("reauth_required");

    const fresh = await account((await row(a.id)).userId, "f2@example.com", "rtG", false);
    const q = googleTokenProvider(fresh);
    const t = await q();
    state.plan = ["invalid_grant"];
    state.refreshes = [];
    const updates: number[] = [];
    const r2 = await Promise.all(Array.from({ length: 5 }, () => settle(q({ forceRefresh: true, rejected: t }))));
    updates.push(state.refreshes.length);
    expect(r2.every((x) => !x.ok && x.e instanceof ReauthRequiredError)).toBe(true);
    expect(updates).toEqual([1]);
    expect((await row(fresh.id)).status).toBe("reauth_required");
  });

  it("a stale `rejected` returns the newer token without a refresh; a 401 on the new token forces a fresh refresh", async () => {
    const p = googleTokenProvider(a);
    const t1 = await p();
    expect(t1).toBe("rtA-new1");
    const t2 = await p({ forceRefresh: true, rejected: t1 });
    expect(t2).toBe("rtA-new2");
    expect(await p({ forceRefresh: true, rejected: t1 })).toBe(t2);
    expect(await p({ forceRefresh: true, rejected: "acc-rtA" })).toBe(t2);
    expect(state.refreshes).toHaveLength(2);
    expect(await p({ forceRefresh: true, rejected: t2 })).toBe("rtA-new3");
    expect(state.refreshes).toHaveLength(3);
    expect(decrypt((await row(a.id)).accessTokenEnc!, TEST_KEY)).toBe("rtA-new3");
  });

  it("per-account isolation: two accounts refreshing at the same time never share a refresh or a token; each row stores its own", async () => {
    let release!: () => void;
    state.gate = new Promise<void>((r) => (release = r));
    const pa = googleTokenProvider(a);
    const pb = googleTokenProvider(b);
    const all = Promise.all([pa(), pb(), pa(), pb(), pa({ forceRefresh: true, rejected: "x" }), pb({ forceRefresh: true, rejected: "y" })]);
    await new Promise((r) => setTimeout(r, 50));
    release();
    const got = await all;
    // The forced calls (rejecting a token the provider never held) wait for the plain fetch and take its token.
    expect(state.refreshes.sort()).toEqual(["rtA", "rtB"]);
    for (const [i, tok] of got.entries()) expect(tok, String(i)).toMatch(i % 2 === 0 ? /^rtA-/ : /^rtB-/);
    expect(decrypt((await row(a.id)).accessTokenEnc!, TEST_KEY)).toMatch(/^rtA-/);
    expect(decrypt((await row(b.id)).accessTokenEnc!, TEST_KEY)).toMatch(/^rtB-/);
    // Two providers for the SAME account (two runs) don't share in-memory state either.
    state.refreshes = [];
    const p1 = googleTokenProvider(await row(a.id));
    const p2 = googleTokenProvider(await row(a.id));
    await Promise.all([p1(), p2()]);
    expect(state.refreshes).toEqual([]); // the stored token is fresh now: no refresh at all
  });

  it("Gmail client: 7 parallel reads, the stored token expired AND the fresh one 401s once -> 2 refreshes total, each read retried at most once", async () => {
    const p = googleTokenProvider(a);
    const seen: string[] = [];
    let bad = "rtA-new1";
    let always401 = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const auth = String((init?.headers as Record<string, string>).Authorization).slice(7);
      seen.push(auth);
      await new Promise((r) => setTimeout(r, 5));
      if (always401 || auth === bad || auth === "acc-rtA") return new Response("{}", { status: 401 });
      const id = /messages\/([^?]+)/.exec(url)![1];
      return new Response(JSON.stringify({ id, threadId: "t", labelIds: [] }), { status: 200 });
    });
    const c = createGmailClient(p);
    const r = await Promise.all(Array.from({ length: 7 }, (_, i) => settle(c.getMessageMinimal(`m${i}`))));
    expect(r.every((x) => x.ok)).toBe(true);
    expect(state.refreshes).toHaveLength(2);
    expect(seen.length).toBe(14);
    // Later, the current token 401s for every request: one forced refresh, then success.
    bad = "rtA-new2";
    const r2 = await Promise.all(Array.from({ length: 5 }, (_, i) => settle(c.getMessageMinimal(`n${i}`))));
    expect(r2.every((x) => x.ok)).toBe(true);
    expect(state.refreshes).toHaveLength(3);
    // A token Gmail keeps refusing: exactly one retry per request, then GmailApiError 401.
    // (createGmailClient captured the stubbed fetch at creation, so switch the stub mode instead.)
    always401 = true;
    const before = state.refreshes.length;
    const e = await settle(c.getMessageMinimal("z1"));
    expect(!e.ok && e.e instanceof GmailApiError && e.e.status === 401).toBe(true);
    expect(seen.slice(-2)).toEqual(["rtA-new3", "rtA-new4"]);
    expect(state.refreshes.length - before).toBe(1);
  });

  it("label change (modifyInboxLabel): one retry with `rejected`, then failed gmail_401; a stale-rejected retry reuses the newer token", async () => {
    const p = googleTokenProvider(a);
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (_u: string, init?: RequestInit) => {
      posts.push(String((init?.headers as Record<string, string>).Authorization).slice(7));
      return new Response("", { status: 401 });
    });
    expect(await modifyInboxLabel(p, { ids: ["m1"], change: "unarchive" })).toEqual({ kind: "failed", code: "gmail_401" });
    expect(posts).toEqual(["rtA-new1", "rtA-new2"]);
    expect(state.refreshes).toHaveLength(2);
  });

  it("send: exactly one request even on 401 (no retry, no forced refresh), and an expired token is refreshed once for parallel sends", async () => {
    const p = googleTokenProvider(a);
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (_u: string, init?: RequestInit) => {
      posts.push(String((init?.headers as Record<string, string>).Authorization).slice(7));
      return new Response("{}", { status: 401 });
    });
    const [o1, o2] = await Promise.all([sendRawMessage(p, { raw: "eA", threadId: null }), sendRawMessage(p, { raw: "eB", threadId: null })]);
    expect(o1).toMatchObject({ kind: "failed", status: 401 });
    expect(o2).toMatchObject({ kind: "failed", status: 401 });
    expect(posts).toEqual(["rtA-new1", "rtA-new1"]);
    expect(state.refreshes).toHaveLength(1);
    // Refresh failure before a send: no request at all.
    const q = googleTokenProvider(b);
    state.plan = ["invalid_grant"];
    posts.length = 0;
    expect(await sendRawMessage(q, { raw: "eC", threadId: null })).toEqual({ kind: "failed", code: "reauth_required", status: null });
    expect(posts).toEqual([]);
  });

  it("recorded: a forced call waiting on a plain fetch that ends in invalid_grant starts a second refresh (unreachable via the client: it always takes a plain token first)", async () => {
    const p = googleTokenProvider(a);
    state.plan = ["invalid_grant", "invalid_grant"];
    const plain = settle(p());
    const forced = settle(p({ forceRefresh: true, rejected: "never-held" }));
    const [x, y] = await Promise.all([plain, forced]);
    expect(!x.ok && x.e instanceof ReauthRequiredError).toBe(true);
    expect(!y.ok && y.e instanceof ReauthRequiredError).toBe(true);
    expect(state.refreshes).toHaveLength(2);
  });

  it("recorded: a plain call made WHILE a forced refresh runs gets the cached (rejected) token, not the new one", async () => {
    const p = googleTokenProvider(await account((await row(a.id)).userId, "r@example.com", "rtR", false));
    const t = await p();
    let release!: () => void;
    state.gate = new Promise<void>((r) => (release = r));
    const forced = p({ forceRefresh: true, rejected: t });
    await new Promise((r) => setTimeout(r, 10));
    const plain = await p();
    release();
    expect(await forced).toBe("rtR-new1");
    // Costs at most one extra 401 for that request, whose own retry then gets the new token without a refresh.
    expect(plain).toBe(t);
    expect(await p({ forceRefresh: true, rejected: plain })).toBe("rtR-new1");
    expect(state.refreshes).toHaveLength(1);
  });
});
