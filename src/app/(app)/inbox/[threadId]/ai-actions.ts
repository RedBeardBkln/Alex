"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { guardedAction } from "@/lib/action-errors";
import { guardedWrite } from "@/lib/tasks/errors";
import { requireActionUser } from "../../action-guard";

/**
 * Phase 2c AI actions on the thread page. Each one requires sign-in and the app's Origin
 * (requireActionUser), and loads the AI code with a dynamic import, so the page's static import
 * graph stays free of the Anthropic SDK (AC10). Nothing here sends: a draft becomes a pending
 * `source: ai` approval item, and suggested replies (QR2) are only stored and shown as text.
 */

const uuid = z.uuid();
/**
 * Send-as-assistant: the owner's choice of sender (missing means "me"). The voice is built on the
 * server. Passed on only when it is "assistant", so owner requests are exactly as before.
 */
const sendAs = z.enum(["me", "assistant"]).optional();
const chosen = (v: "me" | "assistant" | undefined) => (v === "assistant" ? { sendAs: "assistant" as const } : {});

/** The Inbox shows fixed text for this value only (src/app/(app)/inbox/page.tsx). */
const ACCOUNT_DISCONNECTED_NOTICE = "/inbox?notice=account_disconnected";

function field(formData: FormData, name: string): string | undefined {
  const v = formData.get(name);
  return typeof v === "string" ? v : undefined;
}

export async function draftReplyAction(formData: FormData) {
  const user = await requireActionUser();
  const input = z
    .object({
      threadId: uuid,
      mode: z.enum(["reply", "all"]).default("reply"),
      instruction: z.string().max(4_000).default(""),
      sendAs,
    })
    .parse({ threadId: field(formData, "threadId"), mode: field(formData, "mode"), instruction: field(formData, "instruction"), sendAs: field(formData, "sendAs") });
  const { draftReplyNow } = await import("@/lib/ai/runtime");
  // H2a (B1): the draft call writes (ledger, approval item); a failure is logged content-free.
  const result = await guardedAction("draftReply", () =>
    draftReplyNow({ userId: user.id, threadId: input.threadId, mode: input.mode, instruction: input.instruction || null, ...chosen(input.sendAs) }),
  );
  // O2 (owner Q7): the thread page 404s once its account is disconnected, so both answers go to the
  // Inbox with a fixed notice (since O1, not_found also means the thread or its account is gone).
  if (!result.ok && (result.code === "account_disconnected" || result.code === "not_found")) redirect(ACCOUNT_DISCONNECTED_NOTICE);
  if (!result.ok) redirect(`/inbox/${input.threadId}?ai_error=${result.code}#ai`);
  revalidatePath("/queue");
  redirect(`/queue/${result.itemId}`);
}

export async function triageThreadAction(formData: FormData) {
  const user = await requireActionUser();
  const threadId = uuid.parse(field(formData, "threadId"));
  const { triageThreadOnDemand } = await import("@/lib/ai/runtime");
  const outcome = await guardedAction("triageThread", () => triageThreadOnDemand(user.id, threadId));
  if (outcome === "account_disconnected") redirect(ACCOUNT_DISCONNECTED_NOTICE);
  revalidatePath(`/inbox/${threadId}`);
  redirect(`/inbox/${threadId}?ai_triage=${outcome}#ai`);
}

/**
 * "Suggest replies" (QR2, plan B.6): one Haiku call over this thread; the suggestions are stored and
 * shown on the thread page. Only the thread id is read from the form. The closing write binds the
 * suggestion text, so the call is wrapped by guardedWrite (a database error is logged content-free
 * and replaced by a fixed error). Every redirect is outside the wrapped call.
 */
export async function suggestRepliesAction(formData: FormData) {
  const user = await requireActionUser();
  const thread = uuid.safeParse(field(formData, "threadId"));
  if (!thread.success) redirect("/inbox");
  const threadId = thread.data;
  const sender = sendAs.safeParse(field(formData, "sendAs"));
  if (!sender.success) redirect(`/inbox/${threadId}?sr_error=sender_invalid#suggested-replies`);
  const { suggestRepliesNow } = await import("@/lib/ai/runtime");
  const result = await guardedWrite("suggestReplies", () => suggestRepliesNow({ userId: user.id, threadId, ...chosen(sender.data) }));
  // As for drafts: the thread page 404s once its account is disconnected or the thread is gone.
  if (!result.ok && (result.code === "account_disconnected" || result.code === "not_found")) redirect(ACCOUNT_DISCONNECTED_NOTICE);
  revalidatePath(`/inbox/${threadId}`);
  redirect(result.ok ? `/inbox/${threadId}?sr=ready#suggested-replies` : `/inbox/${threadId}?sr_error=${result.code}#suggested-replies`);
}
