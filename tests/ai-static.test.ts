import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Phase 2c AC2 and AC10 (static half): the SDK is imported in one file, and AI code can only
// propose (proposeAiReply); it never reaches approve, claim, execute or the Gmail send.

const SRC = path.resolve(import.meta.dirname, "..", "src");
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}
const code = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const sources = files(SRC).map((f) => ({ file: path.relative(SRC, f).replace(/\\/g, "/"), text: code(readFileSync(f, "utf8")) }));
const ai = sources.filter((s) => s.file.startsWith("lib/ai/"));

describe("AI code can only propose (AC2)", () => {
  it("the Anthropic SDK is imported only in src/lib/ai/providers/anthropic.ts", () => {
    expect(sources.filter((s) => /from\s+["']@anthropic-ai\/sdk|import\(\s*["']@anthropic-ai\/sdk/.test(s.text)).map((s) => s.file)).toEqual(["lib/ai/providers/anthropic.ts"]);
  });

  it("src/lib/ai/** imports nothing from approvals/execute, and never uses approve, claim, execute or proposeReply directly", () => {
    expect(ai.length).toBeGreaterThan(5);
    for (const s of ai) {
      expect(s.text, s.file).not.toMatch(/approvals\/execute|approvals\/runtime|approvals\/reconcile/);
      expect(s.text, s.file).not.toMatch(/\b(approveItem|claimItem|approveAndSend|executeClaimed|recordOutcome|proposeReply)\b/);
    }
    expect(ai.filter((s) => /\bproposeAiReply\(/.test(s.text)).map((s) => s.file)).toEqual(["lib/ai/draft.ts"]);
  });

  it("no AI code calls Gmail send or any Gmail API", () => {
    for (const s of ai) expect(s.text, s.file).not.toMatch(/messages\/send|gmail\/send|sendRawMessage|gmail\.googleapis\.com|gmail\/client/);
  });

  it("only proposeAiReply creates source:ai items", () => {
    const svc = sources.find((s) => s.file === "lib/approvals/service.ts")!.text;
    const at = svc.indexOf("export async function proposeAiReply");
    expect(at).toBeGreaterThan(0);
    const body = svc.slice(at, svc.indexOf("\nexport ", at + 10));
    // QR1 (plan A.7 step 9): deliberately tightened; the Opus draft is stored with origin ai_draft.
    expect(body).toMatch(/proposeReply\([\s\S]*"ai",\s*"ai_draft",?\s*\)/);
    expect(body).toMatch(/replyFormDefaults\(ctx, input\.mode\)/);
    const elsewhere = sources.filter((s) => s.file !== "lib/approvals/service.ts" && /source:\s*"ai"|,\s*"ai"\s*\)/.test(s.text) && !s.file.startsWith("app/"));
    expect(elsewhere.map((s) => s.file)).toEqual([]);
  });
});

/** Top-level argument count of each `name(` call in `text` (balanced brackets; fine for these call sites). */
function callArgCounts(text: string, name: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(new RegExp(`\\b${name}\\(`, "g"))) {
    let depth = 0;
    let args = 1;
    let empty = true;
    for (let i = m.index + m[0].length; i < text.length; i++) {
      const c = text[i]!;
      if (c === "(" || c === "{" || c === "[") depth++;
      else if (c === ")" || c === "}" || c === "]") {
        if (depth === 0) break;
        depth--;
      } else if (c === "," && depth === 0 && !text.slice(i + 1).trimStart().startsWith(")")) args++;
      if (c.trim() !== "") empty = false;
    }
    out.push(empty ? 0 : args);
  }
  return out;
}

describe("quick replies (QR1, plan A.7 step 9): origin is chosen by code, never by a Server Action", () => {
  const svc = sources.find((s) => s.file === "lib/approvals/service.ts")!.text;
  const passesTemplate = (t: string) => [...t.matchAll(/,\s*"template",?\s*\)/g)].length;

  it('the literal "template" origin is passed to proposeReply only in proposeTemplateReply', () => {
    expect(sources.filter((s) => passesTemplate(s.text) > 0).map((s) => s.file)).toEqual(["lib/approvals/service.ts"]);
    expect(passesTemplate(svc)).toBe(1);
    const at = svc.indexOf("export async function proposeTemplateReply");
    expect(at).toBeGreaterThan(0);
    const body = svc.slice(at, svc.indexOf("\nexport ", at + 10));
    expect(passesTemplate(body)).toBe(1);
    expect(body).toMatch(/proposeReply\([\s\S]*"owner",\s*"template",?\s*\)/);
    expect(body).toMatch(/replyFormDefaults\(ctx, "reply"\)/);
    expect(body).toMatch(/bodyText: template\.body,/);
  });

  it("no file under src/app passes a third or fourth argument to proposeReply", () => {
    const app = sources.filter((s) => s.file.startsWith("app/") && /\bproposeReply\(/.test(s.text));
    expect(app.length).toBeGreaterThan(0);
    for (const s of app) for (const n of callArgCounts(s.text, "proposeReply")) expect(n, s.file).toBeLessThanOrEqual(2);
  });

  it("the argument counter counts what it should (self-check)", () => {
    expect(callArgCounts("proposeReply(db(), { a: 1, b: [2, 3] })", "proposeReply")).toEqual([2]);
    expect(callArgCounts('proposeReply(db(), { a: 1 }, "owner", "template",\n)', "proposeReply")).toEqual([4]);
    expect(callArgCounts("proposeReply(x, y,)", "proposeReply")).toEqual([2]);
  });

  it("no file under src/app names an AI origin or reads an origin field from a form", () => {
    for (const s of sources.filter((x) => x.file.startsWith("app/"))) {
      expect(s.text, s.file).not.toMatch(/"(ai_draft|ai_suggestion)"/);
      expect(s.text, s.file).not.toMatch(/formData\.get\(\s*"origin"|field\(formData, "origin"\)/);
    }
  });
});
