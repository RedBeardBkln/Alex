import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Tester (inbox-dismiss-archive, round 1): AC11 says lib/ai, lib/approvals, sync, the client and
 * app/api "can't reach" the archive modules. The coder's labelChangeProblems rule checks who NAMES
 * them (direct imports and calls). This adds the transitive check: a runtime import graph over src
 * (static, side-effect, re-export and string-literal dynamic imports; `import type` / `export type`
 * excluded; `@/` and relative paths resolved), and pins the exact set of modules from which the Gmail
 * label change (lib/gmail/archive.ts) can be reached. A module that imports the Server Actions module
 * (for example an AI module calling restoreThreadAction, which re-adds INBOX in Gmail) is outside that
 * set and fails, even though it names none of the banned identifiers. Positive controls below.
 */

const SRC = path.resolve(import.meta.dirname, "..", "src");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

type Src = { file: string; text: string };
const sources: Src[] = walk(SRC).map((f) => ({ file: path.relative(SRC, f).replace(/\\/g, "/"), text: readFileSync(f, "utf8").replace(/\r\n/g, "\n") }));

const stripComments = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/** Runtime module specifiers (type-only imports and re-exports excluded). */
export function runtimeSpecifiers(text: string): string[] {
  const c = stripComments(text);
  const out: string[] = [];
  for (const m of c.matchAll(/(?:^|[\n;])\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/g)) {
    if (m[2]) continue; // import type / export type
    // `import { type A, type B } from` is type-only too.
    const names = m[3]!.trim();
    if (/^\{[^}]*\}$/.test(names)) {
      const parts = names.slice(1, -1).split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length > 0 && parts.every((p) => p.startsWith("type "))) continue;
    }
    out.push(m[4]!);
  }
  for (const m of c.matchAll(/(?:^|[\n;])\s*import\s*["']([^"']+)["']/g)) out.push(m[1]!);
  for (const m of c.matchAll(/import\(\s*["'`]([^"'`]+)["'`]\s*\)/g)) out.push(m[1]!);
  return out;
}

const fileSet = (list: Src[]) => new Set(list.map((s) => s.file));

function resolve(from: string, spec: string, files: Set<string>): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = spec.slice(2);
  else if (spec.startsWith(".")) base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  else return null; // a package
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`, base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx")]) {
    if (files.has(cand)) return cand;
  }
  return null;
}

/**
 * Every node from which `target` is reachable along `edges` (excluding target itself).
 * Security review SF2 (round 4): a breadth-first search BACKWARDS from the target over the reversed
 * graph with one visited set, so an import cycle can't hide a reacher (the old forward search memoised
 * a `false` computed while an ancestor was cut off as "on the stack").
 */
export function reachersInGraph(edges: Map<string, string[]>, target: string): string[] {
  const reverse = new Map<string, string[]>();
  for (const [from, tos] of edges) {
    for (const to of tos) {
      const list = reverse.get(to);
      if (list) list.push(from);
      else reverse.set(to, [from]);
    }
  }
  const visited = new Set<string>([target]);
  const queue = [target];
  for (let i = 0; i < queue.length; i++) {
    for (const from of reverse.get(queue[i]!) ?? []) {
      if (visited.has(from)) continue;
      visited.add(from);
      queue.push(from);
    }
  }
  visited.delete(target);
  return [...visited].sort();
}

/** Every module from which `target` is reachable through runtime imports (excluding target itself). */
export function reachers(list: Src[], target: string): string[] {
  const files = fileSet(list);
  const edges = new Map<string, string[]>();
  for (const s of list) edges.set(s.file, runtimeSpecifiers(s.text).map((sp) => resolve(s.file, sp, files)).filter((x): x is string => x !== null));
  return reachersInGraph(edges, target);
}

const GMAIL_ARCHIVE = "lib/gmail/archive.ts";
/** The only modules allowed to reach the label change: the orchestrator, the Server Actions, and the UI that renders their forms. */
const ALLOWED = [
  "app/(app)/inbox/[threadId]/page.tsx",
  "app/(app)/inbox/actions.ts",
  "app/(app)/inbox/page.tsx",
  "app/(app)/inbox/thread-buttons.tsx",
  "lib/inbox/archive.ts",
];

describe("tester: who can reach the Gmail label change (AC11, transitive)", () => {
  it("reachersInGraph finds reachers through import cycles (security review SF2)", () => {
    const g = (o: Record<string, string[]>) => new Map(Object.entries(o));
    // A -> B -> C -> B (cycle), C -> T: A, B and C all reach T.
    expect(reachersInGraph(g({ A: ["B"], B: ["C"], C: ["B", "T"], T: [] }), "T")).toEqual(["A", "B", "C"]);
    // The case the old memoised search missed: X -> Y -> X, X -> T, and a later Z -> Y.
    expect(reachersInGraph(g({ X: ["Y", "T"], Y: ["X"], Z: ["Y"], T: [] }), "T")).toEqual(["X", "Y", "Z"]);
    // Order of the map entries doesn't matter.
    expect(reachersInGraph(g({ Z: ["Y"], Y: ["X"], X: ["Y", "T"], T: [] }), "T")).toEqual(["X", "Y", "Z"]);
    // Negative control: a cycle that never reaches T, plus a node T imports (edges point the other way).
    expect(reachersInGraph(g({ A: ["B"], B: ["C"], C: ["B"], T: ["D"], D: [], E: ["T"] }), "T")).toEqual(["E"]);
    expect(reachersInGraph(g({ A: ["B"], B: ["A"], T: [] }), "T")).toEqual([]);
    // A cycle through the target itself doesn't list the target.
    expect(reachersInGraph(g({ T: ["A"], A: ["T"] }), "T")).toEqual(["A"]);
  });

  it("the import walker resolves known edges (sanity)", () => {
    const files = fileSet(sources);
    const actions = sources.find((s) => s.file === "app/(app)/inbox/actions.ts")!;
    const resolved = runtimeSpecifiers(actions.text).map((sp) => resolve(actions.file, sp, files));
    expect(resolved).toContain("lib/inbox/archive.ts");
    expect(resolved).toContain("app/(app)/action-guard.ts");
    const ia = sources.find((s) => s.file === "lib/inbox/archive.ts")!;
    expect(runtimeSpecifiers(ia.text).map((sp) => resolve(ia.file, sp, files))).toContain(GMAIL_ARCHIVE);
    // A type-only import is not an edge.
    expect(runtimeSpecifiers('import type { X } from "@/lib/gmail/archive";\nimport { type Y } from "@/lib/gmail/archive";')).toEqual([]);
    // The send path is reached through the approvals wiring (the walker sees long chains).
    expect(reachers(sources, "lib/gmail/send.ts")).toContain("app/(app)/queue/actions.ts");
  });

  it("lib/gmail/archive.ts is reachable only from the orchestrator, the inbox Server Actions and the pages/buttons that render their forms", () => {
    expect(reachers(sources, GMAIL_ARCHIVE)).toEqual(ALLOWED);
    expect(reachers(sources, "lib/inbox/archive.ts")).toEqual(ALLOWED.filter((f) => f !== "lib/inbox/archive.ts"));
  });

  it("no AI, approvals, assistant, ingestion, API-route or cron module reaches the inbox actions or the archive modules", () => {
    const targets = [GMAIL_ARCHIVE, "lib/inbox/archive.ts", "app/(app)/inbox/actions.ts"];
    const bad: string[] = [];
    for (const t of targets) {
      for (const f of reachers(sources, t)) {
        if (/^(lib\/ai\/|lib\/ai-ledger\/|lib\/approvals\/|lib\/assistant\/|lib\/gmail\/|app\/api\/)/.test(f) || /ai-actions/.test(f)) bad.push(`${f} -> ${t}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("positive controls: transitive mutants the name-based rule doesn't see fail here", () => {
    const get = (f: string) => sources.find((s) => s.file === f)!;
    const swap = (list: Src[], file: string, text: string) => [...list.filter((s) => s.file !== file), { file, text }];
    const fails = (list: Src[]) => JSON.stringify(reachers(list, GMAIL_ARCHIVE)) !== JSON.stringify(ALLOWED);
    expect(fails(sources)).toBe(false);
    const add = (file: string, line: string) => swap(sources, file, `${line}\n${get(file).text}`);
    const mutants: Record<string, Src[]> = {
      "lib/ai/triage.ts imports restoreThreadAction": add("lib/ai/triage.ts", 'import { restoreThreadAction } from "@/app/(app)/inbox/actions";'),
      "a cron route imports the inbox actions": add("app/api/cron/gmail-sync/route.ts", 'import { dismissThreadAction } from "@/app/(app)/inbox/actions";'),
      "approvals/execute.ts dynamically imports the actions": swap(sources, "lib/approvals/execute.ts", `${get("lib/approvals/execute.ts").text}\nconst lazy = () => import("@/app/(app)/inbox/actions");\n`),
      "the thread page's AI actions import ../actions": add("app/(app)/inbox/[threadId]/ai-actions.ts", 'import { restoreThreadAction } from "../actions";'),
      "a new lib/inbox/sub module re-exports ../archive, imported by lib/ai": swap(
        add("lib/ai/triage.ts", 'import { f } from "@/lib/inbox/sub/x";'),
        "lib/inbox/sub/x.ts",
        'import { archiveDeps as d } from "../archive";\nexport const f = d;\n',
      ),
      "a gmail sibling imports ./archive.js": swap(sources, "lib/gmail/helper-x.ts", 'import * as g from "./archive.js";\nexport const h = g;\n'),
      "dismissals.ts imports ./archive": add("lib/inbox/dismissals.ts", 'import "./archive";'),
      // Security review SF2: the actions reached through a two-module cycle (cyc-a <-> cyc-b), entered from lib/ai.
      "lib/ai reaches the actions through a two-module cycle": swap(
        swap(
          add("lib/ai/triage.ts", 'import { b } from "@/lib/zz/cyc-b";'),
          "lib/zz/cyc-a.ts",
          'import { b } from "./cyc-b";\nimport { restoreThreadAction } from "@/app/(app)/inbox/actions";\nexport const a = [b, restoreThreadAction];\n',
        ),
        "lib/zz/cyc-b.ts",
        'import { a } from "./cyc-a";\nexport const b = () => a;\n',
      ),
    };
    for (const [name, list] of Object.entries(mutants)) expect(fails(list), name).toBe(true);
    // A type-only import stays allowed.
    expect(fails(add("lib/ai/triage.ts", 'import type { LabelOutcome } from "@/lib/gmail/archive";'))).toBe(false);
  });
});

describe("tester: notice and redirect allowlists (plan §4.6)", () => {
  it("every result key the actions can redirect with has fixed text, and the thread page and Inbox share it", async () => {
    const { DISMISS_NOTICES, UNDO_NOTICES } = await import("@/app/(app)/inbox/dismiss-notices");
    const archiveSrc = readFileSync(path.join(SRC, "lib/inbox/archive.ts"), "utf8");
    const dismissSrc = readFileSync(path.join(SRC, "lib/inbox/dismissals.ts"), "utf8");
    const union = (src: string, type: string) => {
      const block = src.slice(src.indexOf(`export type ${type}`));
      const body = block.slice(0, block.indexOf(";"));
      return [...body.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
    };
    const keys = new Set([
      ...union(archiveSrc, "ArchiveResult"),
      ...union(archiveSrc, "UnarchiveResult"),
      ...union(dismissSrc, "DismissResult"),
      ...union(dismissSrc, "RestoreDismissedResult"),
    ]);
    expect(keys.size).toBeGreaterThan(15);
    // Results mapped by the actions themselves: already_dismissed -> dismissed.
    // Round 3 (coder, review SF1): every other result, including the account/thread-gone ones, now has
    // its own DISMISS_NOTICES text; the Inbox's shared account_disconnected text is no longer reused.
    keys.delete("already_dismissed");
    expect(keys.has("account_disconnected")).toBe(false);
    const missing = [...keys].filter((k) => !Object.hasOwn(DISMISS_NOTICES, k));
    expect(missing).toEqual([]);
    expect([...UNDO_NOTICES].sort()).toEqual(["archived", "dismissed"]);
  });
});
