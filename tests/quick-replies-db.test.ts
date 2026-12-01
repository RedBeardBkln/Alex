import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import "./setup-env";
import { and, asc, eq, like } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { deleteAccount } from "@/lib/accounts";
import type { Caps } from "@/lib/ai-ledger/config";
import { emptyUsage, type AiUsage } from "@/lib/ai-ledger/ledger";
import { draftReply } from "@/lib/ai/draft";
import type { DraftInput, DraftOutcome, DraftProvider } from "@/lib/ai/types";
import { executeClaimed, type Sender } from "@/lib/approvals/execute";
import { contentHash, emailSendPayload, outgoingBody } from "@/lib/approvals/payload";
import { claimItem, editItem, getOwnItem, listItems, proposeAiReply, proposeReply, proposeTemplateReply, replyContext, threadIsOwn } from "@/lib/approvals/service";
import type { SendOutcome } from "@/lib/gmail/send";
import { getThreadView } from "@/lib/gmail/store";
import {
  createTemplate,
  deleteTemplate,
  getTemplate,
  listTemplates,
  moveTemplate,
  TEMPLATE_LIMIT,
  updateTemplate,
} from "@/lib/quick-replies/templates";
import { quickReplyParentId } from "@/lib/quick-replies/view";
import { storeSignatureRead } from "@/lib/signatures/refresh";
import { approveItem } from "./helpers/approve";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// Quick replies QR1 (coder), plan A.8 "DB": templates (CRUD, order, limit under a race, isolation,
// Disconnect, content-free audit), the template click (proposeTemplateReply), origin and its CHECK,
// and approve + execute with a fake sender. Constructed data only (example.com/.org addresses).

const HOST = "alex.example.com";
const MIN = 60_000;
const SIG = "Jane Doe\nExample Co";
const MARK = "QR-BODY-MARKER-4b2e";
const BIG_CAPS: Caps = { triageCalls: 400, triageMicros: 500_000, draftCalls: 25, draftMicros: 3_000_000, totalMicros: 3_500_000 };
const OPUS_USAGE = (): AiUsage => ({ ...emptyUsage("anthropic-opus", "claude-opus-5-5", 30), inputTokens: 8_000, outputTokens: 3_000, thinkingTokens: 1_000, requestId: "req_q" });

class FakeDraft implements DraftProvider {
  id = "anthropic-opus";
  async draft(_input: DraftInput): Promise<DraftOutcome> {
    return { status: "ok", body: "Thanks, Wednesday works.", notes: "", errorCode: null, usage: OPUS_USAGE() };
  }
}

describe.skipIf(!testDbUrl)("quick replies (Postgres)", () => {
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
    clock = Date.UTC(2026, 10, 30, 12);
  });

  async function makeThread(acc: ConnectedAccount = account, uid = userId, subject = "Lunch") {
    gid += 1;
    const [t] = await database
      .insert(schema.mailThreads)
      .values({ userId: uid, accountId: acc.id, gmailThreadId: `gt${gid}`, subject, lastMessageAt: new Date(clock), messageCount: 1, inInbox: true, hasUnread: false })
      .returning();
    return t!;
  }
  async function makeMessage(
    thread: typeof schema.mailThreads.$inferSelect,
    over: Partial<typeof schema.mailMessages.$inferInsert> = {},
  ) {
    gid += 1;
    const [m] = await database
      .insert(schema.mailMessages)
      .values({
        userId: thread.userId,
        accountId: thread.accountId,
        threadId: thread.id,
        gmailMessageId: `gm${gid}`,
        gmailThreadId: thread.gmailThreadId,
        internalDate: new Date(clock),
        labelIds: ["INBOX"],
        isSent: false,
        subject: thread.subject,
        fromHeader: "Alice <alice@example.org>",
        toHeader: "work@example.com",
        dateHeader: "Mon, 30 Nov 2026 12:00:00 +0000",
        rfc822MessageId: `<m${gid}@example.org>`,
        headers: [],
        bodyText: "Are you free on Wednesday?",
        ...over,
      })
      .returning();
    return m!;
  }
  const add = async (title: string, body = `${title} body`) => {
    const r = await createTemplate(database, userId, { title, body });
    if (!r.ok) throw new Error(r.error);
    return r.templateId;
  };
  const titles = async (uid = userId) => (await listTemplates(database, uid)).map((t) => t.title);
  const qrAudits = async () =>
    (await database.select().from(schema.auditLog).where(like(schema.auditLog.action, "quick_reply.%")).orderBy(asc(schema.auditLog.createdAt), asc(schema.auditLog.id))).map((a) => ({
      action: a.action,
      userId: a.userId,
      accountId: a.accountId,
      detail: a.detail,
    }));
  const items = () => database.select().from(schema.approvalItems).where(eq(schema.approvalItems.userId, userId));
  const proposedAudit = async (itemId: string) =>
    (await database.select().from(schema.auditLog).where(eq(schema.auditLog.action, "approval.proposed"))).filter((a) => (a.detail as { itemId?: string }).itemId === itemId).map((a) => a.detail);
  const click = async (threadId: string, parentMessageId: string, templateId: string) => {
    const r = await proposeTemplateReply(database, { userId, threadId, parentMessageId, templateId });
    if (!r.ok) throw new Error(r.error);
    return (await getOwnItem(database, userId, r.itemId))!;
  };
  const setSig = (text: string | null) =>
    storeSignatureRead(database, account, text === null ? { ok: true, state: "none", text: null } : { ok: true, state: "set", text }, new Date((clock += MIN)));

  describe("templates", () => {
    it("create and list in order; update changed vs unchanged; delete; audit rows are content-free", async () => {
      const a = await add("First", `First ${MARK}`);
      const b = await add("Second", `Second ${MARK}`);
      expect(await titles()).toEqual(["First", "Second"]);
      expect((await listTemplates(database, userId)).map((t) => t.position)).toEqual([0, 1]);
      expect(await getTemplate(database, userId, a)).toMatchObject({ id: a, title: "First", body: `First ${MARK}` });

      expect(await updateTemplate(database, userId, a, { title: "First", body: `First ${MARK}` })).toEqual({ ok: true, changed: false });
      expect(await updateTemplate(database, userId, a, { title: "First!", body: `First ${MARK}` })).toEqual({ ok: true, changed: true });
      expect(await updateTemplate(database, userId, a, { title: "First!", body: "Changed" })).toEqual({ ok: true, changed: true });
      expect(await getTemplate(database, userId, a)).toMatchObject({ title: "First!", body: "Changed" });

      expect(await deleteTemplate(database, userId, b)).toEqual({ ok: true });
      expect(await deleteTemplate(database, userId, b)).toEqual({ ok: false, error: "not_found" });
      expect(await titles()).toEqual(["First!"]);

      expect(await qrAudits()).toEqual([
        { action: "quick_reply.template_created", userId, accountId: null, detail: { templateId: a } },
        { action: "quick_reply.template_created", userId, accountId: null, detail: { templateId: b } },
        { action: "quick_reply.template_updated", userId, accountId: null, detail: { templateId: a } },
        { action: "quick_reply.template_updated", userId, accountId: null, detail: { templateId: a } },
        { action: "quick_reply.template_deleted", userId, accountId: null, detail: { templateId: b } },
      ]);
      const all = JSON.stringify(await database.select().from(schema.auditLog));
      for (const s of [MARK, "First", "Second", "Changed"]) expect(all).not.toContain(s);
    });

    it("move up/down, including the edges (no-op, no audit), and after a delete leaves a gap", async () => {
      const [a, b, c] = [await add("A"), await add("B"), await add("C")];
      expect(await moveTemplate(database, userId, a, "up")).toEqual({ ok: true, moved: false });
      expect(await moveTemplate(database, userId, c, "down")).toEqual({ ok: true, moved: false });
      expect(await moveTemplate(database, userId, c, "up")).toEqual({ ok: true, moved: true });
      expect(await titles()).toEqual(["A", "C", "B"]);
      expect(await moveTemplate(database, userId, a, "down")).toEqual({ ok: true, moved: true });
      expect(await titles()).toEqual(["C", "A", "B"]);
      await deleteTemplate(database, userId, a);
      expect(await moveTemplate(database, userId, b, "up")).toEqual({ ok: true, moved: true });
      expect(await titles()).toEqual(["B", "C"]);
      // Equal positions (not produced by the app) still move.
      await database.update(schema.replyTemplates).set({ position: 5 }).where(eq(schema.replyTemplates.userId, userId));
      const order = await titles();
      expect(await moveTemplate(database, userId, (await listTemplates(database, userId))[1]!.id, "up")).toEqual({ ok: true, moved: true });
      expect(await titles()).toEqual([order[1], order[0]]);
      // A new template goes after the highest position.
      await add("D");
      expect((await titles()).at(-1)).toBe("D");
      const reorders = (await qrAudits()).filter((x) => x.action === "quick_reply.templates_reordered");
      expect(reorders).toHaveLength(4);
      for (const r of reorders) expect(r).toEqual({ action: "quick_reply.templates_reordered", userId, accountId: null, detail: {} });
    });

    it("the 21st create is refused (no row, no audit)", async () => {
      for (let i = 0; i < TEMPLATE_LIMIT; i++) await add(`T${i}`);
      expect(await createTemplate(database, userId, { title: "One more", body: "x" })).toEqual({ ok: false, error: "limit_reached" });
      expect(await titles()).toHaveLength(20);
      expect((await qrAudits()).filter((x) => x.action === "quick_reply.template_created")).toHaveLength(20);
      expect(await listTemplates(database, userId)).toHaveLength(20);
    });

    it("two concurrent creates at 19 give exactly 20 (separate pool)", async () => {
      for (let i = 0; i < TEMPLATE_LIMIT - 1; i++) await add(`T${i}`);
      const pool = postgres(testDbUrl!, { max: 4, onnotice: () => {} });
      try {
        const other = drizzle(pool, { schema }) as unknown as Database;
        const results = await Promise.all([
          createTemplate(other, userId, { title: "Race A", body: "a" }),
          createTemplate(other, userId, { title: "Race B", body: "b" }),
        ]);
        expect(results.filter((r) => r.ok)).toHaveLength(1);
        expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, error: "limit_reached" }]);
      } finally {
        await pool.end();
      }
      const rows = await database.select().from(schema.replyTemplates).where(eq(schema.replyTemplates.userId, userId));
      expect(rows).toHaveLength(20);
      expect(new Set(rows.map((r) => r.position)).size).toBe(20);
    });

    it("another user's template: not_found on update, delete, move and click; lists are per user", async () => {
      const mine = await add("Mine");
      const other = await makeUser(database, "other@example.com");
      const r = await createTemplate(database, other.id, { title: "Theirs", body: "x" });
      const theirs = (r as { templateId: string }).templateId;
      expect(await titles()).toEqual(["Mine"]);
      expect(await titles(other.id)).toEqual(["Theirs"]);
      expect(await getTemplate(database, userId, theirs)).toBeNull();
      expect(await updateTemplate(database, userId, theirs, { title: "Hacked", body: "x" })).toEqual({ ok: false, error: "not_found" });
      expect(await deleteTemplate(database, userId, theirs)).toEqual({ ok: false, error: "not_found" });
      expect(await moveTemplate(database, userId, theirs, "up")).toEqual({ ok: false, error: "not_found" });
      const t = await makeThread();
      const m = await makeMessage(t);
      expect(await proposeTemplateReply(database, { userId, threadId: t.id, parentMessageId: m.id, templateId: theirs })).toEqual({ ok: false, error: "template_not_found" });
      expect(await getTemplate(database, other.id, theirs)).toMatchObject({ title: "Theirs" });
      expect(await getTemplate(database, userId, mine)).toMatchObject({ title: "Mine" });
      expect(await items()).toEqual([]);
    });

    it("a Disconnect leaves the templates (and their audit rows) intact", async () => {
      await add("Stays");
      const t = await makeThread();
      await makeMessage(t);
      await deleteAccount(database, userId, account.id, { attempts: 1 });
      expect(await titles()).toEqual(["Stays"]);
      expect(await qrAudits()).toHaveLength(1);
    });

    it("the length and position CHECKs back the code's limits", async () => {
      const bad: (typeof schema.replyTemplates.$inferInsert)[] = [
        { userId, title: "", body: "x", position: 0 },
        { userId, title: "a".repeat(61), body: "x", position: 0 },
        { userId, title: "t", body: "", position: 0 },
        { userId, title: "t", body: "a".repeat(2_001), position: 0 },
        { userId, title: "t", body: "x", position: -1 },
      ];
      for (const v of bad) {
        const err = await database.insert(schema.replyTemplates).values(v).then(() => null, (e: unknown) => e as { cause?: { message?: string } });
        expect(err?.cause?.message ?? "", JSON.stringify(v).slice(0, 60)).toMatch(/reply_templates_(title_len|body_len|position)_chk/);
      }
      // Code points, not UTF-16 units: 60 astral characters pass the DB check.
      await database.insert(schema.replyTemplates).values({ userId, title: String.fromCodePoint(0x1f600).repeat(60), body: "x", position: 0 });
    });
  });

  describe("template click (proposeTemplateReply)", () => {
    it("one pending owner item: origin template, the thread's account, Reply default, Re: subject, the stored body, the quote, threading, the signature and a valid hash", async () => {
      await setSig(SIG);
      const tpl = await add("No thanks", `Not interested, but thank you anyway. ${MARK}`);
      const t = await makeThread();
      const m = await makeMessage(t, { ccHeader: "carol@example.org", references: "<r0@example.org>" });
      const item = await click(t.id, m.id, tpl);
      expect(await items()).toHaveLength(1);
      expect(item).toMatchObject({ kind: "email.send", status: "pending", source: "owner", origin: "template", accountId: account.id, threadId: t.id, parentMessageId: m.id, threadChangedAt: null, revision: 1 });
      const p = emailSendPayload.parse(item.payload);
      expect(p.to).toEqual(["alice@example.org"]);
      expect(p.cc).toEqual([]);
      expect(p.subject).toBe("Re: Lunch");
      expect(p.bodyText).toBe(`Not interested, but thank you anyway. ${MARK}`);
      expect(p.quote?.included).toBe(true);
      expect(p.quote?.text).toContain("> Are you free on Wednesday?");
      expect(p.threading).toMatchObject({ gmailThreadId: t.gmailThreadId, inReplyTo: m.rfc822MessageId });
      expect(p.replyToNotice).toBe(false);
      expect(p.signature).toEqual({ text: SIG });
      expect(item.contentHash).toBe(contentHash("email.send", account.id, p));
      expect(outgoingBody(p)).toBe(`${p.bodyText}\n\n${SIG}\n\n${p.quote!.text}`);
      expect(await proposedAudit(item.id)).toEqual([{ itemId: item.id, kind: "email.send", source: "owner", recipients: 1, signature: true, origin: "template" }]);
      const auditText = JSON.stringify(await database.select().from(schema.auditLog));
      expect(auditText).not.toContain(MARK);
      expect(auditText).not.toContain("alice@example.org");
    });

    it("Reply-To wins (with the notice); no signature gives a null snapshot; a parent without text gives no quote", async () => {
      await setSig(null);
      const tpl = await add("Ok");
      const t = await makeThread();
      const m = await makeMessage(t, { replyToHeader: "Desk <desk@example.org>", bodyText: null, renderedText: null });
      const item = await click(t.id, m.id, tpl);
      const p = emailSendPayload.parse(item.payload);
      expect(p.to).toEqual(["desk@example.org"]);
      expect(p.replyToNotice).toBe(true);
      expect(p.signature).toBeNull();
      expect(p.quote).toBeNull();
      expect(outgoingBody(p)).toBe("Ok body");
      expect(await proposedAudit(item.id)).toEqual([{ itemId: item.id, kind: "email.send", source: "owner", recipients: 1, signature: false, origin: "template" }]);
    });

    it("the page's parentMessageId is replyContext's default parent: equal internal_date ties and a newer message in Trash", async () => {
      const t = await makeThread();
      const a = await makeMessage(t, { gmailMessageId: "tie-a" });
      const b = await makeMessage(t, { gmailMessageId: "tie-b" });
      clock += MIN;
      await makeMessage(t, { labelIds: ["TRASH"] });
      clock += MIN;
      await makeMessage(t, { labelIds: ["SPAM"] });
      const view = (await getThreadView(database, userId, t.id))!;
      const visible = view.messages.filter((m) => !m.labelIds.includes("TRASH") && !m.labelIds.includes("SPAM"));
      const pageParent = quickReplyParentId(visible);
      const ctx = (await replyContext(database, userId, t.id))!;
      expect(pageParent).toBe(ctx.parent.id);
      expect([a.id, b.id]).toContain(pageParent);
      expect(pageParent).toBe([a.id, b.id].sort().at(-1));
    });

    it("a Trash/Spam-only thread has no parent for the block", async () => {
      const t = await makeThread();
      await makeMessage(t, { labelIds: ["TRASH"] });
      const view = (await getThreadView(database, userId, t.id))!;
      expect(quickReplyParentId(view.messages.filter((m) => !m.labelIds.includes("TRASH") && !m.labelIds.includes("SPAM")))).toBeNull();
    });

    it("a newer message stored before the click raises the Q6 flag", async () => {
      const tpl = await add("Ok");
      const t = await makeThread();
      const shown = await makeMessage(t);
      clock += MIN;
      await makeMessage(t, { bodyText: "Actually, Thursday?" });
      const item = await click(t.id, shown.id, tpl);
      expect(item.parentMessageId).toBe(shown.id);
      expect(item.threadChangedAt).not.toBeNull();
    });

    it("parent = the owner's own sent message: To is its original recipients (Q-B)", async () => {
      const tpl = await add("Following up");
      const t = await makeThread();
      await makeMessage(t);
      clock += MIN;
      const sent = await makeMessage(t, { isSent: true, labelIds: ["SENT"], fromHeader: "Me <work@example.com>", toHeader: "Alice <alice@example.org>, Bob <bob@example.org>" });
      const item = await click(t.id, sent.id, tpl);
      expect(emailSendPayload.parse(item.payload).to).toEqual(["alice@example.org", "bob@example.org"]);
    });

    it("an unreadable sender gives no_recipients and saves nothing", async () => {
      const tpl = await add("Ok");
      const t = await makeThread();
      const m = await makeMessage(t, { fromHeader: "undisclosed-recipients:;" });
      expect(await proposeTemplateReply(database, { userId, threadId: t.id, parentMessageId: m.id, templateId: tpl })).toEqual({ ok: false, error: "no_recipients" });
      expect(await items()).toEqual([]);
    });

    it("thread or account deleted before the click: not_found (no FK or deadlock error), nothing saved; threadIsOwn tells them apart", async () => {
      const tpl = await add("Ok");
      const t = await makeThread();
      const m = await makeMessage(t);
      expect(await threadIsOwn(database, userId, t.id)).toBe(true);
      // A parent id from another thread: not_found, but the thread is still the user's (the "stale" case).
      const t2 = await makeThread();
      const m2 = await makeMessage(t2);
      expect(await proposeTemplateReply(database, { userId, threadId: t.id, parentMessageId: m2.id, templateId: tpl })).toEqual({ ok: false, error: "not_found" });
      expect(await threadIsOwn(database, userId, t.id)).toBe(true);
      await database.delete(schema.mailThreads).where(eq(schema.mailThreads.id, t.id));
      expect(await proposeTemplateReply(database, { userId, threadId: t.id, parentMessageId: m.id, templateId: tpl })).toEqual({ ok: false, error: "not_found" });
      expect(await threadIsOwn(database, userId, t.id)).toBe(false);
      await deleteAccount(database, userId, account.id, { attempts: 1 });
      expect(await proposeTemplateReply(database, { userId, threadId: t2.id, parentMessageId: m2.id, templateId: tpl })).toEqual({ ok: false, error: "not_found" });
      expect(await threadIsOwn(database, userId, t2.id)).toBe(false);
      expect(await items()).toEqual([]);
      // Another user's thread isn't "own".
      const other = await makeUser(database, "other@example.com");
      const otherAcc = await makeGoogleAccount(database, other.id);
      const ot = await makeThread(otherAcc, other.id);
      expect(await threadIsOwn(database, userId, ot.id)).toBe(false);
    });

    it("an Edit keeps origin; listItems carries it", async () => {
      const tpl = await add("Ok");
      const t = await makeThread();
      const m = await makeMessage(t);
      const item = await click(t.id, m.id, tpl);
      const r = await editItem(database, { userId, itemId: item.id, revision: 1, to: "alice@example.org", cc: "", subject: "Re: Lunch", bodyText: "Edited", includeQuote: true });
      expect(r).toEqual({ ok: true, revision: 2 });
      expect((await getOwnItem(database, userId, item.id))!.origin).toBe("template");
      expect((await listItems(database, userId, "pending")).map((x) => [x.id, x.origin])).toEqual([[item.id, "template"]]);
    });

    it("approve + execute with a fake sender: the sent body is outgoingBody(payload)", async () => {
      await setSig(SIG);
      const tpl = await add("Ok", "Not interested, but thank you anyway.");
      const t = await makeThread();
      const m = await makeMessage(t);
      const item = await click(t.id, m.id, tpl);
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
      expect(claim).not.toBeNull();
      const sends: string[] = [];
      const send: Sender = async (_acc, req) => {
        sends.push(req.raw);
        return { kind: "succeeded", gmailMessageId: "sent1", gmailThreadId: t.gmailThreadId } satisfies SendOutcome;
      };
      await executeClaimed({ db: database, send }, item.id, claim!.executionId);
      expect(sends).toHaveLength(1);
      const msgText = Buffer.from(sends[0]!, "base64url").toString("utf8");
      const body = Buffer.from(msgText.slice(msgText.indexOf("\r\n\r\n") + 4).replace(/\r\n/g, ""), "base64").toString("utf8");
      expect(body).toBe(outgoingBody(emailSendPayload.parse(item.payload)).replace(/\n/g, "\r\n"));
      expect((await getOwnItem(database, userId, item.id))!.status).toBe("succeeded");
    });
  });

  describe("origin on other items, and the CHECK", () => {
    it("a typed reply has origin null and exactly the old audit detail; a direct proposeAiReply and a fake-provider Opus draft get ai_draft", async () => {
      const t = await makeThread();
      const m = await makeMessage(t);
      const typed = await proposeReply(database, { userId, threadId: t.id, parentMessageId: m.id, to: "alice@example.org", cc: "", subject: "Re: Lunch", bodyText: "Typed", includeQuote: false });
      const typedId = (typed as { itemId: string }).itemId;
      expect((await getOwnItem(database, userId, typedId))!.origin).toBeNull();
      expect(await proposedAudit(typedId)).toEqual([{ itemId: typedId, kind: "email.send", source: "owner", recipients: 1, signature: false }]);

      const ai = await proposeAiReply(database, { userId, threadId: t.id, mode: "reply", body: "AI text" });
      const aiId = (ai as { itemId: string }).itemId;
      expect((await getOwnItem(database, userId, aiId))!).toMatchObject({ source: "ai", origin: "ai_draft" });
      expect(await proposedAudit(aiId)).toEqual([{ itemId: aiId, kind: "email.send", source: "ai", recipients: 1, signature: false, origin: "ai_draft" }]);

      const t2 = await makeThread();
      await makeMessage(t2);
      const d = await draftReply({ db: database, provider: new FakeDraft(), now: () => new Date(clock), caps: BIG_CAPS }, { userId, threadId: t2.id, mode: "reply", instruction: null });
      expect(d.ok).toBe(true);
      const drafted = (await database.select().from(schema.approvalItems).where(and(eq(schema.approvalItems.userId, userId), eq(schema.approvalItems.threadId, t2.id))))[0]!;
      expect(drafted).toMatchObject({ source: "ai", origin: "ai_draft" });
    });

    it("approval_items_origin_source_chk rejects template+ai and ai_draft/ai_suggestion+owner", async () => {
      const t = await makeThread();
      const m = await makeMessage(t);
      const ok = await proposeReply(database, { userId, threadId: t.id, parentMessageId: m.id, to: "alice@example.org", cc: "", subject: "Re: Lunch", bodyText: "x", includeQuote: false });
      const base = (await getOwnItem(database, userId, (ok as { itemId: string }).itemId))!;
      const { id: _id, createdAt: _c, updatedAt: _u, ...row } = base;
      void [_id, _c, _u];
      const bad: [typeof base.source, NonNullable<typeof base.origin>][] = [
        ["ai", "template"],
        ["owner", "ai_draft"],
        ["owner", "ai_suggestion"],
      ];
      for (const [source, origin] of bad) {
        const err = await database.insert(schema.approvalItems).values({ ...row, source, origin }).then(() => null, (e: unknown) => e as { cause?: { message?: string } });
        expect(err?.cause?.message ?? "", `${source}/${origin}`).toContain("approval_items_origin_source_chk");
      }
      // The consistent combinations are accepted.
      for (const [source, origin] of [["owner", "template"], ["ai", "ai_draft"], ["ai", "ai_suggestion"], ["owner", null], ["ai", null]] as const) {
        await database.insert(schema.approvalItems).values({ ...row, source, origin });
      }
    });
  });
});
