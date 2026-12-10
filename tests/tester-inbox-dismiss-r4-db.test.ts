import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import "./setup-env";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";
import type { Database } from "@/db";
import type { ConnectedAccount } from "@/db/schema";
import { listInboxThreads, recomputeThread } from "@/lib/gmail/store";
import { GOOGLE_SCOPES } from "@/lib/google";
import { archiveThread, type ArchiveDeps } from "@/lib/inbox/archive";
import { dismissThread, hasNewerIncoming, listDismissedThreads, threadDismissalState } from "@/lib/inbox/dismissals";
import { makeGoogleAccount, makeUser, openTestDb, testDbUrl } from "./test-db";

// Tester (inbox-dismiss-archive, round 4): security review N2. The user_id filters in
// src/lib/inbox/visibility.ts, hasNewerIncoming and the listDismissedThreads sender subquery mean a
// mail_messages row of ANOTHER user that carries the same thread_id (impossible through ingestion,
// but the separate FKs allow it) never affects the first user's stale guard, Inbox visibility,
// Dismissed tab or sender. Without the filters each assertion below flips. Constructed data only.

const MIN = 60_000;

describe.skipIf(!testDbUrl)("tester r4: a second user's message in the same thread_id is ignored (N2)", () => {
  let client: Awaited<ReturnType<typeof openTestDb>>["client"];
  let database: Database;
  let userA: string;
  let userB: string;
  let accA: ConnectedAccount;
  let accB: ConnectedAccount;
  let base: number;
  let gid = 0;
  let modifyCalls: number;

  beforeAll(async () => {
    ({ client, database } = await openTestDb());
  });
  afterAll(async () => {
    await client.end();
  });
  beforeEach(async () => {
    await database.delete(schema.users);
    userA = (await makeUser(database, "owner-a@example.com")).id;
    userB = (await makeUser(database, "owner-b@example.com")).id;
    accA = await googleAccount(userA, "a@example.com");
    accB = await googleAccount(userB, "b@example.com");
    base = Date.now() - 60 * MIN;
    modifyCalls = 0;
  });

  async function googleAccount(uid: string, email: string) {
    const acc = await makeGoogleAccount(database, uid, { email });
    const [row] = await database.update(schema.connectedAccounts).set({ scopes: Object.values(GOOGLE_SCOPES) }).where(eq(schema.connectedAccounts.id, acc.id)).returning();
    return row!;
  }

  const deps = (): ArchiveDeps => ({
    db: database,
    modify: async () => {
      modifyCalls += 1;
      return { kind: "ok" };
    },
    tokenFor: () => async () => "token",
    // H2a (coder, plan v1.1 A.7 names this file): ArchiveDeps gained the read-only label reader.
    reader: () => ({ getMessageMinimal: async (id: string) => ({ id, threadId: "t", labelIds: [] }) }),
  });

  async function addMessage(threadId: string, gt: string, acc: ConnectedAccount, at: number, from: string) {
    gid += 1;
    await database.insert(schema.mailMessages).values({
      userId: acc.userId,
      accountId: acc.id,
      threadId,
      gmailMessageId: `r4gm${gid}`,
      gmailThreadId: gt,
      internalDate: new Date(base + at),
      labelIds: ["INBOX", "UNREAD"],
      isSent: false,
      subject: "Lunch",
      fromHeader: from,
      toHeader: "a@example.com",
      rfc822MessageId: `<r4g${gid}@example.org>`,
      headers: [],
      bodyText: "Are you free on Wednesday?",
    });
  }

  /** User A's thread with one incoming message at `base`; returns its id and seen time. */
  async function threadA() {
    gid += 1;
    const gt = `r4gt${gid}`;
    const [t] = await database
      .insert(schema.mailThreads)
      .values({ userId: userA, accountId: accA.id, gmailThreadId: gt, subject: "Lunch", lastMessageAt: new Date(base), messageCount: 1, inInbox: true, hasUnread: false })
      .returning();
    await addMessage(t!.id, gt, accA, 0, "Alice <alice@example.org>");
    await recomputeThread(database, t!.id);
    const seen = (await database.select().from(schema.mailThreads).where(eq(schema.mailThreads.id, t!.id)))[0]!.lastMessageAt;
    return { id: t!.id, gt, seen };
  }

  /** A newer incoming message stored under user B (and B's account) with A's thread_id. */
  const foreignNewer = (t: { id: string; gt: string }) => addMessage(t.id, t.gt, accB, 10 * MIN, "Mallory <mallory@example.net>");

  it("hasNewerIncoming: the stale guard ignores the other user's newer message (and sees it for that user)", async () => {
    const t = await threadA();
    await foreignNewer(t);
    // H2a (coder, B37): hasNewerIncoming takes one object argument now; same assertions.
    expect(await hasNewerIncoming(database, { userId: userA, threadId: t.id, seen: t.seen })).toBe(false);
    // Positive control: the row is there and newer; only the user filter hides it.
    expect(await hasNewerIncoming(database, { userId: userB, threadId: t.id, seen: t.seen })).toBe(true);
  });

  it("Dismiss and Archive are not refused as stale because of the other user's message", async () => {
    const t1 = await threadA();
    await foreignNewer(t1);
    expect(await dismissThread(database, { userId: userA, threadId: t1.id, seen: t1.seen })).toBe("dismissed");
    const t2 = await threadA();
    await foreignNewer(t2);
    expect(await archiveThread(deps(), { userId: userA, threadId: t2.id, seen: t2.seen })).toBe("archived");
    expect(modifyCalls).toBe(1);
  });

  it("another user's dismissed row carrying A's thread_id doesn't hide A's conversation (vd.user_id)", async () => {
    const t = await threadA();
    await database
      .insert(schema.threadDismissals)
      .values({ threadId: t.id, userId: userB, accountId: accB.id, kind: "dismissed", throughAt: new Date(base + 60 * MIN) });
    expect((await listInboxThreads(database, userA, { limit: 100 })).map((r) => r.id)).toContain(t.id);
    expect(await threadDismissalState(database, userA, t.id)).toBe("none");
    expect(await listDismissedThreads(database, userA, { limit: 100 })).toEqual([]);
  });

  it("a dismissed conversation stays hidden and listed; an archived one stays listed; sender is A's own", async () => {
    const d = await threadA();
    const a = await threadA();
    expect(await dismissThread(database, { userId: userA, threadId: d.id, seen: d.seen })).toBe("dismissed");
    expect(await archiveThread(deps(), { userId: userA, threadId: a.id, seen: a.seen })).toBe("archived");
    // Now the other user's newer incoming message lands in both thread ids.
    await foreignNewer(d);
    await foreignNewer(a);

    const inbox = (await listInboxThreads(database, userA, { limit: 100 })).map((r) => r.id);
    expect(inbox).not.toContain(d.id); // threadCurrentlyDismissed: not superseded by B's message
    expect(await threadDismissalState(database, userA, d.id)).toBe("dismissed"); // dismissalListed
    expect(await threadDismissalState(database, userA, a.id)).toBe("archived");

    const tab = await listDismissedThreads(database, userA, { limit: 100 });
    expect(tab.map((r) => [r.id, r.kind]).sort()).toEqual(
      [
        [d.id, "dismissed"],
        [a.id, "archived"],
      ].sort(),
    );
    // The sender subquery reads only A's messages (B's is newer and would otherwise win).
    for (const r of tab) expect(r.sender).toBe("Alice <alice@example.org>");

    // Positive control: the same kind of newer incoming message under A does bring both back.
    await addMessage(d.id, d.gt, accA, 20 * MIN, "Alice <alice@example.org>");
    await addMessage(a.id, a.gt, accA, 20 * MIN, "Alice <alice@example.org>");
    expect(await threadDismissalState(database, userA, d.id)).toBe("none");
    expect(await threadDismissalState(database, userA, a.id)).toBe("none");
    expect(await listDismissedThreads(database, userA, { limit: 100 })).toEqual([]);
    expect((await listInboxThreads(database, userA, { limit: 100 })).map((r) => r.id)).toContain(d.id);
  });
});
