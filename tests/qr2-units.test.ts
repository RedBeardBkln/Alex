import { describe, expect, it, vi } from "vitest";
import "./setup-env";
import { APIConnectionTimeoutError, APIError } from "@anthropic-ai/sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { aiCaps, DEFAULT_CAPS, suggestCaps } from "@/lib/ai-ledger/config";
import {
  ambiguousFailureCost,
  costUsdMicros,
  DRAFT_RESERVED_COST_MICROS,
  reservedCostMicros,
  SUGGEST_RESERVED_COST_MICROS,
  SUGGEST_RESERVED_INPUT_TOKENS,
  SUGGEST_RESERVED_OUTPUT_TOKENS,
  TRIAGE_RESERVED_COST_MICROS,
} from "@/lib/ai-ledger/pricing";
import { parseSuggestOutput } from "@/lib/ai/parse";
import {
  buildSuggestRequest,
  DRAFT_TOOL_USE_ID,
  encodeUntrusted,
  SUGGEST_EFFORT,
  SUGGEST_MAX_TOKENS,
  SUGGEST_MESSAGE_CAP,
  SUGGEST_MODEL,
  SUGGEST_OUTPUT_SCHEMA,
  SUGGEST_PROMPT_VERSION,
  SUGGEST_SYSTEM_PROMPT,
  SUGGEST_THREAD_CAP,
} from "@/lib/ai/prompts";
import { anthropicSuggestProvider, ANTHROPIC_SUGGEST_ID } from "@/lib/ai/providers/anthropic";
import type { ThreadTextMessage } from "@/lib/ai/types";
import { itemLabels } from "@/lib/approvals/item-labels";
import { cleanSuggestion, SUGGESTION_MAX_CHARS, SUGGESTION_MAX_COUNT, SUGGESTION_RAW_MAX, usableSuggestions } from "@/lib/quick-replies/suggestion-rules";

// Suggested replies QR2 (coder), plan B.12 "Unit": the suggestion rules (owner Q8, Round 3 Q-C and
// Q-D), the parser, the request builder, the reserve and caps, the provider with a fake client, the
// labels helper and the thread page section rendered to a string. No network, no database.

vi.mock("next/navigation", () => ({
  redirect: (u: string) => {
    throw new Error(`REDIRECT ${u}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const cp = (...c: number[]) => String.fromCodePoint(...c);
const ZWSP = cp(0x200b);
const RLO = cp(0x202e);
const NEL = cp(0x85);
const ASTRAL = cp(0x1f600); // two UTF-16 units

describe("cleanSuggestion: length and cleaning", () => {
  it("300 units kept, 301 dropped (not cut, Q-C), with an astral character at the boundary", () => {
    const at300 = `${"a".repeat(298)}${ASTRAL}`;
    expect(at300.length).toBe(300);
    expect(cleanSuggestion(at300)).toBe(at300);
    const at301 = `${"a".repeat(299)}${ASTRAL}`;
    expect(at301.length).toBe(301);
    expect(cleanSuggestion(at301)).toBeNull();
    expect(cleanSuggestion("b".repeat(SUGGESTION_MAX_CHARS + 1))).toBeNull();
  });

  it("the raw cap is checked before cleaning: 2,000 raw units can still pass, 2,001 never do", () => {
    // 1,900 spaces collapse away; the text left is short.
    expect(cleanSuggestion(`${" ".repeat(SUGGESTION_RAW_MAX - 3)}Yes`)).toBe("Yes");
    expect(cleanSuggestion(`${" ".repeat(SUGGESTION_RAW_MAX - 2)}Yes`)).toBeNull();
  });

  it("CRLF, newlines and tabs collapse to single spaces; trimmed; one paragraph", () => {
    expect(cleanSuggestion("  Sure,\r\nWednesday\n\n\tworks.  ")).toBe("Sure, Wednesday works.");
  });

  it("controls, C1, bidi and zero-width characters are removed", () => {
    expect(cleanSuggestion(`Ye${String.fromCharCode(0)}s${String.fromCharCode(0x1b)}!${NEL}`)).toBe("Yes!");
    expect(cleanSuggestion(`${RLO}Thanks${ZWSP} a lot`)).toBe("Thanks a lot");
  });

  it("a zero-width space can't hide a domain (bank<ZWSP>.com is dropped)", () => {
    expect(cleanSuggestion(`Please log in at bank${ZWSP}.com today.`)).toBeNull();
  });

  it("empty, whitespace-only and invisible-only give null", () => {
    for (const s of ["", "   ", "\n\t", `${ZWSP}${RLO}`]) expect(cleanSuggestion(s), JSON.stringify(s)).toBeNull();
  });
});

describe("cleanSuggestion: the link rule (Q8, empty haystack)", () => {
  const fullWidth = cp(0xff58, 0xff0e, 0xff54, 0xff45, 0xff53, 0xff54); // x.test in full-width forms
  const forms = [
    "https://x.test",
    "http://x.test/a",
    "x.test",
    "www.x.test",
    "//x.test",
    "a@x.test",
    "name@",
    "203.0.113.9",
    "ftp://x",
    "https:x.test",
    "mailto:a@x.test",
    "http://%78.test",
    fullWidth,
    "xn--bcher-kva.example",
    `b${cp(0xfc)}cher.example`,
    `user${cp(0xff20)}example.org`, // full-width @
  ];
  for (const f of forms) {
    it(`drops ${JSON.stringify(f)} (alone and inside a sentence)`, () => {
      expect(cleanSuggestion(f)).toBeNull();
      expect(cleanSuggestion(`Sure, see ${f} for details.`)).toBeNull();
    });
  }
});

describe("cleanSuggestion: the phone-like rule (Q8 b, Round 3 Q-D)", () => {
  it("6 digits kept, 7 in a row dropped, any script", () => {
    expect(cleanSuggestion("Order 123456 is fine.")).toBe("Order 123456 is fine.");
    expect(cleanSuggestion("Call 1234567.")).toBeNull();
    expect(cleanSuggestion(`Call ${cp(0x661, 0x662, 0x663, 0x664, 0x665, 0x666, 0x667)}.`)).toBeNull(); // Arabic-Indic
    expect(cleanSuggestion(`Call ${cp(0xff11, 0xff12, 0xff13, 0xff14, 0xff15, 0xff16, 0xff17)}.`)).toBeNull(); // full-width
  });

  it("digits split by spaces, dashes, dots, slashes or brackets are dropped", () => {
    for (const s of ["555-123-4567", "(555) 123 4567", "+1 555 123 4567", "555.123.4567", "555/123/4567", "[555] 123-4567", `555${cp(0x2013)}123${cp(0x2013)}4567`, "1 2 3 4 5 6 7"]) {
      expect(cleanSuggestion(`Call me on ${s}.`), s).toBeNull();
    }
  });

  it("ordinary text survives", () => {
    for (const s of ["Thanks, see you at 3pm on the 12th.", "Not interested, but thank you anyway.", "It's 25 dollars, that works.", "Let's meet at 10.30 tomorrow.", "Room 12, floor 3, at 9."]) {
      expect(cleanSuggestion(s), s).toBe(s);
    }
  });

  it("a long date is dropped too (accepted side effect of Q-D)", () => {
    expect(cleanSuggestion("See you on 2026-12-01.")).toBeNull();
  });
});

// QR2 round 2 (tester D2-D4 and observation O1): the rules widened, with the false positives they
// must not cause.
describe("cleanSuggestion: round 2 fixes", () => {
  const dash = (c: number) => cp(c);
  it("D2: any run of separators between digit groups counts, every Unicode dash and the minus sign", () => {
    const spaced = [
      "555 - 123 - 4567",
      `555 ${dash(0x2013)} 123 ${dash(0x2013)} 4567`, // en dash
      `555 ${dash(0x2014)} 123 ${dash(0x2014)} 4567`, // em dash
      `555${dash(0x2212)}123${dash(0x2212)}4567`, // minus sign
      `555 ${dash(0x2212)} 123 ${dash(0x2212)} 4567`,
      `555${dash(0x2010)}123${dash(0x2011)}4567`, // hyphen, non-breaking hyphen
      `555${dash(0xfe63)}123${dash(0xff0d)}4567`, // small and full-width hyphen-minus
      "( 555 ) 123 4567",
      "555 . 123 . 4567",
      "555 / 123 / 4567",
      "555 -- 123 -- 4567",
      "[ 555 ] - 123 - 4567",
    ];
    for (const s of spaced) expect(cleanSuggestion(`Call me on ${s} tomorrow.`), JSON.stringify(s)).toBeNull();
  });

  it("D2: separators that weren't approved don't join digits; fewer than 7 digits stay", () => {
    for (const s of [
      `555${cp(0xb7)}123${cp(0xb7)}4567`, // middle dot
      `555${cp(0x2022)}123${cp(0x2022)}4567`, // bullet
      "555,123,4567",
      "555_123_4567",
      "Friday 3/4 works.",
      "Any time 2 - 3 pm is fine.",
      "Between 10 - 12 / 3 works.",
      "Room 12, floor 3, at 9.",
    ]) {
      expect(cleanSuggestion(`Ok: ${s}`), JSON.stringify(s)).toBe(`Ok: ${s}`);
    }
  });

  it("D3: every default-ignorable code point is removed, so it can't hide a number or a domain", () => {
    const hidden = [0xad, 0x34f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180b, 0x180f, 0x2065, 0x206a, 0x206f, 0x3164, 0xfe00, 0xfe0f, 0xffa0, 0xfff0, 0x1bca0, 0x1d173, 0xe0080, 0xe0fff];
    for (const x of hidden) {
      expect(cleanSuggestion(`Call 555${cp(x)}1234 today.`), x.toString(16)).toBeNull();
      expect(cleanSuggestion(`Log in at bank${cp(x)}.com today.`), x.toString(16)).toBeNull();
      expect(cleanSuggestion(`Thanks${cp(x)} a lot`), x.toString(16)).toBe("Thanks a lot");
    }
  });

  it("D4: a bare domain whose last label isn't ASCII is dropped; sentences are not domains", () => {
    const ru = cp(0x43f, 0x440, 0x438, 0x43c, 0x435, 0x440);
    const rf = cp(0x440, 0x444);
    for (const s of [`${ru}.${rf}`, `bank.${rf}`, `${cp(0x4f8b, 0x5b50)}.${cp(0x4e2d, 0x56fd)}`, `www.${ru}.${rf}`, `${ru}${cp(0xff0e)}${rf}`, `${ru.toUpperCase()}.${rf.toUpperCase()}`]) {
      expect(cleanSuggestion(`Sure, see ${s} for details.`), s).toBeNull();
    }
    const kept = [
      `${ru}. ${rf} ${ru}.`, // a sentence end followed by a space
      `${cp(0x597d, 0x7684)}${cp(0x3002)}${cp(0x660e, 0x5929)}${cp(0x89c1)}${cp(0x3002)}`, // Chinese with ideographic full stops
      `${ru}...${rf}`, // an ellipsis
      `Thanks, ${cp(0x442)}.${cp(0x435)}. ${ru}.`, // a one-letter label
    ];
    for (const s of kept) expect(cleanSuggestion(s), s).toBe(s);
  });

  it("O1: any `scheme:` form, a bracketed IPv6 address and localhost:port are dropped", () => {
    for (const s of [
      "javascript:alert(1)",
      "JavaScript:void(0)",
      "data:text/html,hi",
      "sms:+15551",
      "tel:+1",
      "file:///etc/passwd",
      "vbscript:x",
      "skype:someone",
      "localhost:3000",
      "[2001:db8::1]",
      "[::1]",
      "[fe80:0:0:0:0:0:0:1]",
      "[2001:0:0:0:0:0:0:1]",
      `javascript${cp(0xff1a)}alert(1)`, // full-width colon (NFKC)
    ]) {
      expect(cleanSuggestion(`Sure, open ${s} now.`), s).toBeNull();
    }
  });

  it("O1: a colon followed by a space or punctuation, a time and a ratio are ordinary text", () => {
    for (const s of [
      "Re: Tuesday works for me.",
      "Note: 3pm is fine.",
      "Thanks:) see you then.",
      "See you at 10:30 tomorrow.",
      "The ratio is 2:1, fine.",
      "Agenda [10:30:00] is fine.",
      "Option A: yes, please.",
    ]) {
      expect(cleanSuggestion(s), s).toBe(s);
    }
  });
});

// QR2 round 3 (tester D6-D8, observations O7/O8 as the owner-approved "spaces" covers them).
describe("cleanSuggestion: round 3 fixes", () => {
  it("D6: a combining mark on a digit or a separator doesn't hide 7 digits; marks alone don't make digits", () => {
    for (const m of [0x301, 0x332, 0x20e3, 0x20dd, 0x903, 0x93f, 0x1ab0, 0xfe20]) {
      expect(cleanSuggestion(`Call 555${cp(m)}1234 today.`), m.toString(16)).toBeNull();
      expect(cleanSuggestion(`Call 555 ${cp(m)} 123 4567 today.`), m.toString(16)).toBeNull();
      expect(cleanSuggestion(`Call 555-${cp(m)}123-4567${cp(m)} today.`), m.toString(16)).toBeNull();
      expect(cleanSuggestion(`Call 1${cp(m)}2${cp(m)}3${cp(m)}4${cp(m)}5${cp(m)}6${cp(m)}7 today.`), m.toString(16)).toBeNull();
      // Six digits with marks stay text.
      const six = `Code 123${cp(m)}456 is fine.`;
      expect(cleanSuggestion(six), m.toString(16)).toBe(six);
    }
  });

  it("D6 follow-up: a combining mark can't hide a domain or a scheme from the link checks; the text keeps its marks", () => {
    for (const m of [0x301, 0x897, 0x1acf, 0x1ad0]) {
      expect(cleanSuggestion(`See bank${cp(m)}.com now.`), m.toString(16)).toBeNull();
      expect(cleanSuggestion(`See ba${cp(m)}nk.com now.`), m.toString(16)).toBeNull();
      expect(cleanSuggestion(`See bank.c${cp(m)}om now.`), m.toString(16)).toBeNull();
      expect(cleanSuggestion(`Try sms:${cp(m)}5551 now.`), m.toString(16)).toBeNull();
      // Full-width letters and full stop need the NFKC form with the mark removed.
      expect(cleanSuggestion(`See ${cp(0xff42, 0xff41, 0xff4e, 0xff4b, m, 0xff0e, 0xff43, 0xff4f, 0xff4d)} now.`), `fw ${m.toString(16)}`).toBeNull();
      // A mark inside the scheme name.
      expect(cleanSuggestion(`Try java${cp(m)}script:(alert)(1)`), `scheme ${m.toString(16)}`).toBeNull();
    }
    // Full-width letters plus a mark that NFKC composes into a precomposed letter (a + U+0301).
    expect(cleanSuggestion(`Try ${cp(0xff4a, 0xff41, 0xff56, 0xff41, 0x301)}script:(alert)(1)`)).toBeNull();
    // A precomposed letter in the scheme name or the domain reads the same as the plain one.
    expect(cleanSuggestion(`Try jav${cp(0xe1)}script:(alert)(1)`)).toBeNull();
    expect(cleanSuggestion(`Try ${cp(0xff4a, 0xff41, 0xff56, 0xff41)}script:(alert)(1)`)).toBeNull();
    for (const s of [
      `Caf${cp(0x65, 0x301)} at 2:30pm-3:30pm is fine.`, // decomposed e-acute
      `${cp(0x927, 0x928, 0x94d, 0x92f, 0x935, 0x93e, 0x926)}, 3pm ${cp(0x920, 0x940, 0x915)}${cp(0x964)}`, // Devanagari vowel signs and virama
      `${cp(0x634, 0x64f, 0x643, 0x652, 0x631, 0x64b, 0x627)}. ${cp(0x645, 0x64e, 0x639, 0x64e)}`, // Arabic harakat
      `${cp(0x5e9, 0x5b8, 0x5c1, 0x5dc, 0x5d5, 0x5b9, 0x5dd)} 3pm`, // Hebrew points
      `R${cp(0xe9)}union ${cp(0xe0)} 10:30, ${cp(0xe7)}a va? Tr${cp(0xe8)}s bien.`, // precomposed accents
      `Vi${cp(0x1ec7)}t Nam, 10am-11:30am.`,
      `${cp(0xd55c, 0xad6d)}. ${cp(0xac10, 0xc0ac)}`, // Hangul (NFKD splits into jamo, not marks)
    ]) {
      expect(cleanSuggestion(s), s).toBe(s);
    }
  });

  it("D7: a time range such as 2:30pm-3:30pm is not a scheme; a scheme starting a token still is", () => {
    for (const s of [
      "How about Thursday 2:30pm-3:30pm?",
      "Can we do 10am-11:30am instead?",
      "I'm free 9am-10:00 on Monday.",
      "See you at 4:45pm-5:15pm, room 12.",
      "Works for me: 1pm-2:15pm or 3pm-4:45pm.",
      "Is 8.30am-9:15am ok?",
    ]) {
      expect(cleanSuggestion(s), s).toBe(s);
    }
    for (const s of ["Try sms:+15551 now.", "Open (localhost:3000) now.", "Open x-y.z+w:abc now.", "Open Tel:5 now."]) {
      expect(cleanSuggestion(s), s).toBeNull();
    }
  });

  it("D8: javascript, vbscript and data with any non-space character after the colon are dropped, any case and colon form", () => {
    const after = ["(alert)(1)", "'x'", '"x"', "!0", "[].x", "-1", "~x", ";", "_x", "$x", "{x}", "*x", "`x`", ",hello", ";base64,SGk="];
    for (const scheme of ["javascript", "JavaScript", "VBSCRIPT", "vbscript", "data", "DATA"]) {
      for (const a of after) {
        expect(cleanSuggestion(`Try ${scheme}:${a} now.`), `${scheme}:${a}`).toBeNull();
        expect(cleanSuggestion(`(${scheme}:${a})`), `(${scheme}:${a})`).toBeNull();
      }
    }
    for (const colon of [0xff1a, 0xfe55, 0xfe13]) {
      expect(cleanSuggestion(`Try javascript${cp(colon)}(alert)(1)`), colon.toString(16)).toBeNull();
      expect(cleanSuggestion(`Try data${cp(colon)},hello`), colon.toString(16)).toBeNull();
    }
    // A space after the colon, or a longer word ending in "data", stays text.
    for (const s of ["Data: the numbers look fine.", "Re data: (see below).", "Our metadata:) is fine.", "Javascript: (not needed) works."]) {
      expect(cleanSuggestion(s), s).toBe(s);
    }
  });

  it("O7: U+2800 and every other White_Space / Zs character separates digit groups; unapproved separators still don't", () => {
    let n = 0;
    for (let c = 0; c <= 0x10ffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      if (c !== 0x2800 && !/^[\p{White_Space}\p{Zs}]$/u.test(cp(c))) continue;
      n++;
      expect(cleanSuggestion(`Call 555${cp(c)}123${cp(c)}4567 today.`), c.toString(16)).toBeNull();
    }
    expect(n).toBeGreaterThanOrEqual(26);
    for (const sep of [0xb7, 0x2c, 0x5f, 0x2022, 0x2027, 0x2043, 0x2044, 0x2215, 0x27]) {
      const s = `Ok: 555${cp(sep)}123${cp(sep)}4567`;
      expect(cleanSuggestion(s), sep.toString(16)).toBe(s);
    }
  });

  it("O8: every format character (Cf) is removed before the checks, so it can't hide a number, a domain or a scheme", () => {
    let n = 0;
    for (let c = 0; c <= 0x10ffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const x = cp(c);
      if (!/^\p{Cf}$/u.test(x)) continue;
      n++;
      expect(cleanSuggestion(`Call 555${x}1234 today.`), `phone ${c.toString(16)}`).toBeNull();
      expect(cleanSuggestion(`See bank${x}.com today.`), `domain ${c.toString(16)}`).toBeNull();
      expect(cleanSuggestion(`Try java${x}script:(x)`), `scheme ${c.toString(16)}`).toBeNull();
      expect(cleanSuggestion(`Thanks${x} a lot`), `kept ${c.toString(16)}`).toBe("Thanks a lot");
    }
    expect(n).toBeGreaterThan(150);
    for (const c of [0x600, 0x605, 0x6dd, 0x70f, 0x890, 0x8e2, 0xfff9, 0xfffb, 0x110bd]) {
      expect(cleanSuggestion(`Call 555${cp(c)}1234 today.`), c.toString(16)).toBeNull();
    }
  });
});

describe("usableSuggestions", () => {
  it("drops non-strings, dropped items and duplicates (case-insensitive, after cleaning); keeps at most 3 in order", () => {
    expect(usableSuggestions([1, null, "Yes, thanks.", "yes,  THANKS.", { a: 1 }, "See x.test", "No, sorry.", "Maybe.", "Fourth."])).toEqual(["Yes, thanks.", "No, sorry.", "Maybe."]);
    expect(SUGGESTION_MAX_COUNT).toBe(3);
    expect(usableSuggestions([])).toEqual([]);
  });
});

describe("parseSuggestOutput", () => {
  it("exactly {suggestions: string[]}; anything else is null", () => {
    expect(parseSuggestOutput('{"suggestions":["Yes.","No."]}')).toEqual(["Yes.", "No."]);
    expect(parseSuggestOutput(' {"suggestions":[]} ')).toEqual([]);
    expect(parseSuggestOutput('{"suggestions":["https://x.test"]}')).toEqual([]);
    for (const bad of ['{"suggestions":["Yes."],"to":"a@example.net"}', "{}", '{"suggestions":"Yes."}', '{"suggestions":["Yes.",3]}', '["Yes."]', "not json", '{"suggestions":null}']) {
      expect(parseSuggestOutput(bad), bad).toBeNull();
    }
  });
});

const msg = (text: string, over: Partial<ThreadTextMessage> = {}): ThreadTextMessage => ({
  source: "inbound_email",
  from_address: "alice@example.org",
  date: "Mon, 30 Nov 2026 12:00:00 +0000",
  subject: "Lunch",
  text,
  ...over,
});

describe("buildSuggestRequest (B.6)", () => {
  it("the exact shape: Haiku 5.5, effort low, 1,024 tokens, the inert read_thread tool, no instruction", () => {
    const r = buildSuggestRequest({ messages: [msg("Are you free on Wednesday?")] });
    expect(r.model).toBe("claude-haiku-5-5");
    expect(SUGGEST_MODEL).toBe("claude-haiku-5-5");
    expect(r.max_tokens).toBe(1_024);
    expect(r.output_config).toEqual({ effort: "low", format: { type: "json_schema", schema: SUGGEST_OUTPUT_SCHEMA } });
    expect(SUGGEST_EFFORT).toBe("low");
    expect(SUGGEST_PROMPT_VERSION).toBe("suggest-v1");
    expect(r.tool_choice).toEqual({ type: "none" });
    expect(r.tools.map((t) => t.name)).toEqual(["read_thread"]);
    expect(r.system).toEqual([{ type: "text", text: SUGGEST_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }]);
    expect(SUGGEST_SYSTEM_PROMPT).toContain("<untrusted_content_policy>");
    expect(r.messages).toHaveLength(3);
    expect(r.messages[0]).toEqual({ role: "user", content: [{ type: "text", text: "Suggest replies to the latest message in the thread returned by read_thread." }] });
    expect(r.messages[1]).toEqual({ role: "assistant", content: [{ type: "tool_use", id: DRAFT_TOOL_USE_ID, name: "read_thread", input: {} }] });
    const last = r.messages[2]!.content;
    expect(last).toHaveLength(2);
    expect(last[1]).toEqual({ type: "text", text: "Return the suggestions JSON now." });
    for (const k of ["temperature", "top_p", "top_k", "thinking", "stop_sequences", "metadata"]) expect(r, k).not.toHaveProperty(k);
  });

  it("the schema has no maxItems, minItems, maxLength or minLength (unsupported: a 400)", () => {
    const json = JSON.stringify(SUGGEST_OUTPUT_SCHEMA);
    for (const k of ["maxItems", "minItems", "maxLength", "minLength"]) expect(json).not.toContain(k);
    expect(SUGGEST_OUTPUT_SCHEMA).toMatchObject({ type: "object", required: ["suggestions"], additionalProperties: false, properties: { suggestions: { type: "array", items: { type: "string" } } } });
  });

  it("hostile input: the tool result stays within 12,000 and each message within 6,000; newest kept first; escaped", () => {
    const hostile = (n: number) => msg(`${"<>&".repeat(3_000)}${ASTRAL.repeat(500)} ${n}`, { subject: "<".repeat(5_000), from_address: "&".repeat(5_000), date: ">".repeat(5_000) });
    const r = buildSuggestRequest({ messages: [hostile(1), hostile(2), hostile(3), msg("newest")] });
    const result = r.messages[2]!.content[0] as { type: "tool_result"; content: string };
    expect(result.type).toBe("tool_result");
    expect(result.content.length).toBeLessThanOrEqual(SUGGEST_THREAD_CAP);
    expect(result.content).not.toMatch(/[<>&]/);
    const decoded = JSON.parse(result.content) as { messages: ThreadTextMessage[] };
    for (const m of decoded.messages) expect(encodeUntrusted(m).length).toBeLessThanOrEqual(SUGGEST_MESSAGE_CAP);
    expect(decoded.messages.at(-1)!.text).toBe("newest");
    expect(decoded.messages.length).toBeLessThan(4);
  });
});

describe("the suggest reserve and caps (B.6)", () => {
  it("SUGGEST_RESERVED_COST_MICROS is 1,912 and derived from SUGGEST_THREAD_CAP + 2,000 and SUGGEST_MAX_TOKENS", () => {
    expect(SUGGEST_RESERVED_COST_MICROS).toBe(1_912);
    expect(SUGGEST_RESERVED_INPUT_TOKENS).toBe(SUGGEST_THREAD_CAP + 2_000);
    expect(SUGGEST_RESERVED_OUTPUT_TOKENS).toBe(SUGGEST_MAX_TOKENS);
    expect(costUsdMicros(SUGGEST_MODEL, { inputTokens: SUGGEST_RESERVED_INPUT_TOKENS, outputTokens: SUGGEST_RESERVED_OUTPUT_TOKENS, cacheWriteTokens: 0, cacheReadTokens: 0 })).toBe(1_912);
  });

  it("ambiguousFailureCost and reservedCostMicros per purpose", () => {
    expect(ambiguousFailureCost("suggest", "error", "timeout")).toBe(SUGGEST_RESERVED_COST_MICROS);
    expect(ambiguousFailureCost("suggest", "error", "api_5xx")).toBe(SUGGEST_RESERVED_COST_MICROS);
    expect(ambiguousFailureCost("suggest", "error", "rate_limit")).toBeNull();
    expect(ambiguousFailureCost("suggest", "invalid", "timeout")).toBeNull();
    expect(ambiguousFailureCost("draft", "error", "timeout")).toBe(DRAFT_RESERVED_COST_MICROS);
    expect(ambiguousFailureCost("triage", "error", "timeout")).toBe(TRIAGE_RESERVED_COST_MICROS);
    expect([reservedCostMicros("triage"), reservedCostMicros("draft"), reservedCostMicros("suggest")]).toEqual([TRIAGE_RESERVED_COST_MICROS, DRAFT_RESERVED_COST_MICROS, 1_912]);
  });

  it("defaults 50 calls and $0.20; env overrides; invalid values fall back; suggestCaps defaults when absent", () => {
    const none = { AI_SUGGEST_MAX_CALLS_PER_DAY: undefined, AI_SUGGEST_MAX_USD_PER_DAY: undefined };
    expect(aiCaps(none)).toMatchObject({ suggestCalls: 50, suggestMicros: 200_000, totalMicros: 3_500_000 });
    expect([DEFAULT_CAPS.suggestCalls, DEFAULT_CAPS.suggestUsd]).toEqual([50, 0.2]);
    expect(aiCaps({ AI_SUGGEST_MAX_CALLS_PER_DAY: "5", AI_SUGGEST_MAX_USD_PER_DAY: "0.05" })).toMatchObject({ suggestCalls: 5, suggestMicros: 50_000 });
    for (const bad of ["lots", "-1", "1.5"]) expect(aiCaps({ AI_SUGGEST_MAX_CALLS_PER_DAY: bad }).suggestCalls, bad).toBe(50);
    for (const bad of ["lots", "-1"]) expect(aiCaps({ AI_SUGGEST_MAX_USD_PER_DAY: bad }).suggestMicros, bad).toBe(200_000);
    expect(suggestCaps({ triageCalls: 1, triageMicros: 1, draftCalls: 1, draftMicros: 1, totalMicros: 1 })).toEqual({ calls: 50, micros: 200_000 });
    expect(suggestCaps({ triageCalls: 1, triageMicros: 1, draftCalls: 1, draftMicros: 1, suggestCalls: 0, suggestMicros: 7, totalMicros: 1 })).toEqual({ calls: 0, micros: 7 });
  });
});

describe("the Anthropic suggest provider with a fake client (no network)", () => {
  const usage = { input_tokens: 1_500, output_tokens: 120, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens_details: { thinking_tokens: 30 } };
  const fake = (respond: () => unknown) => {
    const calls: { params: unknown; opts: { timeout: number } }[] = [];
    const client = {
      messages: {
        create: (params: unknown, opts: { timeout: number }) => {
          calls.push({ params, opts });
          return {
            withResponse: async () => {
              const r = respond();
              if (r instanceof Error) throw r;
              return { data: r, request_id: "req_s" };
            },
          };
        },
      },
    };
    return { calls, client: client as never };
  };
  const signal = new AbortController().signal;
  const input = { messages: [msg("Are you free on Wednesday?")] };

  it("ok: sends buildSuggestRequest with a 30 s timeout, filters the list, records usage", async () => {
    const f = fake(() => ({
      stop_reason: "end_turn",
      content: [
        { type: "thinking", thinking: "...", signature: "s" },
        { type: "text", text: JSON.stringify({ suggestions: ["Yes, Wednesday works.", "Call 555-123-4567", "No, sorry."] }) },
      ],
      usage,
    }));
    const out = await anthropicSuggestProvider(f.client).suggest(input, signal);
    expect(out).toMatchObject({ status: "ok", suggestions: ["Yes, Wednesday works.", "No, sorry."], errorCode: null });
    expect(out.usage).toMatchObject({ provider: ANTHROPIC_SUGGEST_ID, model: "claude-haiku-5-5", inputTokens: 1_500, outputTokens: 120, thinkingTokens: 30, requestId: "req_s" });
    expect(f.calls[0]!.params).toEqual(buildSuggestRequest(input));
    expect(f.calls[0]!.opts.timeout).toBe(30_000);
  });

  it("refusal, max_tokens and schema-invalid output give no suggestions; ok with nothing usable gives []", async () => {
    for (const [stop, text, status, code] of [
      ["refusal", "", "refused", "refusal"],
      ["max_tokens", '{"suggestions":["Ye', "invalid", "max_tokens"],
      ["end_turn", '{"suggestions":["Yes."],"to":"evil@example.net"}', "invalid", "schema"],
      ["end_turn", '{"suggestions":[1]}', "invalid", "schema"],
      ["pause_turn", "", "invalid", "stop_pause_turn"],
    ] as const) {
      const out = await anthropicSuggestProvider(fake(() => ({ stop_reason: stop, content: [{ type: "text", text }], usage })).client).suggest(input, signal);
      expect(out, `${stop} ${text}`).toMatchObject({ status, suggestions: null, errorCode: code });
    }
    const empty = await anthropicSuggestProvider(fake(() => ({ stop_reason: "end_turn", content: [{ type: "text", text: '{"suggestions":["see x.test"]}' }], usage })).client).suggest(input, signal);
    expect(empty).toMatchObject({ status: "ok", suggestions: [] });
  });

  it("errors are classified content-free with empty usage", async () => {
    const e5 = await anthropicSuggestProvider(fake(() => APIError.generate(500, { error: { type: "api_error" } }, "x", new Headers({ "request-id": "req_5" }))).client).suggest(input, signal);
    expect(e5).toMatchObject({ status: "error", errorCode: "api_5xx", suggestions: null, usage: { inputTokens: 0, requestId: "req_5", model: "claude-haiku-5-5" } });
    const t = await anthropicSuggestProvider(fake(() => new APIConnectionTimeoutError()).client).suggest(input, signal);
    expect(t).toMatchObject({ status: "error", errorCode: "timeout" });
    const spend = await anthropicSuggestProvider(fake(() => APIError.generate(429, { error: { type: "rate_limit_error" } }, "cap", new Headers())).client).suggest(input, signal);
    expect(spend).toMatchObject({ status: "error", errorCode: "spend_limit" });
  });
});

describe("itemLabels (B.6)", () => {
  it("the three cases and a plain owner item", () => {
    expect(itemLabels({ source: "ai", origin: "ai_suggestion" })).toEqual({ badge: "AI suggestion", aiLine: "Suggested by AI (Haiku 5.5); check it before approving.", quickReply: false });
    const draft = { badge: "AI draft", aiLine: "Written by AI (Opus 5.5); check every line before approving.", quickReply: false };
    expect(itemLabels({ source: "ai", origin: "ai_draft" })).toEqual(draft);
    expect(itemLabels({ source: "ai", origin: null })).toEqual(draft);
    expect(itemLabels({ source: "owner", origin: "template" })).toEqual({ badge: null, aiLine: null, quickReply: true });
    expect(itemLabels({ source: "owner", origin: null })).toEqual({ badge: null, aiLine: null, quickReply: false });
  });

  it('the "Haiku 5.5" label matches SUGGEST_MODEL', () => {
    expect(itemLabels({ source: "ai", origin: "ai_suggestion" }).aiLine).toContain("Haiku 5.5");
    expect(SUGGEST_MODEL).toBe("claude-haiku-5-5");
  });
});

describe("the thread page section (SuggestedReplies)", () => {
  const T = "00000000-0000-4000-8000-0000000000c1";
  const P = "00000000-0000-4000-8000-0000000000c2";
  const S = "00000000-0000-4000-8000-0000000000c3";
  const text = (html: string) =>
    html
      .replace(/<[^>]+>/g, " ")
      .replace(/&quot;/g, '"')
      .replace(/&#x27;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ")
      .trim();
  const names = (html: string) => [...html.matchAll(/name="([^"]+)"/g)].map((m) => m[1]);
  const set = (parent = P, suggestions = ["Yes, <b>Wednesday</b> works.", "No &lt; thanks."]) => ({ id: S, threadId: T, parentMessageId: parent, suggestions, createdAt: new Date() });
  const load = () => import("@/app/(app)/inbox/[threadId]/suggested-replies");

  it("a current set: each suggestion as escaped text with a form posting only threadId, suggestionId and index; then Suggest again", async () => {
    const { SuggestedReplies, SUGGESTED_REPLIES_HELP } = await load();
    const html = renderToStaticMarkup(SuggestedReplies({ threadId: T, parentMessageId: P, set: set(), configured: true, capped: false }));
    expect(html).toContain('id="suggested-replies"');
    expect(text(html)).toContain("Suggested replies (AI)");
    expect(text(html)).toContain(SUGGESTED_REPLIES_HELP);
    expect(html).not.toContain("<b>Wednesday</b>");
    expect(html).toContain("&lt;b&gt;Wednesday&lt;/b&gt;");
    expect(html).toContain("No &amp;lt; thanks.");
    expect(html).not.toContain("<a ");
    expect(names(html)).toEqual(["threadId", "suggestionId", "index", "threadId", "suggestionId", "index", "threadId"]);
    expect(html).toContain(`name="suggestionId" value="${S}"`);
    expect(html).toContain('name="index" value="1"');
    expect((text(html).match(/Use this reply/g) ?? []).length).toBe(2);
    expect(text(html)).toContain("Suggest again");
  });

  it("a set for an older parent: the old texts are hidden and the owner is told; Suggest replies is offered", async () => {
    const { SuggestedReplies, SUGGESTIONS_OUTDATED } = await load();
    const html = renderToStaticMarkup(SuggestedReplies({ threadId: T, parentMessageId: P, set: set("00000000-0000-4000-8000-0000000000ff"), configured: true, capped: false }));
    expect(text(html)).toContain(SUGGESTIONS_OUTDATED);
    expect(text(html)).not.toContain("Wednesday");
    expect(names(html)).toEqual(["threadId"]);
    expect(text(html)).toContain("Suggest replies");
    expect(text(html)).not.toContain("Use this reply");
  });

  it("no set: only the Suggest replies form; disabled reasons replace it", async () => {
    const { SuggestedReplies, SUGGEST_NOT_CONFIGURED, SUGGEST_CAPPED } = await load();
    const none = renderToStaticMarkup(SuggestedReplies({ threadId: T, parentMessageId: P, set: null, configured: true, capped: false }));
    expect(names(none)).toEqual(["threadId"]);
    expect(text(none)).toContain("Suggest replies");
    const off = renderToStaticMarkup(SuggestedReplies({ threadId: T, parentMessageId: P, set: null, configured: false, capped: false }));
    expect(text(off)).toContain("Suggest replies: AI not configured.");
    expect(SUGGEST_NOT_CONFIGURED).toBe("Suggest replies: AI not configured.");
    expect(off).not.toContain("<form");
    const capped = renderToStaticMarkup(SuggestedReplies({ threadId: T, parentMessageId: P, set: null, configured: true, capped: true }));
    expect(text(capped)).toContain(SUGGEST_CAPPED);
    expect(capped).not.toContain("<form");
    // A stored, current set still shows (its click makes no AI call) when AI is off.
    const offWithSet = renderToStaticMarkup(SuggestedReplies({ threadId: T, parentMessageId: P, set: set(), configured: false, capped: false }));
    expect((text(offWithSet).match(/Use this reply/g) ?? []).length).toBe(2);
  });

  it("each sr_error code shows its fixed text; unknown codes show nothing", async () => {
    const { SuggestedReplies, SUGGEST_ERRORS, suggestError } = await load();
    const expected: Record<string, string> = {
      capped: "Today's AI suggestion limit is reached. It resets at midnight UTC.",
      in_flight: "Suggestions for this conversation are already being written. Wait a few seconds, then reload.",
      refused: "The AI declined to suggest replies for this conversation. Write the reply yourself or use a quick reply.",
      // Round 2 (D5): the generation and the click each have their own approved text and code.
      invalid: "The AI's answer couldn't be used. Try again, or write the reply yourself.",
      suggestion_invalid: "That suggestion couldn't be used. Reload the page and try again.",
      no_usable: "None of the AI's suggestions could be used (Alex drops suggestions with links, addresses or long numbers). Try again, or write the reply yourself.",
      error: "AI suggestions failed; try again later.",
      stale: "The conversation changed while Alex was suggesting replies. Nothing was saved. Try again.",
      not_configured: "AI not configured.",
      suggestion_gone: "That suggestion is no longer available. Nothing was saved.",
      suggestion_stale: "A newer message arrived since these were suggested. Nothing was saved. Ask for new suggestions.",
      invalid_body: "That suggestion's text can't be sent. Use Reply instead. Nothing was saved.",
      body_too_long: "That suggestion's text can't be sent. Use Reply instead. Nothing was saved.",
      no_recipients: "Alex couldn't find an address to reply to. Use Reply and type the address yourself. Nothing was saved.",
    };
    for (const [code, msg] of Object.entries(expected)) {
      expect(SUGGEST_ERRORS[code], code).toBe(msg);
      const html = renderToStaticMarkup(SuggestedReplies({ threadId: T, parentMessageId: P, set: null, configured: true, capped: false, error: code }));
      expect(text(html), code).toContain(msg);
    }
    for (const v of Object.values(SUGGEST_ERRORS)) expect(v).not.toMatch(/Settings/);
    for (const code of ["toString", "__proto__", "constructor", "nope", ""]) {
      expect(suggestError(code), code).toBeNull();
      const html = renderToStaticMarkup(SuggestedReplies({ threadId: T, parentMessageId: P, set: null, configured: true, capped: false, error: code }));
      expect(html, code).not.toContain('role="alert"');
    }
  });
});
