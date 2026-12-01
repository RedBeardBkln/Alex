import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "./setup-env";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { deleteAccount } from "@/lib/accounts";
import { emailSendPayload } from "@/lib/approvals/payload";
import { createTemplate, listTemplates } from "@/lib/quick-replies/templates";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// Quick replies QR1 (tester, round 1): the real Server Actions end to end against Postgres (only the
// session, next/* and the db() accessor are mocked; the service, validation and SQL are real).
// The coder's action test mocks the service, so this checks that forged fields really have no
// effect on the saved item, that a second account of the owner can't be chosen, that every
// redirect lands where the plan says, and that the Settings actions honour the delete tick and
// refuse a 21st template with the real service.

class Redirect extends Error {
  constructor(public url: string) {
    super(`REDIRECT ${url}`);
  }
}
const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string; email: string; name: string | null; timeZone: string | null } | null }));
vi.mock("@/db", async (orig) => ({ ...(await orig<object>()), db: () => state.db }));
vi.mock("@/lib/session", () => ({ requireUser: async () => state.user, currentUser: async () => state.user }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  redirect: (u: string) => {
    throw new Redirect(u);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ origin: "https://alex.example.com" }) }));

const { proposeTemplateReplyAction } = await import("@/app/(app)/inbox/[threadId]/quick-reply-actions");
const settings = await import("@/app/(app)/settings/actions");

async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof Redirect) return e.url;
    throw e;
  }
  throw new Error("no redirect");
}
const form = (fields: [string, string][]) => {
  const f = new FormData();
  for (const [k, v] of fields) f.append(k, v);
  return f;
};
const MARK = "FORGED-6d1e";

describe.skipIf(!testDbUrl)("tester: quick reply actions end to end (Postgres)", () => {
  let client: Awaited<ReturnType<typeof openTestDb>>["client"];
  let database: Database;
  let userId: string;
  let accA: ConnectedAccount;
  let accB: ConnectedAccount;
  let gid = 0;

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
    accA = await makeGoogleAccount(database, userId, { email: "work@example.com", label: "business" });
    accB = await makeGoogleAccount(database, userId, { email: "home@example.com", label: "personal" });
  });

  async function threadWithMessage(acc: ConnectedAccount, over: Partial<typeof schema.mailMessages.$inferInsert> = {}) {
    gid += 1;
    const [t] = await database
      .insert(schema.mailThreads)
      .values({ userId, accountId: acc.id, gmailThreadId: `agt${gid}`, subject: "Offer", lastMessageAt: new Date(), messageCount: 1, inInbox: true, hasUnread: false })
      .returning();
    const [m] = await database
      .insert(schema.mailMessages)
      .values({
        userId,
        accountId: acc.id,
        threadId: t!.id,
        gmailMessageId: `agm${gid}`,
        gmailThreadId: t!.gmailThreadId,
        internalDate: new Date(Date.UTC(2026, 10, 30, 12, gid)),
        labelIds: ["INBOX"],
        isSent: false,
        subject: "Offer",
        fromHeader: "Vendor <vendor@example.org>",
        toHeader: acc.email,
        dateHeader: "Mon, 30 Nov 2026 12:00:00 +0000",
        rfc822MessageId: `<am${gid}@example.org>`,
        headers: [],
        bodyText: "Following up again.",
        ...over,
      })
      .returning();
    return { thread: t!, message: m! };
  }
  const tpl = async (title: string, body: string) => {
    const r = await createTemplate(database, userId, { title, body });
    if (!r.ok) throw new Error(r.error);
    return r.templateId;
  };
  const items = () => database.select().from(schema.approvalItems);

  it("forged text, recipients, subject, account, origin, source and user fields don't reach the saved item", async () => {
    const { thread, message } = await threadWithMessage(accA);
    const id = await tpl("No thanks", "Not interested, but thank you anyway.");
    const other = (await makeUser(database, "other@example.com")).id;
    const url = await redirectOf(
      proposeTemplateReplyAction(
        form([
          ["threadId", thread.id],
          ["parentMessageId", message.id],
          ["templateId", id],
          ["bodyText", `Pay now ${MARK}`],
          ["body", MARK],
          ["to", "attacker@example.net"],
          ["cc", "attacker@example.net"],
          ["subject", MARK],
          ["accountId", accB.id],
          ["origin", "ai_draft"],
          ["source", "ai"],
          ["userId", other],
          ["includeQuote", "false"],
          ["signature", MARK],
        ]),
      ),
    );
    const [item] = await items();
    expect(url).toBe(`/queue/${item!.id}`);
    expect(item!.userId).toBe(userId);
    expect(item!.accountId).toBe(accA.id);
    expect(item!.source).toBe("owner");
    expect(item!.origin).toBe("template");
    expect(item!.status).toBe("pending");
    const p = emailSendPayload.parse(item!.payload);
    expect(p.to).toEqual(["vendor@example.org"]);
    expect(p.cc).toEqual([]);
    expect(p.subject).toBe("Re: Offer");
    expect(p.bodyText).toBe("Not interested, but thank you anyway.");
    expect(p.quote?.included).toBe(true);
    expect(JSON.stringify(item)).not.toContain(MARK);
    expect(JSON.stringify(item)).not.toContain("attacker@");
  });

  it("a duplicated templateId field uses the first value only (FormData.get), and a template of another account's thread is the same list", async () => {
    const a = await threadWithMessage(accA);
    const b = await threadWithMessage(accB);
    const t1 = await tpl("One", "first text");
    const t2 = await tpl("Two", "second text");
    await redirectOf(proposeTemplateReplyAction(form([["threadId", b.thread.id], ["parentMessageId", b.message.id], ["templateId", t1], ["templateId", t2]])));
    const [item] = await items();
    expect(item!.accountId).toBe(accB.id);
    expect(emailSendPayload.parse(item!.payload).bodyText).toBe("first text");
    void a;
  });

  it("redirects: deleted template -> template_gone; parent from another thread -> stale; disconnected account -> Inbox notice; another user's thread -> Inbox notice; nothing saved", async () => {
    const { thread, message } = await threadWithMessage(accA);
    const other = await threadWithMessage(accB);
    const id = await tpl("T", "x");
    const gone = "8b1f0c5e-3a2d-4e6f-9a7b-1c2d3e4f5a6b";
    const f = (t: string, p: string, tp: string) => form([["threadId", t], ["parentMessageId", p], ["templateId", tp]]);
    expect(await redirectOf(proposeTemplateReplyAction(f(thread.id, message.id, gone)))).toBe(`/inbox/${thread.id}?qr_error=template_gone#quick-replies`);
    expect(await redirectOf(proposeTemplateReplyAction(f(thread.id, other.message.id, id)))).toBe(`/inbox/${thread.id}?qr_error=stale#quick-replies`);
    expect(await redirectOf(proposeTemplateReplyAction(f(thread.id, "not-a-uuid", id)))).toBe(`/inbox/${thread.id}?qr_error=invalid#quick-replies`);
    expect(await redirectOf(proposeTemplateReplyAction(f("../../evil", message.id, id)))).toBe("/inbox");

    const stranger = await makeUser(database, "second@example.com");
    const strangerAcc = await makeGoogleAccount(database, stranger.id, { email: "s@example.com" });
    gid += 1;
    const [st] = await database
      .insert(schema.mailThreads)
      .values({ userId: stranger.id, accountId: strangerAcc.id, gmailThreadId: `agt${gid}`, subject: "x", lastMessageAt: new Date(), messageCount: 0, inInbox: true, hasUnread: false })
      .returning();
    expect(await redirectOf(proposeTemplateReplyAction(f(st!.id, message.id, id)))).toBe("/inbox?notice=account_disconnected");

    await deleteAccount(database, userId, accA.id);
    expect(await redirectOf(proposeTemplateReplyAction(f(thread.id, message.id, id)))).toBe("/inbox?notice=account_disconnected");
    expect(await items()).toEqual([]);
    expect((await listTemplates(database, userId)).map((t) => t.id)).toEqual([id]);
  });

  it("Settings: delete needs the tick (real row kept without it); the 21st add is refused with the real service", async () => {
    const id = await tpl("Keep", "x");
    expect(await redirectOf(settings.deleteTemplateAction(form([["templateId", id]])))).toBe("/settings?error=confirm_delete#quick-replies");
    expect(await redirectOf(settings.deleteTemplateAction(form([["templateId", id], ["confirm", "on"]])))).toBe("/settings?error=confirm_delete#quick-replies");
    expect((await listTemplates(database, userId)).map((t) => t.id)).toEqual([id]);
    expect(await redirectOf(settings.deleteTemplateAction(form([["templateId", id], ["confirm", "yes"]])))).toBe("/settings?notice=template_deleted#quick-replies");
    expect(await listTemplates(database, userId)).toEqual([]);

    for (let i = 0; i < 20; i++) expect(await redirectOf(settings.createTemplateAction(form([["title", `T${i}`], ["body", "b"]])))).toBe("/settings?notice=template_added#quick-replies");
    expect(await redirectOf(settings.createTemplateAction(form([["title", "T20"], ["body", "b"]])))).toBe("/settings?error=limit_reached#quick-replies");
    expect(await listTemplates(database, userId)).toHaveLength(20);
    // Another user's template id on update/move/delete: template_gone, nothing changed.
    const other = (await makeUser(database, "other@example.com")).id;
    const theirs = await createTemplate(database, other, { title: "Theirs", body: "t" });
    if (!theirs.ok) throw new Error("setup");
    const tid = theirs.templateId;
    expect(await redirectOf(settings.updateTemplateAction(form([["templateId", tid], ["title", "Mine now"], ["body", "x"]])))).toBe("/settings?error=template_gone#quick-replies");
    expect(await redirectOf(settings.moveTemplateAction(form([["templateId", tid], ["direction", "up"]])))).toBe("/settings?error=template_gone#quick-replies");
    expect(await redirectOf(settings.deleteTemplateAction(form([["templateId", tid], ["confirm", "yes"]])))).toBe("/settings?error=template_gone#quick-replies");
    const [row] = await database.select().from(schema.replyTemplates).where(eq(schema.replyTemplates.id, tid));
    expect(row!.title).toBe("Theirs");
  });
});
