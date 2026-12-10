import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "./setup-env";
import { and, asc, eq, like, sql } from "drizzle-orm";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { ReauthRequiredError } from "@/lib/accounts";
import { contentHash } from "@/lib/approvals/payload";
import { editItem, getItemView, getOwnItem, proposeAiReply, proposeReply, proposeTemplateReply, rejectItem } from "@/lib/approvals/service";
import type { InboxLabelChange, LabelOutcome } from "@/lib/gmail/archive";
import { GmailApiError, GmailShapeError } from "@/lib/gmail/client";
import { listInboxThreads, recomputeThread } from "@/lib/gmail/store";
import { GOOGLE_SCOPES } from "@/lib/google";
import type { TokenProvider } from "@/lib/google-api";
import { archiveThread, unarchiveThread, type ArchiveDeps } from "@/lib/inbox/archive";
import type { RestoreReader } from "@/lib/inbox/restore-check";
import { createTemplate } from "@/lib/quick-replies/templates";
import { approveItem } from "./helpers/approve";
import { FakeGmail } from "./mail-fixtures";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// H2a (coder), plan §4.8 "DB" and v1.1 A.7: against a disposable Postgres (TEST_DATABASE_URL).
// - B18: a reply parent in Trash or Spam is refused on the typed, template and AI propose paths.
// - A7: an approve whose item was closed or edited before the transaction's re-read is stale, with
//   no new_recipient_limit audit and no seen/cap query.
// - A11: getItemView runs no seen/cap query for a closed item.
// - A8: the migration 0011 CHECK (a missing `threading` key counts as null).
// - B35 (Q5 option b): the fresh label read before Undo/Restore, with FakeGmail and failing readers.
// - B36: the Inbox list's sender subquery is scoped to the user.
// Constructed data only (example.com/.org addresses). No live Google.

const counts = vi.hoisted(() => ({ firstTime: 0, usedToday: 0 }));
vi.mock("@/lib/approvals/seen", async (orig) => {
  const real = await orig<typeof import("@/lib/approvals/seen")>();
  return {
    ...real,
    firstTimeRecipients: (...a: Parameters<typeof real.firstTimeRecipients>) => {
      counts.firstTime++;
      return real.firstTimeRecipients(...a);
    },
    newRecipientsUsedToday: (...a: Parameters<typeof real.newRecipientsUsedToday>) => {
      counts.usedToday++;
      return real.newRecipientsUsedToday(...a);
    },
  };
});

const HOST = "alex.example.com";
const MIN = 60_000;

/** The Postgres error behind a drizzle query error (drizzle wraps it as cause). */
async function pgError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    const cause = (err as { cause?: { message?: string; code?: string } }).cause;
    return `${cause?.code ?? ""} ${String(cause?.message ?? (err as Error).message)}`;
  }
  return "no error";
}

describe.skipIf(!testDbUrl)("H2a (Postgres)", () => {
  let client: Awaited<ReturnType<typeof openTestDb>>["client"];
  let database: Database;
  let userId: string;
  let account: ConnectedAccount;
  let gid = 0;
  let base: number;

  beforeAll(async () => {
    ({ client, database } = await openTestDb());
  });
  afterAll(async () => {
    await client.end();
  });
  beforeEach(async () => {
    await database.delete(schema.users);
    userId = (await makeUser(database)).id;
    account = await googleAccount(userId, "work@example.com");
    base = Date.now() - 60 * MIN;
    counts.firstTime = 0;
    counts.usedToday = 0;
  });

  async function googleAccount(uid: string, email: string) {
    const acc = await makeGoogleAccount(database, uid, { email });
    const [row] = await database.update(schema.connectedAccounts).set({ scopes: Object.values(GOOGLE_SCOPES) }).where(eq(schema.connectedAccounts.id, acc.id)).returning();
    return row!;
  }

  type Msg = { at: number; labels?: string[]; sent?: boolean; from?: string };
  async function thread(messages: Msg[], acc: ConnectedAccount = account) {
    gid += 1;
    const gt = `h2gt${gid}`;
    const [t] = await database
      .insert(schema.mailThreads)
      .values({ userId: acc.userId, accountId: acc.id, gmailThreadId: gt, subject: "Lunch", lastMessageAt: new Date(base), messageCount: 1, inInbox: true, hasUnread: false })
      .returning();
    const rows = [];
    for (const m of messages) rows.push(await addMessage(t!.id, gt, m, acc));
    await recomputeThread(database, t!.id);
    return { id: t!.id, gt, rows };
  }
  async function addMessage(threadId: string, gt: string, m: Msg, acc: ConnectedAccount = account) {
    gid += 1;
    const [row] = await database
      .insert(schema.mailMessages)
      .values({
        userId: acc.userId,
        accountId: acc.id,
        threadId,
        gmailMessageId: `h2gm${gid}`,
        gmailThreadId: gt,
        internalDate: new Date(base + m.at),
        labelIds: m.labels ?? (m.sent ? ["SENT"] : ["INBOX", "UNREAD"]),
        isSent: m.sent ?? false,
        subject: "Lunch",
        fromHeader: m.from ?? (m.sent ? "work@example.com" : "Alice <alice@example.org>"),
        toHeader: m.sent ? "alice@example.org" : "work@example.com",
        rfc822MessageId: `<h2g${gid}@example.org>`,
        headers: [],
        bodyText: "Are you free on Wednesday?",
      })
      .returning();
    return row!;
  }
  const items = async () => database.select().from(schema.approvalItems);
  const audits = async (prefix: string) =>
    (await database.select().from(schema.auditLog).where(like(schema.auditLog.action, `${prefix}%`)).orderBy(asc(schema.auditLog.createdAt), asc(schema.auditLog.action))).map((a) => ({
      action: a.action,
      detail: a.detail as Record<string, unknown>,
    }));

  // ---- B18 ----------------------------------------------------------------------------------------

  describe("B18: a reply parent in Trash or Spam is refused on every propose path (AC6)", () => {
    async function setup(label: "TRASH" | "SPAM", extra: string[] = []) {
      const t = await thread([{ at: 0 }, { at: MIN, labels: [label, ...extra] }]);
      const { ok, templateId } = (await createTemplate(database, userId, { title: "Thanks", body: "Thanks!" })) as { ok: true; templateId: string };
      expect(ok).toBe(true);
      return { t, visible: t.rows[0]!, hidden: t.rows[1]!, templateId };
    }
    const typed = (threadId: string, parentMessageId: string) =>
      proposeReply(database, { userId, threadId, parentMessageId, to: "alice@example.org", cc: "", subject: "Re: Lunch", bodyText: "ok", includeQuote: false });
    const template = (threadId: string, parentMessageId: string, templateId: string) => proposeTemplateReply(database, { userId, threadId, parentMessageId, templateId });
    const aiReply = (threadId: string, parentMessageId: string) => proposeAiReply(database, { userId, threadId, parentMessageId, mode: "reply", body: "Sounds good." });

    for (const [label, extra] of [["TRASH", []], ["SPAM", []], ["TRASH", ["SENT"]]] as const) {
      it(`${[label, ...extra].join("+")} parent: not_found on the typed, template and AI paths, with no item and no audit; the visible parent still works`, async () => {
        const { t, visible, hidden, templateId } = await setup(label, [...extra]);
        const before = (await audits("approval.")).length;
        expect(await typed(t.id, hidden.id)).toEqual({ ok: false, error: "not_found" });
        expect(await template(t.id, hidden.id, templateId)).toEqual({ ok: false, error: "not_found" });
        expect(await aiReply(t.id, hidden.id)).toEqual({ ok: false, error: "not_found" });
        expect(await items()).toEqual([]);
        expect((await audits("approval.")).length).toBe(before);
        // Baseline: the visible parent succeeds on all three.
        expect((await typed(t.id, visible.id)).ok).toBe(true);
        expect((await template(t.id, visible.id, templateId)).ok).toBe(true);
        expect((await aiReply(t.id, visible.id)).ok).toBe(true);
        expect(await items()).toHaveLength(3);
      });
    }

    it("no parent id given: the default is the newest visible message (unchanged); an own-only thread still works", async () => {
      const t = await thread([{ at: 0 }, { at: MIN, labels: ["TRASH"] }]);
      const r = await proposeAiReply(database, { userId, threadId: t.id, mode: "reply", body: "Sounds good." });
      expect(r.ok).toBe(true);
      expect((await getOwnItem(database, userId, (r as { itemId: string }).itemId))!.parentMessageId).toBe(t.rows[0]!.id);
      const own = await thread([{ at: 0, sent: true }]);
      expect((await typed(own.id, own.rows[0]!.id)).ok).toBe(true);
    });
  });

  // ---- A7 ------------------------------------------------------------------------------------------

  describe("A7: the approve transaction re-reads the item (AC7)", () => {
    /** The database, except that `hook` runs (on the same connection) right before approve's transaction starts. */
    const interleaved = (hook: () => Promise<unknown>) =>
      new Proxy(database, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return async (cb: (tx: unknown) => Promise<unknown>) => {
              await hook();
              return target.transaction(cb as never);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }) as Database;

    async function pendingItem() {
      const t = await thread([{ at: 0 }]);
      const r = await proposeReply(database, { userId, threadId: t.id, parentMessageId: t.rows[0]!.id, to: "first@example.org", cc: "", subject: "Re: Lunch", bodyText: "ok", includeQuote: false });
      return (await getOwnItem(database, userId, (r as { itemId: string }).itemId))!;
    }
    const input = (item: schema.ApprovalItem) => ({ userId, itemId: item.id, revision: item.revision, contentHash: item.contentHash, ackThreadChange: false, shownThreadChangedAt: null, messageIdHost: HOST, newRecipientLimit: 0 });

    it("baseline: with no interleaving the zero limit refuses with new_recipient_limit and its audit", async () => {
      const item = await pendingItem();
      expect(await approveItem(database, input(item))).toEqual({ kind: "blocked", reason: "new_recipient_limit" });
      expect(await audits("approval.new_recipient_limit")).toHaveLength(1);
      expect(counts.firstTime).toBe(1);
    });

    it("rejected between the outer read and the transaction: stale, no limit audit, no seen or cap query", async () => {
      const item = await pendingItem();
      counts.firstTime = 0;
      const r = await approveItem(interleaved(() => rejectItem(database, userId, item.id)), input(item));
      expect(r).toEqual({ kind: "stale", status: "rejected" });
      expect(await audits("approval.new_recipient_limit")).toEqual([]);
      expect(counts).toEqual({ firstTime: 0, usedToday: 0 });
      expect((await getOwnItem(database, userId, item.id))!.status).toBe("rejected");
    });

    it("edited (new revision) between the outer read and the transaction: stale (still pending), no limit audit, no seen query", async () => {
      const item = await pendingItem();
      counts.firstTime = 0;
      const edit = () => editItem(database, { userId, itemId: item.id, revision: item.revision, to: "first@example.org", cc: "", subject: "Re: Lunch", bodyText: "changed", includeQuote: false });
      const r = await approveItem(interleaved(edit), input(item));
      expect(r).toEqual({ kind: "stale", status: "pending" });
      expect(await audits("approval.new_recipient_limit")).toEqual([]);
      expect(counts).toEqual({ firstTime: 0, usedToday: 0 });
    });

    it("cancelled, or approved by another click, in between: stale too", async () => {
      const a = await pendingItem();
      const sql1 = () => database.update(schema.approvalItems).set({ status: "cancelled" }).where(eq(schema.approvalItems.id, a.id));
      expect(await approveItem(interleaved(sql1), input(a))).toEqual({ kind: "stale", status: "cancelled" });
      const b = await pendingItem();
      const other = () => approveItem(database, { ...input(b), newRecipientLimit: 10 });
      expect(await approveItem(interleaved(other), { ...input(b), newRecipientLimit: 10 })).toEqual({ kind: "stale", status: "approved" });
      expect(await audits("approval.approved")).toHaveLength(1);
      expect(await audits("approval.new_recipient_limit")).toEqual([]);
    });
  });

  // ---- A11 -----------------------------------------------------------------------------------------

  describe("A11: getItemView runs the seen and cap queries only for an open item (AC8)", () => {
    it("pending and failed: both queries run; succeeded, rejected, cancelled, executing, approved, unknown: neither", async () => {
      const t = await thread([{ at: 0 }]);
      const r = await proposeReply(database, { userId, threadId: t.id, parentMessageId: t.rows[0]!.id, to: "first@example.org", cc: "", subject: "Re: Lunch", bodyText: "ok", includeQuote: false });
      const id = (r as { itemId: string }).itemId;
      const view = async () => {
        counts.firstTime = 0;
        counts.usedToday = 0;
        const v = (await getItemView(database, userId, id, { newRecipientLimit: 10 }))!;
        return { v, counts: { ...counts } };
      };
      for (const status of ["pending", "failed"] as const) {
        await database.update(schema.approvalItems).set({ status }).where(eq(schema.approvalItems.id, id));
        const { v, counts: c } = await view();
        expect(c, status).toEqual({ firstTime: 1, usedToday: 1 });
        expect(v.firstTime, status).toEqual(["first@example.org"]);
      }
      for (const status of ["succeeded", "rejected", "cancelled", "executing", "approved", "unknown"] as const) {
        await database.update(schema.approvalItems).set({ status }).where(eq(schema.approvalItems.id, id));
        const { v, counts: c } = await view();
        expect(c, status).toEqual({ firstTime: 0, usedToday: 0 });
        expect(v.firstTime, status).toEqual([]);
        expect(v.cap, status).toEqual({ limit: 10, usedToday: 0, remaining: 10 });
        // The IDN map and everything else the page shows for a closed item is still computed.
        expect(v.idn, status).toEqual({});
        expect(v.shown.to, status).toEqual(["first@example.org"]);
      }
    });
  });

  // ---- A8 ------------------------------------------------------------------------------------------

  describe("A8: migration 0011's CHECK (AC9)", () => {
    it("a missing threading key with a thread is refused (23514); threading null without a thread and a threading object with a thread are accepted", async () => {
      const t = await thread([{ at: 0 }]);
      const base = { to: ["bob@example.org"], cc: [], subject: "s", bodyText: "b", quote: null, replyToNotice: false };
      const row = (payload: unknown, linked: boolean) =>
        database.insert(schema.approvalItems).values({
          userId,
          kind: "email.send",
          source: "owner",
          status: "pending",
          accountId: account.id,
          threadId: linked ? t.id : null,
          parentMessageId: linked ? t.rows[0]!.id : null,
          payload: payload as schema.ApprovalItem["payload"],
          revision: 1,
          contentHash: contentHash("email.send", account.id, payload),
        });
      const noKey = await pgError(row(base, true));
      expect(noKey).toMatch(/^23514 .*approval_items_new_message_shape_chk/);
      // Only the parent link, or only the thread link, is refused too.
      expect(await pgError(database.insert(schema.approvalItems).values({ userId, kind: "email.send", source: "owner", status: "pending", accountId: account.id, threadId: t.id, payload: base as never, revision: 1, contentHash: "x" }))).toMatch(/^23514 /);
      expect(await pgError(row({ ...base, threading: null }, true))).toMatch(/^23514 /);
      expect(await pgError(row({ ...base, threading: null }, false))).toBe("no error");
      expect(await pgError(row(base, false))).toBe("no error");
      const threading = { gmailThreadId: t.gt, inReplyTo: "<h2g@example.org>", references: ["<h2g@example.org>"] };
      expect(await pgError(row({ ...base, threading }, true))).toBe("no error");
    });

    it("applies on a database at the previous head (0010) holding items; the SETUP §20.1 pre-check finds a blocking row, and the migration refuses it until it's gone", { timeout: 60_000 }, async () => {
      const { mkdtempSync, readFileSync, writeFileSync, cpSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const path = await import("node:path");
      const postgres = (await import("postgres")).default;
      const { drizzle } = await import("drizzle-orm/postgres-js");
      const { migrate } = await import("drizzle-orm/postgres-js/migrator");
      const dir = mkdtempSync(path.join(tmpdir(), "alex-mig11-"));
      const admin = postgres(testDbUrl!, { max: 1, onnotice: () => {} });
      const name = "alex_mig11_check";
      try {
        cpSync("drizzle", dir, { recursive: true });
        const journalPath = path.join(dir, "meta", "_journal.json");
        const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
        expect(journal.entries.map((e) => e.tag)).toContain("0011_approval_threading_check");
        writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.tag < "0011_") }));
        await admin.unsafe(`drop database if exists ${name}`);
        await admin.unsafe(`create database ${name}`);
        const url = new URL(testDbUrl!);
        url.pathname = `/${name}`;
        const c = postgres(url.toString(), { max: 1, onnotice: () => {} });
        const d = drizzle(c, { schema }) as unknown as Database;
        try {
          await migrate(d, { migrationsFolder: dir });
          // Data at 0010: a reply item (threading object), a new message (threading null), and one
          // linked row with no threading key, which the old CHECK let through.
          const u = await makeUser(d, "mig@example.com");
          const a = await makeGoogleAccount(d, u.id, { email: "mig-work@example.com" });
          const [t] = await d.insert(schema.mailThreads).values({ userId: u.id, accountId: a.id, gmailThreadId: "mig1", lastMessageAt: new Date(), messageCount: 1, inInbox: true, hasUnread: false }).returning();
          const base = { to: ["bob@example.org"], cc: [], subject: "s", bodyText: "b", quote: null, replyToNotice: false };
          const item = (payload: unknown, linked: boolean) =>
            d.insert(schema.approvalItems).values({ userId: u.id, kind: "email.send", source: "owner", status: "pending", accountId: a.id, threadId: linked ? t!.id : null, payload: payload as never, revision: 1, contentHash: "x" }).returning();
          await item({ ...base, threading: { gmailThreadId: "mig1", inReplyTo: null, references: [] } }, true);
          await item({ ...base, threading: null }, false);
          const [bad] = await item(base, true);
          // The exact query from SETUP §20.1.
          const precheck = async () =>
            (await c.unsafe("select count(*) from approval_items where kind = 'email.send' and not (payload ? 'threading') and (thread_id is not null or parent_message_id is not null);"))[0]!.count;
          expect(String(await precheck())).toBe("1");
          // Migrating now fails (and the migrator's transaction leaves the database at 0010).
          const err = await migrate(d, { migrationsFolder: "drizzle" }).then(
            () => null,
            (e: unknown) => e as { cause?: { code?: string } },
          );
          expect(err?.cause?.code ?? (err as { code?: string } | null)?.code).toBe("23514");
          await d.delete(schema.approvalItems).where(eq(schema.approvalItems.id, bad!.id));
          expect(String(await precheck())).toBe("0");
          await migrate(d, { migrationsFolder: "drizzle" });
          const [{ def }] = (await c.unsafe("select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'approval_items_new_message_shape_chk'")) as unknown as { def: string }[];
          expect(def).toMatch(/COALESCE/i);
          expect(await d.select().from(schema.approvalItems)).toHaveLength(2);
        } finally {
          await c.end();
        }
      } finally {
        await admin.unsafe(`drop database if exists ${name}`);
        await admin.end();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("the migration file is the DROP + ADD of this one constraint, and the snapshot carries the coalesce form", async () => {
      const { readFileSync, readdirSync } = await import("node:fs");
      const file = readdirSync("drizzle").find((f) => f.startsWith("0011_"))!;
      const text = readFileSync(`drizzle/${file}`, "utf8");
      expect(text.match(/approval_items_new_message_shape_chk/g)).toHaveLength(2);
      expect(text).toMatch(/DROP CONSTRAINT "approval_items_new_message_shape_chk"/);
      expect(text).toMatch(/coalesce\("approval_items"\."payload"->'threading', 'null'::jsonb\) <> 'null'::jsonb/);
      expect(text).not.toMatch(/ALTER TYPE|CREATE|DROP TABLE|DROP COLUMN/i);
      const [{ def }] = (await database.execute(sql`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'approval_items_new_message_shape_chk'`)) as unknown as { def: string }[];
      expect(def).toMatch(/COALESCE/i);
    });
  });

  // ---- B35 -----------------------------------------------------------------------------------------

  describe("B35: Undo/Restore reads the labels fresh from Gmail first (v1.1 AC12)", () => {
    let gmail: FakeGmail;
    let modifyCalls: { ids: string[]; change: InboxLabelChange }[];
    let tokenFor: () => TokenProvider;
    let reader: (getToken: TokenProvider, signal: AbortSignal) => RestoreReader;
    let readerSignals: AbortSignal[];

    beforeEach(() => {
      gmail = new FakeGmail();
      modifyCalls = [];
      readerSignals = [];
      tokenFor = () => async () => "token";
      reader = (_t, signal) => {
        readerSignals.push(signal);
        return gmail;
      };
    });
    const deps = (): ArchiveDeps => ({
      db: database,
      modify: async (_t, req): Promise<LabelOutcome> => {
        modifyCalls.push({ ids: [...req.ids], change: req.change });
        return { kind: "ok" };
      },
      tokenFor: () => tokenFor(),
      reader: (t, s) => reader(t, s),
    });

    /** An archived conversation with `n` incoming messages, all also present in the fake Gmail. */
    async function archived(n: number) {
      const t = await thread(Array.from({ length: n }, (_, i) => ({ at: i * MIN })));
      for (const r of t.rows) gmail.seed({ id: r.gmailMessageId, threadId: t.gt, labelIds: [], internalDate: r.internalDate.getTime() });
      const seen = (await database.select().from(schema.mailThreads).where(eq(schema.mailThreads.id, t.id)))[0]!.lastMessageAt;
      expect(await archiveThread(deps(), { userId, threadId: t.id, seen })).toBe("archived");
      modifyCalls = [];
      gmail.calls = [];
      return t;
    }
    const row = async (threadId: string) => (await database.select().from(schema.threadDismissals).where(eq(schema.threadDismissals.threadId, threadId)))[0] ?? null;
    const storedLabels = async (threadId: string) =>
      (await database.select({ id: schema.mailMessages.gmailMessageId, labels: schema.mailMessages.labelIds }).from(schema.mailMessages).where(eq(schema.mailMessages.threadId, threadId)).orderBy(asc(schema.mailMessages.gmailMessageId))).map((r) => [r.id, r.labels]);

    it("one TRASH, one SPAM, one deleted, two normal: INBOX goes back on the two only; restored_partly; audit counts", async () => {
      const t = await archived(5);
      const [m0, m1, m2, m3, m4] = t.rows.map((r) => r.gmailMessageId);
      gmail.silentlySetLabels(m1!, ["TRASH"]);
      gmail.silentlySetLabels(m2!, ["SPAM", "UNREAD"]);
      gmail.messages.delete(m3!);
      expect(await unarchiveThread(deps(), { userId, threadId: t.id })).toBe("restored_partly");
      expect(gmail.calls.map((c) => c.op)).toEqual(Array(5).fill("getMessageMinimal"));
      expect(modifyCalls).toEqual([{ ids: [m0, m4], change: "unarchive" }]);
      expect(await row(t.id)).toBeNull();
      const labels = Object.fromEntries(await storedLabels(t.id));
      expect(labels[m0!]).toContain("INBOX");
      expect(labels[m4!]).toContain("INBOX");
      for (const m of [m1, m2, m3]) expect(labels[m!]).not.toContain("INBOX");
      const a = (await audits("thread.")).filter((x) => x.action.startsWith("thread.unarchive"));
      expect(a).toEqual([
        { action: "thread.unarchive_requested", detail: { threadId: t.id, messages: 2, skipped: 3 } },
        { action: "thread.unarchived", detail: { threadId: t.id, messages: 2 } },
      ]);
      expect(readerSignals).toHaveLength(1);
    });

    it("nothing skipped: restored, and the requested audit has no skipped key", async () => {
      const t = await archived(2);
      expect(await unarchiveThread(deps(), { userId, threadId: t.id })).toBe("restored");
      expect(modifyCalls).toHaveLength(1);
      expect((await audits("thread.unarchive_requested"))[0]!.detail).toEqual({ threadId: t.id, messages: 2 });
    });

    it("all trashed, spammed or deleted: no Gmail change, the row is removed, restore_all_skipped (Q-A2)", async () => {
      const t = await archived(3);
      const [m0, m1, m2] = t.rows.map((r) => r.gmailMessageId);
      gmail.silentlySetLabels(m0!, ["TRASH"]);
      gmail.silentlySetLabels(m1!, ["SPAM"]);
      gmail.messages.delete(m2!);
      const before = await storedLabels(t.id);
      expect(await unarchiveThread(deps(), { userId, threadId: t.id })).toBe("restore_all_skipped");
      expect(modifyCalls).toEqual([]);
      expect(await row(t.id)).toBeNull();
      expect(await storedLabels(t.id)).toEqual(before);
      expect((await audits("thread.")).filter((x) => /unarchive|restored/.test(x.action))).toEqual([{ action: "thread.restored", detail: { threadId: t.id, kind: "archived", messages: 0 } }]);
    });

    const failures: [string, () => unknown, string, string][] = [
      ["401 after the client's retry", () => new GmailApiError(401, "authError", "messages.get"), "gmail_401", "restore_check_failed"],
      ["403 rate limit", () => new GmailApiError(403, "userRateLimitExceeded", "messages.get"), "gmail_403", "restore_check_failed"],
      ["429", () => new GmailApiError(429, "rateLimitExceeded", "messages.get"), "gmail_429", "restore_check_failed"],
      ["500", () => new GmailApiError(500, "backendError", "messages.get"), "gmail_5xx", "restore_check_failed"],
      ["a network error", () => new TypeError("fetch failed"), "network", "restore_check_failed"],
      ["a shape error", () => new GmailShapeError("messages.get"), "shape", "restore_check_failed"],
    ];
    for (const [name, make, code, result] of failures) {
      it(`${name}: no change anywhere, one thread.unarchive_check_failed {threadId, code: ${code}}, ${result}`, async () => {
        const t = await archived(3);
        const second = t.rows[1]!.gmailMessageId;
        reader = (_t, signal) => {
          readerSignals.push(signal);
          return { getMessageMinimal: async (id) => (id === second ? Promise.reject(make()) : gmail.getMessageMinimal(id)) };
        };
        const before = await storedLabels(t.id);
        const rowBefore = await row(t.id);
        expect(await unarchiveThread(deps(), { userId, threadId: t.id })).toBe(result);
        expect(modifyCalls).toEqual([]);
        expect(await row(t.id)).toEqual(rowBefore);
        expect(await storedLabels(t.id)).toEqual(before);
        const a = (await audits("thread.")).filter((x) => /unarchive/.test(x.action));
        expect(a).toEqual([{ action: "thread.unarchive_check_failed", detail: { threadId: t.id, code } }]);
        expect(readerSignals[0]!.aborted).toBe(true);
      });
    }

    it("a read that never answers: aborted at the 20 s deadline (it saw the abort), timeout, nothing changed", { timeout: 40_000 }, async () => {
      const t = await archived(2);
      let sawAbort = 0;
      reader = (_t, signal) => ({
        getMessageMinimal: () =>
          new Promise((_, reject) =>
            signal.addEventListener("abort", () => {
              sawAbort++;
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            }),
          ),
      });
      const started = Date.now();
      expect(await unarchiveThread(deps(), { userId, threadId: t.id })).toBe("restore_check_failed");
      expect(Date.now() - started).toBeGreaterThanOrEqual(19_900);
      expect(sawAbort).toBe(2);
      expect(modifyCalls).toEqual([]);
      expect((await audits("thread.unarchive_check_failed"))[0]!.detail).toEqual({ threadId: t.id, code: "timeout" });
      expect(await row(t.id)).not.toBeNull();
    });

    it("token failures: reauth_required -> reconnect; anything else -> token_unavailable; both audited, nothing changed", async () => {
      const t = await archived(2);
      reader = (getToken) => ({
        getMessageMinimal: async (id) => {
          await getToken();
          return gmail.getMessageMinimal(id);
        },
      });
      tokenFor = () => async () => Promise.reject(new ReauthRequiredError(account.id, "x"));
      expect(await unarchiveThread(deps(), { userId, threadId: t.id })).toBe("reconnect");
      tokenFor = () => async () => Promise.reject(new Error("db down <x@example.org>"));
      expect(await unarchiveThread(deps(), { userId, threadId: t.id })).toBe("restore_check_failed");
      expect(modifyCalls).toEqual([]);
      expect((await audits("thread.unarchive_check_failed")).map((a) => a.detail.code)).toEqual(["reauth_required", "token_unavailable"]);
      expect(await row(t.id)).not.toBeNull();
      // A success after a failure needs nothing special (AC12 e).
      tokenFor = () => async () => "token";
      expect(await unarchiveThread(deps(), { userId, threadId: t.id })).toBe("restored");
      expect(modifyCalls).toHaveLength(1);
    });

    it("the reads and the change share one token provider (at most one refresh per click)", async () => {
      const t = await archived(3);
      let providers = 0;
      const seenBy: TokenProvider[] = [];
      tokenFor = () => {
        providers++;
        return async () => "token";
      };
      const d = deps();
      const mod = d.modify;
      d.modify = async (getToken, req) => {
        seenBy.push(getToken);
        return mod(getToken, req);
      };
      reader = (getToken) => ({
        getMessageMinimal: async (id) => {
          await getToken();
          return gmail.getMessageMinimal(id);
        },
      });
      expect(await unarchiveThread(d, { userId, threadId: t.id })).toBe("restored");
      expect(providers).toBe(1);
      expect(seenBy).toHaveLength(1);
    });

    it("at most 5 reads in flight over 12 messages", async () => {
      const t = await archived(12);
      let inFlight = 0;
      let max = 0;
      reader = () => ({
        getMessageMinimal: async (id) => {
          inFlight++;
          max = Math.max(max, inFlight);
          await new Promise((r) => setTimeout(r, 5));
          inFlight--;
          return gmail.getMessageMinimal(id);
        },
      });
      expect(await unarchiveThread(deps(), { userId, threadId: t.id })).toBe("restored");
      expect(max).toBe(5);
      expect(modifyCalls[0]!.ids).toHaveLength(12);
    });

    it("more than 100 stored archived ids: no read, no change, restore_too_large; exactly 100 is read", { timeout: 60_000 }, async () => {
      const big = await archived(101);
      expect(await unarchiveThread(deps(), { userId, threadId: big.id })).toBe("restore_too_large");
      expect(gmail.calls).toEqual([]);
      expect(modifyCalls).toEqual([]);
      expect(await row(big.id)).not.toBeNull();
      expect((await audits("thread.unarchive_check_failed")).map((a) => a.detail)).toEqual([{ threadId: big.id, code: "too_many" }]);
      const ok = await archived(100);
      expect(await unarchiveThread(deps(), { userId, threadId: ok.id })).toBe("restored");
      expect(gmail.count("getMessageMinimal")).toBe(100);
    });
  });

  // ---- B36 -----------------------------------------------------------------------------------------

  describe("B36: the Inbox list's sender is the user's own message (AC13)", () => {
    it("another user's newer message row on the same thread id doesn't become the sender", async () => {
      // The separate FKs allow a mail_messages row of another user to carry this thread_id (not
      // through ingestion); tester-inbox-dismiss-r4-db uses the same construction for N2.
      const t = await thread([{ at: 0, from: "Alice <alice@example.org>" }]);
      const otherUser = (await makeUser(database, "other-owner@example.com")).id;
      const otherAcc = await googleAccount(otherUser, "other@example.com");
      await addMessage(t.id, t.gt, { at: 10 * MIN, from: "Mallory <mallory@example.net>" }, otherAcc);
      const rows = await listInboxThreads(database, userId, { limit: 10 });
      expect(rows.map((r) => [r.id, r.sender])).toEqual([[t.id, "Alice <alice@example.org>"]]);
      // Positive control: the foreign row exists and is newer.
      const all = await database.select().from(schema.mailMessages).where(and(eq(schema.mailMessages.threadId, t.id), eq(schema.mailMessages.userId, otherUser)));
      expect(all).toHaveLength(1);
    });
  });
});
