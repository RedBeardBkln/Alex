import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_KEY } from "./setup-env";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { asc, eq, like, sql } from "drizzle-orm";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount, MailMessage } from "@/db/schema";
import type { ExecutorDeps, Sender } from "@/lib/approvals/execute";
import { getAccessToken, TokenRefreshTimeoutError } from "@/lib/accounts";
import { getOwnItem, proposeNewMessage, proposeReply } from "@/lib/approvals/service";
import { recomputeThread } from "@/lib/gmail/store";
import { GOOGLE_SCOPES } from "@/lib/google";
import { archiveDeps, archiveThread, unarchiveThread } from "@/lib/inbox/archive";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// H2a (tester, round 1), Postgres. What the coder's h2a-* files don't reach:
// 1. Content-free logs with REAL database errors (a plpgsql trigger whose message carries the
//    payload, and drizzle's "Failed query ... params" message), through the real Server Actions:
//    every console method is captured; positive control: the unwrapped service error does carry
//    the marker. Also R2: an error after a successful send (recordOutcome) through the action.
// 2. Undo/Restore through the PRODUCTION wiring (archiveDeps: real createGmailClient, fetchWithSignal,
//    googleRequest, modifyInboxLabel, googleTokenProvider/getAccessToken), with only global fetch and
//    arctic's refresh faked: exact requests, the 401 retry, Gmail reasons never stored, real aborts,
//    a whole-database snapshot (every table but audit_log) unchanged on each failure, and the token
//    refresh count per click (plan v1.1 A.3: "at most one token refresh per click").
// 3. Migration 0011: the SETUP 20.1 pre-check counts exactly the rows the new CHECK refuses.
// 4. Own-key notices on the Accounts page and the queue item page, rendered with a real item.
// 5. B11: a refresh that times out leaves the account usable; the next refresh works.
// Constructed data only (example.com/.org/.test addresses). No live Google.

const ORIGIN = "https://alex.example.com";
const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; email: string; name: string | null; timeZone: string | null } | null,
  exec: null as unknown,
  refreshes: 0,
  /** How arctic's refreshAccessToken behaves (counted in `refreshes`). */
  refresh: null as null | (() => Promise<{ accessToken: string; expiresAt: Date }>),
}));
vi.mock("@/db", async (orig) => ({ ...(await orig<object>()), db: () => state.db }));
vi.mock("@/lib/session", () => ({ requireUser: async () => state.user, currentUser: async () => state.user, destroySession: async () => undefined }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  redirect: (u: string) => {
    throw new Error(`REDIRECT ${u}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ origin: "https://alex.example.com" }) }));
vi.mock("@/lib/approvals/runtime", () => ({
  approvalExecutorDeps: () => state.exec,
  approvalReconcileDeps: () => ({ db: state.db, gmailFor: () => null }),
  messageIdHost: () => "alex.example.com",
}));
vi.mock("@/app/(app)/inbox/[threadId]/message-body", () => ({ MessageBody: () => null }));
vi.mock("@/lib/google", async (orig) => {
  const real = await orig<typeof import("@/lib/google")>();
  return {
    ...real,
    googleClient: () => ({
      refreshAccessToken: async () => {
        state.refreshes++;
        const r = await (state.refresh ?? (async () => ({ accessToken: `fresh${state.refreshes}`, expiresAt: new Date(Date.now() + 3600_000) })))();
        return { accessToken: () => r.accessToken, accessTokenExpiresAt: () => r.expiresAt };
      },
      revokeToken: async () => undefined,
    }),
  };
});

const MARK = { subject: "MARKSUBJ-q9z", body: "MARKBODY-q9z", rcpt: "markrcpt-q9z@example.org" };
const MARK_RE = /MARKSUBJ|MARKBODY|markrcpt/i;

describe.skipIf(!testDbUrl)("H2a tester (Postgres)", () => {
  let client: Awaited<ReturnType<typeof openTestDb>>["client"];
  let database: Database;
  let userId: string;
  let account: ConnectedAccount;
  let gid = 0;
  const base = Date.now() - 3600_000;

  beforeAll(async () => {
    ({ client, database } = await openTestDb());
    state.db = database;
  });
  afterAll(async () => {
    await client.end();
  });
  beforeEach(async () => {
    await database.execute(sql`drop trigger if exists tester_h2a_boom on approval_items`);
    await database.delete(schema.users);
    const u = await makeUser(database);
    userId = u.id;
    state.user = { id: u.id, email: u.email, name: null, timeZone: null };
    account = await googleAccount(userId, "work@example.com");
    state.refreshes = 0;
    state.refresh = null;
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await database.execute(sql`drop trigger if exists tester_h2a_boom on approval_items`);
  });

  async function googleAccount(uid: string, email: string) {
    const acc = await makeGoogleAccount(database, uid, { email });
    const [row] = await database.update(schema.connectedAccounts).set({ scopes: Object.values(GOOGLE_SCOPES) }).where(eq(schema.connectedAccounts.id, acc.id)).returning();
    return row!;
  }

  async function thread(n: number, opts: { ids?: string[]; labels?: string[] } = {}) {
    gid += 1;
    const gt = `tgt${gid}`;
    const [t] = await database
      .insert(schema.mailThreads)
      .values({ userId, accountId: account.id, gmailThreadId: gt, subject: "Lunch", lastMessageAt: new Date(base), messageCount: 1, inInbox: true, hasUnread: false })
      .returning();
    const rows: MailMessage[] = [];
    for (let i = 0; i < n; i++) {
      gid += 1;
      const [row] = await database
        .insert(schema.mailMessages)
        .values({
          userId,
          accountId: account.id,
          threadId: t!.id,
          gmailMessageId: opts.ids?.[i] ?? `tgm${gid}`,
          gmailThreadId: gt,
          internalDate: new Date(base + i * 60_000),
          labelIds: opts.labels ?? ["INBOX", "UNREAD"],
          isSent: false,
          subject: "Lunch",
          fromHeader: "Alice <alice@example.org>",
          toHeader: "work@example.com",
          rfc822MessageId: `<tg${gid}@example.org>`,
          headers: [],
          bodyText: "Are you free on Wednesday?",
        })
        .returning();
      rows.push(row!);
    }
    await recomputeThread(database, t!.id);
    return { id: t!.id, gt, rows };
  }

  const audits = async (prefix: string) =>
    (await database.select().from(schema.auditLog).where(like(schema.auditLog.action, `${prefix}%`)).orderBy(asc(schema.auditLog.createdAt), asc(schema.auditLog.action))).map((a) => ({
      action: a.action,
      detail: a.detail as Record<string, unknown>,
    }));

  /** Every public table except audit_log, rows sorted, as JSON: "no DB change beyond the audit". */
  async function snapshot(): Promise<string> {
    const tables = (await database.execute(sql`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' and table_name <> 'audit_log' order by 1`)) as unknown as { table_name: string }[];
    const out: Record<string, string[]> = {};
    for (const { table_name } of tables) {
      const rows = (await database.execute(sql.raw(`select to_jsonb(t)::text as j from "${table_name}" t`))) as unknown as { j: string }[];
      out[table_name] = rows.map((r) => r.j).sort();
    }
    expect(Object.keys(out)).toContain("thread_dismissals");
    return JSON.stringify(out);
  }

  // ---- 1. content-free logs with real database errors ------------------------------------------------

  describe("B1 with real database errors (AC2, AC3, R2)", () => {
    const methods = ["error", "warn", "log", "info", "debug"] as const;
    async function capture(run: () => Promise<unknown>) {
      const logs: unknown[][] = [];
      const spies = methods.map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push([m, ...a])));
      try {
        const thrown = await run().then(
          () => null,
          (e: unknown) => e,
        );
        return { thrown, logs };
      } finally {
        for (const s of spies) s.mockRestore();
      }
    }
    /** Everything about the thrown error a logger or Next could print. */
    function dump(e: unknown): string {
      if (!(e instanceof Error)) return String(e);
      const own: Record<string, unknown> = {};
      for (const k of Object.getOwnPropertyNames(e)) own[k] = (e as unknown as Record<string, unknown>)[k];
      return JSON.stringify({ own, cause: e.cause === undefined ? null : dump(e.cause), str: String(e) });
    }
    async function trigger(when: string, field: "payload" | "approved_payload") {
      await database.execute(
        sql.raw(`create or replace function tester_h2a_boom() returns trigger language plpgsql as $$ begin raise exception 'tester boom %', NEW.${field}::text; end $$`),
      );
      await database.execute(sql.raw(`create trigger tester_h2a_boom before ${when} on approval_items for each row ${field === "approved_payload" ? "when (NEW.approved_payload is not null)" : ""} execute function tester_h2a_boom()`));
    }
    const form = (fields: Record<string, string | string[]>) => {
      const f = new FormData();
      for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) f.append(k, x);
      return f;
    };
    async function newItem() {
      const r = await proposeNewMessage(database, { userId, accountId: account.id, to: MARK.rcpt, cc: "", subject: MARK.subject, bodyText: MARK.body });
      expect(r.ok).toBe(true);
      return (await getOwnItem(database, userId, (r as { itemId: string }).itemId))!;
    }
    function expectClean(res: { thrown: unknown; logs: unknown[][] }, action: string) {
      expect(res.thrown, action).toBeInstanceOf(Error);
      expect((res.thrown as Error).name).toBe("ActionError");
      expect((res.thrown as Error).cause).toBeUndefined();
      expect(dump(res.thrown)).not.toMatch(MARK_RE);
      expect(JSON.stringify(res.logs)).not.toMatch(MARK_RE);
      expect(res.logs).toHaveLength(1);
      expect(res.logs[0]![0]).toBe("error");
      expect(res.logs[0]![1]).toBe("server action failed");
      const detail = res.logs[0]![2] as Record<string, unknown>;
      expect(Object.keys(detail).sort()).toEqual(["action", "code", "error"]);
      expect(detail.action).toBe(action);
      expect(detail.code).toBe("P0001");
      expect(String(detail.error)).toMatch(/^[A-Za-z]+$/);
    }

    it("positive control: the unwrapped service error does carry the marker (so the checks below are meaningful)", async () => {
      await trigger("insert", "payload");
      const err = await proposeNewMessage(database, { userId, accountId: account.id, to: MARK.rcpt, cc: "", subject: MARK.subject, bodyText: MARK.body }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(dump(err)).toMatch(/MARKSUBJ/);
      expect(dump(err)).toMatch(/markrcpt/);
    });

    it("new message, reply (both forms), edit, approve, reject, cancel: one content-free console.error, ActionError, nothing else printed", async () => {
      const queue = await import("@/app/(app)/queue/actions");
      const t = await thread(1);
      // Items made before any trigger exists.
      const forEdit = await newItem();
      const forApprove = await newItem();
      const forReject = await newItem();
      const forCancel = await newItem();
      await database.update(schema.approvalItems).set({ status: "failed" }).where(eq(schema.approvalItems.id, forCancel.id));
      state.exec = { db: database, send: async () => ({ kind: "failed", code: "x", status: 400 }) } satisfies ExecutorDeps;

      await trigger("insert", "payload");
      expectClean(await capture(() => queue.proposeNewMessageFormAction(null, form({ accountId: account.id, to: MARK.rcpt, subject: MARK.subject, bodyText: MARK.body }))), "proposeNewMessage");
      const reply = { threadId: t.id, parentMessageId: t.rows[0]!.id, to: MARK.rcpt, cc: "", subject: MARK.subject, bodyText: MARK.body };
      expectClean(await capture(() => queue.proposeReplyFormAction(null, form(reply))), "proposeReply");
      expectClean(await capture(() => queue.proposeReplyAction(form(reply))), "proposeReply");
      await database.execute(sql`drop trigger tester_h2a_boom on approval_items`);

      await trigger("update", "payload");
      expectClean(await capture(() => queue.editItemAction(form({ itemId: forEdit.id, revision: String(forEdit.revision), to: MARK.rcpt, subject: `${MARK.subject} 2`, bodyText: MARK.body }))), "editItem");
      expectClean(await capture(() => queue.rejectItemAction(form({ itemId: forReject.id }))), "rejected");
      expectClean(await capture(() => queue.cancelItemAction(form({ itemId: forCancel.id }))), "cancelled");
      await database.execute(sql`drop trigger tester_h2a_boom on approval_items`);

      await trigger("update", "approved_payload");
      expectClean(
        await capture(() => queue.approveItemAction(form({ itemId: forApprove.id, revision: String(forApprove.revision), contentHash: forApprove.contentHash, confirmRecipient: MARK.rcpt }))),
        "approveItem",
      );
      // Nothing was written by any of them.
      expect((await database.select().from(schema.approvalItems)).map((i) => i.status).sort()).toEqual(["failed", "pending", "pending", "pending"]);
    });

    it("R2: the send succeeds, then recording the outcome fails: ActionError, content-free log, one send, the item stays executing (for reconcile/stuck handling)", async () => {
      const queue = await import("@/app/(app)/queue/actions");
      const item = await newItem();
      const sends: string[] = [];
      const send: Sender = async (_a, req) => {
        sends.push(req.raw);
        return { kind: "succeeded", gmailMessageId: "sentm1", gmailThreadId: "sentt1" };
      };
      state.exec = { db: database, send } satisfies ExecutorDeps;
      await database.execute(
        sql.raw(`create or replace function tester_h2a_boom() returns trigger language plpgsql as $$ begin raise exception 'tester boom %', NEW.approved_payload::text; end $$`),
      );
      await database.execute(sql.raw(`create trigger tester_h2a_boom before update on approval_items for each row when (NEW.status = 'succeeded') execute function tester_h2a_boom()`));
      const res = await capture(() => queue.approveItemAction(form({ itemId: item.id, revision: String(item.revision), contentHash: item.contentHash, confirmRecipient: MARK.rcpt })));
      expectClean(res, "approveItem");
      expect(sends).toHaveLength(1);
      const after = (await getOwnItem(database, userId, item.id))!;
      expect(after.status).toBe("executing");
      expect(after.executionId).not.toBeNull();
      expect(after.messageIdHeader).toMatch(/^<alex\./);
    });
  });

  // ---- 2. Undo/Restore through the production wiring ---------------------------------------------------

  describe("B35 through archiveDeps (real client, fetchWithSignal, googleRequest, token provider; fetch faked)", () => {
    type Answer = { status: number; body?: unknown; delayMs?: number } | "hang" | "network";
    let answers: Map<string, Answer>;
    let labels: Map<string, string[]>;
    let gets: { id: string; search: string; method: string; auth: string }[];
    let posts: { path: string; body: unknown }[];
    let abortedReads: string[];
    let inFlight: number;
    let maxInFlight: number;
    let fetchesAfterReturn: number;
    let returned: boolean;

    beforeEach(() => {
      answers = new Map();
      labels = new Map();
      gets = [];
      posts = [];
      abortedReads = [];
      inFlight = 0;
      maxInFlight = 0;
      fetchesAfterReturn = 0;
      returned = false;
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        if (returned) fetchesAfterReturn++;
        const u = new URL(String(url));
        const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
        if ((init?.method ?? "GET") !== "GET") {
          posts.push({ path: u.pathname, body: JSON.parse(String(init?.body ?? "null")) });
          return new Response("", { status: 200 });
        }
        const id = /\/messages\/([^/]+)$/.exec(u.pathname)?.[1] ?? "?";
        gets.push({ id, search: u.search, method: init?.method ?? "GET", auth });
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          const a = answers.get(id) ?? { status: 200, body: { id, threadId: "t", labelIds: labels.get(id) ?? [] }, delayMs: 5 };
          const signal = init?.signal;
          if (a === "hang") {
            return await new Promise<Response>((_, reject) => {
              signal?.addEventListener("abort", () => {
                abortedReads.push(id);
                reject(signal.reason);
              });
            });
          }
          if (a === "network") throw new TypeError("fetch failed");
          if (a.delayMs) await new Promise((r) => setTimeout(r, a.delayMs));
          return new Response(a.body === undefined ? "" : JSON.stringify(a.body), { status: a.status, headers: { "content-type": "application/json" } });
        } finally {
          inFlight--;
        }
      });
    });

    async function archived(n: number, ids?: string[]) {
      const t = await thread(n, { ids });
      const seen = (await database.select().from(schema.mailThreads).where(eq(schema.mailThreads.id, t.id)))[0]!.lastMessageAt;
      expect(await archiveThread(archiveDeps(database), { userId, threadId: t.id, seen })).toBe("archived");
      expect(posts).toHaveLength(1);
      posts = [];
      gets = [];
      return { ...t, ids: t.rows.map((r) => r.gmailMessageId) };
    }
    async function restore(threadId: string) {
      returned = false;
      // A fresh account row each click, as the action reads it.
      const r = await unarchiveThread(archiveDeps(database), { userId, threadId });
      returned = true;
      return r;
    }

    it("mixed: TRASH, SPAM+SENT, 404, two normal -> one GET ?format=minimal per id, then ONE batchModify adding INBOX to the two only", async () => {
      const t = await archived(5);
      const [m0, m1, m2, m3, m4] = t.ids;
      labels.set(m1!, ["TRASH"]);
      labels.set(m2!, ["SENT", "SPAM"]);
      answers.set(m3!, { status: 404, body: { error: { code: 404, message: "Requested entity was not found.", errors: [{ reason: "notFound" }] } } });
      labels.set(m4!, ["CATEGORY_UPDATES", "IMPORTANT"]);
      expect(await restore(t.id)).toBe("restored_partly");
      expect(gets.map((g) => g.id).sort()).toEqual([...t.ids].sort());
      for (const g of gets) {
        expect(g.search).toBe("?format=minimal");
        expect(g.method).toBe("GET");
        expect(g.auth).toBe("Bearer access");
      }
      expect(posts).toEqual([{ path: "/gmail/v1/users/me/messages/batchModify", body: { ids: [m0, m4], addLabelIds: ["INBOX"] } }]);
      expect(await database.select().from(schema.threadDismissals)).toEqual([]);
      expect(state.refreshes).toBe(0);
      expect(fetchesAfterReturn).toBe(0);
    });

    for (const [name, answer, code] of [
      ["403 with a Gmail reason and message carrying a marker", { status: 403, body: { error: { code: 403, message: "MARKSUBJ-q9z rate", errors: [{ reason: "MARKBODYq9z", message: "markrcpt-q9z@example.org" }] } } }, "gmail_403"],
      ["429", { status: 429, body: { error: { code: 429 } } }, "gmail_429"],
      ["503", { status: 503 }, "gmail_5xx"],
      ["400", { status: 400 }, "gmail_400"],
      ["a 200 whose labelIds is a string (shape)", { status: 200, body: { id: "x", threadId: "t", labelIds: "TRASH" } }, "shape"],
      ["a 200 with an HTML body (shape)", { status: 200, body: undefined }, "shape"],
      ["a network error", "network", "network"],
    ] as [string, Answer, string][]) {
      it(`${name}: restore_check_failed, no POST, the whole database except audit_log unchanged, one audit {threadId, code: ${code}}, nothing content-bearing logged`, async () => {
        const t = await archived(4);
        answers.set(t.ids[2]!, answer);
        const before = await snapshot();
        const logs: unknown[][] = [];
        const spies = (["error", "warn", "log", "info"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a)));
        let r: string;
        try {
          r = await restore(t.id);
        } finally {
          for (const s of spies) s.mockRestore();
        }
        expect(r).toBe("restore_check_failed");
        expect(posts).toEqual([]);
        expect(await snapshot()).toBe(before);
        const a = (await audits("thread.")).filter((x) => x.action !== "thread.archive_requested" && x.action !== "thread.archived");
        expect(a).toEqual([{ action: "thread.unarchive_check_failed", detail: { threadId: t.id, code } }]);
        const all = JSON.stringify(await database.select().from(schema.auditLog));
        expect(all).not.toMatch(MARK_RE);
        expect(all).not.toMatch(/notFound|rateLimit/);
        expect(JSON.stringify(logs)).not.toMatch(MARK_RE);
        expect(fetchesAfterReturn).toBe(0);
      });
    }

    it("401 on every read: the client's one forced refresh per read (real getAccessToken), then gmail_401; nothing changed; account not marked for reconnect", async () => {
      const t = await archived(1);
      answers.set(t.ids[0]!, { status: 401 });
      const before = await snapshot();
      expect(await restore(t.id)).toBe("restore_check_failed");
      expect(gets).toHaveLength(2);
      expect(gets.map((g) => g.auth)).toEqual(["Bearer access", "Bearer fresh1"]);
      expect(state.refreshes).toBe(1);
      expect(posts).toEqual([]);
      // The forced refresh stored the new access token; nothing else changed.
      const after = JSON.parse(await snapshot()) as Record<string, string[]>;
      const prev = JSON.parse(before) as Record<string, string[]>;
      for (const k of Object.keys(prev)) if (k !== "connected_accounts") expect(after[k], k).toEqual(prev[k]);
      expect((await database.select().from(schema.connectedAccounts))[0]!.status).toBe("active");
      expect((await audits("thread.unarchive_check_failed")).map((a) => a.detail.code)).toEqual(["gmail_401"]);
    });

    it("401, then the forced refresh is refused with invalid_grant: reconnect, account reauth_required, audit code reauth_required, no POST", async () => {
      const t = await archived(1);
      answers.set(t.ids[0]!, { status: 401 });
      state.refresh = async () => {
        throw Object.assign(new Error("invalid_grant"), { code: "invalid_grant" });
      };
      expect(await restore(t.id)).toBe("reconnect");
      expect(posts).toEqual([]);
      expect((await database.select().from(schema.connectedAccounts))[0]!.status).toBe("reauth_required");
      expect((await audits("thread.unarchive_check_failed")).map((a) => a.detail)).toEqual([{ threadId: t.id, code: "reauth_required" }]);
      expect(await database.select().from(schema.threadDismissals)).toHaveLength(1);
    });

    it("a stored id that isn't a Gmail id is never put in a URL: shape, nothing read for it, nothing changed", async () => {
      const t = await archived(2, ["okid1", "okid2"]);
      // Make the stored archived id list name a malformed id (stored row renamed too).
      await database.update(schema.mailMessages).set({ gmailMessageId: "bad.id" }).where(eq(schema.mailMessages.gmailMessageId, "okid2"));
      await database.update(schema.threadDismissals).set({ archivedMessageIds: ["okid1", "bad.id"] }).where(eq(schema.threadDismissals.threadId, t.id));
      const before = await snapshot();
      expect(await restore(t.id)).toBe("restore_check_failed");
      expect(gets.map((g) => g.id)).not.toContain("bad.id");
      expect(posts).toEqual([]);
      expect(await snapshot()).toBe(before);
      expect((await audits("thread.unarchive_check_failed")).map((a) => a.detail.code)).toEqual(["shape"]);
    });

    it("first failure aborts the real fetches still running (fetchWithSignal + googleRequest's own signal), before unarchiveThread returns", async () => {
      const t = await archived(5);
      for (const id of t.ids.slice(0, 4)) answers.set(id, "hang");
      answers.set(t.ids[4]!, { status: 500, delayMs: 50 });
      const started = Date.now();
      expect(await restore(t.id)).toBe("restore_check_failed");
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(abortedReads.sort()).toEqual(t.ids.slice(0, 4).sort());
      expect(inFlight).toBe(0);
      expect(posts).toEqual([]);
      expect((await audits("thread.unarchive_check_failed")).map((a) => a.detail.code)).toEqual(["gmail_5xx"]);
    });

    it("the 20 s deadline aborts the real fetches (timeout), nothing changed", { timeout: 60_000 }, async () => {
      const t = await archived(2);
      for (const id of t.ids) answers.set(id, "hang");
      const before = await snapshot();
      const started = Date.now();
      expect(await restore(t.id)).toBe("restore_check_failed");
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(19_900);
      expect(took).toBeLessThan(25_000);
      expect(abortedReads.sort()).toEqual([...t.ids].sort());
      expect(inFlight).toBe(0);
      expect(posts).toEqual([]);
      expect(await snapshot()).toBe(before);
      expect((await audits("thread.unarchive_check_failed")).map((a) => a.detail.code)).toEqual(["timeout"]);
    });

    it("at most 5 real requests in flight over 23 messages", async () => {
      const t = await archived(23);
      for (const id of t.ids) answers.set(id, { status: 200, body: { id, threadId: "t", labelIds: [] }, delayMs: 15 });
      expect(await restore(t.id)).toBe("restored");
      expect(maxInFlight).toBe(5);
      expect(gets).toHaveLength(23);
    });

    it("plan A.3 'at most one token refresh per click': an expired stored access token, 6 archived messages -> how many refreshes?", async () => {
      const t = await archived(6);
      await database.update(schema.connectedAccounts).set({ accessTokenExpiresAt: new Date(Date.now() - 60_000) }).where(eq(schema.connectedAccounts.id, account.id));
      state.refresh = async () => {
        await new Promise((r) => setTimeout(r, 30));
        return { accessToken: `fresh${state.refreshes}`, expiresAt: new Date(Date.now() + 3600_000) };
      };
      expect(await restore(t.id)).toBe("restored");
      note(`refreshes for one Restore click with an expired access token and 6 messages: ${state.refreshes}`);
      // DEFECT D1 (round 1): the 5 parallel reads each refresh (googleTokenProvider caches only after a
      // refresh resolves). The plan says at most one per click.
      expect(state.refreshes).toBe(1);
    });
  });

  // ---- 3. migration 0011 pre-check equivalence --------------------------------------------------------

  describe("migration 0011: the SETUP 20.1 pre-check counts exactly the rows the new CHECK refuses", () => {
    it("matrix of payload shapes x links on a database at 0010", { timeout: 60_000 }, async () => {
      const { mkdtempSync, readFileSync, writeFileSync, cpSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const path = await import("node:path");
      const postgres = (await import("postgres")).default;
      const { drizzle } = await import("drizzle-orm/postgres-js");
      const { migrate } = await import("drizzle-orm/postgres-js/migrator");
      // The query as printed in docs/SETUP.md (Neon editor form), read from the doc itself.
      const setup = readFileSync("docs/SETUP.md", "utf8").replace(/\r/g, "");
      const sec = setup.slice(setup.indexOf("### 20.1"), setup.indexOf("### 20.2"));
      const queries = sec.match(/select count\(\*\)[^;`]*/g) ?? [];
      expect(queries).toHaveLength(2);
      const neon = queries.find((q) => q.startsWith("select count(*) from"))!;
      expect(queries.find((q) => q.includes("::int as n"))!.replace("::int as n", "")).toBe(neon);
      const dir = mkdtempSync(path.join(tmpdir(), "alex-t-mig11-"));
      const admin = postgres(testDbUrl!, { max: 1, onnotice: () => {} });
      const name = "alex_t_mig11";
      try {
        cpSync("drizzle", dir, { recursive: true });
        const jp = path.join(dir, "meta", "_journal.json");
        const journal = JSON.parse(readFileSync(jp, "utf8")) as { entries: { tag: string }[] };
        writeFileSync(jp, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.tag < "0011_") }));
        await admin.unsafe(`drop database if exists ${name}`);
        await admin.unsafe(`create database ${name}`);
        const url = new URL(testDbUrl!);
        url.pathname = `/${name}`;
        const c = postgres(url.toString(), { max: 1, onnotice: () => {} });
        const d = drizzle(c, { schema }) as unknown as Database;
        try {
          await migrate(d, { migrationsFolder: dir });
          const u = await makeUser(d, "mig@example.com");
          const a = await makeGoogleAccount(d, u.id, { email: "mig-work@example.com" });
          const [t] = await d.insert(schema.mailThreads).values({ userId: u.id, accountId: a.id, gmailThreadId: "m1", lastMessageAt: new Date(), messageCount: 1, inInbox: true, hasUnread: false }).returning();
          const [m] = await d
            .insert(schema.mailMessages)
            .values({ userId: u.id, accountId: a.id, threadId: t!.id, gmailMessageId: "mm1", gmailThreadId: "m1", internalDate: new Date(), labelIds: ["INBOX"], isSent: false, headers: [] })
            .returning();
          const body = { to: ["bob@example.org"], cc: [], subject: "s", bodyText: "b", quote: null, replyToNotice: false };
          const shapes: Record<string, unknown> = {
            object: { ...body, threading: { gmailThreadId: "m1", inReplyTo: null, references: [] } },
            nullThreading: { ...body, threading: null },
            noKey: body,
            falseThreading: { ...body, threading: false },
            emptyObject: { ...body, threading: {} },
            stringThreading: { ...body, threading: "x" },
            array: [body],
            number: 7,
          };
          const links: Record<string, { threadId: string | null; parentMessageId: string | null }> = {
            none: { threadId: null, parentMessageId: null },
            thread: { threadId: t!.id, parentMessageId: null },
            parent: { threadId: null, parentMessageId: m!.id },
            both: { threadId: t!.id, parentMessageId: m!.id },
          };
          const inserted: string[] = [];
          for (const [sn, payload] of Object.entries(shapes)) {
            for (const [ln, link] of Object.entries(links)) {
              const ok = await d
                .insert(schema.approvalItems)
                .values({ userId: u.id, kind: "email.send", source: "owner", status: "pending", accountId: a.id, ...link, payload: payload as never, revision: 1, contentHash: "x" })
                .then(
                  () => true,
                  () => false,
                );
              if (ok) inserted.push(`${sn}/${ln}`);
            }
          }
          // The old CHECK (0004) refuses only a JSON-null threading on a linked row.
          expect(inserted.filter((x) => x.startsWith("nullThreading/"))).toEqual(["nullThreading/none"]);
          const n = async (q: string) => Number(((await c.unsafe(q)) as unknown as { count: string }[])[0]!.count);
          const precheck = await n(neon);
          const refused = await n(
            `select count(*) from approval_items where not (kind <> 'email.send' OR coalesce(payload->'threading', 'null'::jsonb) <> 'null'::jsonb OR (thread_id IS NULL AND parent_message_id IS NULL))`,
          );
          note(`0011 matrix: inserted ${inserted.length}, pre-check ${precheck}, refused by the new CHECK ${refused}`);
          // noKey, array and number, each with thread/parent/both.
          expect(refused).toBe(9);
          expect(precheck).toBe(refused);
          expect(await migrate(d, { migrationsFolder: "drizzle" }).then(() => "ok", () => "refused")).toBe("refused");
          await c.unsafe(`delete from approval_items where not (kind <> 'email.send' OR coalesce(payload->'threading', 'null'::jsonb) <> 'null'::jsonb OR (thread_id IS NULL AND parent_message_id IS NULL))`);
          expect(await n(neon)).toBe(0);
          await migrate(d, { migrationsFolder: "drizzle" });
          expect(await d.select().from(schema.approvalItems)).toHaveLength(inserted.length - 9);
        } finally {
          await c.end();
        }
      } finally {
        await admin.unsafe(`drop database if exists ${name}`);
        await admin.end();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  // ---- 4. own-key notices on the real pages ---------------------------------------------------------

  describe("B34 own-key notices on the Accounts page and the queue item page (AC10)", () => {
    const KEYS = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "__defineGetter__"];
    async function render(node: Promise<ReactNode>) {
      return renderToStaticMarkup(await node);
    }

    it("Accounts page: ?error=<prototype key> renders exactly like no error (and doesn't throw); a real key still shows", async () => {
      const Page = (await import("@/app/(app)/page")).default;
      const plain = await render(Page({ searchParams: Promise.resolve({}) }));
      for (const k of KEYS) expect(await render(Page({ searchParams: Promise.resolve({ error: k }) })), k).toBe(plain);
      expect(await render(Page({ searchParams: Promise.resolve({ error: ["__proto__", "x"] as unknown as string }) }))).toBe(plain);
      expect(await render(Page({ searchParams: Promise.resolve({ error: "google" }) }))).not.toBe(plain);
    });

    it("queue item page: ?notice=<prototype key> renders like no notice; ?edit=1&error=<prototype key> shows the fallback like an unknown key", async () => {
      const Page = (await import("@/app/(app)/queue/[itemId]/page")).default;
      const r = await proposeNewMessage(database, { userId, accountId: account.id, to: "bob@example.org", cc: "", subject: "Plans", bodyText: "ok" });
      const itemId = (r as { itemId: string }).itemId;
      const page = (sp: Record<string, string>) => render(Page({ params: Promise.resolve({ itemId }), searchParams: Promise.resolve(sp) } as never));
      const strip = (h: string) => h.replace(/\b\d{13}\b/g, "T");
      const plain = strip(await page({}));
      for (const k of KEYS) expect(strip(await page({ notice: k })), k).toBe(plain);
      expect(strip(await page({ notice: "edited" }))).not.toBe(plain);
      const unknownEdit = strip(await page({ edit: "1", error: "zz_unknown" }));
      expect(unknownEdit).toContain("Couldn&#x27;t save.");
      for (const k of KEYS) expect(strip(await page({ edit: "1", error: k })), k).toBe(unknownEdit);
    });
  });

  // ---- 5. B11 refresh timeout, then a normal refresh ---------------------------------------------------

  it("B11: a refresh that never answers times out (TokenRefreshTimeoutError), the account stays active and its tokens unchanged; the next refresh works", async () => {
    const expired = { ...account, accessTokenExpiresAt: new Date(Date.now() - 60_000) };
    const before = (await database.select().from(schema.connectedAccounts))[0]!;
    const err = await getAccessToken(database, expired, TEST_KEY, () => new Promise(() => {}), { timeoutMs: 50 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TokenRefreshTimeoutError);
    const mid = (await database.select().from(schema.connectedAccounts))[0]!;
    expect(mid).toEqual(before);
    const token = await getAccessToken(database, expired, TEST_KEY, async () => ({ accessToken: "next", accessTokenExpiresAt: new Date(Date.now() + 3600_000) }), { timeoutMs: 50 });
    expect(token).toBe("next");
    expect((await database.select().from(schema.connectedAccounts))[0]!.status).toBe("active");
  });
});

function note(text: string) {
  const file = process.env.TESTER_SCRATCH;
  if (!file) return;
  void import("node:fs").then((fs) => fs.appendFileSync(file, `tester-h2a-db: ${text}\n`));
}
