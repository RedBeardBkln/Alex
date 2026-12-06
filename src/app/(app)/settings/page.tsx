import { db } from "@/db";
import { listAccounts } from "@/lib/accounts";
import { AssistantSection, ASSISTANT_ERRORS, ASSISTANT_NOTICES, assistantWarning } from "./assistant-section";
import { identitiesByAccount } from "@/lib/assistant/store";
import { listTemplates, TEMPLATE_BODY_MAX, TEMPLATE_LIMIT, TEMPLATE_TITLE_MAX, type TemplateRow } from "@/lib/quick-replies/templates";
import { requireUser } from "@/lib/session";
import { effectiveZone, supportedZones } from "@/lib/tasks/time";
import { createTemplateAction, deleteTemplateAction, moveTemplateAction, setTimeZoneAction, updateTemplateAction } from "./actions";
import { BrowserZoneButton } from "./browser-zone-button";

export const dynamic = "force-dynamic";

const NOTICES: Record<string, string> = {
  saved: "Time zone saved.",
  // Quick replies (QR1).
  template_added: "Quick reply added.",
  template_saved: "Quick reply saved.",
  template_unchanged: "Nothing changed.",
  template_deleted: "Quick reply deleted.",
  template_moved: "Quick reply moved.",
  ...ASSISTANT_NOTICES,
};
const ERRORS: Record<string, string> = {
  zone_invalid: "Alex doesn't recognise that time zone. Pick one from the list, or type a name such as Europe/London. Nothing was saved.",
  // Quick replies (QR1). Fixed text only, never what was typed.
  title_invalid: "A quick reply's title must be one line, without tabs or control characters. Nothing was saved.",
  title_empty: "A quick reply needs a title. Nothing was saved.",
  title_too_long: `A quick reply's title can be at most ${TEMPLATE_TITLE_MAX} characters. Nothing was saved.`,
  body_invalid: "A quick reply's text can't contain control characters. Nothing was saved.",
  body_empty: "A quick reply needs some text. Nothing was saved.",
  body_too_long: "A quick reply's text can be at most 2,000 characters. Nothing was saved.",
  limit_reached: `You have ${TEMPLATE_LIMIT} quick replies, the most Alex keeps. Delete one to add another. Nothing was saved.`,
  template_gone: "That quick reply no longer exists. Nothing was changed.",
  confirm_delete: "Tick “Yes, delete this quick reply” to delete it. Nothing was deleted.",
  form_invalid: "That request couldn't be read. Nothing was changed.",
  ...ASSISTANT_ERRORS,
};

const pick = (table: Record<string, string>, key: unknown) => (typeof key === "string" && Object.hasOwn(table, key) ? table[key]! : null);

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ notice?: string; error?: string; warn?: string }> }) {
  const user = await requireUser();
  const params = await searchParams;
  const { zone, set } = effectiveZone(user);
  const zones = supportedZones();
  if (set && !zones.includes(zone)) zones.unshift(zone);
  const notice = pick(NOTICES, params.notice);
  const error = pick(ERRORS, params.error);
  const templates = await listTemplates(db(), user.id);
  // Send-as-assistant: one block per Google account; the identities are page-safe reads.
  const accounts = (await listAccounts(db(), user.id)).filter((a) => a.provider === "google");
  const identities = await identitiesByAccount(db(), user.id);
  const warning = notice ? assistantWarning(params.warn) : null;

  return (
    <div className="space-y-6">
      {notice && (
        <p role="status" className="rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="rounded-md bg-[var(--warn-bg)] px-3 py-2 text-sm">
          {error}
        </p>
      )}
      {warning && (
        <p role="alert" className="rounded-md bg-[var(--warn-bg)] px-3 py-2 text-sm">
          {warning}
        </p>
      )}
      <section>
        <h1 className="text-2xl font-semibold">Settings</h1>
      </section>

      <section className="space-y-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-4">
        <h2 className="text-lg font-semibold">Time zone</h2>
        <p className="text-sm text-[var(--muted)]">
          {set
            ? `Alex uses ${zone} for task deadlines and for what counts as today.`
            : typeof user.timeZone === "string"
              ? "Alex doesn't recognise your saved time zone, so it is using UTC. Pick it again below."
              : "Your time zone isn't set, so Alex is using UTC. Pick yours below."}{" "}
          A task with a date and time keeps the zone it was entered in.
        </p>
        <form action={setTimeZoneAction} className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <label htmlFor="zone" className="font-medium">
              Zone
            </label>
            <select id="zone" name="zone" defaultValue={set ? zone : "UTC"} className="rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 py-1">
              {zones.map((z) => (
                <option key={z} value={z}>
                  {z}
                </option>
              ))}
            </select>
            <BrowserZoneButton selectId="zone" textId="zone_text" />
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <label htmlFor="zone_text">Or type a zone name</label>
            <input
              id="zone_text"
              name="zone_text"
              maxLength={64}
              placeholder="e.g. Asia/Kolkata"
              className="rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 py-1"
            />
            <span className="text-[var(--muted)]">(used instead of the list when filled in)</span>
          </div>
          <button className="rounded-md bg-[var(--accent)] px-3 py-1.5 text-sm font-medium text-[var(--bg)]">Save</button>
        </form>
      </section>

      <QuickRepliesSection templates={templates} />

      <AssistantSection accounts={accounts.map((a) => ({ id: a.id, email: a.email, label: a.label, active: a.status === "active" }))} identities={identities} />
    </div>
  );
}

const inputClass = "w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 py-1";

/** QR1 (plan A.6): the owner's quick reply templates, one list for every account's conversations. */
function QuickRepliesSection({ templates }: { templates: readonly TemplateRow[] }) {
  return (
    <section id="quick-replies" className="space-y-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-4">
      <h2 className="text-lg font-semibold">Quick replies</h2>
      <p className="text-sm text-[var(--muted)]">
        Short replies you can save for approval with one click on a conversation. The same list is used for every account. Alex
        adds your Gmail signature (when it has a copy) and the quoted message, so don&apos;t add a sign-off.
      </p>
      {templates.length > 0 && (
        <ol className="space-y-4">
          {templates.map((t, i) => (
            <li key={t.id} className="space-y-2 rounded-md border border-[var(--border)] p-3 text-sm">
              <form action={updateTemplateAction} className="space-y-2">
                <input type="hidden" name="templateId" value={t.id} />
                <label className="block space-y-1">
                  <span className="font-medium">Title</span>
                  <input name="title" defaultValue={t.title} maxLength={TEMPLATE_TITLE_MAX} required className={inputClass} />
                </label>
                <label className="block space-y-1">
                  <span className="font-medium">Reply text</span>
                  <textarea name="body" defaultValue={t.body} maxLength={TEMPLATE_BODY_MAX} required rows={3} className={inputClass} />
                </label>
                <button className="rounded-md bg-[var(--accent)] px-3 py-1.5 font-medium text-[var(--bg)]">Save</button>
              </form>
              <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border)] pt-2">
                <form action={moveTemplateAction} className="flex gap-2">
                  <input type="hidden" name="templateId" value={t.id} />
                  <button name="direction" value="up" disabled={i === 0} className="rounded-md border border-[var(--border)] px-2 py-1 disabled:opacity-50">
                    Up
                  </button>
                  <button
                    name="direction"
                    value="down"
                    disabled={i === templates.length - 1}
                    className="rounded-md border border-[var(--border)] px-2 py-1 disabled:opacity-50"
                  >
                    Down
                  </button>
                </form>
                <form action={deleteTemplateAction} className="flex flex-wrap items-center gap-3">
                  <input type="hidden" name="templateId" value={t.id} />
                  <label className="flex items-center gap-1">
                    <input type="checkbox" name="confirm" value="yes" />
                    Yes, delete this quick reply
                  </label>
                  <button className="rounded-md border border-[var(--border)] px-3 py-1.5 text-[var(--danger)]">Delete</button>
                </form>
              </div>
            </li>
          ))}
        </ol>
      )}
      {templates.length >= TEMPLATE_LIMIT ? (
        <p className="text-sm text-[var(--muted)]">You have {TEMPLATE_LIMIT} quick replies, the most Alex keeps. Delete one to add another.</p>
      ) : (
        <form action={createTemplateAction} className="space-y-2 text-sm">
          <h3 className="font-medium">{templates.length === 0 ? "Add your first quick reply" : "Add a quick reply"}</h3>
          <label className="block space-y-1">
            <span>Title (shown on the button)</span>
            <input name="title" maxLength={TEMPLATE_TITLE_MAX} required placeholder="e.g. Not interested" className={inputClass} />
          </label>
          <label className="block space-y-1">
            <span>Reply text</span>
            <textarea
              name="body"
              maxLength={TEMPLATE_BODY_MAX}
              required
              rows={3}
              placeholder="e.g. Not interested, but thank you anyway."
              className={inputClass}
            />
          </label>
          <button className="rounded-md bg-[var(--accent)] px-3 py-1.5 font-medium text-[var(--bg)]">Add</button>
        </form>
      )}
    </section>
  );
}
