import { beforeEach, describe, expect, it, vi } from "vitest";
import "./setup-env";

// Send-as-assistant Server Actions (coder), plan §4.2 and §9: the Settings assistant actions need
// sign-in and the strict Origin check before anything else; they read only the account id and the
// typed fields; refusals are fixed codes in the URL (typed text never in a URL); a database error is
// replaced by the fixed error (guardedWrite). The queue and AI actions read only `sendAs` and pass it
// through. next/*, the session, the database and the services are mocked.

const MARKER = "SECRET-ASSISTANT-MARKER-4b2e";
const ACCOUNT = "00000000-0000-4000-8000-000000000021";
const THREAD = "00000000-0000-4000-8000-000000000022";
const PARENT = "00000000-0000-4000-8000-000000000023";

const state = vi.hoisted(() => ({
  origin: "https://alex.example.com" as string | null,
  user: null as { id: string; email: string; timeZone: string | null } | null,
  fail: false,
  calls: [] as { fn: string; args: unknown[] }[],
  result: null as unknown,
  approve: null as unknown,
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
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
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
vi.mock("@/lib/assistant/service", () => {
  const fn = (name: string) => async (...args: unknown[]) => {
    state.calls.push({ fn: name, args: args.slice(1) });
    if (state.fail) throw dbError();
    return state.result;
  };
  return {
    saveAssistant: fn("saveAssistant"),
    recheckAssistant: fn("recheckAssistant"),
    enableAssistant: fn("enableAssistant"),
    disableAssistant: fn("disableAssistant"),
    removeAssistant: fn("removeAssistant"),
  };
});
vi.mock("@/lib/approvals/service", async (orig) => ({
  ...(await orig<object>()),
  proposeReply: async (...args: unknown[]) => {
    state.calls.push({ fn: "proposeReply", args: args.slice(1) });
    return { ok: false, error: "assistant_unavailable" };
  },
}));
// Round 3 (review N1): the approve action with a stubbed approveAndSend, to check the notice it picks.
vi.mock("@/lib/approvals/execute", async (orig) => ({
  ...(await orig<object>()),
  approveAndSend: async () => state.approve,
}));
vi.mock("@/lib/approvals/runtime", async (orig) => ({
  ...(await orig<object>()),
  approvalExecutorDeps: () => ({}),
  messageIdHost: () => "alex.example.com",
}));

const settings = await import("@/app/(app)/settings/actions");
const queue = await import("@/app/(app)/queue/actions");
const { TASK_ACTION_ERROR_MESSAGE } = await import("@/lib/tasks/errors");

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
const FIELDS = { aliasAddress: "sam@example.com", displayName: "Sam", title: "Executive Assistant", company: "Example Company", website: "example.com", ownerReference: "Ms Example" };
const OK = { ok: true, state: "verified", code: null, enabled: false, warnings: { treatAsAlias: true, hasReplyTo: false }, created: true, changed: true };

const ACTIONS: [string, (f: FormData) => Promise<unknown>, () => FormData][] = [
  ["saveAssistantAction", settings.saveAssistantAction, () => form({ accountId: ACCOUNT, ...FIELDS })],
  ["recheckAssistantAction", settings.recheckAssistantAction, () => form({ accountId: ACCOUNT })],
  ["enableAssistantAction", settings.enableAssistantAction, () => form({ accountId: ACCOUNT })],
  ["disableAssistantAction", settings.disableAssistantAction, () => form({ accountId: ACCOUNT })],
  ["removeAssistantAction", settings.removeAssistantAction, () => form({ accountId: ACCOUNT, confirm: "yes" })],
];

beforeEach(() => {
  state.origin = "https://alex.example.com";
  state.user = { id: "u1", email: "owner@example.com", timeZone: null };
  state.fail = false;
  state.calls = [];
  state.result = OK;
});

describe("the Settings assistant actions", () => {
  for (const [name, action, make] of ACTIONS) {
    it(`${name}: sign-in and the Origin first, then one call with the user's id and the account id`, async () => {
      state.user = null;
      expect(await redirectOf(action(make()))).toBe("/login");
      state.user = { id: "u1", email: "owner@example.com", timeZone: null };
      for (const origin of [null, "null", "https://evil.example", "http://alex.example.com"]) {
        state.origin = origin;
        await expect(action(make())).rejects.toThrow();
      }
      expect(state.calls).toEqual([]);
      state.origin = "https://alex.example.com";
      const url = await redirectOf(action(make()));
      expect(url).toMatch(/^\/settings\?notice=assistant_[a-z_]+(&warn=[a-z_]+)?#assistant$/);
      expect(state.calls).toHaveLength(1);
      expect(state.calls[0]!.args[0]).toMatchObject({ userId: "u1", accountId: ACCOUNT });
      // A bad account id never reaches the service.
      state.calls = [];
      expect(await redirectOf(action(form({ ...Object.fromEntries(make()), accountId: "x" })))).toBe("/settings?error=assistant_form_invalid#assistant");
      expect(state.calls).toEqual([]);
    });
  }

  it("save: typed fields parsed on the server; refusals are fixed codes and nothing typed reaches the URL", async () => {
    await redirectOf(settings.saveAssistantAction(form({ accountId: ACCOUNT, ...FIELDS, extra: MARKER, enabled: "true" })));
    expect(state.calls[0]!.args[0]).toEqual({ userId: "u1", accountId: ACCOUNT, fields: FIELDS });
    state.calls = [];
    for (const [over, code] of [
      [{ displayName: `${MARKER}<x>` }, "assistant_name_invalid"],
      [{ website: `https://${MARKER}.example.com:8080` }, "assistant_website_invalid"],
      [{ aliasAddress: `${MARKER}` }, "assistant_alias_invalid"],
      [{ ownerReference: "" }, "assistant_reference_empty"],
    ] as const) {
      const url = await redirectOf(settings.saveAssistantAction(form({ accountId: ACCOUNT, ...FIELDS, ...over })));
      expect(url).toBe(`/settings?error=${code}#assistant`);
      expect(url).not.toContain(MARKER);
    }
    expect(state.calls).toEqual([]);
    state.result = { ok: false, error: "assistant_alias_own" };
    expect(await redirectOf(settings.saveAssistantAction(form({ accountId: ACCOUNT, ...FIELDS })))).toBe("/settings?error=assistant_alias_own#assistant");
  });

  it("the advisories come back as fixed codes (owner Q4 a: a warning, not a block)", async () => {
    for (const [warnings, warn] of [
      [{ treatAsAlias: false, hasReplyTo: false }, "&warn=treat_as_alias"],
      [{ treatAsAlias: true, hasReplyTo: true }, "&warn=reply_to"],
      [{ treatAsAlias: false, hasReplyTo: true }, "&warn=treat_as_alias_reply_to"],
      [{ treatAsAlias: true, hasReplyTo: false }, ""],
      [null, ""],
    ] as const) {
      state.result = { ...OK, warnings };
      expect(await redirectOf(settings.saveAssistantAction(form({ accountId: ACCOUNT, ...FIELDS })))).toBe(`/settings?notice=assistant_saved${warn}#assistant`);
    }
  });

  it("Round 3 (review F1): a definite check without the alias entry (not_found, mismatch, primary) or a failed one gives no warning", async () => {
    for (const action of [settings.saveAssistantAction, settings.recheckAssistantAction, settings.enableAssistantAction]) {
      for (const st of ["not_found", "mismatch", "primary"]) {
        state.result = { ...OK, state: st, warnings: null };
        expect(await redirectOf(action(form({ accountId: ACCOUNT, ...FIELDS })))).not.toContain("&warn=");
      }
      state.result = { ...OK, code: "http_503:backendError", warnings: null };
      expect(await redirectOf(action(form({ accountId: ACCOUNT, ...FIELDS })))).not.toContain("&warn=");
    }
  });

  it("remove needs the tick; a database error is the fixed error, without the original message", async () => {
    expect(await redirectOf(settings.removeAssistantAction(form({ accountId: ACCOUNT })))).toBe("/settings?error=assistant_confirm_remove#assistant");
    expect(state.calls).toEqual([]);
    state.fail = true;
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const err = await settings.saveAssistantAction(form({ accountId: ACCOUNT, ...FIELDS })).catch((e: unknown) => e);
      expect((err as Error).message).toBe(TASK_ACTION_ERROR_MESSAGE);
      expect(JSON.stringify(spy.mock.calls)).not.toContain(MARKER);
      expect(JSON.stringify(spy.mock.calls)).not.toContain("sam@example.com");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("the reply action reads only sendAs (me|assistant) and passes it through", () => {
  const reply = (over: Record<string, string>) =>
    form({ threadId: THREAD, parentMessageId: PARENT, to: "alice@example.org", subject: "Re: x", bodyText: "Hi", ...over });

  it("assistant and the default me reach proposeReply; forged sender fields are ignored; a refused save keeps the choice", async () => {
    const r = await queue.proposeReplyFormAction(null, reply({ sendAs: "assistant", senderAddress: "evil@example.org", fromName: "Evil", signature: MARKER }));
    expect(state.calls[0]!.args[0]).toMatchObject({ sendAs: "assistant" });
    expect(JSON.stringify(state.calls[0]!.args)).not.toContain(MARKER);
    expect(JSON.stringify(state.calls[0]!.args)).not.toContain("evil@example.org");
    expect(r).toMatchObject({ error: "assistant_unavailable", values: { sendAs: "assistant" } });
    // "me" (or nothing) isn't passed on: owner saves call the service exactly as before.
    await queue.proposeReplyFormAction(null, reply({}));
    expect(state.calls[1]!.args[0]).not.toHaveProperty("sendAs");
    const refused = await queue.proposeReplyFormAction(null, reply({ sendAs: "me" }));
    expect(state.calls[2]!.args[0]).not.toHaveProperty("sendAs");
    expect((refused as { values: object }).values).not.toHaveProperty("sendAs");
    await expect(queue.proposeReplyFormAction(null, reply({ sendAs: "owner" }))).rejects.toThrow();
    expect(state.calls).toHaveLength(3);
  });
});

describe("Round 3 (review N1): the approve notice for a sender refusal", () => {
  const ITEM = "00000000-0000-4000-8000-000000000024";
  const approve = () => queue.approveItemAction(form({ itemId: ITEM, revision: "2", contentHash: "a".repeat(64) }));
  it("sender_unavailable and sender_check_failed get their own notices; other outcomes are unchanged", async () => {
    const executed = (outcome: object) => ({ kind: "executed", outcome });
    for (const [result, notice] of [
      [executed({ kind: "failed", code: "sender_unavailable", status: null }), "sender_unavailable"],
      [executed({ kind: "failed", code: "sender_check_failed", status: null }), "sender_check_failed"],
      [executed({ kind: "failed", code: "gmail_5xx", status: 503 }), "failed"],
      [executed({ kind: "failed", code: "hash_mismatch", status: null }), "failed"],
      [executed({ kind: "succeeded", gmailMessageId: "m1" }), "sent"],
      [executed({ kind: "unknown", code: "timeout", status: null }), "unknown"],
      [{ kind: "not_claimed" }, "in_progress"],
      [{ kind: "approval", result: { kind: "blocked", reason: "assistant_unavailable" } }, "assistant_unavailable"],
      [{ kind: "approval", result: { kind: "stale" } }, "stale"],
    ] as const) {
      state.approve = result;
      expect(await redirectOf(approve())).toBe(`/queue/${ITEM}?notice=${notice}`);
    }
  });
});

describe("Settings section and the Send-as radio render identity values as text only", () => {
  it("escapes values, shows the signature preview, the state text, the domain advisory and the radio's two choices", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { AssistantSection, assistantWarning } = await import("@/app/(app)/settings/assistant-section");
    const { SendAsRadio } = await import("@/app/(app)/send-as-ui");
    const row = {
      accountId: ACCOUNT,
      enabled: false,
      aliasAddress: "sam@other.example",
      displayName: "<b>Sam</b>",
      title: "Executive Assistant",
      company: "Example & Co",
      website: "example.com",
      ownerReference: "Ms Example",
      aliasState: "pending" as const,
      aliasErrorCode: null,
      aliasCheckedAt: new Date(Date.UTC(2026, 11, 4)),
    };
    const html = renderToStaticMarkup(
      AssistantSection({ accounts: [{ id: ACCOUNT, email: "work@example.com", label: "business", active: true }], identities: new Map([[ACCOUNT, row]]) }),
    );
    expect(html).not.toContain("<b>Sam</b>");
    expect(html).toContain("&lt;b&gt;Sam&lt;/b&gt;\nExecutive Assistant, Example &amp; Co\nexample.com");
    expect(html).toContain("waiting for verification");
    expect(html).toContain("isn&#x27;t on this account&#x27;s domain");
    expect(html).toContain('name="ownerReference"');
    expect(html).toMatch(/<button disabled=""[^>]*>Turn on<\/button>/);
    expect(assistantWarning("treat_as_alias")).toContain("Treat as an alias");
    expect(assistantWarning("x")).toBeNull();
    const radio = renderToStaticMarkup(SendAsRadio({ ownerAddress: "work@example.com", assistant: { name: "<i>Sam</i>", address: "sam@example.com" }, value: "me" }));
    expect(radio).not.toContain("<i>Sam</i>");
    const inputs = [...radio.matchAll(/<input[^>]*>/g)].map((m) => m[0]).filter((t) => t.includes('name="sendAs"'));
    expect(inputs.map((t) => [/value="([a-z]+)"/.exec(t)![1], t.includes('checked=""')])).toEqual([
      ["me", true],
      ["assistant", false],
    ]);
  });

  it("Round 3 (review N3): Suggest again keeps the sender of the current set, while the assistant is available", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { SuggestedReplies } = await import("@/app/(app)/inbox/[threadId]/suggested-replies");
    const S = "00000000-0000-4000-8000-000000000025";
    const assistant = { name: "Sam", address: "sam@example.com" };
    const checked = (html: string) =>
      [...html.matchAll(/<input[^>]*>/g)].map((m) => m[0]).filter((t) => t.includes('name="sendAs"') && t.includes('checked=""')).map((t) => /value="([a-z]+)"/.exec(t)![1]);
    const render = (sender: "me" | "assistant" | undefined, parent = PARENT, a: typeof assistant | null = assistant) =>
      renderToStaticMarkup(
        SuggestedReplies({
          threadId: THREAD,
          parentMessageId: PARENT,
          set: { id: S, threadId: THREAD, parentMessageId: parent, suggestions: ["Yes."], ...(sender ? { sender } : {}), createdAt: new Date() },
          configured: true,
          capped: false,
          ownerAddress: "work@example.com",
          assistant: a,
        }),
      );
    expect(checked(render("assistant"))).toEqual(["assistant"]);
    expect(render("assistant")).toContain("Suggest again");
    expect(checked(render("me"))).toEqual(["me"]);
    expect(checked(render(undefined))).toEqual(["me"]);
    // An outdated set (another parent) is not "current": the default stays Me.
    expect(checked(render("assistant", "00000000-0000-4000-8000-000000000026"))).toEqual(["me"]);
    // The assistant unavailable: no radio at all.
    expect(checked(render("assistant", PARENT, null))).toEqual([]);
  });

  it("Round 3 (review S1/O8): both name messages say invisible characters such as joiners aren't allowed", async () => {
    const { ASSISTANT_ERRORS } = await import("@/app/(app)/settings/assistant-section");
    for (const code of ["assistant_name_invalid", "assistant_reference_invalid"]) expect(ASSISTANT_ERRORS[code]).toContain("invisible characters such as joiners aren't allowed");
  });

  it("owner Round 2 Q7: both name messages mention the straight and the curly apostrophe", async () => {
    const { ASSISTANT_ERRORS } = await import("@/app/(app)/settings/assistant-section");
    for (const code of ["assistant_name_invalid", "assistant_reference_invalid"]) {
      expect(ASSISTANT_ERRORS[code]).toContain(`full stops, apostrophes (' or ${String.fromCharCode(0x2019)}) and hyphens`);
    }
  });
});
