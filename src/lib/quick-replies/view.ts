import { sliceOnCodePoint } from "@/lib/approvals/text";

/**
 * Pure helpers for the thread page's quick replies block (QR1, plan A.6). Imports only the
 * import-free text helpers.
 */

/** How much of a template's body is previewed under its button. */
export const PREVIEW_CHARS = 140;

/** The body preview: the first PREVIEW_CHARS UTF-16 units, never splitting a surrogate pair, with "…" when cut. */
export function previewText(body: string): string {
  const cut = sliceOnCodePoint(body, PREVIEW_CHARS);
  return cut.length < body.length ? `${cut}…` : cut;
}

/**
 * The message a quick reply answers: the last of the thread's visible messages (not in Trash or
 * Spam), as the page lists them (getThreadView orders internal_date asc, id asc). That is the
 * message replyContext picks by default (internal_date desc, id desc among visible messages).
 * Null when nothing is visible: then the block isn't shown.
 */
export function quickReplyParentId(visible: readonly { id: string }[]): string | null {
  return visible.length > 0 ? visible[visible.length - 1]!.id : null;
}
