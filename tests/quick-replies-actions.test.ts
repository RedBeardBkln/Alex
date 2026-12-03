import { beforeEach, describe, expect, it, vi } from "vitest";
import "./setup-env";

// Quick replies QR1 Server Actions (coder), plan A.8 "Actions": sign-in and the strict Origin check,
// only the three ids read from the thread form (forged fields ignored), each outcome's redirect, the
// content-free error path (guardedWrite) with redirects outside it, and the Settings template
// actions' refusals. next/*, the session, the database and the services are mocked.

const MARKER = "SECRET-TEMPLATE-MARKER-7c1f";
const THREAD = "00000000-0000-4000-8000-000000000011";
const PARENT = "00000000-0000-4000-8000-000000000012";
const TEMPLATE = "00000000-0000-4000-8000-000000000013";
const ITEM = "00000000-0000-4000-8000-000000000014";
const OTHER = "00000000-0000-4000-8000-000000000099";

type Result = { ok: true; itemId: string } | { ok: false; error: string };

const state = vi.hoisted(() => ({
  origin: "https://alex.example.com" as string | null,
  user: null as { id: string; email: string; timeZone: string | null } | null,
  fail: false,
  calls: [] as { fn: string; args: unknown[] }[],
  revalidated: [] as unknown[][],
  propose: null as unknown as Result,
  own: true,
  update: { ok: true, changed: true } as { ok: true; changed: boolean } | { ok: false; error: "not_found" },
  create: { ok: true, templateId: "t" } as { ok: true; templateId: string } | { ok: false; error: "limit_reached" },
  remove: { ok: true } as { ok: true } | { ok: false; error: "not_found" },
  move: { ok: true, moved: true } as { ok: true; moved: boolean } | { ok: false; error: "not_found" },
}));

class Redirect extends Error {
  constructor(public readonly url: string) {
    super(`redirect ${url}`);
  }
}

vi.mock("next/headers", () => ({ headers: async () => new Headers(state.origin === null ? {} : { origin: state.origin }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirect(url);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => void state.revalidated.push(a) }));
vi.mock("@/lib/session", () => ({
  requireUser: async () => {
    if (!state.user) throw new Redirect("/login");
    return state.user;
  },
}));
vi.mock("@/db", async (orig) => ({
  ...(await orig<object>()),
  db: () => new Proxy({}, { get: () => { throw new Error("the database must not be reached directly"); } }),
}));
const dbError = () => Object.assign(new Error(`Failed query: insert params: ${MARKER}`), { cause: { code: "08006", detail: MARKER } });
vi.mock("@/lib/approvals/service", () => ({
  proposeTemplateReply: async (...args: unknown[]) => {
    state.calls.push({ fn: "proposeTemplateReply", args: args.slice(1) });
    if (state.fail) throw dbError();
    return state.propose;
  },
  threadIsOwn: async (...args: unknown[]) => {
    state.calls.push({ fn: "threadIsOwn", args: args.slice(1) });
    return state.own;
  },
}));
vi.mock("@/lib/quick-replies/templates", async (orig) => {
  const real = await orig<typeof import("@/lib/quick-replies/templates")>();
  const write = (fn: string, result: () => unknown) => async (...args: unknown[]) => {
    state.calls.push({ fn, args: args.slice(1) });
    if (state.fail) throw dbError();
    return result();
  };
  return {
    ...real,
    createTemplate: write("createTemplate", () => state.create),
    updateTemplate: write("updateTemplate", () => state.update),
    deleteTemplate: write("deleteTemplate", () => state.remove),
    moveTemplate: write("moveTemplate", () => state.move),
  };
});
vi.mock("@/lib/settings", () => ({ setTimeZone: async () => true }));

const thread = await import("@/app/(app)/inbox/[threadId]/quick-reply-actions");
const settings = await import("@/app/(app)/settings/actions");
const { TASK_ACTION_ERROR_MESSAGE, TaskActionError } = await import("@/lib/tasks/errors");

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  return f;
};
async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof Redirect) return e.url;
    throw e;
  }
  throw new Error("no redirect");
}
const clickForm = (over: Record<string, string> = {}) => form({ threadId: THREAD, parentMessageId: PARENT, templateId: TEMPLATE, ...over });

const ACTIONS: [string, (f: FormData) => Promise<unknown>, () => FormData][] = [
  ["proposeTemplateReplyAction", thread.proposeTemplateReplyAction, () => clickForm()],
  ["createTemplateAction", settings.createTemplateAction, () => form({ title: "No", body: "Not interested, thanks." })],
  ["updateTemplateAction", settings.updateTemplateAction, () => form({ templateId: TEMPLATE, title: "No", body: "Not interested." })],
  ["deleteTemplateAction", settings.deleteTemplateAction, () => form({ templateId: TEMPLATE, confirm: "yes" })],
  ["moveTemplateAction", settings.moveTemplateAction, () => form({ templateId: TEMPLATE, direction: "up" })],
];

beforeEach(() => {
  state.origin = "https://alex.example.com";
  state.user = { id: "u1", email: "owner@example.com", timeZone: null };
  state.fail = false;
  state.calls = [];
  state.revalidated = [];
  state.propose = { ok: true, itemId: ITEM };
  state.own = true;
  state.update = { ok: true, changed: true };
  state.create = { ok: true, templateId: "t" };
  state.remove = { ok: true };
  state.move = { ok: true, moved: true };
});

describe("every quick reply action requires sign-in and the app's Origin before any write", () => {
  it("the thread action module exports only proposeTemplateReplyAction", () => {
    // QR2 (plan B.7): the AI suggestion click lives in the same module.
    expect(Object.keys(thread).sort()).toEqual(["proposeSuggestedReplyAction", "proposeTemplateReplyAction"]);
  });
  for (const [name, action, make] of ACTIONS) {
    it(name, async () => {
      state.user = null;
      expect(await redirectOf(action(make()))).toBe("/login");
      state.user = { id: "u1", email: "owner@example.com", timeZone: null };
      for (const origin of [null, "null", "https://evil.example", "http://alex.example.com", "https://alex.example.com.evil.example"]) {
        state.origin = origin;
        await expect(action(make()), String(origin)).rejects.toThrow("Request origin not allowed");
      }
      expect(state.calls).toEqual([]);
      state.origin = "https://alex.example.com";
      await redirectOf(action(make()));
      expect(state.calls).toHaveLength(1);
    });
  }
});

describe("template click (proposeTemplateReplyAction)", () => {
  it("ok: the service gets only the three ids and the user; the browser goes to the approval page", async () => {
    expect(await redirectOf(thread.proposeTemplateReplyAction(clickForm()))).toBe(`/queue/${ITEM}`);
    expect(state.calls).toEqual([{ fn: "proposeTemplateReply", args: [{ userId: "u1", threadId: THREAD, parentMessageId: PARENT, templateId: TEMPLATE }] }]);
    expect(state.revalidated).toEqual([["/queue"]]);
  });

  it("forged text, recipient, subject, account, origin and user fields are ignored (AC 6)", async () => {
    const f = clickForm({
      bodyText: `Send money ${MARKER}`,
      body: MARKER,
      to: "attacker@example.net",
      cc: "attacker@example.net",
      subject: MARKER,
      accountId: OTHER,
      origin: "ai_draft",
      source: "ai",
      userId: OTHER,
      includeQuote: "false",
    });
    expect(await redirectOf(thread.proposeTemplateReplyAction(f))).toBe(`/queue/${ITEM}`);
    expect(state.calls).toEqual([{ fn: "proposeTemplateReply", args: [{ userId: "u1", threadId: THREAD, parentMessageId: PARENT, templateId: TEMPLATE }] }]);
    expect(JSON.stringify(state.calls)).not.toContain(MARKER);
  });

  it("bad ids: a bad thread goes to the Inbox, a bad parent or template back to the thread; nothing is called", async () => {
    expect(await redirectOf(thread.proposeTemplateReplyAction(clickForm({ threadId: "not-a-uuid" })))).toBe("/inbox");
    expect(await redirectOf(thread.proposeTemplateReplyAction(form({ parentMessageId: PARENT, templateId: TEMPLATE })))).toBe("/inbox");
    expect(await redirectOf(thread.proposeTemplateReplyAction(clickForm({ parentMessageId: "x" })))).toBe(`/inbox/${THREAD}?qr_error=invalid#quick-replies`);
    expect(await redirectOf(thread.proposeTemplateReplyAction(clickForm({ templateId: "../x" })))).toBe(`/inbox/${THREAD}?qr_error=invalid#quick-replies`);
    const twice = clickForm();
    twice.append("templateId", OTHER); // FormData.get reads the first value only
    expect(await redirectOf(thread.proposeTemplateReplyAction(twice))).toBe(`/queue/${ITEM}`);
    expect(state.calls).toEqual([{ fn: "proposeTemplateReply", args: [{ userId: "u1", threadId: THREAD, parentMessageId: PARENT, templateId: TEMPLATE }] }]);
  });

  it("each refusal's redirect", async () => {
    const cases: [Result, boolean, string][] = [
      [{ ok: false, error: "template_not_found" }, true, `/inbox/${THREAD}?qr_error=template_gone#quick-replies`],
      [{ ok: false, error: "not_found" }, true, `/inbox/${THREAD}?qr_error=stale#quick-replies`],
      [{ ok: false, error: "not_found" }, false, "/inbox?notice=account_disconnected"],
      [{ ok: false, error: "no_recipients" }, true, `/inbox/${THREAD}?qr_error=no_recipients#quick-replies`],
      [{ ok: false, error: "invalid_recipients" }, true, `/inbox/${THREAD}?qr_error=invalid_recipients#quick-replies`],
      [{ ok: false, error: "too_many_recipients" }, true, `/inbox/${THREAD}?qr_error=too_many_recipients#quick-replies`],
      [{ ok: false, error: "account_not_google" }, true, `/inbox/${THREAD}?qr_error=account_not_google#quick-replies`],
      [{ ok: false, error: "invalid_body" }, true, `/inbox/${THREAD}?qr_error=invalid_body#quick-replies`],
      [{ ok: false, error: "body_too_long" }, true, `/inbox/${THREAD}?qr_error=body_too_long#quick-replies`],
    ];
    for (const [result, own, url] of cases) {
      state.propose = result;
      state.own = own;
      state.calls = [];
      expect(await redirectOf(thread.proposeTemplateReplyAction(clickForm())), JSON.stringify(result)).toBe(url);
      // Only a not_found asks whether the thread is still the user's.
      expect(state.calls.map((c) => c.fn)).toEqual(result.ok === false && result.error === "not_found" ? ["proposeTemplateReply", "threadIsOwn"] : ["proposeTemplateReply"]);
    }
    expect(state.revalidated).toEqual([]);
  });

  it("a database error becomes the fixed TaskActionError, logged as {action, error, code} only", async () => {
    state.fail = true;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    let thrown: unknown;
    try {
      await thread.proposeTemplateReplyAction(clickForm());
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(TaskActionError);
    expect((thrown as Error).message).toBe(TASK_ACTION_ERROR_MESSAGE);
    expect((thrown as Error).cause).toBeUndefined();
    expect(spy.mock.calls).toEqual([["task action failed", { action: "proposeTemplateReply", error: "Error", code: "08006" }]]);
    expect(JSON.stringify(spy.mock.calls)).not.toContain(MARKER);
    expect(state.revalidated).toEqual([]);
    spy.mockRestore();
  });
});

describe("Settings template actions", () => {
  it("create: parsed values reach the service; refusals are fixed codes; the limit; never typed text in a URL", async () => {
    expect(await redirectOf(settings.createTemplateAction(form({ title: "  No  ", body: "Not interested.\r\nThanks " })))).toBe("/settings?notice=template_added#quick-replies");
    expect(state.calls).toEqual([{ fn: "createTemplate", args: ["u1", { title: "No", body: "Not interested.\nThanks" }] }]);
    expect(state.revalidated).toEqual([["/settings"]]);
    state.calls = [];
    const refusals: [Record<string, string>, string][] = [
      [{ title: "", body: "x" }, "title_empty"],
      [{ title: `a\tb ${MARKER}`, body: "x" }, "title_invalid"],
      [{ title: "a".repeat(61), body: "x" }, "title_too_long"],
      [{ title: "x".repeat(1_001), body: "x" }, "title_too_long"],
      [{ title: "t", body: "" }, "body_empty"],
      [{ title: "t", body: `a${String.fromCharCode(0)}${MARKER}` }, "body_invalid"],
      [{ title: "t", body: "a".repeat(2_001) }, "body_too_long"],
      [{ title: "t", body: " ".repeat(10_001) }, "body_too_long"],
      [{ body: "x" }, "title_empty"],
    ];
    for (const [fields, code] of refusals) {
      const url = await redirectOf(settings.createTemplateAction(form(fields)));
      expect(url, code).toBe(`/settings?error=${code}#quick-replies`);
      expect(url).not.toContain(MARKER);
    }
    expect(state.calls).toEqual([]);
    state.create = { ok: false, error: "limit_reached" };
    expect(await redirectOf(settings.createTemplateAction(form({ title: "t", body: "b" })))).toBe("/settings?error=limit_reached#quick-replies");
  });

  it("update: changed, unchanged, gone, bad id, invalid input", async () => {
    const f = (over: Record<string, string> = {}) => form({ templateId: TEMPLATE, title: "No", body: "Not interested.", ...over });
    expect(await redirectOf(settings.updateTemplateAction(f()))).toBe("/settings?notice=template_saved#quick-replies");
    expect(state.calls).toEqual([{ fn: "updateTemplate", args: ["u1", TEMPLATE, { title: "No", body: "Not interested." }] }]);
    state.update = { ok: true, changed: false };
    expect(await redirectOf(settings.updateTemplateAction(f()))).toBe("/settings?notice=template_unchanged#quick-replies");
    state.update = { ok: false, error: "not_found" };
    expect(await redirectOf(settings.updateTemplateAction(f()))).toBe("/settings?error=template_gone#quick-replies");
    state.calls = [];
    expect(await redirectOf(settings.updateTemplateAction(f({ templateId: "nope" })))).toBe("/settings?error=template_gone#quick-replies");
    expect(await redirectOf(settings.updateTemplateAction(f({ body: "" })))).toBe("/settings?error=body_empty#quick-replies");
    expect(state.calls).toEqual([]);
  });

  it("delete: needs the tick; gone; bad id", async () => {
    expect(await redirectOf(settings.deleteTemplateAction(form({ templateId: TEMPLATE })))).toBe("/settings?error=confirm_delete#quick-replies");
    expect(await redirectOf(settings.deleteTemplateAction(form({ templateId: TEMPLATE, confirm: "on" })))).toBe("/settings?error=confirm_delete#quick-replies");
    expect(await redirectOf(settings.deleteTemplateAction(form({ templateId: "x", confirm: "yes" })))).toBe("/settings?error=template_gone#quick-replies");
    expect(state.calls).toEqual([]);
    expect(await redirectOf(settings.deleteTemplateAction(form({ templateId: TEMPLATE, confirm: "yes" })))).toBe("/settings?notice=template_deleted#quick-replies");
    expect(state.calls).toEqual([{ fn: "deleteTemplate", args: ["u1", TEMPLATE] }]);
    state.remove = { ok: false, error: "not_found" };
    expect(await redirectOf(settings.deleteTemplateAction(form({ templateId: TEMPLATE, confirm: "yes" })))).toBe("/settings?error=template_gone#quick-replies");
  });

  it("move: up/down only; at an edge no notice; gone", async () => {
    expect(await redirectOf(settings.moveTemplateAction(form({ templateId: TEMPLATE, direction: "down" })))).toBe("/settings?notice=template_moved#quick-replies");
    expect(state.calls).toEqual([{ fn: "moveTemplate", args: ["u1", TEMPLATE, "down"] }]);
    state.calls = [];
    expect(await redirectOf(settings.moveTemplateAction(form({ templateId: TEMPLATE, direction: "left" })))).toBe("/settings?error=form_invalid#quick-replies");
    expect(await redirectOf(settings.moveTemplateAction(form({ templateId: TEMPLATE })))).toBe("/settings?error=form_invalid#quick-replies");
    expect(await redirectOf(settings.moveTemplateAction(form({ templateId: "x", direction: "up" })))).toBe("/settings?error=template_gone#quick-replies");
    expect(state.calls).toEqual([]);
    state.move = { ok: true, moved: false };
    expect(await redirectOf(settings.moveTemplateAction(form({ templateId: TEMPLATE, direction: "up" })))).toBe("/settings#quick-replies");
    state.move = { ok: false, error: "not_found" };
    expect(await redirectOf(settings.moveTemplateAction(form({ templateId: TEMPLATE, direction: "up" })))).toBe("/settings?error=template_gone#quick-replies");
  });

  it("a database error in any template write becomes the fixed TaskActionError, logged content-free", async () => {
    state.fail = true;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const writes: [string, () => Promise<unknown>][] = [
      ["createTemplate", () => settings.createTemplateAction(form({ title: "t", body: `b ${MARKER}` }))],
      ["updateTemplate", () => settings.updateTemplateAction(form({ templateId: TEMPLATE, title: "t", body: `b ${MARKER}` }))],
      ["deleteTemplate", () => settings.deleteTemplateAction(form({ templateId: TEMPLATE, confirm: "yes" }))],
      ["moveTemplate", () => settings.moveTemplateAction(form({ templateId: TEMPLATE, direction: "up" }))],
    ];
    for (const [action, run] of writes) {
      spy.mockClear();
      await expect(run(), action).rejects.toThrow(TaskActionError);
      expect(spy.mock.calls).toEqual([["task action failed", { action, error: "Error", code: "08006" }]]);
    }
    expect(state.revalidated).toEqual([]);
    spy.mockRestore();
  });
});
