import { describe, expect, it } from "vitest";
import "./setup-env";
import { cleanSuggestion } from "@/lib/quick-replies/suggestion-rules";

// QR2 tester round 2 (2026-12-02): attacks on the round 2 rule changes in suggestion-rules.ts
// (D2 separator run, D3 default-ignorable strip, D4 non-ASCII TLD, O1 SCHEME_LIKE and bracketed
// IPv6). Constructed text only; non-ASCII characters are written as code points.

const cp = (...c: number[]) => String.fromCodePoint(...c);
const dropped = (s: string) => cleanSuggestion(s) === null;
const show = (s: string) => JSON.stringify(s).replace(/[^\x20-\x7e]/g, (ch) => `<U+${ch.codePointAt(0)!.toString(16)}>`);

describe("round 2: ordinary replies the new rules must keep", () => {
  it("holds: colons, times, dates, prices and room numbers in ordinary replies", () => {
    const keep = [
      "Re: Tuesday works for me.",
      "Sure, 10:30 works.",
      "Monday at 3:00pm, ok?",
      "Meeting at 9:00 - 10:00 is fine.",
      "The price is $1,200 as discussed.",
      "Total is $12,500.00 for the year.",
      "Room 3B is booked.",
      "Dec 1, 2026 works.",
      "See you on 12/1.",
      "Ratio 2:1 is fine.",
      "Thanks:) see you then.",
      "Note: 3pm is better.",
      "Option A: yes, option B: no.",
      "From 9 to 5, Mon-Fri.",
      "Yes, at 3pm-4pm.",
      "Order #4821 has shipped.",
      "Merci beaucoup. Tr" + cp(0xe8) + "s bien.",
    ];
    for (const s of keep) expect(cleanSuggestion(s), s).toBe(s);
  });

  it("time ranges written as '2:30pm-3:30pm' are ordinary scheduling text, not a scheme", () => {
    // DEFECT (tester, round 2): SCHEME_LIKE has no left boundary, so in "2:30pm-3:30pm" it matches
    // "pm-3" + ":" + "3" (a letter, then letters/digits/"-", a colon and a digit) and the whole
    // suggestion is dropped. The coder's notes say times are kept because they start with a digit;
    // that is only true when no letter comes before the hour.
    for (const s of [
      "How about Thursday 2:30pm-3:30pm?",
      "Can we do 10am-11:30am instead?",
      "I'm free 9am-10:00 on Monday.",
      "See you at 4:45pm-5:15pm, room 12.",
    ]) {
      expect(cleanSuggestion(s), s).toBe(s);
    }
  });
});

describe("round 2: SCHEME_LIKE and bracketed IPv6 (O1)", () => {
  it("holds: upper/mixed case, full-width and small colons (NFKC), whitespace inside the scheme, IPv6", () => {
    const drop = [
      "Try javascript:alert(1) please",
      "Try JAVASCRIPT:alert(1)",
      "Try JavaScript:alert(1)",
      "Try VBSCRIPT:msgbox",
      "Try DATA:text/html,hi",
      "Try sms:+15551",
      `Try javascript${cp(0xff1a)}alert(1)`, // full-width colon
      `Try javascript${cp(0xfe55)}alert(1)`, // small colon
      `Try javascript${cp(0xfe13)}alert(1)`, // vertical colon
      "Try java\tscript:alert(1)", // collapsed to a space; "script:" still matches
      `Try ${cp(0xff4a, 0xff41, 0xff56, 0xff41)}script:alert(1)`, // full-width letters (NFKC)
      `Try javascript:${cp(0xff41)}lert(1)`,
      "Try javascript:%61lert(1)",
      `Try javascript:${cp(0x200b)}alert(1)`, // ZWSP stripped first
      `Try javascript:${cp(0xad)}alert(1)`, // SHY stripped first
      "Open localhost:3000",
      "Open [2001:db8::1]",
      "Open [::1]",
      "Open [::ffff:127.0.0.1]",
      "Open [FE80:0:0:0:0:0:0:1]",
    ];
    for (const s of drop) expect(dropped(s), show(s)).toBe(true);
    // Not colons to any URL parser (ratio, modifier-letter colons, Armenian full stop): no link,
    // kept as text. Recorded so a later change is deliberate.
    for (const x of [0x2236, 0xa789, 0x2d0, 0x589]) {
      const s = `Try javascript${cp(x)}alert(1)`;
      expect(cleanSuggestion(s), show(s)).toBe(s);
    }
    // A bracketed time stays text.
    expect(cleanSuggestion("Agenda [10:30:00] confirmed.")).toBe("Agenda [10:30:00] confirmed.");
  });

  it("a scheme followed by punctuation that browsers still follow is dropped (plan B.6: any `scheme:`)", () => {
    // DEFECT (tester, round 2): SCHEME_LIKE requires a letter, digit, / + % ? # or backslash after
    // the colon. These are valid URLs a browser follows (javascript: runs the expression, data:,x
    // is a data URL), so the code comment "catches every scheme a client could follow" doesn't hold.
    for (const s of ["Try javascript:(alert)(1)", "Try javascript:'x'", "Try javascript:!0", "Try javascript:[].x", "Try data:,hello", "Try data:;base64,SGk="]) {
      expect(dropped(s), s).toBe(true);
    }
  });
});

describe("round 2: phone rule (D2) and default-ignorable strip (D3)", () => {
  it("holds: spaced separator runs incl. Unicode dashes, U+2212 and full-width forms; mixed scripts", () => {
    const drop = [
      "555 - 123 - 4567",
      `555 ${cp(0x2013)} 123 ${cp(0x2013)} 4567`,
      `555 ${cp(0x2014)} 123 ${cp(0x2014)} 4567`,
      `555 ${cp(0x2212)} 123 ${cp(0x2212)} 4567`,
      `555${cp(0x2010)}1234`,
      `555${cp(0xfe63)}1234`,
      `555${cp(0x2e3a)}1234`,
      `555${cp(0x301c)}1234`,
      cp(0xff15, 0xff15, 0xff15, 0xff0d, 0xff11, 0xff12, 0xff13, 0xff0d, 0xff14, 0xff15, 0xff16, 0xff17), // full-width
      `555${cp(0xff08)}1${cp(0xff09)}234`, // full-width brackets (NFKC)
      `555${cp(0xff0f)}1234`, // full-width slash (NFKC)
      `555-${cp(0x661, 0x662, 0x663)}-4567`, // mixed Latin and Arabic-Indic digits
      "( 555 ) 123 4567",
      "555 . 123 . 4567",
      "555 / 123 / 4567",
      "[555] 123 4567",
      `555${cp(0x2009)}1234`, // thin space
      `555${cp(0x1680)}1234`, // ogham space mark
    ];
    for (const s of drop) expect(dropped(`Call ${s} now.`), show(s)).toBe(true);
    // Fewer than 7 digits still kept.
    for (const s of ["Call 555 - 123 now.", "It's 2 - 3 pm.", "Use 10 - 12 / 3."]) expect(cleanSuggestion(s), s).toBe(s);
  });

  it("holds: every Default_Ignorable code point is removed before the checks (number and domain)", () => {
    let n = 0;
    for (let c = 0; c <= 0x10ffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const x = cp(c);
      if (!/^\p{Default_Ignorable_Code_Point}$/u.test(x)) continue;
      n++;
      expect(dropped(`Call 555${x}1234 now.`), `phone U+${c.toString(16)}`).toBe(true);
      expect(dropped(`See bank${x}.com now.`), `domain U+${c.toString(16)}`).toBe(true);
      expect(dropped(`See bank.${x}com now.`), `domain2 U+${c.toString(16)}`).toBe(true);
    }
    expect(n).toBeGreaterThan(4_000);
  });

  it("a combining mark on a digit doesn't hide 7 digits in a row (Q8)", () => {
    // DEFECT (tester, round 2): PHONE_LIKE allows only separators between digits, and a combining
    // mark (Mn/Me, not default-ignorable) is neither removed nor a separator. "555" + U+0301 +
    // "1234" displays as 5551234 with an accent on the last 5, and is kept. Same for a combining
    // low line, a keycap (U+20E3) or an enclosing circle (U+20DD).
    for (const x of [0x301, 0x332, 0x20e3, 0x20dd]) {
      const s = `Call 555${cp(x)}1234 now.`;
      expect(dropped(s), show(s)).toBe(true);
    }
  });
});

describe("round 2: bare domains with a non-ASCII top-level label (D4)", () => {
  it("holds: Cyrillic, Chinese, Arabic, Hebrew and Tamil last labels; combining marks; with a path", () => {
    const ru = cp(0x440, 0x444);
    const drop = [
      `${cp(0x43f, 0x440, 0x438, 0x43c, 0x435, 0x440)}.${ru}`,
      `${cp(0x43f, 0x440, 0x438, 0x43c, 0x435, 0x440)}${cp(0xff0e)}${ru}`, // full-width full stop (NFKC)
      `${cp(0x43f, 0x440, 0x438, 0x43c, 0x435, 0x440)}${cp(0xfe52)}${ru}`, // small full stop (NFKC)
      `${cp(0x43f, 0x440, 0x438, 0x43c, 0x435, 0x440)}${cp(0x2024)}${ru}`, // one dot leader (NFKC)
      `${cp(0x4f8b, 0x5b50)}.${cp(0x4e2d, 0x56fd)}`,
      `bank.${ru}/login`,
      `bank.${cp(0x440, 0x301, 0x444)}`,
      `bank.${cp(0x645, 0x635, 0x631)}`,
      `bank.${cp(0x5e7, 0x5d5, 0x5dd)}`,
      `bank.${cp(0xb87, 0xba8, 0xbcd, 0xba4, 0xbbf, 0xbaf, 0xbbe)}`,
      "example.xn--p1ai",
    ];
    for (const s of drop) expect(dropped(`See ${s} for details.`), show(s)).toBe(true);
    // CJK sentences joined by an ideographic full stop stay text (coder's deliberate choice).
    const ja = `${cp(0x4e86, 0x89e3, 0x3057, 0x307e, 0x3057, 0x305f)}${cp(0x3002)}${cp(0x3088, 0x308d, 0x3057, 0x304f)}${cp(0x3002)}`;
    expect(cleanSuggestion(ja)).toBe(ja);
  });
});
