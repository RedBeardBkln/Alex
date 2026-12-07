"use client";

import { useFormStatus } from "react-dom";
import { archiveThreadAction, dismissThreadAction, restoreThreadAction } from "./actions";

/**
 * Dismiss, Archive and Restore buttons (inbox-dismiss-archive, plan §4.6). Plain forms with hidden
 * fields, so they work without JavaScript; with it, a button is disabled while its request runs, so
 * a double click sends one request. The server handles repeats either way (plan §4.3).
 */

type From = "all" | "needs_reply" | "dismissed" | "thread";

function PendingButton({ label, title }: { label: string; title?: string }) {
  const { pending } = useFormStatus();
  return (
    <button disabled={pending} title={title} className="rounded-md border border-[var(--border)] px-2 py-1 text-xs disabled:opacity-50">
      {label}
    </button>
  );
}

/** Dismiss (Alex only) and Archive (Gmail too) for a conversation in the Inbox. `seen` is the page's newest message time. */
export function DismissArchiveButtons({ threadId, seen, from }: { threadId: string; seen: string; from: From }) {
  return (
    <div className="flex shrink-0 items-center gap-2">
      <form action={dismissThreadAction}>
        <input type="hidden" name="threadId" value={threadId} />
        <input type="hidden" name="seen" value={seen} />
        <input type="hidden" name="from" value={from} />
        <PendingButton label="Dismiss" title="Hide in Alex only; nothing changes in Gmail" />
      </form>
      <form action={archiveThreadAction}>
        <input type="hidden" name="threadId" value={threadId} />
        <input type="hidden" name="seen" value={seen} />
        <input type="hidden" name="from" value={from} />
        <PendingButton label="Archive" title="Archive in Gmail too" />
      </form>
    </div>
  );
}

/** Restore (or Undo): a dismissed conversation comes back in Alex; an archived one also goes back to the Gmail Inbox. */
export function RestoreButton({ threadId, from, archived, label = "Restore" }: { threadId: string; from: From; archived: boolean; label?: string }) {
  return (
    <form action={restoreThreadAction} className="inline">
      <input type="hidden" name="threadId" value={threadId} />
      <input type="hidden" name="from" value={from} />
      <PendingButton label={label} title={archived ? "Moves it back to the Gmail Inbox" : undefined} />
    </form>
  );
}
