import { describe, expect, it } from "vitest";
import "./setup-env";
import { emailSendPayload } from "@/lib/approvals/payload";
import { displayNameOk, isBlankValue, parseAssistantInput, type AssistantInput } from "@/lib/assistant/identity";
import { assertHeaderBlock, ComposeError, fromHeader } from "@/lib/gmail/compose";

// Send-as-assistant (tester, round 2), no database. The D2 fix (isBlankValue, names refuse any
// default-ignorable or format character, displayNameOk aligned), attacked from both sides:
// - no blank-rendering value is accepted by any field, singly or in random combinations;
// - no default-ignorable or format code point is accepted anywhere inside a name or owner
//   reference, and the payload schema and the From builder refuse the same names;
// - Settings and displayNameOk agree for every code point at the start, inside and at the end of a
//   name (so nothing Settings stores can later be refused when the item is built);
// - real names in many scripts (precomposed and decomposed marks, Indic, Arabic, Hebrew, CJK,
//   Korean NFC and NFD, apostrophes, hyphens) are still accepted and round-trip through From.
// All non-ASCII test data is written as code point numbers.

const cp = (...c: number[]) => String.fromCodePoint(...c);
const hex = (s: string) => [...s].map((c) => "U+" + c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")).join(" ");
const ALIAS = "sam@example.com";
const base: AssistantInput = { aliasAddress: ALIAS, displayName: "Sam", title: "Executive Assistant", company: "Example Co", website: "example.com", ownerReference: "Ms Example" };
const FIELDS = [
  ["aliasAddress", "alias"],
  ["displayName", "name"],
  ["title", "title"],
  ["company", "company"],
  ["website", "website"],
  ["ownerReference", "reference"],
] as const;
const result = (field: keyof AssistantInput, v: string) => {
  const r = parseAssistantInput({ ...base, [field]: v });
  return r.ok ? "ok" : r.error;
};
const payloadBase = { to: ["a@example.org"], cc: [], subject: "s", bodyText: "b", quote: null, threading: null, replyToNotice: false };

/** Blank-rendering by an independent definition (not the module's regex). */
const BLANK_DEF = /^[\p{Default_Ignorable_Code_Point}\p{Cf}\p{White_Space}\p{Zs}\p{M}]$/u;
const HIDDEN_DEF = /^[\p{Default_Ignorable_Code_Point}\p{Cf}]$/u;
const EXTRA_BLANK = [0x115f, 0x1160, 0x2800, 0x3164, 0xffa0];

function* allCodePoints() {
  for (let c = 0; c <= 0x10ffff; c++) if (c < 0xd800 || c > 0xdfff) yield c;
}

/** mulberry32, so any failure is reproducible from the seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fromDisplay(line: string): string {
  const unfolded = line.replace(/\r\n /g, " ");
  const m = /^From: (.*) <([^<>]+)>$/.exec(unfolded);
  if (!m) throw new Error(`unexpected From: ${JSON.stringify(line)}`);
  expect(m[2]).toBe(ALIAS);
  const d = m[1]!;
  if (d.startsWith('"')) return d.slice(1, -1).replace(/\\(.)/g, "$1");
  return Buffer.concat(
    d.split(" ").map((w) => {
      const e = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(w);
      expect(e, w).not.toBeNull();
      return Buffer.from(e![1]!, "base64");
    }),
  ).toString("utf8");
}

describe("tester r2: blank-only values are empty (plan §4.1, D2)", () => {
  it("every single blank-rendering code point (independent definition) is _empty or _invalid in every field, never accepted", () => {
    const accepted: string[] = [];
    const counts: Record<string, number> = {};
    for (const c of allCodePoints()) {
      const s = cp(c);
      if (!(BLANK_DEF.test(s) || EXTRA_BLANK.includes(c))) continue;
      expect(isBlankValue(s), hex(s)).toBe(true);
      for (const [field] of FIELDS) {
        const r = result(field, s);
        counts[r.replace(/^assistant_[a-z]+_/, "")] = (counts[r.replace(/^assistant_[a-z]+_/, "")] ?? 0) + 1;
        if (r === "ok") accepted.push(`${field} ${hex(s)}`);
      }
      expect(displayNameOk(s), hex(s)).toBe(false);
    }
    expect(accepted).toEqual([]);
    // Both outcomes occur: controls/bidi are _invalid first, the rest _empty.
    expect(counts.empty).toBeGreaterThan(30_000);
    expect(counts.invalid).toBeGreaterThan(100);
  });

  it("20,000 random combinations of blank-rendering characters (incl. spaces between) are never accepted by any field", () => {
    const pool = [
      ...EXTRA_BLANK, 0x20, 0xa0, 0x3000, 0x1680, 0x2007, 0x202f, 0x205f, 0x200b, 0x200c, 0x200d, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0xad, 0x34f, 0x17b4, 0x17b5,
      0x180b, 0x180e, 0x180f, 0xfe00, 0xfe0f, 0xe0100, 0xe01ef, 0xe0001, 0xe0020, 0xe007f, 0x1d173, 0x1d17a, 0x1bca0, 0x13430, 0xfff0, 0xfeff, 0x2065, 0x206a, 0x301, 0x20dd, 0x16fe4,
      0x0e31, 0x093e, 0x0331, 0x0600, 0x06dd, 0x110bd,
    ];
    const r = rng(42_2026);
    for (let i = 0; i < 20_000; i++) {
      const n = 1 + Math.floor(r() * 10);
      let s = "";
      for (let k = 0; k < n; k++) s += cp(pool[Math.floor(r() * pool.length)]!);
      expect(isBlankValue(s.trim()), hex(s)).toBe(true);
      for (const [field] of FIELDS) expect(result(field, s), `${field} ${hex(s)}`).not.toBe("ok");
      expect(displayNameOk(s), hex(s)).toBe(false);
    }
  });

  it("a visible value is not blank: one visible code point among blanks keeps title and company accepted", () => {
    for (const v of [cp(0x3164, 0x41), cp(0x41, 0x2800), cp(0x2800) + "CEO" + cp(0x2800), cp(0x301) + ".", cp(0x200b) + "x"]) {
      expect(isBlankValue(v), hex(v)).toBe(false);
      expect(result("title", v), hex(v)).toBe("ok");
      expect(result("company", v), hex(v)).toBe("ok");
    }
  });
});

describe("tester r2: names refuse hidden characters anywhere (D2)", () => {
  it("every default-ignorable or Cf code point at the start, inside or at the end of a name is refused by Settings (name and reference), displayNameOk, the payload schema and fromHeader", () => {
    const leaks: string[] = [];
    let checked = 0;
    for (const c of allCodePoints()) {
      const h = cp(c);
      if (!HIDDEN_DEF.test(h)) continue;
      for (const v of [h + "Sam", "Sa" + h + "m", "Sam" + h, "Sam " + h + "Lee"]) {
        checked++;
        // Settings may trim an edge character away (JS trim removes the BOM): then what is stored
        // has no hidden character and that's fine. Whatever is stored must contain none.
        const r = parseAssistantInput({ ...base, displayName: v, ownerReference: v });
        if (r.ok && [...r.value.displayName, ...(r.value.ownerReference ?? "")].some((ch) => HIDDEN_DEF.test(ch))) leaks.push(`settings ${hex(v)}`);
        if (r.ok && v.trim() === v) leaks.push(`settings accepted untrimmed ${hex(v)}`);
        if (displayNameOk(v)) leaks.push(`displayNameOk ${hex(v)}`);
        if (emailSendPayload.safeParse({ ...payloadBase, sender: { as: "assistant", address: ALIAS, name: v } }).success) leaks.push(`payload ${hex(v)}`);
        let code: string | null = null;
        try {
          fromHeader(ALIAS, v);
        } catch (e) {
          code = e instanceof ComposeError ? e.code : "other";
        }
        if (code !== "from_name") leaks.push(`fromHeader ${hex(v)} ${code}`);
      }
    }
    expect(leaks).toEqual([]);
    expect(checked).toBeGreaterThan(4 * 4000);
  });

  it("Settings and displayNameOk agree for every code point at the start, inside and at the end of a name (nothing stored is refused later)", () => {
    const disagree: string[] = [];
    for (const c of allCodePoints()) {
      const s = cp(c);
      for (const v of [s + "am", "Sa" + s + "m", "Sa" + s]) {
        const r = parseAssistantInput({ ...base, displayName: v, ownerReference: v });
        const stored = v.trim();
        if (r.ok) {
          if (!displayNameOk(r.value.displayName)) disagree.push(`stored-but-refused ${hex(v)}`);
          if (r.value.displayName !== stored) disagree.push(`stored-changed ${hex(v)}`);
        } else if (v === stored && displayNameOk(v) && r.error.startsWith("assistant_name")) {
          // (A raw value with an edge tab or line break is refused by Settings before trimming,
          // which is stricter and safe; only untrimmed values must agree in this direction.)
          disagree.push(`refused-but-ok ${hex(v)} ${r.error}`);
        }
      }
    }
    expect(disagree.slice(0, 20)).toEqual([]);
  }, 120_000);
});

describe("tester r2: real names are still accepted (no false refusals)", () => {
  const NAMES: Record<string, string> = {
    "precomposed e-acute": "Jos" + cp(0xe9),
    "decomposed e + U+0301": "Jose" + cp(0x301),
    "diaeresis": "Zo" + cp(0xeb),
    "Vietnamese NFC": ("Nguy" + cp(0x1ec5) + "n Th" + cp(0x1ecb)).normalize("NFC"),
    "Vietnamese NFD (stacked marks)": ("Nguy" + cp(0x1ec5) + "n Th" + cp(0x1ecb)).normalize("NFD"),
    "Yoruba stacked marks": "Ad" + cp(0xe9, 0x323, 0x301),
    "Hindi (virama + vowel signs)": cp(0x92a, 0x94d, 0x930, 0x93f, 0x92f, 0x93e),
    "Hindi Shri": cp(0x936, 0x94d, 0x930, 0x940),
    "Tamil": cp(0xb95, 0xbbe, 0xbb0, 0xbcd, 0xba4, 0xbcd, 0xba4, 0xbbf, 0xb95, 0xbcd),
    "Arabic": cp(0x645, 0x62d, 0x645, 0x62f),
    "Arabic with harakat": cp(0x645, 0x64f, 0x62d, 0x64e, 0x645, 0x651, 0x64e, 0x62f),
    "Arabic with tatweel": cp(0x645, 0x640, 0x62d, 0x645, 0x62f),
    "Persian without ZWNJ": cp(0x639, 0x644, 0x6cc, 0x631, 0x636, 0x627),
    "Hebrew": cp(0x5e9, 0x5e8, 0x5d4),
    "Hebrew with niqqud": cp(0x5e9, 0x5b8, 0x5c2, 0x5e8, 0x5b8, 0x5d4),
    "Chinese": cp(0x674e, 0x534e),
    "Japanese kana": cp(0x3055, 0x304f, 0x3089),
    "Korean NFC": cp(0xd55c, 0xc9c0, 0xbbfc),
    "Korean NFD (conjoining jamo)": cp(0xd55c, 0xc9c0, 0xbbfc).normalize("NFD"),
    "Thai": cp(0xe2a, 0xe21, 0xe0a, 0xe32, 0xe22),
    "Greek": cp(0x394, 0x3b7, 0x3bc, 0x3ae, 0x3c4, 0x3c1, 0x3b7, 0x3c2),
    "Cyrillic": cp(0x41e, 0x43b, 0x44c, 0x433, 0x430),
    "Ethiopic": cp(0x12a0, 0x1260, 0x1260),
    "Khmer": cp(0x179f, 0x17bb, 0x1781),
    "Georgian": cp(0x10dc, 0x10d8, 0x10dc, 0x10dd),
    "Turkish dotted I": cp(0x130) + "lker",
    "Hawaiian okina (U+02BB)": "Ka" + cp(0x2bb) + "iulani",
    "modifier apostrophe (U+02BC)": "O" + cp(0x2bc) + "Brien",
    "ASCII apostrophe": "O'Brien",
    "ASCII hyphen": "Anne-Marie",
    "initials": "J. R.",
    "two words": "Mary Jane",
  };

  for (const [label, name] of Object.entries(NAMES)) {
    it(`accepted everywhere and round-trips through From: ${label}`, () => {
      expect(result("displayName", name), hex(name)).toBe("ok");
      expect(result("ownerReference", name), hex(name)).toBe("ok");
      expect(displayNameOk(name), hex(name)).toBe(true);
      expect(emailSendPayload.safeParse({ ...payloadBase, sender: { as: "assistant", address: ALIAS, name } }).success).toBe(true);
      const line = fromHeader(ALIAS, name);
      assertHeaderBlock(line);
      expect(fromDisplay(line)).toBe(name);
    });
  }
});
