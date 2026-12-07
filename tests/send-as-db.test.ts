import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import "./setup-env";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, asc, eq, like, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { deleteAccount } from "@/lib/accounts";
import type { Caps } from "@/lib/ai-ledger/config";
import { emptyUsage, type AiUsage } from "@/lib/ai-ledger/ledger";
import { draftReply } from "@/lib/ai/draft";
import { suggestReplies } from "@/lib/ai/suggest";
import type { DraftInput, DraftOutcome, DraftProvider, SuggestInput, SuggestOutcome, SuggestProvider } from "@/lib/ai/types";
import { executeClaimed, type Sender } from "@/lib/approvals/execute";
import { emailSendPayload } from "@/lib/approvals/payload";
import { seenAddresses } from "@/lib/approvals/seen";
import { claimItem, editItem, getItemView, getOwnItem, proposeNewMessage, proposeReply, proposeSuggestedReply, replyContext, replyFormDefaults } from "@/lib/approvals/service";
import type { AliasCheck } from "@/lib/assistant/check";
import { assistantSignature } from "@/lib/assistant/identity";
import { disableAssistant, enableAssistant, recheckAssistant, removeAssistant, saveAssistant, type AssistantDeps } from "@/lib/assistant/service";
import { assistantFor } from "@/lib/assistant/store";
import type { SendOutcome } from "@/lib/gmail/send";
import { approveItem } from "./helpers/approve";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// Send-as-assistant (coder), plan §9.2: migration 0009, the identity service with a fake check and
// its audits, every save path with sendAs me/assistant/unavailable, approve blocks, the executor's
// DB and live checks with a fake sender and checker, AI voice for drafts and suggestions, the alias
// as an own address. Constructed data only (example.com/.org addresses, sample names).

const HOST = "alex.example.com";
const ALIAS = "sam@example.com";
const FIELDS = { aliasAddress: ALIAS, displayName: "Sam", title: "Executive Assistant", company: "Example Company", website: "example.com", ownerReference: "Ms Example" };
const SIGNATURE = assistantSignature(FIELDS);
const BIG: Caps = { triageCalls: 400, triageMicros: 500_000, draftCalls: 25, draftMicros: 3_000_000, suggestCalls: 50, suggestMicros: 200_000, totalMicros: 3_500_000 };
const OPUS_USAGE = (): AiUsage => ({ ...emptyUsage("anthropic-opus", "claude-opus-5-5", 30), inputTokens: 8_000, outputTokens: 3_000, requestId: "req_d" });
const HAIKU_USAGE = (): AiUsage => ({ ...emptyUsage("anthropic-haiku-suggest", "claude-haiku-5-5", 20), inputTokens: 1_500, outputTokens: 100, requestId: "req_s" });
const VERIFIED: AliasCheck = { ok: true, state: "verified", treatAsAlias: true, hasReplyTo: false };
const PENDING: AliasCheck = { ok: true, state: "pending", treatAsAlias: true, hasReplyTo: false };
const FAIL_CODE = "http_503:backendError";
const FAILED: AliasCheck = { ok: false, code: FAIL_CODE };

class FakeDraft implements DraftProvider {
  id = "anthropic-opus";
  calls: DraftInput[] = [];
  during?: () => Promise<void>;
  async draft(input: DraftInput): Promise<DraftOutcome> {
    this.calls.push(input);
    if (this.during) await this.during();
    return { status: "ok", body: "Thanks, Wednesday works for Ms Example.", notes: "", errorCode: null, usage: OPUS_USAGE() };
  }
}
class FakeSuggest implements SuggestProvider {
  id = "anthropic-haiku-suggest";
  calls: SuggestInput[] = [];
  async suggest(input: SuggestInput): Promise<SuggestOutcome> {
    this.calls.push(input);
    return { status: "ok", suggestions: ["Yes, Wednesday works.", "Sorry, not this week."], errorCode: null, usage: HAIKU_USAGE() };
  }
}

describe.skipIf(!testDbUrl)("send as the assistant (Postgres)", () => {
  let client: Awaited<ReturnType<typeof openTestDb>>["client"];
  let database: Database;
  let userId: string;
  let account: ConnectedAccount;
  let clock: number;
  let gid = 0;
  let checks: { account: string; alias: string }[];
  let nextCheck: AliasCheck | (() => AliasCheck);

  beforeAll(async () => {
    ({ client, database } = await openTestDb());
  });
  afterAll(async () => {
    await client.end();
  });
  beforeEach(async () => {
    await database.delete(schema.users);
    userId = (await makeUser(database)).id;
    account = await makeGoogleAccount(database, userId, { email: "work@example.com", label: "business" });
    clock = Date.now();
    checks = [];
    nextCheck = VERIFIED;
  });

  const deps = (): AssistantDeps => ({
    db: database,
    check: async (acc, alias) => {
      checks.push({ account: acc.id, alias });
      return typeof nextCheck === "function" ? nextCheck() : nextCheck;
    },
    now: () => new Date(clock),
  });
  const row = async (accountId = account.id) => (await database.select().from(schema.assistantIdentities).where(eq(schema.assistantIdentities.accountId, accountId)))[0] ?? null;
  /** Audits in order; entries of one transaction share created_at, so they are ordered by action name. */
  const audits = async (prefix = "assistant.") =>
    (await database.select().from(schema.auditLog).where(like(schema.auditLog.action, `${prefix}%`)).orderBy(asc(schema.auditLog.createdAt), asc(schema.auditLog.action))).map((a) => ({
      action: a.action,
      accountId: a.accountId,
      detail: a.detail,
    }));
  /** An available identity, written directly. */
  async function identity(over: Partial<typeof schema.assistantIdentities.$inferInsert> = {}, acc = account) {
    await database.insert(schema.assistantIdentities).values({ accountId: acc.id, userId: acc.userId, enabled: true, aliasState: "verified", aliasCheckedAt: new Date(clock), ...FIELDS, ...over });
  }
  async function makeThread(acc: ConnectedAccount = account) {
    gid += 1;
    const [t] = await database
      .insert(schema.mailThreads)
      .values({ userId: acc.userId, accountId: acc.id, gmailThreadId: `st${gid}`, subject: "Lunch", lastMessageAt: new Date(clock), messageCount: 1, inInbox: true, hasUnread: false })
      .returning();
    return t!;
  }
  async function makeMessage(thread: typeof schema.mailThreads.$inferSelect, over: Partial<typeof schema.mailMessages.$inferInsert> = {}) {
    gid += 1;
    clock += 1_000;
    const [m] = await database
      .insert(schema.mailMessages)
      .values({
        userId: thread.userId,
        accountId: thread.accountId,
        threadId: thread.id,
        gmailMessageId: `sm${gid}`,
        gmailThreadId: thread.gmailThreadId,
        internalDate: new Date(clock),
        labelIds: ["INBOX"],
        isSent: false,
        subject: thread.subject,
        fromHeader: "Alice <alice@example.org>",
        toHeader: `work@example.com, Sam <${ALIAS}>`,
        ccHeader: "bob@example.org",
        dateHeader: "Mon, 30 Nov 2026 12:00:00 +0000",
        rfc822MessageId: `<s${gid}@example.org>`,
        headers: [],
        bodyText: "Are you free on Wednesday?",
        ...over,
      })
      .returning();
    return m!;
  }
  async function threadWithParent() {
    const t = await makeThread();
    const m = await makeMessage(t);
    return { t, m };
  }
  const reply = (t: { id: string }, m: { id: string }, sendAs?: "me" | "assistant") =>
    proposeReply(database, { userId, threadId: t.id, parentMessageId: m.id, to: "alice@example.org", cc: "", subject: "Re: Lunch", bodyText: "Wednesday works.", includeQuote: false, sendAs });
  async function approve(itemId: string) {
    const item = (await getOwnItem(database, userId, itemId))!;
    return approveItem(database, { userId, itemId, revision: item.revision, contentHash: item.contentHash, ackThreadChange: false, shownThreadChangedAt: null, messageIdHost: HOST });
  }

  describe("migration 0009 (AC1)", () => {
    it("enabled needs a verified state; the state, lengths and error code are checked; the alias is unique per user (case-insensitive)", async () => {
      await expect(identity({ aliasState: "pending" })).rejects.toMatchObject({ cause: { message: expect.stringContaining("assistant_identities_enabled_chk") } });
      await expect(identity({ enabled: false, aliasState: "other" })).rejects.toMatchObject({ cause: { message: expect.stringContaining("assistant_identities_alias_state_chk") } });
      await expect(identity({ enabled: false, aliasState: null, displayName: "A".repeat(41) })).rejects.toMatchObject({ cause: { message: expect.stringContaining("display_name_len_chk") } });
      await expect(identity({ enabled: false, aliasState: null, aliasErrorCode: "bad code" })).rejects.toMatchObject({ cause: { message: expect.stringContaining("assistant_identities_error_code_chk") } });
      // Round 2 (D1): NULL-safe. Enabled with a never-checked (NULL) state is refused on insert...
      await expect(identity({ enabled: true, aliasState: null })).rejects.toMatchObject({ cause: { message: expect.stringContaining("assistant_identities_enabled_chk") } });
      await identity({ enabled: false, aliasState: null });
      // ...and on update, both by turning a NULL-state row on and by clearing an enabled row's state.
      const own = eq(schema.assistantIdentities.accountId, account.id);
      await expect(database.update(schema.assistantIdentities).set({ enabled: true }).where(own)).rejects.toMatchObject({ cause: { message: expect.stringContaining("assistant_identities_enabled_chk") } });
      await database.update(schema.assistantIdentities).set({ enabled: true, aliasState: "verified" }).where(own);
      await expect(database.update(schema.assistantIdentities).set({ aliasState: null }).where(own)).rejects.toMatchObject({ cause: { message: expect.stringContaining("assistant_identities_enabled_chk") } });
      await database.update(schema.assistantIdentities).set({ enabled: false, aliasState: null }).where(own);
      const second = await makeGoogleAccount(database, userId, { email: "home@example.com" });
      await expect(identity({ aliasAddress: "SAM@example.com" }, second)).rejects.toMatchObject({ cause: { message: expect.stringContaining("assistant_identities_user_alias_uidx") } });
    });

    it("cascades with the account (Disconnect) and with the user", async () => {
      await identity();
      await deleteAccount(database, userId, account.id);
      expect(await database.select().from(schema.assistantIdentities)).toEqual([]);
      const acc = await makeGoogleAccount(database, userId, { email: "work2@example.com" });
      await identity({}, acc);
      await database.delete(schema.users);
      expect(await database.select().from(schema.assistantIdentities)).toEqual([]);
    });

    it("reply_suggestions.sender defaults to me and refuses anything but me/assistant", async () => {
      const { t, m } = await threadWithParent();
      const base = { userId, accountId: account.id, threadId: t.id, parentMessageId: m.id, suggestions: ["Yes."], model: "m", promptVersion: "v" };
      const [r] = await database.insert(schema.replySuggestions).values(base).returning();
      expect(r!.sender).toBe("me");
      await database.delete(schema.replySuggestions);
      await expect(database.insert(schema.replySuggestions).values({ ...base, sender: "owner" })).rejects.toMatchObject({ cause: { message: expect.stringContaining("reply_suggestions_sender_chk") } });
    });

    it("applies on a database already at 0008, keeping existing suggestion sets as me; no ALTER TYPE and no index-predicate cast", async () => {
      const text = readFileSync(path.resolve("drizzle", "0009_send_as_assistant.sql"), "utf8");
      expect(text).not.toMatch(/ALTER TYPE/i);
      expect(text).not.toMatch(/WHERE[^;]*::/i);
      const dir = mkdtempSync(path.join(tmpdir(), "alex-0008-"));
      try {
        cpSync(path.resolve("drizzle"), dir, { recursive: true });
        rmSync(path.join(dir, "0009_send_as_assistant.sql"));
        const journalPath = path.join(dir, "meta", "_journal.json");
        const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
        // inbox-dismiss-archive: drop 0009 and every later migration (0010 onwards), so the folder is
        // really "at 0008"; the migrator skips anything older than the newest applied entry.
        journal.entries = journal.entries.filter((e) => e.tag < "0009_send_as_assistant");
        writeFileSync(journalPath, JSON.stringify(journal));
        await database.execute(sql`drop schema if exists public cascade; create schema public;`);
        await database.execute(sql`drop schema if exists drizzle cascade`);
        await migrate(database, { migrationsFolder: dir });
        const u = await makeUser(database, "old@example.com");
        const a = await makeGoogleAccount(database, u.id, { email: "old-work@example.com" });
        const [t] = await database.execute<{ id: string }>(
          sql`insert into mail_threads (user_id, account_id, gmail_thread_id, subject, last_message_at, message_count, in_inbox, has_unread) values (${u.id}, ${a.id}, 'old1', 's', now(), 1, true, false) returning id`,
        );
        const [m] = await database.execute<{ id: string }>(
          sql`insert into mail_messages (user_id, account_id, thread_id, gmail_message_id, gmail_thread_id, internal_date, label_ids, is_sent, headers) values (${u.id}, ${a.id}, ${t!.id}, 'oldm1', 'old1', now(), '{INBOX}', false, '[]'::jsonb) returning id`,
        );
        await database.execute(
          sql`insert into reply_suggestions (user_id, account_id, thread_id, parent_message_id, suggestions, model, prompt_version) values (${u.id}, ${a.id}, ${t!.id}, ${m!.id}, '["Yes."]'::jsonb, 'm', 'suggest-v1')`,
        );
        await migrate(database, { migrationsFolder: "drizzle" });
        const [s] = await database.select().from(schema.replySuggestions);
        expect(s!.sender).toBe("me");
        expect(await database.select().from(schema.assistantIdentities)).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
        // Leave a fresh, fully migrated schema for the rest of the file.
        await database.execute(sql`drop schema if exists public cascade; create schema public;`);
        await database.execute(sql`drop schema if exists drizzle cascade`);
        await migrate(database, { migrationsFolder: "drizzle" });
      }
    });
  });

  describe("the identity service (plan §4.2, AC3, AC4, AC15)", () => {
    it("Save and check: one check, stored off with the state; content-free audits", async () => {
      const r = await saveAssistant(deps(), { userId, accountId: account.id, fields: FIELDS });
      expect(r).toEqual({ ok: true, state: "verified", code: null, enabled: false, warnings: { treatAsAlias: true, hasReplyTo: false }, created: true, changed: true });
      expect(checks).toEqual([{ account: account.id, alias: ALIAS }]);
      expect(await row()).toMatchObject({ ...FIELDS, enabled: false, aliasState: "verified", aliasErrorCode: null });
      expect(await audits()).toEqual([
        { action: "assistant.alias_checked", accountId: account.id, detail: { state: "verified" } },
        { action: "assistant.saved", accountId: account.id, detail: { created: true, fields: ["alias", "name", "title", "company", "website", "owner_reference"] } },
      ]);
      // Nothing typed is in any audit detail.
      const all = JSON.stringify(await audits());
      for (const v of Object.values(FIELDS)) expect(all).not.toContain(v);
    });

    it("refuses an alias equal to a connected account's address, or taken by another account, before any check", async () => {
      expect(await saveAssistant(deps(), { userId, accountId: account.id, fields: { ...FIELDS, aliasAddress: "WORK@example.com" } })).toEqual({ ok: false, error: "assistant_alias_own" });
      const second = await makeGoogleAccount(database, userId, { email: "home@example.com" });
      await identity({ enabled: false }, second);
      expect(await saveAssistant(deps(), { userId, accountId: account.id, fields: { ...FIELDS, aliasAddress: "Sam@example.com" } })).toEqual({ ok: false, error: "assistant_alias_taken" });
      expect(checks).toEqual([]);
      expect(await row()).toBeNull();
    });

    it("another user's account, a disconnected account and a reconnect-needed account are refused", async () => {
      const other = await makeUser(database, "other@example.com");
      expect(await saveAssistant(deps(), { userId: other.id, accountId: account.id, fields: FIELDS })).toEqual({ ok: false, error: "assistant_account_gone" });
      await database.update(schema.connectedAccounts).set({ status: "reauth_required" }).where(eq(schema.connectedAccounts.id, account.id));
      expect(await saveAssistant(deps(), { userId, accountId: account.id, fields: FIELDS })).toEqual({ ok: false, error: "assistant_account_inactive" });
      await deleteAccount(database, userId, account.id);
      expect(await saveAssistant(deps(), { userId, accountId: account.id, fields: FIELDS })).toEqual({ ok: false, error: "assistant_account_gone" });
      expect(checks).toEqual([]);
    });

    it("Turn on re-checks; a pending answer refuses and records it; Turn off and Remove are audited once", async () => {
      await saveAssistant(deps(), { userId, accountId: account.id, fields: FIELDS });
      nextCheck = PENDING;
      expect(await enableAssistant(deps(), { userId, accountId: account.id })).toEqual({ ok: false, error: "assistant_not_verified" });
      expect(await row()).toMatchObject({ enabled: false, aliasState: "pending" });
      // Not verified any more: refused without a call.
      const before = checks.length;
      expect(await enableAssistant(deps(), { userId, accountId: account.id })).toEqual({ ok: false, error: "assistant_not_verified" });
      expect(checks.length).toBe(before);
      nextCheck = VERIFIED;
      expect((await recheckAssistant(deps(), { userId, accountId: account.id })).ok).toBe(true);
      nextCheck = FAILED;
      expect(await enableAssistant(deps(), { userId, accountId: account.id })).toEqual({ ok: false, error: "assistant_check_failed" });
      expect(await row()).toMatchObject({ enabled: false, aliasState: "verified", aliasErrorCode: "http_503:backendError" });
      nextCheck = VERIFIED;
      expect(await enableAssistant(deps(), { userId, accountId: account.id })).toMatchObject({ ok: true, enabled: true, state: "verified" });
      expect(await disableAssistant(database, { userId, accountId: account.id })).toEqual({ ok: true, changed: true });
      expect(await disableAssistant(database, { userId, accountId: account.id })).toEqual({ ok: true, changed: false });
      await enableAssistant(deps(), { userId, accountId: account.id });
      expect(await removeAssistant(database, { userId, accountId: account.id })).toEqual({ ok: true });
      expect(await removeAssistant(database, { userId, accountId: account.id })).toEqual({ ok: false, error: "assistant_missing" });
      expect((await audits()).map((a) => [a.action, a.detail])).toEqual([
        ["assistant.alias_checked", { state: "verified" }],
        ["assistant.saved", { created: true, fields: ["alias", "name", "title", "company", "website", "owner_reference"] }],
        ["assistant.alias_checked", { state: "pending" }],
        ["assistant.alias_checked", { state: "verified" }],
        ["assistant.alias_checked", { state: "verified", code: "http_503:backendError" }],
        ["assistant.alias_checked", { state: "verified" }],
        ["assistant.enabled", {}],
        ["assistant.disabled", { reason: "owner" }],
        ["assistant.enabled", {}],
        ["assistant.disabled", { reason: "removed" }],
        ["assistant.removed", {}],
      ]);
    });

    it("saving: a failed request keeps the state; a changed alias is re-checked and turns it off unless verified; no audit for no change", async () => {
      await identity();
      nextCheck = FAILED;
      const same = await saveAssistant(deps(), { userId, accountId: account.id, fields: FIELDS });
      expect(same).toMatchObject({ ok: true, state: "verified", code: "http_503:backendError", enabled: true, created: false, changed: false });
      nextCheck = VERIFIED;
      await saveAssistant(deps(), { userId, accountId: account.id, fields: FIELDS });
      expect(await row()).toMatchObject({ enabled: true, aliasState: "verified", aliasErrorCode: null });
      // A new alias that Gmail lists as verified: stays on.
      await saveAssistant(deps(), { userId, accountId: account.id, fields: { ...FIELDS, aliasAddress: "sam2@example.com", title: "PA" } });
      expect(await row()).toMatchObject({ enabled: true, aliasState: "verified", aliasAddress: "sam2@example.com" });
      // A new alias whose check fails: no state (never checked), off.
      nextCheck = FAILED;
      await saveAssistant(deps(), { userId, accountId: account.id, fields: { ...FIELDS, aliasAddress: "sam3@example.com" } });
      expect(await row()).toMatchObject({ enabled: false, aliasState: null, aliasErrorCode: "http_503:backendError" });
      expect((await audits()).map((a) => [a.action, a.detail])).toEqual([
        ["assistant.alias_checked", { state: "verified", code: "http_503:backendError" }],
        ["assistant.alias_checked", { state: "verified" }],
        ["assistant.saved", { created: false, fields: ["alias", "title"] }],
        ["assistant.alias_checked", { state: null, code: "http_503:backendError" }],
        ["assistant.disabled", { reason: "alias_unavailable" }],
        ["assistant.saved", { created: false, fields: ["alias", "title"] }],
      ]);
    });

    it("AC16: a Disconnect holding the account row while a write waits on its lock: the write finds no account, no FK error, no deadlock", async () => {
      const pool = postgres(testDbUrl!, { max: 2, onnotice: () => {} });
      try {
        const writes: [string, () => Promise<unknown>][] = [
          ["save", () => saveAssistant(deps(), { userId, accountId: account.id, fields: FIELDS })],
          ["recheck", () => recheckAssistant(deps(), { userId, accountId: account.id })],
          ["disable", () => disableAssistant(database, { userId, accountId: account.id })],
          ["remove", () => removeAssistant(database, { userId, accountId: account.id })],
        ];
        for (const [name, write] of writes) {
          await database.delete(schema.users);
          userId = (await makeUser(database)).id;
          account = await makeGoogleAccount(database, userId, { email: "work@example.com", label: "business" });
          if (name !== "save") await identity();
          let release!: () => void;
          const held = new Promise<void>((r) => (release = r));
          let locked!: () => void;
          const isLocked = new Promise<void>((r) => (locked = r));
          // The Disconnect side: FOR UPDATE on the account row (what its DELETE takes), then the delete.
          const disconnect = pool.begin(async (tx) => {
            await tx`select id from connected_accounts where id = ${account.id} for update`;
            locked();
            await held;
            await tx`delete from connected_accounts where id = ${account.id}`;
          });
          await isLocked;
          const result = write();
          // Wait until the write is blocked on a row lock, then let the Disconnect finish.
          for (let i = 0; i < 200; i++) {
            const [w] = await pool<{ n: number }[]>`select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`;
            if (w!.n > 0) break;
            await new Promise((r) => setTimeout(r, 25));
          }
          release();
          await disconnect;
          expect(await result, name).toEqual({ ok: false, error: "assistant_account_gone" });
          expect(await database.select().from(schema.assistantIdentities), name).toEqual([]);
        }
      } finally {
        await pool.end();
      }
    });

    it("a check that throws (a reconnect needed, or anything else) is a code, never an exception", async () => {
      const d = deps();
      const { ReauthRequiredError } = await import("@/lib/accounts");
      const r = await saveAssistant({ ...d, check: async () => Promise.reject(new ReauthRequiredError(account.id, "x")) }, { userId, accountId: account.id, fields: FIELDS });
      expect(r).toMatchObject({ ok: true, state: null, code: "reauth_required", enabled: false });
    });

    it("Round 3 (review F1): the advisories only when Gmail returned the alias entry (verified or pending), never for not_found, mismatch, primary or a failed check", async () => {
      // As the real checkAlias returns them: no entry (not_found, mismatch) has both flags false; a
      // primary entry carries Gmail's own flags, which say nothing about the alias.
      const noEntry = (state: "not_found" | "mismatch"): AliasCheck => ({ ok: true, state, treatAsAlias: false, hasReplyTo: false });
      const primary: AliasCheck = { ok: true, state: "primary", treatAsAlias: false, hasReplyTo: true };
      const unticked = (state: "verified" | "pending"): AliasCheck => ({ ok: true, state, treatAsAlias: false, hasReplyTo: true });
      for (const [check, warnings] of [
        [noEntry("not_found"), null],
        [noEntry("mismatch"), null],
        [primary, null],
        [FAILED, null],
        [unticked("pending"), { treatAsAlias: false, hasReplyTo: true }],
        [unticked("verified"), { treatAsAlias: false, hasReplyTo: true }],
      ] as const) {
        const label = check.ok ? check.state : check.code;
        await database.delete(schema.assistantIdentities);
        nextCheck = check;
        expect(await saveAssistant(deps(), { userId, accountId: account.id, fields: FIELDS }), `save ${label}`).toMatchObject({ ok: true, warnings });
        // Check again on a stored identity (any state).
        expect(await recheckAssistant(deps(), { userId, accountId: account.id }), `recheck ${label}`).toMatchObject({ ok: true, warnings });
        // Turn on needs a stored verified state; only a verified fresh check succeeds, the rest are refused.
        await database.delete(schema.assistantIdentities);
        await identity({ enabled: false });
        const on = await enableAssistant(deps(), { userId, accountId: account.id });
        if (check.ok && check.state === "verified") expect(on, `enable ${label}`).toMatchObject({ ok: true, enabled: true, warnings });
        else expect(on, `enable ${label}`).toEqual({ ok: false, error: check.ok ? "assistant_not_verified" : "assistant_check_failed" });
      }
    });

    it("Round 3 (review S3): alias_checked_at is the time of the last definite check; a failed request doesn't move it", async () => {
      const at = async () => (await row())!.aliasCheckedAt?.getTime() ?? null;
      const t0 = clock;
      await saveAssistant(deps(), { userId, accountId: account.id, fields: FIELDS });
      expect(await at()).toBe(t0);
      // Save (same alias), Check again and Turn on with a failed request: the time stays.
      clock += 60_000;
      nextCheck = FAILED;
      expect(await saveAssistant(deps(), { userId, accountId: account.id, fields: { ...FIELDS, title: "PA" } })).toMatchObject({ ok: true, state: "verified", code: FAIL_CODE });
      expect(await at()).toBe(t0);
      clock += 60_000;
      expect(await recheckAssistant(deps(), { userId, accountId: account.id })).toMatchObject({ ok: true, state: "verified", code: FAIL_CODE });
      expect(await at()).toBe(t0);
      clock += 60_000;
      expect(await enableAssistant(deps(), { userId, accountId: account.id })).toEqual({ ok: false, error: "assistant_check_failed" });
      expect(await row()).toMatchObject({ aliasState: "verified", aliasErrorCode: FAIL_CODE });
      expect(await at()).toBe(t0);
      // A definite result moves it, a negative one included.
      clock += 60_000;
      nextCheck = PENDING;
      await recheckAssistant(deps(), { userId, accountId: account.id });
      expect(await at()).toBe(clock);
      // A changed alias whose check fails was never checked: no state and no time.
      clock += 60_000;
      nextCheck = FAILED;
      await saveAssistant(deps(), { userId, accountId: account.id, fields: { ...FIELDS, aliasAddress: "sam2@example.com" } });
      expect(await row()).toMatchObject({ aliasState: null, aliasCheckedAt: null, aliasErrorCode: FAIL_CODE });
      // A new identity whose first check fails: no time either.
      await database.delete(schema.assistantIdentities);
      await saveAssistant(deps(), { userId, accountId: account.id, fields: FIELDS });
      expect(await row()).toMatchObject({ aliasState: null, aliasCheckedAt: null });
      // The next definite result sets it again.
      clock += 60_000;
      nextCheck = VERIFIED;
      await saveAssistant(deps(), { userId, accountId: account.id, fields: FIELDS });
      expect(await at()).toBe(clock);
    });
  });

  describe("every save path snapshots the sender on the server (AC5, AC6)", () => {
    it("a typed reply as the assistant: sender, name and the assistant signature; audited with sender", async () => {
      await identity();
      const { t, m } = await threadWithParent();
      const r = await reply(t, m, "assistant");
      expect(r.ok).toBe(true);
      const item = (await getOwnItem(database, userId, (r as { itemId: string }).itemId))!;
      const p = emailSendPayload.parse(item.payload);
      expect(p.sender).toEqual({ as: "assistant", address: ALIAS, name: "Sam" });
      expect(p.signature).toEqual({ text: SIGNATURE });
      expect((await audits("approval."))[0]!.detail).toEqual({ itemId: item.id, kind: "email.send", source: "owner", recipients: 1, signature: true, sender: "assistant" });
    });

    it("an owner reply has no sender key and exactly the pre-phase audit detail; an assistant row doesn't change it", async () => {
      await identity();
      const { t, m } = await threadWithParent();
      const r = await reply(t, m);
      const item = (await getOwnItem(database, userId, (r as { itemId: string }).itemId))!;
      expect(item.payload).not.toHaveProperty("sender");
      expect((item.payload as { signature: unknown }).signature).toBeNull();
      expect((await audits("approval."))[0]!.detail).toEqual({ itemId: item.id, kind: "email.send", source: "owner", recipients: 1, signature: false });
      const r2 = await reply(t, m, "me");
      expect((await getOwnItem(database, userId, (r2 as { itemId: string }).itemId))!.contentHash).toBe(item.contentHash);
    });

    it("unavailable (no row, off, unverified, account inactive): refused, nothing stored", async () => {
      const { t, m } = await threadWithParent();
      expect(await reply(t, m, "assistant")).toEqual({ ok: false, error: "assistant_unavailable" });
      await identity({ enabled: false });
      expect(await reply(t, m, "assistant")).toEqual({ ok: false, error: "assistant_unavailable" });
      await database.update(schema.assistantIdentities).set({ enabled: false, aliasState: "pending" });
      expect(await reply(t, m, "assistant")).toEqual({ ok: false, error: "assistant_unavailable" });
      await database.update(schema.assistantIdentities).set({ aliasState: "verified", enabled: true });
      await database.update(schema.connectedAccounts).set({ status: "reauth_required" });
      expect(await reply(t, m, "assistant")).toEqual({ ok: false, error: "assistant_unavailable" });
      expect(await database.select().from(schema.approvalItems)).toEqual([]);
    });

    it("another account's assistant is never used: the thread's account decides", async () => {
      const second = await makeGoogleAccount(database, userId, { email: "home@example.com" });
      await identity({}, second);
      const { t, m } = await threadWithParent();
      expect(await reply(t, m, "assistant")).toEqual({ ok: false, error: "assistant_unavailable" });
    });

    it("a new email as the assistant; edit switches the sender both ways and re-snapshots the current identity", async () => {
      await identity();
      const n = await proposeNewMessage(database, { userId, accountId: account.id, to: "carol@example.org", cc: "", subject: "Hello", bodyText: "Hi Carol.", sendAs: "assistant" });
      expect(n.ok).toBe(true);
      const id = (n as { itemId: string }).itemId;
      let item = (await getOwnItem(database, userId, id))!;
      expect(emailSendPayload.parse(item.payload).sender).toEqual({ as: "assistant", address: ALIAS, name: "Sam" });
      expect((await audits("approval."))[0]!.detail).toMatchObject({ variant: "new", sender: "assistant" });
      const edit = (sendAs?: "me" | "assistant") => editItem(database, { userId, itemId: id, revision: item.revision, to: "carol@example.org", cc: "", subject: "Hello", bodyText: "Hi Carol.", includeQuote: false, sendAs });
      expect(await edit("me")).toMatchObject({ ok: true });
      item = (await getOwnItem(database, userId, id))!;
      expect(item.payload).not.toHaveProperty("sender");
      await database.update(schema.assistantIdentities).set({ displayName: "Samantha" });
      expect(await edit("assistant")).toMatchObject({ ok: true });
      item = (await getOwnItem(database, userId, id))!;
      const p = emailSendPayload.parse(item.payload);
      expect(p.sender).toEqual({ as: "assistant", address: ALIAS, name: "Samantha" });
      expect(p.signature).toEqual({ text: assistantSignature({ ...FIELDS, displayName: "Samantha" }) });
      expect((await audits("approval.edited")).map((a) => a.detail)).toEqual([
        { itemId: id, revision: 2, signature: false },
        { itemId: id, revision: 3, signature: true, sender: "assistant" },
      ]);
      await database.update(schema.assistantIdentities).set({ enabled: false });
      expect(await edit("assistant")).toEqual({ ok: false, error: "assistant_unavailable" });
      // Omitted means me.
      expect(await edit()).toMatchObject({ ok: true });
      expect((await getOwnItem(database, userId, id))!.payload).not.toHaveProperty("sender");
    });

    it("the alias is an own address: never in reply defaults, seen, and in the page's own addresses", async () => {
      await identity({ enabled: false, aliasState: null });
      const { t, m } = await threadWithParent();
      const ctx = (await replyContext(database, userId, t.id))!;
      expect(ctx.aliasAddress).toBe(ALIAS);
      expect(replyFormDefaults(ctx, "all")).toMatchObject({ to: ["alice@example.org"], cc: ["bob@example.org"] });
      expect(await seenAddresses(database, userId, ["SAM@example.com", "nobody@example.org"])).toEqual(new Set(["sam@example.com"]));
      const r = await reply(t, m);
      const view = (await getItemView(database, userId, (r as { itemId: string }).itemId))!;
      expect(view.ownAccounts).toContain(ALIAS);
      expect(view.assistant).toBeNull();
      await database.update(schema.assistantIdentities).set({ enabled: true, aliasState: "verified" });
      expect((await getItemView(database, userId, (r as { itemId: string }).itemId))!.assistant).toEqual({ address: ALIAS, name: "Sam", signatureText: SIGNATURE });
    });
  });

  describe("approve and execute (AC7, AC8, AC9)", () => {
    async function approvedAssistantItem() {
      await identity();
      const { t, m } = await threadWithParent();
      const r = await reply(t, m, "assistant");
      return { t, itemId: (r as { itemId: string }).itemId };
    }
    function fakes(check: AliasCheck | (() => Promise<AliasCheck>) | null) {
      const sends: { raw: string; threadId: string | null }[] = [];
      const checked: string[] = [];
      const send: Sender = async (_acc, req) => {
        sends.push(req);
        return { kind: "succeeded", gmailMessageId: "sent1", gmailThreadId: "gt" } satisfies SendOutcome;
      };
      const checkSendAs =
        check === null
          ? undefined
          : async (_acc: ConnectedAccount, alias: string) => {
              checked.push(alias);
              return typeof check === "function" ? check() : check;
            };
      return { sends, checked, deps: { db: database, send, checkSendAs, now: () => new Date(Date.UTC(2026, 11, 4, 10)) } };
    }
    async function run(itemId: string, f: ReturnType<typeof fakes>) {
      const claim = await claimItem(database, userId, itemId);
      return executeClaimed(f.deps, itemId, claim!.executionId);
    }

    it("blocked when the assistant is off, unverified, removed, or on another alias; approved when available", async () => {
      const { itemId } = await approvedAssistantItem();
      await database.update(schema.assistantIdentities).set({ enabled: false });
      expect(await approve(itemId)).toEqual({ kind: "blocked", reason: "assistant_unavailable" });
      await database.update(schema.assistantIdentities).set({ enabled: true, aliasAddress: "sam2@example.com" });
      expect(await approve(itemId)).toEqual({ kind: "blocked", reason: "assistant_unavailable" });
      await database.delete(schema.assistantIdentities);
      expect(await approve(itemId)).toEqual({ kind: "blocked", reason: "assistant_unavailable" });
      await identity({ aliasAddress: "SAM@example.com" });
      expect(await approve(itemId)).toEqual({ kind: "approved" });
    });

    it("a stale hash is stale; a name or signature change after saving doesn't change the stored hash", async () => {
      const { itemId } = await approvedAssistantItem();
      const before = (await getOwnItem(database, userId, itemId))!;
      await database.update(schema.assistantIdentities).set({ displayName: "Samantha", website: "example.org" });
      expect((await getOwnItem(database, userId, itemId))!.contentHash).toBe(before.contentHash);
      expect(await approveItem(database, { userId, itemId, revision: before.revision, contentHash: "0".repeat(64), ackThreadChange: false, shownThreadChangedAt: null, messageIdHost: HOST })).toMatchObject({ kind: "stale" });
    });

    it("verified: one live check, then exactly one send From the assistant, with the same threading as an owner send", async () => {
      const { t, itemId } = await approvedAssistantItem();
      expect(await approve(itemId)).toEqual({ kind: "approved" });
      const f = fakes(VERIFIED);
      expect(await run(itemId, f)).toMatchObject({ kind: "succeeded" });
      expect(f.checked).toEqual([ALIAS]);
      expect(f.sends).toHaveLength(1);
      expect(f.sends[0]!.threadId).toBe(t.gmailThreadId);
      const raw = Buffer.from(f.sends[0]!.raw, "base64url").toString("utf8");
      const lines = raw.slice(0, raw.indexOf("\r\n\r\n")).split("\r\n");
      expect(lines[0]).toBe(`From: "Sam" <${ALIAS}>`);
      expect(lines[1]).toBe("To: alice@example.org");
      expect(lines.some((l) => l.startsWith("In-Reply-To: <s"))).toBe(true);
      const body = Buffer.from(raw.slice(raw.indexOf("\r\n\r\n") + 4).replace(/\r\n/g, ""), "base64").toString("utf8");
      expect(body).toBe(`Wednesday works.\r\n\r\n${SIGNATURE.replace(/\n/g, "\r\n")}`);
    });

    it("a definite negative live check: failed sender_unavailable, no send, the assistant turned off and audited", async () => {
      const { itemId } = await approvedAssistantItem();
      await approve(itemId);
      const f = fakes({ ok: true, state: "not_found", treatAsAlias: false, hasReplyTo: false });
      expect(await run(itemId, f)).toEqual({ kind: "failed", code: "sender_unavailable", status: null });
      expect(f.sends).toEqual([]);
      expect(await row()).toMatchObject({ enabled: false, aliasState: "not_found" });
      expect((await audits()).map((a) => [a.action, a.detail])).toEqual([
        ["assistant.alias_checked", { state: "not_found" }],
        ["assistant.disabled", { reason: "alias_unavailable" }],
      ]);
      const item = (await getOwnItem(database, userId, itemId))!;
      expect(item.status).toBe("failed");
      expect(item.errorCode).toBe("sender_unavailable");
    });

    it("a failed, throwing or missing live check: failed sender_check_failed, no send, the identity unchanged", async () => {
      for (const check of [FAILED, () => Promise.reject(new Error("boom")), null] as const) {
        await database.delete(schema.users);
        userId = (await makeUser(database)).id;
        account = await makeGoogleAccount(database, userId, { email: "work@example.com", label: "business" });
        const { itemId } = await approvedAssistantItem();
        await approve(itemId);
        const f = fakes(check);
        expect(await run(itemId, f)).toEqual({ kind: "failed", code: "sender_check_failed", status: null });
        expect(f.sends).toEqual([]);
        expect(await row()).toMatchObject({ enabled: true, aliasState: "verified" });
      }
    });

    it("turned off or re-aliased between approve and execute: sender_unavailable from the DB check, no live check and no send", async () => {
      const { itemId } = await approvedAssistantItem();
      await approve(itemId);
      await database.update(schema.assistantIdentities).set({ enabled: false });
      const f = fakes(VERIFIED);
      expect(await run(itemId, f)).toEqual({ kind: "failed", code: "sender_unavailable", status: null });
      expect(f.checked).toEqual([]);
      expect(f.sends).toEqual([]);
    });

    it("owner items never call the checker", async () => {
      await identity();
      const { t, m } = await threadWithParent();
      const itemId = ((await reply(t, m)) as { itemId: string }).itemId;
      await approve(itemId);
      const f = fakes(VERIFIED);
      expect(await run(itemId, f)).toMatchObject({ kind: "succeeded" });
      expect(f.checked).toEqual([]);
      const raw = Buffer.from(f.sends[0]!.raw, "base64url").toString("utf8");
      expect(raw.startsWith("From: work@example.com\r\n")).toBe(true);
    });
  });

  describe("AI voice (AC11, AC12)", () => {
    const draftDeps = (provider: FakeDraft) => ({ db: database, provider, now: () => new Date(clock), caps: BIG });

    it("a draft as the assistant: the voice from the stored identity, the item sent as the assistant, audited with sender", async () => {
      await identity();
      const { t } = await threadWithParent();
      const p = new FakeDraft();
      const r = await draftReply(draftDeps(p), { userId, threadId: t.id, mode: "reply", instruction: null, sendAs: "assistant" });
      expect(r.ok).toBe(true);
      expect(p.calls[0]!.voice).toEqual({ assistantName: "Sam", title: "Executive Assistant", company: "Example Company", ownerReference: "Ms Example" });
      expect(JSON.stringify(p.calls[0])).not.toContain(ALIAS);
      const item = (await getOwnItem(database, userId, (r as { itemId: string }).itemId))!;
      expect(emailSendPayload.parse(item.payload).sender).toEqual({ as: "assistant", address: ALIAS, name: "Sam" });
      expect((await audits("ai.draft_requested"))[0]!.detail).toEqual({ threadId: t.id, sender: "assistant" });
    });

    it("an owner draft: no voice key, the pre-phase audit detail, no sender", async () => {
      await identity();
      const { t } = await threadWithParent();
      const p = new FakeDraft();
      const r = await draftReply(draftDeps(p), { userId, threadId: t.id, mode: "reply", instruction: null });
      expect(p.calls[0]).not.toHaveProperty("voice");
      expect((await audits("ai.draft_requested"))[0]!.detail).toEqual({ threadId: t.id });
      expect((await getOwnItem(database, userId, (r as { itemId: string }).itemId))!.payload).not.toHaveProperty("sender");
    });

    it("unavailable: refused before any ai_calls row or model call", async () => {
      const { t } = await threadWithParent();
      const p = new FakeDraft();
      expect(await draftReply(draftDeps(p), { userId, threadId: t.id, mode: "reply", instruction: null, sendAs: "assistant" })).toEqual({ ok: false, code: "assistant_unavailable" });
      const s = new FakeSuggest();
      expect(await suggestReplies({ db: database, provider: s, now: () => new Date(clock), caps: BIG }, { userId, threadId: t.id, sendAs: "assistant" })).toEqual({ ok: false, code: "assistant_unavailable" });
      expect(p.calls).toEqual([]);
      expect(s.calls).toEqual([]);
      expect(await database.select().from(schema.aiCalls)).toEqual([]);
    });

    it("turned off while the model runs: the propose step refuses; the call is still recorded with its usage", async () => {
      await identity();
      const { t } = await threadWithParent();
      const p = new FakeDraft();
      p.during = async () => {
        await database.update(schema.assistantIdentities).set({ enabled: false });
      };
      expect(await draftReply(draftDeps(p), { userId, threadId: t.id, mode: "reply", instruction: null, sendAs: "assistant" })).toEqual({ ok: false, code: "proposal" });
      const [call] = await database.select().from(schema.aiCalls);
      expect(call).toMatchObject({ status: "ok", errorCode: "proposal_assistant_unavailable", inputTokens: 8_000 });
      expect(await database.select().from(schema.approvalItems)).toEqual([]);
    });

    it("suggestions store their sender; a click sends as the stored sender; an assistant set can't be used once unavailable", async () => {
      await identity();
      const { t } = await threadWithParent();
      const s = new FakeSuggest();
      const sdeps = { db: database, provider: s, now: () => new Date(clock), caps: BIG };
      expect(await suggestReplies(sdeps, { userId, threadId: t.id, sendAs: "assistant" })).toEqual({ ok: true, count: 2 });
      expect(s.calls[0]!.voice).toMatchObject({ assistantName: "Sam" });
      let [set] = await database.select().from(schema.replySuggestions);
      expect(set).toMatchObject({ sender: "assistant", promptVersion: "suggest-assistant-v1" });
      expect((await audits("ai.suggest_requested"))[0]!.detail).toEqual({ threadId: t.id, sender: "assistant" });
      const click = await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: set!.id, index: 0 });
      expect(click.ok).toBe(true);
      expect(emailSendPayload.parse((await getOwnItem(database, userId, (click as { itemId: string }).itemId))!.payload).sender).toMatchObject({ address: ALIAS });
      await database.update(schema.assistantIdentities).set({ enabled: false });
      expect(await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: set!.id, index: 1 })).toEqual({ ok: false, error: "assistant_unavailable" });
      // A set made as "me" is always sent as me, whatever the assistant's state.
      await database.update(schema.assistantIdentities).set({ enabled: true });
      expect(await suggestReplies(sdeps, { userId, threadId: t.id })).toEqual({ ok: true, count: 2 });
      [set] = await database.select().from(schema.replySuggestions);
      expect(set).toMatchObject({ sender: "me", promptVersion: "suggest-v1" });
      expect(s.calls[1]).not.toHaveProperty("voice");
      const mine = await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: set!.id, index: 0 });
      expect((await getOwnItem(database, userId, (mine as { itemId: string }).itemId))!.payload).not.toHaveProperty("sender");
    });

    it("assistantFor is scoped to the user", async () => {
      await identity();
      const other = await makeUser(database, "other@example.com");
      expect(await assistantFor(database, other.id, account.id)).toBeNull();
      expect(await assistantFor(database, userId, account.id)).toMatchObject({ aliasAddress: ALIAS, signature: SIGNATURE });
      void and;
    });
  });
});
