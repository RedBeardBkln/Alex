/**
 * Send-as-assistant display pieces (plan §4.8). Import-free, so server pages and client forms can
 * both use them. Identity values are rendered as React text only. The radio posts only `sendAs`
 * (`me` or `assistant`); the server reads the assistant's address, name and signature itself.
 */

/** What a form needs to offer the assistant: the account's available assistant, or null. */
export type AssistantChoice = { name: string; address: string; signatureText: string };

export type SendAsValue = "me" | "assistant";

export function SendAsRadio({
  ownerAddress,
  assistant,
  value,
  onChange,
  legend = "Send as",
}: {
  ownerAddress: string;
  assistant: Pick<AssistantChoice, "name" | "address">;
  value: SendAsValue;
  /** Client forms only (the reply form switches its signature preview). */
  onChange?: (value: SendAsValue) => void;
  legend?: string;
}) {
  return (
    <fieldset>
      <legend className="text-[var(--muted)]">{legend}</legend>
      <ul className="mt-1 space-y-1">
        <li>
          <label className="flex flex-wrap items-center gap-2">
            <input type="radio" name="sendAs" value="me" defaultChecked={value !== "assistant"} onChange={onChange ? () => onChange("me") : undefined} />
            <span>
              Me (<span className="font-mono">{ownerAddress}</span>)
            </span>
          </label>
        </li>
        <li>
          <label className="flex flex-wrap items-center gap-2">
            <input type="radio" name="sendAs" value="assistant" defaultChecked={value === "assistant"} onChange={onChange ? () => onChange("assistant") : undefined} />
            <span>
              My assistant ({assistant.name}, <span className="font-mono">{assistant.address}</span>)
            </span>
          </label>
        </li>
      </ul>
    </fieldset>
  );
}

/** The reply form's preview line for the assistant (plan §4.8). Fixed text. */
export const ASSISTANT_SIGNATURE_NOTE = "Your assistant's signature (from Settings) is added below your message, before the quoted text.";

/** Fixed text for a save refused because the assistant isn't available. */
export const ASSISTANT_UNAVAILABLE_TEXT =
  "Sending as your assistant is turned off or no longer verified for this account. Nothing was saved. Send it as yourself, or fix it in Settings.";
