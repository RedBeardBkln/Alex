import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "./setup-env";
import { mkdtempSync, readFileSync, rmSync, cpSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, asc, eq, like, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { renderToStaticMarkup } from "react-dom/server";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { executeClaimed, type Sender } from "@/lib/approvals/execute";
import { claimItem, getOwnItem, proposeReply } from "@/lib/approvals/service";
import type { InboxLabelChange, LabelOutcome } from "@/lib/gmail/archive";
import { parseMessage } from "@/lib/gmail/mime";
import type { SendOutcome } from "@/lib/gmail/send";
import { changeLabels, deleteStoredMessage, listInboxThreads, recomputeThread, storeMessage } from "@/lib/gmail/store";
import { GOOGLE_SCOPES } from "@/lib/google";
import { archiveThread, unarchiveThread, type ArchiveDeps } from "@/lib/inbox/archive";
import { dismissThread, listDismissedThreads, recordArchived, restoreDismissed, threadDismissalState } from "@/lib/inbox/dismissals";
import { approveItem } from "./helpers/approve";
import { toFull } from "./mail-fixtures";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// inbox-dismiss-archive (coder), plan §10.2 and v1.1 A.5 (R1, R2): migration 0010, the read-time
// visibility rule, Dismiss/Archive/Restore against Postgres with a fake Gmail label change, history
// convergence, concurrency on a separate pool, content-free audits, a pending assistant reply and a
// suggestion set on a dismissed/archived conversation, and the Inbox/thread page render. Constructed
// data only (example.com/.org addresses).

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string; email: string; timeZone: string | null } | null }));
vi.mock("@/db", async (orig) => ({ ...(await orig<object>()), db: () => state.db }));
vi.mock("@/lib/session", () => ({ requireUser: async () => state.user }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  redirect: (u: string) => {
    throw new Error(`REDIRECT ${u}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const HOST = "alex.example.com";
const MIN = 60_000;
// H2a (B35): `skipped` (a count) on thread.unarchive_requested when Trash/Spam/deleted messages were left out.
const AUDIT_KEYS = new Set(["threadId", "kind", "messages", "code", "skipped"]);

describe.skipIf(!testDbUrl)("inbox Dismiss and Archive (Postgres)", () => {
  let client: Awaited<ReturnType<typeof openTestDb>>["client"];
  let database: Database;
  let pool: ReturnType<typeof postgres>;
  let poolDb: Database;
  let userId: string;
  let account: ConnectedAccount;
  let gid = 0;
  let base: number;
  let modifyCalls: { ids: string[]; change: InboxLabelChange }[];
  let nextOutcome: LabelOutcome;

  beforeAll(async () => {
    ({ client, database } = await openTestDb());
    state.db = database;
    pool = postgres(testDbUrl!, { max: 8, onnotice: () => {} });
    poolDb = drizzle(pool, { schema }) as unknown as Database;
  });
  afterAll(async () => {
    await pool.end();
    await client.end();
  });
  beforeEach(async () => {
    await database.delete(schema.users);
    const u = await makeUser(database);
    userId = u.id;
    state.user = { id: u.id, email: u.email, timeZone: null };
    account = await googleAccount(userId, "work@example.com");
    base = Date.now() - 60 * MIN;
    modifyCalls = [];
    nextOutcome = { kind: "ok" };
  });

  async function googleAccount(uid: string, email: string) {
    const acc = await makeGoogleAccount(database, uid, { email });
    const [row] = await database.update(schema.connectedAccounts).set({ scopes: Object.values(GOOGLE_SCOPES) }).where(eq(schema.connectedAccounts.id, acc.id)).returning();
    return row!;
  }

  const deps = (ex: Database = database): ArchiveDeps => ({
    db: ex,
    modify: async (_getToken, req) => {
      modifyCalls.push({ ids: [...req.ids], change: req.change });
      return nextOutcome;
    },
    tokenFor: () => async () => "token",
    // H2a (B35): the fresh label read before Undo/Restore; every message is outside Trash and Spam here.
    reader: () => ({ getMessageMinimal: async (id: string) => ({ id, threadId: "t", labelIds: [] }) }),
  });

  type Msg = { at: number; labels?: string[]; sent?: boolean };
  /** A thread with the given messages (times relative to `base`), derived columns recomputed. */
  async function thread(messages: Msg[], acc: ConnectedAccount = account) {
    gid += 1;
    const gt = `gt${gid}`;
    const [t] = await database
      .insert(schema.mailThreads)
      .values({ userId: acc.userId, accountId: acc.id, gmailThreadId: gt, subject: "Lunch", lastMessageAt: new Date(base), messageCount: 1, inInbox: true, hasUnread: false })
      .returning();
    const rows = [];
    for (const m of messages) rows.push(await addMessage(t!.id, gt, m, acc));
    await recomputeThread(database, t!.id);
    return { id: t!.id, gt, rows, seen: () => latest(t!.id) };
  }
  async function addMessage(threadId: string, gt: string, m: Msg, acc: ConnectedAccount = account) {
    gid += 1;
    const [row] = await database
      .insert(schema.mailMessages)
      .values({
        userId: acc.userId,
        accountId: acc.id,
        threadId,
        gmailMessageId: `gm${gid}`,
        gmailThreadId: gt,
        internalDate: new Date(base + m.at),
        labelIds: m.labels ?? (m.sent ? ["SENT"] : ["INBOX", "UNREAD"]),
        isSent: m.sent ?? false,
        subject: "Lunch",
        fromHeader: m.sent ? "work@example.com" : "Alice <alice@example.org>",
        toHeader: m.sent ? "alice@example.org" : "work@example.com",
        rfc822MessageId: `<g${gid}@example.org>`,
        headers: [],
        bodyText: "Are you free on Wednesday?",
      })
      .returning();
    return row!;
  }
  async function newMessage(t: { id: string; gt: string }, m: Msg) {
    const row = await addMessage(t.id, t.gt, m);
    await recomputeThread(database, t.id);
    return row;
  }
  const latest = async (threadId: string) => (await database.select().from(schema.mailThreads).where(eq(schema.mailThreads.id, threadId)))[0]!.lastMessageAt;
  const threadRow = async (id: string) => (await database.select().from(schema.mailThreads).where(eq(schema.mailThreads.id, id)))[0] ?? null;
  const labelsOf = async (threadId: string) =>
    (await database.select().from(schema.mailMessages).where(eq(schema.mailMessages.threadId, threadId)).orderBy(asc(schema.mailMessages.internalDate))).map((m) => m.labelIds);
  const dismissal = async (threadId: string) => (await database.select().from(schema.threadDismissals).where(eq(schema.threadDismissals.threadId, threadId)))[0] ?? null;
  const inbox = async (needsReply = false) => (await listInboxThreads(database, userId, { limit: 100, needsReply })).map((t) => t.id);
  const dismissedTab = async () => (await listDismissedThreads(database, userId, { limit: 100 })).map((t) => [t.id, t.kind]);
  /** thread.* audits; one transaction's rows share created_at, so ordered by (created_at, action). */
  const audits = async () =>
    (await database.select().from(schema.auditLog).where(like(schema.auditLog.action, "thread.%")).orderBy(asc(schema.auditLog.createdAt), asc(schema.auditLog.action))).map((a) => ({
      action: a.action,
      accountId: a.accountId,
      detail: a.detail,
    }));

  describe("migration 0010 (AC1)", () => {
    it("the CHECKs reject dismissed with ids, archived without, and 0 or 1,001 ids; rows cascade with thread, account and user", async () => {
      const t = await thread([{ at: 0 }]);
      const row = { threadId: t.id, userId, accountId: account.id, throughAt: new Date(base) };
      const bad: [Partial<typeof schema.threadDismissals.$inferInsert>, string][] = [
        [{ kind: "dismissed", archivedMessageIds: ["a"] }, "thread_dismissals_ids_kind_chk"],
        [{ kind: "archived", archivedMessageIds: null }, "thread_dismissals_ids_kind_chk"],
        [{ kind: "archived", archivedMessageIds: [] }, "thread_dismissals_ids_count_chk"],
        [{ kind: "archived", archivedMessageIds: Array.from({ length: 1001 }, (_, i) => `m${i}`) }, "thread_dismissals_ids_count_chk"],
      ];
      for (const [over, chk] of bad) {
        await expect(database.insert(schema.threadDismissals).values({ ...row, kind: "dismissed", ...over })).rejects.toMatchObject({ cause: { message: expect.stringContaining(chk) } });
      }
      await database.insert(schema.threadDismissals).values({ ...row, kind: "archived", archivedMessageIds: Array.from({ length: 1000 }, (_, i) => `m${i}`) });
      await database.delete(schema.mailThreads).where(eq(schema.mailThreads.id, t.id));
      expect(await dismissal(t.id)).toBeNull();
      const t2 = await thread([{ at: 0 }]);
      await database.insert(schema.threadDismissals).values({ ...row, threadId: t2.id, kind: "dismissed" });
      await database.delete(schema.connectedAccounts).where(eq(schema.connectedAccounts.id, account.id));
      expect(await database.select().from(schema.threadDismissals)).toEqual([]);
      const acc2 = await googleAccount(userId, "other@example.com");
      const t3 = await thread([{ at: 0 }], acc2);
      await database.insert(schema.threadDismissals).values({ threadId: t3.id, userId, accountId: acc2.id, throughAt: new Date(base), kind: "dismissed" });
      await database.delete(schema.users).where(eq(schema.users.id, userId));
      expect(await database.select().from(schema.threadDismissals)).toEqual([]);
    });

    it("applies on a database at the previous head (0009) with data in it", { timeout: 60_000 }, async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "alex-mig-"));
      try {
        cpSync("drizzle", dir, { recursive: true });
        const journalPath = path.join(dir, "meta", "_journal.json");
        const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { idx: number; tag: string }[] };
        // H2a: 0011 came after; the filter below still drops 0010 and everything newer.
        expect(journal.entries.map((e) => e.tag)).toContain("0010_inbox_dismissals");
        writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.idx < 10) }));
        // A separate database on the same test server (the migrations name the public schema), dropped afterwards.
        const admin = postgres(testDbUrl!, { max: 1, onnotice: () => {} });
        const name = "alex_mig10_check";
        await admin.unsafe(`drop database if exists ${name}`);
        await admin.unsafe(`create database ${name}`);
        const url = new URL(testDbUrl!);
        url.pathname = `/${name}`;
        const c = postgres(url.toString(), { max: 1, onnotice: () => {} });
        const d = drizzle(c, { schema });
        try {
          await migrate(d, { migrationsFolder: dir });
          const tables = async () => (await c.unsafe("select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name = 'thread_dismissals'"))[0]!.n;
          expect(await tables()).toBe(0);
          // Data at 0009: a user, an account and a thread.
          const [u] = await d.insert(schema.users).values({ email: "owner@example.com" }).returning();
          const [a] = await d.insert(schema.connectedAccounts).values({ userId: u!.id, provider: "google", providerAccountId: "s1", email: "work@example.com" }).returning();
          const [t] = await d.insert(schema.mailThreads).values({ userId: u!.id, accountId: a!.id, gmailThreadId: "g1", lastMessageAt: new Date(), messageCount: 0, inInbox: true, hasUnread: false }).returning();
          await migrate(d, { migrationsFolder: "drizzle" });
          expect(await tables()).toBe(1);
          await d.insert(schema.threadDismissals).values({ threadId: t!.id, userId: u!.id, accountId: a!.id, kind: "dismissed", throughAt: new Date() });
          expect(await d.select().from(schema.threadDismissals)).toHaveLength(1);
        } finally {
          await c.end();
          await admin.unsafe(`drop database if exists ${name}`);
          await admin.end();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("Dismiss and the read-time rule (AC2, AC6, AC7)", () => {
    it("hidden from All and Needs reply, listed under Dismissed; no Gmail call; audited once", async () => {
      const t = await thread([{ at: 0 }, { at: MIN }]);
      await database.insert(schema.mailTriage).values({ userId, accountId: account.id, messageId: t.rows[1]!.id, threadId: t.id, status: "ok", category: "needs_reply", needsReply: true, provider: "p", model: "m", promptVersion: "v" });
      expect(await inbox()).toEqual([t.id]);
      expect(await inbox(true)).toEqual([t.id]);
      expect(await dismissThread(database, { userId, threadId: t.id, seen: await t.seen() })).toBe("dismissed");
      expect(await inbox()).toEqual([]);
      expect(await inbox(true)).toEqual([]);
      expect(await dismissedTab()).toEqual([[t.id, "dismissed"]]);
      expect(await threadDismissalState(database, userId, t.id)).toBe("dismissed");
      expect(modifyCalls).toEqual([]);
      // Gmail labels untouched.
      expect(await labelsOf(t.id)).toEqual([["INBOX", "UNREAD"], ["INBOX", "UNREAD"]]);
      // A second Dismiss is a no-op with no second audit.
      expect(await dismissThread(database, { userId, threadId: t.id, seen: await t.seen() })).toBe("already_dismissed");
      expect(await audits()).toEqual([{ action: "thread.dismissed", accountId: account.id, detail: { threadId: t.id } }]);
    });

    it("a newer incoming message brings it back; a newer sent message, an older backfilled one and an equal time don't", async () => {
      const t = await thread([{ at: 0 }]);
      await dismissThread(database, { userId, threadId: t.id, seen: await t.seen() });
      await newMessage(t, { at: MIN, sent: true });
      expect(await inbox()).toEqual([]);
      await newMessage(t, { at: -MIN });
      expect(await inbox()).toEqual([]);
      await newMessage(t, { at: 0 });
      expect(await inbox()).toEqual([]);
      expect(await dismissedTab()).toEqual([[t.id, "dismissed"]]);
      await newMessage(t, { at: 1 });
      expect(await inbox()).toEqual([t.id]);
      expect(await dismissedTab()).toEqual([]);
      expect(await threadDismissalState(database, userId, t.id)).toBe("none");
      // Dismissing again replaces the inert row.
      expect(await dismissThread(database, { userId, threadId: t.id, seen: await t.seen() })).toBe("dismissed");
      expect(await inbox()).toEqual([]);
    });

    it("stale page: a non-sent message newer than seen refuses Dismiss and Archive with no change and no Gmail call; a newer sent one doesn't", async () => {
      const t = await thread([{ at: 0 }]);
      const seen = await t.seen();
      await newMessage(t, { at: MIN, sent: true });
      expect(await dismissThread(database, { userId, threadId: t.id, seen })).toBe("dismissed");
      await restoreDismissed(database, { userId, threadId: t.id });
      await newMessage(t, { at: 2 * MIN });
      expect(await dismissThread(database, { userId, threadId: t.id, seen })).toBe("stale");
      expect(await archiveThread(deps(), { userId, threadId: t.id, seen })).toBe("stale");
      expect(modifyCalls).toEqual([]);
      expect(await dismissal(t.id)).toBeNull();
      expect((await audits()).map((a) => a.action)).toEqual(["thread.dismissed", "thread.restored"]);
    });

    it("another user's thread: thread_gone for every action, nothing written, no Gmail call", async () => {
      const other = await makeUser(database, "second@example.com");
      const acc2 = await googleAccount(other.id, "second-work@example.com");
      const t = await thread([{ at: 0 }], acc2);
      const seen = await t.seen();
      expect(await dismissThread(database, { userId, threadId: t.id, seen })).toBe("thread_gone");
      expect(await archiveThread(deps(), { userId, threadId: t.id, seen })).toBe("thread_gone");
      expect(await restoreDismissed(database, { userId, threadId: t.id })).toBe("nothing_to_restore");
      expect(await unarchiveThread(deps(), { userId, threadId: t.id })).toBe("nothing_to_restore");
      expect(modifyCalls).toEqual([]);
      expect(await database.select().from(schema.threadDismissals)).toEqual([]);
      expect(await audits()).toEqual([]);
    });

    it("Restore of a dismissed conversation deletes the row and makes no Gmail call", async () => {
      const t = await thread([{ at: 0 }]);
      await dismissThread(database, { userId, threadId: t.id, seen: await t.seen() });
      expect(await restoreDismissed(database, { userId, threadId: t.id })).toBe("restored");
      expect(await dismissal(t.id)).toBeNull();
      expect(await inbox()).toEqual([t.id]);
      expect(await restoreDismissed(database, { userId, threadId: t.id })).toBe("nothing_to_restore");
      expect(modifyCalls).toEqual([]);
      expect((await audits()).at(-1)).toEqual({ action: "thread.restored", accountId: account.id, detail: { threadId: t.id, kind: "dismissed" } });
    });
  });

  describe("Archive (AC3, AC4, AC7)", () => {
    it("ok: exactly the stored INBOX-carrying ids, INBOX removed locally from exactly those, row archived, two audits", async () => {
      const t = await thread([{ at: 0 }, { at: MIN, sent: true }, { at: 2 * MIN, labels: ["INBOX", "IMPORTANT"] }]);
      const inboxIds = [t.rows[0]!.gmailMessageId, t.rows[2]!.gmailMessageId];
      expect(await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() })).toBe("archived");
      expect(modifyCalls).toEqual([{ ids: inboxIds, change: "archive" }]);
      expect(await labelsOf(t.id)).toEqual([["UNREAD"], ["SENT"], ["IMPORTANT"]]);
      expect((await threadRow(t.id))!.inInbox).toBe(false);
      expect(await dismissal(t.id)).toMatchObject({ kind: "archived", archivedMessageIds: inboxIds, throughAt: await t.seen() });
      expect(await inbox()).toEqual([]);
      expect(await dismissedTab()).toEqual([[t.id, "archived"]]);
      expect(await audits()).toEqual([
        { action: "thread.archive_requested", accountId: account.id, detail: { threadId: t.id, messages: 2 } },
        { action: "thread.archived", accountId: account.id, detail: { threadId: t.id, messages: 2 } },
      ]);
      // Nothing left in the Inbox: a second Archive makes no Gmail call.
      expect(await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() })).toBe("already_archived");
      expect(modifyCalls).toHaveLength(1);
    });

    for (const [outcome, result, action] of [
      [{ kind: "failed", code: "gmail_403" }, "archive_failed", "thread.archive_failed"],
      [{ kind: "failed", code: "reauth_required" }, "reconnect", "thread.archive_failed"],
      [{ kind: "unconfirmed", code: "gmail_5xx" }, "archive_unconfirmed", "thread.archive_unconfirmed"],
      [{ kind: "unconfirmed", code: "timeout" }, "archive_unconfirmed", "thread.archive_unconfirmed"],
    ] as [LabelOutcome, string, string][]) {
      it(`${outcome.kind} ${(outcome as { code: string }).code}: labels, in_inbox and rows unchanged; ${action} audited`, async () => {
        const t = await thread([{ at: 0 }]);
        nextOutcome = outcome;
        expect(await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() })).toBe(result);
        expect(await labelsOf(t.id)).toEqual([["INBOX", "UNREAD"]]);
        expect((await threadRow(t.id))!.inInbox).toBe(true);
        expect(await dismissal(t.id)).toBeNull();
        expect(await inbox()).toEqual([t.id]);
        expect(await audits()).toEqual([
          { action: "thread.archive_requested", accountId: account.id, detail: { threadId: t.id, messages: 1 } },
          { action, accountId: account.id, detail: { threadId: t.id, code: (outcome as { code: string }).code } },
        ]);
      });
    }

    it("an account that needs reconnecting or lacks gmail.modify: reconnect, no Gmail call, no audit", async () => {
      const t = await thread([{ at: 0 }]);
      await database.update(schema.connectedAccounts).set({ status: "reauth_required" }).where(eq(schema.connectedAccounts.id, account.id));
      expect(await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() })).toBe("reconnect");
      await database.update(schema.connectedAccounts).set({ status: "active", scopes: [GOOGLE_SCOPES.calendarReadonly] }).where(eq(schema.connectedAccounts.id, account.id));
      expect(await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() })).toBe("reconnect");
      expect(modifyCalls).toEqual([]);
      expect(await audits()).toEqual([]);
    });

    it("not in the Gmail Inbox: not_in_inbox for Archive and Dismiss, no Gmail call", async () => {
      const t = await thread([{ at: 0, labels: ["IMPORTANT"] }]);
      expect(await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() })).toBe("not_in_inbox");
      expect(await dismissThread(database, { userId, threadId: t.id, seen: await t.seen() })).toBe("not_in_inbox");
      expect(modifyCalls).toEqual([]);
      expect(await dismissal(t.id)).toBeNull();
    });

    it("more than 1,000 INBOX messages: too_large, no Gmail call, no audit", { timeout: 30_000 }, async () => {
      const t = await thread([{ at: 0 }]);
      await database.insert(schema.mailMessages).values(
        Array.from({ length: 1000 }, (_, i) => ({
          userId,
          accountId: account.id,
          threadId: t.id,
          gmailMessageId: `big${i}`,
          gmailThreadId: t.gt,
          internalDate: new Date(base - i * 1000),
          labelIds: ["INBOX"],
          isSent: false,
          headers: [],
        })),
      );
      await recomputeThread(database, t.id);
      expect(await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() })).toBe("too_large");
      expect(modifyCalls).toEqual([]);
      expect(await audits()).toEqual([]);
    });

    it("Gmail ok but the record fails: archive_unrecorded, content-free code audited, Alex unchanged", async () => {
      const t = await thread([{ at: 0 }]);
      await database.execute(sql`create function test_fail_dismissal() returns trigger language plpgsql as $$ begin raise exception 'test-only failure'; end $$`);
      await database.execute(sql`create trigger test_fail_dismissal before insert or update on thread_dismissals for each row execute function test_fail_dismissal()`);
      try {
        expect(await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() })).toBe("archive_unrecorded");
      } finally {
        await database.execute(sql`drop trigger test_fail_dismissal on thread_dismissals; drop function test_fail_dismissal()`);
      }
      expect(modifyCalls).toHaveLength(1);
      expect(await labelsOf(t.id)).toEqual([["INBOX", "UNREAD"]]);
      expect(await dismissal(t.id)).toBeNull();
      expect((await audits()).map((a) => [a.action, a.detail])).toEqual([
        ["thread.archive_requested", { threadId: t.id, messages: 1 }],
        ["thread.archive_record_failed", { threadId: t.id, code: "P0001" }],
      ]);
    });
  });

  describe("Undo and Restore of an archived conversation (AC5)", () => {
    it("re-adds INBOX to exactly the still-stored archived ids, deletes the row, back in All", async () => {
      const t = await thread([{ at: 0 }, { at: MIN }, { at: 2 * MIN, sent: true }]);
      await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() });
      const archived = (await dismissal(t.id))!.archivedMessageIds!;
      expect(archived).toEqual([t.rows[0]!.gmailMessageId, t.rows[1]!.gmailMessageId]);
      // One archived message was deleted in Gmail meanwhile.
      await deleteStoredMessage(database, account.id, t.rows[0]!.gmailMessageId);
      expect(await unarchiveThread(deps(), { userId, threadId: t.id })).toBe("restored");
      expect(modifyCalls.at(-1)).toEqual({ ids: [t.rows[1]!.gmailMessageId], change: "unarchive" });
      expect(await labelsOf(t.id)).toEqual([["INBOX", "UNREAD"], ["SENT"]]);
      expect((await threadRow(t.id))!.inInbox).toBe(true);
      expect(await dismissal(t.id)).toBeNull();
      expect(await inbox()).toEqual([t.id]);
      expect((await audits()).slice(2)).toEqual([
        { action: "thread.unarchive_requested", accountId: account.id, detail: { threadId: t.id, messages: 1 } },
        { action: "thread.unarchived", accountId: account.id, detail: { threadId: t.id, messages: 1 } },
      ]);
    });

    it("on failure or no confirmation the row stays and it's still archived", async () => {
      const t = await thread([{ at: 0 }]);
      await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() });
      for (const [o, r] of [
        [{ kind: "failed", code: "gmail_404" }, "unarchive_failed"],
        [{ kind: "unconfirmed", code: "network" }, "unarchive_unconfirmed"],
        [{ kind: "failed", code: "reauth_required" }, "reconnect"],
      ] as [LabelOutcome, string][]) {
        nextOutcome = o;
        expect(await unarchiveThread(deps(), { userId, threadId: t.id })).toBe(r);
        expect((await dismissal(t.id))!.kind).toBe("archived");
        expect(await labelsOf(t.id)).toEqual([["UNREAD"]]);
        expect(await dismissedTab()).toEqual([[t.id, "archived"]]);
      }
    });

    it("no archived message left, or a row that no longer counts: the row is removed without a Gmail call", async () => {
      const t = await thread([{ at: 0 }, { at: MIN }]);
      await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() });
      // Gmail's own "Move to Inbox": the thread is back, the archived row no longer counts.
      await changeLabels(database, account.id, t.rows[1]!.gmailMessageId, { add: ["INBOX"] });
      expect(await threadDismissalState(database, userId, t.id)).toBe("none");
      expect(await inbox()).toEqual([t.id]);
      const calls = modifyCalls.length;
      // Review SF2: it wasn't under Dismissed any more, so the result (and notice) is `removed`, not `restored`.
      expect(await unarchiveThread(deps(), { userId, threadId: t.id })).toBe("removed");
      expect(modifyCalls).toHaveLength(calls);
      expect(await dismissal(t.id)).toBeNull();
      expect((await audits()).at(-1)).toEqual({ action: "thread.restored", accountId: account.id, detail: { threadId: t.id, kind: "archived", messages: 0 } });
    });

    it("SF2: still listed but every archived message is gone: restore_nothing_left, row removed, no Gmail call", async () => {
      const t = await thread([{ at: 0 }, { at: MIN, sent: true }]);
      await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() });
      await deleteStoredMessage(database, account.id, t.rows[0]!.gmailMessageId);
      expect(await threadDismissalState(database, userId, t.id)).toBe("archived");
      const calls = modifyCalls.length;
      expect(await unarchiveThread(deps(), { userId, threadId: t.id })).toBe("restore_nothing_left");
      expect(modifyCalls).toHaveLength(calls);
      expect(await dismissal(t.id)).toBeNull();
    });

    it("SF2: Restore of a dismissed row that is no longer listed (archived in Gmail meanwhile): removed, not restored", async () => {
      const t = await thread([{ at: 0 }]);
      await dismissThread(database, { userId, threadId: t.id, seen: await t.seen() });
      await changeLabels(database, account.id, t.rows[0]!.gmailMessageId, { remove: ["INBOX"] });
      expect(await dismissedTab()).toEqual([]);
      expect(await restoreDismissed(database, { userId, threadId: t.id })).toBe("removed");
      expect(await dismissal(t.id)).toBeNull();
      expect(modifyCalls).toEqual([]);
    });

    it("SF1: Gmail archived but the thread or the account went away before the record: dedicated results, never 'nothing changed'", async () => {
      const t = await thread([{ at: 0 }]);
      const gone = deps();
      gone.modify = async (_g, req) => {
        modifyCalls.push({ ids: [...req.ids], change: req.change });
        await database.delete(schema.mailThreads).where(eq(schema.mailThreads.id, t.id));
        return { kind: "ok" };
      };
      expect(await archiveThread(gone, { userId, threadId: t.id, seen: await t.seen() })).toBe("archive_thread_gone");
      const t2 = await thread([{ at: 0 }]);
      const disc = deps();
      disc.modify = async () => {
        await database.delete(schema.connectedAccounts).where(eq(schema.connectedAccounts.id, account.id));
        return { kind: "ok" };
      };
      expect(await archiveThread(disc, { userId, threadId: t2.id, seen: await t2.seen() })).toBe("archive_account_gone");
    });
  });

  describe("ingestion: reappear and convergence (AC6, AC10)", () => {
    it("a new INBOX message stored by storeMessage brings an archived conversation back and out of Dismissed", async () => {
      const t = await thread([{ at: 0 }]);
      await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() });
      expect(await inbox()).toEqual([]);
      const full = toFull({ id: "reply1", threadId: t.gt, labelIds: ["INBOX", "UNREAD"], internalDate: base + 5 * MIN });
      await storeMessage(database, {
        account,
        gmailMessageId: "reply1",
        gmailThreadId: t.gt,
        historyId: "1",
        internalDate: new Date(base + 5 * MIN),
        labelIds: ["INBOX", "UNREAD"],
        snippet: null,
        sizeEstimate: 1,
        parsed: parseMessage(full),
        bodyIncomplete: false,
        createThread: true,
      });
      expect(await inbox()).toEqual([t.id]);
      expect(await dismissedTab()).toEqual([]);
    });

    it("history labelsRemoved/labelsAdded INBOX after Alex's own record is a no-op; in the other order the record's label update is the no-op", async () => {
      const t = await thread([{ at: 0 }]);
      const gm = t.rows[0]!.gmailMessageId;
      await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() });
      const before = (await database.select().from(schema.mailMessages).where(eq(schema.mailMessages.threadId, t.id)))[0]!.updatedAt;
      const threadBefore = (await threadRow(t.id))!.updatedAt;
      await changeLabels(database, account.id, gm, { remove: ["INBOX"] });
      expect((await database.select().from(schema.mailMessages).where(eq(schema.mailMessages.threadId, t.id)))[0]!.updatedAt).toEqual(before);
      expect((await threadRow(t.id))!.updatedAt).toEqual(threadBefore);
      // Undo, then history's labelsAdded INBOX: no change either.
      await unarchiveThread(deps(), { userId, threadId: t.id });
      const afterUndo = (await database.select().from(schema.mailMessages).where(eq(schema.mailMessages.threadId, t.id)))[0]!.updatedAt;
      await changeLabels(database, account.id, gm, { add: ["INBOX"] });
      expect((await database.select().from(schema.mailMessages).where(eq(schema.mailMessages.threadId, t.id)))[0]!.updatedAt).toEqual(afterUndo);
      // Other order: history removes INBOX first, then the record transaction runs.
      const t2 = await thread([{ at: 0 }]);
      const gm2 = t2.rows[0]!.gmailMessageId;
      await changeLabels(database, account.id, gm2, { remove: ["INBOX"] });
      const m2 = (await database.select().from(schema.mailMessages).where(eq(schema.mailMessages.threadId, t2.id)))[0]!.updatedAt;
      const th2 = (await threadRow(t2.id))!.updatedAt;
      expect(await recordArchived(database, { userId, accountId: account.id, threadId: t2.id, ids: [gm2], seen: await t2.seen() })).toBe("recorded");
      expect((await database.select().from(schema.mailMessages).where(eq(schema.mailMessages.threadId, t2.id)))[0]!.updatedAt).toEqual(m2);
      expect((await threadRow(t2.id))!.updatedAt).toEqual(th2);
      expect((await dismissal(t2.id))!.kind).toBe("archived");
    });

    it("archived directly in Gmail (no row): not in the Inbox, not under Dismissed", async () => {
      const t = await thread([{ at: 0 }]);
      await changeLabels(database, account.id, t.rows[0]!.gmailMessageId, { remove: ["INBOX"] });
      expect(await inbox()).toEqual([]);
      expect(await dismissedTab()).toEqual([]);
    });
  });

  describe("concurrency (AC9, separate pool)", () => {
    it("two Dismiss calls in parallel: one row, one audit", async () => {
      const t = await thread([{ at: 0 }]);
      const seen = await t.seen();
      for (let i = 0; i < 5; i++) {
        await database.delete(schema.threadDismissals);
        await database.delete(schema.auditLog);
        const results = await Promise.all([dismissThread(poolDb, { userId, threadId: t.id, seen }), dismissThread(poolDb, { userId, threadId: t.id, seen })]);
        expect(results.sort()).toEqual(["already_dismissed", "dismissed"]);
        expect(await database.select().from(schema.threadDismissals)).toHaveLength(1);
        expect(await audits()).toHaveLength(1);
      }
    });

    it("the archive record and a concurrent history label change on the same thread don't deadlock", { timeout: 30_000 }, async () => {
      for (let i = 0; i < 10; i++) {
        const t = await thread([{ at: 0 }, { at: 1 }, { at: 2 }]);
        const ids = t.rows.map((r) => r.gmailMessageId);
        const results = await Promise.all([
          recordArchived(poolDb, { userId, accountId: account.id, threadId: t.id, ids, seen: await t.seen() }),
          changeLabels(poolDb, account.id, ids[2]!, { remove: ["UNREAD"] }),
          changeLabels(poolDb, account.id, ids[0]!, { remove: ["INBOX"] }),
        ]);
        expect(results[0]).toBe("recorded");
        expect((await threadRow(t.id))!.inInbox).toBe(false);
      }
    });

    it("the archive record waits for a Disconnect that holds the account, then ends with account_disconnected (no 40P01)", { timeout: 30_000 }, async () => {
      const t = await thread([{ at: 0 }]);
      const seen = await t.seen();
      let recordPromise: Promise<string> | null = null;
      await pool.begin(async (tx) => {
        await tx`delete from connected_accounts where id = ${account.id}`;
        recordPromise = recordArchived(poolDb, { userId, accountId: account.id, threadId: t.id, ids: [t.rows[0]!.gmailMessageId], seen });
        await new Promise((r) => setTimeout(r, 300));
      });
      expect(await recordPromise!).toBe("account_gone");
      expect(await database.select().from(schema.threadDismissals)).toEqual([]);
      expect(await audits()).toEqual([{ action: "thread.archive_record_failed", accountId: null, detail: { threadId: t.id, code: "account_disconnected" } }]);
    });
  });

  describe("audits are content-free (AC15)", () => {
    it("every thread.* audit has only threadId, kind, messages and code; no Gmail id, subject or address", async () => {
      const t = await thread([{ at: 0 }, { at: MIN }]);
      await dismissThread(database, { userId, threadId: t.id, seen: await t.seen() });
      await restoreDismissed(database, { userId, threadId: t.id });
      nextOutcome = { kind: "unconfirmed", code: "timeout" };
      await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() });
      nextOutcome = { kind: "ok" };
      await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() });
      nextOutcome = { kind: "failed", code: "gmail_400" };
      await unarchiveThread(deps(), { userId, threadId: t.id });
      nextOutcome = { kind: "ok" };
      await unarchiveThread(deps(), { userId, threadId: t.id });
      const rows = await audits();
      expect(rows.length).toBeGreaterThanOrEqual(9);
      const json = JSON.stringify(rows);
      for (const r of t.rows) expect(json).not.toContain(r.gmailMessageId);
      expect(json).not.toContain(t.gt);
      expect(json).not.toMatch(/Lunch|example\.(com|org)|Wednesday/);
      for (const r of rows) for (const k of Object.keys(r.detail as object)) expect(AUDIT_KEYS.has(k), `${r.action}: ${k}`).toBe(true);
    });
  });

  describe("other features on a dismissed or archived conversation (v1.1 A.5 R1, R2)", () => {
    const FIELDS = { aliasAddress: "sam@example.com", displayName: "Sam", title: "Executive Assistant", company: "Example Company", website: "example.com", ownerReference: "Ms Example" };

    for (const how of ["dismissed", "archived"] as const) {
      it(`R1: a pending assistant reply on a ${how} conversation is unchanged, approvable and executes through the fake executor`, async () => {
        await database.insert(schema.assistantIdentities).values({ accountId: account.id, userId, enabled: true, aliasState: "verified", aliasCheckedAt: new Date(), ...FIELDS });
        const t = await thread([{ at: 0 }]);
        const r = await proposeReply(database, { userId, threadId: t.id, parentMessageId: t.rows[0]!.id, to: "alice@example.org", cc: "", subject: "Re: Lunch", bodyText: "Wednesday works.", includeQuote: false, sendAs: "assistant" });
        expect(r.ok).toBe(true);
        const itemId = (r as { itemId: string }).itemId;
        const before = (await getOwnItem(database, userId, itemId))!;
        const approvalAudits = async () => (await database.select().from(schema.auditLog).where(like(schema.auditLog.action, "approval.%")).orderBy(asc(schema.auditLog.createdAt), asc(schema.auditLog.action))).map((a) => a.detail);
        const auditsBefore = await approvalAudits();
        if (how === "dismissed") expect(await dismissThread(database, { userId, threadId: t.id, seen: await t.seen() })).toBe("dismissed");
        else expect(await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() })).toBe("archived");
        const after = (await getOwnItem(database, userId, itemId))!;
        expect(after).toEqual(before);
        expect(await approvalAudits()).toEqual(auditsBefore);
        expect(await approveItem(database, { userId, itemId, revision: after.revision, contentHash: after.contentHash, ackThreadChange: false, shownThreadChangedAt: null, messageIdHost: HOST })).toEqual({ kind: "approved" });
        const sends: unknown[] = [];
        const send: Sender = async (_acc, req) => {
          sends.push(req);
          return { kind: "succeeded", gmailMessageId: "sent1", gmailThreadId: t.gt } satisfies SendOutcome;
        };
        const claim = await claimItem(database, userId, itemId);
        const out = await executeClaimed({ db: database, send, checkSendAs: async () => ({ ok: true, state: "verified", treatAsAlias: true, hasReplyTo: false }), now: () => new Date() }, itemId, claim!.executionId);
        expect(out).toMatchObject({ kind: "succeeded" });
        expect(sends).toHaveLength(1);
        // The approval audit details have the same keys as before (no new key from this phase).
        const keys = (await approvalAudits()).map((d) => Object.keys(d as object).sort().join(","));
        expect(keys.every((k) => !/thread|dismiss|archiv/i.test(k))).toBe(true);
      });
    }

    it("R2: a suggestion set (sender assistant) is identical before and after Dismiss and Archive", async () => {
      const t = await thread([{ at: 0 }]);
      await database.insert(schema.replySuggestions).values({ userId, accountId: account.id, threadId: t.id, parentMessageId: t.rows[0]!.id, suggestions: ["Yes, Wednesday works."], model: "m", promptVersion: "v", sender: "assistant" });
      const snapshot = async () => await database.select().from(schema.replySuggestions).where(eq(schema.replySuggestions.threadId, t.id));
      const before = await snapshot();
      await dismissThread(database, { userId, threadId: t.id, seen: await t.seen() });
      expect(await snapshot()).toEqual(before);
      await restoreDismissed(database, { userId, threadId: t.id });
      await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() });
      expect(await snapshot()).toEqual(before);
      await unarchiveThread(deps(), { userId, threadId: t.id });
      expect(await snapshot()).toEqual(before);
    });
  });

  describe("pages (render, AC12)", () => {
    async function inboxPage(params: Record<string, string>) {
      const { default: Inbox } = await import("@/app/(app)/inbox/page");
      return renderToStaticMarkup(await Inbox({ searchParams: Promise.resolve(params) }));
    }
    async function threadPage(threadId: string, params: Record<string, string> = {}) {
      const { default: Page } = await import("@/app/(app)/inbox/[threadId]/page");
      return renderToStaticMarkup(await Page({ params: Promise.resolve({ threadId }), searchParams: Promise.resolve(params) }));
    }
    const forms = (html: string) => [...html.matchAll(/<form[^>]*>([\s\S]*?)<\/form>/g)].map((m) => m[1]!);
    const hidden = (form: string, name: string) => form.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1] ?? null;

    it("Inbox rows carry Dismiss and Archive with the row's thread, seen and view; the Dismissed tab lists with Restore; Undo only while listed", { timeout: 30_000 }, async () => {
      const t = await thread([{ at: 0 }]);
      const all = await inboxPage({});
      expect(all).toContain("Dismissed</a>");
      expect(all).toContain("Alex archives a conversation in Gmail only when you click Archive");
      const rowForms = forms(all).filter((f) => hidden(f, "threadId") === t.id);
      expect(rowForms).toHaveLength(2);
      for (const f of rowForms) {
        expect(hidden(f, "seen")).toBe((await t.seen()).toISOString());
        expect(hidden(f, "from")).toBe("all");
      }
      expect(rowForms.map((f) => f.match(/>(Dismiss|Archive)</)?.[1])).toEqual(["Dismiss", "Archive"]);

      await dismissThread(database, { userId, threadId: t.id, seen: await t.seen() });
      const tab = await inboxPage({ view: "dismissed" });
      expect(tab).toContain("Dismissed in Alex");
      const restore = forms(tab).filter((f) => hidden(f, "threadId") === t.id);
      expect(restore).toHaveLength(1);
      expect(hidden(restore[0]!, "from")).toBe("dismissed");
      expect(restore[0]).toContain(">Restore<");

      const undo = await inboxPage({ notice: "dismissed", undo: t.id });
      expect(undo).toContain("Dismissed. It&#x27;s under Dismissed");
      expect(forms(undo).some((f) => hidden(f, "threadId") === t.id && f.includes(">Undo<"))).toBe(true);
      // Not listed any more (restored), another user's id or junk: the notice without Undo, nothing echoed.
      await restoreDismissed(database, { userId, threadId: t.id });
      for (const u of [t.id, "00000000-0000-4000-8000-000000000999", "<b>x</b>"]) {
        const html = await inboxPage({ notice: "dismissed", undo: u });
        expect(html).not.toContain(">Undo<");
        expect(html).not.toContain("&lt;b&gt;x");
      }
    });

    it("thread page: Dismiss/Archive in the Inbox, Restore and the badge when dismissed, one Archived badge plus Restore when archived; notices allowlisted", { timeout: 30_000 }, async () => {
      const t = await thread([{ at: 0 }]);
      const open = await threadPage(t.id);
      const own = forms(open).filter((f) => hidden(f, "from") === "thread");
      expect(own.map((f) => f.match(/>(Dismiss|Archive|Restore)</)?.[1])).toEqual(["Dismiss", "Archive"]);
      expect(open).not.toContain("Archived in Gmail");

      await dismissThread(database, { userId, threadId: t.id, seen: await t.seen() });
      const dis = await threadPage(t.id);
      expect(dis).toContain("Dismissed in Alex");
      expect(forms(dis).filter((f) => hidden(f, "from") === "thread").map((f) => f.match(/>(Dismiss|Archive|Restore)</)?.[1])).toEqual(["Restore"]);

      await restoreDismissed(database, { userId, threadId: t.id });
      await archiveThread(deps(), { userId, threadId: t.id, seen: await t.seen() });
      const arc = await threadPage(t.id, { notice: "restored" });
      expect(arc.split("Archived in Gmail").length - 1).toBe(1);
      expect(arc).not.toContain("Dismissed in Alex");
      expect(forms(arc).filter((f) => hidden(f, "from") === "thread").map((f) => f.match(/>(Dismiss|Archive|Restore)</)?.[1])).toEqual(["Restore"]);
      expect(arc).toContain("Moves it back to the Gmail Inbox");
      expect(arc).toContain("Restored.");
      for (const v of ["constructor", "__proto__", "<b>x</b>", "account_disconnected"]) {
        const html = await threadPage(t.id, { notice: v });
        expect(html, v).not.toContain('role="status"');
      }
    });
  });
});
