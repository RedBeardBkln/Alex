"use client";

import { useFormStatus } from "react-dom";

/**
 * "Use this reply" under an AI suggestion (QR2): disabled while the reply is being saved, so a second
 * click can't save a second pending reply. Without JavaScript a double click can still save two; the
 * owner can cancel the extra one in the queue.
 */
export function SuggestionButton() {
  const { pending } = useFormStatus();
  return (
    <button disabled={pending} className="rounded-md border border-[var(--border)] px-3 py-1.5 font-medium disabled:opacity-50">
      Use this reply
    </button>
  );
}
