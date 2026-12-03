"use client";

import { useFormStatus } from "react-dom";

/**
 * The "Suggest replies" submit button (QR2): disabled while the suggestions are being written, so a
 * second click can't start a second call. The server also refuses a second call for the same thread
 * while one is in flight.
 */
export function SuggestButton({ label }: { label: string }) {
  const { pending } = useFormStatus();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button disabled={pending} className="rounded-md border border-[var(--border)] px-3 py-1.5 disabled:opacity-50">
        {label}
      </button>
      {pending && <span role="status">Suggesting… this can take up to 30 seconds.</span>}
    </div>
  );
}
