import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "./setup-env";
import { asc, eq, like } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { deleteAccount } from "@/lib/accounts";
import { triageCandidates } from "@/lib/ai/triage";
import { listInboxThreads, getSyncState } from "@/lib/gmail/store";
import { syncAccount, type SyncDeps } from "@/lib/gmail/sync";
import { GOOGLE_SCOPES } from "@/lib/google";
import { archiveThread, unarchiveThread, type ArchiveDeps } from "@/lib/inbox/archive";
import { listDismissedThreads } from "@/lib/inbox/dismissals";
import { FakeGmail, type FakeMessage } from "./mail-fixtures";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// Tester (inbox-dismiss-archive, round 1). What the coder's DB file doesn't do:
// - the real Server Actions end to end on Postgres, with the real modifyInboxLabel and googleRequest
//   and only global fetch stubbed (AC2, AC3, AC5, AC8, AC9, AC12: exact batchModify request bodies,
//   zero requests for Dismiss / Restore of a dismissed conversation / every refusal, cross-user and
//   cross-account ids, foreign Origin, the page's own hidden fields submitted back);
// - the real sync engine (FakeGmail + syncAccount) after Alex's own label change, and new mail
//   arriving through it: incoming replies (including one addressed to the assistant alias) bring a
//   conversation back, sent copies (as the owner or the assistant) don't (AC6, AC10, Q5);
// - a new message stored while Gmail is being called, a Disconnect during the call (AC9 races);
// - triage still picks new mail in a dismissed conversation and skips archived messages (Q9).
// Constructed data only (example.com / example.org).

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; email: string; timeZone: string | null } | null,
  origin: "https://alex.example.com" as string | null,
}));
vi.mock("@/db", async (orig) => ({ ...(await orig<object>()), db: () => state.db }));
vi.mock("@/lib/session", () => ({
  requireUser: async () => {
    if (!state.user) throw new Error("SIGNED_OUT");
    return state.user;
  },
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  redirect: (u: string) => {
    throw new Error(`REDIRECT ${u}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(state.origin === null ? {} : { origin: state.origin }) }));
// Only the token is faked; googleRequest and modifyInboxLabel are the real ones (fetch is stubbed).
vi.mock("@/lib/google-api", async (orig) => ({ ...(await orig<object>()), googleTokenProvider: () => async () => "tok" }));

const DAY = 86_400_000;
const MIN = 60_000;
const BATCH_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/batchModify";

type FetchCall = { url: string; method: string; body: { ids: string[]; addLabelIds?: string[]; removeLabelIds?: string[] } };

describe.skipIf(!testDbUrl)("tester: inbox Dismiss / Archive end to end (Postgres)", () => {
  let client: Awaited<ReturnType<typeof openTestDb>>["client"];
  let database: Database;
  let userId: string;
  let account: ConnectedAccount;
  let fetches: FetchCall[];
  let minimalReads: string[];
  let fetchStatus: number;
  let duringFetch: (() => Promise<void>) | null;
  let gid = 0;

  beforeAll(async () => {
    ({ client, database } = await openTestDb());
    state.db = database;
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await client.end();
  });
  beforeEach(async () => {
    await database.delete(schema.users);
    const u = await makeUser(database);
    userId = u.id;
    state.user = { id: u.id, email: u.email, timeZone: null };
    state.origin = "https://alex.example.com";
    account = await googleAccount(userId, "work@example.com");
    fetches = [];
    minimalReads = [];
    fetchStatus = 200;
    duringFetch = null;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      // H2a (coder, plan v1.1 A.7): the restore path's read-only label check (messages.get, format=minimal)
      // is answered from the fake Gmail and kept out of `fetches`, which records the label changes only.
      const minimal = /^https:\/\/gmail\.googleapis\.com\/gmail\/v1\/users\/me\/messages\/([A-Za-z0-9_-]+)\?format=minimal$/.exec(String(url));
      if (minimal && (init?.method ?? "GET") === "GET") {
        minimalReads.push(minimal[1]!);
        const m = gmail.messages.get(minimal[1]!);
        return m ? Response.json({ id: m.id, threadId: m.threadId, labelIds: [...m.labelIds] }) : Response.json({ error: { code: 404 } }, { status: 404 });
      }
      fetches.push({ url: String(url), method: String(init?.method), body: JSON.parse(String(init?.body ?? "null")) });
      if (duringFetch) {
        const f = duringFetch;
        duringFetch = null;
        await f();
      }
      return new Response(fetchStatus === 204 ? null : "", { status: fetchStatus });
    });
  });

  async function googleAccount(uid: string, email: string) {
    const acc = await makeGoogleAccount(database, uid, { email });
    const [row] = await database.update(schema.connectedAccounts).set({ scopes: Object.values(GOOGLE_SCOPES) }).where(eq(schema.connectedAccounts.id, acc.id)).returning();
    return row!;
  }

  // ---- data through the real sync engine ---------------------------------------------------------
  let gmail: FakeGmail;
  let clock: number;
  const syncDeps = (): SyncDeps => ({ db: database, gmailFor: () => gmail, topic: undefined, now: () => new Date(clock), sleep: async () => {}, unitsPerMinute: 1e9 });
  const reload = async (id = account.id) => (await database.select().from(schema.connectedAccounts).where(eq(schema.connectedAccounts.id, id)))[0]!;
  async function sync(times = 1) {
    for (let i = 0; i < times; i++) {
      await syncAccount(syncDeps(), await reload(), "cron");
      clock += 5 * MIN;
    }
  }
  async function backfill(messages: FakeMessage[]) {
    for (const m of messages) gmail.seed(m);
    for (let i = 0; i < 10; i++) {
      await sync();
      const s = await getSyncState(database, account.id);
      const q = await database.select().from(schema.mailFetchQueue);
      if (s?.backfillStatus === "complete" && q.length === 0) return;
    }
    throw new Error("backfill didn't complete");
  }
  const threadIdOf = async (gt: string) => (await database.select().from(schema.mailThreads).where(eq(schema.mailThreads.gmailThreadId, gt)))[0]!.id;
  const threadRow = async (id: string) => (await database.select().from(schema.mailThreads).where(eq(schema.mailThreads.id, id)))[0] ?? null;
  const labels = async (gmailId: string) => (await database.select().from(schema.mailMessages).where(eq(schema.mailMessages.gmailMessageId, gmailId)))[0]?.labelIds ?? null;
  const inbox = async () => (await listInboxThreads(database, userId, { limit: 100 })).map((t) => t.id);
  const dismissedTab = async () => (await listDismissedThreads(database, userId, { limit: 100 })).map((t) => [t.id, t.kind]);
  const dismissal = async (threadId: string) => (await database.select().from(schema.threadDismissals).where(eq(schema.threadDismissals.threadId, threadId)))[0] ?? null;
  const audits = async () =>
    (await database.select().from(schema.auditLog).where(like(schema.auditLog.action, "thread.%")).orderBy(asc(schema.auditLog.createdAt), asc(schema.auditLog.action))).map((a) => ({
      action: a.action,
      accountId: a.accountId,
      detail: a.detail as Record<string, unknown>,
    }));

  /** Gmail-side label change as Gmail would record it (history labelsRemoved / labelsAdded). */
  const gmailModify = (): ArchiveDeps["modify"] => async (_t, req) => {
    for (const id of req.ids) (req.change === "archive" ? gmail.removeLabels(id, ["INBOX"]) : gmail.addLabels(id, ["INBOX"]));
    return { kind: "ok" };
  };
  // H2a (coder, plan v1.1 A.7 names this file): the fresh label read before Undo/Restore reads the fake Gmail.
  const archiveDepsWithGmail = (): ArchiveDeps => ({ db: database, modify: gmailModify(), tokenFor: () => async () => "tok", reader: () => gmail });

  // ---- the real Server Actions ---------------------------------------------------------------------
  async function act(name: "dismissThreadAction" | "archiveThreadAction" | "restoreThreadAction", fields: Record<string, string>): Promise<string> {
    const actions = await import("@/app/(app)/inbox/actions");
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.set(k, v);
    try {
      await actions[name](fd);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("REDIRECT ")) return msg.slice("REDIRECT ".length);
      return `THROW ${err instanceof Error ? err.name : ""} ${msg}`;
    }
    return "NO_REDIRECT";
  }

  async function seedThread(gt: string, msgs: { id: string; labels: string[]; age: number; from?: string }[]) {
    const fake = msgs.map((m) => ({ id: m.id, threadId: gt, labelIds: m.labels, internalDate: clock - m.age, from: m.from }));
    if (!seeded) {
      seeded = true;
      await backfill(fake);
    } else {
      // After the backfill: new mail arrives through history (INBOX first, then the sent copies).
      for (const m of [...fake].sort((x, y) => Number(y.labelIds.includes("INBOX")) - Number(x.labelIds.includes("INBOX")))) gmail.deliver(m);
      await sync(3);
    }
    return threadIdOf(gt);
  }

  let seeded = false;
  beforeEach(() => {
    seeded = false;
    gmail = new FakeGmail();
    gmail.historyLabels = true;
    clock = Date.now() - 2 * 3600_000;
  });

  async function inboxPageForms() {
    const { default: Inbox } = await import("@/app/(app)/inbox/page");
    const html = renderToStaticMarkup(await Inbox({ searchParams: Promise.resolve({}) }));
    return [...html.matchAll(/<form[^>]*>([\s\S]*?)<\/form>/g)].map((m) => {
      const f = m[1]!;
      const field = (n: string) => f.match(new RegExp(`name="${n}" value="([^"]*)"`))?.[1] ?? null;
      return { threadId: field("threadId"), seen: field("seen"), from: field("from"), label: f.match(/>(Dismiss|Archive|Restore|Undo)</)?.[1] ?? null };
    });
  }

  describe("Server Actions on a real database (AC2, AC3, AC5, AC8, AC12)", () => {
    it("Archive then Undo with the page's own fields: one batchModify each, exactly the stored INBOX ids, INBOX only; Dismiss and its Restore make no request", { timeout: 60_000 }, async () => {
      const t = await seedThread("ta", [
        { id: "m1", labels: ["INBOX"], age: 3 * DAY },
        { id: "m2", labels: ["INBOX", "UNREAD"], age: 2 * DAY },
        { id: "m3", labels: ["SENT"], age: 1 * DAY },
        { id: "m4", labels: ["INBOX", "IMPORTANT"], age: DAY / 2 },
      ]);
      const u = await seedThread("tb", [{ id: "n1", labels: ["INBOX"], age: DAY }]);
      expect((await labels("m3"))).toEqual(["SENT"]);
      const forms = await inboxPageForms();
      const archiveForm = forms.find((f) => f.threadId === t && f.label === "Archive")!;
      expect(archiveForm.seen).toBe((await threadRow(t))!.lastMessageAt.toISOString());

      expect(await act("archiveThreadAction", { threadId: t, seen: archiveForm.seen!, from: archiveForm.from! })).toBe(`/inbox?notice=archived&undo=${t}`);
      expect(fetches).toHaveLength(1);
      expect(fetches[0]!.url).toBe(BATCH_URL);
      expect(fetches[0]!.method).toBe("POST");
      expect(fetches[0]!.body).toEqual({ ids: ["m1", "m2", "m4"], removeLabelIds: ["INBOX"] });
      expect(await labels("m1")).toEqual([]);
      expect(await labels("m2")).toEqual(["UNREAD"]);
      expect(await labels("m4")).toEqual(["IMPORTANT"]);
      expect(await labels("m3")).toEqual(["SENT"]);
      expect((await threadRow(t))!.inInbox).toBe(false);
      expect(await inbox()).toEqual([u]);
      expect(await dismissedTab()).toEqual([[t, "archived"]]);

      // Undo, as rendered in the notice.
      const { default: Inbox } = await import("@/app/(app)/inbox/page");
      const html = renderToStaticMarkup(await Inbox({ searchParams: Promise.resolve({ notice: "archived", undo: t }) }));
      expect(html).toContain(">Undo<");
      expect(await act("restoreThreadAction", { threadId: t, from: "all" })).toBe("/inbox?notice=restored");
      expect(fetches).toHaveLength(2);
      expect(fetches[1]!.body).toEqual({ ids: ["m1", "m2", "m4"], addLabelIds: ["INBOX"] });
      expect(await labels("m1")).toEqual(["INBOX"]);
      expect(await labels("m3")).toEqual(["SENT"]);
      expect(await dismissal(t)).toBeNull();
      expect((await inbox()).sort()).toEqual([t, u].sort());

      // Dismiss + Restore of a dismissed conversation: zero requests.
      const seenU = (await threadRow(u))!.lastMessageAt.toISOString();
      expect(await act("dismissThreadAction", { threadId: u, seen: seenU, from: "needs_reply" })).toBe(`/inbox?view=needs_reply&notice=dismissed&undo=${u}`);
      expect(await act("restoreThreadAction", { threadId: u, from: "dismissed" })).toBe("/inbox?view=dismissed&notice=restored");
      expect(fetches).toHaveLength(2);
      expect((await audits()).map((a) => a.action)).toEqual([
        "thread.archive_requested",
        "thread.archived",
        "thread.unarchive_requested",
        "thread.unarchived",
        "thread.dismissed",
        "thread.restored",
      ]);
    });

    it("another user's / another account's thread ids, a foreign or missing Origin, signed out: nothing written and no request", { timeout: 60_000 }, async () => {
      const mine = await seedThread("tm", [{ id: "x1", labels: ["INBOX"], age: DAY }]);
      // A second user with their own account and thread (same database).
      const other = await makeUser(database, "second@example.com");
      const otherAcc = await googleAccount(other.id, "other@example.com");
      const [ot] = await database
        .insert(schema.mailThreads)
        .values({ userId: other.id, accountId: otherAcc.id, gmailThreadId: "to1", subject: "x", lastMessageAt: new Date(clock - DAY), messageCount: 1, inInbox: true, hasUnread: false })
        .returning();
      await database.insert(schema.mailMessages).values({
        userId: other.id, accountId: otherAcc.id, threadId: ot!.id, gmailMessageId: "o1", gmailThreadId: "to1", internalDate: new Date(clock - DAY),
        labelIds: ["INBOX"], isSent: false, subject: "x", fromHeader: "a@example.org", toHeader: "other@example.com", rfc822MessageId: "<o1@example.org>", headers: [], bodyText: "x",
      });
      // Their dismissal row (so Restore has something to find, if it looked across users).
      await database.insert(schema.threadDismissals).values({ threadId: ot!.id, userId: other.id, accountId: otherAcc.id, kind: "archived", throughAt: new Date(clock - DAY), archivedMessageIds: ["o1"] });
      await database.update(schema.mailMessages).set({ labelIds: [] }).where(eq(schema.mailMessages.gmailMessageId, "o1"));
      await database.update(schema.mailThreads).set({ inInbox: false }).where(eq(schema.mailThreads.id, ot!.id));
      const seen = new Date(clock).toISOString();
      const snapshot = async () => JSON.stringify([await database.select().from(schema.threadDismissals), await database.select({ l: schema.mailMessages.labelIds }).from(schema.mailMessages).orderBy(asc(schema.mailMessages.gmailMessageId)), await audits()]);
      const before = await snapshot();

      expect(await act("dismissThreadAction", { threadId: ot!.id, seen, from: "all" })).toBe("/inbox?notice=thread_gone");
      expect(await act("archiveThreadAction", { threadId: ot!.id, seen, from: "thread" })).toBe("/inbox?notice=thread_gone");
      expect(await act("restoreThreadAction", { threadId: ot!.id, from: "dismissed" })).toBe("/inbox?view=dismissed&notice=nothing_to_restore");
      for (const name of ["dismissThreadAction", "archiveThreadAction", "restoreThreadAction"] as const) {
        state.origin = "https://evil.example.net";
        expect(await act(name, { threadId: mine, seen, from: "all" })).toMatch(/^THROW /);
        state.origin = null;
        expect(await act(name, { threadId: mine, seen, from: "all" })).toMatch(/^THROW /);
        state.origin = "https://alex.example.com";
        const u = state.user;
        state.user = null;
        expect(await act(name, { threadId: mine, seen, from: "all" })).toBe("THROW Error SIGNED_OUT");
        state.user = u;
        // Malformed ids: straight back to the Inbox.
        for (const bad of ["", "x", `${mine}x`, mine.toUpperCase().replace(/-/g, "")]) expect(await act(name, { threadId: bad, seen, from: "all" })).toBe("/inbox");
      }
      expect(fetches).toEqual([]);
      expect(await snapshot()).toBe(before);
    });

    it("double submit: two Dismiss give one row and one audit; two Archive give two requests, one row, and one archived audit per request", { timeout: 60_000 }, async () => {
      const t = await seedThread("td", [{ id: "d1", labels: ["INBOX"], age: DAY }]);
      const seen = (await threadRow(t))!.lastMessageAt.toISOString();
      const r = await Promise.all([act("dismissThreadAction", { threadId: t, seen, from: "all" }), act("dismissThreadAction", { threadId: t, seen, from: "all" })]);
      expect(r).toEqual([`/inbox?notice=dismissed&undo=${t}`, `/inbox?notice=dismissed&undo=${t}`]);
      expect((await audits()).filter((a) => a.action === "thread.dismissed")).toHaveLength(1);
      expect(await act("restoreThreadAction", { threadId: t, from: "all" })).toBe("/inbox?notice=restored");

      // Archive twice: the second read can happen before the first record; both requests are real.
      const results = await Promise.all([act("archiveThreadAction", { threadId: t, seen, from: "all" }), act("archiveThreadAction", { threadId: t, seen, from: "all" })]);
      const archived = results.filter((x) => x === `/inbox?notice=archived&undo=${t}`).length;
      const already = results.filter((x) => x === "/inbox?notice=already_archived").length;
      expect(archived + already).toBe(2);
      expect(fetches).toHaveLength(archived);
      const a = await audits();
      expect(a.filter((x) => x.action === "thread.archive_requested")).toHaveLength(fetches.length);
      expect(a.filter((x) => x.action === "thread.archived")).toHaveLength(fetches.length);
      expect((await database.select().from(schema.threadDismissals)).length).toBe(1);
      expect((await dismissal(t))!.archivedMessageIds).toEqual(["d1"]);
      for (const f of fetches) expect(f.body).toEqual({ ids: ["d1"], removeLabelIds: ["INBOX"] });
    });

    it("Gmail failures through the action: 403 archive_failed, 503 and a 204 body are classified; failures change nothing in Alex", { timeout: 60_000 }, async () => {
      const t = await seedThread("tf", [{ id: "f1", labels: ["INBOX"], age: DAY }]);
      const seen = (await threadRow(t))!.lastMessageAt.toISOString();
      fetchStatus = 403;
      expect(await act("archiveThreadAction", { threadId: t, seen, from: "thread" })).toBe(`/inbox/${t}?notice=archive_failed`);
      fetchStatus = 503;
      expect(await act("archiveThreadAction", { threadId: t, seen, from: "thread" })).toBe(`/inbox/${t}?notice=archive_unconfirmed`);
      expect(await labels("f1")).toEqual(["INBOX"]);
      expect(await dismissal(t)).toBeNull();
      expect(await inbox()).toEqual([t]);
      fetchStatus = 204;
      expect(await act("archiveThreadAction", { threadId: t, seen, from: "thread" })).toBe(`/inbox?notice=archived&undo=${t}`);
      fetchStatus = 500;
      expect(await act("restoreThreadAction", { threadId: t, from: "thread" })).toBe(`/inbox/${t}?notice=unarchive_unconfirmed`);
      expect((await dismissal(t))!.kind).toBe("archived");
      expect((await audits()).map((a) => [a.action, a.detail.code ?? null])).toEqual([
        ["thread.archive_requested", null],
        ["thread.archive_failed", "gmail_403"],
        ["thread.archive_requested", null],
        ["thread.archive_unconfirmed", "gmail_5xx"],
        ["thread.archive_requested", null],
        ["thread.archived", null],
        ["thread.unarchive_requested", null],
        ["thread.unarchive_unconfirmed", "gmail_5xx"],
      ]);
    });

    it("stale page (Q4) through the action: the Inbox row's seen, then a new incoming message: refused, no request; a new sent copy doesn't block", { timeout: 60_000 }, async () => {
      const t = await seedThread("ts", [{ id: "s1", labels: ["INBOX"], age: DAY }]);
      const form = (await inboxPageForms()).find((f) => f.threadId === t && f.label === "Dismiss")!;
      // The owner's own reply arrives (sent copy): doesn't block.
      gmail.deliver({ id: "s2", threadId: "ts", labelIds: ["SENT"], internalDate: clock - DAY / 2 });
      await sync();
      expect(await labels("s2")).toEqual(["SENT"]);
      // A new incoming message arrives after the page loaded.
      gmail.deliver({ id: "s3", threadId: "ts", labelIds: ["INBOX", "UNREAD"], internalDate: clock - DAY / 4 });
      await sync();
      expect(await labels("s3")).not.toBeNull();
      expect(await act("dismissThreadAction", { threadId: t, seen: form.seen!, from: "all" })).toBe("/inbox?notice=stale");
      expect(await act("archiveThreadAction", { threadId: t, seen: form.seen!, from: "all" })).toBe("/inbox?notice=stale");
      expect(fetches).toEqual([]);
      expect(await dismissal(t)).toBeNull();
      expect(await audits()).toEqual([]);
    });
  });

  describe("the real sync engine around Alex's own label change (AC6, AC10, Q5, Q9)", () => {
    it("history for Alex's own archive and unarchive is a no-op: no message fetch, no queue row, no resync, nothing rewritten", { timeout: 60_000 }, async () => {
      const t = await seedThread("th", [
        { id: "h1", labels: ["INBOX"], age: 2 * DAY },
        { id: "h2", labels: ["INBOX", "UNREAD"], age: DAY },
      ]);
      expect(await archiveThread(archiveDepsWithGmail(), { userId, threadId: t, seen: (await threadRow(t))!.lastMessageAt })).toBe("archived");
      const msgsBefore = JSON.stringify(await database.select().from(schema.mailMessages).orderBy(asc(schema.mailMessages.id)));
      const threadBefore = JSON.stringify(await threadRow(t));
      gmail.calls = [];
      await sync();
      expect(gmail.calls.map((c) => c.op).filter((op) => op !== "getSendAs")).toEqual(["listHistory"]);
      expect(await database.select().from(schema.mailFetchQueue)).toEqual([]);
      expect(JSON.stringify(await database.select().from(schema.mailMessages).orderBy(asc(schema.mailMessages.id)))).toBe(msgsBefore);
      expect(JSON.stringify(await threadRow(t))).toBe(threadBefore);
      expect((await getSyncState(database, account.id))!.backfillStatus).toBe("complete");
      expect(await dismissedTab()).toEqual([[t, "archived"]]);

      expect(await unarchiveThread(archiveDepsWithGmail(), { userId, threadId: t })).toBe("restored");
      const after = JSON.stringify(await database.select().from(schema.mailMessages).orderBy(asc(schema.mailMessages.id)));
      gmail.calls = [];
      await sync();
      expect(gmail.calls.map((c) => c.op).filter((op) => op !== "getSendAs")).toEqual(["listHistory"]);
      expect(await database.select().from(schema.mailFetchQueue)).toEqual([]);
      expect(JSON.stringify(await database.select().from(schema.mailMessages).orderBy(asc(schema.mailMessages.id)))).toBe(after);
      expect(await inbox()).toEqual([t]);
    });

    it("an incoming reply (also one addressed to the assistant alias) brings dismissed and archived conversations back; sent copies as the owner or the assistant don't", { timeout: 60_000 }, async () => {
      const d = await seedThread("tdis", [{ id: "a1", labels: ["INBOX"], age: 2 * DAY }]);
      const a = await seedThread("tarc", [{ id: "b1", labels: ["INBOX"], age: 2 * DAY }]);
      const actions = await import("@/app/(app)/inbox/actions");
      void actions;
      expect(await act("dismissThreadAction", { threadId: d, seen: (await threadRow(d))!.lastMessageAt.toISOString(), from: "all" })).toBe(`/inbox?notice=dismissed&undo=${d}`);
      expect(await archiveThread(archiveDepsWithGmail(), { userId, threadId: a, seen: (await threadRow(a))!.lastMessageAt })).toBe("archived");
      await sync();
      expect(await inbox()).toEqual([]);

      // Sent copies: one as the owner, one sent as the assistant (From the alias). Gmail labels both SENT.
      gmail.deliver({ id: "a2", threadId: "tdis", labelIds: ["SENT"], internalDate: clock - DAY, from: "Owner <work@example.com>" });
      gmail.deliver({ id: "b2", threadId: "tarc", labelIds: ["SENT"], internalDate: clock - DAY, from: "Assistant <assistant@example.com>" });
      await sync(2);
      expect(await labels("a2")).toEqual(["SENT"]);
      expect(await labels("b2")).toEqual(["SENT"]);
      expect(await inbox()).toEqual([]);
      expect((await dismissedTab()).sort()).toEqual([[a, "archived"], [d, "dismissed"]].sort());

      // An owner message to self in the archived thread carries SENT and INBOX: is_sent, but in_inbox becomes true.
      // (Observation: Gmail-side INBOX on any message brings an archived conversation back.)

      // Incoming replies: one to the owner's address, one to the assistant alias (Gmail files both in INBOX).
      const toAlias = { mimeType: "text/plain", filename: "", headers: [{ name: "To", value: "assistant@example.com" }, { name: "Content-Type", value: "text/plain" }], body: { size: 2, data: "aGk" } };
      gmail.deliver({ id: "a3", threadId: "tdis", labelIds: ["INBOX", "UNREAD"], internalDate: clock - DAY / 2, from: "Alice <alice@example.org>" });
      gmail.deliver({ id: "b3", threadId: "tarc", labelIds: ["INBOX", "UNREAD"], internalDate: clock - DAY / 2, from: "Bob <bob@example.org>", payload: toAlias as never });
      await sync(2);
      expect((await inbox()).sort()).toEqual([a, d].sort());
      expect(await dismissedTab()).toEqual([]);
      // SETUP 19.2 steps 3 and 4: the replies (ingestion) add no thread.* audit entry.
      expect((await audits()).map((x) => x.action)).toEqual(["thread.dismissed", "thread.archive_requested", "thread.archived"]);
      // The archived thread's old message stays archived (only the new one carries INBOX), as in Gmail.
      expect(await labels("b1")).toEqual([]);
      expect(await labels("b3")).toEqual(["INBOX", "UNREAD"]);
      // Q9: triage still sees new mail in dismissed conversations; archived messages are skipped.
      const cands = (await triageCandidates(database, account.id, new Date())).map((c) => c.threadId);
      expect(cands.filter((x) => x === d).length).toBe(2);
      expect(cands.filter((x) => x === a).length).toBe(1); // b3 only, not b1
    });

    it("Q9: a dismissed conversation's messages stay triage candidates while it is dismissed", { timeout: 60_000 }, async () => {
      const d = await seedThread("tq", [{ id: "q1", labels: ["INBOX"], age: DAY }]);
      expect(await act("dismissThreadAction", { threadId: d, seen: (await threadRow(d))!.lastMessageAt.toISOString(), from: "all" })).toBe(`/inbox?notice=dismissed&undo=${d}`);
      expect((await triageCandidates(database, account.id, new Date())).map((c) => c.threadId)).toEqual([d]);
    });
  });

  describe("Dismissed tab paging (keyset by created_at, thread_id)", () => {
    it("53 rows with the same created_at: page 1 has 50, 'Load older' gives the other 3, no duplicates, newest-first order; other users' rows never appear", { timeout: 60_000 }, async () => {
      const at = new Date(clock - DAY);
      const ids: string[] = [];
      for (let i = 0; i < 53; i++) {
        const [t] = await database
          .insert(schema.mailThreads)
          .values({ userId, accountId: account.id, gmailThreadId: `pg${i}`, subject: `S${i}`, lastMessageAt: at, messageCount: 1, inInbox: true, hasUnread: false })
          .returning();
        ids.push(t!.id);
      }
      await database.insert(schema.threadDismissals).values(ids.map((id) => ({ threadId: id, userId, accountId: account.id, kind: "dismissed" as const, throughAt: at, createdAt: at })));
      // Another user's dismissed thread with the same time.
      const other = await makeUser(database, "second@example.com");
      const otherAcc = await googleAccount(other.id, "other@example.com");
      const [ot] = await database
        .insert(schema.mailThreads)
        .values({ userId: other.id, accountId: otherAcc.id, gmailThreadId: "pgo", subject: "O", lastMessageAt: at, messageCount: 1, inInbox: true, hasUnread: false })
        .returning();
      await database.insert(schema.threadDismissals).values({ threadId: ot!.id, userId: other.id, accountId: otherAcc.id, kind: "dismissed", throughAt: at, createdAt: at });

      const { default: Inbox } = await import("@/app/(app)/inbox/page");
      const render = async (params: Record<string, string>) => renderToStaticMarkup(await Inbox({ searchParams: Promise.resolve(params) }));
      const rowIds = (html: string) => [...html.matchAll(/name="threadId" value="([^"]+)"/g)].map((m) => m[1]!);
      const p1 = await render({ view: "dismissed" });
      const first = rowIds(p1);
      expect(first).toHaveLength(50);
      const next = p1.match(/href="\/inbox\?before=([^"&]+)&amp;view=dismissed"/)?.[1];
      expect(next).toBeTruthy();
      const p2 = await render({ view: "dismissed", before: decodeURIComponent(next!) });
      const second = rowIds(p2);
      expect(second).toHaveLength(3);
      expect(new Set([...first, ...second]).size).toBe(53);
      expect([...first, ...second]).toEqual([...ids].sort().reverse());
      expect([...first, ...second]).not.toContain(ot!.id);
      expect(p2).not.toContain("Load older");
    });
  });

  describe("observations pinned (not defects under the approved plan)", () => {
    it("an owner message to self (SENT + INBOX) keeps a dismissed conversation hidden (Q5: sent), but brings an archived one back (Gmail-side INBOX)", { timeout: 60_000 }, async () => {
      const d = await seedThread("tself1", [{ id: "e1", labels: ["INBOX"], age: 2 * DAY }]);
      const a = await seedThread("tself2", [{ id: "f1", labels: ["INBOX"], age: 2 * DAY }]);
      expect(await act("dismissThreadAction", { threadId: d, seen: (await threadRow(d))!.lastMessageAt.toISOString(), from: "all" })).toBe(`/inbox?notice=dismissed&undo=${d}`);
      expect(await archiveThread(archiveDepsWithGmail(), { userId, threadId: a, seen: (await threadRow(a))!.lastMessageAt })).toBe("archived");
      gmail.deliver({ id: "e2", threadId: "tself1", labelIds: ["SENT", "INBOX"], internalDate: clock - DAY });
      gmail.deliver({ id: "f2", threadId: "tself2", labelIds: ["SENT", "INBOX"], internalDate: clock - DAY });
      await sync(3);
      expect([...((await labels("e2")) ?? [])].sort()).toEqual(["INBOX", "SENT"]);
      expect([...((await labels("f2")) ?? [])].sort()).toEqual(["INBOX", "SENT"]);
      expect(await inbox()).toEqual([a]);
      expect(await dismissedTab()).toEqual([[d, "dismissed"]]);
    });

    it("Restore from a stale Dismissed tab after the conversation was archived directly in Gmail: the row is removed and the notice says it was no longer under Dismissed (O2, fixed in round 3, review SF2)", { timeout: 60_000 }, async () => {
      const d = await seedThread("tst", [{ id: "k1", labels: ["INBOX"], age: DAY }]);
      expect(await act("dismissThreadAction", { threadId: d, seen: (await threadRow(d))!.lastMessageAt.toISOString(), from: "all" })).toBe(`/inbox?notice=dismissed&undo=${d}`);
      gmail.removeLabels("k1", ["INBOX"]);
      await sync();
      expect(await dismissedTab()).toEqual([]);
      expect(await act("restoreThreadAction", { threadId: d, from: "dismissed" })).toBe("/inbox?view=dismissed&notice=removed");
      expect(await inbox()).toEqual([]);
      expect(fetches).toEqual([]);
    });
  });

  describe("round 3: Restore notices match the state (review SF2)", () => {
    it("archived, then 'Move to Inbox' in Gmail, then Restore from the stale thread page: removed, no request, conversation stays in the Inbox; nothing left to move back: restore_nothing_left, no request", { timeout: 60_000 }, async () => {
      const t = await seedThread("tm2", [{ id: "w1", labels: ["INBOX"], age: DAY }]);
      expect(await act("archiveThreadAction", { threadId: t, seen: (await threadRow(t))!.lastMessageAt.toISOString(), from: "thread" })).toBe(`/inbox?notice=archived&undo=${t}`);
      gmail.addLabels("w1", ["INBOX"]);
      await sync();
      expect(await inbox()).toEqual([t]);
      expect(await act("restoreThreadAction", { threadId: t, from: "thread" })).toBe(`/inbox/${t}?notice=removed`);
      expect(fetches).toHaveLength(1);
      expect(await dismissal(t)).toBeNull();
      expect(await inbox()).toEqual([t]);

      // A listed archived row whose only archived message is gone (the thread lives on through a sent copy).
      const u = await seedThread("tm3", [
        { id: "v1", labels: ["INBOX"], age: DAY },
        { id: "v2", labels: ["SENT"], age: DAY / 2 },
      ]);
      expect(await act("archiveThreadAction", { threadId: u, seen: (await threadRow(u))!.lastMessageAt.toISOString(), from: "all" })).toBe(`/inbox?notice=archived&undo=${u}`);
      expect(fetches).toHaveLength(2);
      gmail.deleteForever("v1");
      await sync();
      expect(await dismissedTab()).toEqual([[u, "archived"]]);
      expect(await act("restoreThreadAction", { threadId: u, from: "dismissed" })).toBe("/inbox?view=dismissed&notice=restore_nothing_left");
      expect(fetches).toHaveLength(2);
      expect(await dismissedTab()).toEqual([]);
      const { DISMISS_NOTICES } = await import("@/app/(app)/inbox/dismiss-notices");
      for (const k of ["removed", "restore_nothing_left"]) {
        expect(DISMISS_NOTICES[k]).not.toMatch(/back in the Inbox|Restored/);
      }
    });
  });

  describe("races around the Gmail call (AC9)", () => {
    it("a new incoming message stored while Gmail is archiving: only the old ids are archived; the conversation stays in the Inbox, not under Dismissed", { timeout: 60_000 }, async () => {
      const t = await seedThread("tr", [{ id: "r1", labels: ["INBOX"], age: DAY }]);
      const seen = (await threadRow(t))!.lastMessageAt.toISOString();
      duringFetch = async () => {
        gmail.deliver({ id: "r2", threadId: "tr", labelIds: ["INBOX", "UNREAD"], internalDate: clock - DAY / 2 });
        await sync();
      };
      expect(await act("archiveThreadAction", { threadId: t, seen, from: "all" })).toBe(`/inbox?notice=archived&undo=${t}`);
      expect(fetches[0]!.body.ids).toEqual(["r1"]);
      expect(await labels("r1")).toEqual([]);
      expect(await labels("r2")).toEqual(["INBOX", "UNREAD"]);
      expect(await inbox()).toEqual([t]);
      expect(await dismissedTab()).toEqual([]);
      // The Inbox doesn't offer Undo for it (no longer listed).
      const { default: Inbox } = await import("@/app/(app)/inbox/page");
      expect(renderToStaticMarkup(await Inbox({ searchParams: Promise.resolve({ notice: "archived", undo: t }) }))).not.toContain(">Undo<");
    });

    it("Disconnect while Gmail is archiving: archive_account_gone notice (round 3, review SF1), no error, no row, audit with a null account", { timeout: 60_000 }, async () => {
      const t = await seedThread("tx", [{ id: "z1", labels: ["INBOX"], age: DAY }]);
      const seen = (await threadRow(t))!.lastMessageAt.toISOString();
      duringFetch = async () => {
        await deleteAccount(database, userId, account.id, { attempts: 1 });
      };
      expect(await act("archiveThreadAction", { threadId: t, seen, from: "thread" })).toBe("/inbox?notice=archive_account_gone");
      expect(await database.select().from(schema.threadDismissals)).toEqual([]);
      const a = await audits();
      // The pre-call audit loses its account id with the account (FK set null), as every audit does.
      expect(a.map((x) => [x.action, x.accountId, x.detail.code ?? null])).toEqual([
        ["thread.archive_requested", null, null],
        ["thread.archive_record_failed", null, "account_disconnected"],
      ]);
    });

    it("the thread is deleted in Gmail while Undo runs (all messages gone): unarchive_thread_gone notice (round 3, review SF1), no error", { timeout: 60_000 }, async () => {
      const t = await seedThread("tg", [{ id: "g1", labels: ["INBOX"], age: DAY }]);
      expect(await act("archiveThreadAction", { threadId: t, seen: (await threadRow(t))!.lastMessageAt.toISOString(), from: "all" })).toBe(`/inbox?notice=archived&undo=${t}`);
      duringFetch = async () => {
        gmail.deleteForever("g1");
        await sync();
      };
      const r = await act("restoreThreadAction", { threadId: t, from: "thread" });
      expect(r).toBe("/inbox?notice=unarchive_thread_gone");
      expect(await threadRow(t)).toBeNull();
    });
  });
});
