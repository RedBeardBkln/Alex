import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "./setup-env";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { appendFileSync } from "node:fs";
import { asc, eq, like } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { deleteAccount } from "@/lib/accounts";
import { disableAssistant, enableAssistant, recordAliasCheck, removeAssistant, saveAssistant } from "@/lib/assistant/service";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { executeClaimed, type Sender } from "@/lib/approvals/execute";
import { contentHash, emailSendPayload } from "@/lib/approvals/payload";
import { claimItem, editItem, getOwnItem, proposeNewMessage, proposeReply } from "@/lib/approvals/service";
import type { AliasCheck } from "@/lib/assistant/check";
import { assistantSignature } from "@/lib/assistant/identity";
import type { SendOutcome } from "@/lib/gmail/send";
import { storeSignatureRead } from "@/lib/signatures/refresh";
import { approveItem } from "./helpers/approve";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// Send-as-assistant (tester, round 1). Constructed data only (example.com/.org addresses, sample
// names). Covers what the coder's send-as-db file leaves open:
// - the DB backstop "enabling requires verified" with a NULL alias_state (plan §4.1, AC1);
// - the Edit form of an assistant item while the assistant is unavailable, through the real page
//   and editItem (R10: blocked until edited to Me; never sent as the owner without a new approval);
// - stale identity edits after the proposal (name, signature, alias), approve and execute;
// - every negative live-check state, a timeout, and the content-free execution_failed audit;
// - forged payload senders written straight into the table (another alias, another account, a
//   hostile name), which must never reach the sender;
// - the approval page and queue list for assistant items (AC14), identity values as text only.

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string; email: string; name: string | null; timeZone: string | null } | null }));
vi.mock("@/db", async (orig) => ({ ...(await orig<object>()), db: () => state.db }));
vi.mock("@/lib/session", () => ({ requireUser: async () => state.user, currentUser: async () => state.user }));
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

type Page<P> = { default: (props: P) => Promise<ReactNode> };
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const HOST = "alex.example.com";
const ALIAS = "sam@example.com";
const FIELDS = { aliasAddress: ALIAS, displayName: "Sam", title: "Executive Assistant", company: "Example Company", website: "example.com", ownerReference: "Ms Example" };
const VERIFIED: AliasCheck = { ok: true, state: "verified", treatAsAlias: true, hasReplyTo: false };
const ASSISTANT_EDIT_GONE = "Your assistant isn't available for this account, so saving sends this as you.";
const ASSISTANT_UNAVAILABLE_WARNING =
  "Sending as your assistant is turned off or no longer verified for this account. Approving will fail; edit it to send as yourself, or fix it in Settings.";
const ASSISTANT_CHANGED = "Your assistant's name, address or signature has changed since this was saved. Edit and save to use the current one.";

describe.skipIf(!testDbUrl)("tester: send as the assistant (Postgres)", () => {
  let client: Awaited<ReturnType<typeof openTestDb>>["client"];
  let database: Database;
  let userId: string;
  let account: ConnectedAccount;
  let gid = 0;
  let clock = Date.UTC(2026, 11, 4, 9);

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
    userId = u.id;
    state.user = { id: u.id, email: u.email, name: null, timeZone: null };
    account = await makeGoogleAccount(database, userId, { email: "work@example.com", label: "business" });
    await storeSignatureRead(database, account, { ok: true, state: "set", text: "Owner Sig" }, new Date(clock));
  });

  const identityRow = async (acc = account) => (await database.select().from(schema.assistantIdentities).where(eq(schema.assistantIdentities.accountId, acc.id)))[0] ?? null;
  async function identity(over: Partial<typeof schema.assistantIdentities.$inferInsert> = {}, acc = account) {
    await database.insert(schema.assistantIdentities).values({ accountId: acc.id, userId: acc.userId, enabled: true, aliasState: "verified", aliasCheckedAt: new Date(clock), ...FIELDS, ...over });
  }
  async function threadWithParent(acc = account) {
    gid += 1;
    const [t] = await database
      .insert(schema.mailThreads)
      .values({ userId: acc.userId, accountId: acc.id, gmailThreadId: `tt${gid}`, subject: "Lunch", lastMessageAt: new Date(clock), messageCount: 1, inInbox: true, hasUnread: false })
      .returning();
    clock += 1_000;
    const [m] = await database
      .insert(schema.mailMessages)
      .values({
        userId: acc.userId,
        accountId: acc.id,
        threadId: t!.id,
        gmailMessageId: `tm${gid}`,
        gmailThreadId: t!.gmailThreadId,
        internalDate: new Date(clock),
        labelIds: ["INBOX"],
        isSent: false,
        subject: "Lunch",
        fromHeader: "Alice <alice@example.org>",
        toHeader: "work@example.com",
        dateHeader: "Mon, 30 Nov 2026 12:00:00 +0000",
        rfc822MessageId: `<t${gid}@example.org>`,
        headers: [],
        bodyText: "Are you free on Wednesday?",
      })
      .returning();
    return { t: t!, m: m! };
  }
  async function assistantReply(acc = account) {
    const { t, m } = await threadWithParent(acc);
    const r = await proposeReply(database, { userId, threadId: t.id, parentMessageId: m.id, to: "alice@example.org", cc: "", subject: "Re: Lunch", bodyText: "Wednesday works.", includeQuote: false, sendAs: "assistant" });
    expect(r).toMatchObject({ ok: true });
    return { t, itemId: (r as { itemId: string }).itemId };
  }
  async function approve(itemId: string) {
    const item = (await getOwnItem(database, userId, itemId))!;
    return approveItem(database, { userId, itemId, revision: item.revision, contentHash: item.contentHash, ackThreadChange: false, shownThreadChangedAt: null, messageIdHost: HOST });
  }
  function fakes(check: AliasCheck | (() => Promise<AliasCheck>)) {
    const sends: { raw: string; threadId: string | null }[] = [];
    const checked: string[] = [];
    const send: Sender = async (_a, req) => {
      sends.push(req);
      return { kind: "succeeded", gmailMessageId: `sent${sends.length}`, gmailThreadId: "gt" } satisfies SendOutcome;
    };
    const checkSendAs = async (_a: ConnectedAccount, alias: string) => {
      checked.push(alias);
      return typeof check === "function" ? check() : check;
    };
    return { sends, checked, deps: { db: database, send, checkSendAs, now: () => new Date(clock) } };
  }
  async function run(itemId: string, f: ReturnType<typeof fakes>) {
    const claim = await claimItem(database, userId, itemId);
    expect(claim, "claimed").toBeTruthy();
    return executeClaimed(f.deps, itemId, claim!.executionId);
  }
  const headerLines = (raw64: string) => {
    const raw = Buffer.from(raw64, "base64url").toString("utf8");
    return raw.slice(0, raw.indexOf("\r\n\r\n")).split("\r\n");
  };
  const bodyOf = (raw64: string) => {
    const raw = Buffer.from(raw64, "base64url").toString("utf8");
    return Buffer.from(raw.slice(raw.indexOf("\r\n\r\n") + 4).replace(/\r\n/g, ""), "base64").toString("utf8");
  };
  const itemPage = async (itemId: string, sp: Record<string, string> = {}) => {
    const { default: P } = (await import("@/app/(app)/queue/[itemId]/page")) as Page<{ params: Promise<{ itemId: string }>; searchParams: Promise<Record<string, string>> }>;
    return renderToStaticMarkup((await P({ params: Promise.resolve({ itemId }), searchParams: Promise.resolve(sp) })) as never);
  };
  const queuePage = async () => {
    const { default: P } = (await import("@/app/(app)/queue/page")) as Page<{ searchParams: Promise<Record<string, string>> }>;
    return renderToStaticMarkup((await P({ searchParams: Promise.resolve({}) })) as never);
  };
  const audits = async (prefix: string) =>
    (await database.select().from(schema.auditLog).where(like(schema.auditLog.action, `${prefix}%`)).orderBy(asc(schema.auditLog.createdAt), asc(schema.auditLog.action))).map((a) => [a.action, a.detail]);

  describe("AC1: the database refuses an enabled identity that isn't verified", () => {
    it("enabled with a NULL alias_state is refused (a CHECK passes on NULL, so `NOT enabled OR alias_state = 'verified'` alone lets it in)", async () => {
      let insertError: unknown = null;
      try {
        await identity({ enabled: true, aliasState: null });
      } catch (err) {
        insertError = err;
      }
      expect(insertError, "insert enabled + NULL state").not.toBeNull();
      await database.delete(schema.assistantIdentities);
      await identity();
      let updateError: unknown = null;
      try {
        await database.update(schema.assistantIdentities).set({ aliasState: null });
      } catch (err) {
        updateError = err;
      }
      expect(updateError, "update an enabled row to a NULL state").not.toBeNull();
    });

    it("control: enabled with any non-verified state is refused; disabled with NULL is allowed", async () => {
      for (const s of ["pending", "not_found", "primary", "mismatch"] as const) {
        await expect(identity({ enabled: true, aliasState: s })).rejects.toThrow();
      }
      await identity({ enabled: false, aliasState: null });
      expect(await identityRow()).toMatchObject({ enabled: false, aliasState: null });
    });
  });

  describe("Edit of an assistant item while the assistant is unavailable (open item, plan R10)", () => {
    it("the page warns and offers no radio; saving makes an owner item that needs a fresh approval; the old page's approve is stale", async () => {
      await identity();
      const { itemId } = await assistantReply();
      const before = (await getOwnItem(database, userId, itemId))!;
      await database.update(schema.assistantIdentities).set({ enabled: false });

      const html = await itemPage(itemId, { edit: "1" });
      const t = text(html);
      expect(t).toContain(ASSISTANT_UNAVAILABLE_WARNING);
      expect(t).toContain(ASSISTANT_EDIT_GONE);
      expect(html).not.toContain('name="sendAs"');
      // Before the edit, approve is blocked, never sent as the owner.
      expect(await approve(itemId)).toEqual({ kind: "blocked", reason: "assistant_unavailable" });

      // The edit form posts no sendAs (no radio): the item becomes an owner item.
      const e = await editItem(database, { userId, itemId, revision: before.revision, to: "alice@example.org", cc: "", subject: "Re: Lunch", bodyText: "Wednesday works.", includeQuote: false });
      expect(e).toMatchObject({ ok: true });
      const after = (await getOwnItem(database, userId, itemId))!;
      const p = emailSendPayload.parse(after.payload);
      expect(p.sender).toBeUndefined();
      expect(p.signature).toEqual({ text: "Owner Sig" });
      expect(after.contentHash).not.toBe(before.contentHash);
      expect(after.revision).toBeGreaterThan(before.revision);
      expect((await audits("approval.edited")).at(-1)![1]).toEqual({ itemId, revision: after.revision, signature: true });
      // The approve button of the page rendered before the edit carries the old hash: stale.
      expect(
        await approveItem(database, { userId, itemId, revision: before.revision, contentHash: before.contentHash, ackThreadChange: false, shownThreadChangedAt: null, messageIdHost: HOST }),
      ).toMatchObject({ kind: "stale" });
      // The approval page now shows the owner as the sender, with no assistant badge or warning.
      const t2 = text(await itemPage(itemId));
      expect(t2).toContain("From work@example.com (Business)");
      expect(t2).not.toContain("As your assistant");
      expect(t2).not.toContain(ASSISTANT_UNAVAILABLE_WARNING);
      // Only an explicit new approval sends it, From the owner, with no live check.
      expect(await approve(itemId)).toEqual({ kind: "approved" });
      const f = fakes(VERIFIED);
      expect(await run(itemId, f)).toMatchObject({ kind: "succeeded" });
      expect(f.checked).toEqual([]);
      expect(headerLines(f.sends[0]!.raw)[0]).toBe("From: work@example.com");
    });

    it("an edit that still asks for the assistant while it is unavailable is refused and changes nothing", async () => {
      await identity();
      const { itemId } = await assistantReply();
      const before = (await getOwnItem(database, userId, itemId))!;
      await database.update(schema.assistantIdentities).set({ enabled: false });
      const e = await editItem(database, { userId, itemId, revision: before.revision, to: "alice@example.org", cc: "", subject: "Re: Lunch", bodyText: "Changed", includeQuote: false, sendAs: "assistant" });
      expect(e).toEqual({ ok: false, error: "assistant_unavailable" });
      const after = (await getOwnItem(database, userId, itemId))!;
      expect(after.revision).toBe(before.revision);
      expect(after.contentHash).toBe(before.contentHash);
      expect(after.payload).toEqual(before.payload);
    });
  });

  describe("identity changes after the proposal", () => {
    it("name and signature changed: approve allowed, the approved snapshot is what is sent, the page shows the advisory; Edit re-snapshots", async () => {
      await identity();
      const { itemId } = await assistantReply();
      await database.update(schema.assistantIdentities).set({ displayName: "Samantha", title: "Chief of Staff" });
      expect(text(await itemPage(itemId))).toContain(ASSISTANT_CHANGED);
      const shown = (await getOwnItem(database, userId, itemId))!;
      expect(await approve(itemId)).toEqual({ kind: "approved" });
      const f = fakes(VERIFIED);
      expect(await run(itemId, f)).toMatchObject({ kind: "succeeded" });
      expect(headerLines(f.sends[0]!.raw)[0]).toBe(`From: "Sam" <${ALIAS}>`);
      expect(bodyOf(f.sends[0]!.raw)).toBe(`Wednesday works.\r\n\r\n${assistantSignature(FIELDS).replace(/\n/g, "\r\n")}`);
      expect(shown.contentHash).toBe(contentHash(shown.kind, shown.accountId, shown.payload));

      const { itemId: second } = await assistantReply();
      await database.update(schema.assistantIdentities).set({ displayName: "Sam" });
      const it2 = (await getOwnItem(database, userId, second))!;
      await database.update(schema.assistantIdentities).set({ displayName: "Samantha" });
      const e = await editItem(database, { userId, itemId: second, revision: it2.revision, to: "alice@example.org", cc: "", subject: "Re: Lunch", bodyText: "Wednesday works.", includeQuote: false, sendAs: "assistant" });
      expect(e).toMatchObject({ ok: true });
      const p = emailSendPayload.parse((await getOwnItem(database, userId, second))!.payload);
      expect(p.sender).toEqual({ as: "assistant", address: ALIAS, name: "Samantha" });
      expect(p.signature).toEqual({ text: assistantSignature({ ...FIELDS, displayName: "Samantha", title: "Chief of Staff" }) });
      expect(text(await itemPage(second))).not.toContain(ASSISTANT_CHANGED);
    });

    it("alias changed (and re-verified): approve is blocked; after Edit the new alias is checked live and sent from", async () => {
      await identity();
      const { itemId } = await assistantReply();
      await database.update(schema.assistantIdentities).set({ aliasAddress: "alex@example.com" });
      expect(await approve(itemId)).toEqual({ kind: "blocked", reason: "assistant_unavailable" });
      expect(text(await itemPage(itemId))).toContain(ASSISTANT_UNAVAILABLE_WARNING);
      const before = (await getOwnItem(database, userId, itemId))!;
      expect(await editItem(database, { userId, itemId, revision: before.revision, to: "alice@example.org", cc: "", subject: "Re: Lunch", bodyText: "Wednesday works.", includeQuote: false, sendAs: "assistant" })).toMatchObject({ ok: true });
      expect(await approve(itemId)).toEqual({ kind: "approved" });
      const f = fakes(VERIFIED);
      expect(await run(itemId, f)).toMatchObject({ kind: "succeeded" });
      expect(f.checked).toEqual(["alex@example.com"]);
      expect(f.sends).toHaveLength(1);
      expect(headerLines(f.sends[0]!.raw)[0]).toBe('From: "Sam" <alex@example.com>');
    });

    it("an owner item stays an owner item when the assistant is turned on after it was saved", async () => {
      const { t, m } = await threadWithParent();
      const r = await proposeReply(database, { userId, threadId: t.id, parentMessageId: m.id, to: "alice@example.org", cc: "", subject: "Re: Lunch", bodyText: "Yes", includeQuote: false });
      const itemId = (r as { itemId: string }).itemId;
      await identity();
      expect(await approve(itemId)).toEqual({ kind: "approved" });
      const f = fakes(VERIFIED);
      expect(await run(itemId, f)).toMatchObject({ kind: "succeeded" });
      expect(f.checked).toEqual([]);
      expect(headerLines(f.sends[0]!.raw)[0]).toBe("From: work@example.com");
    });
  });

  describe("the live check right before the send (owner Q3 a, AC9)", () => {
    for (const s of ["not_found", "pending", "primary", "mismatch"] as const) {
      it(`${s}: failed sender_unavailable, no send, turned off with the state, content-free audits`, async () => {
        await identity();
        const { itemId } = await assistantReply();
        expect(await approve(itemId)).toEqual({ kind: "approved" });
        const f = fakes({ ok: true, state: s, treatAsAlias: false, hasReplyTo: false });
        expect(await run(itemId, f)).toEqual({ kind: "failed", code: "sender_unavailable", status: null });
        expect(f.checked).toEqual([ALIAS]);
        expect(f.sends).toEqual([]);
        expect(await identityRow()).toMatchObject({ enabled: false, aliasState: s });
        expect(await audits("assistant.")).toEqual([
          ["assistant.alias_checked", { state: s }],
          ["assistant.disabled", { reason: "alias_unavailable" }],
        ]);
        const failed = await audits("approval.execution_failed");
        expect(failed).toEqual([["approval.execution_failed", { itemId, code: "sender_unavailable", status: null }]]);
        // A retry of the failed item is blocked at approve now (nothing is sent as the owner).
        expect(await approve(itemId)).toEqual({ kind: "blocked", reason: "assistant_unavailable" });
      });
    }

    it("a timeout or 429 on the live check: sender_check_failed, no send, identity unchanged", async () => {
      for (const check of [
        () => Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
        async (): Promise<AliasCheck> => ({ ok: false, code: "http_429:rateLimitExceeded" }),
      ]) {
        await database.delete(schema.assistantIdentities);
        await identity();
        const { itemId } = await assistantReply();
        expect(await approve(itemId)).toEqual({ kind: "approved" });
        const f = fakes(check);
        expect(await run(itemId, f)).toEqual({ kind: "failed", code: "sender_check_failed", status: null });
        expect(f.sends).toEqual([]);
        expect(await identityRow()).toMatchObject({ enabled: true, aliasState: "verified" });
      }
    });

    it("verified: exactly one check and exactly one send, the check before the send", async () => {
      await identity();
      const { itemId } = await assistantReply();
      expect(await approve(itemId)).toEqual({ kind: "approved" });
      const order: string[] = [];
      const f = fakes(async () => (order.push("check"), VERIFIED));
      const realSend = f.deps.send;
      f.deps.send = async (a, req) => (order.push("send"), realSend(a, req));
      expect(await run(itemId, f)).toMatchObject({ kind: "succeeded" });
      expect(order).toEqual(["check", "send"]);
      expect(f.sends).toHaveLength(1);
    });
  });

  describe("forged payload senders (written straight into the table, hash recomputed)", () => {
    async function forge(itemId: string, sender: unknown) {
      const item = (await getOwnItem(database, userId, itemId))!;
      const payload = { ...(item.payload as Record<string, unknown>), sender };
      await database
        .update(schema.approvalItems)
        .set({ payload, contentHash: contentHash(item.kind, item.accountId, payload) })
        .where(eq(schema.approvalItems.id, itemId));
    }

    it("another alias, another account's alias, or an owner item given a sender: approve blocked; nothing sent", async () => {
      const other = await makeGoogleAccount(database, userId, { email: "home@example.org", label: "personal" });
      await identity();
      // An owner item on the other account (no assistant) given the business assistant's sender.
      const { t, m } = await threadWithParent(other);
      const r = await proposeReply(database, { userId, threadId: t.id, parentMessageId: m.id, to: "alice@example.org", cc: "", subject: "Re: Lunch", bodyText: "Yes", includeQuote: false });
      const ownerItem = (r as { itemId: string }).itemId;
      await forge(ownerItem, { as: "assistant", address: ALIAS, name: "Sam" });
      expect(await approve(ownerItem)).toEqual({ kind: "blocked", reason: "assistant_unavailable" });
      // An assistant item whose sender address is not the stored alias.
      const { itemId } = await assistantReply();
      await forge(itemId, { as: "assistant", address: "ceo@example.com", name: "Sam" });
      expect(await approve(itemId)).toEqual({ kind: "blocked", reason: "assistant_unavailable" });
    });

    it("a hostile name in a forged sender never reaches a send (schema refuses it before the header is built)", async () => {
      await identity();
      for (const name of ['Sam"\r\nBcc: x@example.net', "Sam\r\nBcc: x@example.net", "Sam <ceo@example.com>", "=?UTF-8?B?QWxpY2U=?=", "S".repeat(41)]) {
        await database.update(schema.approvalItems).set({ status: "cancelled" });
        const { itemId } = await assistantReply();
        await forge(itemId, { as: "assistant", address: ALIAS, name });
        const res = await approve(itemId);
        if (res.kind === "approved") {
          const f = fakes(VERIFIED);
          const out = await run(itemId, f);
          expect(out, name).toMatchObject({ kind: "failed" });
          expect(f.sends, name).toEqual([]);
        } else {
          expect(res.kind, name).not.toBe("approved");
        }
      }
    });

    it("an unknown sender key or as-value fails the payload schema (strict)", () => {
      const base = { to: ["a@example.org"], cc: [], subject: "s", bodyText: "b", quote: null, threading: null, replyToNotice: false };
      for (const sender of [{ as: "owner", address: ALIAS, name: "Sam" }, { as: "assistant", address: ALIAS, name: "Sam", extra: 1 }, { as: "assistant", address: `${ALIAS}\r\n`, name: "Sam" }, null]) {
        expect(emailSendPayload.safeParse({ ...base, sender }).success, JSON.stringify(sender)).toBe(false);
      }
    });
  });

  describe("save paths refuse an assistant that isn't the item's account's", () => {
    it("a new email on an account without an assistant, while another account has one: refused, nothing stored", async () => {
      const other = await makeGoogleAccount(database, userId, { email: "home@example.org", label: "personal" });
      await identity();
      const r = await proposeNewMessage(database, { userId, accountId: other.id, to: "a@example.org", cc: "", subject: "Hi", bodyText: "Hello", sendAs: "assistant" });
      expect(r).toEqual({ ok: false, error: "assistant_unavailable" });
      expect(await database.select().from(schema.approvalItems)).toEqual([]);
      // And another user's account id is not found, before any identity lookup.
      const stranger = await makeUser(database, "stranger@example.com");
      const strangerAcc = await makeGoogleAccount(database, stranger.id, { email: "s@example.net", label: "business" });
      await identity({ aliasAddress: "s-assistant@example.net" }, strangerAcc);
      const r2 = await proposeNewMessage(database, { userId, accountId: strangerAcc.id, to: "a@example.org", cc: "", subject: "Hi", bodyText: "Hello", sendAs: "assistant" });
      expect(r2.ok).toBe(false);
      expect(await database.select().from(schema.approvalItems)).toEqual([]);
    });
  });

  describe("pages (AC14)", () => {
    it("the approval page and the queue list show the assistant sender, badge and signature line; identity values are text, never markup", async () => {
      await identity({ title: "<b>Boss</b> & Co", company: "<img src=x onerror=alert(1)>" });
      const { itemId } = await assistantReply();
      const html = await itemPage(itemId);
      const t = text(html);
      expect(t).toContain(`From Sam ${ALIAS} Sent as your assistant, from the Business account work@example.com`);
      expect(t).toContain("As your assistant");
      expect(t).toContain("Includes your assistant's signature (from Settings).");
      expect(t).not.toContain("Your Gmail signature has changed");
      expect(html).not.toContain("<b>Boss</b>");
      expect(html).not.toContain("<img");
      expect(t).toContain("<b>Boss</b> & Co, <img src=x onerror=alert(1)>");
      const q = text(await queuePage());
      expect(q).toContain("As your assistant");
    });
  });


  describe("AC16: identity writes racing a Disconnect on a 12-connection pool", () => {
    it("save, enable, disable, remove and the executor's negative record vs deleteAccount, staggered both ways: no FK error, no deadlock, nothing left", async () => {
      const pool = postgres(testDbUrl!, { max: 12, onnotice: () => {} });
      const poolDb = drizzle(pool, { schema }) as unknown as Database;
      const tally: Record<string, Record<string, number>> = {};
      const count = (op: string, k: string) => {
        tally[op] ??= {};
        tally[op]![k] = (tally[op]![k] ?? 0) + 1;
      };
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const ops: Record<string, (acc: ConnectedAccount) => Promise<unknown>> = {
        save: (acc) => saveAssistant({ db: poolDb, check: async () => VERIFIED }, { userId, accountId: acc.id, fields: { ...FIELDS, displayName: "Samantha" } }),
        enable: (acc) => enableAssistant({ db: poolDb, check: async () => VERIFIED }, { userId, accountId: acc.id }),
        disable: (acc) => disableAssistant(poolDb, { userId, accountId: acc.id }),
        remove: (acc) => removeAssistant(poolDb, { userId, accountId: acc.id }),
        record: (acc) => recordAliasCheck(poolDb, { userId, accountId: acc.id, alias: ALIAS, check: { ok: true, state: "not_found", treatAsAlias: false, hasReplyTo: false }, now: new Date() }),
      };
      try {
        for (const [op, fn] of Object.entries(ops)) {
          for (let round = 0; round < 16; round++) {
            const acc = await makeGoogleAccount(database, userId, { email: `r${op}${round}@example.com`, label: "business" });
            await identity({ aliasAddress: `${op}${round}@example.com`, enabled: op !== "enable" }, acc);
            if (op === "save") await database.update(schema.assistantIdentities).set({ aliasAddress: ALIAS }).where(eq(schema.assistantIdentities.accountId, acc.id));
            if (op === "record") await database.update(schema.assistantIdentities).set({ aliasAddress: ALIAS }).where(eq(schema.assistantIdentities.accountId, acc.id));
            const delay = (round % 4) * 3;
            const [a, d] = await Promise.allSettled([
              (async () => {
                if (round % 2 === 1) await sleep(delay);
                return fn(acc);
              })(),
              (async () => {
                if (round % 2 === 0) await sleep(delay);
                return deleteAccount(poolDb, userId, acc.id, { attempts: 1 });
              })(),
            ]);
            if (a.status === "rejected") {
              const code = (a.reason as { code?: string; cause?: { code?: string } }).cause?.code ?? (a.reason as { code?: string }).code ?? "error";
              count(op, `op_err_${code}`);
            } else count(op, `op_${(a.value as { ok?: boolean; error?: string }).ok === false ? (a.value as { error: string }).error : "ok"}`);
            if (d.status === "rejected") {
              const code = (d.reason as { code?: string; cause?: { code?: string } }).cause?.code ?? (d.reason as { code?: string }).code ?? "error";
              count(op, `del_err_${code}`);
            } else count(op, "del_ok");
            expect(await identityRow(acc), `${op} ${round}: identity left after Disconnect`).toBeNull();
          }
        }
      } finally {
        await pool.end();
      }
      if (process.env.TESTER_SCRATCH) appendFileSync(process.env.TESTER_SCRATCH, `send-as race ${JSON.stringify(tally)}\n`);
      for (const [op, t] of Object.entries(tally)) {
        for (const k of Object.keys(t)) expect(k, `${op}: ${JSON.stringify(t)}`).not.toMatch(/err_/);
        // Both orders happened: at least one write found the account, and at least one found it gone.
        expect(Object.keys(t).some((k) => k === "op_ok"), `${op}: ${JSON.stringify(t)}`).toBe(true);
      }
    });
  });
});
