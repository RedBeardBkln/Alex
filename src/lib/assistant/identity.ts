import { isValidAddress } from "@/lib/approvals/addresses";
import { isBidiControl, isInvisibleOrBidi } from "@/lib/approvals/text";

/**
 * Send as the assistant (send-as-assistant plan §4.1): the owner-typed identity fields, validated,
 * and the assistant's signature. Pure and import-free apart from the import-free address and text
 * helpers, so pages, the payload schema, the message builder and the tests can all use it.
 *
 * Refusals are fixed codes (typed text never appears in one, so nothing typed reaches a URL).
 */

export const ASSISTANT_NAME_MAX = 40;
export const ASSISTANT_TITLE_MAX = 60;
export const ASSISTANT_COMPANY_MAX = 100;
export const ASSISTANT_WEBSITE_MAX = 200;
export const ASSISTANT_REFERENCE_MAX = 60;
/** Raw form input longer than this is refused as too long before any parsing. */
export const ASSISTANT_FIELD_FORM_MAX = 1_000;
/** The Settings form's default title for a new identity (owner answer 4). */
export const DEFAULT_ASSISTANT_TITLE = "Executive Assistant";

export type AssistantField = "alias" | "name" | "title" | "company" | "website" | "reference";
export type AssistantInputError = `assistant_${AssistantField}_${"invalid" | "empty" | "too_long"}`;

export type AssistantInput = {
  aliasAddress: string;
  displayName: string;
  title: string;
  company: string;
  website: string;
  ownerReference: string;
};

/** The stored fields the signature and the AI voice are built from. */
export type AssistantFields = Pick<AssistantInput, "displayName" | "title" | "company" | "website"> & { ownerReference: string | null };

/**
 * A display name (and the owner reference): letters, combining marks, spaces, `.`, the straight
 * apostrophe `'`, the curly apostrophe U+2019 (owner Round 2 Q7) and `-`, starting with a letter or
 * mark. This keeps `"`, `\`, `<`, `>`, `,`, `;`, `:`, `@`, `(`, `)`, other quotation marks (U+2018,
 * U+201C, U+201D), controls, bidi and invisible characters out, so a From header needs no escaping
 * (U+2019 is not ASCII, so a name containing it is always sent RFC 2047 encoded). U+02BC (modifier
 * letter apostrophe) and U+02BB are letters (Lm), so `\p{L}` already admits them.
 */
const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M} .'\u2019-]*$/u;

/**
 * Default-ignorable code points that NAME_RE's \p{L}/\p{M} would otherwise admit: Hangul fillers
 * (Lo), variation selectors and the combining grapheme joiner (Mn), and the rest of the class. They
 * render as nothing, so a name containing one is refused (tester round 1, D2).
 */
const NAME_HIDDEN_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/u;

/**
 * Code points that render as nothing or as blank space: default-ignorables (incl. the Hangul fillers
 * U+115F, U+1160, U+3164, U+FFA0), format characters, whitespace and space separators, and combining
 * marks (which have nothing to sit on in a value made only of them). The braille blank U+2800 (So)
 * and the Hangul fillers are also listed by number below, so the rule doesn't rest on one Unicode
 * property table.
 */
const BLANK_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{White_Space}\p{Zs}\p{M}]/u;
const BLANK_EXTRA = new Set([0x115f, 0x1160, 0x2800, 0x3164, 0xffa0]);

/**
 * Plan §4.1: "a value made only of invisible characters is empty". True when every code point of `s`
 * is blank-rendering (above) or one of the approval page's invisible/bidi characters.
 */
export function isBlankValue(s: string): boolean {
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (!(BLANK_EXTRA.has(c) || BLANK_RE.test(ch) || isInvisibleOrBidi(c))) return false;
  }
  return true;
}

/** NAME_RE, no hidden character, and not blank: the character rule for the display name and owner reference. */
function nameCharsOk(s: string): boolean {
  return NAME_RE.test(s) && !NAME_HIDDEN_RE.test(s) && !isBlankValue(s);
}

/** True for a well-formed, trimmed, 1-40 unit display name (the payload, the From header and Settings use this one rule). */
export function displayNameOk(name: string): boolean {
  return typeof name === "string" && name.length >= 1 && name.length <= ASSISTANT_NAME_MAX && name === name.trim() && name.isWellFormed() && nameCharsOk(name);
}

const normalizeNewlines = (s: string) => s.replace(/\r\n?/g, "\n");

/** Any line break, tab, C0 control, DEL, C1 control, U+2028/U+2029 or bidi control: none belongs in a one-line field. */
function hasOneLineForbidden(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f) || c === 0x2028 || c === 0x2029 || isBidiControl(c)) return true;
  }
  return false;
}

type FieldResult = { ok: true; value: string } | { ok: false; error: AssistantInputError };

/** The general one-line rule: refused controls and lone surrogates, trimmed, invisible-only is empty, at most `max` units. */
function oneLine(field: AssistantField, raw: string, max: number): FieldResult {
  if (raw.length > ASSISTANT_FIELD_FORM_MAX) return { ok: false, error: `assistant_${field}_too_long` };
  const text = normalizeNewlines(raw);
  if (hasOneLineForbidden(text) || !text.isWellFormed()) return { ok: false, error: `assistant_${field}_invalid` };
  const value = text.trim();
  if (isBlankValue(value)) return { ok: false, error: `assistant_${field}_empty` };
  if (value.length > max) return { ok: false, error: `assistant_${field}_too_long` };
  return { ok: true, value };
}

/** A name-like field (display name, owner reference): the one-line rule plus NAME_RE. */
function nameLike(field: "name" | "reference", raw: string, max: number): FieldResult {
  const r = oneLine(field, raw, max);
  if (!r.ok) return r;
  if (!nameCharsOk(r.value)) return { ok: false, error: `assistant_${field}_invalid` };
  return r;
}

/** The alias: one bare ASCII address; the domain is stored lowercased, the local part as typed. */
function aliasField(raw: string): FieldResult {
  const r = oneLine("alias", raw, 254);
  if (!r.ok) return r;
  if (!isValidAddress(r.value)) return { ok: false, error: "assistant_alias_invalid" };
  const at = r.value.lastIndexOf("@");
  return { ok: true, value: `${r.value.slice(0, at)}@${asciiLower(r.value.slice(at + 1))}` };
}

const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

/** ASCII case-insensitive address equality (toLowerCase would also fold non-ASCII lookalikes). */
export function sameAddress(a: string, b: string): boolean {
  return asciiLower(a) === asciiLower(b);
}

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The website: printable ASCII without spaces, `<`, `>`, `\`, `@`, `?` or `#`; `https://host[/path]`,
 * `http://host[/path]` or a bare `host[/path]`. Parsed with the WHATWG URL parser (after adding
 * `https://` when there is no scheme): no credentials, no port, a dotted LDH host (Unicode hosts must
 * be typed as `xn--`), no query or fragment. Stored as typed (after trimming).
 */
function websiteField(raw: string): FieldResult {
  const r = oneLine("website", raw, ASSISTANT_WEBSITE_MAX);
  if (!r.ok) return r;
  const v = r.value;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c <= 0x20 || c >= 0x7f) return { ok: false, error: "assistant_website_invalid" };
  }
  if (/[<>\\@?#]/.test(v)) return { ok: false, error: "assistant_website_invalid" };
  let withScheme = v;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(v)) {
    if (!/^https?:\/\//i.test(v)) return { ok: false, error: "assistant_website_invalid" };
  } else {
    withScheme = `https://${v}`;
  }
  // The authority as typed: no port, not even a default one (the URL parser drops ":443").
  const rest = withScheme.slice(withScheme.indexOf("//") + 2);
  const slash = rest.indexOf("/");
  const authority = slash < 0 ? rest : rest.slice(0, slash);
  if (authority === "" || authority.includes(":")) return { ok: false, error: "assistant_website_invalid" };
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return { ok: false, error: "assistant_website_invalid" };
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username !== "" || url.password !== "" || url.port !== "" || url.search !== "" || url.hash !== "") {
    return { ok: false, error: "assistant_website_invalid" };
  }
  const host = url.hostname;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL_RE.test(l)) || /^[0-9]+$/.test(labels[labels.length - 1]!)) {
    return { ok: false, error: "assistant_website_invalid" };
  }
  return { ok: true, value: v };
}

/** The owner's form fields to stored values, or the first field's fixed refusal code. */
export function parseAssistantInput(raw: { [K in keyof AssistantInput]: string }): { ok: true; value: AssistantInput } | { ok: false; error: AssistantInputError } {
  const alias = aliasField(raw.aliasAddress);
  if (!alias.ok) return alias;
  const name = nameLike("name", raw.displayName, ASSISTANT_NAME_MAX);
  if (!name.ok) return name;
  const title = oneLine("title", raw.title, ASSISTANT_TITLE_MAX);
  if (!title.ok) return title;
  const company = oneLine("company", raw.company, ASSISTANT_COMPANY_MAX);
  if (!company.ok) return company;
  const website = websiteField(raw.website);
  if (!website.ok) return website;
  // Owner Q1 (a): required.
  const reference = nameLike("reference", raw.ownerReference, ASSISTANT_REFERENCE_MAX);
  if (!reference.ok) return reference;
  return {
    ok: true,
    value: { aliasAddress: alias.value, displayName: name.value, title: title.value, company: company.value, website: website.value, ownerReference: reference.value },
  };
}

/**
 * The assistant's signature (owner Q2 a), three lines: the name, "title, company", the website. Not
 * stored: built from the stored fields every time, so Settings, the payload snapshot and the
 * "changed since saved" check always agree.
 */
export function assistantSignature(f: Pick<AssistantFields, "displayName" | "title" | "company" | "website">): string {
  return `${f.displayName}\n${f.title}, ${f.company}\n${f.website}`;
}

/** The identity values the AI sees for the assistant's voice (never the alias, website or signature). */
export type AssistantVoice = { assistantName: string; title: string; company: string; ownerReference: string | null };

export function assistantVoice(f: AssistantFields): AssistantVoice {
  return { assistantName: f.displayName, title: f.title, company: f.company, ownerReference: f.ownerReference };
}

/** Which identity fields differ (for the `assistant.saved` audit: names only, never values). */
export function changedFields(before: (AssistantFields & { aliasAddress: string }) | null, after: AssistantInput): AssistantField[] {
  if (!before) return [];
  const out: AssistantField[] = [];
  if (before.aliasAddress !== after.aliasAddress) out.push("alias");
  if (before.displayName !== after.displayName) out.push("name");
  if (before.title !== after.title) out.push("title");
  if (before.company !== after.company) out.push("company");
  if (before.website !== after.website) out.push("website");
  if ((before.ownerReference ?? null) !== after.ownerReference) out.push("reference");
  return out;
}
