import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import "./setup-env";
import { eq } from "drizzle-orm";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { proposeTemplateReply } from "@/lib/approvals/service";
import { createTemplate, TEMPLATE_LIMIT } from "@/lib/quick-replies/templates";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// Quick replies QR1 (coder): what the owner sees. The thread page block (forms post only three ids;
// help, empty state and fixed error text), the Settings section (forms, limit, fixed messages) and
// the "Quick reply" badge on the approval page and the queue list. Pages are rendered for real; only
// the session and next/* are mocked. DB parts run against TEST_DATABASE_URL.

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

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .replace(/ ([.,:;)])/g, "$1")
    .trim();
const names = (html: string) => [...html.matchAll(/name="([^"]+)"/g)].map((m) => m[1]);
type Page<P> = { default: (props: P) => Promise<ReactNode> };

const T = "00000000-0000-4000-8000-0000000000a1";
const P = "00000000-0000-4000-8000-0000000000a2";

describe("thread page block (QuickReplies)", () => {
  it("one form per template posting only threadId, parentMessageId and templateId; title on the button; a cut preview; the help line", async () => {
    const { QuickReplies, QUICK_REPLY_HELP } = await import("@/app/(app)/inbox/[threadId]/quick-replies");
    const long = `Not interested, <b>but</b> thank you anyway. ${"x".repeat(200)}`;
    const html = renderToStaticMarkup(
      QuickReplies({
        threadId: T,
        parentMessageId: P,
        templates: [
          { id: "00000000-0000-4000-8000-0000000000b1", title: "No <thanks>", body: long, position: 0 },
          { id: "00000000-0000-4000-8000-0000000000b2", title: "Yes", body: "Sounds good.", position: 1 },
        ],
      }),
    );
    expect(html).toContain('id="quick-replies"');
    expect((html.match(/<form/g) ?? []).length).toBe(2);
    expect(names(html)).toEqual(["threadId", "parentMessageId", "templateId", "threadId", "parentMessageId", "templateId"]);
    expect(html).toContain(`name="threadId" value="${T}"`);
    expect(html).toContain(`name="parentMessageId" value="${P}"`);
    expect(html).toContain('name="templateId" value="00000000-0000-4000-8000-0000000000b2"');
    expect(html).toContain("No &lt;thanks&gt;");
    expect(html).not.toContain("<b>but</b>");
    const t = text(html);
    expect(t).toContain(QUICK_REPLY_HELP);
    // QR2 (quick-replies 01a Round 3, Q-B): the corrected help line.
    expect(QUICK_REPLY_HELP).toBe(
      "Saves a reply for your approval, to the same people as Reply, with your Gmail signature (when Alex has a copy) and the quoted message. Nothing is sent until you approve it.",
    );
    expect(t).toContain(`Not interested, <b>but</b> thank you anyway. ${"x".repeat(140 - 45)}…`);
    expect(t).not.toContain("x".repeat(140 - 45 + 1));
    expect(t).toContain("Sounds good.");
    expect(html).not.toContain('role="alert"');
  });

  it("no templates: a link to /settings#quick-replies (never a /settings/ path)", async () => {
    const { QuickReplies } = await import("@/app/(app)/inbox/[threadId]/quick-replies");
    const html = renderToStaticMarkup(QuickReplies({ threadId: T, parentMessageId: P, templates: [] }));
    expect(text(html)).toContain("No quick replies yet. Add them in Settings.");
    expect(html).toContain('href="/settings#quick-replies"');
    expect(html).not.toContain("<form");
  });

  it("qr_error shows fixed text for known codes only", async () => {
    const { QuickReplies, QUICK_REPLY_ERRORS } = await import("@/app/(app)/inbox/[threadId]/quick-replies");
    for (const [code, msg] of Object.entries(QUICK_REPLY_ERRORS)) {
      const html = renderToStaticMarkup(QuickReplies({ threadId: T, parentMessageId: P, templates: [], error: code }));
      expect(html).toContain('role="alert"');
      expect(text(html)).toContain(msg);
    }
    expect(QUICK_REPLY_ERRORS.stale).toBe("The message changed. Reload and try again.");
    for (const code of ["constructor", "__proto__", "toString", "<script>", "nope"]) {
      expect(renderToStaticMarkup(QuickReplies({ threadId: T, parentMessageId: P, templates: [], error: code }))).not.toContain('role="alert"');
    }
  });
});

describe.skipIf(!testDbUrl)("pages with Postgres", () => {
  let client: Awaited<ReturnType<typeof openTestDb>>["client"];
  let database: Database;
  let userId: string;
  let account: ConnectedAccount;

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

  const settingsPage = async (q: Record<string, string> = {}) => {
    const { default: SettingsPage } = (await import("@/app/(app)/settings/page")) as Page<{ searchParams: Promise<Record<string, string>> }>;
    return renderToStaticMarkup((await SettingsPage({ searchParams: Promise.resolve(q) })) as never);
  };
  const threadPage = async (threadId: string, q: Record<string, string> = {}) => {
    const { default: ThreadPage } = (await import("@/app/(app)/inbox/[threadId]/page")) as Page<{ params: Promise<{ threadId: string }>; searchParams: Promise<Record<string, string>> }>;
    return renderToStaticMarkup((await ThreadPage({ params: Promise.resolve({ threadId }), searchParams: Promise.resolve(q) })) as never);
  };
  const itemPage = async (itemId: string) => {
    const { default: QueueItemPage } = (await import("@/app/(app)/queue/[itemId]/page")) as Page<{ params: Promise<{ itemId: string }>; searchParams: Promise<Record<string, string>> }>;
    return renderToStaticMarkup((await QueueItemPage({ params: Promise.resolve({ itemId }), searchParams: Promise.resolve({}) })) as never);
  };
  const queuePage = async () => {
    const { default: QueuePage } = (await import("@/app/(app)/queue/page")) as Page<{ searchParams: Promise<Record<string, string>> }>;
    return renderToStaticMarkup((await QueuePage({ searchParams: Promise.resolve({}) })) as never);
  };
  async function thread(labels: string[][]) {
    const [t] = await database
      .insert(schema.mailThreads)
      .values({ userId, accountId: account.id, gmailThreadId: `gt${labels.length}x${Math.random().toString(36).slice(2)}`, subject: "Lunch", lastMessageAt: new Date(), messageCount: labels.length, inInbox: true, hasUnread: false })
      .returning();
    const ids: string[] = [];
    let at = Date.UTC(2026, 10, 30, 12);
    for (const l of labels) {
      const [m] = await database
        .insert(schema.mailMessages)
        .values({
          userId,
          accountId: account.id,
          threadId: t!.id,
          gmailMessageId: `gm-${Math.random()}`,
          gmailThreadId: t!.gmailThreadId,
          internalDate: new Date((at += 60_000)),
          labelIds: l,
          isSent: false,
          subject: "Lunch",
          fromHeader: "Alice <alice@example.org>",
          toHeader: "work@example.com",
          headers: [],
          bodyText: "Are you free?",
          renderKind: "text",
          renderedText: "Are you free?",
        })
        .returning();
      ids.push(m!.id);
    }
    return { threadId: t!.id, messageIds: ids };
  }

  it("Settings: help text, one edit/move/delete form set per template, the add form, and the limit text at 20", async () => {
    let html = await settingsPage();
    let t = text(html);
    expect(html).toContain('id="quick-replies"');
    expect(t).toContain(
      "Short replies you can save for approval with one click on a conversation. The same list is used for every account. Alex adds your Gmail signature (when it has a copy) and the quoted message, so don't add a sign-off.",
    );
    expect(t).toContain("Add your first quick reply");
    expect(html).toMatch(/<input maxLength="60" required=""[^>]*name="title"/);
    expect(html).toMatch(/<textarea name="body" maxLength="2000" required=""/);

    await createTemplate(database, userId, { title: "No <b>", body: "Not interested, but thank you anyway." });
    await createTemplate(database, userId, { title: "Later", body: "I'll get back to you." });
    html = await settingsPage({ notice: "template_added" });
    t = text(html);
    expect(t).toContain("Quick reply added.");
    expect(html).toContain('value="No &lt;b&gt;"');
    expect(html).not.toContain("<b>");
    expect(t).toContain("Yes, delete this quick reply");
    expect(names(html).filter((n) => n === "templateId")).toHaveLength(6);
    expect(names(html).filter((n) => n === "direction")).toHaveLength(4);
    // Up is disabled on the first, Down on the last.
    const moveButtons = [...html.matchAll(/<button[^>]*>/g)].map((m) => m[0]).filter((b) => b.includes("name=\"direction\""));
    expect(moveButtons).toHaveLength(4);
    expect(moveButtons.filter((b) => b.includes("disabled=\"\"")).map((b) => /value="(up|down)"/.exec(b)?.[1])).toEqual(["up", "down"]);
    expect(t).toContain("Add a quick reply");

    for (let i = 2; i < TEMPLATE_LIMIT; i++) await createTemplate(database, userId, { title: `T${i}`, body: "b" });
    t = text(await settingsPage({ error: "limit_reached" }));
    expect(t).toContain("You have 20 quick replies, the most Alex keeps. Delete one to add another.");
    expect(t).not.toContain("Add a quick reply");

    for (const [code, msg] of [
      ["title_too_long", "A quick reply's title can be at most 60 characters. Nothing was saved."],
      ["body_too_long", "A quick reply's text can be at most 2,000 characters. Nothing was saved."],
      ["confirm_delete", "Tick “Yes, delete this quick reply” to delete it. Nothing was deleted."],
      ["template_gone", "That quick reply no longer exists. Nothing was changed."],
    ]) {
      expect(text(await settingsPage({ error: code! }))).toContain(msg);
    }
    expect(await settingsPage({ error: "constructor" })).not.toContain('role="alert"');
  });

  it("thread page: the block posts the newest visible message; hidden on a Trash-only thread; also shown with the reply form open", async () => {
    await createTemplate(database, userId, { title: "No thanks", body: "Not interested." });
    const { threadId, messageIds } = await thread([["INBOX"], ["INBOX"], ["TRASH"]]);
    let html = await threadPage(threadId);
    expect(html).toContain('id="quick-replies"');
    expect(html).toContain(`name="parentMessageId" value="${messageIds[1]}"`);
    expect(text(html)).toContain("No thanks");
    html = await threadPage(threadId, { reply: "1" });
    expect(html).toContain('id="quick-replies"');
    expect(text(await threadPage(threadId, { qr_error: "template_gone" }))).toContain("That quick reply no longer exists. Nothing was saved.");

    const trash = await thread([["TRASH"]]);
    expect(await threadPage(trash.threadId)).not.toContain('id="quick-replies"');
  });

  it("thread page with no templates links to Settings", async () => {
    const { threadId } = await thread([["INBOX"]]);
    const html = await threadPage(threadId);
    expect(html).toContain('href="/settings#quick-replies"');
  });

  it("approval page and queue list show the Quick reply badge for a template item only", async () => {
    const r = await createTemplate(database, userId, { title: "No thanks", body: "Not interested." });
    const templateId = (r as { templateId: string }).templateId;
    const { threadId, messageIds } = await thread([["INBOX"]]);
    const res = await proposeTemplateReply(database, { userId, threadId, parentMessageId: messageIds[0]!, templateId });
    expect(res).toEqual({ ok: true, itemId: expect.any(String) });
    const itemId = (res as { itemId: string }).itemId;
    let t = text(await itemPage(itemId));
    expect(t).toContain("Quick reply");
    expect(t).toContain("Not interested.");
    expect(t).not.toContain("Written by AI");
    expect(text(await queuePage())).toContain("Quick reply");

    await database.update(schema.approvalItems).set({ origin: null }).where(eq(schema.approvalItems.id, itemId));
    t = text(await itemPage(itemId));
    expect(t).not.toContain("Quick reply");
    expect(text(await queuePage())).not.toContain("Quick reply");
  });
});
