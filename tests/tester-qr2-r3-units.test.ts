import { describe, expect, it } from "vitest";
import "./setup-env";
import { cleanSuggestion, usableSuggestions } from "@/lib/quick-replies/suggestion-rules";

// QR2 tester round 3 (2026-12-02): the round 3 rule changes in suggestion-rules.ts (marks in the
// phone run, mark-free NFKD link check, SCHEME_LIKE left boundary, EXEC_SCHEME, space-looking
// separators incl. U+2800, \p{Cf} strip). Mostly false-positive guards on ordinary replies, plus
// whole-category sweeps. Constructed text only; every non-ASCII character is written as a code point.

const cp = (...c: number[]) => String.fromCodePoint(...c);
const dropped = (s: string) => cleanSuggestion(s) === null;
const show = (s: string) => JSON.stringify(s).replace(/[^\x20-\x7e]/g, (ch) => `<U+${ch.codePointAt(0)!.toString(16)}>`);

// Words in other scripts, as code points.
const W = {
  francais: cp(0x46, 0x72, 0x61, 0x6e, 0xe7, 0x61, 0x69, 0x73), // Francais with c-cedilla
  bientot: cp(0x62, 0x69, 0x65, 0x6e, 0x74, 0xf4, 0x74), // bientot with o-circumflex
  cafe: cp(0x63, 0x61, 0x66, 0xe9), // cafe with e-acute
  cafeDecomposed: cp(0x63, 0x61, 0x66, 0x65, 0x301),
  munoz: cp(0x4d, 0x75, 0xf1, 0x6f, 0x7a),
  gruesse: cp(0x47, 0x72, 0xfc, 0xdf, 0x65),
  muenchen: cp(0x4d, 0xfc, 0x6e, 0x63, 0x68, 0x65, 0x6e),
  camOn: cp(0x43, 0x1ea3, 0x6d, 0x20, 0x1a1, 0x6e), // Vietnamese "thank you"
  hen: cp(0x68, 0x1eb9, 0x6e), // Vietnamese
  thuHai: cp(0x74, 0x68, 0x1ee9, 0x20, 0x48, 0x61, 0x69),
  dhanyavad: cp(0x927, 0x928, 0x94d, 0x92f, 0x935, 0x93e, 0x926), // Hindi, virama + vowel sign
  somvar: cp(0x938, 0x94b, 0x92e, 0x935, 0x93e, 0x930),
  shukran: cp(0x634, 0x643, 0x631, 0x627, 0x64b), // Arabic with tanwin (Mn)
  toda: cp(0x5ea, 0x5d5, 0x5d3, 0x5d4), // Hebrew
  todaNiqqud: cp(0x5ea, 0x5bc, 0x5d5, 0x5b9, 0x5d3, 0x5b8, 0x5d4), // Hebrew with points (Mn)
  xiexie: cp(0x8c22, 0x8c22), // Chinese
  zhouyi: cp(0x5468, 0x4e00, 0x89c1, 0x3002), // "see you Monday." with U+3002
  arigato: cp(0x3042, 0x308a, 0x304c, 0x3068, 0x3046, 0x3002),
  kamsa: cp(0xac10, 0xc0ac, 0xd569, 0xb2c8, 0xb2e4), // Korean
  thai: cp(0xe02, 0xe2d, 0xe1a, 0xe04, 0xe38, 0xe13), // Thai with Mn vowel
};

describe("round 3: ordinary replies are kept and their text is unchanged", () => {
  it("holds: times, time ranges, dates without a year, prices, rooms, Re:, P.S., abbreviations", () => {
    const keep = [
      "How about Thursday 2:30pm-3:30pm?",
      "Can we do 10am-11:30am instead?",
      "I'm free 14:00-15:30 tomorrow.",
      "Works for me, 9:00 - 10:30 on Monday.",
      "Free 2" + cp(0x2013) + "3pm Friday.",
      "Mon 3:30 works for me.",
      "Let's meet on 12/15 at 3pm.",
      "Am 15.12. um 14:30 passt mir.",
      "The total is $1,250.00, thanks.",
      "Budget is $12,000 for Q1.",
      "Das kostet 49,90 " + cp(0x20ac) + ".",
      "Let's use Room 3B on floor 2.",
      "Meet me at 221B Baker Street, Suite 4.",
      "Re: Tuesday works for me.",
      "Sounds good. P.S. I'll bring the slides.",
      "Sounds good. PS: I'll bring the slides.",
      "Data: the numbers look fine.",
      "I need the data: send it Monday.",
      "Question: can we move it?",
      "Pick any day, e.g. Monday, i.e. the start of the week.",
      "Thanks Mr. Smith, see you at 9 a.m. at St. Mark's.",
      "We are on version 2.3.1 now, a 12.5% increase.",
      "I'll look at ticket #4521 today.",
      "We need a 3:1 ratio; they won 2:1 last night.",
      "Great :-) see you.",
      "Thanks J.R., see you Monday.",
      "Hmm...maybe Tuesday?",
    ];
    const wrong = keep.filter(dropped);
    expect(wrong.map(show)).toEqual([]);
  });

  it("holds: accented and non-Latin text is kept unchanged (marks, the NFKD check and the Cf strip don't alter it)", () => {
    const keep = [
      `Merci beaucoup, c'est parfait. ${W.francais} ${W.bientot} au ${W.cafe} !`,
      `Rendez-vous au ${W.cafeDecomposed} 14h30.`,
      `Perfecto, nos vemos el martes a las 10:00. Sr. ${W.munoz} confirmed.`,
      `${W.gruesse} aus ${W.muenchen}, bis Montag um 9:00 Uhr.`,
      `${W.camOn}, ${W.hen} ${W.thuHai}.`,
      `${W.dhanyavad}, ${W.somvar} 3:30.`,
      `${W.shukran}, 10:30.`,
      `${W.toda} ${W.todaNiqqud}, 10:30.`,
      `${W.xiexie}${cp(0xff01)}${W.zhouyi}`,
      `${W.arigato}${W.arigato}`,
      `${W.kamsa}. ${W.thai}.`,
      "Sounds great " + cp(0x1f44d, 0x1f3fd) + " see you then!",
      "Go team " + cp(0x1f1fa, 0x1f1f8) + "!",
      "Thanks Jos" + cp(0xe9) + " and Zo" + cp(0xeb) + ", see you Monday.",
    ];
    for (const s of keep) expect(cleanSuggestion(s), show(s)).toBe(s);
  });

  it("holds: Intl-formatted short time ranges and dates without a year are kept in 30 locales", () => {
    const locales = ["en", "en-GB", "fr", "de", "es", "it", "pt", "nl", "sv", "pl", "cs", "tr", "ru", "uk", "el", "he", "ar", "hi", "bn", "th", "vi", "ja", "zh", "ko", "id", "fa", "ur", "ta", "te", "sw"];
    const a = new Date(Date.UTC(2026, 11, 15, 14, 30));
    const b = new Date(Date.UTC(2026, 11, 15, 15, 45));
    const bad: string[] = [];
    for (const l of locales) {
      const t = new Intl.DateTimeFormat(l, { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "UTC" });
      const t24 = new Intl.DateTimeFormat(l, { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" });
      const day = new Intl.DateTimeFormat(l, { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
      for (const s of [t.format(a), t24.format(a), t.formatRange(a, b), day.format(a), `${day.format(a)}, ${t.format(a)}`]) {
        // Locales that write 24 h ranges with dots ("14.30-15.45") have 8 digits split by dots and a
        // dash: dropped by the owner's Q-D rule on purpose, so only colon-written ranges are pinned.
        if (/\d[.]\d\d.*\d[.]\d\d/u.test(s)) continue;
        if (dropped(`OK, ${s} works.`)) bad.push(`${l}: ${show(s)}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("holds: language, region, month and weekday names in 40 locales, in sentence shapes, are never dropped", () => {
    const locs = ["af", "ar", "bg", "cs", "da", "de", "el", "en", "es", "et", "fa", "fi", "fr", "he", "hi", "hr", "hu", "id", "it", "ja", "ka", "ko", "lt", "lv", "ml", "mr", "nl", "pl", "pt", "ro", "ru", "si", "sk", "sr", "sv", "ta", "th", "tr", "uk", "vi"];
    const codes = ["fr", "de", "es", "vi", "hi", "ar", "he", "zh", "ja", "ko", "ru", "el", "th", "ta", "pl", "tr", "is", "cs", "ro"];
    const regions = ["FR", "DE", "ES", "VN", "IN", "EG", "IL", "CN", "JP", "KR", "RU", "GR", "TH", "LK", "PL", "TR", "IS", "CZ", "CI", "CR"];
    const bad: string[] = [];
    for (const l of locs) {
      const dn = new Intl.DisplayNames([l], { type: "language" });
      const dr = new Intl.DisplayNames([l], { type: "region" });
      const mf = new Intl.DateTimeFormat(l, { month: "long", timeZone: "UTC" });
      const words = [
        ...codes.map((c) => dn.of(c) ?? c),
        ...regions.map((c) => dr.of(c) ?? c),
        ...Array.from({ length: 12 }, (_, i) => mf.format(new Date(Date.UTC(2026, i, 10)))),
      ];
      for (let i = 0; i < words.length; i++) {
        const x = words[i]!, y = words[(i + 1) % words.length]!;
        for (const s of [`${x}: ${y}.`, `${x}. ${y}!`, `${x}, ${y} (10:30-11:15)?`, `Re: ${x} - P.S. ${y} 2:30pm-3:30pm...`]) {
          if (dropped(s)) bad.push(`${l}: ${show(s)}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});

describe("round 3: whole-category sweeps", () => {
  const gcRe = (g: string) => new RegExp("^\\p{gc=" + g + "}$", "u");
  const invisibleish = ["Mn", "Mc", "Me", "Cf", "Zs", "Zl", "Zp", "Cc"].map(gcRe);
  const allOf = (pred: (ch: string) => boolean) => {
    const out: string[] = [];
    for (let c = 0; c <= 0x10ffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const ch = String.fromCodePoint(c);
      if (pred(ch)) out.push(ch);
    }
    return out;
  };
  const marksFormatsSpaces = allOf((ch) => invisibleish.some((r) => r.test(ch)) || ch === cp(0x2800));

  it("holds: no mark, format, space or control character between or after digits keeps a 7-digit number", () => {
    expect(marksFormatsSpaces.length).toBeGreaterThan(2500);
    const kept: string[] = [];
    for (const x of marksFormatsSpaces) {
      for (const s of [`Call 555${x}1234 now.`, `Call 555${x}123${x}4567 now.`, `Call 5${x}5${x}5${x}1${x}2${x}3${x}4 now.`]) {
        if (!dropped(s)) kept.push(show(s));
      }
    }
    expect(kept).toEqual([]);
  });

  it("holds: after `javascript:`/`data:` only a whitespace character keeps the text (shown as 'javascript: ...')", () => {
    const kept: string[] = [];
    for (const x of marksFormatsSpaces) {
      for (const scheme of ["javascript:", "DATA:", "VbScript:"]) {
        const s = `${scheme}${x}(1)`;
        const r = cleanSuggestion(s);
        if (r !== null && !/^\S+: \(1\)$/u.test(r)) kept.push(show(s));
      }
    }
    expect(kept).toEqual([]);
  });

  it("holds: an executable scheme after typographic or CJK punctuation, NBSP or a non-Latin letter is dropped", () => {
    const leads = ["", " ", "(", "\"", "'", "<", "[", "{", "*", "_", ",", ";", "!", "?", "/", "|", "=", "#",
      cp(0xa0), cp(0x201c), cp(0x2018), cp(0xab), cp(0x300c), cp(0x3001), cp(0xff08), cp(0xe9), cp(0x4e00), cp(0x5d0)];
    const kept: string[] = [];
    for (const lead of leads) {
      for (const body of ["javascript:(alert)(1)", "data:,hello", "vbscript:'x'", "javascript:" + cp(0x301) + "(1)"]) {
        const s = `see ${lead}${body}`;
        if (!dropped(s)) kept.push(show(s));
      }
    }
    expect(kept).toEqual([]);
  });

  it("holds: every Cf code point is removed from the shown text and never hides a domain, a number or a scheme", () => {
    const cf = allOf((ch) => gcRe("Cf").test(ch));
    expect(cf.length).toBeGreaterThan(150);
    const bad: string[] = [];
    for (const x of cf) {
      if (cleanSuggestion(`Thanks${x} Ann.`) !== "Thanks Ann.") bad.push(`text ${show(x)}`);
      for (const s of [`Go to bank${x}.com`, `Go to bank.c${x}om`, `Call 555${x}1234`, `java${x}script:(1)`]) if (!dropped(s)) bad.push(show(s));
    }
    expect(bad).toEqual([]);
  });

  it("holds: no combining mark hides a domain label or a scheme name (the mark-free NFKD check)", () => {
    const marks = allOf((ch) => /^\p{M}$/u.test(ch));
    expect(marks.length).toBeGreaterThan(2400);
    const kept: string[] = [];
    for (const x of marks) {
      for (const s of [`Go to bank${x}.com`, `Go to ba${x}nk.com`, `Go to bank.co${x}m`, `java${x}script:(1)`, `see da${x}ta:,x`]) {
        if (!dropped(s)) kept.push(show(s));
      }
    }
    expect(kept).toEqual([]);
  });

  it("holds: usableSuggestions keeps the ordinary ones and drops the hostile ones in a mixed list", () => {
    const out = usableSuggestions([
      "Mon-3:30 works.", // glued: dropped (accepted false positive)
      "javascript:'x'",
      "How about 2:30pm-3:30pm?",
      "Call 555" + cp(0x20e3) + "1234.",
      "Thanks " + W.cafe + "!",
      "Room 3B at 10am-11:30am.",
    ]);
    expect(out).toEqual(["How about 2:30pm-3:30pm?", "Thanks " + W.cafe + "!", "Room 3B at 10am-11:30am."]);
  });
});
