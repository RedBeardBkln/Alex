"use client";

import { useFormStatus } from "react-dom";

/**
 * A quick reply template's submit button (QR1): disabled while the reply is being saved, so a
 * second click can't save a second pending reply. Without JavaScript a double click can still save
 * two; the owner can cancel the extra one in the queue (plan risk A.11-7).
 */
export function QuickReplyButton({ title }: { title: string }) {
  const { pending } = useFormStatus();
  return (
    <button disabled={pending} className="rounded-md border border-[var(--border)] px-3 py-1.5 text-left font-medium disabled:opacity-50">
      {title}
    </button>
  );
}
