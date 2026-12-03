import { stripAllControls, stripInvisible, wellFormed } from "@/lib/approvals/text";
import { linksNotInThread } from "@/lib/approvals/warnings";

/**
 * Rules for AI suggested replies (QR2, plan B.6, owner Round 1 Q8 and Round 3 Q-C/Q-D). The
 * suggestions are model text derived from attacker input, so every string is cleaned and checked
 * here, and a suggestion that breaks a rule is dropped, never edited. The same rules run when the
 * model answers (src/lib/ai/parse.ts), when the page shows a stored set and when the owner clicks
 * one (src/lib/quick-replies/suggestions.ts), so a rule tightened later also hides older sets.
 *
 * Page-safe: imports only the import-free text helpers and the link scanner. Never src/lib/ai/**.
 */

/** Owner Q8: each suggestion at most 300 UTF-16 units, one paragraph. Longer ones are dropped (Q-C). */
export const SUGGESTION_MAX_CHARS = 300;
/** Owner Q8: up to 3 suggestions. */
export const SUGGESTION_MAX_COUNT = 3;
/** A model string longer than this is dropped before any cleaning or scanning. */
export const SUGGESTION_RAW_MAX = 2_000;

/**
 * Phone-like numbers (owner Q8 b and Round 3 Q-D): 7 or more decimal digits (any script), either in
 * a row or split by any run of spaces, dashes, dots, slashes or brackets, so "555 - 123 - 4567" and
 * "( 555 ) 123 4567" count. Spaces are every space-looking character: \s, \p{White_Space}, \p{Zs}
 * and U+2800 (braille pattern blank, which shows as a space but is none of those; round 3). Dashes
 * are every Unicode dash punctuation character (\p{Pd}) plus the minus sign U+2212. Combining marks
 * (\p{M}) attach to the character before them, so a mark on a digit or a separator ("555" + U+0301 +
 * "1234", a keycap U+20E3, an enclosing circle U+20DD) doesn't break the run either (round 3, D6).
 * Middle dots, bullets, commas, underscores, fraction slashes and apostrophes are not separators
 * (not owner-approved). Digits are disjoint from separators and marks, so the match is linear; the
 * text is at most SUGGESTION_MAX_CHARS long when this runs. Side effect, accepted in Q-D: a long
 * date such as 2026-12-01, or a time range such as 10.30 - 11.00, is dropped too.
 */
const PHONE_LIKE = /\p{Nd}(?:[\s\p{White_Space}\p{Zs}\u2800.\p{Pd}\u2212\/()[\]\p{M}]*\p{Nd}){6,}/u;

/**
 * Default-ignorable code points (soft hyphen, variation selectors, Hangul fillers, U+2065, tag
 * characters, ...) and format characters (\p{Cf}: also the Arabic number signs U+0600-0605, U+06DD,
 * the interlinear annotation characters U+FFF9-FFFB and the other format controls that aren't
 * default-ignorable) could hide a number ("555<SHY>1234") or a domain from the rules below. They are
 * removed from suggestions (QR2 round 2, D3; round 3 for \p{Cf}); stripInvisible covers only the
 * subset the approval page warns about.
 */
const DEFAULT_IGNORABLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;

/**
 * A URI scheme (RFC 3986: a letter, then letters, digits, "+", "-" or ".") that doesn't start inside
 * a longer run of scheme characters, directly followed by a colon and a letter, digit, "/", "+",
 * "%", "?", "#" or a backslash: `javascript:alert(1)`, `data:text/html,...`, `sms:+1555...`,
 * `mailto:x`, `localhost:3000` (a combining mark after the colon is caught by the mark-free check in
 * cleanSuggestion). The plan says any `scheme:` is dropped; this is a narrowed form. Kept as
 * ordinary text: a colon followed by a space ("Re: Tuesday", "Note: 3pm") or by other punctuation
 * ("Thanks:)", "Notes:(see below)"), and a "scheme" that starts after a letter, digit,
 * "+", "-" or "." (round 3, D7: in "2:30pm-3:30pm" the "pm-3" isn't a scheme, because a URL parser
 * would read the scheme from the start of the token, where a digit can't begin one). So a scheme
 * written with punctuation after the colon isn't caught by this rule; the executable and inline
 * schemes are handled by EXEC_SCHEME below.
 */
const SCHEME_LIKE = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:[\p{L}\p{N}\/+%?#\\]/u;

/**
 * `javascript:`, `vbscript:` and `data:` (any case, with the same left boundary as SCHEME_LIKE)
 * followed by any non-space character (round 3, D8): `javascript:(alert)(1)`, `javascript:'x'`,
 * `data:,hello` and `data:;base64,...` are URLs a browser follows even though punctuation comes
 * after the colon. Full-width and other compatibility colons are caught through the NFKC form.
 */
const EXEC_SCHEME = /(?<![A-Za-z0-9+.-])(?:javascript|vbscript|data):\S/iu;

/**
 * A bracketed IPv6 literal ("[2001:db8::1]", "[::1]", "[fe80:0:0:0:0:0:0:1]"): hex digits, colons
 * and dots in square brackets with at least two colons, and either "::", a hex letter or at least
 * three colons, so a bracketed time such as "[10:30:00]" is kept.
 */
const BRACKETED = /\[([0-9A-Fa-f:.]*)\]/g;
function hasBracketedIpv6(text: string): boolean {
  for (const m of text.matchAll(BRACKETED)) {
    const inner = m[1]!;
    const colons = inner.split(":").length - 1;
    if (colons >= 2 && (inner.includes("::") || /[A-Fa-f]/.test(inner) || colons >= 3)) return true;
  }
  return false;
}

/**
 * A bare internationalised domain whose last label is not ASCII (a Cyrillic name under the .rf
 * top-level label, "bank." plus a Cyrillic label, a Chinese name under a Chinese label): the link
 * scanner only knows ASCII top-level labels (QR2 round 2, D4). Only an ASCII
 * full stop counts as the separator here (the NFKC form also maps the full-width one), so Chinese
 * or Japanese sentences joined by an ideographic full stop are not mistaken for domains.
 */
const LABELLED = /[\p{L}\p{N}\p{M}-]+(?:\.[\p{L}\p{N}\p{M}-]+)*\.([\p{L}\p{M}]{2,})(?![\p{L}\p{N}\p{M}])/gu;
function hasNonAsciiTldDomain(text: string): boolean {
  for (const m of text.matchAll(LABELLED)) if (/[^\x00-\x7f]/.test(m[1]!)) return true;
  return false;
}

const hasLink = (text: string) =>
  text.includes("@") ||
  linksNotInThread(text, "").length > 0 ||
  SCHEME_LIKE.test(text) ||
  EXEC_SCHEME.test(text) ||
  hasBracketedIpv6(text) ||
  hasNonAsciiTldDomain(text);

/**
 * Combining marks, removed only for one extra link check (round 3, D6 follow-up): a mark the
 * scanner doesn't treat as part of a label (several marks added in recent Unicode versions) could
 * otherwise hide "bank" + mark + ".com", which still reads as bank.com, and a mark inside a scheme
 * name ("java" + U+0301 + "script:") would hide it from the scheme checks. The check runs on the
 * NFKD form (compatibility forms mapped, precomposed letters split into base and mark) with every
 * mark removed, so a full-width letter followed by a mark that NFKC would compose is covered too.
 * The returned text keeps its marks.
 */
const MARKS = /\p{M}/gu;

/**
 * The cleaned suggestion, or null if it must be dropped:
 * 1. longer than SUGGESTION_RAW_MAX: dropped unscanned
 * 2. made well-formed; controls, bidi and invisible characters, every default-ignorable code point
 *    and every format character (\p{Cf}) removed (so a zero-width space, a soft hyphen or U+FFF9
 *    can't hide a domain or a number)
 * 3. every run of whitespace (newlines and tabs included) collapsed to one space, trimmed; empty: dropped
 * 4. over SUGGESTION_MAX_CHARS: dropped (not cut, Q-C)
 * 5. a link, web address, bare domain, IP address or email address (any `@`), in the text or its
 *    NFKC form (full-width forms), or its NFKD form with every combining mark removed: dropped. With an empty thread haystack every link candidate the
 *    scanner finds is unknown, so it is flagged. Also dropped: a `scheme:` form (SCHEME_LIKE), an
 *    executable or inline scheme with anything after the colon (EXEC_SCHEME), a bracketed IPv6
 *    address and a bare domain with a non-ASCII last label, which the scanner misses.
 * 6. a phone-like number (PHONE_LIKE), in the text or its NFKC form: dropped
 */
export function cleanSuggestion(raw: string): string | null {
  if (raw.length > SUGGESTION_RAW_MAX) return null;
  const plain = stripInvisible(stripAllControls(wellFormed(raw).replace(/\r\n?/g, "\n"))).replace(DEFAULT_IGNORABLE, "");
  const text = plain.replace(/\s+/gu, " ").trim();
  if (text === "") return null;
  if (text.length > SUGGESTION_MAX_CHARS) return null;
  const nfkc = text.normalize("NFKC");
  if (hasLink(text) || hasLink(nfkc)) return null;
  const bare = text.normalize("NFKD").replace(MARKS, "");
  if (bare !== text && bare !== nfkc && hasLink(bare)) return null;
  if (PHONE_LIKE.test(text) || PHONE_LIKE.test(nfkc)) return null;
  return text;
}

/**
 * The suggestions that may be shown or used: each string through cleanSuggestion, non-strings and
 * dropped ones removed, duplicates (case-insensitive, after cleaning) removed, at most
 * SUGGESTION_MAX_COUNT kept, in the model's order.
 */
export function usableSuggestions(list: readonly unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (out.length >= SUGGESTION_MAX_COUNT) break;
    if (typeof item !== "string") continue;
    const text = cleanSuggestion(item);
    if (text === null) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}
