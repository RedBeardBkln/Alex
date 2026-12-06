import Link from "next/link";
import type { TemplateRow } from "@/lib/quick-replies/templates";
import { previewText } from "@/lib/quick-replies/view";
import { QuickReplyButton } from "./quick-reply-button";
import { proposeTemplateReplyAction } from "./quick-reply-actions";
import { ASSISTANT_UNAVAILABLE_TEXT } from "../../send-as-ui";

/**
 * Quick replies (QR1, plan A.6) on the thread page: one button per template. A click saves a
 * pending Reply for approval (with the signature and the quote) and opens its approval page.
 * Nothing is sent from here. Each form posts only the thread, parent and template ids.
 */

export const QUICK_REPLY_HELP =
  "Saves a reply for your approval, to the same people as Reply, with your Gmail signature (when Alex has a copy) and the quoted message. Nothing is sent until you approve it.";

/** Fixed messages for `?qr_error=`; unknown codes show nothing. Never typed or mail text. */
export const QUICK_REPLY_ERRORS: Record<string, string> = {
  invalid: "That quick reply couldn't be used. Reload the page and try again.",
  template_gone: "That quick reply no longer exists. Nothing was saved.",
  stale: "The message changed. Reload and try again.",
  no_recipients: "Alex couldn't find an address to reply to. Use Reply and type the address yourself. Nothing was saved.",
  invalid_recipients: "The sender's address couldn't be read. Use Reply and type the address yourself. Nothing was saved.",
  too_many_recipients: "This reply would go to too many recipients. Use Reply instead. Nothing was saved.",
  account_not_google: "Replies can only be sent from a Google account. Nothing was saved.",
  invalid_subject: "The subject of this conversation can't be used in a reply. Use Reply instead. Nothing was saved.",
  invalid_body: "That quick reply's text can't be sent. Edit it in Settings. Nothing was saved.",
  body_too_long: "That quick reply's text is too long. Edit it in Settings. Nothing was saved.",
  // Send-as-assistant: quick replies always send as you (owner Q5 a), so this shouldn't occur; mapped for completeness.
  assistant_unavailable: ASSISTANT_UNAVAILABLE_TEXT,
};

export function quickReplyError(code: unknown): string | null {
  return typeof code === "string" && Object.hasOwn(QUICK_REPLY_ERRORS, code) ? QUICK_REPLY_ERRORS[code]! : null;
}

export function QuickReplies({
  threadId,
  parentMessageId,
  templates,
  error,
}: {
  threadId: string;
  parentMessageId: string;
  templates: readonly TemplateRow[];
  error?: string;
}) {
  const errorText = quickReplyError(error);
  return (
    <section id="quick-replies" className="space-y-3 rounded-lg border border-[var(--border)] p-4 text-sm">
      <h2 className="font-semibold">Quick replies</h2>
      {errorText && (
        <p role="alert" className="rounded-md bg-[var(--warn-bg)] px-3 py-2">
          {errorText}
        </p>
      )}
      {templates.length === 0 ? (
        <p className="text-[var(--muted)]">
          No quick replies yet.{" "}
          <Link href="/settings#quick-replies" className="underline">
            Add them in Settings.
          </Link>
        </p>
      ) : (
        <>
          <p className="text-[var(--muted)]">{QUICK_REPLY_HELP}</p>
          <ul className="space-y-2">
            {templates.map((t) => (
              <li key={t.id}>
                <form action={proposeTemplateReplyAction} className="space-y-1">
                  <input type="hidden" name="threadId" value={threadId} />
                  <input type="hidden" name="parentMessageId" value={parentMessageId} />
                  <input type="hidden" name="templateId" value={t.id} />
                  <QuickReplyButton title={t.title} />
                  <p className="whitespace-pre-line text-[var(--muted)]">{previewText(t.body)}</p>
                </form>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
