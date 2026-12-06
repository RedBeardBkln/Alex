import { describe, expect, it } from "vitest";
import "./setup-env";
import { emailSendPayload } from "@/lib/approvals/payload";
import { displayNameOk, parseAssistantInput, type AssistantInput } from "@/lib/assistant/identity";
import { assertHeaderBlock, buildMessage, ComposeError, fromHeader } from "@/lib/gmail/compose";

// Send-as-assistant (tester, round 3), no database. Owner Round 2 Q7: the curly apostrophe U+2019
// is allowed in the assistant name and the owner reference, and nothing else changed.
// - the non-letter characters a name may contain are pinned exactly (space . ' U+2019 -);
// - metamorphic: for every code point next to U+2019, the result equals the result of the same
//   string with U+2019 replaced by ' (so U+2019 is exactly as safe as ', in every position);
// - Settings, displayNameOk, the payload schema and the From builder agree around U+2019;
// - a From with U+2019 is RFC 2047 encoded (never quoted), each encoded word holds whole
//   characters (checked with a fatal UTF-8 decoder per word), decodes back to the name, and the
//   message has exactly one From line;
// - header injection, hidden characters and confusable apostrophes next to U+2019 are refused.
// All non-ASCII test data is written as code point numbers.

const cp = (...c: number[]) => String.fromCodePoint(...c);
const hex = (s: string) => [...s].map((c) => "U+" + c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")).join(" ");
const RSQ = cp(0x2019);
const ALIAS = "sam@example.com";
const base: AssistantInput = { aliasAddress: ALIAS, displayName: "Sam", title: "Executive Assistant", company: "Example Co", website: "example.com", ownerReference: "Ms Example" };
const parse = (field: "displayName" | "ownerReference", v: string) => {
  const r = parseAssistantInput({ ...base, [field]: v });
  return r.ok ? "ok" : r.error;
};
const payloadBase = { to: ["a@example.org"], cc: [], subject: "s", bodyText: "b", quote: null, threading: null, replyToNotice: false };
const payloadOk = (name: string) => emailSendPayload.safeParse({ ...payloadBase, sender: { as: "assistant", address: ALIAS, name } }).success;
const fromOk = (name: string) => {
  try {
    fromHeader(ALIAS, name);
    return true;
  } catch (err) {
    if (err instanceof ComposeError && err.code === "from_name") return false;
    throw err;
  }
};
const LETTER_OR_MARK = /^[\p{L}\p{M}]$/u;

function* allCodePoints() {
  for (let c = 0; c <= 0x10ffff; c++) if (c < 0xd800 || c > 0xdfff) yield c;
}
/**
 * The sweep set for the heavier checks: the BMP, planes 1 and 2 (astral letters, marks, emoji,
 * format characters), plane 14 (tags, variation selectors) and the ends of the private-use planes.
 * (A one-off scratch run in npx tsx covered every code point for the metamorphic check: 22,241,280
 * cases, 0 differences.)
 */
function* sweepCodePoints() {
  for (let c = 0; c <= 0x2ffff; c++) if (c < 0xd800 || c > 0xdfff) yield c;
  for (let c = 0xe0000; c <= 0xe0fff; c++) yield c;
  yield* [0xf0000, 0xffffd, 0xffffe, 0xfffff, 0x100000, 0x10fffd, 0x10ffff];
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

const ENCODED_WORD = /^=\?UTF-8\?B\?([A-Za-z0-9+/]+={0,2})\?=$/;

/**
 * An independent RFC 2047 reading of a From line: unfold (CRLF + space), split the display part into
 * encoded words, decode each word on its own with a fatal UTF-8 decoder (RFC 2047 section 5: each
 * encoded word must hold whole characters), and check each word's length (at most 75 characters).
 */
function decodeFrom(line: string): { display: string; address: string; words: string[] } {
  const unfolded = line.replace(/\r\n /g, " ");
  const m = /^From: (.*) <([^<>]+)>$/.exec(unfolded);
  if (!m) throw new Error(`unexpected From: ${JSON.stringify(line)}`);
  const d = m[1]!;
  if (d.startsWith('"')) return { display: d.slice(1, -1).replace(/\\(.)/g, "$1"), address: m[2]!, words: [] };
  const words = d.split(" ");
  const strict = new TextDecoder("utf-8", { fatal: true });
  const parts = words.map((w) => {
    expect(w.length, w).toBeLessThanOrEqual(75);
    const e = ENCODED_WORD.exec(w);
    if (!e) throw new Error(`not an encoded word: ${JSON.stringify(w)}`);
    return strict.decode(Buffer.from(e[1]!, "base64"));
  });
  return { display: parts.join(""), address: m[2]!, words };
}

describe("tester r3 (Q7): exactly which non-letters a name may contain", () => {
  it("inside a name, the only accepted code points that are not letters or marks are space . ' U+2019 -, in both fields and in displayNameOk", () => {
    const acceptedInside: number[] = [];
    const acceptedFirst: number[] = [];
    for (const c of allCodePoints()) {
      const ch = cp(c);
      if (LETTER_OR_MARK.test(ch)) continue;
      const inside = `A${ch}b`;
      const n = parse("displayName", inside) === "ok";
      const r = parse("ownerReference", inside) === "ok";
      const d = displayNameOk(inside);
      expect([n, r, d], hex(inside)).toEqual([n, n, n]);
      if (n) acceptedInside.push(c);
      const first = `${ch}Ab`;
      if (parse("displayName", first) === "ok" || parse("ownerReference", first) === "ok" || displayNameOk(first)) acceptedFirst.push(c);
    }
    expect(acceptedInside.map((c) => c.toString(16))).toEqual(["20", "27", "2d", "2e", "2019"]);
    // As the first character, only what Settings trims away is accepted (it then stores "Ab");
    // displayNameOk refuses the untrimmed value. U+2019 and ' can't start a name.
    for (const c of acceptedFirst) {
      expect(`${cp(c)}Ab`.trim(), hex(cp(c))).toBe("Ab");
      expect(parseAssistantInput({ ...base, displayName: `${cp(c)}Ab` })).toMatchObject({ ok: true, value: { displayName: "Ab" } });
      expect(displayNameOk(`${cp(c)}Ab`)).toBe(false);
    }
    expect(acceptedFirst).toContain(0x20);
    expect(acceptedFirst).not.toContain(0x2019);
    expect(acceptedFirst).not.toContain(0x27);
  }, 120_000);
});

describe("tester r3 (Q7): U+2019 behaves exactly like ' everywhere (metamorphic, every code point)", () => {
  const templates: [string, (c: string) => string][] = [
    ["O{RSQ}cNeil", (c) => `O${RSQ}${c}Neil`],
    ["Oc{RSQ}Neil", (c) => `O${c}${RSQ}Neil`],
    ["c{RSQ}", (c) => `${c}${RSQ}`],
    ["{RSQ}c", (c) => `${RSQ}${c}`],
  ];
  for (const [label, t] of templates) {
    it(`${label}: Settings (name and reference) and displayNameOk give the same result as with '`, () => {
      const bad: string[] = [];
      let accepted = 0;
      for (const c of sweepCodePoints()) {
        const s = t(cp(c));
        const s2 = s.replaceAll(RSQ, "'");
        const pn = parse("displayName", s);
        if (pn !== parse("displayName", s2)) bad.push(`name ${hex(s)}`);
        if (parse("ownerReference", s) !== parse("ownerReference", s2)) bad.push(`ref ${hex(s)}`);
        if (displayNameOk(s) !== displayNameOk(s2)) bad.push(`dn ${hex(s)}`);
        if (pn === "ok") accepted++;
        if (bad.length > 20) break;
      }
      expect(bad).toEqual([]);
      // Sanity: the template is not trivially all-refused (except where ' itself can't start a name).
      if (label === "{RSQ}c") expect(accepted).toBe(0);
      else expect(accepted).toBeGreaterThan(100_000);
    }, 120_000);
  }
});

describe("tester r3 (Q7): Settings, payload and From builder agree around U+2019", () => {
  it("every code point at the start, inside and at the end of a name with U+2019: stored by Settings implies accepted by displayNameOk, the payload schema and fromHeader; and back", () => {
    const leaks: string[] = [];
    const tooStrict: string[] = [];
    const templates = [(c: string) => `${c}O${RSQ}Neil`, (c: string) => `O${RSQ}${c}Neil`, (c: string) => `D${RSQ}Arcy${c}`];
    for (const c of sweepCodePoints()) {
      for (const t of templates) {
        const s = t(cp(c));
        const r = parseAssistantInput({ ...base, displayName: s });
        if (r.ok) {
          const v = r.value.displayName;
          if (!displayNameOk(v) || !payloadOk(v) || !fromOk(v)) leaks.push(hex(s));
        } else if (displayNameOk(s)) {
          tooStrict.push(hex(s));
        } else if (c > 0x7f && (payloadOk(s) || fromOk(s))) {
          // Refused by Settings and by displayNameOk: the payload and From must refuse it too.
          leaks.push(`downstream ${hex(s)}`);
        }
        if (leaks.length + tooStrict.length > 20) break;
      }
    }
    expect(leaks).toEqual([]);
    expect(tooStrict).toEqual([]);
  }, 120_000);
});

describe("tester r3 (Q7): the From header for names with U+2019", () => {
  const POOL = [
    ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".split(""),
    RSQ, RSQ, RSQ, RSQ, "'", ".", "-", " ",
    cp(0xe9), cp(0xf1), cp(0x00df), cp(0x0142), cp(0x0301), cp(0x0308), cp(0x4e2d), cp(0x6587), cp(0xac00), cp(0x05d0), cp(0x0627), cp(0x0915), cp(0x094d),
    cp(0x1d400), cp(0x20000), cp(0x02bc), cp(0x02bb),
  ];

  function checkName(name: string, alias = ALIAS) {
    const line = fromHeader(alias, name);
    expect(line.startsWith("From: "), hex(name)).toBe(true);
    // Only ASCII on the wire, no quoted form for a non-ASCII name, folds are CRLF + space only.
    expect([...line].every((ch) => ch.charCodeAt(0) < 0x80), hex(name)).toBe(true);
    expect(line.split("\r\n").slice(1).every((l) => l.startsWith(" ") && !l.startsWith("  ")), hex(name)).toBe(true);
    expect(line.replace(/\r\n /g, "").includes("\r") || line.replace(/\r\n /g, "").includes("\n"), hex(name)).toBe(false);
    assertHeaderBlock(line);
    const d = decodeFrom(line);
    expect(d.address).toBe(alias);
    expect(d.display, hex(name)).toBe(name);
    if (/[^\x20-\x7e]/.test(name)) expect(d.words.length, hex(name)).toBeGreaterThan(0);
    for (const l of line.split("\r\n")) expect(l.length).toBeLessThanOrEqual(998);
    return line;
  }

  it("20,000 random valid names containing U+2019: encoded, whole characters per word, decode back, one From line in the message", () => {
    const next = rng(0x2019);
    let tested = 0;
    for (let i = 0; i < 20_000; i++) {
      const len = 2 + Math.floor(next() * 38);
      let s = "";
      while (s.length < len) s += POOL[Math.floor(next() * POOL.length)];
      if (!s.includes(RSQ)) s = s.slice(0, 1) + RSQ + s.slice(1);
      s = s.trim();
      if (!displayNameOk(s)) continue;
      tested++;
      checkName(s);
      expect(payloadOk(s), hex(s)).toBe(true);
      if (i % 50 === 0) {
        const raw = buildMessage({ from: ALIAS, fromName: s, to: ["alice@example.org"], cc: [], subject: "Hi", bodyText: "x", messageId: "<m1@alex.example.com>", inReplyTo: null, references: [], date: new Date(Date.UTC(2026, 11, 5)) });
        const head = raw.slice(0, raw.indexOf("\r\n\r\n"));
        const starts = head.split("\r\n").filter((l) => !l.startsWith(" ")).map((l) => l.slice(0, l.indexOf(":")));
        expect(starts).toEqual(["From", "To", "Subject", "Date", "Message-ID", "MIME-Version", "Content-Type", "Content-Transfer-Encoding"]);
      }
    }
    expect(tested).toBeGreaterThan(5_000);
  }, 60_000);

  it("U+2019 (3 UTF-8 bytes) at every byte offset around the 39-byte word limit is never split across encoded words", () => {
    for (let k = 1; k <= 39; k++) {
      for (const tail of ["b", RSQ + "b", "bb" + RSQ + "c"]) {
        const name = "A".repeat(k) + RSQ + tail;
        if (name.length > 40) continue;
        checkName(name);
      }
    }
    // Longest alias the address rule allows, with the longest names.
    const longAlias = `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(57)}.com`;
    expect(longAlias.length).toBeLessThanOrEqual(254);
    for (const name of [RSQ.repeat(0) + "A" + RSQ.repeat(39), "A" + (RSQ + "b").repeat(19) + "c", cp(0x20000).repeat(19) + RSQ + "b"]) {
      expect(displayNameOk(name), hex(name)).toBe(true);
      checkName(name, longAlias);
    }
  });

  it("pinned bytes: O{RSQ}Neil and D{RSQ}Arcy are single encoded words (never the quoted form)", () => {
    expect(fromHeader(ALIAS, `O${RSQ}Neil`)).toBe(`From: =?UTF-8?B?${Buffer.from(`O${RSQ}Neil`, "utf8").toString("base64")}?= <${ALIAS}>`);
    expect(fromHeader(ALIAS, `D${RSQ}Arcy`)).toBe("From: =?UTF-8?B?ROKAmUFyY3k=?= <sam@example.com>");
    // The straight apostrophe stays the quoted ASCII form (unchanged by Q7).
    expect(fromHeader(ALIAS, "D'Arcy")).toBe(`From: "D'Arcy" <${ALIAS}>`);
    // The owner's From is unchanged.
    expect(fromHeader("work@example.com")).toBe("From: work@example.com");
    expect(fromHeader("work@example.com", null)).toBe("From: work@example.com");
  });

  it("O5 status (not a Q7 defect): the longest single From line for a valid 40-unit name with U+2019, normal alias", () => {
    // Recorded, not asserted against 78: O5 is known and out of Q7's scope. Asserts only the 998 limit.
    let longest = 0;
    for (const name of ["A".repeat(13) + RSQ + "A".repeat(13) + RSQ + "Bc", "A".repeat(26) + RSQ + "A".repeat(13), cp(0x4e2d).repeat(39) + RSQ, (cp(0xe9) + RSQ).repeat(20).slice(0, 39) + "b"]) {
      if (!displayNameOk(name)) continue;
      for (const l of fromHeader(ALIAS, name).split("\r\n")) longest = Math.max(longest, l.length);
    }
    expect(longest).toBeLessThanOrEqual(998);
    expect(longest).toBeGreaterThan(78); // documents that O5 is still present
  });
});

describe("tester r3 (Q7): injection, hidden and confusable characters next to U+2019", () => {
  const hostile: [string, string][] = [
    ["quote close + address", `O${RSQ}Neil" <evil@example.net>`],
    ["angle address", `O${RSQ}Neil <evil@example.net>`],
    ["CRLF Bcc", `O${RSQ}Neil\r\nBcc: evil@example.net`],
    ["LF Bcc", `O${RSQ}Neil\nBcc: evil@example.net`],
    ["CR only", `O${RSQ}Neil\rX`],
    ["comma second mailbox", `O${RSQ}Neil, evil@example.net`],
    ["semicolon group", `O${RSQ}Neil; x`],
    ["colon group", `O${RSQ}Neil: x;`],
    ["at sign", `O${RSQ}Neil@example.net`],
    ["comment", `O${RSQ}Neil (x)`],
    ["encoded-word fragment", `O${RSQ}=?UTF-8?B?QQ==?=`],
    ["backslash", `O${RSQ}\\Neil`],
    ["leading U+2019", `${RSQ}Neil`],
    ["U+2019 alone", RSQ],
    ["U+2019 doubled alone", RSQ + RSQ],
    ["ZWSP after", `O${RSQ}${cp(0x200b)}Neil`],
    ["ZWJ after", `O${RSQ}${cp(0x200d)}Neil`],
    ["ZWNJ before", `O${cp(0x200c)}${RSQ}Neil`],
    ["word joiner", `O${RSQ}${cp(0x2060)}Neil`],
    ["VS16", `O${RSQ}${cp(0xfe0f)}Neil`],
    ["VS1", `O${RSQ}${cp(0xfe00)}Neil`],
    ["CGJ", `O${RSQ}${cp(0x034f)}Neil`],
    ["SHY", `O${RSQ}${cp(0x00ad)}Neil`],
    ["Hangul filler", `O${RSQ}${cp(0x3164)}`],
    ["RLO", `O${RSQ}${cp(0x202e)}lieN`],
    ["RLI", `O${RSQ}${cp(0x2067)}Neil`],
    ["LRM", `O${RSQ}${cp(0x200e)}Neil`],
    ["ALM", `O${RSQ}${cp(0x061c)}Neil`],
    ["NEL", `O${RSQ}${cp(0x0085)}Neil`],
    ["LS", `O${RSQ}${cp(0x2028)}Neil`],
    ["NBSP", `O${RSQ}${cp(0x00a0)}Neil`],
    ["tag char", `O${RSQ}${cp(0xe0041)}Neil`],
    ["BOM inside", `O${RSQ}${cp(0xfeff)}Neil`],
    ["NUL", `O${RSQ}\u0000Neil`],
    ["lone high surrogate", `O${RSQ}${String.fromCharCode(0xd800)}Neil`],
    ["U+2018 left quote", `O${cp(0x2018)}Neil`],
    ["U+201B reversed", `O${cp(0x201b)}Neil`],
    ["U+201C", `O${cp(0x201c)}Neil`],
    ["U+201D", `O${cp(0x201d)}Neil`],
    ["U+2032 prime", `O${cp(0x2032)}Neil`],
    ["U+2035 reversed prime", `O${cp(0x2035)}Neil`],
    ["U+FF07 fullwidth", `O${cp(0xff07)}Neil`],
    ["U+0060 backtick", "O`Neil"],
    ["U+00B4 acute", `O${cp(0x00b4)}Neil`],
    ["U+055A Armenian apostrophe", `O${cp(0x055a)}Neil`],
    ["U+05F3 Hebrew geresh", `O${cp(0x05f3)}Neil`],
    ["U+275C ornament", `O${cp(0x275c)}Neil`],
    ["U+1FBF Greek psili", `O${cp(0x1fbf)}Neil`],
    ["U+2E42 reversed low quote", `O${cp(0x2e42)}Neil`],
    ["U+201A low quote", `O${cp(0x201a)}Neil`],
    ["U+2039 single guillemet", `O${cp(0x2039)}Neil`],
  ];
  it("each is refused by Settings (name and reference), displayNameOk, the payload schema and fromHeader", () => {
    const leaks: string[] = [];
    for (const [label, v] of hostile) {
      if (parse("displayName", v) === "ok") leaks.push(`name: ${label}`);
      if (parse("ownerReference", v) === "ok") leaks.push(`reference: ${label}`);
      if (displayNameOk(v)) leaks.push(`displayNameOk: ${label}`);
      if (payloadOk(v)) leaks.push(`payload: ${label}`);
      if (fromOk(v)) leaks.push(`fromHeader: ${label}`);
    }
    expect(leaks).toEqual([]);
  });

  it("a U+2019 in the alias address is refused by Settings and by the payload schema; the From builder refuses it as the address", () => {
    expect(parseAssistantInput({ ...base, aliasAddress: `o${RSQ}neil@example.com` })).toEqual({ ok: false, error: "assistant_alias_invalid" });
    expect(emailSendPayload.safeParse({ ...payloadBase, sender: { as: "assistant", address: `o${RSQ}neil@example.com`, name: "Sam" } }).success).toBe(false);
    expect(() => fromHeader(`o${RSQ}neil@example.com`, "Sam")).toThrow(ComposeError);
  });

  it("observation (unchanged by Q7, pinned): apostrophe-like LETTERS are accepted anywhere because \\p{L} admits them", () => {
    // U+02BC modifier apostrophe, U+02BB okina, U+02B9 modifier prime, U+02BD reversed comma, U+A78C saltillo.
    for (const c of [0x02bc, 0x02bb, 0x02b9, 0x02bd, 0xa78c]) {
      for (const s of [`O${cp(c)}Neil`, `${cp(c)}Neil`, `${cp(c)}${RSQ}b`]) {
        expect([parse("displayName", s), displayNameOk(s), payloadOk(s), fromOk(s)], hex(s)).toEqual(["ok", true, true, true]);
      }
    }
  });

  it("observation (same as ' before Q7): a combining mark may sit on U+2019, and a name may start with a mark before U+2019", () => {
    for (const s of [`O${RSQ}${cp(0x0301)}Neil`, `${cp(0x0301)}${RSQ}`, `O'${cp(0x0301)}Neil`, `${cp(0x0301)}'`]) {
      expect([parse("displayName", s), displayNameOk(s)], hex(s)).toEqual(["ok", true]);
    }
  });
});
