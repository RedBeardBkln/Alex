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

  // inbox-dismiss-archive (plan §10.3): nor the owner's Archive path (the Gmail label change and its orchestrator).
  it("no AI code calls Gmail send or any Gmail API", () => {
    for (const s of ai) expect(s.text, s.file).not.toMatch(/messages\/send|gmail\/send|sendRawMessage|gmail\.googleapis\.com|gmail\/client|gmail\/archive|inbox\/archive|modifyInboxLabel|archiveThread|unarchiveThread/);
  });

  it("only proposeAiReply creates source:ai items", () => {
    const svc = sources.find((s) => s.file === "lib/approvals/service.ts")!.text;
    const at = svc.indexOf("export async function proposeAiReply");
    expect(at).toBeGreaterThan(0);
    const body = svc.slice(at, svc.indexOf("\nexport ", at + 10));
    // QR1 (plan A.7 step 9) tightened this to `"ai", "ai_draft"`; QR2 (plan B.9, deliberate): the origin
    // is a parameter limited to the two AI origins, defaulting to the Opus draft's.
    expect(body).toMatch(/proposeReply\([\s\S]*"ai",\s*origin,?\s*\)/);
    expect(body).toMatch(/origin: "ai_draft" \| "ai_suggestion" = "ai_draft",/);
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

describe("suggested replies (QR2, plan B.9): the AI suggestion origin and actions", () => {
  const svc = sources.find((s) => s.file === "lib/approvals/service.ts")!.text;
  const bodyOf = (text: string, fn: string) => {
    const at = text.indexOf(`export async function ${fn}(`);
    expect(at, fn).toBeGreaterThan(-1);
    return text.slice(at, text.indexOf("\nexport ", at + 10));
  };
  /** Call sites of proposeAiReply( in a file, not counting its own definition. */
  const aiReplyCalls = (text: string) => [...text.matchAll(/\bproposeAiReply\(/g)].filter((m) => !/function\s+$/.test(text.slice(Math.max(0, m.index - 20), m.index)));

  it("proposeAiReply is called only by lib/ai/draft.ts (default origin) and by proposeSuggestedReply (ai_suggestion)", () => {
    expect(sources.filter((s) => aiReplyCalls(s.text).length > 0).map((s) => s.file).sort()).toEqual(["lib/ai/draft.ts", "lib/approvals/service.ts"]);
    const draft = sources.find((s) => s.file === "lib/ai/draft.ts")!.text;
    expect(callArgCounts(draft, "proposeAiReply")).toEqual([2]);
    expect(aiReplyCalls(svc)).toHaveLength(1);
    const body = bodyOf(svc, "proposeSuggestedReply");
    expect(aiReplyCalls(body)).toHaveLength(1);
    expect(body).toMatch(/proposeAiReply\([\s\S]*,\s*"ai_suggestion",?\s*\)/);
    expect(body).toMatch(/mode: "reply"/);
    expect(body).toMatch(/body: text\b/);
  });

  it('the literal "ai_suggestion" appears in src only in the schema, service.ts and the labels helper', () => {
    const hits = sources.filter((s) => /["'`]ai_suggestion["'`]/.test(s.text)).map((s) => s.file).sort();
    expect(hits).toEqual(["db/schema.ts", "lib/approvals/item-labels.ts", "lib/approvals/service.ts"]);
  });

  it("src/lib/ai/suggest.ts proposes nothing and names no approve-side function", () => {
    const s = sources.find((x) => x.file === "lib/ai/suggest.ts")!.text;
    expect(s).not.toMatch(/\b(proposeAiReply|proposeReply|proposeSuggestedReply|approveItem|claimItem|approveAndSend|executeClaimed|recordOutcome|editItem)\b/);
  });

  const guardProblems = (text: string) => {
    const exported = [...text.matchAll(/export async function (\w+)\([^)]*\)[^{]*\{\n\s*([^\n]+)/g)];
    const problems = exported.filter((e) => e[2]!.trim() !== "const user = await requireActionUser();").map((e) => e[1]!);
    if (exported.length === 0) problems.push("no exported action");
    if (/export\s+(const|let|var|default|\{|function)/.test(text)) problems.push("non-async-function export");
    return problems;
  };

  it("every exported function in ai-actions.ts starts with the guard (with positive controls)", () => {
    const file = sources.find((s) => s.file === "app/(app)/inbox/[threadId]/ai-actions.ts")!.text;
    expect([...file.matchAll(/export async function (\w+)\(/g)].map((m) => m[1]).sort()).toEqual(["draftReplyAction", "suggestRepliesAction", "triageThreadAction"]);
    expect(guardProblems(file)).toEqual([]);
    const guard = "const user = await requireActionUser();";
    const last = file.lastIndexOf(guard);
    const mutants = {
      "guard not first": file.slice(0, last) + 'const pre = formData.get("x");\n  ' + file.slice(last),
      "guard removed": file.slice(0, last) + 'const user = { id: "x" };' + file.slice(last + guard.length),
      "a non-async export": `${file}\nexport function x() {}\n`,
    };
    for (const [name, text] of Object.entries(mutants)) {
      expect(text, name).not.toBe(file);
      expect(guardProblems(text).length, name).toBeGreaterThan(0);
    }
  });
});
