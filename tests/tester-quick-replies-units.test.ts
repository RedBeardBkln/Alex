import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { buildEmailPayload } from "@/lib/approvals/service";
import { parseTemplateInput, TEMPLATE_BODY_FORM_MAX, TEMPLATE_BODY_MAX, TEMPLATE_TITLE_FORM_MAX, TEMPLATE_TITLE_MAX } from "@/lib/quick-replies/templates";
import { PREVIEW_CHARS, previewText } from "@/lib/quick-replies/view";
import { QUICK_REPLY_ERRORS, quickReplyError } from "@/app/(app)/inbox/[threadId]/quick-replies";

// Quick replies QR1 (tester, round 1). An independent oracle of plan A.6's input rules swept over
// every BMP code point plus astral samples, in the title and in the body; a cross-check that every
// body the template rules accept is also accepted by the reply payload builder (so a click can't
// fail with invalid_body/body_too_long); boundary cases at the raw-form maxima with CRLF; the
// preview cut on an astral character; and that every refusal code the actions can produce has a
// fixed message (Settings and the thread page). Characters are built with String.fromCodePoint.

const cp = (...c: number[]) => String.fromCodePoint(...c);
const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const isBidi = (c: number) => c === 0x061c || c === 0x200e || c === 0x200f || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
/** Plan A.6 title rule: C0 (tab/newline/CR too), DEL, C1, U+2028/2029, bidi. */
const titleForbidden = (c: number) => c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f) || c === 0x2028 || c === 0x2029 || isBidi(c);
/** Plan A.6 body rule: tab and newline (CR becomes LF) allowed; other C0, DEL, C1, bidi refused. */
const bodyForbidden = (c: number) => (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f || (c >= 0x80 && c <= 0x9f) || isBidi(c);
const isSurrogate = (c: number) => c >= 0xd800 && c <= 0xdfff;

const reply = (bodyText: string) =>
  buildEmailPayload(
    { to: "vendor@example.org", cc: "", subject: "Re: Offer", bodyText, includeQuote: false },
    { quote: () => null, threading: { gmailThreadId: "t1", inReplyTo: "<a@example.org>", references: ["<a@example.org>"] }, parent: null, previousNotice: false, signature: null },
  );

describe("parseTemplateInput against an independent oracle (every BMP code point, plus astral samples)", () => {
  const points = [...Array(0x10000).keys(), 0x1f600, 0x1f468, 0xe0041, 0xe007f, 0x10ffff];
  it("title: refused exactly when the plan's title rule says so; accepted values keep the character", () => {
    const wrong: string[] = [];
    for (const c of points) {
      if (isSurrogate(c)) continue;
      const ch = cp(c);
      const r = parseTemplateInput(`a${ch}b`, "x");
      const want = titleForbidden(c) ? "title_invalid" : "ok";
      const got = r.ok ? "ok" : r.error;
      if (got !== want || (r.ok && r.value.title !== `a${ch}b` && !/^\s$/u.test(ch))) wrong.push(`U+${c.toString(16)}:${got}`);
    }
    expect(wrong).toEqual([]);
  });
  it("body: refused exactly when the plan's body rule says so", () => {
    const wrong: string[] = [];
    for (const c of points) {
      if (isSurrogate(c)) continue;
      const r = parseTemplateInput("t", `a${cp(c)}b`);
      const want = bodyForbidden(c) ? "body_invalid" : "ok";
      const got = r.ok ? "ok" : r.error;
      if (got !== want) wrong.push(`U+${c.toString(16)}:${got}`);
    }
    expect(wrong).toEqual([]);
  });
  it("every body the template rules accept is accepted unchanged by the reply payload builder (a click can't hit invalid_body)", () => {
    const wrong: string[] = [];
    for (const c of points) {
      if (isSurrogate(c) || bodyForbidden(c)) continue;
      const parsed = parseTemplateInput("t", `a${cp(c)}b`);
      if (!parsed.ok) continue;
      const built = reply(parsed.value.body);
      if (!built.ok) wrong.push(`U+${c.toString(16)}:${built.error}`);
      else if (built.payload.bodyText !== parsed.value.body) wrong.push(`U+${c.toString(16)}:changed`);
    }
    // At the limits too: 2,000 units of mixed astral/newline/tab text, and lone surrogates (U+FFFD).
    for (const body of ["x".repeat(TEMPLATE_BODY_MAX), `${cp(0x1f600).repeat(999)}xy`, `a\tb\n`.repeat(500).trim(), `${cp(0xd800)}x${cp(0xdc00)}`]) {
      const parsed = parseTemplateInput("t", body);
      expect(parsed.ok, body.slice(0, 20)).toBe(true);
      if (!parsed.ok) continue;
      const built = reply(parsed.value.body);
      if (!built.ok) wrong.push(`limit:${built.error}`);
    }
    expect(wrong).toEqual([]);
  });
  it("lone surrogates anywhere become U+FFFD (never stored ill-formed)", () => {
    for (const s of [cp(0xd800), cp(0xdbff), cp(0xdc00), `${cp(0xdc00)}${cp(0xd800)}`]) {
      const r = parseTemplateInput(`T${s}`, `B${s}`);
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.value.title.isWellFormed()).toBe(true);
        expect(r.value.body.isWellFormed()).toBe(true);
        expect(r.value.title.startsWith("T")).toBe(true);
      }
    }
  });
});

describe("boundaries the coder's tests don't reach", () => {
  it("raw form maxima: exactly the maximum is parsed (and may trim to a valid value); one more is refused unparsed", () => {
    expect(parseTemplateInput(`${" ".repeat(TEMPLATE_TITLE_FORM_MAX - 1)}a`, "x")).toEqual({ ok: true, value: { title: "a", body: "x" } });
    expect(parseTemplateInput(`${" ".repeat(TEMPLATE_TITLE_FORM_MAX)}a`, "x")).toEqual({ ok: false, error: "title_too_long" });
    expect(parseTemplateInput("t", `${" ".repeat(TEMPLATE_BODY_FORM_MAX - 1)}b`)).toEqual({ ok: true, value: { title: "t", body: "b" } });
    expect(parseTemplateInput("t", `${" ".repeat(TEMPLATE_BODY_FORM_MAX)}b`)).toEqual({ ok: false, error: "body_too_long" });
  });
  it("a browser-submitted textarea (CRLF) of 2,000 units with newlines is counted after CRLF -> LF", () => {
    // 1,000 lines of "a" joined by CRLF = 2,999 raw units, 1,999 after normalising: accepted.
    const raw = Array(1000).fill("a").join("\r\n");
    const r = parseTemplateInput("t", raw);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.body).toBe(Array(1000).fill("a").join("\n"));
    // 1,001 lines: 2,001 units after normalising: refused.
    expect(parseTemplateInput("t", Array(1001).fill("a").join("\r\n"))).toEqual({ ok: false, error: "body_too_long" });
  });
  it("a title refusal wins over a body refusal; both kept fixed codes (typed text never in the result)", () => {
    expect(parseTemplateInput("a\tb", cp(0))).toEqual({ ok: false, error: "title_invalid" });
    expect(parseTemplateInput("", "")).toEqual({ ok: false, error: "title_empty" });
    expect(parseTemplateInput("x".repeat(TEMPLATE_TITLE_MAX + 1), "")).toEqual({ ok: false, error: "title_too_long" });
  });
  it("invisible-only values (tags, FEFF, U+180E, word joiner, mixed with spaces) count as empty", () => {
    for (const s of [cp(0xe0041, 0xe0042), ` ${cp(0xfeff)} `, cp(0x180e), cp(0x2060, 0x2061), `${cp(0x200b)}\n${cp(0x200c)}`]) {
      expect(parseTemplateInput(s.replace(/\n/g, ""), "x"), JSON.stringify(s)).toEqual({ ok: false, error: "title_empty" });
      expect(parseTemplateInput("t", s), JSON.stringify(s)).toEqual({ ok: false, error: "body_empty" });
    }
  });
  it("the preview never splits a surrogate pair at the cut and marks a cut", () => {
    const body = `${"a".repeat(PREVIEW_CHARS - 1)}${cp(0x1f600)}tail`;
    const p = previewText(body);
    expect(p.isWellFormed()).toBe(true);
    expect(p).toBe(`${"a".repeat(PREVIEW_CHARS - 1)}${cp(0x2026)}`);
    expect(previewText("a".repeat(PREVIEW_CHARS))).toBe("a".repeat(PREVIEW_CHARS));
  });
});

describe("every refusal code has a fixed message", () => {
  it("thread page: every InputError proposeReply can return for a reply is mapped (not_found is routed separately)", () => {
    const svc = read("src/lib/approvals/service.ts");
    const union = svc.slice(svc.indexOf("export type InputError ="), svc.indexOf("/** A refused save."));
    const codes = [...union.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
    expect(codes.length).toBeGreaterThan(8);
    // New-message-only codes (buildEmailPayload returns them only with newMessage; account_inactive
    // comes only from proposeNewMessage).
    const newMessageOnly = new Set(["empty_subject", "empty_body", "idn_not_punycode", "account_inactive"]);
    const missing = codes.filter((c) => c !== "not_found" && !newMessageOnly.has(c) && quickReplyError(c) === null);
    expect(missing).toEqual([]);
    // The new-message-only claims hold in the source: proposeReply never names them.
    const pr = svc.slice(svc.indexOf("export async function proposeReply("));
    const body = pr.slice(0, pr.indexOf("\n}\n"));
    for (const c of newMessageOnly) expect(body.includes(`"${c}"`), c).toBe(false);
    // The action's own codes.
    for (const c of ["invalid", "template_gone", "stale"]) expect(quickReplyError(c), c).not.toBeNull();
    // Prototype keys and junk show nothing.
    for (const c of ["constructor", "__proto__", "toString", "hasOwnProperty", "", "INVALID", "not_found"]) expect(quickReplyError(c), c).toBeNull();
    for (const text of Object.values(QUICK_REPLY_ERRORS)) expect(text).not.toMatch(/\$\{|undefined/);
  });

  it("Settings: every code the template actions redirect with has fixed text in NOTICES or ERRORS", () => {
    const actions = read("src/app/(app)/settings/actions.ts");
    const page = read("src/app/(app)/settings/page.tsx");
    const templates = read("src/lib/quick-replies/templates.ts");
    const errUnion = templates.slice(templates.indexOf("export type TemplateInputError ="), templates.indexOf("export type TemplateInput ="));
    const errors = new Set([...[...errUnion.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!), "limit_reached", ...[...actions.matchAll(/settingsError\("([a-z_]+)"\)/g)].map((m) => m[1]!)]);
    const notices = new Set([...actions.matchAll(/settingsNotice\("([a-z_]+)"\)/g)].map((m) => m[1]!));
    for (const m of actions.matchAll(/settingsNotice\(result\.\w+ \? "([a-z_]+)" : "([a-z_]+)"\)/g)) {
      notices.add(m[1]!);
      notices.add(m[2]!);
    }
    expect(errors.size).toBeGreaterThanOrEqual(10);
    expect(notices.size).toBeGreaterThanOrEqual(5);
    const block = (name: string) => {
      const at = page.indexOf(`const ${name}: Record<string, string> = {`);
      return page.slice(at, page.indexOf("};", at));
    };
    for (const c of errors) expect(block("ERRORS"), `error ${c}`).toMatch(new RegExp(`\\n\\s*${c}:`));
    for (const c of notices) expect(block("NOTICES"), `notice ${c}`).toMatch(new RegExp(`\\n\\s*${c}:`));
  });
});
