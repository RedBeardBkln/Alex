import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import "./setup-env";
import { and, asc, eq, like, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { deleteAccount } from "@/lib/accounts";
import type { Caps } from "@/lib/ai-ledger/config";
import { capState, DRAFT_IN_FLIGHT_STALE_MS, emptyUsage, startAiCall, startDraftCall, todaysUsage, type AiUsage } from "@/lib/ai-ledger/ledger";
import { costUsdMicros, DRAFT_RESERVED_COST_MICROS, SUGGEST_RESERVED_COST_MICROS } from "@/lib/ai-ledger/pricing";
import { suggestReplies } from "@/lib/ai/suggest";
import type { SuggestInput, SuggestOutcome, SuggestProvider } from "@/lib/ai/types";
import { executeClaimed, type Sender } from "@/lib/approvals/execute";
import { contentHash, emailSendPayload, outgoingBody } from "@/lib/approvals/payload";
import { claimItem, getOwnItem, proposeSuggestedReply } from "@/lib/approvals/service";
import type { SendOutcome } from "@/lib/gmail/send";
import { deleteStoredMessage } from "@/lib/gmail/store";
import { getSuggestionSet, latestSuggestions } from "@/lib/quick-replies/suggestions";
import { storeSignatureRead } from "@/lib/signatures/refresh";
import { approveItem } from "./helpers/approve";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// Suggested replies QR2 (coder), plan B.12 "DB": the per-purpose reserve (the todaysUsage fix), the
// suggest caps, startAiCall's single-flight across purposes, suggestReplies with a fake provider
// (every outcome, the stored set, audits), Disconnect and message deletes during the call, the
// cascades, the click (proposeSuggestedReply) and approve + execute with a fake sender, and the
// reply_suggestions shape CHECK. Constructed data only (example.com/.org addresses).

const HOST = "alex.example.com";
const MIN = 60_000;
const SIG = "Jane Doe\nExample Co";
const MARK = "QR2-SUGGESTION-MARKER-5e1a";
const BIG: Caps = { triageCalls: 400, triageMicros: 500_000, draftCalls: 25, draftMicros: 3_000_000, suggestCalls: 50, suggestMicros: 200_000, totalMicros: 3_500_000 };
const HAIKU_USAGE = (): AiUsage => ({ ...emptyUsage("anthropic-haiku-suggest", "claude-haiku-5-5", 20), inputTokens: 1_500, outputTokens: 100, thinkingTokens: 20, requestId: "req_s" });
const USAGE_COST = costUsdMicros("claude-haiku-5-5", { inputTokens: 1_500, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 0 })!;

class FakeSuggest implements SuggestProvider {
  id = "anthropic-haiku-suggest";
  calls: SuggestInput[] = [];
  constructor(
    public outcome: () => SuggestOutcome | Promise<SuggestOutcome> = () => ({ status: "ok", suggestions: ["Yes, Wednesday works.", `No, sorry ${MARK}.`], errorCode: null, usage: HAIKU_USAGE() }),
    public during?: () => Promise<void>,
  ) {}
  async suggest(input: SuggestInput): Promise<SuggestOutcome> {
    this.calls.push(input);
    if (this.during) await this.during();
    return this.outcome();
  }
}

describe.skipIf(!testDbUrl)("suggested replies (Postgres)", () => {
  let client: Awaited<ReturnType<typeof openTestDb>>["client"];
  let database: Database;
  let userId: string;
  let account: ConnectedAccount;
  let clock: number;
  let gid = 0;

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
  });

  async function makeThread(acc: ConnectedAccount = account, uid = userId) {
    gid += 1;
    const [t] = await database
      .insert(schema.mailThreads)
      .values({ userId: uid, accountId: acc.id, gmailThreadId: `qt${gid}`, subject: "Lunch", lastMessageAt: new Date(clock), messageCount: 1, inInbox: true, hasUnread: false })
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
        gmailMessageId: `qm${gid}`,
        gmailThreadId: thread.gmailThreadId,
        internalDate: new Date(clock),
        labelIds: ["INBOX"],
        isSent: false,
        subject: thread.subject,
        fromHeader: "Alice <alice@example.org>",
        toHeader: "work@example.com",
        dateHeader: "Mon, 30 Nov 2026 12:00:00 +0000",
        rfc822MessageId: `<q${gid}@example.org>`,
        headers: [],
        bodyText: "Are you free on Wednesday?",
        ...over,
      })
      .returning();
    return m!;
  }
  const now = () => new Date(clock);
  const deps = (provider: SuggestProvider | null, caps: Caps = BIG) => ({ db: database, provider, now, caps });
  const calls = () => database.select().from(schema.aiCalls).where(eq(schema.aiCalls.userId, userId)).orderBy(asc(schema.aiCalls.createdAt), asc(schema.aiCalls.id));
  const sets = () => database.select().from(schema.replySuggestions);
  const aiAudits = async () =>
    (await database.select().from(schema.auditLog).where(like(schema.auditLog.action, "ai.%")).orderBy(asc(schema.auditLog.createdAt), asc(schema.auditLog.id))).map((a) => ({
      action: a.action,
      accountId: a.accountId,
      detail: a.detail,
    }));
  const pending = (purpose: "draft" | "suggest", threadId: string | null, createdAt = now()) =>
    database.insert(schema.aiCalls).values({ userId, accountId: account.id, threadId, purpose, provider: "p", model: "m", status: "pending", createdAt });

  describe("the todaysUsage fix and the suggest caps", () => {
    it("a pending suggest row counts at the suggest reserve, a pending draft at the draft reserve; suggest is reported", async () => {
      const t1 = await makeThread();
      const t2 = await makeThread();
      await pending("suggest", t1.id);
      await pending("draft", t2.id);
      const u = await todaysUsage(database, userId, now());
      expect(u.suggest).toEqual({ calls: 1, micros: SUGGEST_RESERVED_COST_MICROS });
      expect(u.draft).toEqual({ calls: 1, micros: DRAFT_RESERVED_COST_MICROS });
      expect(u.triage).toEqual({ calls: 0, micros: 0 });
      expect(u.totalMicros).toBe(SUGGEST_RESERVED_COST_MICROS + DRAFT_RESERVED_COST_MICROS);
    });

    it("per-purpose call and dollar caps, the total cap across purposes and the spend-limit pause", async () => {
      const t = await makeThread();
      await database.insert(schema.aiCalls).values({ userId, purpose: "suggest", provider: "p", model: "m", status: "ok", costUsdMicros: 1_000, createdAt: now() });
      expect(await capState(database, userId, "suggest", now(), { ...BIG, suggestCalls: 1 })).toEqual({ capped: true, cap: "calls" });
      expect(await capState(database, userId, "suggest", now(), { ...BIG, suggestMicros: 1_000 })).toEqual({ capped: true, cap: "usd" });
      expect(await capState(database, userId, "suggest", now(), BIG)).toEqual({ capped: false });
      // The suggest cap doesn't limit drafts.
      expect(await capState(database, userId, "draft", now(), { ...BIG, suggestCalls: 1 })).toEqual({ capped: false });
      await database.insert(schema.aiCalls).values({ userId, purpose: "draft", provider: "p", model: "m", status: "ok", costUsdMicros: 3_499_000, createdAt: now() });
      expect(await capState(database, userId, "suggest", now(), BIG)).toEqual({ capped: true, cap: "total_usd" });
      await database.delete(schema.aiCalls);
      await database.insert(schema.aiCalls).values({ userId, purpose: "triage", provider: "p", model: "m", status: "error", errorCode: "spend_limit", costUsdMicros: 0, createdAt: now() });
      expect(await capState(database, userId, "suggest", now(), BIG)).toEqual({ capped: true, cap: "spend_limit" });
      void t;
    });
  });

  describe("startAiCall", () => {
    it("a pending draft doesn't block a suggestion on the same thread, nor the reverse; a second of the same purpose is in_flight", async () => {
      const t = await makeThread();
      const base = { userId, accountId: account.id, threadId: t.id, provider: "p", model: "m", now: now(), caps: BIG };
      expect((await startDraftCall(database, base)).kind).toBe("started");
      expect((await startAiCall(database, { ...base, purpose: "suggest" })).kind).toBe("started");
      expect(await startAiCall(database, { ...base, purpose: "suggest" })).toEqual({ kind: "in_flight" });
      expect(await startDraftCall(database, base)).toEqual({ kind: "in_flight" });
      // Both rows share created_at (the same `now`), so compare sorted.
      expect((await calls()).map((c) => [c.purpose, c.status]).sort()).toEqual([
        ["draft", "pending"],
        ["suggest", "pending"],
      ]);
    });

    it("the stale sweep closes old pending rows of every purpose at their own reserve", async () => {
      const t1 = await makeThread();
      const t2 = await makeThread();
      const old = new Date(clock - DRAFT_IN_FLIGHT_STALE_MS - 1_000);
      await pending("suggest", t1.id, old);
      await pending("draft", t2.id, old);
      const t3 = await makeThread();
      expect((await startAiCall(database, { purpose: "suggest", userId, accountId: account.id, threadId: t3.id, provider: "p", model: "m", now: now(), caps: BIG })).kind).toBe("started");
      const rows = await calls();
      expect(rows.filter((r) => r.errorCode === "abandoned").map((r) => [r.purpose, r.status, r.costUsdMicros]).sort()).toEqual([
        ["draft", "error", DRAFT_RESERVED_COST_MICROS],
        ["suggest", "error", SUGGEST_RESERVED_COST_MICROS],
      ]);
    });

    it("two concurrent suggest starts for one thread give one started and one in_flight (separate pool)", async () => {
      const t = await makeThread();
      const pool = postgres(testDbUrl!, { max: 4, onnotice: () => {} });
      try {
        const other = drizzle(pool, { schema }) as unknown as Database;
        const input = { purpose: "suggest" as const, userId, accountId: account.id, threadId: t.id, provider: "p", model: "m", now: now(), caps: BIG };
        const results = await Promise.all([startAiCall(other, input), startAiCall(other, input)]);
        expect(results.map((r) => r.kind).sort()).toEqual(["in_flight", "started"]);
      } finally {
        await pool.end();
      }
      expect(await calls()).toHaveLength(1);
    });

    it("ai_calls_in_flight_uidx rejects a second pending suggest row for the same user and thread", async () => {
      const t = await makeThread();
      await pending("suggest", t.id);
      await expect(pending("suggest", t.id)).rejects.toMatchObject({ cause: { message: expect.stringContaining("ai_calls_in_flight_uidx") } });
      await pending("draft", t.id);
    });
  });

  describe("suggestReplies with a fake provider", () => {
    it("ok: one call over this thread only (no instruction), the set stored, the row finished with real usage, content-free audits", async () => {
      const t = await makeThread();
      await makeMessage(t, { bodyText: "Old message" });
      const m = await makeMessage(t);
      const other = await makeThread();
      await makeMessage(other, { bodyText: "Other thread text" });
      await storeSignatureRead(database, account, { ok: true, state: "set", text: SIG }, new Date((clock += MIN)));
      const p = new FakeSuggest();
      expect(await suggestReplies(deps(p), { userId, threadId: t.id })).toEqual({ ok: true, count: 2 });
      expect(p.calls).toHaveLength(1);
      expect(Object.keys(p.calls[0]!)).toEqual(["messages"]);
      expect(p.calls[0]!.messages.map((x) => x.text)).toEqual(["Old message", "Are you free on Wednesday?"]);
      expect(JSON.stringify(p.calls)).not.toContain("Other thread text");
      expect(JSON.stringify(p.calls)).not.toContain("Jane Doe");
      const [row] = await sets();
      expect(row).toMatchObject({ userId, accountId: account.id, threadId: t.id, parentMessageId: m.id, suggestions: ["Yes, Wednesday works.", `No, sorry ${MARK}.`], model: "claude-haiku-5-5", promptVersion: "suggest-v1" });
      expect(await latestSuggestions(database, userId, t.id)).toMatchObject({ id: row!.id, parentMessageId: m.id, suggestions: ["Yes, Wednesday works.", `No, sorry ${MARK}.`] });
      const [call] = await calls();
      expect(call).toMatchObject({ purpose: "suggest", status: "ok", errorCode: null, threadId: t.id, accountId: account.id, inputTokens: 1_500, costUsdMicros: USAGE_COST });
      expect(await aiAudits()).toEqual([
        { action: "ai.suggest_requested", accountId: account.id, detail: { threadId: t.id } },
        { action: "ai.suggest_ready", accountId: account.id, detail: { threadId: t.id, count: 2, model: "claude-haiku-5-5", costUsdMicros: USAGE_COST } },
      ]);
      const all = JSON.stringify(await database.select().from(schema.auditLog)) + JSON.stringify(await calls());
      expect(all).not.toContain(MARK);
    });

    it("regenerating replaces the set; a failed request keeps the old one", async () => {
      const t = await makeThread();
      await makeMessage(t);
      await suggestReplies(deps(new FakeSuggest()), { userId, threadId: t.id });
      const first = (await sets())[0]!;
      clock += 1_000;
      await suggestReplies(deps(new FakeSuggest(() => ({ status: "ok", suggestions: ["Maybe later."], errorCode: null, usage: HAIKU_USAGE() }))), { userId, threadId: t.id });
      const after = await sets();
      expect(after).toHaveLength(1);
      // Round 2 (D1): a replaced set gets a fresh id, so an old page's form no longer points into it.
      expect(after[0]).toMatchObject({ suggestions: ["Maybe later."] });
      expect(after[0]!.id).not.toBe(first.id);
      clock += 1_000;
      for (const outcome of [
        { status: "refused", errorCode: "refusal" },
        { status: "invalid", errorCode: "schema" },
        { status: "error", errorCode: "api_5xx" },
      ] as const) {
        const r = await suggestReplies(deps(new FakeSuggest(() => ({ ...outcome, suggestions: null, usage: HAIKU_USAGE() }))), { userId, threadId: t.id });
        expect(r).toEqual({ ok: false, code: outcome.status });
        expect((await sets()).map((s) => s.suggestions)).toEqual([["Maybe later."]]);
        expect((await sets())[0]!.id).toBe(after[0]!.id);
      }
    });

    it("nothing usable: invalid/no_usable_suggestions with real usage, no row, a fixed code", async () => {
      const t = await makeThread();
      await makeMessage(t);
      const p = new FakeSuggest(() => ({ status: "ok", suggestions: ["See x.test", "Call 555-123-4567", "a@example.net"], errorCode: null, usage: HAIKU_USAGE() }));
      expect(await suggestReplies(deps(p), { userId, threadId: t.id })).toEqual({ ok: false, code: "no_usable" });
      expect(await sets()).toEqual([]);
      expect((await calls())[0]).toMatchObject({ status: "invalid", errorCode: "no_usable_suggestions", costUsdMicros: USAGE_COST });
      expect((await aiAudits()).at(-1)).toEqual({ action: "ai.suggest_failed", accountId: account.id, detail: { code: "no_usable_suggestions" } });
    });

    it("a timeout is recorded at the suggest reserve; a spend limit pauses suggestions and is audited once", async () => {
      const t = await makeThread();
      await makeMessage(t);
      const timeout = new FakeSuggest(() => ({ status: "error", suggestions: null, errorCode: "timeout", usage: emptyUsage("anthropic-haiku-suggest", "claude-haiku-5-5", 30_000) }));
      expect(await suggestReplies(deps(timeout), { userId, threadId: t.id })).toEqual({ ok: false, code: "error" });
      expect((await calls())[0]).toMatchObject({ status: "error", errorCode: "timeout", costUsdMicros: SUGGEST_RESERVED_COST_MICROS });
      // provider_error and suggest_failed are written in one transaction (same created_at), so compare as a set.
      expect((await aiAudits()).map((a) => a.action).sort()).toEqual(["ai.provider_error", "ai.suggest_failed", "ai.suggest_requested"]);
      expect((await aiAudits()).find((a) => a.action === "ai.provider_error")!.detail).toEqual({ purpose: "suggest", status: "timeout" });
      const spend = new FakeSuggest(() => ({ status: "error", suggestions: null, errorCode: "spend_limit", usage: emptyUsage("anthropic-haiku-suggest", "claude-haiku-5-5") }));
      expect(await suggestReplies(deps(spend), { userId, threadId: t.id })).toEqual({ ok: false, code: "error" });
      const p = new FakeSuggest();
      expect(await suggestReplies(deps(p), { userId, threadId: t.id })).toEqual({ ok: false, code: "capped" });
      expect(p.calls).toHaveLength(0);
      expect((await aiAudits()).filter((a) => a.action === "ai.cap_reached").map((a) => a.detail)).toEqual([{ purpose: "suggest", cap: "spend_limit" }]);
    });

    it("capped (calls, dollars, total) and in flight make no call; the cap is audited once a day", async () => {
      const t = await makeThread();
      await makeMessage(t);
      for (const caps of [{ ...BIG, suggestCalls: 0 }, { ...BIG, suggestMicros: 0 }, { ...BIG, totalMicros: 0 }]) {
        const p = new FakeSuggest();
        expect(await suggestReplies(deps(p, caps), { userId, threadId: t.id })).toEqual({ ok: false, code: "capped" });
        expect(p.calls).toHaveLength(0);
      }
      expect((await aiAudits()).filter((a) => a.action === "ai.cap_reached").map((a) => a.detail)).toEqual([{ purpose: "suggest", cap: "calls" }]);
      await pending("suggest", t.id);
      const p = new FakeSuggest();
      expect(await suggestReplies(deps(p), { userId, threadId: t.id })).toEqual({ ok: false, code: "in_flight" });
      expect(p.calls).toHaveLength(0);
    });

    it("not configured and not found", async () => {
      const t = await makeThread();
      expect(await suggestReplies(deps(null), { userId, threadId: t.id })).toEqual({ ok: false, code: "not_configured" });
      // No visible message (only Trash): nothing to answer.
      await makeMessage(t, { labelIds: ["TRASH"] });
      expect(await suggestReplies(deps(new FakeSuggest()), { userId, threadId: t.id })).toEqual({ ok: false, code: "not_found" });
      const stranger = await makeUser(database, "stranger@example.com");
      expect(await suggestReplies(deps(new FakeSuggest()), { userId: stranger.id, threadId: t.id })).toEqual({ ok: false, code: "not_found" });
      expect(await calls()).toEqual([]);
    });
  });

  describe("Disconnect and deletes during the call", () => {
    it("Disconnect while the provider call runs: row finished with real usage and a null account, no set, account_disconnected", async () => {
      const t = await makeThread();
      await makeMessage(t);
      const p = new FakeSuggest(undefined, () => deleteAccount(database, userId, account.id));
      expect(await suggestReplies(deps(p), { userId, threadId: t.id })).toEqual({ ok: false, code: "account_disconnected" });
      const [call] = await calls();
      expect(call).toMatchObject({ status: "ok", errorCode: "account_disconnected", accountId: null, costUsdMicros: USAGE_COST });
      expect(await sets()).toEqual([]);
      expect((await aiAudits()).at(-1)).toEqual({ action: "ai.suggest_failed", accountId: null, detail: { code: "account_disconnected" } });
    });

    it("the parent message deleted during the call: stale, no row, the call still finished", async () => {
      const t = await makeThread();
      const m = await makeMessage(t);
      const p = new FakeSuggest(undefined, async () => {
        await deleteStoredMessage(database, account.id, m.gmailMessageId);
      });
      expect(await suggestReplies(deps(p), { userId, threadId: t.id })).toEqual({ ok: false, code: "stale" });
      expect(await sets()).toEqual([]);
      expect((await calls())[0]).toMatchObject({ status: "ok", errorCode: "stale", costUsdMicros: USAGE_COST });
      expect((await aiAudits()).at(-1)).toEqual({ action: "ai.suggest_failed", accountId: account.id, detail: { code: "stale" } });
    });

    it("the parent deleted from a second connection while the closing transaction holds it: one waits, no 23503 or deadlock", async () => {
      const t = await makeThread();
      const m = await makeMessage(t);
      const pool = postgres(testDbUrl!, { max: 4, onnotice: () => {} });
      try {
        const other = drizzle(pool, { schema }) as unknown as Database;
        const p = new FakeSuggest();
        const [r, deleted] = await Promise.all([
          suggestReplies({ db: other, provider: p, now, caps: BIG }, { userId, threadId: t.id }),
          deleteStoredMessage(other, account.id, m.gmailMessageId),
        ]);
        expect(deleted).toBe(true);
        expect(["ok", "stale", "not_found"]).toContain(r.ok ? "ok" : (r as { code: string }).code);
      } finally {
        await pool.end();
      }
      // Whatever the order, the deleted message has no set.
      expect(await sets()).toEqual([]);
    });

    it("the set cascades with the parent message, the thread and the account", async () => {
      const t1 = await makeThread();
      const m1 = await makeMessage(t1);
      const t2 = await makeThread();
      await makeMessage(t2);
      const t3 = await makeThread();
      await makeMessage(t3);
      for (const t of [t1, t2, t3]) await suggestReplies(deps(new FakeSuggest()), { userId, threadId: t.id });
      expect(await sets()).toHaveLength(3);
      await deleteStoredMessage(database, account.id, m1.gmailMessageId);
      expect((await sets()).map((s) => s.threadId).sort()).toEqual([t2.id, t3.id].sort());
      await database.delete(schema.mailThreads).where(eq(schema.mailThreads.id, t2.id));
      expect((await sets()).map((s) => s.threadId)).toEqual([t3.id]);
      await deleteAccount(database, userId, account.id);
      expect(await sets()).toEqual([]);
    });
  });

  describe("the click (proposeSuggestedReply)", () => {
    async function ready() {
      const t = await makeThread();
      const m = await makeMessage(t, { replyToHeader: "Desk <desk@example.org>" });
      expect((await suggestReplies(deps(new FakeSuggest()), { userId, threadId: t.id })).ok).toBe(true);
      const set = (await latestSuggestions(database, userId, t.id))!;
      return { t, m, set };
    }

    it("one pending email.send item: source ai, origin ai_suggestion, Reply defaults, the stored text, quote, signature, hash; audit origin", async () => {
      await storeSignatureRead(database, account, { ok: true, state: "set", text: SIG }, new Date((clock += MIN)));
      const { t, m, set } = await ready();
      const r = await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: set.id, index: 1 });
      expect(r.ok).toBe(true);
      const item = (await getOwnItem(database, userId, (r as { itemId: string }).itemId))!;
      expect(item).toMatchObject({ kind: "email.send", status: "pending", source: "ai", origin: "ai_suggestion", accountId: account.id, threadId: t.id });
      const payload = emailSendPayload.parse(item.payload);
      expect(payload).toMatchObject({ to: ["desk@example.org"], cc: [], subject: "Re: Lunch", bodyText: `No, sorry ${MARK}.`, replyToNotice: true });
      expect(payload.threading).toMatchObject({ inReplyTo: m.rfc822MessageId });
      expect(payload.quote?.included).toBe(true);
      expect(payload.signature).toEqual({ text: SIG });
      expect(item.contentHash).toBe(contentHash("email.send", account.id, payload));
      const proposed = (await database.select().from(schema.auditLog).where(eq(schema.auditLog.action, "approval.proposed"))).map((a) => a.detail);
      expect(proposed).toEqual([{ itemId: item.id, kind: "email.send", source: "ai", recipients: 1, signature: true, origin: "ai_suggestion" }]);
      expect(JSON.stringify(await database.select().from(schema.auditLog))).not.toContain(MARK);
    });

    it("another user's set, a wrong thread, a bad index: suggestion_not_found, nothing inserted", async () => {
      const { t, set } = await ready();
      const t2 = await makeThread();
      await makeMessage(t2);
      const stranger = await makeUser(database, "stranger@example.com");
      expect(await proposeSuggestedReply(database, { userId: stranger.id, threadId: t.id, suggestionId: set.id, index: 0 })).toEqual({ ok: false, error: "suggestion_not_found" });
      expect(await proposeSuggestedReply(database, { userId, threadId: t2.id, suggestionId: set.id, index: 0 })).toEqual({ ok: false, error: "suggestion_not_found" });
      for (const index of [2, -1, 1.5, 99]) {
        expect(await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: set.id, index }), String(index)).toEqual({ ok: false, error: "suggestion_not_found" });
      }
      expect(await getSuggestionSet(database, stranger.id, set.id)).toBeNull();
      expect(await database.select().from(schema.approvalItems)).toEqual([]);
    });

    it("a newer visible message, or the parent moved to Trash: suggestion_stale, no item; the page hides the old set", async () => {
      const { t, m, set } = await ready();
      await makeMessage(t, { bodyText: "Actually, Thursday?" });
      expect(await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: set.id, index: 0 })).toEqual({ ok: false, error: "suggestion_stale" });

      const t2 = await makeThread();
      const older = await makeMessage(t2, { bodyText: "First" });
      const m2 = await makeMessage(t2);
      await suggestReplies(deps(new FakeSuggest()), { userId, threadId: t2.id });
      const set2 = (await latestSuggestions(database, userId, t2.id))!;
      expect(set2.parentMessageId).toBe(m2.id);
      await database.update(schema.mailMessages).set({ labelIds: ["TRASH"] }).where(eq(schema.mailMessages.id, m2.id));
      expect(await proposeSuggestedReply(database, { userId, threadId: t2.id, suggestionId: set2.id, index: 0 })).toEqual({ ok: false, error: "suggestion_stale" });
      void older;
      void m;
      expect(await database.select().from(schema.approvalItems)).toEqual([]);
    });

    it("the account gone at click time: the set cascaded, so suggestion_not_found, no 23503", async () => {
      const { t, set } = await ready();
      await deleteAccount(database, userId, account.id);
      expect(await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: set.id, index: 0 })).toEqual({ ok: false, error: "suggestion_not_found" });
    });

    it("a stored string that today's rules drop is hidden on read and can't be clicked", async () => {
      const { t, set } = await ready();
      await database.update(schema.replySuggestions).set({ suggestions: ["Call 555 123 4567", "Fine."] }).where(eq(schema.replySuggestions.id, set.id));
      const again = (await latestSuggestions(database, userId, t.id))!;
      expect(again.suggestions).toEqual(["Fine."]);
      expect(await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: set.id, index: 1 })).toEqual({ ok: false, error: "suggestion_not_found" });
      const r = await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: set.id, index: 0 });
      expect(emailSendPayload.parse((await getOwnItem(database, userId, (r as { itemId: string }).itemId))!.payload).bodyText).toBe("Fine.");
      await database.update(schema.replySuggestions).set({ suggestions: ["x.test"] }).where(eq(schema.replySuggestions.id, set.id));
      expect(await latestSuggestions(database, userId, t.id)).toBeNull();
    });

    it("approve + execute with a fake sender: the sent body is outgoingBody(payload) with the stored text", async () => {
      await storeSignatureRead(database, account, { ok: true, state: "set", text: SIG }, new Date((clock += MIN)));
      const { t, set } = await ready();
      const r = await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: set.id, index: 0 });
      const item = (await getOwnItem(database, userId, (r as { itemId: string }).itemId))!;
      const approved = await approveItem(database, {
        userId,
        itemId: item.id,
        revision: item.revision,
        contentHash: item.contentHash,
        ackThreadChange: false,
        shownThreadChangedAt: null,
        messageIdHost: HOST,
      });
      expect(approved.kind).toBe("approved");
      const claim = await claimItem(database, userId, item.id);
      const sends: string[] = [];
      const send: Sender = async (_acc, req) => {
        sends.push(req.raw);
        return { kind: "succeeded", gmailMessageId: "sent1", gmailThreadId: t.gmailThreadId } satisfies SendOutcome;
      };
      await executeClaimed({ db: database, send }, item.id, claim!.executionId);
      expect(sends).toHaveLength(1);
      const msgText = Buffer.from(sends[0]!, "base64url").toString("utf8");
      const body = Buffer.from(msgText.slice(msgText.indexOf("\r\n\r\n") + 4).replace(/\r\n/g, ""), "base64").toString("utf8");
      const payload = emailSendPayload.parse(item.payload);
      expect(payload.bodyText).toBe("Yes, Wednesday works.");
      expect(body).toBe(outgoingBody(payload).replace(/\n/g, "\r\n"));
      expect(body.startsWith("Yes, Wednesday works.")).toBe(true);
    });
  });

  describe("schema", () => {
    it("reply_suggestions_shape_chk rejects [], 4 items and a non-array; one set per thread", async () => {
      const t = await makeThread();
      const m = await makeMessage(t);
      const row = (suggestions: unknown) => ({ userId, accountId: account.id, threadId: t.id, parentMessageId: m.id, suggestions, model: "m", promptVersion: "v" });
      for (const bad of [[], ["a", "b", "c", "d"], "a", { a: 1 }, 3]) {
        await expect(database.insert(schema.replySuggestions).values(row(bad)), JSON.stringify(bad)).rejects.toMatchObject({
          cause: { message: expect.stringContaining("reply_suggestions_shape_chk") },
        });
      }
      await database.insert(schema.replySuggestions).values(row(["a"]));
      await expect(database.insert(schema.replySuggestions).values(row(["b"]))).rejects.toMatchObject({ cause: { message: expect.stringContaining("reply_suggestions_thread_uidx") } });
    });

    it("migration 0008 added the enum value and both in-flight indexes", async () => {
      const labels = await database.execute(sql`select unnest(enum_range(null::ai_purpose))::text as v`);
      expect([...labels].map((r) => (r as { v: string }).v)).toEqual(["triage", "draft", "suggest"]);
      const idx = await database.execute(sql`select indexname from pg_indexes where tablename = 'ai_calls' and indexname like 'ai_calls_%in_flight_uidx' order by indexname`);
      expect([...idx].map((r) => (r as { indexname: string }).indexname)).toEqual(["ai_calls_draft_in_flight_uidx", "ai_calls_in_flight_uidx"]);
      void and;
    });
  });
});
