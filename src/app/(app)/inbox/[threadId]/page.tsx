import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { db } from "@/db";
import { replyContext, replyFormDefaults } from "@/lib/approvals/service";
import { getThreadView, latestThreadTriage, type ThreadView } from "@/lib/gmail/store";
import { currentSignature } from "@/lib/signatures/store";
import { assistantFor } from "@/lib/assistant/store";
import { threadDismissalState } from "@/lib/inbox/dismissals";
import { listTemplates } from "@/lib/quick-replies/templates";
import { latestSuggestions } from "@/lib/quick-replies/suggestions";
import { quickReplyParentId } from "@/lib/quick-replies/view";
import { requireUser } from "@/lib/session";
import { LocalTime } from "../../../local-time";
import { MessageBody } from "./message-body";
import { ReplyForm } from "./reply-form";
import { AiPanel } from "./ai-panel";
import { QuickReplies } from "./quick-replies";
import { SuggestedReplies } from "./suggested-replies";
import { aiConfigured } from "@/lib/ai-ledger/config";
import { capState } from "@/lib/ai-ledger/ledger";
import { effectiveZone } from "@/lib/tasks/time";
import { subjectPrefill, taskErrorMessage } from "@/lib/tasks/validate";
import { createTaskFromThreadAction } from "../../tasks/actions";
import { EMPTY_TASK_FIELDS, TaskFields } from "../../tasks/task-fields";
import { DISMISS_NOTICES } from "../dismiss-notices";
import { DismissArchiveButtons, RestoreButton } from "../thread-buttons";

export const dynamic = "force-dynamic";
/** The AI actions run from this page: an Opus draft with a 90 s timeout (plan §7), suggested replies with 30 s (QR2). */
export const maxDuration = 120;

const HIDDEN_LABELS = ["TRASH", "SPAM"];

function formatSize(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default async function ThreadPage({
  params,
  searchParams,
}: {
  params: Promise<{ threadId: string }>;
  searchParams: Promise<{ remote?: string; reply?: string; error?: string; ai_error?: string; ai_triage?: string; task?: string; task_error?: string; qr_error?: string; sr_error?: string; notice?: string }>;
}) {
  const user = await requireUser();
  const { threadId } = await params;
  const { remote, reply, error, ai_error: aiError, ai_triage: aiTriage, task, task_error: taskError, qr_error: qrError, sr_error: srError, notice: noticeKey } = await searchParams;
  if (!z.uuid().safeParse(threadId).success) notFound();
  const view = await getThreadView(db(), user.id, threadId);
  if (!view) notFound();

  const visible = view.messages.filter((m) => !m.labelIds.some((l) => HIDDEN_LABELS.includes(l)));
  const hidden = view.messages.length - visible.length;
  const replyMode = reply === "all" ? "all" : reply ? "reply" : null;
  const ctx = replyMode ? await replyContext(db(), user.id, threadId) : null;
  const configured = aiConfigured();
  // Phase T: "Add task" (owner-initiated, owner Q6). The title starts as the stripped subject.
  const taskMode = task === "1";
  const zone = effectiveZone(user).zone;
  const taskErrorText = taskMode && typeof taskError === "string" ? taskErrorMessage(taskError, zone) : null;
  // QR1: quick replies answer the newest visible message, the one replyContext picks by default.
  const qrParentId = quickReplyParentId(visible);
  const [triage, draftCap, signature, templates, suggestionSet, suggestCap, available, dismissal] = await Promise.all([
    latestThreadTriage(db(), user.id, threadId),
    configured ? capState(db(), user.id, "draft", new Date()) : Promise.resolve({ capped: false as const }),
    // Phase email-signatures: the reply form's preview of the account's stored signature.
    ctx ? currentSignature(db(), user.id, ctx.account.id) : Promise.resolve(null),
    qrParentId ? listTemplates(db(), user.id) : Promise.resolve([]),
    // QR2: the thread's stored suggested replies (shown only while they answer qrParentId) and the cap.
    qrParentId ? latestSuggestions(db(), user.id, threadId) : Promise.resolve(null),
    qrParentId && configured ? capState(db(), user.id, "suggest", new Date()) : Promise.resolve({ capped: false as const }),
    // Send-as-assistant: the "Send as" choice is offered only when the account's assistant is available.
    assistantFor(db(), user.id, view.account.id),
    // inbox-dismiss-archive: whether the conversation is under Dismissed (Restore) or in the Inbox (Dismiss, Archive).
    threadDismissalState(db(), user.id, threadId),
  ]);
  // Fixed text for an allowlisted key only; the parameter is never echoed.
  const notice = typeof noticeKey === "string" && Object.hasOwn(DISMISS_NOTICES, noticeKey) ? DISMISS_NOTICES[noticeKey] : null;
  const seen = view.thread.lastMessageAt.toISOString();
  const assistant = available ? { name: available.displayName, address: available.aliasAddress, signatureText: available.signature } : null;

  return (
    <div className="space-y-4">
      <p className="text-sm">
        <Link href="/inbox" className="underline">
          ← Inbox
        </Link>
      </p>
      {notice && (
        <p role="status" className="rounded-md bg-[var(--warn-bg)] px-3 py-2 text-sm">
          {notice}
        </p>
      )}
      <section>
        <h1 className="text-xl font-semibold">{view.thread.subject || "(no subject)"}</h1>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-[var(--muted)]">
          <span className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs">
            {view.account.label === "business" ? "Business" : "Personal"}
          </span>
          <span>{view.account.email}</span>
          {!view.thread.inInbox && (
            <span className="rounded-full bg-[var(--warn-bg)] px-2 py-0.5 text-xs">Archived in Gmail</span>
          )}
          {dismissal === "dismissed" && <span className="rounded-full bg-[var(--warn-bg)] px-2 py-0.5 text-xs">Dismissed in Alex</span>}
          {dismissal === "none" && view.thread.inInbox && <DismissArchiveButtons threadId={view.thread.id} seen={seen} from="thread" />}
          {dismissal !== "none" && <RestoreButton threadId={view.thread.id} from="thread" archived={dismissal === "archived"} />}
        </div>
        {hidden > 0 && (
          <p className="mt-2 text-sm text-[var(--muted)]">
            {hidden === 1 ? "1 message in Trash or Spam is hidden." : `${hidden} messages in Trash or Spam are hidden.`}
          </p>
        )}
      </section>

      <ol className="space-y-4">
        {visible.map((m) => (
          <MessageCard key={m.id} message={m} view={view} remoteOn={remote === m.id} />
        ))}
      </ol>

      <AiPanel
        threadId={view.thread.id}
        configured={configured}
        draftCapped={draftCap.capped}
        triage={triage}
        aiError={aiError}
        aiTriage={aiTriage}
        ownerAddress={view.account.email}
        assistant={assistant}
      />

      <div id="reply">
        {ctx && replyMode ? (
          <ReplyForm
            threadId={view.thread.id}
            parentMessageId={ctx.parent.id}
            account={view.account}
            mode={replyMode}
            defaults={replyFormDefaults(ctx, replyMode)}
            signature={{ state: signature?.state ?? null, text: signature?.text ?? null }}
            assistant={assistant}
            error={error}
          />
        ) : (
          visible.length > 0 && (
            <p className="flex gap-3 text-sm">
              <Link href={`/inbox/${view.thread.id}?reply=1#reply`} className="rounded-md bg-[var(--accent)] px-3 py-1.5 font-medium text-[var(--bg)]">
                Reply
              </Link>
              <Link href={`/inbox/${view.thread.id}?reply=all#reply`} className="rounded-md border border-[var(--border)] px-3 py-1.5">
                Reply all
              </Link>
              <Link href={`/inbox/${view.thread.id}?task=1#task`} className="rounded-md border border-[var(--border)] px-3 py-1.5">
                Add task
              </Link>
            </p>
          )
        )}
      </div>

      {taskMode && (
        <div id="task" className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-4">
          <h2 className="mb-3 text-lg font-semibold">Add task</h2>
          {taskErrorText && (
            <p role="alert" className="mb-3 rounded-md bg-[var(--warn-bg)] px-3 py-2 text-sm">
              {taskErrorText}
            </p>
          )}
          <form action={createTaskFromThreadAction} className="space-y-3">
            <input type="hidden" name="threadId" value={view.thread.id} />
            <TaskFields defaults={{ ...EMPTY_TASK_FIELDS, title: subjectPrefill(view.thread.subject) }} zoneNote={`Time zone: ${zone}`} idPrefix="task" />
            <p className="text-sm text-[var(--muted)]">The task links to this conversation. Check the title: it starts as the email's subject.</p>
            <div className="flex gap-3">
              <button className="rounded-md bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-[var(--bg)]">Save task</button>
              <Link href={`/inbox/${view.thread.id}`} className="rounded-md border border-[var(--border)] px-3 py-1.5 text-sm">
                Cancel
              </Link>
            </div>
          </form>
        </div>
      )}

      {qrParentId && <QuickReplies threadId={view.thread.id} parentMessageId={qrParentId} templates={templates} error={qrError} />}
      {qrParentId && (
        <SuggestedReplies
          threadId={view.thread.id}
          parentMessageId={qrParentId}
          set={suggestionSet}
          configured={configured}
          capped={suggestCap.capped}
          error={srError}
          ownerAddress={view.account.email}
          assistant={assistant}
        />
      )}
    </div>
  );
}

function MessageCard({
  message: m,
  view,
  remoteOn,
}: {
  message: ThreadView["messages"][number];
  view: ThreadView;
  remoteOn: boolean;
}) {
  return (
    <li id={`m-${m.id}`} className={`rounded-lg border border-[var(--border)] p-4 ${m.isSent ? "bg-[var(--bg)]" : "bg-[var(--surface)]"}`}>
      <div className="flex flex-wrap items-start justify-between gap-2 text-sm">
        <div className="min-w-0">
          <p className="font-medium">
            {m.isSent ? `You (from ${view.account.email})` : m.fromHeader || "(unknown sender)"}
          </p>
          {m.toHeader && <p className="text-[var(--muted)]">To: {m.toHeader}</p>}
          {m.ccHeader && <p className="text-[var(--muted)]">Cc: {m.ccHeader}</p>}
        </div>
        <span className="shrink-0 text-xs text-[var(--muted)]">
          <LocalTime iso={m.internalDate.toISOString()} />
        </span>
      </div>

      <MessageBody message={m} threadId={view.thread.id} remoteOn={remoteOn} />

      {m.attachments.length > 0 && (
        <ul className="mt-3 space-y-1 text-sm text-[var(--muted)]">
          {m.attachments.map((a) => (
            <li key={a.id}>
              Attachment: {a.filename || "(unnamed attachment)"} {a.mimeType ? `· ${a.mimeType}` : ""} {a.sizeBytes !== null ? `· ${formatSize(a.sizeBytes)}` : ""}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
