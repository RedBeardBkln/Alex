"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { db } from "@/db";
import { archiveDeps, archiveThread, unarchiveThread } from "@/lib/inbox/archive";
import { dismissalRow, dismissThread, restoreDismissed, SEEN_FUTURE_MS } from "@/lib/inbox/dismissals";
import { guardedWrite } from "@/lib/tasks/errors";
import { requireActionUser } from "../action-guard";

/**
 * Dismiss, Archive and Restore (also Undo) on the Inbox and the thread page (inbox-dismiss-archive,
 * plan §4.3). Each action checks sign-in and the strict Origin first. Only three fields are read:
 * `threadId` (a uuid), `seen` (the page's newest message time, Dismiss and Archive only) and `from`
 * (one of four fixed views). Redirects are built from those fixed values only, and results are
 * shown as allowlisted notice keys (never echoed text). Archive is the owner's click: it is the only
 * path to the Gmail label change, through src/lib/inbox/archive.ts. Dismiss never touches Gmail.
 * Every call that writes is wrapped by guardedWrite (content-free logging); redirects are outside it.
 */

const uuid = z.uuid();
const fromSchema = z.enum(["all", "needs_reply", "dismissed", "thread"]).catch("all");
type From = z.infer<typeof fromSchema>;
const seenSchema = z.iso.datetime({ offset: true });

const LIST_PATH: Record<Exclude<From, "thread">, string> = {
  all: "/inbox",
  needs_reply: "/inbox?view=needs_reply",
  dismissed: "/inbox?view=dismissed",
};

function field(formData: FormData, name: string): string | undefined {
  const v = formData.get(name);
  return typeof v === "string" ? v : undefined;
}

/** A list view with extra query parameters (only fixed keys, uuids and notice keys). */
function listUrl(from: From, query: string): string {
  const base = LIST_PATH[from === "thread" ? "all" : from];
  return `${base}${base.includes("?") ? "&" : "?"}${query}`;
}

/** Results after which the thread page would 404 (the thread or its account is gone): shown on the Inbox. */
const GONE_NOTICES = new Set(["thread_gone", "account_gone", "archive_account_gone", "archive_thread_gone", "unarchive_account_gone", "unarchive_thread_gone"]);

/** Where a refusal or failure goes: back to the thread page, or the list view it came from. */
function noticeUrl(from: From, threadId: string, notice: string): string {
  // The thread page 404s once the thread or its account is gone, so those go to the Inbox.
  if (from === "thread" && !GONE_NOTICES.has(notice)) return `/inbox/${threadId}?notice=${notice}`;
  return listUrl(from, `notice=${notice}`);
}

function readInput(formData: FormData): { threadId: string; from: From } {
  const thread = uuid.safeParse(field(formData, "threadId"));
  if (!thread.success) redirect("/inbox");
  return { threadId: thread.data, from: fromSchema.parse(field(formData, "from")) };
}

/** The page's `seen` value: an ISO time no later than a minute from now, or null. */
function readSeen(formData: FormData): Date | null {
  const parsed = seenSchema.safeParse(field(formData, "seen"));
  if (!parsed.success) return null;
  const seen = new Date(parsed.data);
  return seen.getTime() <= Date.now() + SEEN_FUTURE_MS ? seen : null;
}

export async function dismissThreadAction(formData: FormData) {
  const user = await requireActionUser();
  const { threadId, from } = readInput(formData);
  const seen = readSeen(formData);
  if (!seen) redirect(noticeUrl(from, threadId, "invalid"));
  const result = await guardedWrite("dismissThread", () => dismissThread(db(), { userId: user.id, threadId, seen }));
  revalidatePath("/inbox");
  if (result === "dismissed" || result === "already_dismissed") redirect(listUrl(from, `notice=dismissed&undo=${threadId}`));
  redirect(noticeUrl(from, threadId, result));
}

export async function archiveThreadAction(formData: FormData) {
  const user = await requireActionUser();
  const { threadId, from } = readInput(formData);
  const seen = readSeen(formData);
  if (!seen) redirect(noticeUrl(from, threadId, "invalid"));
  const result = await guardedWrite("archiveThread", () => archiveThread(archiveDeps(db()), { userId: user.id, threadId, seen }));
  revalidatePath("/inbox");
  if (result === "archived") redirect(listUrl(from, `notice=archived&undo=${threadId}`));
  redirect(noticeUrl(from, threadId, result));
}

export async function restoreThreadAction(formData: FormData) {
  const user = await requireActionUser();
  const { threadId, from } = readInput(formData);
  const row = await dismissalRow(db(), user.id, threadId);
  if (!row) redirect(noticeUrl(from, threadId, "nothing_to_restore"));
  const result =
    row.kind === "dismissed"
      ? await guardedWrite("restoreDismissed", () => restoreDismissed(db(), { userId: user.id, threadId }))
      : await guardedWrite("unarchiveThread", () => unarchiveThread(archiveDeps(db()), { userId: user.id, threadId }));
  revalidatePath("/inbox");
  // H2a: restored_partly (some messages left in Gmail Trash or Spam) lands where restored does.
  if (result === "restored" || result === "restored_partly") redirect(from === "thread" ? `/inbox/${threadId}?notice=${result}` : listUrl(from, `notice=${result}`));
  redirect(noticeUrl(from, threadId, result));
}
