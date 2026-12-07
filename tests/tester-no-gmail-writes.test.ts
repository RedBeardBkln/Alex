import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Tester-added static guard for AC 14 and AC 15: no Gmail write endpoints anywhere in src/, POSTs to
 * Gmail only for watch and stop, and a single attachments call site behind the body-part predicate.
 */

const SRC = path.resolve(import.meta.dirname, "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

const sources = files(SRC).map((f) => ({ file: path.relative(SRC, f).replace(/\\/g, "/"), text: readFileSync(f, "utf8").replace(/\r\n/g, "\n") })); // CRLF checkouts too (phase-2-followups-1 round 2, O3)

/** Source without line and block comments, so documentation mentioning forbidden calls doesn't count. */
const code = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/** Import specifiers of a module (value and type imports separately). */
function imports(text: string): { value: string[]; type: string[] } {
  const value: string[] = [];
  const type: string[] = [];
  for (const m of code(text).matchAll(/import\s+(type\s+)?[^;]*?from\s+["']([^"']+)["']/g)) (m[1] ? type : value).push(m[2]!);
  return { value, type };
}
const callers = (re: RegExp) => sources.filter((s) => re.test(code(s.text))).map((s) => s.file).sort();

describe("Phase 2b: exactly one Gmail send path, behind the approval executor", () => {
  it("messages/send appears only in lib/gmail/send.ts, once, and nothing else builds a send URL", () => {
    expect(callers(/messages\/send/i)).toEqual(["lib/gmail/send.ts"]);
    const send = code(sources.find((s) => s.file === "lib/gmail/send.ts")!.text);
    expect(send.match(/messages\/send/g)).toHaveLength(1);
    // No other spelling of a send endpoint ("/send", "send" as a URL segment, users.messages.send, drafts.send).
    const other = sources.filter((s) => s.file !== "lib/gmail/send.ts" && /["'`/]send["'`/?]|messages\.send|drafts\.send/.test(code(s.text).replace(/from\s+["'][^"']+["']/g, "")));
    expect(other.map((s) => s.file)).toEqual([]);
  });

  it("send.ts is value-imported only by approvals/runtime.ts; sendRawMessage is called only there; the wiring is used only by approveItemAction", () => {
    const valueImporters = sources.filter((s) => imports(s.text).value.some((p) => /gmail\/send$|\.\/send$/.test(p))).map((s) => s.file);
    expect(valueImporters).toEqual(["lib/approvals/runtime.ts"]);
    const typeImporters = sources.filter((s) => imports(s.text).type.some((p) => /gmail\/send$|\.\/send$/.test(p))).map((s) => s.file);
    expect(typeImporters).toEqual(["lib/approvals/execute.ts"]);
    expect(callers(/sendRawMessage\(/)).toEqual(["lib/approvals/runtime.ts", "lib/gmail/send.ts"]);
    expect(callers(/approvalExecutorDeps\(/)).toEqual(["app/(app)/queue/actions.ts", "lib/approvals/runtime.ts"]);
    expect(callers(/approveAndSend\(/)).toEqual(["app/(app)/queue/actions.ts", "lib/approvals/execute.ts"]);
    expect(callers(/executeClaimed\(/)).toEqual(["lib/approvals/execute.ts"]);
    // In actions.ts the executor wiring and approveAndSend appear once each, inside approveItemAction.
    const actions = code(sources.find((s) => s.file === "app/(app)/queue/actions.ts")!.text);
    expect(actions.match(/approveAndSend\(/g)).toHaveLength(1);
    expect(actions.match(/approvalExecutorDeps\(/g)).toHaveLength(1);
    const fn = actions.slice(actions.indexOf("export async function approveItemAction"));
    expect(fn.slice(0, fn.indexOf("\n}\n")).includes("approveAndSend(approvalExecutorDeps()")).toBe(true);
    // In execute.ts: executeClaimed is called once, right after a successful claimItem.
    const exec = code(sources.find((s) => s.file === "lib/approvals/execute.ts")!.text);
    expect(exec.match(/executeClaimed\(deps,/g)).toHaveLength(1);
    expect(exec).toMatch(/const claim = await claimItem\([^)]*\);\s*if \(!claim\) return \{ kind: "not_claimed" \};\s*const outcome = await executeClaimed\(deps, input\.itemId, claim\.executionId\);/);
    // No API route or cron reaches the executor (the cron only reconciles, read-only).
    const routes = sources.filter((s) => /^app\/api\//.test(s.file));
    for (const r of routes) expect(code(r.text), r.file).not.toMatch(/approvals\/(execute|runtime)["'][\s\S]*approvalExecutorDeps|approveAndSend|executeClaimed|sendRawMessage/);
  });

  it("every queue Server Action checks the session and the Origin before doing anything else", () => {
    const actions = code(sources.find((s) => s.file === "app/(app)/queue/actions.ts")!.text);
    const exported = [...actions.matchAll(/export async function (\w+)\(formData: FormData\) \{\n\s*([^\n]+)/g)].map((m) => [m[1], m[2]!.trim()]);
    expect(exported.map(([n]) => n).sort()).toEqual(
      ["approveItemAction", "cancelItemAction", "editItemAction", "markNotSentAction", "proposeReplyAction", "recheckItemAction", "rejectItemAction"],
    );
    for (const [name, first] of exported) expect(first, name).toMatch(/^(const user = await guard\(\);|await simpleAction\()/);
    expect(actions).toMatch(/async function simpleAction\([^)]*\)[^{]*\{\n\s*const user = await guard\(\);/);
    expect(actions).toMatch(/async function guard\(\) \{\n\s*const user = await requireUser\(\);\n\s*if \(!isAllowedOrigin\(\(await headers\(\)\)\.get\("origin"\), env\(\)\.APP_URL\)\) throw new ForbiddenOriginError\(\);/);
    // QR1 (tester, quick-replies round 1): narrowed from "no other Server Action module mentions
    // approvals/" to the rule's intent, see serverActionApprovalProblems below.
    expect(serverActionApprovalProblems(sources)).toEqual([]);
  });

  it("QR1: the narrowed Server Action rule still fails on approve/claim/execute/send reachability (positive controls)", () => {
    const qr = sources.find((s) => s.file === QR_ACTIONS)!;
    expect(qr, "quick-reply-actions.ts exists").toBeTruthy();
    // QR2 (plan B.7, deliberate): the import gains proposeSuggestedReply; the mutants below use it.
    const imp = 'import { proposeSuggestedReply, proposeTemplateReply, threadIsOwn } from "@/lib/approvals/service";';
    expect(qr.text.includes(imp)).toBe(true);
    const withText = (text: string) => serverActionApprovalProblems([...sources.filter((s) => s.file !== QR_ACTIONS), { file: QR_ACTIONS, text }]);
    const mutants: Record<string, string> = {
      "approveItem added to the import": qr.text.replace(imp, 'import { approveItem, proposeSuggestedReply, proposeTemplateReply, threadIsOwn } from "@/lib/approvals/service";'),
      "claimItem aliased to an allowed-looking name": qr.text.replace(imp, 'import { claimItem as proposeX, proposeSuggestedReply, proposeTemplateReply, threadIsOwn } from "@/lib/approvals/service";'),
      "type-only import of recordOutcome": qr.text.replace(imp, `${imp}\nimport type { recordOutcome } from "@/lib/approvals/service";`),
      "namespace import of service": qr.text.replace(imp, `${imp}\nimport * as svc from "@/lib/approvals/service";`),
      "static import of approvals/execute": qr.text.replace(imp, `${imp}\nimport { approveAndSend } from "@/lib/approvals/execute";`),
      "static import of approvals/runtime": qr.text.replace(imp, `${imp}\nimport { approvalExecutorDeps } from "@/lib/approvals/runtime";`),
      "dynamic import of approvals/execute": qr.text.replace("const result = await", 'await import("@/lib/approvals/execute");\n  const result = await'),
      "re-export of approveItem": `${qr.text}\nexport { approveItem } from "@/lib/approvals/service";`,
      "relative import of the executor": qr.text.replace(imp, `${imp}\nimport { executeClaimed } from "../../../../lib/approvals/execute";`),
      "gmail/send imported": qr.text.replace(imp, `${imp}\nimport { sendRawMessage } from "@/lib/gmail/send";`),
      "editItem called by name": qr.text.replace("const result = await", "void editItem;\n  const result = await"),
      "guard not first": qr.text.replace("const user = await requireActionUser();", "const pre = formData.get(\"x\");\n  const user = await requireActionUser();"),
      "guard removed": qr.text.replace("const user = await requireActionUser();", "const user = { id: \"x\" };"),
      // QR2 (plan B.7): the suggestion click's guard, moved or removed (the last occurrence in the file).
      "proposeSuggestedReplyAction guard not first": replaceLast(qr.text, "const user = await requireActionUser();", "const pre = formData.get(\"x\");\n  const user = await requireActionUser();"),
      "proposeSuggestedReplyAction guard removed": replaceLast(qr.text, "const user = await requireActionUser();", "const user = { id: \"x\" };"),
    };
    for (const [name, text] of Object.entries(mutants)) {
      expect(text, `${name}: mutant differs`).not.toBe(qr.text);
      expect(withText(text).length, name).toBeGreaterThan(0);
    }
    // A brand-new Server Action module that imports an approve function fails too.
    const extra = { file: "app/(app)/other/actions.ts", text: '"use server";\nimport { approveItem } from "@/lib/approvals/service";\nexport async function x(formData: FormData) {\n  const user = await requireActionUser();\n}\n' };
    expect(serverActionApprovalProblems([...sources, extra]).length).toBeGreaterThan(0);
    // And the propose-side functions must not reach approve/claim/execute/send themselves.
    const svc = sources.find((s) => s.file === "lib/approvals/service.ts")!;
    const bad = svc.text.replace("  const d = replyFormDefaults(ctx, \"reply\");\n  return proposeReply(", "  const d = replyFormDefaults(ctx, \"reply\");\n  await claimItem(ex, input.userId, \"x\");\n  return proposeReply(");
    expect(bad).not.toBe(svc.text);
    expect(serverActionApprovalProblems([...sources.filter((s) => s.file !== svc.file), { file: svc.file, text: bad }]).length).toBeGreaterThan(0);
    // QR2 (plan B.7): proposeSuggestedReply calling claimItem, and proposeAiReply calling approveItem, fail too.
    const svcMutants: Record<string, string> = {
      "proposeSuggestedReply calls claimItem": svc.text.replace(
        "  if (ctx.parent.id !== set.parentMessageId) return",
        "  await claimItem(ex, input.userId, \"x\");\n  if (ctx.parent.id !== set.parentMessageId) return",
      ),
      "proposeAiReply calls approveItem": svc.text.replace(
        "  const d = replyFormDefaults(ctx, input.mode);\n  return proposeReply(",
        "  const d = replyFormDefaults(ctx, input.mode);\n  void approveItem;\n  return proposeReply(",
      ),
    };
    for (const [name, text] of Object.entries(svcMutants)) {
      expect(text, `${name}: mutant differs`).not.toBe(svc.text);
      expect(serverActionApprovalProblems([...sources.filter((s) => s.file !== svc.file), { file: svc.file, text }]).length, name).toBeGreaterThan(0);
    }
  });
});

const QR_ACTIONS = "app/(app)/inbox/[threadId]/quick-reply-actions.ts";
/** Propose-side names a non-queue Server Action may import from approvals/service (QR1 plan A.6). */
// QR2 (plan B.7, deliberate): proposeSuggestedReply, the AI suggestion click, is propose-side too.
const PROPOSE_SIDE = new Set(["proposeTemplateReply", "threadIsOwn", "proposeSuggestedReply"]);
const replaceLast = (text: string, a: string, b: string) => {
  const i = text.lastIndexOf(a);
  return i < 0 ? text : text.slice(0, i) + b + text.slice(i + a.length);
};
/** Anything that approves, claims, executes, sends, edits or settles an item. */
const APPROVE_SIDE = [
  "approveItem", "claimItem", "approveAndSend", "executeClaimed", "recordOutcome", "approvalExecutorDeps", "approvalReconcileDeps",
  "sendRawMessage", "editItem", "rejectItem", "cancelItem", "markNotSent", "markReconciledSent", "markStuckUnknown", "reconcileApprovals",
];
const mentions = (text: string, name: string) => new RegExp(`(^|[^A-Za-z0-9_$])${name}([^A-Za-z0-9_$]|$)`).test(text);

/**
 * Phase 2b's rule (AC 9) said no Server Action module other than queue/actions.ts mentions
 * `approvals/`, so the only actions that touch approval items are the guarded queue ones and only
 * approveItemAction reaches the executor. QR1's template click must propose from another module
 * (plan A.6), so the rule is narrowed to its intent, and it is an allowlist, not a denylist:
 * - a non-queue "use server" module may mention `approvals/` only in a static named import from
 *   `@/lib/approvals/service`, of propose-side names only (no namespace, default, dynamic,
 *   re-export or relative import, and no other approvals module);
 * - it never names an approve/claim/execute/send/edit/settle function or `gmail/send`;
 * - every exported action in such a module starts with `const user = await requireActionUser();`;
 * - the allowed functions (and what they call in service.ts) never name an approve-side function.
 */
function serverActionApprovalProblems(list: { file: string; text: string }[]): string[] {
  const problems: string[] = [];
  const others = list.filter((s) => /^["']use server["']/m.test(s.text) && s.file !== "app/(app)/queue/actions.ts");
  for (const o of others) {
    const c = code(o.text);
    const total = (c.match(/approvals\//g) ?? []).length;
    let allowed = 0;
    for (const m of c.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']\s*;?/g)) {
      if (!m[3]!.includes("approvals/")) continue;
      if (m[3] !== "@/lib/approvals/service" || m[1]) {
        problems.push(`${o.file}: import from ${m[3]}${m[1] ? " (type)" : ""}`);
        continue;
      }
      const names = m[2]!.split(",").map((n) => n.trim()).filter(Boolean).map((n) => n.replace(/^type\s+/, "").split(/\s+as\s+/)[0]!.trim());
      const off = names.filter((n) => !PROPOSE_SIDE.has(n));
      if (off.length > 0) problems.push(`${o.file}: imports ${off.join(",")} from approvals/service`);
      else allowed += 1;
    }
    if (total !== allowed) problems.push(`${o.file}: ${total - allowed} approvals/ reference(s) outside an allowed import`);
    for (const n of APPROVE_SIDE) if (mentions(c, n)) problems.push(`${o.file}: names ${n}`);
    if (/gmail\/send/.test(c)) problems.push(`${o.file}: names gmail/send`);
    if (total > 0) {
      if (!/import\s*\{\s*requireActionUser\s*\}\s*from\s*["'][./]*action-guard["']/.test(c)) problems.push(`${o.file}: no requireActionUser import`);
      const exported = [...c.matchAll(/export async function (\w+)\([^)]*\)[^{]*\{\n\s*([^\n]+)/g)];
      if (exported.length === 0) problems.push(`${o.file}: no exported action found`);
      for (const e of exported) if (e[2]!.trim() !== "const user = await requireActionUser();") problems.push(`${o.file}: ${e[1]} doesn't start with the guard`);
      if (/export\s+(const|let|var|default|\{)/.test(c)) problems.push(`${o.file}: non-function export`);
    }
  }
  // The allowed propose-side path itself: these service.ts functions must not name approve-side code.
  const svc = list.find((s) => s.file === "lib/approvals/service.ts");
  if (!svc) problems.push("service.ts missing");
  else {
    const c = code(svc.text);
    // QR2 (plan B.7): proposeSuggestedReply and proposeAiReply are on a Server Action's path now.
    for (const fn of ["proposeTemplateReply", "threadIsOwn", "proposeSuggestedReply", "proposeAiReply", "proposeReply", "replyContext", "replyFormDefaults", "buildEmailPayload"]) {
      const at = c.indexOf(`export async function ${fn}(`) >= 0 ? c.indexOf(`export async function ${fn}(`) : c.indexOf(`export function ${fn}(`);
      if (at < 0) {
        problems.push(`service.ts: ${fn} not found`);
        continue;
      }
      const rest = c.slice(at);
      const body = rest.slice(0, rest.indexOf("\n}\n") + 2);
      for (const n of APPROVE_SIDE) if (mentions(body, n)) problems.push(`service.ts: ${fn} names ${n}`);
    }
  }
  return problems;
}

/**
 * Gmail write endpoints that stay banned everywhere in src. inbox-dismiss-archive (coder, per the
 * approved plan §10.3): `/batchModify/i` moved from this list to the narrow labelChangeProblems
 * rule at the end of this file, which allows exactly one owner-initiated INBOX label change.
 */
function forbiddenEndpointHits(list: { file: string; text: string }[]): string[] {
  const forbidden = [
    /batchDelete/i,
    /\/modify\b/,
    /\/trash\b/,
    /\/untrash\b/,
    /\/drafts\b/,
    /\/labels\b/,
    /\/threads\b/,
    /messages\/import/i,
    // Phase email-signatures: the `/settings/` ban moved to the narrower settings rule at the end of this file.
    /method:\s*["']DELETE["']/,
    /method:\s*["']PUT["']/,
    /method:\s*["']PATCH["']/,
  ];
  const hits: string[] = [];
  for (const { file, text } of list) {
    for (const re of forbidden) if (re.test(code(text))) hits.push(`${file}: ${re}`);
  }
  return hits;
}

describe("no Gmail write paths (AC 15, narrowed for 2b's one approved send and the owner's Archive)", () => {
  it("no modify, trash, untrash, delete, import, insert, drafts, labels or threads endpoints anywhere (batchModify: see the label-change rule)", () => {
    expect(forbiddenEndpointHits(sources)).toEqual([]);
  });

  // inbox-dismiss-archive (plan §10.3): in the client the only POSTs are users.watch and users.stop.
  // The two POSTs to Gmail outside the client are lib/gmail/send.ts (the approved send) and
  // lib/gmail/archive.ts (the owner's Archive/Undo/Restore label change), one googleRequest each.
  it("the only POSTs to Gmail are users.watch and users.stop in the client, plus one each in send.ts and archive.ts", () => {
    const client = sources.find((s) => s.file === "lib/gmail/client.ts")!;
    const posts = [...code(client.text).matchAll(/call\("([^"]+)",[^\n]*method: "POST"/g)].map((m) => m[1]);
    expect(posts.sort()).toEqual(["stop", "watch"]);
    for (const f of ["lib/gmail/send.ts", "lib/gmail/archive.ts"]) {
      const c = code(sources.find((s) => s.file === f)!.text);
      expect(c.match(/googleRequest\(/g), f).toHaveLength(1);
      expect(c.match(/googleRequest\([^\n]*method: "POST"/g), f).toHaveLength(1);
    }
    const postFiles = sources.filter((s) => /googleRequest\([^\n]*method: "POST"/.test(code(s.text))).map((s) => s.file).sort();
    expect(postFiles).toEqual(["lib/gmail/archive.ts", "lib/gmail/send.ts"]);
    // No other module talks to gmail.googleapis.com except the Phase 1 read-only profile check.
    const direct = sources.filter((s) => /gmail\.googleapis\.com/.test(code(s.text))).map((s) => s.file).sort();
    expect(direct).toEqual(["lib/gmail/client.ts", "lib/google-api.ts"]);
    const gapi = sources.find((s) => s.file === "lib/google-api.ts")!;
    expect(code(gapi.text)).not.toMatch(/gmail\.googleapis\.com[^"]*\/(send|modify|trash|drafts|labels|threads)/);
  });
});

describe("attachments endpoint (AC 14)", () => {
  it("is defined once in the client and called from exactly one place, right behind isBodyPart", () => {
    const defs = sources.filter((s) => /\/attachments\//.test(code(s.text))).map((s) => s.file);
    expect(defs).toEqual(["lib/gmail/client.ts"]);
    const callers = sources.flatMap((s) =>
      [...code(s.text).matchAll(/\.getBodyPartData\(/g)].map(() => s.file),
    );
    expect(callers).toEqual(["lib/gmail/sync.ts"]);
    const sync = code(sources.find((s) => s.file === "lib/gmail/sync.ts")!.text);
    const at = sync.indexOf(".getBodyPartData(");
    const before = sync.slice(Math.max(0, at - 400), at);
    expect(before).toMatch(/if \(!isBodyPart\(pending\.part\)\) continue;/);
  });
});

// Phase email-signatures (coder, per the approved plan step 12): the global `/settings/` ban is
// replaced by this narrower rule. Exactly one settings path in src: the GET of settings/sendAs/ in
// lib/gmail/client.ts (no method, so GET). Any POST, PUT or PATCH to settings fails it.
function settingsProblems(list: { file: string; text: string }[]): string[] {
  const problems: string[] = [];
  const withSettings = list.filter((s) => /\/settings\//.test(code(s.text)));
  if (withSettings.map((s) => s.file).join(",") !== "lib/gmail/client.ts") problems.push(`files: ${withSettings.map((s) => s.file).join(",")}`);
  for (const s of withSettings) {
    const c = code(s.text);
    const hits = c.match(/\/settings\//g) ?? [];
    if (hits.length !== 1) problems.push(`${s.file}: ${hits.length} settings paths`);
    const line = c.split("\n").find((l) => /\/settings\//.test(l)) ?? "";
    if (!/call\("settings\.sendAs\.get", `\$\{GMAIL_BASE\}\/settings\/sendAs\/\$\{encodeURIComponent\(sendAsEmail\)\}`, sendAsSchema\)/.test(line)) problems.push(`${s.file}: not the sendAs GET: ${line.trim()}`);
    if (/method:/.test(line)) problems.push(`${s.file}: settings call has a method`);
  }
  return problems;
}

describe("Gmail settings: one read, no writes (phase email-signatures)", () => {
  it("settings/sendAs/ is read once, with GET, in lib/gmail/client.ts, and no other /settings/ path exists in src", () => {
    expect(settingsProblems(sources)).toEqual([]);
  });

  it("positive controls: a POST, PUT or PATCH to settings, or a second settings path, fails the rule", () => {
    const client = sources.find((s) => s.file === "lib/gmail/client.ts")!;
    for (const method of ["POST", "PUT", "PATCH"]) {
      const text = client.text.replace("sendAsSchema)", `sendAsSchema, { method: "${method}" })`);
      expect(settingsProblems([{ file: client.file, text }]).length, method).toBeGreaterThan(0);
    }
    expect(settingsProblems([...sources, { file: "lib/other.ts", text: 'const u = "/settings/filters";' }]).length).toBeGreaterThan(0);
    expect(settingsProblems([{ file: client.file, text: `${client.text}\nconst x = "/settings/filters";` }]).length).toBeGreaterThan(0);
  });
});

// inbox-dismiss-archive (coder, per the approved plan §10.3): the global `/batchModify/i` ban is
// replaced by this narrow rule. Exactly one Gmail label change in src: users.messages.batchModify in
// lib/gmail/archive.ts, adding or removing INBOX only, reached only through lib/inbox/archive.ts from
// the three owner Server Actions in app/(app)/inbox/actions.ts, each guarded first.
const GMAIL_ARCHIVE = "lib/gmail/archive.ts";
const INBOX_ARCHIVE = "lib/inbox/archive.ts";
const INBOX_ACTIONS = "app/(app)/inbox/actions.ts";
const INBOX_ACTION_NAMES = ["archiveThreadAction", "dismissThreadAction", "restoreThreadAction"];
/** Gmail system label ids (and the CATEGORY_ prefix) that must never appear in the label-change module. */
const OTHER_LABELS = /TRASH|SPAM|UNREAD|STARRED|IMPORTANT|CATEGORY_|SENT|DRAFT|CHAT/;
const callsFn = (text: string, name: string) => new RegExp(`(^|[^A-Za-z0-9_$])${name}\\(`).test(text);

/** Every module specifier a file names (static, side-effect, re-export and dynamic imports). */
function specifiers(text: string): string[] {
  const c = code(text);
  return [
    ...[...c.matchAll(/(?:import|export)\s[^;]*?from\s*["']([^"']+)["']/g)].map((m) => m[1]!),
    ...[...c.matchAll(/import\s*["']([^"']+)["']/g)].map((m) => m[1]!),
    ...[...c.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]!),
  ];
}
/** Does `file` name the module `target` ("gmail/archive" or "inbox/archive"), by alias, relative path or text? */
function namesModule(file: string, text: string, target: "gmail/archive" | "inbox/archive"): boolean {
  if (code(text).includes(target)) return true;
  const dir = target.split("/")[0]!;
  // `./archive` from a sibling, or `../<dir>/archive` (contains the target text, so caught above).
  return file.startsWith(`lib/${dir}/`) && specifiers(text).some((s) => /^\.\/archive(\.ts)?$/.test(s));
}

function labelChangeProblems(list: { file: string; text: string }[]): string[] {
  const problems: string[] = [];
  // 1. batchModify: one file, once, on the line building the POST to messages/batchModify.
  const withBatch = list.filter((s) => /batchModify/i.test(code(s.text)));
  if (withBatch.map((s) => s.file).join(",") !== GMAIL_ARCHIVE) problems.push(`batchModify files: ${withBatch.map((s) => s.file).join(",")}`);
  for (const s of withBatch) {
    const c = code(s.text);
    const hits = c.match(/batchModify/gi) ?? [];
    if (hits.length !== 1) problems.push(`${s.file}: ${hits.length} batchModify`);
    const line = c.split("\n").find((l) => /batchModify/i.test(l)) ?? "";
    if (!line.includes("googleRequest(`${GMAIL_BASE}/messages/batchModify`, token, { method: \"POST\"")) problems.push(`${s.file}: not the batchModify POST: ${line.trim()}`);
  }
  // 2. Label fields only in the label-change module, once each, and only INBOX in it.
  for (const field of ["addLabelIds", "removeLabelIds"]) {
    const files = list.filter((s) => code(s.text).includes(field));
    if (files.map((s) => s.file).join(",") !== GMAIL_ARCHIVE) problems.push(`${field} files: ${files.map((s) => s.file).join(",")}`);
    for (const s of files) {
      const n = code(s.text).split(field).length - 1;
      if (n !== 1) problems.push(`${s.file}: ${field} ${n} times`);
      if (!code(s.text).includes(`${field}: [INBOX]`)) problems.push(`${s.file}: ${field} isn't [INBOX]`);
    }
  }
  const gm = list.find((s) => s.file === GMAIL_ARCHIVE);
  if (!gm) problems.push(`${GMAIL_ARCHIVE} missing`);
  else {
    const c = code(gm.text);
    const literals = [...c.matchAll(/["'`]([A-Z][A-Z0-9_]*)["'`]/g)].map((m) => m[1]!);
    const off = literals.filter((l) => l !== "INBOX" && l !== "POST");
    if (off.length > 0) problems.push(`${GMAIL_ARCHIVE}: other uppercase literals ${off.join(",")}`);
    if (literals.filter((l) => l === "INBOX").length !== 1) problems.push(`${GMAIL_ARCHIVE}: INBOX literal not exactly once`);
    if (OTHER_LABELS.test(c)) problems.push(`${GMAIL_ARCHIVE}: names another label`);
  }
  // 3. gmail/archive is reached only from lib/inbox/archive.ts; modifyInboxLabel is named only there and in its definition.
  for (const s of list) {
    if (s.file === GMAIL_ARCHIVE) continue;
    if (s.file !== INBOX_ARCHIVE && namesModule(s.file, s.text, "gmail/archive")) problems.push(`${s.file}: names gmail/archive`);
    if (s.file !== INBOX_ARCHIVE && /modifyInboxLabel/.test(code(s.text))) problems.push(`${s.file}: names modifyInboxLabel`);
  }
  // 4. inbox/archive is reached only from the inbox actions; archiveThread/unarchiveThread are called only there.
  for (const s of list) {
    if (s.file === INBOX_ARCHIVE) continue;
    const c = code(s.text);
    if (s.file !== INBOX_ACTIONS && namesModule(s.file, s.text, "inbox/archive")) problems.push(`${s.file}: names inbox/archive`);
    for (const fn of ["archiveThread", "unarchiveThread", "archiveDeps"]) {
      if (s.file !== INBOX_ACTIONS && callsFn(c, fn)) problems.push(`${s.file}: calls ${fn}`);
    }
  }
  // 5. The actions module: "use server", exactly three exported actions, each guarded first, nothing else exported.
  const actions = list.find((s) => s.file === INBOX_ACTIONS);
  if (!actions) problems.push(`${INBOX_ACTIONS} missing`);
  else {
    const c = code(actions.text);
    if (!/^"use server";\n/.test(actions.text)) problems.push(`${INBOX_ACTIONS}: doesn't start with "use server"`);
    if (!/import\s*\{\s*requireActionUser\s*\}\s*from\s*["']\.\.\/action-guard["']/.test(c)) problems.push(`${INBOX_ACTIONS}: no requireActionUser import`);
    const exported = [...c.matchAll(/export async function (\w+)\(formData: FormData\) \{\n\s*([^\n]+)/g)];
    const names = exported.map((e) => e[1]!).sort();
    if (names.join(",") !== INBOX_ACTION_NAMES.join(",")) problems.push(`${INBOX_ACTIONS}: exported ${names.join(",")}`);
    for (const e of exported) if (e[2]!.trim() !== "const user = await requireActionUser();") problems.push(`${INBOX_ACTIONS}: ${e[1]} doesn't start with the guard`);
    const allExports = c.match(/(^|\n)\s*export\b/g) ?? [];
    if (allExports.length !== exported.length) problems.push(`${INBOX_ACTIONS}: ${allExports.length - exported.length} other export(s)`);
    if (/approvals\//.test(c)) problems.push(`${INBOX_ACTIONS}: names approvals/`);
    for (const fn of ["archiveThread", "unarchiveThread"]) {
      const n = (c.match(new RegExp(`(^|[^A-Za-z0-9_$])${fn}\\(`, "g")) ?? []).length;
      if (n !== 1) problems.push(`${INBOX_ACTIONS}: ${fn} called ${n} times`);
    }
  }
  // 6. Defence in depth: the AI, the approval queue, ingestion, the client and every API route name none of it.
  const banned = /gmail\/archive|inbox\/archive|modifyInboxLabel|archiveThread|unarchiveThread|archiveDeps/;
  for (const s of list) {
    if (!/^(app\/api\/|lib\/ai\/|lib\/ai-ledger\/|lib\/approvals\/)/.test(s.file) && !["lib/gmail/sync.ts", "lib/gmail/client.ts", "lib/gmail/runtime.ts", "lib/gmail/store.ts"].includes(s.file)) continue;
    if (banned.test(code(s.text))) problems.push(`${s.file}: reaches the archive modules`);
  }
  return problems;
}

describe("Gmail label change: exactly one owner-initiated INBOX change (inbox-dismiss-archive)", () => {
  it("batchModify only in lib/gmail/archive.ts, INBOX only, reached only via lib/inbox/archive.ts from the three guarded inbox actions", () => {
    expect(labelChangeProblems(sources)).toEqual([]);
  });

  it("positive controls: every listed mutant fails the label-change rule or the global endpoint ban", () => {
    const get = (f: string) => sources.find((s) => s.file === f)!;
    const gm = get(GMAIL_ARCHIVE);
    const ia = get(INBOX_ARCHIVE);
    const act = get(INBOX_ACTIONS);
    const triage = get("lib/ai/triage.ts");
    const cron = get("app/api/cron/gmail-sync/route.ts");
    const queue = get("app/(app)/queue/actions.ts");
    const client = get("lib/gmail/client.ts");
    for (const s of [gm, ia, act, triage, cron, queue, client]) expect(s, "fixture file exists").toBeTruthy();
    const guard = "const user = await requireActionUser();";
    const nthGuard = (text: string, n: number, by: string) => {
      let at = -1;
      for (let i = 0; i <= n; i++) at = text.indexOf(guard, at + 1);
      return at < 0 ? text : text.slice(0, at) + by + text.slice(at + guard.length);
    };
    const swap = (file: string, text: string) => [...sources.filter((s) => s.file !== file), { file, text }];
    const fails = (list: { file: string; text: string }[]) => labelChangeProblems(list).length + forbiddenEndpointHits(list).length;
    const mutants: Record<string, { file: string; base: string; text: string }> = {
      "second batchModify URL in another file": { file: "lib/gmail/sync.ts", base: get("lib/gmail/sync.ts").text, text: `${get("lib/gmail/sync.ts").text}\nconst u = \`\${GMAIL_BASE}/messages/batchModify\`;\n` },
      "threads/{id}/modify anywhere": { file: "lib/gmail/sync.ts", base: get("lib/gmail/sync.ts").text, text: `${get("lib/gmail/sync.ts").text}\nconst u = \`\${GMAIL_BASE}/threads/\${id}/modify\`;\n` },
      "TRASH added to the body": { file: GMAIL_ARCHIVE, base: gm.text, text: gm.text.replace("removeLabelIds: [INBOX]", 'removeLabelIds: [INBOX, "TRASH"]') },
      "a second label literal": { file: GMAIL_ARCHIVE, base: gm.text, text: gm.text.replace('const INBOX = "INBOX";', 'const INBOX = "INBOX";\nconst X = "UNREAD";') },
      "addLabelIds used in client.ts": { file: client.file, base: client.text, text: `${client.text}\nconst body = { addLabelIds: [INBOX] };\n` },
      "inbox/archive imported from lib/ai/triage.ts": { file: triage.file, base: triage.text, text: triage.text.replace('import type { Executor } from "@/db";', 'import type { Executor } from "@/db";\nimport { archiveThread } from "@/lib/inbox/archive";') },
      "inbox/archive imported from a cron route": { file: cron.file, base: cron.text, text: `import { archiveThread } from "@/lib/inbox/archive";\n${cron.text}` },
      "inbox/archive imported from queue/actions.ts": { file: queue.file, base: queue.text, text: queue.text.replace('import { db } from "@/db";', 'import { db } from "@/db";\nimport { archiveDeps, archiveThread } from "@/lib/inbox/archive";') },
      "dynamic import of gmail/archive elsewhere": { file: "lib/tasks/service.ts", base: get("lib/tasks/service.ts").text, text: `${get("lib/tasks/service.ts").text}\nconst lazy = () => import("@/lib/gmail/archive");\n` },
      "re-export of the label change": { file: "lib/gmail/runtime.ts", base: get("lib/gmail/runtime.ts").text, text: `${get("lib/gmail/runtime.ts").text}\nexport { modifyInboxLabel } from "./archive";\n` },
      "relative import of gmail/archive from a sibling": { file: "lib/gmail/store.ts", base: get("lib/gmail/store.ts").text, text: `import { MAX_LABEL_CHANGE_IDS } from "./archive";\n${get("lib/gmail/store.ts").text}` },
      "relative import of inbox/archive from a sibling": { file: "lib/inbox/dismissals.ts", base: get("lib/inbox/dismissals.ts").text, text: `import { archiveDeps as d } from "./archive";\n${get("lib/inbox/dismissals.ts").text}` },
      "dismissThreadAction guard not first": { file: act.file, base: act.text, text: nthGuard(act.text, 0, `const pre = formData.get("x");\n  ${guard}`) },
      "dismissThreadAction guard removed": { file: act.file, base: act.text, text: nthGuard(act.text, 0, 'const user = { id: "x" };') },
      "archiveThreadAction guard not first": { file: act.file, base: act.text, text: nthGuard(act.text, 1, `const pre = formData.get("x");\n  ${guard}`) },
      "archiveThreadAction guard removed": { file: act.file, base: act.text, text: nthGuard(act.text, 1, 'const user = { id: "x" };') },
      "restoreThreadAction guard not first": { file: act.file, base: act.text, text: nthGuard(act.text, 2, `const pre = formData.get("x");\n  ${guard}`) },
      "restoreThreadAction guard removed": { file: act.file, base: act.text, text: nthGuard(act.text, 2, 'const user = { id: "x" };') },
      "a fourth exported action": { file: act.file, base: act.text, text: `${act.text}\nexport async function otherAction(formData: FormData) {\n  ${guard}\n}\n` },
      "a non-function export": { file: act.file, base: act.text, text: `${act.text}\nexport const x = 1;\n` },
      "archiveThread called twice in actions": { file: act.file, base: act.text, text: act.text.replace("revalidatePath(\"/inbox\");\n  if (result === \"archived\")", "revalidatePath(\"/inbox\");\n  await archiveThread(archiveDeps(db()), { userId: user.id, threadId, seen });\n  if (result === \"archived\")") },
      "approvals/ imported by the inbox actions": { file: act.file, base: act.text, text: act.text.replace('import { db } from "@/db";', 'import { db } from "@/db";\nimport { proposeTemplateReply } from "@/lib/approvals/service";') },
    };
    for (const [name, m] of Object.entries(mutants)) {
      expect(m.text, `${name}: mutant differs`).not.toBe(m.base);
      expect(fails(swap(m.file, m.text)), name).toBeGreaterThan(0);
    }
  });
});
