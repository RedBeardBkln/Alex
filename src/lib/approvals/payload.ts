import { createHash } from "node:crypto";
import { z } from "zod";
import { isValidAddress, MAX_RECIPIENTS } from "./addresses";
import { isValidSubject, MAX_BODY_CHARS, MSG_ID_RE } from "@/lib/gmail/compose";
import { ASSISTANT_NAME_MAX, displayNameOk } from "@/lib/assistant/identity";
import { hasDisallowedControl, sliceOnCodePoint, stripDisallowedControls, wellFormed } from "./text";

/** Longest quoted text included in a reply (owner Q7). */
export const MAX_QUOTE_CHARS = 20_000;
/** Longest signature snapshot (phase email-signatures; the converter refuses longer signatures). */
export const MAX_SIGNATURE_CHARS = 10_000;

const address = z.string().refine(isValidAddress, "invalid address");

/** `email.send` payload (plan §4). Validated on every write and again before execution. */
export const emailSendPayload = z
  .object({
    to: z.array(address).min(1).max(MAX_RECIPIENTS),
    cc: z.array(address).max(MAX_RECIPIENTS),
    subject: z.string().refine(isValidSubject, "invalid subject"),
    bodyText: z.string().max(MAX_BODY_CHARS),
    quote: z.object({ included: z.boolean(), text: z.string().max(MAX_QUOTE_CHARS) }).nullable(),
    threading: z
      .object({
        gmailThreadId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
        inReplyTo: z.string().regex(MSG_ID_RE).nullable(),
        references: z.array(z.string().regex(MSG_ID_RE)).max(10),
      })
      .nullable(),
    replyToNotice: z.boolean(),
    /**
     * Phase email-signatures: the account's plain-text Gmail signature, frozen when the item was saved
     * or edited (`null`: none was available). Absent on items saved before signatures existed, so
     * their content hash is unchanged (canonicalJson drops undefined). Covered by the hash.
     */
    signature: z
      .object({ text: z.string().min(1).max(MAX_SIGNATURE_CHARS).refine((t) => !hasDisallowedControl(t), "invalid signature") })
      .strict()
      .nullable()
      .optional(),
    /**
     * Send-as-assistant (plan §4.3): present only for an email sent as the owner's assistant, with
     * the alias address and display name snapshotted on the server from the stored identity (never
     * from a form or model output). Absent means the owner, so owner items hash exactly as before.
     * The assistant's signature is in `signature`. Covered by the hash.
     */
    sender: z
      .object({
        as: z.literal("assistant"),
        address,
        name: z.string().min(1).max(ASSISTANT_NAME_MAX).refine(displayNameOk, "invalid name"),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((p) => p.to.length + p.cc.length <= MAX_RECIPIENTS, "too many recipients");

export type EmailSendPayload = z.infer<typeof emailSendPayload>;
/** The `sender` key of an assistant item. */
export type AssistantSender = NonNullable<EmailSendPayload["sender"]>;

/**
 * The only definition of "new message" (Phase 2d, plan §4): an `email.send` payload whose
 * `threading` is null. Every reply has a threading object (replyThreading always returns one). A
 * stored payload missing the key is not a new message, so it takes the stricter reply rules.
 */
export function isNewMessage(payload: unknown): boolean {
  return payload !== null && typeof payload === "object" && "threading" in payload && (payload as { threading: unknown }).threading === null;
}

/** JSON with object keys sorted at every level, so equal content always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** sha256 (hex) of the canonical JSON of {kind, accountId, payload}. */
export function contentHash(kind: string, accountId: string | null, payload: unknown): string {
  return createHash("sha256").update(canonicalJson({ kind, accountId, payload })).digest("hex");
}

/**
 * The text that is sent: the owner's text, then the signature (after one blank line, with no `-- `
 * line; owner Q2a), then the quoted text if it is included (owner Q4). Without a signature this is
 * exactly the pre-signature body. The approval page and the MIME body both use this function.
 */
export function outgoingBody(p: EmailSendPayload): string {
  const quote = p.quote && p.quote.included && p.quote.text !== "" ? p.quote.text : null;
  if (!p.signature) return quote === null ? p.bodyText : `${p.bodyText}\n\n${quote}`;
  let end = p.bodyText.length;
  while (end > 0 && p.bodyText.charCodeAt(end - 1) === 10) end--;
  const head = p.bodyText.slice(0, end);
  const signed = head === "" ? p.signature.text : `${head}\n\n${p.signature.text}`;
  return quote === null ? signed : `${signed}\n\n${quote}`;
}

/**
 * Plain-text quote of the parent (owner Q7): an attribution line, then `> ` lines; the result is
 * capped at MAX_QUOTE_CHARS on a code-point boundary (review D2: a cut inside a surrogate pair made
 * the jsonb insert fail). The parent text is attacker-controlled, so lone surrogates are replaced
 * and control characters other than tab and newline are removed.
 */
export function quoteText(parent: { fromHeader: string | null; dateHeader: string | null; text: string | null }): string {
  const source = stripDisallowedControls(wellFormed(sliceOnCodePoint((parent.text ?? "").replace(/\r\n?/g, "\n"), MAX_QUOTE_CHARS)));
  if (source.trim() === "") return "";
  const who = sliceOnCodePoint(wellFormed(parent.fromHeader ?? "the sender").replace(/[\x00-\x1F\x7F]+/g, " "), 300);
  const when = parent.dateHeader ? `On ${sliceOnCodePoint(wellFormed(parent.dateHeader).replace(/[\x00-\x1F\x7F]+/g, " "), 100)}, ` : "";
  const quoted = source
    .split("\n")
    .map((line) => (line === "" ? ">" : `> ${line}`))
    .join("\n");
  return sliceOnCodePoint(`${when}${who} wrote:\n${quoted}`, MAX_QUOTE_CHARS);
}
