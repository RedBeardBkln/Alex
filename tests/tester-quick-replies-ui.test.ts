import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "./setup-env";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { proposeTemplateReply } from "@/lib/approvals/service";
import { createTemplate } from "@/lib/quick-replies/templates";
import { storeSignatureRead } from "@/lib/signatures/refresh";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// Quick replies QR1 (tester, round 1), AC 8 and 10 through the real pages: the approval page of a
// template item shows the template text, the signature line and text, the quote, the invisible-
// character warning, the new-messages warning with its required tick, and the approve form (the
// owner still approves there); the thread page posts the owner's own sent email as the parent when
// it is the newest visible message (Q-B) and skips a newer Spam message. Only the session, next/*
// and db() are mocked.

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
const cp = (...c: number[]) => String.fromCodePoint(...c);

describe.skipIf(!testDbUrl)("tester: quick reply pages (Postgres)", () => {
  let client: Awaited<ReturnType<typeof openTestDb>>["client"];
  let database: Database;
  let userId: string;
  let account: ConnectedAccount;
  let at = Date.UTC(2026, 10, 30, 12);
  let n = 0;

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
  });

  async function makeThread() {
    n += 1;
    const [t] = await database
      .insert(schema.mailThreads)
      .values({ userId, accountId: account.id, gmailThreadId: `ugt${n}`, subject: "Offer", lastMessageAt: new Date(at), messageCount: 1, inInbox: true, hasUnread: false })
      .returning();
    return t!;
  }
  async function addMessage(threadId: string, gmailThreadId: string, over: Partial<typeof schema.mailMessages.$inferInsert> = {}) {
    n += 1;
    const [m] = await database
      .insert(schema.mailMessages)
      .values({
        userId,
        accountId: account.id,
        threadId,
        gmailMessageId: `ugm${n}`,
        gmailThreadId,
        internalDate: new Date((at += 60_000)),
        labelIds: ["INBOX"],
        isSent: false,
        subject: "Offer",
        fromHeader: "Vendor <vendor@example.org>",
        toHeader: "work@example.com",
        dateHeader: "Mon, 30 Nov 2026 12:00:00 +0000",
        rfc822MessageId: `<um${n}@example.org>`,
        headers: [],
        bodyText: "QUOTED-ORIGINAL-TEXT",
        renderKind: "text",
        renderedText: "QUOTED-ORIGINAL-TEXT",
        ...over,
      })
      .returning();
    return m!;
  }
  const itemPage = async (itemId: string) => {
    const { default: P } = (await import("@/app/(app)/queue/[itemId]/page")) as Page<{ params: Promise<{ itemId: string }>; searchParams: Promise<Record<string, string>> }>;
    return renderToStaticMarkup((await P({ params: Promise.resolve({ itemId }), searchParams: Promise.resolve({}) })) as never);
  };
  const threadPage = async (threadId: string) => {
    const { default: P } = (await import("@/app/(app)/inbox/[threadId]/page")) as Page<{ params: Promise<{ threadId: string }>; searchParams: Promise<Record<string, string>> }>;
    return renderToStaticMarkup((await P({ params: Promise.resolve({ threadId }), searchParams: Promise.resolve({}) })) as never);
  };
  const quickBlock = (html: string) => {
    const s = html.indexOf('<section id="quick-replies"');
    return s < 0 ? "" : html.slice(s, html.indexOf("</section>", s));
  };

  it("approval page of a template item: text, signature, quote, invisible and new-message warnings, the tick and the approve form", async () => {
    await storeSignatureRead(database, account, { ok: true, state: "set", text: "SIG-LINE-ONE\nExample Co" }, new Date(at));
    const t = await makeThread();
    const parent = await addMessage(t.id, t.gmailThreadId);
    const tpl = await createTemplate(database, userId, { title: "No thanks", body: `Not interested${cp(0x200b)}, thank you.` });
    if (!tpl.ok) throw new Error("setup");
    // A newer message is stored after the page was shown and before the click (AC 8).
    await addMessage(t.id, t.gmailThreadId, { bodyText: "Another follow-up." });
    const r = await proposeTemplateReply(database, { userId, threadId: t.id, parentMessageId: parent.id, templateId: tpl.templateId });
    if (!r.ok) throw new Error(r.error);
    const html = await itemPage(r.itemId);
    const s = text(html);
    expect(s).toContain("Quick reply");
    expect(s).toContain(`Not interested${cp(0x200b)}, thank you.`);
    expect(s).toContain("Includes your Gmail signature (plain text).");
    expect(s).toContain("SIG-LINE-ONE");
    expect(s).toContain("QUOTED-ORIGINAL-TEXT");
    expect(s).toMatch(/The message contains 1 invisible, control or text-direction character/);
    expect(s).toContain("New messages arrived in this thread since this was written.");
    expect(html).toMatch(/<input[^>]*name="ackThreadChange"[^>]*>/);
    expect(html.match(/<input[^>]*name="ackThreadChange"[^>]*>/)![0]).toMatch(/ required/);
    expect(s).toContain("Approve and send");
    expect(s).not.toContain("Written by AI");
    // The approve button is on this page (nothing was sent from the thread page).
    expect(html).toMatch(/name="itemId" value="[^"]*"/);
    expect(s).toMatch(/Approve/);
  });

  it("thread page: the block posts the owner's own sent email when it is the newest visible message (Q-B), and skips a newer Spam message", async () => {
    await createTemplate(database, userId, { title: "Follow up", body: "Any news?" });
    const t = await makeThread();
    await addMessage(t.id, t.gmailThreadId);
    const sent = await addMessage(t.id, t.gmailThreadId, { isSent: true, labelIds: ["SENT"], fromHeader: "Me <work@example.com>", toHeader: "Vendor <vendor@example.org>" });
    await addMessage(t.id, t.gmailThreadId, { labelIds: ["SPAM"] });
    const block = quickBlock(await threadPage(t.id));
    expect(block).not.toBe("");
    const parents = [...block.matchAll(/name="parentMessageId" value="([^"]+)"/g)].map((m) => m[1]);
    expect(parents).toEqual([sent.id]);
    // Only the three ids are posted from the block.
    const names = [...new Set([...block.matchAll(/name="([^"]+)"/g)].map((m) => m[1]))].sort();
    expect(names).toEqual(["parentMessageId", "templateId", "threadId"]);
  });
});
