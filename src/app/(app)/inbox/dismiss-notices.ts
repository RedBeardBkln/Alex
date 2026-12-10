/**
 * Fixed notice texts for Dismiss, Archive and Restore (inbox-dismiss-archive, plan §4.6), shown by
 * the Inbox and the thread page for an allowlisted `notice` key only (looked up with Object.hasOwn;
 * the parameter is never echoed). Keys match the results of src/app/(app)/inbox/actions.ts.
 */
export const DISMISS_NOTICES: Record<string, string> = {
  dismissed: "Dismissed. It's under Dismissed and comes back if a new message arrives. Nothing was changed in Gmail.",
  archived: "Archived in Gmail. It's under Dismissed and comes back if a new message arrives.",
  restored: "Restored. The conversation is back in the Inbox (an archived one is back in the Gmail Inbox too).",
  stale: "A new message arrived in this conversation after the page loaded. Nothing was dismissed or archived; take a look first.",
  thread_gone: "That conversation is no longer in Alex (its account was disconnected or the thread was removed). Nothing was changed.",
  // Review SF1: dedicated texts, so nothing says "Nothing was changed" after Gmail did change something.
  account_gone: "That conversation's account was disconnected, so nothing was changed, in Gmail or in Alex.",
  archive_account_gone:
    "Gmail archived the conversation, but its account was disconnected meanwhile, so Alex couldn't record it. It stays archived in Gmail; move it back to the Inbox there if you need to.",
  archive_thread_gone: "Gmail archived the conversation, but it was removed from Alex meanwhile (for example, deleted in Gmail), so Alex couldn't record it.",
  unarchive_account_gone:
    "Gmail moved the conversation back to the Inbox, but its account was disconnected meanwhile, so Alex couldn't record it. It's back in the Gmail Inbox.",
  unarchive_thread_gone: "Gmail moved the conversation back to the Inbox, but it was removed from Alex meanwhile (for example, deleted in Gmail), so Alex couldn't record it.",
  // Review SF2: Restore on a row that was no longer under Dismissed (a stale page).
  removed: "It was no longer under Dismissed, so nothing was changed.",
  restore_nothing_left:
    "None of the archived messages are in Alex any more, so there was nothing to move back to the Gmail Inbox. It's no longer listed under Dismissed.",
  reconnect: "That account needs to be reconnected on the Accounts page before Alex can change anything in its Gmail. Nothing was changed.",
  archive_failed: "Gmail refused the change. Nothing was archived, in Gmail or in Alex.",
  archive_unconfirmed:
    "Gmail didn't confirm the change. Alex hasn't marked it archived. If Gmail did archive it, it leaves the Inbox at the next sync (within 5 minutes). You can try again safely.",
  archive_unrecorded: "Archived in Gmail, but Alex couldn't record it. It leaves Alex's Inbox at the next sync, but won't be listed under Dismissed.",
  unarchive_failed: "Gmail refused the change. The conversation is still archived, in Gmail and in Alex.",
  unarchive_unconfirmed:
    "Gmail didn't confirm the change. The conversation is still listed as archived in Alex. If Gmail did move it back, it returns to the Inbox at the next sync (within 5 minutes). You can try again safely.",
  unarchive_unrecorded: "Moved back to the Gmail Inbox, but Alex couldn't record it. It returns to Alex's Inbox at the next sync.",
  too_large: "That conversation has more than 1,000 messages in the Inbox, too many to archive in one step. Nothing was archived; you can archive it in Gmail.",
  not_in_inbox: "That conversation isn't in the Gmail Inbox, so there was nothing to dismiss or archive.",
  already_archived: "That conversation is already archived.",
  nothing_to_restore: "That conversation isn't dismissed or archived, so there was nothing to restore.",
  invalid: "That request wasn't valid, so nothing was changed. Reload the page and try again.",
  // H2a (B35, owner Q5 option b): the fresh Gmail label check before Undo/Restore. Approved word for word.
  restore_check_failed:
    "Alex couldn't check with Gmail where this conversation's messages are now, so nothing was moved back to the Gmail Inbox. It's still archived, in Gmail and in Alex. Try again in a few minutes.",
  restore_too_large:
    "This conversation has more than 100 archived messages, too many for Alex to check before moving them back. Nothing was changed; you can move it back to the Inbox in Gmail.",
  restore_all_skipped:
    "Every archived message in this conversation is now in Gmail's Trash or Spam, or was deleted, so Alex didn't move anything back to the Gmail Inbox. It's no longer listed under Dismissed.",
  restored_partly:
    "Restored. The conversation is back in the Inbox, in Gmail and in Alex. Messages from it that are now in Gmail's Trash or Spam, or were deleted, were left where they are.",
};

/** Notices after which the Inbox offers Undo (when the conversation is still under Dismissed). */
export const UNDO_NOTICES = new Set(["dismissed", "archived"]);
