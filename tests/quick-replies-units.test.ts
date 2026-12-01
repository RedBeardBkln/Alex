import { describe, expect, it } from "vitest";
import { templateIdDetail, templatesReorderedDetail } from "@/lib/quick-replies/audit-details";
import {
  parseTemplateInput,
  TEMPLATE_BODY_FORM_MAX,
  TEMPLATE_BODY_MAX,
  TEMPLATE_LIMIT,
  TEMPLATE_TITLE_FORM_MAX,
  TEMPLATE_TITLE_MAX,
} from "@/lib/quick-replies/templates";
import { PREVIEW_CHARS, previewText, quickReplyParentId } from "@/lib/quick-replies/view";

// Quick replies QR1 (coder), plan A.8 "Unit": template input rules, audit detail shapes and the
// thread page's pure helpers. Characters outside printable ASCII are built with String.fromCodePoint.

const cp = (...c: number[]) => String.fromCodePoint(...c);
const ok = (title: string, body: string) => {
  const r = parseTemplateInput(title, body);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};
const err = (title: string, body: string) => {
  const r = parseTemplateInput(title, body);
  return r.ok ? "ok" : r.error;
};

describe("limits (owner Q5)", () => {
  it("20 templates, title 60, body 2,000; raw form maxima above them", () => {
    expect([TEMPLATE_LIMIT, TEMPLATE_TITLE_MAX, TEMPLATE_BODY_MAX]).toEqual([20, 60, 2_000]);
    expect([TEMPLATE_TITLE_FORM_MAX, TEMPLATE_BODY_FORM_MAX]).toEqual([1_000, 10_000]);
  });
});

describe("parseTemplateInput: title", () => {
  it("trims, keeps the text, and turns lone surrogates into U+FFFD", () => {
    expect(ok("  Not interested  ", "Thanks")).toEqual({ title: "Not interested", body: "Thanks" });
    expect(ok(`A${cp(0xd800)}B`, "x").title).toBe(`A${cp(0xfffd)}B`);
  });
  it("empty, whitespace-only and invisible-only titles are empty", () => {
    expect(err("", "x")).toBe("title_empty");
    expect(err("   ", "x")).toBe("title_empty");
    expect(err(cp(0x200b, 0xfeff, 0x2060), "x")).toBe("title_empty");
    // Invisible characters next to visible text are kept (e.g. ZWJ in emoji).
    expect(ok(`Hi ${cp(0x1f468, 0x200d, 0x1f4bb)}`, "x").title).toBe(`Hi ${cp(0x1f468, 0x200d, 0x1f4bb)}`);
  });
  it("60 units pass, 61 fail, counted after trimming; an astral character at the edge counts as two", () => {
    expect(ok("a".repeat(60), "x").title).toHaveLength(60);
    expect(ok(` ${"a".repeat(60)} `, "x").title).toHaveLength(60);
    expect(err("a".repeat(61), "x")).toBe("title_too_long");
    expect(ok("a".repeat(58) + cp(0x1f600), "x").title).toHaveLength(60);
    expect(err("a".repeat(59) + cp(0x1f600), "x")).toBe("title_too_long");
  });
  it("tab, newline, CR, U+2028/2029, NUL, DEL, C1 and bidi controls are refused", () => {
    for (const bad of ["a\tb", "a\nb", "a\rb", "a\r\nb", `a${cp(0x2028)}b`, `a${cp(0x2029)}b`, `a${cp(0)}b`, `a${cp(0x7f)}b`, `a${cp(0x85)}b`, `a${cp(0x9b)}b`, `a${cp(0x202e)}b`, `a${cp(0x2066)}b`, `a${cp(0x200f)}b`, `a${cp(0x61c)}b`]) {
      expect(err(bad, "x"), JSON.stringify(bad)).toBe("title_invalid");
    }
    // A trailing newline is refused too (not trimmed away first).
    expect(err("Title\n", "x")).toBe("title_invalid");
  });
  it("raw input over the form maximum is refused as too long before any parsing", () => {
    expect(err(" ".repeat(TEMPLATE_TITLE_FORM_MAX + 1), "x")).toBe("title_too_long");
    expect(err(`${cp(0)}`.repeat(TEMPLATE_TITLE_FORM_MAX + 1), "x")).toBe("title_too_long");
    // At the maximum the rules run (trimmed to one character here).
    expect(ok(`${" ".repeat(TEMPLATE_TITLE_FORM_MAX - 1)}a`, "x").title).toBe("a");
  });
});

describe("parseTemplateInput: body", () => {
  it("CRLF and CR become LF; tab and newline are kept; the value is trimmed", () => {
    expect(ok("t", " Line 1\r\nLine 2\rLine\t3 \n").body).toBe("Line 1\nLine 2\nLine\t3");
    expect(ok("t", `a${cp(0xdc00)}`).body).toBe(`a${cp(0xfffd)}`);
  });
  it("empty, whitespace-only and invisible-only bodies are empty", () => {
    expect(err("t", "")).toBe("body_empty");
    expect(err("t", " \n\t ")).toBe("body_empty");
    expect(err("t", cp(0x200b, 0x200c))).toBe("body_empty");
  });
  it("2,000 units pass, 2,001 fail (after trimming), with an astral character at the edge", () => {
    expect(ok("t", "a".repeat(2_000)).body).toHaveLength(2_000);
    expect(ok("t", `\n${"a".repeat(2_000)}\n`).body).toHaveLength(2_000);
    expect(err("t", "a".repeat(2_001))).toBe("body_too_long");
    expect(ok("t", "a".repeat(1_998) + cp(0x1f600)).body).toHaveLength(2_000);
    expect(err("t", "a".repeat(1_999) + cp(0x1f600))).toBe("body_too_long");
  });
  it("NUL, ESC, other C0, DEL, C1 and bidi controls are refused", () => {
    for (const c of [0, 0x1b, 0x08, 0x0b, 0x0c, 0x7f, 0x80, 0x85, 0x9f, 0x202a, 0x202e, 0x2066, 0x2069, 0x200e, 0x61c]) {
      expect(err("t", `a${cp(c)}b`), c.toString(16)).toBe("body_invalid");
    }
  });
  it("U+2028 and other invisible characters are allowed in the body (shown by the approval page warning)", () => {
    expect(ok("t", `a${cp(0x2028)}b${cp(0x200b)}c`).body).toBe(`a${cp(0x2028)}b${cp(0x200b)}c`);
  });
  it("raw input over the form maximum is refused as too long before any parsing", () => {
    expect(err("t", " ".repeat(TEMPLATE_BODY_FORM_MAX + 1))).toBe("body_too_long");
    expect(err("t", `${cp(0)}`.repeat(TEMPLATE_BODY_FORM_MAX + 1))).toBe("body_too_long");
  });
  it("the title is checked before the body", () => {
    expect(err("", "")).toBe("title_empty");
    expect(err("a\tb", `${cp(0)}`)).toBe("title_invalid");
  });
});

describe("audit details are content-free", () => {
  it("template id only, or nothing", () => {
    expect(templateIdDetail("00000000-0000-4000-8000-000000000001")).toEqual({ templateId: "00000000-0000-4000-8000-000000000001" });
    expect(templatesReorderedDetail()).toEqual({});
  });
});

describe("thread page helpers", () => {
  it("previewText: the first 140 units with an ellipsis when cut, never half a surrogate pair", () => {
    expect(PREVIEW_CHARS).toBe(140);
    expect(previewText("short")).toBe("short");
    expect(previewText("a".repeat(140))).toBe("a".repeat(140));
    expect(previewText("a".repeat(141))).toBe(`${"a".repeat(140)}…`);
    const astral = "a".repeat(139) + cp(0x1f600) + "b";
    expect(previewText(astral)).toBe(`${"a".repeat(139)}…`);
  });
  it("quickReplyParentId: the last visible message, or null when nothing is visible", () => {
    expect(quickReplyParentId([])).toBeNull();
    expect(quickReplyParentId([{ id: "m1" }, { id: "m2" }, { id: "m3" }])).toBe("m3");
  });
});
