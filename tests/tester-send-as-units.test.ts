import { describe, expect, it, vi } from "vitest";
import "./setup-env";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emailSendPayload } from "@/lib/approvals/payload";
import { displayNameOk, parseAssistantInput } from "@/lib/assistant/identity";
import { assertHeaderBlock, buildMessage, ComposeError, fromHeader } from "@/lib/gmail/compose";

// Send-as-assistant (tester, round 1), no database:
// - a seeded fuzz of the From display name: every name either passes displayNameOk and gives one
//   well-formed From line that decodes back to the name, or throws ComposeError("from_name");
//   the payload schema agrees with the predicate;
// - long alias + long non-ASCII name: header lines stay within RFC 5322's 998 limit;
// - plan §4.1 "a value made only of invisible characters is empty" for default-ignorable letters;
// - import rules the existing static tests don't cover (lib/ai must not reach the alias check or
//   the assistant service; the live check is wired only where planned), with positive controls;
// - no-JS form renders: the radio's defaults; quick-reply templates stay "Me" (owner Q5 a).

vi.mock("@/lib/session", () => ({ requireUser: async () => null, currentUser: async () => null }));
vi.mock("next/navigation", () => ({ notFound: () => undefined, redirect: () => undefined }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const cp = (...c: number[]) => String.fromCodePoint(...c);
const ALIAS = "sam@example.com";

/** A small deterministic PRNG (mulberry32), so a failure is reproducible from the seed. */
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

const POOL = [
  ..."SamAlexZoe josé",
  ".", "'", "-", " ", " ",
  '"', "\\", "<", ">", ",", ";", ":", "@", "(", ")", "=", "?", "_", "\t", "\r", "\n", "\r\n",
  cp(0), cp(0x1b), cp(0x7f), cp(0x85), cp(0x9b), cp(0xa0), cp(0x2028), cp(0x200b), cp(0x200e), cp(0x202e), cp(0x2066), cp(0xfeff), cp(0xad),
  cp(0xe9), cp(0x301), cp(0x20e3), cp(0x5d0), cp(0x627), cp(0x674e), cp(0x1d49c), cp(0x1f600), cp(0xd800), cp(0xdc00), cp(0x130), cp(0x212a),
  "=?UTF-8?B?", "?=", "Bcc: x@example.net",
];

function unfoldFrom(line: string): { display: string; address: string } {
  const unfolded = line.replace(/\r\n /g, " ");
  const m = /^From: (.*) <([^<>]+)>$/.exec(unfolded);
  if (!m) throw new Error(`unexpected From: ${JSON.stringify(line)}`);
  const display = m[1]!;
  if (display.startsWith('"')) {
    expect(display.endsWith('"')).toBe(true);
    return { display: display.slice(1, -1).replace(/\\(.)/g, "$1"), address: m[2]! };
  }
  const words = display.split(" ");
  const bytes: Buffer[] = [];
  for (const w of words) {
    const e = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(w);
    expect(e, `encoded word ${w}`).not.toBeNull();
    bytes.push(Buffer.from(e![1]!, "base64"));
  }
  return { display: Buffer.concat(bytes).toString("utf8"), address: m[2]! };
}

describe("tester: From display name fuzz (AC10)", () => {
  it("40,000 seeded names: valid ones give one well-formed From line that decodes back; the rest throw from_name; the payload schema agrees", () => {
    const r = rng(20261204);
    let valid = 0;
    let invalid = 0;
    const base = { to: ["a@example.org"], cc: [], subject: "s", bodyText: "b", quote: null, threading: null, replyToNotice: false };
    for (let i = 0; i < 40_000; i++) {
      const len = 1 + Math.floor(r() * 12);
      let name = "";
      for (let k = 0; k < len; k++) name += POOL[Math.floor(r() * POOL.length)]!;
      if (r() < 0.5) name = name.trim();
      const ok = displayNameOk(name);
      expect(emailSendPayload.safeParse({ ...base, sender: { as: "assistant", address: ALIAS, name } }).success, JSON.stringify(name)).toBe(ok);
      if (!ok) {
        invalid += 1;
        let code: string | null = null;
        try {
          fromHeader(ALIAS, name);
        } catch (e) {
          code = e instanceof ComposeError ? e.code : "other";
        }
        expect(code, JSON.stringify(name)).toBe("from_name");
        continue;
      }
      valid += 1;
      const line = fromHeader(ALIAS, name);
      assertHeaderBlock(line);
      expect(line.split("\r\n").every((l, idx) => idx === 0 || l.startsWith(" "))).toBe(true);
      const { display, address } = unfoldFrom(line);
      expect(address).toBe(ALIAS);
      expect(display, JSON.stringify(name)).toBe(name);
      // No header-breaking characters survive anywhere in the line.
      expect(/[\x00-\x08\x0a-\x1f\x7f]/.test(line.replace(/\r\n /g, ""))).toBe(false);
    }
    // Both branches were exercised in volume.
    expect(valid).toBeGreaterThan(1_000);
    expect(invalid).toBeGreaterThan(10_000);
  });

  it("a hostile name never changes the rest of the message: whole-message header block, exactly one From line", () => {
    const msg = (fromName: string | null) =>
      buildMessage({ from: ALIAS, fromName, to: ["alice@example.org"], cc: [], subject: "Hi", bodyText: "x", messageId: "<m1@alex.example.com>", inReplyTo: null, references: [], date: new Date(Date.UTC(2026, 11, 4)) });
    for (const bad of ['Sam"\r\nBcc: x@example.net', "Sam\r\n\r\nInjected body", `Sam${cp(0x85)}Bcc: x`, `Sam${cp(0x2028)}x`, "Sam <ceo@example.com>", '"Sam"', "=?UTF-8?B?QWxpY2U=?="]) {
      expect(() => msg(bad), JSON.stringify(bad)).toThrowError(ComposeError);
    }
    for (const good of ["Sam", "José María", cp(0x674e).repeat(40), cp(0x1d49c).repeat(20), "O'Neil-Smith Jr."]) {
      const m = msg(good);
      const head = m.slice(0, m.indexOf("\r\n\r\n"));
      assertHeaderBlock(head);
      expect(head.split("\r\n").filter((l) => /^from:/i.test(l))).toHaveLength(1);
      expect(head.split("\r\n").filter((l) => /^bcc:/i.test(l))).toHaveLength(0);
    }
  });

  it("the longest alias with the longest non-ASCII name stays within the 998-character line limit", () => {
    const alias = `${"a".repeat(64)}@${"b".repeat(60)}.${"c".repeat(60)}.example.com`;
    expect(alias.length).toBeLessThanOrEqual(254);
    for (const name of [cp(0x1d49c).repeat(20), cp(0xe9).repeat(40), "A".repeat(40)]) {
      const line = fromHeader(alias, name);
      assertHeaderBlock(line);
      for (const l of line.split("\r\n")) expect(l.length).toBeLessThanOrEqual(998);
    }
  });
});

describe("tester: identity fields (plan §4.1)", () => {
  const base = { aliasAddress: ALIAS, displayName: "Sam", title: "Executive Assistant", company: "Example Co", website: "example.com", ownerReference: "Ms Example" };

  it("a name or title made only of default-ignorable (invisible) letters is empty, as for any other invisible-only value", () => {
    // Hangul fillers are General_Category Lo (so NAME_RE's \p{L} admits them) and Default_Ignorable_Code_Point.
    for (const blank of [cp(0x3164), cp(0x115f), cp(0xffa0), cp(0x3164, 0x3164)]) {
      const name = parseAssistantInput({ ...base, displayName: blank });
      expect(name.ok ? "accepted" : name.error, `name U+${blank.codePointAt(0)!.toString(16)}`).toBe("assistant_name_empty");
      const title = parseAssistantInput({ ...base, title: blank });
      expect(title.ok ? "accepted" : title.error, `title U+${blank.codePointAt(0)!.toString(16)}`).toBe("assistant_title_empty");
    }
  });

  it("website: hostile forms are refused; the accepted ones are http(s) with a dotted LDH host", () => {
    const refused = [
      "javascript:alert(1)//example.com", "data:text/html,x", "mailto:x@example.com", "ftp://example.com", "//example.com", "https:/example.com", "https:example.com",
      "https:///example.com", "https://user@example.com", "https://user:pw@example.com", "https://example.com:443", "https://example.com:", "example.com:8080",
      "https://example.com?x=1", "https://example.com#top", "https://example.com/a b", `https://example.com/${cp(0x202e)}`, `https://ex${cp(0x430)}mple.com`,
      "https://localhost", "https://1.2.3.4", "https://[::1]", "https://example.com.", "https://exa_mple.com", "https://-x.example.com",
      "https://example.com\\@evil.example", "https://evil.example%2F@example.com", "<https://example.com>", `https://example.com/${"a".repeat(190)}`,
    ];
    for (const w of refused) {
      const r = parseAssistantInput({ ...base, website: w });
      expect(r.ok, w).toBe(false);
      if (!r.ok) expect(r.error.startsWith("assistant_website_"), w).toBe(true);
    }
    for (const w of ["example.com", "https://example.com", "http://example.com/team", "https://www.example.co.uk/a/b", "https://xn--80ak6aa92e.com"]) {
      expect(parseAssistantInput({ ...base, website: w }).ok, w).toBe(true);
    }
  });
});

const SRC = path.resolve(import.meta.dirname, "..", "src");
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}
const strip = (t: string) => t.replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const sources = files(SRC).map((f) => ({ file: path.relative(SRC, f).replace(/\\/g, "/"), text: strip(readFileSync(f, "utf8")) }));

/** Every module specifier a file loads at runtime: value imports, side-effect imports, re-exports and dynamic imports (type-only imports excluded). */
function runtimeSpecifiers(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:^|\n)\s*import\s+(type\s+)?([^;]*?)\s*from\s*["']([^"']+)["']/g)) if (!m[1]) out.push(m[3]!);
  for (const m of text.matchAll(/(?:^|\n)\s*import\s*["']([^"']+)["']/g)) out.push(m[1]!);
  for (const m of text.matchAll(/(?:^|\n)\s*export\s+(?!type\b)[^;]*?\s+from\s*["']([^"']+)["']/g)) out.push(m[1]!);
  for (const m of text.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]!);
  return out;
}
const reaches = (spec: string, target: string) => spec === `@/lib/${target}` || spec.endsWith(`/${target}`) || (target.startsWith("assistant/") && spec === `./${target.slice("assistant/".length)}`);

function aiProblems(list: { file: string; text: string }[]): string[] {
  const out: string[] = [];
  for (const s of list.filter((x) => x.file.startsWith("lib/ai/") || x.file.startsWith("lib/ai-ledger/"))) {
    for (const spec of runtimeSpecifiers(s.text)) {
      if (reaches(spec, "assistant/check") || reaches(spec, "assistant/service") || /(^|\/)gmail\//.test(spec)) out.push(`${s.file}: ${spec}`);
    }
  }
  return out;
}
function checkImporters(list: { file: string; text: string }[]): string[] {
  return list
    .filter((s) => s.file !== "lib/assistant/check.ts" && runtimeSpecifiers(s.text).some((spec) => reaches(spec, "assistant/check") || (s.file.startsWith("lib/assistant/") && spec === "./check")))
    .map((s) => s.file)
    .sort();
}

describe("tester: import rules for the alias check (AC2, AC11)", () => {
  it("lib/ai never loads the alias check, the assistant service or any gmail module; only store/identity", () => {
    expect(aiProblems(sources)).toEqual([]);
  });

  it("the live alias check is loaded only by the executor wiring and the Settings actions", () => {
    expect(checkImporters(sources)).toEqual(["app/(app)/settings/actions.ts", "lib/approvals/runtime.ts"]);
  });

  it("positive controls: each mutant fails the rules", () => {
    const draft = sources.find((s) => s.file === "lib/ai/draft.ts")!;
    const anchor = 'import { assistantFor } from "@/lib/assistant/store";';
    expect(draft.text.includes(anchor)).toBe(true);
    const withDraft = (text: string) => aiProblems([...sources.filter((s) => s.file !== draft.file), { file: draft.file, text }]);
    for (const [name, text] of Object.entries({
      "static check import": draft.text.replace(anchor, `${anchor}\nimport { liveAliasCheck } from "@/lib/assistant/check";`),
      "relative check import": draft.text.replace(anchor, `${anchor}\nimport { checkAlias } from "../assistant/check";`),
      "service import": draft.text.replace(anchor, `${anchor}\nimport { recordAliasCheck } from "@/lib/assistant/service";`),
      "dynamic check import": draft.text.replace(anchor, `${anchor}\nconst lazy = () => import("@/lib/assistant/check");`),
      "re-export": `${draft.text}\nexport { liveAliasCheck } from "@/lib/assistant/check";`,
      "gmail runtime": draft.text.replace(anchor, `${anchor}\nimport { gmailClientFor } from "@/lib/gmail/runtime";`),
    })) {
      expect(text, name).not.toBe(draft.text);
      expect(withDraft(text).length, name).toBeGreaterThan(0);
    }
    // Type-only imports are fine (no runtime path).
    expect(withDraft(draft.text.replace(anchor, `${anchor}\nimport type { AliasCheck } from "@/lib/assistant/check";`))).toEqual([]);
    // A new importer of the check elsewhere is caught too.
    const page = { file: "app/(app)/queue/page.tsx", text: 'import { liveAliasCheck } from "@/lib/assistant/check";\n' };
    expect(checkImporters([...sources, page])).toContain("app/(app)/queue/page.tsx");
  });

  it("lib/assistant/** (reached from the Settings Server Actions) never loads the approval service, executor, wiring or the Gmail send", () => {
    const bad = (list: { file: string; text: string }[]) =>
      list
        .filter((s) => s.file.startsWith("lib/assistant/"))
        .flatMap((s) => runtimeSpecifiers(s.text).filter((spec) => /approvals\/(service|execute|runtime|reconcile)$|gmail\/send$/.test(spec)).map((spec) => `${s.file}: ${spec}`));
    expect(bad(sources)).toEqual([]);
    const svc = sources.find((s) => s.file === "lib/assistant/service.ts")!;
    const anchor = 'import { audit } from "@/lib/audit";';
    expect(svc.text.includes(anchor)).toBe(true);
    for (const mutant of [
      `${anchor}\nimport { approveAndSend } from "@/lib/approvals/execute";`,
      `${anchor}\nimport { approvalExecutorDeps } from "@/lib/approvals/runtime";`,
      `${anchor}\nimport { approveItem } from "@/lib/approvals/service";`,
      `${anchor}\nconst lazy = () => import("@/lib/gmail/send");`,
    ]) {
      const text = svc.text.replace(anchor, mutant);
      expect(bad([...sources.filter((s) => s.file !== svc.file), { file: svc.file, text }]).length, mutant).toBeGreaterThan(0);
    }
  });

  it("the check reads Gmail only through getSendAs (no fetch or googleRequest of its own)", () => {
    const check = sources.find((s) => s.file === "lib/assistant/check.ts")!.text;
    expect(check).not.toMatch(/fetch\(|googleRequest|googleapis|method:/);
    expect([...check.matchAll(/\.getSendAs\(/g)]).toHaveLength(1);
  });
});

describe("tester: no-JS renders of the Send-as choice", () => {
  const assistant = { name: "Sam", address: ALIAS, signatureText: "Sam\nExecutive Assistant, Example Co\nexample.com" };
  const radios = (html: string) => [...html.matchAll(/<input[^>]*name="sendAs"[^>]*>/g)].map((m) => m[0]);

  it("reply form: Me is checked by default, the assistant isn't; no radio without an available assistant", async () => {
    const { ReplyFormFields } = await import("@/app/(app)/inbox/[threadId]/reply-form-fields");
    const props = {
      threadId: "00000000-0000-4000-8000-000000000001",
      parentMessageId: "00000000-0000-4000-8000-000000000002",
      mode: "reply" as const,
      account: { email: "work@example.com", label: "business" as const },
      defaults: { to: ["alice@example.org"], cc: [], subject: "Re: x", unreadable: 0, hasQuote: false },
      signature: { state: "set" as const, text: "Owner Sig" },
    };
    const withA = radios(renderToStaticMarkup(createElement(ReplyFormFields, { ...props, assistant } as never)));
    expect(withA).toHaveLength(2);
    expect(withA.find((r) => r.includes('value="me"'))).toContain("checked");
    expect(withA.find((r) => r.includes('value="assistant"'))).not.toContain("checked");
    expect(radios(renderToStaticMarkup(createElement(ReplyFormFields, { ...props, assistant: null } as never)))).toEqual([]);
  });

  it("compose: before an account is picked there is no Send-as radio (it appears only with JavaScript after picking)", async () => {
    const { ComposeForm } = await import("@/app/(app)/compose/compose-form");
    const html = renderToStaticMarkup(createElement(ComposeForm, { accounts: [{ id: "a1", email: "work@example.com", label: "business", active: true, assistant }] } as never));
    expect(radios(html)).toEqual([]);
  });

  it("AI draft and suggest forms: Me checked by default", async () => {
    const { AiPanel } = await import("@/app/(app)/inbox/[threadId]/ai-panel");
    const html = renderToStaticMarkup(createElement(AiPanel, { threadId: "00000000-0000-4000-8000-000000000001", configured: true, draftCapped: false, triage: null, ownerAddress: "work@example.com", assistant } as never));
    const r = radios(html);
    expect(r).toHaveLength(2);
    expect(r.find((x) => x.includes('value="me"'))).toContain("checked");
  });

  it("quick-reply templates post no sendAs (owner Q5 a)", () => {
    for (const f of ["app/(app)/inbox/[threadId]/quick-replies.tsx", "app/(app)/inbox/[threadId]/quick-reply-actions.ts"]) {
      expect(sources.find((s) => s.file === f)!.text, f).not.toMatch(/sendAs|SendAsRadio/);
    }
  });
});
