import { beforeEach, describe, expect, it, vi } from "vitest";
import "./setup-env";

// QR2 tester (2026-12-02): the `?sr_error=` codes the two new actions produce, read back through the
// section's fixed message map. Plan B.6 gives two different texts for two different failures that
// both use the key `invalid`: the generation outcome ("The AI's answer couldn't be used. ...") and
// the click with a bad set id or index ("That suggestion couldn't be used. Reload the page ...").
// Each failure must show its own approved text. Mocks as tests/qr2-actions.test.ts.

const THREAD = "00000000-0000-4000-8000-000000000031";

const state = vi.hoisted(() => ({ suggest: null as unknown as { ok: false; code: string } }));

class Redirect extends Error {
  constructor(public readonly url: string) {
    super(`redirect ${url}`);
  }
}

vi.mock("next/headers", () => ({ headers: async () => new Headers({ origin: "https://alex.example.com" }) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirect(url);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/session", () => ({ requireUser: async () => ({ id: "u1", email: "owner@example.com", timeZone: null }) }));
vi.mock("@/db", async (orig) => ({ ...(await orig<object>()), db: () => ({}) }));
vi.mock("@/lib/approvals/service", () => ({
  proposeTemplateReply: async () => {
    throw new Error("not used");
  },
  proposeSuggestedReply: async () => {
    throw new Error("must not be reached for a bad index");
  },
  threadIsOwn: async () => true,
}));
vi.mock("@/lib/ai/runtime", () => ({ suggestRepliesNow: async () => state.suggest }));

const qr = await import("@/app/(app)/inbox/[threadId]/quick-reply-actions");
const ai = await import("@/app/(app)/inbox/[threadId]/ai-actions");
const { suggestError } = await import("@/app/(app)/inbox/[threadId]/suggested-replies");

async function srErrorOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof Redirect) return new URL(e.url, "https://alex.example.com").searchParams.get("sr_error") ?? "";
    throw e;
  }
  throw new Error("no redirect");
}
const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  return f;
};

beforeEach(() => {
  process.env.APP_URL = "https://alex.example.com";
});

describe("sr_error texts: each failure shows its own approved text (plan B.6)", () => {
  it("generation `invalid` (schema-invalid or max_tokens answer) shows the plan's generation text", async () => {
    state.suggest = { ok: false, code: "invalid" };
    const code = await srErrorOf(ai.suggestRepliesAction(form({ threadId: THREAD })));
    expect(suggestError(code)).toBe("The AI's answer couldn't be used. Try again, or write the reply yourself.");
  });

  it("a click with a bad index shows the plan's click text", async () => {
    const code = await srErrorOf(qr.proposeSuggestedReplyAction(form({ threadId: THREAD, suggestionId: "00000000-0000-4000-8000-000000000032", index: "7" })));
    expect(suggestError(code)).toBe("That suggestion couldn't be used. Reload the page and try again.");
  });

  it("every other generation code maps to its plan text", async () => {
    const plan: Record<string, string> = {
      capped: "Today's AI suggestion limit is reached. It resets at midnight UTC.",
      in_flight: "Suggestions for this conversation are already being written. Wait a few seconds, then reload.",
      refused: "The AI declined to suggest replies for this conversation. Write the reply yourself or use a quick reply.",
      no_usable:
        "None of the AI's suggestions could be used (Alex drops suggestions with links, addresses or long numbers). Try again, or write the reply yourself.",
      error: "AI suggestions failed; try again later.",
      stale: "The conversation changed while Alex was suggesting replies. Nothing was saved. Try again.",
      not_configured: "AI not configured.",
    };
    for (const [c, text] of Object.entries(plan)) {
      state.suggest = { ok: false, code: c };
      expect(suggestError(await srErrorOf(ai.suggestRepliesAction(form({ threadId: THREAD })))), c).toBe(text);
    }
  });
});
