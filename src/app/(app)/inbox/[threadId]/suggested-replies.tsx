import type { SuggestionSet } from "@/lib/quick-replies/suggestions";
import { suggestRepliesAction } from "./ai-actions";
import { QUICK_REPLY_ERRORS } from "./quick-replies";
import { proposeSuggestedReplyAction } from "./quick-reply-actions";
import { SuggestButton } from "./suggest-button";
import { SuggestionButton } from "./suggestion-button";
import { SendAsRadio, type AssistantChoice, type SendAsValue } from "../../send-as-ui";

/**
 * Suggested replies (QR2, plan B.6) on the thread page. "Suggest replies" makes one AI call (only on
 * click); the stored suggestions are shown as plain React text (never HTML or links) while the
 * message they answer is still the newest visible one. A click on one saves a pending Reply for
 * approval and opens its approval page. Nothing is sent from here. The click form posts only the
 * thread id, the suggestion set id and the index.
 */

export const SUGGESTED_REPLIES_HELP =
  "Alex sends this conversation's text to Anthropic's Claude and shows up to 3 short replies. They're AI suggestions, so check them. A click saves the reply for your approval, to the same people as Reply, with your Gmail signature (when Alex has a copy) and the quoted message. Nothing is sent until you approve it.";

export const SUGGEST_NOT_CONFIGURED = "Suggest replies: AI not configured.";
export const SUGGEST_CAPPED = "Suggest replies: today's AI suggestion limit is reached. It resets at midnight UTC.";
export const SUGGESTIONS_OUTDATED = "New messages arrived since these were suggested.";
/** Send-as-assistant: the label of a set made for the assistant, and the note when the assistant went away. Fixed text. */
export const SUGGESTIONS_FOR_ASSISTANT = "Suggested replies to send as your assistant.";
export const SUGGESTIONS_ASSISTANT_GONE = "Your assistant is no longer available for this account, so these suggestions can't be used.";

const SUGGESTION_TEXT_UNUSABLE = "That suggestion's text can't be sent. Use Reply instead. Nothing was saved.";

/** Fixed messages for `?sr_error=`; unknown codes show nothing. Never model or mail text. */
export const SUGGEST_ERRORS: Record<string, string> = {
  capped: "Today's AI suggestion limit is reached. It resets at midnight UTC.",
  in_flight: "Suggestions for this conversation are already being written. Wait a few seconds, then reload.",
  refused: "The AI declined to suggest replies for this conversation. Write the reply yourself or use a quick reply.",
  // Two approved texts (plan B.6): `invalid` is the generation outcome (a schema-invalid or cut-off
  // answer); `suggestion_invalid` is a click whose set id or index can't be parsed.
  invalid: "The AI's answer couldn't be used. Try again, or write the reply yourself.",
  suggestion_invalid: "That suggestion couldn't be used. Reload the page and try again.",
  no_usable:
    "None of the AI's suggestions could be used (Alex drops suggestions with links, addresses or long numbers). Try again, or write the reply yourself.",
  error: "AI suggestions failed; try again later.",
  stale: "The conversation changed while Alex was suggesting replies. Nothing was saved. Try again.",
  not_configured: "AI not configured.",
  suggestion_gone: "That suggestion is no longer available. Nothing was saved.",
  suggestion_stale: "A newer message arrived since these were suggested. Nothing was saved. Ask for new suggestions.",
  no_recipients: QUICK_REPLY_ERRORS.no_recipients!,
  invalid_recipients: QUICK_REPLY_ERRORS.invalid_recipients!,
  too_many_recipients: QUICK_REPLY_ERRORS.too_many_recipients!,
  account_not_google: QUICK_REPLY_ERRORS.account_not_google!,
  invalid_subject: QUICK_REPLY_ERRORS.invalid_subject!,
  invalid_body: SUGGESTION_TEXT_UNUSABLE,
  body_too_long: SUGGESTION_TEXT_UNUSABLE,
  assistant_unavailable: "Sending as your assistant is turned off or no longer verified for this account. Nothing was saved. Ask for suggestions to send as yourself instead.",
  sender_invalid: "That choice of sender couldn't be read. Reload the page and try again.",
};

export function suggestError(code: unknown): string | null {
  return typeof code === "string" && Object.hasOwn(SUGGEST_ERRORS, code) ? SUGGEST_ERRORS[code]! : null;
}

function SuggestForm({
  threadId,
  label,
  ownerAddress,
  assistant,
  sendAs = "me",
}: {
  threadId: string;
  label: string;
  ownerAddress?: string;
  assistant?: Pick<AssistantChoice, "name" | "address"> | null;
  /** The preselected sender: "Suggest again" keeps the sender of the current set (review N3). */
  sendAs?: SendAsValue;
}) {
  return (
    <form action={suggestRepliesAction} className="space-y-2">
      <input type="hidden" name="threadId" value={threadId} />
      {assistant && ownerAddress && <SendAsRadio ownerAddress={ownerAddress} assistant={assistant} value={sendAs} legend="Suggest replies to send as" />}
      <SuggestButton label={label} />
    </form>
  );
}

export function SuggestedReplies({
  threadId,
  parentMessageId,
  set,
  configured,
  capped,
  error,
  ownerAddress,
  assistant,
}: {
  threadId: string;
  /** The thread's newest visible message (the one a suggestion would answer now). */
  parentMessageId: string;
  set: SuggestionSet | null;
  configured: boolean;
  capped: boolean;
  error?: string;
  /** Send-as-assistant: the thread account's address and its available assistant (null: not available). */
  ownerAddress?: string;
  assistant?: Pick<AssistantChoice, "name" | "address"> | null;
}) {
  const errorText = suggestError(error);
  const current = set && set.parentMessageId === parentMessageId ? set : null;
  const outdated = !!set && !current;
  const label = current ? "Suggest again" : "Suggest replies";
  // Send-as-assistant: a set made for the assistant is usable only while the assistant is available.
  const forAssistant = current?.sender === "assistant";
  const usable = !!current && (!forAssistant || !!assistant);
  return (
    <section id="suggested-replies" className="space-y-3 rounded-lg border border-[var(--border)] p-4 text-sm">
      <h2 className="font-semibold">Suggested replies (AI)</h2>
      {errorText && (
        <p role="alert" className="rounded-md bg-[var(--warn-bg)] px-3 py-2">
          {errorText}
        </p>
      )}
      <p className="text-[var(--muted)]">{SUGGESTED_REPLIES_HELP}</p>
      {current && forAssistant && <p className="font-medium">{SUGGESTIONS_FOR_ASSISTANT}</p>}
      {current && !usable && <p className="rounded-md bg-[var(--warn-bg)] px-3 py-2">{SUGGESTIONS_ASSISTANT_GONE}</p>}
      {current && usable && (
        <ul className="space-y-2">
          {current.suggestions.map((text, index) => (
            <li key={index} className="space-y-1 rounded-md border border-[var(--border)] p-3">
              <p>{text}</p>
              <form action={proposeSuggestedReplyAction}>
                <input type="hidden" name="threadId" value={threadId} />
                <input type="hidden" name="suggestionId" value={current.id} />
                <input type="hidden" name="index" value={String(index)} />
                <SuggestionButton />
              </form>
            </li>
          ))}
        </ul>
      )}
      {outdated && <p className="text-[var(--muted)]">{SUGGESTIONS_OUTDATED}</p>}
      {!configured ? (
        <p className="text-[var(--muted)]">{SUGGEST_NOT_CONFIGURED}</p>
      ) : capped ? (
        <p className="text-[var(--muted)]">{SUGGEST_CAPPED}</p>
      ) : (
        <SuggestForm threadId={threadId} label={label} ownerAddress={ownerAddress} assistant={assistant} sendAs={forAssistant && assistant ? "assistant" : "me"} />
      )}
    </section>
  );
}
