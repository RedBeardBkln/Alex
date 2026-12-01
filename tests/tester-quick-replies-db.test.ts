import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import "./setup-env";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { deleteAccount } from "@/lib/accounts";
import { contentHash, emailSendPayload } from "@/lib/approvals/payload";
import { editItem, getOwnItem, proposeTemplateReply, threadIsOwn } from "@/lib/approvals/service";
import { createTemplate, deleteTemplate, listTemplates, moveTemplate, TEMPLATE_LIMIT, updateTemplate } from "@/lib/quick-replies/templates";
import { storeSignatureRead } from "@/lib/signatures/refresh";
import { approveItem } from "./helpers/approve";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// Quick replies QR1 (tester, round 1). Adds what the coder's quick-replies-db test doesn't:
// real races on a 12-connection pool (creates, moves, deletes interleaved; positions stay a
// permutation and audit counts match), forged click ids (another user's template, thread and
// parent; a parent from another of the owner's threads; deleted/disconnected; non-Google account),
// the click snapshotting the template text and signature (later edits/deletes don't change the
// item, and it still approves), a whole-audit_log scan for template text, a click vs Disconnect
// race, and user deletion cascading the templates. Constructed data only.

const TITLE_MARK = "TQR-TITLE-7f3a";
const BODY_MARK = "TQR-BODY-91c2";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!testDbUrl)("tester: quick replies (Postgres)", () => {
  let client: Awaited<ReturnType<typeof openTestDb>>["client"];
  let database: Database;
  let pool: ReturnType<typeof postgres>;
  let poolDb: Database;
  let userId: string;
  let account: ConnectedAccount;
  let clock: number;
  let gid = 0;

  beforeAll(async () => {
    ({ client, database } = await openTestDb());
    pool = postgres(testDbUrl!, { max: 12, onnotice: () => {} });
    poolDb = drizzle(pool, { schema }) as unknown as Database;
  });
  afterAll(async () => {
    await pool.end();
    await client.end();
  });
  beforeEach(async () => {
    await database.delete(schema.users);
    userId = (await makeUser(database)).id;
    account = await makeGoogleAccount(database, userId, { email: "work@example.com", label: "business" });
    clock = Date.UTC(2026, 10, 30, 12);
  });

  async function makeThread(acc: ConnectedAccount = account, uid = userId) {
    gid += 1;
    const [t] = await database
      .insert(schema.mailThreads)
      .values({ userId: uid, accountId: acc.id, gmailThreadId: `tgt${gid}`, subject: "Offer", lastMessageAt: new Date(clock), messageCount: 1, inInbox: true, hasUnread: false })
      .returning();
    return t!;
  }
  async function makeMessage(thread: typeof schema.mailThreads.$inferSelect, over: Partial<typeof schema.mailMessages.$inferInsert> = {}) {
    gid += 1;
    clock += 60_000;
    const [m] = await database
      .insert(schema.mailMessages)
      .values({
        userId: thread.userId,
        accountId: thread.accountId,
        threadId: thread.id,
        gmailMessageId: `tgm${gid}`,
        gmailThreadId: thread.gmailThreadId,
        internalDate: new Date(clock),
        labelIds: ["INBOX"],
        isSent: false,
        subject: thread.subject,
        fromHeader: "Vendor <vendor@example.org>",
        toHeader: "work@example.com",
        dateHeader: "Mon, 30 Nov 2026 12:00:00 +0000",
        rfc822MessageId: `<tm${gid}@example.org>`,
        headers: [],
        bodyText: "Following up again about our service.",
        ...over,
      })
      .returning();
    return m!;
  }
  const add = async (title: string, body = `${title} body`, ex: Database = database, uid = userId) => {
    const r = await createTemplate(ex, uid, { title, body });
    if (!r.ok) throw new Error(r.error);
    return r.templateId;
  };
  const allItems = () => database.select().from(schema.approvalItems);
  const countAudit = async (action: string) =>
    (await database.select({ n: sql<number>`count(*)::int` }).from(schema.auditLog).where(eq(schema.auditLog.action, action)))[0]!.n;
  const positions = async (uid = userId) =>
    (await database.select({ id: schema.replyTemplates.id, position: schema.replyTemplates.position }).from(schema.replyTemplates).where(eq(schema.replyTemplates.userId, uid)).orderBy(asc(schema.replyTemplates.position))).map((r) => r.position);

  describe("per-user lock and ordering under real concurrency (12-connection pool)", () => {
    it("five concurrent creates at 18 give exactly 20, positions 0..19, and exactly two created audits", async () => {
      for (let i = 0; i < 18; i++) await add(`T${i}`);
      const before = await countAudit("quick_reply.template_created");
      const results = await Promise.all([0, 1, 2, 3, 4].map((k) => createTemplate(poolDb, userId, { title: `C${k}`, body: "b" })));
      expect(results.filter((r) => r.ok)).toHaveLength(2);
      expect(results.filter((r) => !r.ok && r.error === "limit_reached")).toHaveLength(3);
      expect(await positions()).toEqual([...Array(TEMPLATE_LIMIT).keys()]);
      expect((await countAudit("quick_reply.template_created")) - before).toBe(2);
    });

    it("40 interleaved concurrent moves keep positions a permutation 0..n-1, and the reordered audits equal the moves made", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 10; i++) ids.push(await add(`M${i}`));
      let seed = 7;
      const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
      const jobs = Array.from({ length: 40 }, () => ({ id: ids[Math.floor(rnd() * ids.length)]!, dir: rnd() < 0.5 ? ("up" as const) : ("down" as const) }));
      const results = await Promise.all(jobs.map((j) => moveTemplate(poolDb, userId, j.id, j.dir)));
      const moved = results.filter((r) => r.ok && r.moved).length;
      expect(results.every((r) => r.ok)).toBe(true);
      expect(moved).toBeGreaterThan(0);
      expect(await positions()).toEqual([...Array(10).keys()]);
      expect(await countAudit("quick_reply.templates_reordered")).toBe(moved);
      // Replaying the same moves sequentially on a fresh copy can't be compared (order differs), but
      // the list must still hold the 10 ids exactly once.
      expect((await listTemplates(database, userId)).map((t) => t.id).sort()).toEqual([...ids].sort());
    });

    it("moves, deletes, creates and updates racing each other: no duplicate position, no error, list = the surviving rows", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 12; i++) ids.push(await add(`R${i}`));
      const ops: Promise<unknown>[] = [];
      for (let k = 0; k < 36; k++) {
        const id = ids[k % ids.length]!;
        const delay = (k % 6) * 2;
        ops.push(
          sleep(delay).then((): Promise<unknown> => {
            switch (k % 4) {
              case 0:
                return moveTemplate(poolDb, userId, id, k % 8 === 0 ? "up" : "down");
              case 1:
                return k % 3 === 0 ? deleteTemplate(poolDb, userId, id) : moveTemplate(poolDb, userId, id, "up");
              case 2:
                return createTemplate(poolDb, userId, { title: `N${k}`, body: "n" });
              default:
                return updateTemplate(poolDb, userId, id, { title: `U${k}`, body: "u" });
            }
          }),
        );
      }
      const settled = await Promise.allSettled(ops);
      expect(settled.filter((s) => s.status === "rejected")).toEqual([]);
      const pos = await positions();
      expect(new Set(pos).size).toBe(pos.length);
      expect(pos.length).toBeLessThanOrEqual(TEMPLATE_LIMIT);
      const listed = await listTemplates(database, userId);
      expect(listed).toHaveLength(pos.length);
    });

    it("another user's writes are not serialised into or visible from the owner's list", async () => {
      const other = (await makeUser(database, "other@example.com")).id;
      await Promise.all([
        ...Array.from({ length: 10 }, (_, i) => createTemplate(poolDb, userId, { title: `O${i}`, body: "x" })),
        ...Array.from({ length: 10 }, (_, i) => createTemplate(poolDb, other, { title: `X${i}`, body: "x" })),
      ]);
      expect(await positions()).toEqual([...Array(10).keys()]);
      expect(await positions(other)).toEqual([...Array(10).keys()]);
      expect((await listTemplates(database, userId)).every((t) => t.title.startsWith("O"))).toBe(true);
    });
  });

  describe("forged click ids (AC 6, 11)", () => {
    it("another user's template, thread or parent: nothing is inserted and nothing is audited as proposed", async () => {
      const other = (await makeUser(database, "other@example.com")).id;
      const otherAcc = await makeGoogleAccount(database, other, { email: "o@example.com" });
      const otherThread = await makeThread(otherAcc, other);
      const otherMsg = await makeMessage(otherThread);
      const otherTpl = await add("Theirs", "their text", database, other);
      const myThread = await makeThread();
      const myMsg = await makeMessage(myThread);
      const myTpl = await add("Mine");

      // Their template on my thread.
      expect(await proposeTemplateReply(database, { userId, threadId: myThread.id, parentMessageId: myMsg.id, templateId: otherTpl })).toEqual({ ok: false, error: "template_not_found" });
      // My template on their thread (and their parent).
      expect(await proposeTemplateReply(database, { userId, threadId: otherThread.id, parentMessageId: otherMsg.id, templateId: myTpl })).toEqual({ ok: false, error: "not_found" });
      expect(await threadIsOwn(database, userId, otherThread.id)).toBe(false);
      // My thread with their message as the parent.
      expect(await proposeTemplateReply(database, { userId, threadId: myThread.id, parentMessageId: otherMsg.id, templateId: myTpl })).toEqual({ ok: false, error: "not_found" });
      // My thread, a parent from another of my threads: refused; the thread is still mine (stale).
      const myOtherThread = await makeThread();
      const myOtherMsg = await makeMessage(myOtherThread);
      expect(await proposeTemplateReply(database, { userId, threadId: myThread.id, parentMessageId: myOtherMsg.id, templateId: myTpl })).toEqual({ ok: false, error: "not_found" });
      expect(await threadIsOwn(database, userId, myThread.id)).toBe(true);
      // Random uuids.
      const rnd = "8b1f0c5e-3a2d-4e6f-9a7b-1c2d3e4f5a6b";
      expect((await proposeTemplateReply(database, { userId, threadId: rnd, parentMessageId: myMsg.id, templateId: myTpl })).ok).toBe(false);
      expect((await proposeTemplateReply(database, { userId, threadId: myThread.id, parentMessageId: rnd, templateId: myTpl })).ok).toBe(false);
      expect((await proposeTemplateReply(database, { userId, threadId: myThread.id, parentMessageId: myMsg.id, templateId: rnd })).ok).toBe(false);

      expect(await allItems()).toEqual([]);
      expect(await countAudit("approval.proposed")).toBe(0);
    });

    it("a deleted template: template_not_found even on a valid thread; a non-Google account: account_not_google; nothing saved", async () => {
      const t = await makeThread();
      const m = await makeMessage(t);
      const tpl = await add("Gone");
      expect((await deleteTemplate(database, userId, tpl)).ok).toBe(true);
      expect(await proposeTemplateReply(database, { userId, threadId: t.id, parentMessageId: m.id, templateId: tpl })).toEqual({ ok: false, error: "template_not_found" });

      const tpl2 = await add("Live");
      const [slack] = await database
        .insert(schema.connectedAccounts)
        .values({ userId, provider: "slack", providerAccountId: "s1", email: "slack@example.com" })
        .returning();
      const st = await makeThread(slack!);
      const sm = await makeMessage(st);
      expect(await proposeTemplateReply(database, { userId, threadId: st.id, parentMessageId: sm.id, templateId: tpl2 })).toEqual({ ok: false, error: "account_not_google" });
      expect(await allItems()).toEqual([]);
    });

    it("own sent email whose only recipient is the owner (note to self): no_recipients, nothing saved (Q-B edge)", async () => {
      const t = await makeThread();
      const m = await makeMessage(t, { isSent: true, labelIds: ["SENT"], fromHeader: "Me <work@example.com>", toHeader: "Work <WORK@example.com>" });
      const tpl = await add("Self");
      expect(await proposeTemplateReply(database, { userId, threadId: t.id, parentMessageId: m.id, templateId: tpl })).toEqual({ ok: false, error: "no_recipients" });
      expect(await allItems()).toEqual([]);
    });
  });

  describe("the item is a snapshot, still approved only through the queue (AC 5, 9, 10)", () => {
    it("later template edits/deletes and signature changes don't change the saved item; its hash stays valid; it approves", async () => {
      await storeSignatureRead(database, account, { ok: true, state: "set", text: "Sig One" }, new Date((clock += 60_000)));
      const t = await makeThread();
      const m = await makeMessage(t);
      const tpl = await add("No thanks", "Not interested, but thank you anyway.");
      const r = await proposeTemplateReply(database, { userId, threadId: t.id, parentMessageId: m.id, templateId: tpl });
      expect(r.ok).toBe(true);
      const itemId = (r as { itemId: string }).itemId;
      const before = (await getOwnItem(database, userId, itemId))!;
      expect(before.status).toBe("pending");
      expect(before.origin).toBe("template");
      expect(before.source).toBe("owner");
      const bp = emailSendPayload.parse(before.payload);
      expect(bp.bodyText).toBe("Not interested, but thank you anyway.");
      expect(bp.signature?.text).toBe("Sig One");

      expect((await updateTemplate(database, userId, tpl, { title: "Changed", body: "Changed text" })).ok).toBe(true);
      await storeSignatureRead(database, account, { ok: true, state: "set", text: "Sig Two" }, new Date((clock += 60_000)));
      expect((await deleteTemplate(database, userId, tpl)).ok).toBe(true);

      const after = (await getOwnItem(database, userId, itemId))!;
      expect(after.payload).toEqual(before.payload);
      expect(after.contentHash).toBe(contentHash("email.send", account.id, emailSendPayload.parse(after.payload)));
      const approved = await approveItem(database, { userId, itemId, revision: after.revision, contentHash: after.contentHash, ackThreadChange: false, shownThreadChangedAt: null, messageIdHost: "alex.example.com" });
      expect(approved.kind, JSON.stringify(approved)).toBe("approved");
      expect((await getOwnItem(database, userId, itemId))!.status).not.toBe("pending");
    });

    it("an Edit on the approval page keeps origin = template (and the CHECK still holds)", async () => {
      const t = await makeThread();
      const m = await makeMessage(t);
      const tpl = await add("Edit me");
      const r = (await proposeTemplateReply(database, { userId, threadId: t.id, parentMessageId: m.id, templateId: tpl })) as { ok: true; itemId: string };
      const it0 = (await getOwnItem(database, userId, r.itemId))!;
      const p0 = emailSendPayload.parse(it0.payload);
      const e = await editItem(database, { userId, itemId: r.itemId, revision: it0.revision, to: p0.to.join(", "), cc: "", subject: p0.subject, bodyText: "Edited", includeQuote: true });
      expect(e.ok, JSON.stringify(e)).toBe(true);
      const it1 = (await getOwnItem(database, userId, r.itemId))!;
      expect(it1.origin).toBe("template");
      expect(it1.source).toBe("owner");
      expect(emailSendPayload.parse(it1.payload).bodyText).toBe("Edited");
    });
  });

  it("no template title or body anywhere in audit_log after create, update, move, delete, click and approve", async () => {
    const t = await makeThread();
    const m = await makeMessage(t);
    const a = await add(`${TITLE_MARK}-a`, `${BODY_MARK}-a`);
    const b = await add(`${TITLE_MARK}-b`, `${BODY_MARK}-b`);
    await updateTemplate(database, userId, a, { title: `${TITLE_MARK}-a2`, body: `${BODY_MARK}-a2` });
    await moveTemplate(database, userId, b, "up");
    const r = (await proposeTemplateReply(database, { userId, threadId: t.id, parentMessageId: m.id, templateId: a })) as { ok: true; itemId: string };
    expect(r.ok).toBe(true);
    const it0 = (await getOwnItem(database, userId, r.itemId))!;
    expect((await approveItem(database, { userId, itemId: r.itemId, revision: it0.revision, contentHash: it0.contentHash, ackThreadChange: false, shownThreadChangedAt: null, messageIdHost: "alex.example.com" })).kind).toBe("approved");
    await deleteTemplate(database, userId, b);
    const rows = await database.select().from(schema.auditLog);
    expect(rows.length).toBeGreaterThan(5);
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain(TITLE_MARK);
    expect(dump).not.toContain(BODY_MARK);
    for (const row of rows.filter((x) => x.action.startsWith("quick_reply."))) {
      expect(row.accountId).toBeNull();
      expect(Object.keys(row.detail as object).every((k) => k === "templateId")).toBe(true);
    }
    const proposed = rows.find((x) => x.action === "approval.proposed")!;
    expect(proposed.detail).toMatchObject({ itemId: r.itemId, source: "owner", origin: "template" });
  });

  it("click racing a Disconnect: each round either saves one item or returns not_found; never an FK/deadlock error or an orphan", async () => {
    const tally = { saved: 0, notFound: 0, errors: [] as string[] };
    for (let round = 0; round < 12; round++) {
      await database.delete(schema.users);
      userId = (await makeUser(database)).id;
      account = await makeGoogleAccount(database, userId, { email: "work@example.com" });
      const t = await makeThread();
      const m = await makeMessage(t);
      const tpl = await add("Race");
      const click = proposeTemplateReply(poolDb, { userId, threadId: t.id, parentMessageId: m.id, templateId: tpl });
      const disc = sleep((round % 6) * 3).then(() => deleteAccount(poolDb, userId, account.id));
      const [c, d] = await Promise.allSettled([click, disc]);
      if (d.status === "rejected") tally.errors.push(`disconnect: ${(d.reason as { code?: string }).code ?? String(d.reason)}`);
      if (c.status === "rejected") tally.errors.push(`click: ${(c.reason as { code?: string }).code ?? String(c.reason)}`);
      else if (c.value.ok) tally.saved += 1;
      else if (c.value.error === "not_found") tally.notFound += 1;
      else tally.errors.push(`click: ${c.value.error}`);
      // After the Disconnect, nothing of the account is left, and the template survives.
      expect(await allItems()).toEqual([]);
      expect((await listTemplates(database, userId)).map((x) => x.id)).toEqual([tpl]);
    }
    if (process.env.TESTER_SCRATCH) {
      const { appendFileSync } = await import("node:fs");
      appendFileSync(process.env.TESTER_SCRATCH, `qr1-disconnect-race ${JSON.stringify(tally)}\n`);
    }
    expect(tally.errors).toEqual([]);
    expect(tally.saved + tally.notFound).toBe(12);
  });

  it("deleting the user deletes their templates (FK cascade); other users' templates stay", async () => {
    const other = (await makeUser(database, "other@example.com")).id;
    await add("Mine");
    await add("Theirs", "x", database, other);
    await database.delete(schema.users).where(eq(schema.users.id, userId));
    const left = await database.select().from(schema.replyTemplates);
    expect(left.map((r) => r.userId)).toEqual([other]);
  });
});
