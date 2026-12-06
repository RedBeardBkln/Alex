import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ReauthRequiredError } from "@/lib/accounts";
import {
  ASSISTANT_REQUEST_EXTRA_CHARS,
  buildDraftRequest,
  buildSuggestRequest,
  DRAFT_ASSISTANT_PROMPT_VERSION,
  DRAFT_ASSISTANT_SYSTEM_PROMPT,
  DRAFT_PROMPT_VERSION,
  DRAFT_SYSTEM_PROMPT,
  SUGGEST_ASSISTANT_PROMPT_VERSION,
  SUGGEST_ASSISTANT_SYSTEM_PROMPT,
  SUGGEST_PROMPT_VERSION,
  SUGGEST_SYSTEM_PROMPT,
} from "@/lib/ai/prompts";
import type { AssistantVoice, ThreadTextMessage } from "@/lib/ai/types";
import { replyDefaults } from "@/lib/approvals/addresses";
import { ASSISTANT_BADGE, sentAsAssistant } from "@/lib/approvals/item-labels";
import { canonicalJson, contentHash, emailSendPayload, outgoingBody, type EmailSendPayload } from "@/lib/approvals/payload";
import { aliasCheckedDetail, assistantDisabledDetail, assistantSavedDetail } from "@/lib/assistant/audit-details";
import { checkAlias } from "@/lib/assistant/check";
import { assistantSignature, changedFields, displayNameOk, parseAssistantInput, sameAddress } from "@/lib/assistant/identity";
import { createGmailClient, GmailApiError, GmailShapeError, SendAsMismatchError, type SendAsResult } from "@/lib/gmail/client";
import { assertHeaderBlock, buildMessage, ComposeError, fromHeader } from "@/lib/gmail/compose";

// Send-as-assistant (coder), plan §9.1: identity rules and the signature, the alias check mapping,
// the payload key and hash, the From header, the prompt variants, reply defaults and labels.
// Constructed data only (example.com/.org addresses, sample names).

const VALID = {
  aliasAddress: "Sam.Assist@Example.COM",
  displayName: "Sam",
  title: "Executive Assistant",
  company: "Example Company",
  website: "example.com",
  ownerReference: "Ms Example",
};
const parse = (over: Partial<typeof VALID>) => parseAssistantInput({ ...VALID, ...over });
const errorOf = (over: Partial<typeof VALID>) => {
  const r = parse(over);
  return r.ok ? null : r.error;
};
const ch = (...codes: number[]) => String.fromCodePoint(...codes);

describe("identity fields (plan §4.1)", () => {
  it("a valid identity: trimmed, the alias domain lowercased and the local part kept", () => {
    const r = parse({ displayName: "  Sam  ", website: " https://example.com/team " });
    expect(r).toEqual({
      ok: true,
      value: { ...VALID, aliasAddress: "Sam.Assist@example.com", displayName: "Sam", website: "https://example.com/team" },
    });
  });

  it("the alias: one bare ASCII address", () => {
    for (const bad of ["", "sam", "Sam <sam@example.com>", "sam@example.com, x@example.com", "sam@exämple.com", "sam@localhost", "s am@example.com", "\"sam\"@example.com"]) {
      expect(errorOf({ aliasAddress: bad }), bad).toMatch(/^assistant_alias_(invalid|empty)$/);
    }
    expect(errorOf({ aliasAddress: `${"a".repeat(1_001)}@example.com` })).toBe("assistant_alias_too_long");
  });

  it("the display name: letters, marks, spaces, . ' - only (Unicode letters allowed)", () => {
    for (const ok of ["Sam", "Zoë", "José María", "O'Neil", "Anne-Marie", "St. John", "Ægir", "李"]) expect(errorOf({ displayName: ok }), ok).toBeNull();
    for (const bad of ['Sam "the man"', "Sam <x>", "Sam, Jr", "sam@example", "Sam;", "Sam:", "Sam (A)", "Sam\\", "Sam1", "-Sam", ".Sam"]) {
      expect(errorOf({ displayName: bad }), bad).toBe("assistant_name_invalid");
    }
    for (const c of [0x00, 0x09, 0x0a, 0x0d, 0x1b, 0x7f, 0x85, 0x200e, 0x202e, 0x2066, 0x2028]) {
      expect(errorOf({ displayName: `Sa${ch(c)}m` }), c.toString(16)).toBe("assistant_name_invalid");
    }
    // Zero-width and other invisible characters aren't letters.
    expect(errorOf({ displayName: `Sa${ch(0x200b)}m` })).toBe("assistant_name_invalid");
    expect(errorOf({ displayName: ch(0x200b, 0x200b) })).toBe("assistant_name_empty");
    expect(errorOf({ displayName: "   " })).toBe("assistant_name_empty");
    expect(errorOf({ displayName: "A".repeat(41) })).toBe("assistant_name_too_long");
    expect(errorOf({ displayName: "A".repeat(40) })).toBeNull();
    expect(errorOf({ displayName: `Sam${String.fromCharCode(0xd800)}` })).toBe("assistant_name_invalid");
    expect(errorOf({ displayName: "A".repeat(1_001) })).toBe("assistant_name_too_long");
  });

  it("title and company: one line, no controls or bidi, not invisible-only, length limits", () => {
    expect(errorOf({ title: "Office Manager & PA" })).toBeNull();
    expect(errorOf({ title: "a\nb" })).toBe("assistant_title_invalid");
    expect(errorOf({ title: "a\r\nb" })).toBe("assistant_title_invalid");
    expect(errorOf({ title: "a\tb" })).toBe("assistant_title_invalid");
    expect(errorOf({ title: `a${ch(0x202e)}b` })).toBe("assistant_title_invalid");
    expect(errorOf({ title: ch(0xfeff) })).toBe("assistant_title_empty");
    expect(errorOf({ title: "x".repeat(61) })).toBe("assistant_title_too_long");
    expect(errorOf({ company: "x".repeat(100) })).toBeNull();
    expect(errorOf({ company: "x".repeat(101) })).toBe("assistant_company_too_long");
    expect(errorOf({ company: "" })).toBe("assistant_company_empty");
    expect(errorOf({ company: `Acme${ch(0x85)}` })).toBe("assistant_company_invalid");
  });

  it("the website: http(s) or a bare host, dotted LDH host, no credentials, port, query, fragment or Unicode", () => {
    for (const ok of ["example.com", "www.example.com/team", "https://example.com", "http://example.com/a/b", "HTTPS://Example.com", "xn--bcher-kva.example"]) {
      expect(errorOf({ website: ok }), ok).toBeNull();
    }
    for (const bad of [
      "localhost",
      "example",
      "https://user:pw@example.com",
      "user@example.com",
      "https://example.com:443",
      "example.com:8080/x",
      "https://example.com/?q=1",
      "https://example.com/#top",
      "javascript:alert(1)",
      "ftp://example.com",
      "mailto:a@example.com",
      "bücher.example",
      "https://exa mple.com",
      "https://example.com/<x>",
      "https:\\\\example.com",
      "//example.com",
      "https://",
      "https://1.2.3.4",
      "https://a_b.example.com",
      "data:text/html,x",
    ]) {
      expect(errorOf({ website: bad }), bad).toBe("assistant_website_invalid");
    }
    expect(errorOf({ website: `example.com/${"a".repeat(200)}` })).toBe("assistant_website_too_long");
    expect(errorOf({ website: "" })).toBe("assistant_website_empty");
  });

  it("how the assistant refers to the owner is required (owner Q1 a) and name-like", () => {
    expect(errorOf({ ownerReference: "" })).toBe("assistant_reference_empty");
    expect(errorOf({ ownerReference: "Dr. Example-Smith" })).toBeNull();
    expect(errorOf({ ownerReference: "the boss!" })).toBe("assistant_reference_invalid");
    expect(errorOf({ ownerReference: "x".repeat(61) })).toBe("assistant_reference_too_long");
  });

  it("refusal codes never contain typed text", () => {
    const r = parse({ company: `Evil${ch(0x0a)}<script>` });
    expect(r).toEqual({ ok: false, error: "assistant_company_invalid" });
  });

  it("owner Round 2 Q7: the curly apostrophe U+2019 is allowed like ' in the name and the owner reference; other quote marks are not", () => {
    const curly = ch(0x2019);
    for (const ok of [`O${curly}Neil`, `D${curly}Arcy-Smith`, `Ma${curly}am`, `Sam${curly}`, `O${curly}Neil O'Brien`]) {
      expect(errorOf({ displayName: ok }), ok).toBeNull();
      expect(errorOf({ ownerReference: ok }), ok).toBeNull();
      expect(displayNameOk(ok), ok).toBe(true);
      expect(parse({ displayName: ok, ownerReference: ok })).toMatchObject({ ok: true, value: { displayName: ok, ownerReference: ok } });
    }
    // Like ', it can't start a value, and it doesn't make a blank value visible.
    expect(errorOf({ displayName: `${curly}Sam` })).toBe("assistant_name_invalid");
    expect(errorOf({ ownerReference: `${curly}Sam` })).toBe("assistant_reference_invalid");
    expect(errorOf({ displayName: curly })).toBe("assistant_name_invalid");
    expect(displayNameOk(`${curly}Sam`)).toBe(false);
    // The rest of the rule is unchanged around it: hidden characters, line breaks, length.
    expect(errorOf({ displayName: `O${curly}${ch(0x200b)}Neil` })).toBe("assistant_name_invalid");
    expect(errorOf({ displayName: `O${curly}${ch(0x3164)}Neil` })).toBe("assistant_name_invalid");
    expect(errorOf({ displayName: `O${curly}\nNeil` })).toBe("assistant_name_invalid");
    expect(errorOf({ displayName: `${"A".repeat(39)}${curly}` })).toBeNull();
    expect(errorOf({ displayName: `${"A".repeat(40)}${curly}` })).toBe("assistant_name_too_long");
    expect(errorOf({ ownerReference: `${"A".repeat(60)}${curly}` })).toBe("assistant_reference_too_long");
    // Other quotation marks and apostrophe look-alikes stay refused: U+2018, U+201B, U+201C, U+201D,
    // backtick, acute accent, prime, full-width apostrophe.
    for (const c of [0x2018, 0x201b, 0x201c, 0x201d, 0x60, 0xb4, 0x2032, 0xff07]) {
      expect(errorOf({ displayName: `O${ch(c)}Neil` }), c.toString(16)).toBe("assistant_name_invalid");
      expect(errorOf({ ownerReference: `O${ch(c)}Neil` }), c.toString(16)).toBe("assistant_reference_invalid");
      expect(displayNameOk(`O${ch(c)}Neil`), c.toString(16)).toBe(false);
    }
    // Unchanged by Q7: U+02BC (modifier letter apostrophe) and U+02BB are letters (Lm), so \p{L}
    // already admits them, also at the start (as before this change).
    for (const c of [0x2bc, 0x2bb]) {
      expect(displayNameOk(`O${ch(c)}Neil`), c.toString(16)).toBe(true);
      expect(displayNameOk(`${ch(c)}Neil`), c.toString(16)).toBe(true);
    }
  });

  it("the signature is three lines: name / title, company / website (owner Q2 a)", () => {
    expect(assistantSignature(VALID)).toBe("Sam\nExecutive Assistant, Example Company\nexample.com");
  });

  it("displayNameOk matches the form rule and refuses untrimmed or over-long names", () => {
    expect(displayNameOk("Sam")).toBe(true);
    expect(displayNameOk(" Sam")).toBe(false);
    expect(displayNameOk("")).toBe(false);
    expect(displayNameOk("A".repeat(41))).toBe(false);
    expect(displayNameOk('S"m')).toBe(false);
  });

  it("round 2 (D2): blank-rendering-only values are empty in every text field; names refuse hidden characters", () => {
    // Hangul fillers, braille blank, ideographic space, a lone combining mark, CGJ, VS16, word joiner.
    const blanks = [
      ch(0x3164), ch(0x115f), ch(0x1160), ch(0xffa0), ch(0x3164, 0x3164), ch(0x2800), ch(0x2800, 0x20, 0x2800),
      ch(0x3000), ch(0x301), ch(0x34f), ch(0xfe0f), ch(0x2060), ch(0xad), ch(0x3164, 0x200b, 0x2800),
    ];
    for (const b of blanks) {
      const label = [...b].map((c) => c.codePointAt(0)!.toString(16)).join(" ");
      expect(errorOf({ displayName: b }), `name ${label}`).toBe("assistant_name_empty");
      expect(errorOf({ title: b }), `title ${label}`).toBe("assistant_title_empty");
      expect(errorOf({ company: b }), `company ${label}`).toBe("assistant_company_empty");
      expect(errorOf({ ownerReference: b }), `reference ${label}`).toBe("assistant_reference_empty");
      expect(displayNameOk(b), `displayNameOk ${label}`).toBe(false);
    }
    // A visible name with a hidden letter or mark appended or inside is refused (it isn't blank).
    for (const hidden of [0x3164, 0x115f, 0xffa0, 0x34f, 0xfe0f, 0xfe00, 0xe0100]) {
      expect(errorOf({ displayName: `Sam${ch(hidden)}` }), hidden.toString(16)).toBe("assistant_name_invalid");
      expect(errorOf({ displayName: `Sa${ch(hidden)}m` }), hidden.toString(16)).toBe("assistant_name_invalid");
      expect(errorOf({ ownerReference: `Ms${ch(hidden)}Example` }), hidden.toString(16)).toBe("assistant_reference_invalid");
      expect(displayNameOk(`Sam${ch(hidden)}`), hidden.toString(16)).toBe(false);
    }
    // Title and company only need to be visible somewhere; a decomposed accent on a letter is a name.
    expect(errorOf({ title: `Executive${ch(0x3164)}Assistant` })).toBeNull();
    expect(errorOf({ displayName: `Jose${ch(0x301)}` })).toBeNull();
    expect(displayNameOk(`Jose${ch(0x301)}`)).toBe(true);
  });

  it("round 2 (D2): the From header and the payload schema refuse a blank or hidden-character name", () => {
    const sender = { as: "assistant" as const, address: "sam@example.com", name: "Sam" };
    for (const name of [ch(0x3164), ch(0x115f, 0x1160), ch(0xffa0), ch(0x301), `Sam${ch(0xfe0f)}`, `Sam${ch(0x3164)}`]) {
      expect(() => fromHeader("sam@example.com", name), name).toThrow(ComposeError);
      expect(emailSendPayload.safeParse({ ...OWNER_PAYLOAD, sender: { ...sender, name } }).success, name).toBe(false);
    }
    expect(fromHeader("sam@example.com", "Sam")).toBe('From: "Sam" <sam@example.com>');
  });

  it("changedFields lists names only; sameAddress folds ASCII case only", () => {
    const before = { ...VALID, aliasAddress: "sam@example.com" };
    expect(changedFields(before, { ...before, title: "PA", ownerReference: "X" })).toEqual(["title", "reference"]);
    expect(changedFields(null, before)).toEqual([]);
    expect(sameAddress("Sam@Example.com", "sam@example.COM")).toBe(true);
    expect(sameAddress(`${ch(0x212a)}ate@example.com`, "kate@example.com")).toBe(false);
  });

  it("audit details are content-free", () => {
    expect(assistantSavedDetail(false, ["alias", "reference"])).toEqual({ created: false, fields: ["alias", "owner_reference"] });
    expect(assistantDisabledDetail("owner")).toEqual({ reason: "owner" });
    expect(aliasCheckedDetail("pending", null)).toEqual({ state: "pending" });
    expect(aliasCheckedDetail("verified", "http_503")).toEqual({ state: "verified", code: "http_503" });
  });
});

describe("the alias check (plan §4.1, AC4)", () => {
  const fake = (result: SendAsResult | Error) => {
    const calls: unknown[][] = [];
    return {
      calls,
      gmail: {
        getSendAs: async (...args: unknown[]) => {
          calls.push(args);
          if (result instanceof Error) throw result;
          return result;
        },
      },
    };
  };
  const found = (over: Partial<Extract<SendAsResult, { kind: "found" }>> = {}): SendAsResult => ({ kind: "found", signature: null, ...over });

  it("maps every answer; asks for the details", async () => {
    const cases: [SendAsResult | Error, unknown][] = [
      [{ kind: "not_found" }, { ok: true, state: "not_found", treatAsAlias: false, hasReplyTo: false }],
      [found({ isPrimary: true, verificationStatus: "accepted", treatAsAlias: true }), { ok: true, state: "primary", treatAsAlias: true, hasReplyTo: false }],
      [found({ verificationStatus: "accepted", treatAsAlias: true }), { ok: true, state: "verified", treatAsAlias: true, hasReplyTo: false }],
      [found({ verificationStatus: "accepted", isPrimary: false, hasReplyTo: true }), { ok: true, state: "verified", treatAsAlias: false, hasReplyTo: true }],
      [found({ verificationStatus: "pending", treatAsAlias: true }), { ok: true, state: "pending", treatAsAlias: true, hasReplyTo: false }],
      [found({}), { ok: true, state: "pending", treatAsAlias: false, hasReplyTo: false }],
      [found({ verificationStatus: "verificationStatusUnspecified" }), { ok: true, state: "pending", treatAsAlias: false, hasReplyTo: false }],
      [found({ verificationStatus: "ACCEPTED" }), { ok: true, state: "pending", treatAsAlias: false, hasReplyTo: false }],
      [new SendAsMismatchError("settings.sendAs.get"), { ok: true, state: "mismatch", treatAsAlias: false, hasReplyTo: false }],
      [new GmailApiError(503, "backendError", "settings.sendAs.get"), { ok: false, code: "http_503:backendError" }],
      [new GmailApiError(429, null, "settings.sendAs.get"), { ok: false, code: "http_429" }],
      [new GmailShapeError("settings.sendAs.get"), { ok: false, code: "shape" }],
      [new TypeError("fetch failed"), { ok: false, code: "error:TypeError" }],
    ];
    for (const [answer, expected] of cases) {
      const f = fake(answer);
      expect(await checkAlias(f.gmail, "sam@example.com"), String(answer instanceof Error ? answer.name : JSON.stringify(answer))).toEqual(expected);
      expect(f.calls).toEqual([["sam@example.com", { details: true }]]);
    }
  });

  it("ReauthRequiredError passes through", async () => {
    await expect(checkAlias(fake(new ReauthRequiredError("a", "x")).gmail, "sam@example.com")).rejects.toBeInstanceOf(ReauthRequiredError);
  });

  it("the real client: details only when asked, the same single GET, a different address is a SendAsMismatchError (still a GmailShapeError)", async () => {
    const body = { sendAsEmail: "sam@example.com", signature: "<b>x</b>", isPrimary: false, verificationStatus: "accepted", treatAsAlias: true, replyToAddress: "x@example.org", displayName: "Sam" };
    const urls: string[] = [];
    const client = (b: unknown) =>
      createGmailClient(async () => "token", async (url: string | URL | Request) => {
        urls.push(String(url));
        return new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
      });
    expect(await client(body).getSendAs("sam@example.com")).toEqual({ kind: "found", signature: "<b>x</b>" });
    expect(await client(body).getSendAs("sam@example.com", { details: true })).toEqual({
      kind: "found",
      signature: "<b>x</b>",
      isPrimary: false,
      verificationStatus: "accepted",
      treatAsAlias: true,
      hasReplyTo: true,
    });
    // Odd types never make the read fail; they narrow to "not true".
    expect(await client({ sendAsEmail: "sam@example.com", isPrimary: "yes", verificationStatus: 5, treatAsAlias: 1, replyToAddress: "" }).getSendAs("sam@example.com", { details: true })).toEqual({
      kind: "found",
      signature: null,
      isPrimary: false,
      treatAsAlias: false,
      hasReplyTo: false,
    });
    expect(new Set(urls)).toEqual(new Set(["https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs/sam%40example.com"]));
    const err = await client({ sendAsEmail: "other@example.com" }).getSendAs("sam@example.com", { details: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SendAsMismatchError);
    expect(err).toBeInstanceOf(GmailShapeError);
    expect((err as Error).name).toBe("GmailShapeError");
  });
});

const OWNER_PAYLOAD: EmailSendPayload = {
  to: ["alice@example.org"],
  cc: [],
  subject: "Re: Lunch",
  bodyText: "Wednesday works.",
  quote: null,
  threading: { gmailThreadId: "t1", inReplyTo: "<a@example.org>", references: ["<a@example.org>"] },
  replyToNotice: false,
  signature: { text: "Jane" },
};
const ACCOUNT = "00000000-0000-4000-8000-000000000001";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("the payload's sender key (plan §4.3, AC6, AC7)", () => {
  it("owner payloads have no sender key and hash exactly as before (the canonical JSON is unchanged)", () => {
    const canonical =
      '{"accountId":"00000000-0000-4000-8000-000000000001","kind":"email.send","payload":{"bodyText":"Wednesday works.","cc":[],"quote":null,"replyToNotice":false,"signature":{"text":"Jane"},"subject":"Re: Lunch","threading":{"gmailThreadId":"t1","inReplyTo":"<a@example.org>","references":["<a@example.org>"]},"to":["alice@example.org"]}}';
    expect(canonicalJson({ kind: "email.send", accountId: ACCOUNT, payload: OWNER_PAYLOAD })).toBe(canonical);
    expect(contentHash("email.send", ACCOUNT, OWNER_PAYLOAD)).toBe(sha(canonical));
    expect(contentHash("email.send", ACCOUNT, { ...OWNER_PAYLOAD, sender: undefined })).toBe(sha(canonical));
    expect(emailSendPayload.parse(OWNER_PAYLOAD)).not.toHaveProperty("sender");
  });

  it("a strict sender shape; each sender field changes the hash", () => {
    const sender = { as: "assistant" as const, address: "sam@example.com", name: "Sam" };
    const a = { ...OWNER_PAYLOAD, sender, signature: { text: "Sam\nEA, Example\nexample.com" } };
    expect(emailSendPayload.parse(a).sender).toEqual(sender);
    const base = contentHash("email.send", ACCOUNT, a);
    expect(base).not.toBe(contentHash("email.send", ACCOUNT, OWNER_PAYLOAD));
    expect(contentHash("email.send", ACCOUNT, { ...a, sender: { ...sender, name: "Samuel" } })).not.toBe(base);
    expect(contentHash("email.send", ACCOUNT, { ...a, sender: { ...sender, address: "sam2@example.com" } })).not.toBe(base);
    expect(contentHash("email.send", ACCOUNT, { ...a, signature: { text: "Sam" } })).not.toBe(base);
    for (const bad of [
      { ...sender, as: "owner" },
      { ...sender, extra: 1 },
      { ...sender, address: "Sam <sam@example.com>" },
      { ...sender, name: "Sam <x@example.com>" },
      { ...sender, name: "" },
      { ...sender, name: "A".repeat(41) },
      { as: "assistant", address: "sam@example.com" },
      null,
    ]) {
      expect(emailSendPayload.safeParse({ ...a, sender: bad }).success, JSON.stringify(bad)).toBe(false);
    }
    // The body as sent: the assistant's signature through the unchanged outgoingBody.
    expect(outgoingBody(emailSendPayload.parse(a))).toBe("Wednesday works.\n\nSam\nEA, Example\nexample.com");
  });
});

describe("the From header (plan §4.4, AC10)", () => {
  const msg = (from: string, fromName?: string | null) =>
    buildMessage({
      from,
      fromName,
      to: ["alice@example.org"],
      cc: [],
      subject: "Hi",
      bodyText: "x",
      messageId: "<m1@alex.example.com>",
      inReplyTo: null,
      references: [],
      date: new Date(Date.UTC(2026, 11, 4, 10, 0, 0)),
    });
  const head = (m: string) => m.slice(0, m.indexOf("\r\n\r\n"));

  it("owner sends are byte-for-byte unchanged (no name)", () => {
    for (const m of [msg("work@example.com"), msg("work@example.com", null)]) {
      expect(head(m)).toBe(
        "From: work@example.com\r\nTo: alice@example.org\r\nSubject: Hi\r\nDate: Fri, 04 Dec 2026 10:00:00 +0000\r\nMessage-ID: <m1@alex.example.com>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64",
      );
    }
  });

  it("an ASCII name is quoted; the rest of the header block is the same as an owner send", () => {
    const m = msg("sam@example.com", "Sam O'Neil");
    expect(head(m).split("\r\n")[0]).toBe(`From: "Sam O'Neil" <sam@example.com>`);
    expect(head(m).split("\r\n").slice(1)).toEqual(head(msg("work@example.com")).split("\r\n").slice(1));
  });

  it("a non-ASCII name becomes RFC 2047 encoded words (whole code points, folded) that decode back", () => {
    for (const name of ["Zoë", "José María", "李".repeat(40), `${"é".repeat(39)}a`]) {
      const line = fromHeader("sam@example.com", name);
      assertHeaderBlock(line);
      expect(line.endsWith(" <sam@example.com>")).toBe(true);
      const words = [...line.matchAll(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g)].map((w) => Buffer.from(w[1]!, "base64"));
      for (const w of words) expect(w.length).toBeLessThanOrEqual(39);
      expect(Buffer.concat(words).toString("utf8")).toBe(name);
      for (const l of line.split("\r\n")) expect(l.length).toBeLessThan(78);
    }
  });

  it("owner Round 2 Q7: a name with the curly apostrophe is RFC 2047 encoded (never quoted), decodes back, and passes the payload schema", () => {
    const curly = ch(0x2019);
    for (const name of [`O${curly}Neil`, `Sam O${curly}Neil-D${curly}Arcy`, `${"A".repeat(39)}${curly}`, `${"A".repeat(13)}${curly}`.repeat(2) + "Bc"]) {
      const line = fromHeader("sam@example.com", name);
      assertHeaderBlock(line);
      expect(line.startsWith("From: =?UTF-8?B?"), name).toBe(true);
      expect(line).not.toContain('"');
      expect(line).not.toContain(curly);
      expect(line.endsWith(" <sam@example.com>")).toBe(true);
      const words = [...line.matchAll(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g)].map((w) => Buffer.from(w[1]!, "base64"));
      for (const w of words) expect(w.length).toBeLessThanOrEqual(39);
      expect(Buffer.concat(words).toString("utf8")).toBe(name);
      // The 998 hard limit. The last line (word plus " <address>") can pass the recommended 78 for
      // any non-ASCII name of about 30+ bytes, with or without U+2019 (tester O5, known).
      for (const l of line.split("\r\n")) expect(l.length).toBeLessThanOrEqual(998);
      expect(emailSendPayload.safeParse({ ...OWNER_PAYLOAD, sender: { as: "assistant", address: "sam@example.com", name } }).success, name).toBe(true);
      const m = msg("sam@example.com", name);
      expect(head(m).split("\r\n").filter((l) => /^from:/i.test(l))).toHaveLength(1);
      expect(head(m).split("\r\n").filter((l) => !l.startsWith(" ")).slice(1)).toEqual(head(msg("work@example.com")).split("\r\n").slice(1));
    }
    expect(fromHeader("sam@example.com", `O${curly}Neil`)).toBe(`From: =?UTF-8?B?${Buffer.from(`O${curly}Neil`, "utf8").toString("base64")}?= <sam@example.com>`);
    // Header-breaking text next to it is still refused.
    for (const bad of [`O${curly}Neil"`, `O${curly}Neil\r\nBcc: x@evil.example`, `O${curly}Neil <x@evil.example>`, `${curly}Neil`, `O${ch(0x201c)}Neil`]) {
      expect(() => fromHeader("sam@example.com", bad), JSON.stringify(bad)).toThrowError(ComposeError);
    }
  });

  it("hostile names throw ComposeError(from_name) even when they bypass the payload schema", () => {
    for (const bad of ["Sam\r\nBcc: x@evil.example", "Sam\nX", "Sam\rX", 'Sam"', "Sam\\", "Sam<", "Sam>", "Sam,", "Sam;", "Sam:", "Sam@x", `Sam${ch(0)}`, `Sam${ch(0x1b)}`, "A".repeat(41), " Sam", ""]) {
      expect(() => msg("sam@example.com", bad), JSON.stringify(bad)).toThrowError(ComposeError);
      try {
        msg("sam@example.com", bad);
      } catch (e) {
        expect((e as ComposeError).code).toBe("from_name");
      }
    }
    expect(() => msg("Sam <sam@example.com>", "Sam")).toThrowError(ComposeError);
  });
});

const THREAD: ThreadTextMessage[] = [
  { source: "inbound_email", from_address: "a@example.org", date: "Mon, 30 Nov 2026 12:00:00 +0000", subject: "Lunch", text: "Are you free on Wednesday?" },
  { source: "owner_sent", from_address: "work@example.com", date: null, subject: "Re: Lunch", text: "Maybe." },
];
const VOICE: AssistantVoice = { assistantName: "Sam", title: "Executive Assistant", company: "Example Company", ownerReference: "Ms Example" };

describe("AI voice (plan §4.6, AC11)", () => {
  // sha256 fingerprints computed from main 7552a1c's src/lib/ai/prompts.ts with the same inputs.
  const MAIN = {
    draftSystem: "98e53c5ea9f2908eb42731f5dbb831fa1e03a765f6721a93b446fb9ecc3b2a84",
    suggestSystem: "3efdd0158b33afa5ca58a5414195e1749e7d555c53161cd2085a9cc681a73170",
    draftReq: "0b870c07fe0272da615c9cf97edcb7f3256d70317241c44e525ccdcc132846a5",
    draftReqInstr: "c4af41d0aff130be7b53eca5be7990ddea26420351c711bd01b7da3738a1a274",
    suggestReq: "23438b5e687a243f713ee48cdac55f3673e276ed9ef6f9ba435a2bef075b3d8c",
  };

  it("the owner prompts, versions and requests are byte-identical to main (voice omitted or null)", () => {
    expect(sha(DRAFT_SYSTEM_PROMPT)).toBe(MAIN.draftSystem);
    expect(sha(SUGGEST_SYSTEM_PROMPT)).toBe(MAIN.suggestSystem);
    expect([DRAFT_PROMPT_VERSION, SUGGEST_PROMPT_VERSION]).toEqual(["draft-v1", "suggest-v1"]);
    expect([DRAFT_ASSISTANT_PROMPT_VERSION, SUGGEST_ASSISTANT_PROMPT_VERSION]).toEqual(["draft-assistant-v1", "suggest-assistant-v1"]);
    expect(sha(JSON.stringify(buildDraftRequest({ messages: THREAD, ownerInstruction: null })))).toBe(MAIN.draftReq);
    expect(sha(JSON.stringify(buildDraftRequest({ messages: THREAD, ownerInstruction: null, voice: null })))).toBe(MAIN.draftReq);
    expect(sha(JSON.stringify(buildDraftRequest({ messages: THREAD, ownerInstruction: "Say yes." })))).toBe(MAIN.draftReqInstr);
    expect(sha(JSON.stringify(buildSuggestRequest({ messages: THREAD })))).toBe(MAIN.suggestReq);
    expect(sha(JSON.stringify(buildSuggestRequest({ messages: THREAD, voice: null })))).toBe(MAIN.suggestReq);
  });

  it("assistant requests: the assistant system prompt, the identity in the user turn only, the same tool result and schema", () => {
    for (const [owner, assistant, prompt] of [
      [buildDraftRequest({ messages: THREAD, ownerInstruction: "Say yes." }), buildDraftRequest({ messages: THREAD, ownerInstruction: "Say yes.", voice: VOICE }), DRAFT_ASSISTANT_SYSTEM_PROMPT],
      [buildSuggestRequest({ messages: THREAD }), buildSuggestRequest({ messages: THREAD, voice: VOICE }), SUGGEST_ASSISTANT_SYSTEM_PROMPT],
    ] as const) {
      expect(assistant.system[0]!.text).toBe(prompt);
      expect(assistant.messages.slice(1)).toEqual(owner.messages.slice(1));
      expect(assistant.output_config).toEqual(owner.output_config);
      expect(assistant.tools).toEqual(owner.tools);
      const first = assistant.messages[0]!.content[0] as { type: "text"; text: string };
      expect(first.text).toContain("Sam, Executive Assistant at Example Company");
      expect(first.text).toContain("Refer to me, the owner, as Ms Example.");
      // The identity appears in the first user turn only, never in the system prompt or the tool result.
      expect(JSON.stringify(assistant.system)).not.toContain("Example Company");
      expect(JSON.stringify(assistant.messages.slice(1))).not.toContain("Example Company");
    }
    expect(DRAFT_ASSISTANT_SYSTEM_PROMPT).toContain("refer to the owner in the third person");
    expect(DRAFT_ASSISTANT_SYSTEM_PROMPT).toContain("Do not mention AI");
    expect(SUGGEST_ASSISTANT_SYSTEM_PROMPT).toContain("Alex adds the assistant's signature");
  });

  it("owner Round 2 Q7: a curly apostrophe in the name or owner reference reaches the user turn unchanged", () => {
    const curly = ch(0x2019);
    for (const req of [
      buildDraftRequest({ messages: THREAD, ownerInstruction: null, voice: { ...VOICE, assistantName: `D${curly}Arcy`, ownerReference: `Ms O${curly}Neil` } }),
      buildSuggestRequest({ messages: THREAD, voice: { ...VOICE, assistantName: `D${curly}Arcy`, ownerReference: `Ms O${curly}Neil` } }),
    ]) {
      const first = req.messages[0]!.content[0] as { type: "text"; text: string };
      expect(first.text).toContain(`my executive assistant D${curly}Arcy, Executive Assistant at Example Company. Write as D${curly}Arcy.`);
      expect(first.text).toContain(`Refer to me, the owner, as Ms O${curly}Neil.`);
    }
  });

  it("the assistant's alias, website and signature never reach the request; controls in values are dropped", () => {
    const req = JSON.stringify(buildDraftRequest({ messages: THREAD, ownerInstruction: null, voice: { ...VOICE, company: "Example\nCompany" } }));
    for (const secret of ["sam@example.com", "example.com/", "https://"]) expect(req).not.toContain(secret);
    expect(req).toContain("at ExampleCompany.");
  });

  it("with the longest identity values, an assistant request is at most ASSISTANT_REQUEST_EXTRA_CHARS longer than the owner request", () => {
    const longest: AssistantVoice = { assistantName: "W".repeat(40), title: "W".repeat(60), company: "W".repeat(100), ownerReference: "W".repeat(60) };
    expect(ASSISTANT_REQUEST_EXTRA_CHARS).toBe(1_500);
    for (const instruction of [null, "x".repeat(2_000)]) {
      const owner = JSON.stringify(buildDraftRequest({ messages: THREAD, ownerInstruction: instruction })).length;
      const assistant = JSON.stringify(buildDraftRequest({ messages: THREAD, ownerInstruction: instruction, voice: longest })).length;
      expect(assistant - owner).toBeLessThanOrEqual(ASSISTANT_REQUEST_EXTRA_CHARS);
    }
    const so = JSON.stringify(buildSuggestRequest({ messages: THREAD })).length;
    const sa = JSON.stringify(buildSuggestRequest({ messages: THREAD, voice: longest })).length;
    expect(sa - so).toBeLessThanOrEqual(ASSISTANT_REQUEST_EXTRA_CHARS);
    // Over-long values (bypassing Settings) are capped by the builder.
    const huge = JSON.stringify(buildDraftRequest({ messages: THREAD, ownerInstruction: null, voice: { assistantName: "W".repeat(5_000), title: "W".repeat(5_000), company: "W".repeat(5_000), ownerReference: "W".repeat(5_000) } })).length;
    expect(huge - JSON.stringify(buildDraftRequest({ messages: THREAD, ownerInstruction: null })).length).toBeLessThanOrEqual(ASSISTANT_REQUEST_EXTRA_CHARS);
  });
});

describe("own addresses in reply defaults (plan §4.7, AC13)", () => {
  const parent = { isSent: false, fromHeader: "Alice <alice@example.org>", toHeader: "Sam <SAM@example.com>, bob@example.org", ccHeader: "work@example.com, carol@example.org", replyToHeader: null };
  it("the alias is removed from Reply and Reply all, case-insensitively, like the account address", () => {
    const own = ["work@example.com", "sam@example.com"];
    expect(replyDefaults(parent, own, "reply")).toEqual({ to: ["alice@example.org"], cc: [], unreadable: 0 });
    expect(replyDefaults(parent, own, "all")).toEqual({ to: ["alice@example.org"], cc: ["bob@example.org", "carol@example.org"], unreadable: 0 });
    // Without the alias it would be suggested (the behaviour before this phase).
    expect(replyDefaults(parent, "work@example.com", "all").cc).toContain("SAM@example.com");
    // A parent sent from the mailbox (by the owner or the assistant) to the alias.
    const sent = { ...parent, isSent: true, toHeader: "sam@example.com, bob@example.org", ccHeader: null };
    expect(replyDefaults(sent, own, "reply")).toEqual({ to: ["bob@example.org"], cc: [], unreadable: 0 });
  });
});

describe("labels and static rules", () => {
  it("the badge is shown only for an assistant sender", () => {
    expect(ASSISTANT_BADGE).toBe("As your assistant");
    expect(sentAsAssistant({ ...OWNER_PAYLOAD, sender: { as: "assistant", address: "s@example.com", name: "S" } })).toBe(true);
    for (const p of [OWNER_PAYLOAD, null, "x", { sender: null }, { sender: { as: "owner" } }]) expect(sentAsAssistant(p)).toBe(false);
  });

  const read = (...p: string[]) => readFileSync(path.resolve(import.meta.dirname, "..", ...p), "utf8").replace(/\r\n/g, "\n");
  const imports = (t: string) => [...t.matchAll(/^import\s+(?:type\s+)?[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]);

  it("the page-safe store and the pure identity module import no Gmail, check or service code", () => {
    expect(imports(read("src/lib/assistant/store.ts"))).toEqual(["drizzle-orm", "@/db", "@/db/schema", "./identity"]);
    expect(imports(read("src/lib/assistant/identity.ts"))).toEqual(["@/lib/approvals/addresses", "@/lib/approvals/text"]);
  });

  it("forms post only `sendAs`: no action reads a sender address, name or signature field", () => {
    for (const f of ["src/app/(app)/queue/actions.ts", "src/app/(app)/inbox/[threadId]/ai-actions.ts", "src/app/(app)/inbox/[threadId]/quick-reply-actions.ts"]) {
      const t = read(f);
      expect(t, f).not.toMatch(/field\(formData, "(sender|fromName|from|alias|signature|senderAddress|senderName)"\)/);
      expect(t, f).not.toMatch(/formData\.get\("(sender|fromName|from|alias|signature)"\)/);
    }
    // Quick replies stay "Me" (owner Q5 a): the template click posts no sender choice.
    expect(read("src/app/(app)/inbox/[threadId]/quick-reply-actions.ts")).not.toContain("sendAs");
    expect(read("src/app/(app)/settings/actions.ts")).not.toContain("approvals/");
  });
});
