"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { db } from "@/db";
import { proposeSuggestedReply, proposeTemplateReply, threadIsOwn } from "@/lib/approvals/service";
import { guardedWrite } from "@/lib/tasks/errors";
import { requireActionUser } from "../../action-guard";

/**
 * Quick replies (QR1, plan A.6): a template click on the thread page. Sign-in plus the strict
 * Origin check first. Only three ids are read from the form: the thread, the parent message the
 * page showed as newest, and the template. Any other posted field (text, recipients, subject,
 * account, origin) is never read. The body is the stored template's text and the rest is computed
 * in code (proposeTemplateReply). Nothing is sent: the result is a pending reply, and the browser
 * goes to its approval page.
 *
 * The insert binds the payload (the template text and the quoted message), so the write is wrapped
 * by guardedWrite: a database error is logged content-free and replaced by a fixed error. Every
 * redirect is outside the wrapped call.
 */

const uuid = z.uuid();

/** The Inbox shows fixed text for this value only (src/app/(app)/inbox/page.tsx). */
const ACCOUNT_DISCONNECTED_NOTICE = "/inbox?notice=account_disconnected";

function field(formData: FormData, name: string): string | undefined {
  const v = formData.get(name);
  return typeof v === "string" ? v : undefined;
}

const back = (threadId: string, code: string) => `/inbox/${threadId}?qr_error=${code}#quick-replies`;

export async function proposeTemplateReplyAction(formData: FormData) {
  const user = await requireActionUser();
  const thread = uuid.safeParse(field(formData, "threadId"));
  if (!thread.success) redirect("/inbox");
  const threadId = thread.data;
  const ids = z.object({ parentMessageId: uuid, templateId: uuid }).safeParse({
    parentMessageId: field(formData, "parentMessageId"),
    templateId: field(formData, "templateId"),
  });
  if (!ids.success) redirect(back(threadId, "invalid"));
  const { parentMessageId, templateId } = ids.data;
  const result = await guardedWrite("proposeTemplateReply", () => proposeTemplateReply(db(), { userId: user.id, threadId, parentMessageId, templateId }));
  if (result.ok) {
    revalidatePath("/queue");
    redirect(`/queue/${result.itemId}`);
  }
  if (result.error === "template_not_found") redirect(back(threadId, "template_gone"));
  if (result.error === "not_found") {
    // The thread page 404s once its account is disconnected or the thread is deleted, so those go
    // to the Inbox with the fixed notice; otherwise the posted parent is no longer in the thread.
    // A read that binds only ids, so it isn't wrapped.
    const own = await threadIsOwn(db(), user.id, threadId);
    redirect(own ? back(threadId, "stale") : ACCOUNT_DISCONNECTED_NOTICE);
  }
  redirect(back(threadId, result.error));
}

const backSuggested = (threadId: string, code: string) => `/inbox/${threadId}?sr_error=${code}#suggested-replies`;

/**
 * Suggested replies (QR2, plan B.6): a click on an AI suggestion. Sign-in plus the strict Origin
 * check first. Only the thread id, the suggestion set id and the index are read from the form; the
 * text is the stored suggestion and everything else is computed in code (proposeSuggestedReply).
 * Nothing is sent: the result is a pending reply, and the browser goes to its approval page.
 */
export async function proposeSuggestedReplyAction(formData: FormData) {
  const user = await requireActionUser();
  const thread = uuid.safeParse(field(formData, "threadId"));
  if (!thread.success) redirect("/inbox");
  const threadId = thread.data;
  // The index as exactly "0", "1" or "2" (z.coerce would read an empty field as 0).
  const ids = z.object({ suggestionId: uuid, index: z.enum(["0", "1", "2"]).transform(Number) }).safeParse({
    suggestionId: field(formData, "suggestionId"),
    index: field(formData, "index"),
  });
  if (!ids.success) redirect(backSuggested(threadId, "suggestion_invalid"));
  const { suggestionId, index } = ids.data;
  const result = await guardedWrite("proposeSuggestedReply", () => proposeSuggestedReply(db(), { userId: user.id, threadId, suggestionId, index }));
  if (result.ok) {
    revalidatePath("/queue");
    redirect(`/queue/${result.itemId}`);
  }
  if (result.error === "suggestion_not_found") redirect(backSuggested(threadId, "suggestion_gone"));
  if (result.error === "suggestion_stale") redirect(backSuggested(threadId, "suggestion_stale"));
  if (result.error === "not_found") {
    // As for templates: account disconnected or thread deleted goes to the Inbox notice; otherwise
    // the thread has no visible message any more, so the set no longer applies.
    const own = await threadIsOwn(db(), user.id, threadId);
    redirect(own ? backSuggested(threadId, "suggestion_stale") : ACCOUNT_DISCONNECTED_NOTICE);
  }
  redirect(backSuggested(threadId, result.error));
}
