import Link from "next/link";
import { z } from "zod";
import { db } from "@/db";
import { listAccounts } from "@/lib/accounts";
import { senderDisplayName, snippetText } from "@/lib/gmail/mime";
import { listInboxThreads, mailStatusByAccount, type InboxCursor } from "@/lib/gmail/store";
import { listDismissedThreads, threadDismissalState, type DismissalState } from "@/lib/inbox/dismissals";
import { requireUser } from "@/lib/session";
import { LocalTime } from "../../local-time";
import { MailStatusLine } from "../mail-status";
import { DISMISS_NOTICES, UNDO_NOTICES } from "./dismiss-notices";
import { DismissArchiveButtons, RestoreButton } from "./thread-buttons";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

type View = "all" | "needs_reply" | "dismissed";

/** Phase 2c triage chips (advisory; nothing is hidden). */
const CATEGORY_LABEL: Record<string, string> = {
  needs_reply: "Needs reply",
  fyi: "FYI",
  newsletter: "Newsletter",
  notification: "Notification",
  promo: "Promo",
  spam_suspect: "Suspected spam",
};

/**
 * O2 (phase-2-followups-2, owner Q7): fixed notices, looked up by an allowlisted key. Any other
 * `notice` value shows nothing; the parameter is never echoed.
 */
const NOTICES: Record<string, string> = {
  account_disconnected:
    "That thread is no longer available: its account was disconnected (or the thread was removed) while Alex was working on it. Nothing was saved. Any AI call already made still counts in AI usage.",
  // Phase T: "Add task" on a thread that is gone by the time the form is saved.
  task_thread_gone: "That conversation is no longer in Alex (its account was disconnected or the thread was removed), so the task wasn't saved.",
  // inbox-dismiss-archive: Dismiss, Archive and Restore results.
  ...DISMISS_NOTICES,
};

const cursorSchema = z.object({ at: z.iso.datetime({ offset: true }), id: z.uuid() });

function parseCursor(raw: string | undefined): InboxCursor | undefined {
  if (!raw) return undefined;
  const [at, id] = raw.split("_");
  const parsed = cursorSchema.safeParse({ at, id });
  return parsed.success ? { lastMessageAt: new Date(parsed.data.at), id: parsed.data.id } : undefined;
}

export default async function InboxPage({ searchParams }: { searchParams: Promise<{ before?: string; view?: string; notice?: string; undo?: string }> }) {
  const user = await requireUser();
  const params = await searchParams;
  const before = parseCursor(params.before);
  const view: View = params.view === "needs_reply" ? "needs_reply" : params.view === "dismissed" ? "dismissed" : "all";
  const needsReply = view === "needs_reply";
  const notice = typeof params.notice === "string" && Object.hasOwn(NOTICES, params.notice) ? NOTICES[params.notice] : null;
  const viewParam = view === "all" ? "" : `&view=${view}`;
  // Undo is offered only for a conversation of this user that is still under Dismissed.
  const undoId = notice && typeof params.notice === "string" && UNDO_NOTICES.has(params.notice) && z.uuid().safeParse(params.undo).success ? (params.undo as string) : null;
  const [threads, dismissed, accounts, status, undoState] = await Promise.all([
    view === "dismissed" ? Promise.resolve([]) : listInboxThreads(db(), user.id, { before, limit: PAGE_SIZE + 1, needsReply }),
    view === "dismissed"
      ? listDismissedThreads(db(), user.id, { before: before && { createdAt: before.lastMessageAt, threadId: before.id }, limit: PAGE_SIZE + 1 })
      : Promise.resolve([]),
    listAccounts(db(), user.id),
    mailStatusByAccount(db(), user.id),
    undoId ? threadDismissalState(db(), user.id, undoId) : Promise.resolve<DismissalState>("none"),
  ]);
  const page = threads.slice(0, PAGE_SIZE);
  const dismissedPage = dismissed.slice(0, PAGE_SIZE);
  const last = page[page.length - 1];
  const lastDismissed = dismissedPage[dismissedPage.length - 1];
  const next =
    view === "dismissed"
      ? dismissed.length > PAGE_SIZE && lastDismissed
        ? `${lastDismissed.dismissedAt.toISOString()}_${lastDismissed.id}`
        : null
      : threads.length > PAGE_SIZE && last
        ? `${last.lastMessageAt.toISOString()}_${last.id}`
        : null;
  const googleAccounts = accounts.filter((a) => a.provider === "google");
  const tab = (v: View) => (view === v ? "font-semibold underline" : "underline-offset-4 hover:underline");

  return (
    <div className="space-y-6">
      {notice && (
        <div role="status" className="flex flex-wrap items-center gap-3 rounded-md bg-[var(--warn-bg)] px-3 py-2 text-sm">
          <p>{notice}</p>
          {undoId && undoState !== "none" && <RestoreButton threadId={undoId} from={view} archived={undoState === "archived"} label="Undo" />}
        </div>
      )}
      <section>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-2xl font-semibold">Inbox</h1>
          <Link href="/compose" className="rounded-md bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-[var(--bg)]">
            Compose
          </Link>
        </div>
        <p className="mt-1 text-sm text-[var(--muted)]">
          All connected Google accounts, newest first. Alex archives a conversation in Gmail only when you click Archive, and never marks mail read; replies and new messages are sent only after you approve them in the Queue.
        </p>
        {googleAccounts.length > 0 && (
          <ul className="mt-3 space-y-1 text-sm text-[var(--muted)]">
            {googleAccounts.map((a) => (
              <li key={a.id}>
                <span className="text-[var(--text)]">{a.email}</span>: <MailStatusLine account={a} status={status.get(a.id)} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <nav className="flex gap-4 text-sm" aria-label="Inbox views">
        <Link href="/inbox" className={tab("all")}>
          All
        </Link>
        <Link href="/inbox?view=needs_reply" className={tab("needs_reply")}>
          Needs reply
        </Link>
        <Link href="/inbox?view=dismissed" className={tab("dismissed")}>
          Dismissed
        </Link>
        <span className="text-xs text-[var(--muted)]">AI triage is a suggestion; it never hides anything.</span>
      </nav>

      {view === "dismissed" ? (
        dismissedPage.length === 0 ? (
          <p className="text-sm text-[var(--muted)]">
            {before ? "No older conversations." : "Nothing is dismissed or archived. Conversations you dismiss or archive in Alex are listed here until a new message brings them back."}
          </p>
        ) : (
          <ul className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)] bg-[var(--surface)]">
            {dismissedPage.map((t) => (
              <li key={t.id} className="flex items-start gap-3 px-4 py-3">
                <Link href={`/inbox/${t.id}`} className="block min-w-0 flex-1 hover:underline">
                  <div className="flex items-center justify-between gap-3 text-sm">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate">{senderDisplayName(t.sender)}</span>
                      {t.messageCount > 1 && <span className="text-[var(--muted)]">({t.messageCount})</span>}
                    </span>
                    <span className="shrink-0 text-xs text-[var(--muted)]">
                      <LocalTime iso={t.lastMessageAt.toISOString()} />
                    </span>
                  </div>
                  <p className="truncate text-sm">{t.subject || "(no subject)"}</p>
                  <p className="truncate text-sm text-[var(--muted)]">{snippetText(t.snippet)}</p>
                  <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
                    <span className="rounded-full border border-[var(--border)] px-2 py-0.5">
                      {t.accountLabel === "business" ? "Business" : "Personal"}
                    </span>
                    <span className="truncate">{t.accountEmail}</span>
                    <span className="rounded-full bg-[var(--warn-bg)] px-2 py-0.5">{t.kind === "archived" ? "Archived in Gmail" : "Dismissed in Alex"}</span>
                    <span>
                      {t.kind === "archived" ? "Archived" : "Dismissed"} <LocalTime iso={t.dismissedAt.toISOString()} />
                    </span>
                  </p>
                </Link>
                <RestoreButton threadId={t.id} from="dismissed" archived={t.kind === "archived"} />
              </li>
            ))}
          </ul>
        )
      ) : page.length === 0 ? (
        <p className="text-sm text-[var(--muted)]">
          {before ? "No older conversations." : "No conversations yet. New accounts take a while to backfill."}
        </p>
      ) : (
        <ul className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)] bg-[var(--surface)]">
          {page.map((t) => (
            <li key={t.id} className="flex items-start gap-2 hover:bg-[var(--bg)]">
              <Link href={`/inbox/${t.id}`} className="block min-w-0 flex-1 py-3 pl-4">
                <div className="flex items-center justify-between gap-3 text-sm">
                  <span className={`flex min-w-0 items-center gap-2 ${t.hasUnread ? "font-semibold" : ""}`}>
                    {t.hasUnread && <span aria-label="Unread" className="inline-block h-2 w-2 shrink-0 rounded-full bg-[var(--accent)]" />}
                    <span className="truncate">{senderDisplayName(t.sender)}</span>
                    {t.messageCount > 1 && <span className="text-[var(--muted)]">({t.messageCount})</span>}
                  </span>
                  <span className="shrink-0 text-xs text-[var(--muted)]">
                    <LocalTime iso={t.lastMessageAt.toISOString()} />
                  </span>
                </div>
                <p className={`truncate text-sm ${t.hasUnread ? "font-semibold" : ""}`}>{t.subject || "(no subject)"}</p>
                {t.triage?.summary ? (
                  <p className="truncate text-sm text-[var(--muted)]" title="AI summary">
                    {t.triage.summary}
                  </p>
                ) : (
                  <p className="truncate text-sm text-[var(--muted)]">{snippetText(t.snippet)}</p>
                )}
                <p className="mt-1 flex items-center gap-2 text-xs text-[var(--muted)]">
                  <span className="rounded-full border border-[var(--border)] px-2 py-0.5">
                    {t.accountLabel === "business" ? "Business" : "Personal"}
                  </span>
                  <span className="truncate">{t.accountEmail}</span>
                  {t.triage && (
                    <span className="rounded-full bg-[var(--warn-bg)] px-2 py-0.5" title="AI triage (suggestion)">
                      {CATEGORY_LABEL[t.triage.category] ?? t.triage.category}
                    </span>
                  )}
                </p>
              </Link>
              <div className="py-3 pr-4">
                <DismissArchiveButtons threadId={t.id} seen={t.lastMessageAt.toISOString()} from={view === "needs_reply" ? "needs_reply" : "all"} />
              </div>
            </li>
          ))}
        </ul>
      )}

      <div className="flex gap-3 text-sm">
        {before && (
          <Link className="underline" href={view === "all" ? "/inbox" : `/inbox?view=${view}`}>
            Newest
          </Link>
        )}
        {next && (
          <Link className="underline" href={`/inbox?before=${encodeURIComponent(next)}${viewParam}`}>
            Load older
          </Link>
        )}
      </div>
    </div>
  );
}
