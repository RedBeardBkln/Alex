import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import "./setup-env";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { deleteAccount } from "@/lib/accounts";
import type { Caps } from "@/lib/ai-ledger/config";
import { DRAFT_IN_FLIGHT_STALE_MS, emptyUsage, startAiCall, todaysUsage, type AiUsage } from "@/lib/ai-ledger/ledger";
import { DRAFT_RESERVED_COST_MICROS, SUGGEST_RESERVED_COST_MICROS } from "@/lib/ai-ledger/pricing";
import { suggestReplies } from "@/lib/ai/suggest";
import type { SuggestInput, SuggestOutcome, SuggestProvider } from "@/lib/ai/types";
import { emailSendPayload } from "@/lib/approvals/payload";
import { getOwnItem, proposeSuggestedReply } from "@/lib/approvals/service";
import { latestSuggestions } from "@/lib/quick-replies/suggestions";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// QR2 tester (2026-12-02): the click path against a regenerated set, real concurrency on separate
// pools (suggest starts, caps under parallel starts, Disconnect during the closing transaction),
// a message synced during the call, the cross-purpose stale sweep boundary and todaysUsage. Plan
// B.6 / B.11 AC 5-9, 11. Constructed data only.

const BIG: Caps = { triageCalls: 400, triageMicros: 500_000, draftCalls: 25, draftMicros: 3_000_000, suggestCalls: 50, suggestMicros: 200_000, totalMicros: 3_500_000 };
const USAGE = (): AiUsage => ({ ...emptyUsage("anthropic-haiku-suggest", "claude-haiku-5-5", 20), inputTokens: 1_500, outputTokens: 100 });
const ok = (suggestions: string[]) => (): SuggestOutcome => ({ status: "ok", suggestions, errorCode: null, usage: USAGE() });

class FakeSuggest implements SuggestProvider {
  id = "anthropic-haiku-suggest";
  calls: SuggestInput[] = [];
  constructor(
    public outcome: () => SuggestOutcome = ok(["Yes, Wednesday works.", "No, sorry."]),
    public during?: () => Promise<void>,
  ) {}
  async suggest(input: SuggestInput): Promise<SuggestOutcome> {
    this.calls.push(input);
    if (this.during) await this.during();
    return this.outcome();
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sqlState = (e: unknown): string | undefined => {
  let x = e as { code?: string; cause?: unknown } | undefined;
  for (let i = 0; i < 5 && x; i++) {
    if (typeof x.code === "string" && /^[0-9A-Z]{5}$/.test(x.code)) return x.code;
    x = x.cause as typeof x;
  }
  return undefined;
};

describe.skipIf(!testDbUrl)("QR2 tester: click path, races, sweep (Postgres)", () => {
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

  async function makeThread() {
    gid += 1;
    const [t] = await database
      .insert(schema.mailThreads)
      .values({ userId, accountId: account.id, gmailThreadId: `tt${gid}`, subject: "Lunch", lastMessageAt: new Date(clock), messageCount: 1, inInbox: true, hasUnread: false })
      .returning();
    return t!;
  }
  async function makeMessage(thread: typeof schema.mailThreads.$inferSelect, over: Partial<typeof schema.mailMessages.$inferInsert> = {}) {
    gid += 1;
    clock += 1_000;
    const [m] = await database
      .insert(schema.mailMessages)
      .values({
        userId,
        accountId: thread.accountId,
        threadId: thread.id,
        gmailMessageId: `tm${gid}`,
        gmailThreadId: thread.gmailThreadId,
        internalDate: new Date(clock),
        labelIds: ["INBOX"],
        isSent: false,
        subject: thread.subject,
        fromHeader: "Alice <alice@example.org>",
        toHeader: "work@example.com",
        dateHeader: "Mon, 30 Nov 2026 12:00:00 +0000",
        rfc822MessageId: `<t${gid}@example.org>`,
        headers: [],
        bodyText: "Are you free on Wednesday?",
        ...over,
      })
      .returning();
    return m!;
  }
  const now = () => new Date(clock);
  const deps = (provider: SuggestProvider, db: Database = database, caps: Caps = BIG) => ({ db, provider, now, caps });
  const items = () => database.select().from(schema.approvalItems);
  const calls = () => database.select().from(schema.aiCalls).where(eq(schema.aiCalls.userId, userId)).orderBy(asc(schema.aiCalls.createdAt));

  describe("the click uses the set the owner saw", () => {
    it("a form rendered before 'Suggest again' can't save a text from the new set (stale form)", async () => {
      // DEFECT (tester): the upsert keeps the row id, so the old form's (suggestionId, index) points
      // into the new set and saves a reply the owner never saw on that page.
      const t = await makeThread();
      await makeMessage(t);
      await suggestReplies(deps(new FakeSuggest(ok(["Yes, Wednesday works.", "No, sorry."]))), { userId, threadId: t.id });
      const shown = (await latestSuggestions(database, userId, t.id))!;
      expect(shown.suggestions[0]).toBe("Yes, Wednesday works.");
      // Another tab (or the same page before reload) asks again; no new message arrives.
      clock += 1_000;
      expect((await suggestReplies(deps(new FakeSuggest(ok(["I can't make it, sorry.", "Which time?"]))), { userId, threadId: t.id })).ok).toBe(true);
      // The owner clicks "Use this reply" under "Yes, Wednesday works." on the old page.
      const r = await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: shown.id, index: 0 });
      if (r.ok) {
        const body = emailSendPayload.parse((await getOwnItem(database, userId, r.itemId))!.payload).bodyText;
        expect(body, "the saved reply must be the text the owner clicked").toBe("Yes, Wednesday works.");
      } else {
        expect(["suggestion_not_found", "suggestion_stale"]).toContain(r.error);
        expect(await items()).toEqual([]);
      }
    });

    it("a message synced during the call: the set is stored for the old parent, hidden as outdated, and the click is stale", async () => {
      const t = await makeThread();
      const m1 = await makeMessage(t);
      const p = new FakeSuggest(undefined, async () => {
        await makeMessage(t, { bodyText: "Actually, Thursday?" });
      });
      expect(await suggestReplies(deps(p), { userId, threadId: t.id })).toEqual({ ok: true, count: 2 });
      const set = (await latestSuggestions(database, userId, t.id))!;
      expect(set.parentMessageId).toBe(m1.id);
      expect(await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: set.id, index: 0 })).toEqual({ ok: false, error: "suggestion_stale" });
      expect(await items()).toEqual([]);
    });

    it("the thread deleted before the click: suggestion_not_found, no item, no 23503", async () => {
      const t = await makeThread();
      await makeMessage(t);
      await suggestReplies(deps(new FakeSuggest()), { userId, threadId: t.id });
      const set = (await latestSuggestions(database, userId, t.id))!;
      await database.delete(schema.mailThreads).where(eq(schema.mailThreads.id, t.id));
      expect(await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: set.id, index: 0 })).toEqual({ ok: false, error: "suggestion_not_found" });
      expect(await items()).toEqual([]);
    });

    it("an owner_sent newest message: the click answers it with the Reply defaults, still pending", async () => {
      const t = await makeThread();
      await makeMessage(t);
      await makeMessage(t, { isSent: true, labelIds: ["SENT"], fromHeader: "Me <work@example.com>", toHeader: "Alice <alice@example.org>", bodyText: "Shall we?" });
      await suggestReplies(deps(new FakeSuggest(ok(["Just checking in on this."]))), { userId, threadId: t.id });
      const set = (await latestSuggestions(database, userId, t.id))!;
      const r = await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: set.id, index: 0 });
      expect(r.ok).toBe(true);
      const item = (await getOwnItem(database, userId, (r as { itemId: string }).itemId))!;
      expect(item).toMatchObject({ status: "pending", source: "ai", origin: "ai_suggestion" });
      expect(emailSendPayload.parse(item.payload).to).toEqual(["alice@example.org"]);
    });
  });

  describe("round 2 (D1 fix: a fresh id on regeneration)", () => {
    const bodyOf = async (itemId: string) => emailSendPayload.parse((await getOwnItem(database, userId, itemId))!.payload).bodyText;

    it("old form gone, new form saves the new text; failed and no-usable regenerations keep the id and the text", async () => {
      const t = await makeThread();
      await makeMessage(t);
      await suggestReplies(deps(new FakeSuggest(ok(["Yes, Wednesday works.", "No, sorry."]))), { userId, threadId: t.id });
      const first = (await latestSuggestions(database, userId, t.id))!;
      // A failed request and a no-usable answer leave the row (and so the old forms) alone.
      clock += 1_000;
      const fail = new FakeSuggest((): SuggestOutcome => ({ status: "error", suggestions: null, errorCode: "provider_error", usage: USAGE() }));
      expect((await suggestReplies(deps(fail), { userId, threadId: t.id })).ok).toBe(false);
      clock += 1_000;
      expect(await suggestReplies(deps(new FakeSuggest(ok(["see evil.example", "call 555 123 4567"]))), { userId, threadId: t.id })).toEqual({ ok: false, code: "no_usable" });
      const same = (await latestSuggestions(database, userId, t.id))!;
      expect(same).toMatchObject({ id: first.id, suggestions: ["Yes, Wednesday works.", "No, sorry."] });
      const r0 = await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: first.id, index: 1 });
      expect(r0.ok).toBe(true);
      expect(await bodyOf((r0 as { itemId: string }).itemId)).toBe("No, sorry.");
      // A successful regeneration: fresh id, old forms get suggestion_not_found for every index.
      clock += 1_000;
      expect((await suggestReplies(deps(new FakeSuggest(ok(["I can't make it, sorry.", "Which time?", "Let me check."]))), { userId, threadId: t.id })).ok).toBe(true);
      const second = (await latestSuggestions(database, userId, t.id))!;
      expect(second.id).not.toBe(first.id);
      for (const index of [0, 1, 2]) {
        expect(await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: first.id, index })).toEqual({ ok: false, error: "suggestion_not_found" });
      }
      expect(await database.select().from(schema.replySuggestions).where(eq(schema.replySuggestions.threadId, t.id))).toHaveLength(1);
      // The new page's forms work and save the clicked text.
      const r2 = await proposeSuggestedReply(database, { userId, threadId: t.id, suggestionId: second.id, index: 2 });
      expect(r2.ok).toBe(true);
      expect(await bodyOf((r2 as { itemId: string }).itemId)).toBe("Let me check.");
      expect((await getOwnItem(database, userId, (r2 as { itemId: string }).itemId))!).toMatchObject({ status: "pending", source: "ai", origin: "ai_suggestion" });
      // The set id isn't written anywhere else (audit details hold no set id from the click).
      const audits = await database.select().from(schema.auditLog);
      expect(JSON.stringify(audits)).not.toContain(first.id);
    });

    it("a regenerated row still cascades with its parent message, its thread and its account", async () => {
      const t1 = await makeThread();
      const m1 = await makeMessage(t1);
      const t2 = await makeThread();
      await makeMessage(t2);
      for (const t of [t1, t2]) {
        await suggestReplies(deps(new FakeSuggest(ok(["One."]))), { userId, threadId: t.id });
        clock += 1_000;
        await suggestReplies(deps(new FakeSuggest(ok(["Two."]))), { userId, threadId: t.id });
        clock += 1_000;
      }
      const rows = () => database.select().from(schema.replySuggestions);
      expect((await rows()).map((r) => r.suggestions).sort()).toEqual([["Two."], ["Two."]]);
      await database.delete(schema.mailMessages).where(eq(schema.mailMessages.id, m1.id));
      expect((await rows()).map((r) => r.threadId)).toEqual([t2.id]);
      await deleteAccount(database, userId, account.id);
      expect(await rows()).toEqual([]);
    });
  });

  describe("real concurrency (separate pool, max 12)", () => {
    it("8 parallel 'Suggest replies' on one thread: exactly one provider call; the rest in_flight", async () => {
      const t = await makeThread();
      await makeMessage(t);
      const pool = postgres(testDbUrl!, { max: 12, onnotice: () => {} });
      try {
        const other = drizzle(pool, { schema }) as unknown as Database;
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const p = new FakeSuggest(undefined, () => gate);
        const runs = Array.from({ length: 8 }, (_, i) => sleep(i % 3).then(() => suggestReplies(deps(p, other), { userId, threadId: t.id })));
        await sleep(300);
        release();
        const results = await Promise.all(runs);
        expect(p.calls).toHaveLength(1);
        expect(results.filter((r) => r.ok)).toHaveLength(1);
        expect(results.filter((r) => !r.ok).map((r) => (r as { code: string }).code)).toEqual(Array(7).fill("in_flight"));
      } finally {
        await pool.end();
      }
    });

    it("parallel starts on 6 threads with suggestCalls 2: exactly 2 calls (pending rows count as calls under the user lock)", async () => {
      const threads = [];
      for (let i = 0; i < 6; i++) {
        const t = await makeThread();
        await makeMessage(t);
        threads.push(t);
      }
      const pool = postgres(testDbUrl!, { max: 12, onnotice: () => {} });
      try {
        const other = drizzle(pool, { schema }) as unknown as Database;
        const results = await Promise.all(
          threads.map((t) => startAiCall(other, { purpose: "suggest", userId, accountId: account.id, threadId: t.id, provider: "p", model: "m", now: now(), caps: { ...BIG, suggestCalls: 2 } })),
        );
        expect(results.filter((r) => r.kind === "started")).toHaveLength(2);
        expect(results.filter((r) => r.kind === "capped")).toHaveLength(4);
      } finally {
        await pool.end();
      }
    });

    it("the dollar cap counts parallel pending suggest rows at the suggest reserve", async () => {
      const threads = [];
      for (let i = 0; i < 5; i++) threads.push(await makeThread());
      const pool = postgres(testDbUrl!, { max: 12, onnotice: () => {} });
      try {
        const other = drizzle(pool, { schema }) as unknown as Database;
        const caps = { ...BIG, suggestMicros: 3 * SUGGEST_RESERVED_COST_MICROS };
        const results = await Promise.all(threads.map((t) => startAiCall(other, { purpose: "suggest", userId, accountId: account.id, threadId: t.id, provider: "p", model: "m", now: now(), caps })));
        expect(results.filter((r) => r.kind === "started")).toHaveLength(3);
        expect(results.filter((r) => r.kind === "capped").map((r) => (r as { cap: string }).cap)).toEqual(["usd", "usd"]);
      } finally {
        await pool.end();
      }
      expect((await todaysUsage(database, userId, now())).suggest).toEqual({ calls: 3, micros: 3 * SUGGEST_RESERVED_COST_MICROS });
    });

    it("Disconnect racing the closing transaction (staggered rounds): never 23503; finished row has a null account or a stored set", async () => {
      const pool = postgres(testDbUrl!, { max: 12, onnotice: () => {} });
      const tally: Record<string, number> = {};
      const bump = (k: string) => (tally[k] = (tally[k] ?? 0) + 1);
      try {
        const other = drizzle(pool, { schema }) as unknown as Database;
        for (let round = 0; round < 12; round++) {
          await database.delete(schema.users);
          userId = (await makeUser(database)).id;
          account = await makeGoogleAccount(database, userId, { email: "work@example.com", label: "business" });
          const t = await makeThread();
          await makeMessage(t);
          const p = new FakeSuggest();
          const [r, d] = await Promise.allSettled([
            suggestReplies(deps(p, other), { userId, threadId: t.id }),
            sleep(round * 8).then(() => deleteAccount(other, userId, account.id)),
          ]);
          for (const x of [r, d]) if (x.status === "rejected") bump(`rejected:${sqlState(x.reason) ?? "other"}`);
          if (r.status === "fulfilled") bump(r.value.ok ? "ok" : r.value.code);
          // Invariants: no set outlives its account; no call row is left pending.
          expect(await database.select().from(schema.replySuggestions)).toEqual([]);
          const rows = await calls();
          for (const row of rows) expect(row.status, JSON.stringify(tally)).not.toBe("pending");
        }
      } finally {
        await pool.end();
      }
      expect(tally["rejected:23503"] ?? 0, JSON.stringify(tally)).toBe(0);
      if (process.env.TESTER_SCRATCH) {
        const fs = await import("node:fs");
        fs.appendFileSync(process.env.TESTER_SCRATCH, `qr2-disconnect-race ${JSON.stringify(tally)}\n`);
      }
    });
  });

  describe("cross-purpose stale sweep and todaysUsage", () => {
    it("a suggest row pending exactly 3 min is kept; 3 min + 1 ms is swept at the suggest reserve by a draft start elsewhere", async () => {
      const t1 = await makeThread();
      const t2 = await makeThread();
      const t3 = await makeThread();
      const at = (ms: number) => new Date(clock - ms);
      await database.insert(schema.aiCalls).values([
        { userId, accountId: account.id, threadId: t1.id, purpose: "suggest", provider: "p", model: "m", status: "pending", createdAt: at(DRAFT_IN_FLIGHT_STALE_MS) },
        { userId, accountId: account.id, threadId: t2.id, purpose: "suggest", provider: "p", model: "m", status: "pending", createdAt: at(DRAFT_IN_FLIGHT_STALE_MS + 1) },
      ]);
      const r = await startAiCall(database, { purpose: "draft", userId, accountId: account.id, threadId: t3.id, provider: "p", model: "m", now: now(), caps: BIG });
      expect(r.kind).toBe("started");
      const rows = await calls();
      const byThread = (id: string) => rows.find((x) => x.threadId === id)!;
      expect(byThread(t1.id)).toMatchObject({ status: "pending" });
      expect(byThread(t2.id)).toMatchObject({ status: "error", errorCode: "abandoned", costUsdMicros: SUGGEST_RESERVED_COST_MICROS });
      const u = await todaysUsage(database, userId, now());
      expect(u.suggest).toEqual({ calls: 2, micros: 2 * SUGGEST_RESERVED_COST_MICROS });
      expect(u.draft).toEqual({ calls: 1, micros: DRAFT_RESERVED_COST_MICROS });
      expect(u.totalMicros).toBe(2 * SUGGEST_RESERVED_COST_MICROS + DRAFT_RESERVED_COST_MICROS);
    });

    it("suggest calls from before today's UTC midnight don't count; a pending suggest row never counts at the draft reserve", async () => {
      const t = await makeThread();
      const midnight = Date.UTC(new Date(clock).getUTCFullYear(), new Date(clock).getUTCMonth(), new Date(clock).getUTCDate());
      await database.insert(schema.aiCalls).values([
        { userId, purpose: "suggest", provider: "p", model: "m", status: "ok", costUsdMicros: 999, createdAt: new Date(midnight - 1) },
        { userId, purpose: "suggest", provider: "p", model: "m", status: "ok", costUsdMicros: 5, createdAt: new Date(midnight) },
        { userId, threadId: t.id, purpose: "suggest", provider: "p", model: "m", status: "pending", createdAt: new Date(midnight + 1) },
      ]);
      const u = await todaysUsage(database, userId, new Date(midnight + 2));
      expect(u.suggest).toEqual({ calls: 2, micros: 5 + SUGGEST_RESERVED_COST_MICROS });
      expect(u.draft).toEqual({ calls: 0, micros: 0 });
    });
  });

  it("ai_calls and audit_log never hold suggestion text, on success, failure, stale and Disconnect", async () => {
    const MARK = "TESTER-QR2-MARK-7c2f";
    const t = await makeThread();
    const m = await makeMessage(t);
    await suggestReplies(deps(new FakeSuggest(ok([`Sure ${MARK}.`]))), { userId, threadId: t.id });
    await suggestReplies(deps(new FakeSuggest(ok([`See ${MARK}.example`]))), { userId, threadId: t.id });
    await suggestReplies(
      deps(
        new FakeSuggest(ok([`Ok ${MARK}.`]), async () => {
          await database.delete(schema.mailMessages).where(eq(schema.mailMessages.id, m.id));
        }),
      ),
      { userId, threadId: t.id },
    );
    const dump = JSON.stringify(await database.select().from(schema.auditLog)) + JSON.stringify(await calls());
    expect(dump).not.toContain(MARK);
  });
});
