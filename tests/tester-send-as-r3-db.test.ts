import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "./setup-env";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import type { ExecutorDeps, Sender } from "@/lib/approvals/execute";
import { contentHash, emailSendPayload } from "@/lib/approvals/payload";
import { getOwnItem, proposeReply } from "@/lib/approvals/service";
import { checkAlias } from "@/lib/assistant/check";
import { identitiesByAccount } from "@/lib/assistant/store";
import { GmailApiError, SendAsMismatchError, type GmailClient } from "@/lib/gmail/client";
import type { SendOutcome } from "@/lib/gmail/send";
import { storeSignatureRead } from "@/lib/signatures/refresh";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// Send-as-assistant (tester, round 3), Postgres. End to end through the real Server Actions, the
// real services and the database (only next/*, the session, Gmail and the sender are faked):
// - review N1: approveItemAction's notice for the executor's sender refusals, for owner items
//   (unchanged notices, never a live check) and assistant items, and the page text for each;
// - review F1: the Settings actions' redirect carries a warn= code only after a check where Gmail
//   returned the alias entry (verified / pending), using the real checkAlias mapping;
// - review S3: alias_checked_at moves only on a definite result (save, Check again, Turn on, the
//   executor's live check), and the Settings section shows the stored time;
// - owner Round 2 Q7: a name and owner reference with U+2019 typed into Settings reach the stored
//   row, the approval page, the payload (hash) and the raw MIME (RFC 2047 From, signature body).
// Constructed data only (example.com/.org addresses, sample names). Non-ASCII written as code points.

const RSQ = String.fromCodePoint(0x2019);
const ORIGIN = "https://alex.example.com";
const ALIAS = "sam@example.com";

type SendAsGet = Awaited<ReturnType<GmailClient["getSendAs"]>>;
const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; email: string; name: string | null; timeZone: string | null } | null,
  exec: null as unknown,
  gmail: null as unknown,
}));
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
vi.mock("next/headers", () => ({ headers: async () => new Headers({ origin: "https://alex.example.com" }) }));
vi.mock("@/lib/approvals/runtime", () => ({
  approvalExecutorDeps: () => state.exec,
  approvalReconcileDeps: () => ({ db: state.db, gmailFor: () => null }),
  messageIdHost: () => "alex.example.com",
}));
vi.mock("@/lib/assistant/check", async (orig) => {
  const real = await orig<typeof import("@/lib/assistant/check")>();
  return { ...real, liveAliasCheck: async (_a: unknown, alias: string) => real.checkAlias(state.gmail as Pick<GmailClient, "getSendAs">, alias) };
});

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

const NOTICE_SENDER_UNAVAILABLE =
  "Not sent: sending as your assistant isn't available for this account any more (turned off, or Gmail no longer lists the address as verified). Edit it to send as yourself, or fix it in Settings.";
const NOTICE_SENDER_CHECK_FAILED = "Not sent: Alex couldn't check your assistant's address with Gmail right before sending. Nothing was sent; try again later.";
const NOTICE_FAILED = "Not sent: Gmail refused it. Nothing was sent; you can edit it or approve it again.";

/** A fake Gmail whose settings.sendAs.get answers with `answer` (the real client's result shapes). */
function gmailAnswering(answer: () => SendAsGet | Error): Pick<GmailClient, "getSendAs"> & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    getSendAs: async (alias: string) => {
      calls.push(alias);
      const a = answer();
      if (a instanceof Error) throw a;
      return a;
    },
  };
}
const FOUND = (over: Partial<Extract<SendAsGet, { kind: "found" }>> = {}): SendAsGet => ({ kind: "found", signature: null, isPrimary: false, verificationStatus: "accepted", treatAsAlias: true, hasReplyTo: false, ...over });

describe.skipIf(!testDbUrl)("tester r3: send as the assistant (Postgres, real actions)", () => {
  let client: Awaited<ReturnType<typeof openTestDb>>["client"];
  let database: Database;
  let userId: string;
  let account: ConnectedAccount;
  let gid = 0;
  let clock = Date.UTC(2026, 11, 5, 9);
  const tick = (ms = 60_000) => (clock += ms);

  beforeAll(async () => {
    ({ client, database } = await openTestDb());
    state.db = database;
  });
  afterAll(async () => {
    await client.end();
  });
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: clock });
    await database.delete(schema.users);
    const u = await makeUser(database);
    userId = u.id;
    state.user = { id: u.id, email: u.email, name: null, timeZone: null };
    account = await makeGoogleAccount(database, userId, { email: "work@example.com", label: "business" });
    await storeSignatureRead(database, account, { ok: true, state: "set", text: "Owner Sig" }, new Date(clock));
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const setNow = () => vi.setSystemTime(clock);

  const identityRow = async () => (await database.select().from(schema.assistantIdentities).where(eq(schema.assistantIdentities.accountId, account.id)))[0] ?? null;
  const form = (o: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(o)) f.set(k, v);
    return f;
  };
  const redirectOf = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (err) {
      const m = /^REDIRECT (.*)$/.exec((err as Error).message);
      if (m) return m[1]!;
      throw err;
    }
    throw new Error("no redirect");
  };
  const settings = () => import("@/app/(app)/settings/actions");
  const queue = () => import("@/app/(app)/queue/actions");
  const FIELDS = { aliasAddress: ALIAS, displayName: "Sam", title: "Executive Assistant", company: "Example Company", website: "example.com", ownerReference: "Ms Example" };
  async function saveVia(fields: Partial<typeof FIELDS> = {}) {
    return redirectOf((await settings()).saveAssistantAction(form({ accountId: account.id, ...FIELDS, ...fields })));
  }
  async function setUpAssistant(fields: Partial<typeof FIELDS> = {}) {
    state.gmail = gmailAnswering(() => FOUND());
    expect(await saveVia(fields)).toBe("/settings?notice=assistant_saved#assistant");
    expect(await redirectOf((await settings()).enableAssistantAction(form({ accountId: account.id })))).toBe("/settings?notice=assistant_enabled#assistant");
    expect(await identityRow()).toMatchObject({ enabled: true, aliasState: "verified" });
  }
  async function threadWithParent() {
    gid += 1;
    const [t] = await database
      .insert(schema.mailThreads)
      .values({ userId, accountId: account.id, gmailThreadId: `r3t${gid}`, subject: "Lunch", lastMessageAt: new Date(clock), messageCount: 1, inInbox: true, hasUnread: false })
      .returning();
    const [m] = await database
      .insert(schema.mailMessages)
      .values({
        userId,
        accountId: account.id,
        threadId: t!.id,
        gmailMessageId: `r3m${gid}`,
        gmailThreadId: t!.gmailThreadId,
        internalDate: new Date(clock - 1_000),
        labelIds: ["INBOX"],
        isSent: false,
        subject: "Lunch",
        fromHeader: "Alice <alice@example.org>",
        toHeader: "work@example.com",
        dateHeader: "Sat, 05 Dec 2026 08:00:00 +0000",
        rfc822MessageId: `<r3-${gid}@example.org>`,
        headers: [],
        bodyText: "Are you free on Wednesday?",
      })
      .returning();
    return { t: t!, m: m! };
  }
  async function reply(sendAs?: "assistant") {
    const { t, m } = await threadWithParent();
    const r = await proposeReply(database, { userId, threadId: t.id, parentMessageId: m.id, to: "alice@example.org", cc: "", subject: "Re: Lunch", bodyText: "Wednesday works.", includeQuote: false, ...(sendAs ? { sendAs } : {}) });
    expect(r).toMatchObject({ ok: true });
    return (r as { itemId: string }).itemId;
  }
  function executor(opts: { send?: () => SendOutcome; check?: ExecutorDeps["checkSendAs"] } = {}) {
    const sends: { raw: string }[] = [];
    const checks: string[] = [];
    const send: Sender = async (_a, req) => {
      sends.push(req);
      return opts.send ? opts.send() : { kind: "succeeded", gmailMessageId: `sent${sends.length}`, gmailThreadId: "gt" };
    };
    const checkSendAs: ExecutorDeps["checkSendAs"] = async (acc, alias) => {
      checks.push(alias);
      if (opts.check) return opts.check(acc, alias);
      return checkAlias(state.gmail as Pick<GmailClient, "getSendAs">, alias);
    };
    state.exec = { db: database, send, checkSendAs, now: () => new Date(clock) } satisfies ExecutorDeps;
    return { sends, checks };
  }
  async function approveVia(itemId: string) {
    const item = (await getOwnItem(database, userId, itemId))!;
    return redirectOf((await queue()).approveItemAction(form({ itemId, revision: String(item.revision), contentHash: item.contentHash })));
  }
  const itemPage = async (itemId: string, sp: Record<string, string> = {}) => {
    const { default: P } = (await import("@/app/(app)/queue/[itemId]/page")) as Page<{ params: Promise<{ itemId: string }>; searchParams: Promise<Record<string, string>> }>;
    return text(renderToStaticMarkup((await P({ params: Promise.resolve({ itemId }), searchParams: Promise.resolve(sp) })) as never));
  };
  const settingsSection = async () => {
    const { AssistantSection } = await import("@/app/(app)/settings/assistant-section");
    return renderToStaticMarkup(
      AssistantSection({ accounts: [{ id: account.id, email: "work@example.com", label: "business", active: true }], identities: await identitiesByAccount(database, userId) }),
    );
  };
  const noticeOf = (url: string) => new URL(url, ORIGIN).searchParams.get("notice");

  describe("review N1: the approve notice, end to end", () => {
    it("assistant item, alias no longer listed: notice=sender_unavailable, its own text, nothing sent, assistant turned off; approving again is blocked", async () => {
      await setUpAssistant();
      const itemId = await reply("assistant");
      state.gmail = gmailAnswering(() => ({ kind: "not_found" }));
      const ex = executor();
      tick();
      setNow();
      const url = await approveVia(itemId);
      expect(url).toBe(`/queue/${itemId}?notice=sender_unavailable`);
      expect(ex.sends).toHaveLength(0);
      expect(ex.checks).toEqual([ALIAS]);
      expect(await getOwnItem(database, userId, itemId)).toMatchObject({ status: "failed", errorCode: "sender_unavailable" });
      expect(await identityRow()).toMatchObject({ enabled: false, aliasState: "not_found" });
      const page = await itemPage(itemId, { notice: "sender_unavailable" });
      expect(page).toContain(NOTICE_SENDER_UNAVAILABLE);
      expect(page).not.toContain(NOTICE_FAILED);
      // Approving the failed item again: blocked before any check or send.
      const again = await approveVia(itemId);
      expect(noticeOf(again)).toBe("assistant_unavailable");
      expect(ex.sends).toHaveLength(0);
      expect(ex.checks).toEqual([ALIAS]);
    });

    it("assistant item, the check can't complete (503, then a throwing checker): notice=sender_check_failed, nothing sent, assistant unchanged (time included)", async () => {
      await setUpAssistant();
      const before = await identityRow();
      for (const make of [
        () => executor({ check: async () => ({ ok: false, code: "http_503" }) }),
        () =>
          executor({
            check: async () => {
              throw new Error("socket hang up");
            },
          }),
      ]) {
        const itemId = await reply("assistant");
        const ex = make();
        tick();
        setNow();
        expect(await approveVia(itemId)).toBe(`/queue/${itemId}?notice=sender_check_failed`);
        expect(ex.sends).toHaveLength(0);
        expect(await getOwnItem(database, userId, itemId)).toMatchObject({ status: "failed", errorCode: "sender_check_failed" });
        const page = await itemPage(itemId, { notice: "sender_check_failed" });
        expect(page).toContain(NOTICE_SENDER_CHECK_FAILED);
        expect(page).not.toContain(NOTICE_FAILED);
      }
      expect(await identityRow()).toEqual(before);
    });

    it("assistant item, verified: one check, then one send, notice=sent", async () => {
      await setUpAssistant();
      const itemId = await reply("assistant");
      state.gmail = gmailAnswering(() => FOUND());
      const ex = executor();
      expect(await approveVia(itemId)).toBe(`/queue/${itemId}?notice=sent`);
      expect(ex.checks).toEqual([ALIAS]);
      expect(ex.sends).toHaveLength(1);
    });

    it("owner items keep the old notices and never run the live check: sent, failed (any code, also one named like a sender code), unknown", async () => {
      await setUpAssistant(); // an available assistant on the same account must not matter
      const cases: [SendOutcome, string][] = [
        [{ kind: "succeeded", gmailMessageId: "g1", gmailThreadId: "gt" }, "sent"],
        [{ kind: "failed", code: "http_400", status: 400 }, "failed"],
        // A Gmail failure code can never be a sender code, but even if one were, an owner item's
        // notice would then be the sender text; record what happens.
        [{ kind: "failed", code: "sender_unavailable", status: 400 }, "sender_unavailable"],
        [{ kind: "unknown", code: "timeout", status: null }, "unknown"],
      ];
      for (const [outcome, notice] of cases) {
        const itemId = await reply();
        const ex = executor({
          send: () => outcome,
          check: async () => {
            throw new Error("the live check must not run for an owner item");
          },
        });
        expect(noticeOf(await approveVia(itemId))).toBe(notice);
        expect(ex.checks).toEqual([]);
        expect(ex.sends).toHaveLength(1);
      }
    });
  });

  describe("review F1: Settings warn= codes through the real actions and checkAlias", () => {
    it("warn= only for verified and pending (with Gmail's flags); never for not_found, mismatch, primary or a failed request", async () => {
      const save = async (answer: () => SendAsGet | Error) => {
        state.gmail = gmailAnswering(answer);
        return saveVia();
      };
      const recheck = async (answer: () => SendAsGet | Error) => {
        state.gmail = gmailAnswering(answer);
        return redirectOf((await settings()).recheckAssistantAction(form({ accountId: account.id })));
      };
      const unflagged = { treatAsAlias: false, hasReplyTo: true };
      // Definite answers without the alias entry: no warn, whatever Gmail's flags on another entry say.
      expect(await save(() => ({ kind: "not_found" }))).toBe("/settings?notice=assistant_saved#assistant");
      expect(await save(() => new SendAsMismatchError("settings.sendAs.get"))).toBe("/settings?notice=assistant_saved#assistant");
      expect(await save(() => FOUND({ isPrimary: true, ...unflagged }))).toBe("/settings?notice=assistant_saved#assistant");
      expect(await save(() => new GmailApiError(503, null, "settings.sendAs.get"))).toBe("/settings?notice=assistant_saved#assistant");
      expect(await recheck(() => ({ kind: "not_found" }))).toBe("/settings?notice=assistant_checked#assistant");
      expect(await recheck(() => FOUND({ isPrimary: true, ...unflagged }))).toBe("/settings?notice=assistant_checked#assistant");
      expect(await recheck(() => new GmailApiError(500, "backendError", "settings.sendAs.get"))).toBe("/settings?notice=assistant_checked#assistant");
      // The alias entry itself: the advisories.
      expect(await save(() => FOUND({ verificationStatus: "pending", ...unflagged }))).toBe("/settings?notice=assistant_saved&warn=treat_as_alias_reply_to#assistant");
      expect(await recheck(() => FOUND({ treatAsAlias: false, hasReplyTo: false }))).toBe("/settings?notice=assistant_checked&warn=treat_as_alias#assistant");
      expect(await recheck(() => FOUND({ treatAsAlias: true, hasReplyTo: true }))).toBe("/settings?notice=assistant_checked&warn=reply_to#assistant");
      expect(await recheck(() => FOUND())).toBe("/settings?notice=assistant_checked#assistant");
      // Turn on: a verified check gives its flags; any other result is refused, without a warn.
      const enable = async (answer: () => SendAsGet | Error) => {
        state.gmail = gmailAnswering(answer);
        return redirectOf((await settings()).enableAssistantAction(form({ accountId: account.id })));
      };
      expect(await enable(() => FOUND({ treatAsAlias: false }))).toBe("/settings?notice=assistant_enabled&warn=treat_as_alias#assistant");
      for (const answer of [() => ({ kind: "not_found" }) as SendAsGet, () => new GmailApiError(503, null, "x")]) {
        await database.update(schema.assistantIdentities).set({ aliasState: "verified", enabled: false, aliasErrorCode: null });
        const url = await enable(answer);
        expect(url.startsWith("/settings?error="), url).toBe(true);
        expect(url).not.toContain("warn=");
      }
    });
  });

  describe("review S3: alias_checked_at is the time of the last definite check", () => {
    it("save, Check again, Turn on and the executor's live check move it only on a definite result; Settings shows that time", async () => {
      const checkedAt = async () => (await identityRow())!.aliasCheckedAt?.getTime() ?? null;
      setNow();
      state.gmail = gmailAnswering(() => FOUND());
      await saveVia();
      const t1 = clock;
      expect(await checkedAt()).toBe(t1);

      // Save again (same alias, different local-part case, new name): the request fails.
      tick();
      setNow();
      state.gmail = gmailAnswering(() => new GmailApiError(503, null, "settings.sendAs.get"));
      await saveVia({ aliasAddress: "Sam@example.com", displayName: "Samantha" });
      expect(await identityRow()).toMatchObject({ aliasState: "verified", aliasErrorCode: "http_503", displayName: "Samantha" });
      expect(await checkedAt()).toBe(t1);
      let html = await settingsSection();
      expect(text(html)).toContain("Gmail lists this address as a verified send-as address of this account, checked");
      expect(html).toContain(`dateTime="${new Date(t1).toISOString()}"`);
      expect(text(html)).toContain("The last check couldn't be completed: http_503");

      // Check again fails: unchanged. Check again definite (pending): moves, code cleared.
      tick();
      setNow();
      await redirectOf((await settings()).recheckAssistantAction(form({ accountId: account.id })));
      expect(await checkedAt()).toBe(t1);
      tick();
      setNow();
      const t2 = clock;
      state.gmail = gmailAnswering(() => FOUND({ verificationStatus: "pending" }));
      await redirectOf((await settings()).recheckAssistantAction(form({ accountId: account.id })));
      expect(await identityRow()).toMatchObject({ aliasState: "pending", aliasErrorCode: null });
      expect(await checkedAt()).toBe(t2);

      // Verified again, then Turn on with a failed request: refused, time unchanged.
      tick();
      setNow();
      const t3 = clock;
      state.gmail = gmailAnswering(() => FOUND());
      await redirectOf((await settings()).recheckAssistantAction(form({ accountId: account.id })));
      expect(await checkedAt()).toBe(t3);
      tick();
      setNow();
      state.gmail = gmailAnswering(() => new GmailApiError(429, "rateLimitExceeded", "x"));
      expect(await redirectOf((await settings()).enableAssistantAction(form({ accountId: account.id })))).toBe("/settings?error=assistant_check_failed#assistant");
      expect(await identityRow()).toMatchObject({ enabled: false, aliasState: "verified" });
      expect(await checkedAt()).toBe(t3);

      // Turn on (verified) moves it; then the executor: a failed live check doesn't, a negative one does.
      tick();
      setNow();
      const t4 = clock;
      state.gmail = gmailAnswering(() => FOUND());
      await redirectOf((await settings()).enableAssistantAction(form({ accountId: account.id })));
      expect(await checkedAt()).toBe(t4);
      const itemId = await reply("assistant");
      tick();
      setNow();
      executor({ check: async () => ({ ok: false, code: "http_503" }) });
      await approveVia(itemId);
      expect(await checkedAt()).toBe(t4);
      const item2 = await reply("assistant");
      tick();
      setNow();
      const t5 = clock;
      state.gmail = gmailAnswering(() => ({ kind: "not_found" }));
      executor();
      await approveVia(item2);
      expect(await identityRow()).toMatchObject({ enabled: false, aliasState: "not_found" });
      expect(await checkedAt()).toBe(t5);

      // A different alias whose check fails was never checked: no state, no time, off.
      tick();
      setNow();
      state.gmail = gmailAnswering(() => new GmailApiError(503, null, "x"));
      await saveVia({ aliasAddress: "pa@example.com" });
      expect(await identityRow()).toMatchObject({ aliasAddress: "pa@example.com", aliasState: null, aliasCheckedAt: null, enabled: false, aliasErrorCode: "http_503" });
      html = await settingsSection();
      expect(text(html)).toContain("Not checked with Gmail yet.");
      expect(text(html)).toContain("The last check couldn't be completed: http_503");
      expect(html).not.toContain("dateTime=");
      // Back to the first alias, check fails again: compared with the stored (other) alias, so still never checked.
      await saveVia({ aliasAddress: ALIAS });
      expect(await identityRow()).toMatchObject({ aliasState: null, aliasCheckedAt: null });
    });
  });

  describe("owner Round 2 Q7: U+2019 typed into Settings, end to end", () => {
    it("name D{RSQ}Arcy and reference Ms O{RSQ}Neil: stored as typed, shown on Settings and the approval page, in the hash, RFC 2047 From, signature in the body", async () => {
      const name = `D${RSQ}Arcy`;
      const reference = `Ms O${RSQ}Neil`;
      await setUpAssistant({ displayName: name, ownerReference: reference });
      expect(await identityRow()).toMatchObject({ displayName: name, ownerReference: reference });
      const section = text(await settingsSection());
      expect(section).toContain(`${name} Executive Assistant, Example Company example.com`);

      const itemId = await reply("assistant");
      const item = (await getOwnItem(database, userId, itemId))!;
      const payload = emailSendPayload.parse(item.payload);
      expect(payload.sender).toEqual({ as: "assistant", address: ALIAS, name });
      expect(payload.signature?.text).toContain(name);
      expect(item.contentHash).toBe(contentHash(item.kind, account.id, item.payload));
      const page = await itemPage(itemId);
      expect(page).toContain(`${name} ${ALIAS}`);

      state.gmail = gmailAnswering(() => FOUND());
      const ex = executor();
      expect(await approveVia(itemId)).toBe(`/queue/${itemId}?notice=sent`);
      expect(ex.sends).toHaveLength(1);
      const raw = Buffer.from(ex.sends[0]!.raw, "base64url").toString("utf8");
      const head = raw.slice(0, raw.indexOf("\r\n\r\n"));
      const fromLines = head.split("\r\n").filter((l) => l.startsWith("From:"));
      expect(fromLines).toEqual([`From: =?UTF-8?B?${Buffer.from(name, "utf8").toString("base64")}?= <${ALIAS}>`]);
      expect([...head].every((c) => c.charCodeAt(0) < 0x80)).toBe(true);
      const body = Buffer.from(raw.slice(raw.indexOf("\r\n\r\n") + 4).replace(/\r\n/g, ""), "base64").toString("utf8");
      expect(body).toContain(`Wednesday works.`);
      expect(body).toContain(`${name}\r\nExecutive Assistant, Example Company\r\nexample.com`);
      // The owner reference is never in the message.
      expect(raw.includes(reference) || body.includes(reference)).toBe(false);
    });

    it("Settings refuses U+2018 / U+201C / a leading U+2019 with the message that names both apostrophes; nothing is stored", async () => {
      const { ASSISTANT_ERRORS } = await import("@/app/(app)/settings/assistant-section");
      state.gmail = gmailAnswering(() => FOUND());
      for (const bad of [`D${String.fromCodePoint(0x2018)}Arcy`, `D${String.fromCodePoint(0x201c)}Arcy`, `${RSQ}Arcy`]) {
        expect(await saveVia({ displayName: bad })).toBe("/settings?error=assistant_name_invalid#assistant");
        expect(await saveVia({ ownerReference: bad })).toBe("/settings?error=assistant_reference_invalid#assistant");
      }
      expect(await identityRow()).toBeNull();
      expect(ASSISTANT_ERRORS.assistant_name_invalid).toContain(`apostrophes (' or ${RSQ})`);
      expect(ASSISTANT_ERRORS.assistant_reference_invalid).toContain(`apostrophes (' or ${RSQ})`);
    });
  });
});

describe("tester r3 (review N3, owner Round 2 Q8): the Suggest form's preselected sender, full matrix (no database)", () => {
  const THREAD = "00000000-0000-4000-8000-0000000000a1";
  const PARENT = "00000000-0000-4000-8000-0000000000a2";
  const OLD_PARENT = "00000000-0000-4000-8000-0000000000a3";
  const SET = "00000000-0000-4000-8000-0000000000a4";
  const assistantChoice = { name: "Sam", address: ALIAS };
  const radios = (html: string) =>
    [...html.matchAll(/<input[^>]*>/g)]
      .map((m) => m[0])
      .filter((t) => t.includes('name="sendAs"'))
      .map((t) => `${/value="([a-z]+)"/.exec(t)![1]}${t.includes('checked=""') ? "*" : ""}`);
  it("assistant preselected only for a current assistant set while the assistant is available; Me otherwise; no radio without an assistant; no form when capped or not configured", async () => {
    const { SuggestedReplies } = await import("@/app/(app)/inbox/[threadId]/suggested-replies");
    const rows: string[] = [];
    for (const sender of ["assistant", "me", undefined] as const) {
      for (const which of ["current", "outdated", "none"] as const) {
        for (const avail of [true, false]) {
          for (const mode of ["ok", "capped", "unconfigured"] as const) {
            const set =
              which === "none"
                ? null
                : { id: SET, threadId: THREAD, parentMessageId: which === "current" ? PARENT : OLD_PARENT, suggestions: ["Yes."], ...(sender ? { sender } : {}), createdAt: new Date(0) };
            if (which === "none" && sender !== undefined) continue;
            const html = renderToStaticMarkup(
              SuggestedReplies({
                threadId: THREAD,
                parentMessageId: PARENT,
                set,
                configured: mode !== "unconfigured",
                capped: mode === "capped",
                ownerAddress: "work@example.com",
                assistant: avail ? assistantChoice : null,
              }),
            );
            const r = radios(html);
            let expected: string[];
            if (mode !== "ok" || !avail) expected = [];
            else if (which === "current" && sender === "assistant") expected = ["me", "assistant*"];
            else expected = ["me*", "assistant"];
            rows.push(`${sender}/${which}/${avail}/${mode}: ${r.join(",")}`);
            expect(r, `${sender}/${which}/avail=${avail}/${mode}`).toEqual(expected);
          }
        }
      }
    }
    expect(rows.length).toBe(42);
  });
});
