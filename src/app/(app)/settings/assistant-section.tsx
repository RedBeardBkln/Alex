import {
  ASSISTANT_COMPANY_MAX,
  ASSISTANT_NAME_MAX,
  ASSISTANT_REFERENCE_MAX,
  ASSISTANT_TITLE_MAX,
  ASSISTANT_WEBSITE_MAX,
  assistantSignature,
  DEFAULT_ASSISTANT_TITLE,
} from "@/lib/assistant/identity";
import type { IdentityRow } from "@/lib/assistant/store";
import { LocalTime } from "../../local-time";
import { SignatureText } from "../signature-ui";
import { disableAssistantAction, enableAssistantAction, recheckAssistantAction, removeAssistantAction, saveAssistantAction } from "./actions";

/**
 * Send as the assistant (send-as-assistant plan §4.2) on /settings: one block per Google account.
 * The owner types the alias and the assistant's details; "Save and check" asks Gmail whether the
 * alias is a verified "Send mail as" address of that account. Every text here is fixed, and the
 * identity values are React text only (the signature preview in a <pre>, never HTML).
 */

export const ASSISTANT_NOTICES: Record<string, string> = {
  assistant_saved: "Assistant settings saved and checked with Gmail. The result is shown below.",
  assistant_checked: "Checked with Gmail. The result is shown below.",
  assistant_enabled: "Sending as your assistant is on for this account.",
  assistant_disabled: "Sending as your assistant is off for this account.",
  assistant_removed: "The assistant settings for this account were removed.",
};

const NOTHING_SAVED = "Nothing was saved.";

export const ASSISTANT_ERRORS: Record<string, string> = {
  assistant_alias_invalid: `The assistant's address must be one plain email address, like name@example.com. ${NOTHING_SAVED}`,
  assistant_alias_empty: `Add the assistant's address. ${NOTHING_SAVED}`,
  assistant_alias_too_long: `The assistant's address is too long. ${NOTHING_SAVED}`,
  assistant_alias_own: `That's the address of one of your connected accounts. Use the assistant's own address (the alias). ${NOTHING_SAVED}`,
  assistant_alias_taken: `That address is already set up as the assistant's address on another account. ${NOTHING_SAVED}`,
  assistant_name_invalid: `The first name can only contain letters, spaces, full stops, apostrophes (' or ’) and hyphens; invisible characters such as joiners aren't allowed. ${NOTHING_SAVED}`,
  assistant_name_empty: `Add the assistant's first name. ${NOTHING_SAVED}`,
  assistant_name_too_long: `The first name can be at most ${ASSISTANT_NAME_MAX} characters. ${NOTHING_SAVED}`,
  assistant_title_invalid: `The title must be one line, without tabs or control characters. ${NOTHING_SAVED}`,
  assistant_title_empty: `Add a title. ${NOTHING_SAVED}`,
  assistant_title_too_long: `The title can be at most ${ASSISTANT_TITLE_MAX} characters. ${NOTHING_SAVED}`,
  assistant_company_invalid: `The company name must be one line, without tabs or control characters. ${NOTHING_SAVED}`,
  assistant_company_empty: `Add the company name. ${NOTHING_SAVED}`,
  assistant_company_too_long: `The company name can be at most ${ASSISTANT_COMPANY_MAX} characters. ${NOTHING_SAVED}`,
  assistant_website_invalid: `The website must be a plain address like example.com or https://example.com/page, without a port, login, query or fragment. ${NOTHING_SAVED}`,
  assistant_website_empty: `Add the website. ${NOTHING_SAVED}`,
  assistant_website_too_long: `The website can be at most ${ASSISTANT_WEBSITE_MAX} characters. ${NOTHING_SAVED}`,
  assistant_reference_invalid: `How your assistant refers to you can only contain letters, spaces, full stops, apostrophes (' or ’) and hyphens; invisible characters such as joiners aren't allowed. ${NOTHING_SAVED}`,
  assistant_reference_empty: `Add how your assistant refers to you. ${NOTHING_SAVED}`,
  assistant_reference_too_long: `How your assistant refers to you can be at most ${ASSISTANT_REFERENCE_MAX} characters. ${NOTHING_SAVED}`,
  assistant_account_gone: "That account is no longer connected. Nothing was changed.",
  assistant_account_inactive: "That account must be reconnected first (Accounts page). Nothing was changed.",
  assistant_missing: "There are no assistant settings for that account. Nothing was changed.",
  assistant_stale: "The assistant's address changed while Alex was checking it. Nothing was changed. Try again.",
  assistant_not_verified:
    "Sending as your assistant can only be turned on when Gmail lists the address as a verified send-as address of this account. It stays off.",
  assistant_check_failed: "Alex couldn't check the address with Gmail right now, so it stays off. Try again later.",
  assistant_confirm_remove: "Tick “Yes, remove the assistant for this account” to remove it. Nothing was removed.",
  assistant_form_invalid: "That request couldn't be read. Nothing was changed.",
};

/** Advisories after a definite check (owner Q4 a: warn, don't block). Fixed text by fixed code. */
const WARNINGS: Record<string, string> = {
  treat_as_alias:
    "Gmail doesn't report “Treat as an alias” as ticked for this address. Replies to your assistant may then not arrive in this account's inbox, which is the one Alex reads. Tick it in Gmail's “Send mail as” settings.",
  reply_to:
    "Gmail has a reply-to address set for this alias. Alex doesn't add one, but Gmail might; leave the alias's reply-to address empty in Gmail's “Send mail as” settings.",
};

export function assistantWarning(code: unknown): string | null {
  if (code === "treat_as_alias" || code === "reply_to") return WARNINGS[code]!;
  if (code === "treat_as_alias_reply_to") return `${WARNINGS.treat_as_alias} ${WARNINGS.reply_to}`;
  return null;
}

type AccountBlock = { id: string; email: string; label: "personal" | "business"; active: boolean };

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

/** The stored check result as fixed text (plan §4.2). */
function CheckResult({ row }: { row: IdentityRow }) {
  const at = row.aliasCheckedAt ? (
    <>
      , checked <LocalTime iso={row.aliasCheckedAt.toISOString()} />
    </>
  ) : null;
  let state: React.ReactNode;
  switch (row.aliasState) {
    case "verified":
      state = <>Gmail lists this address as a verified send-as address of this account{at}.</>;
      break;
    case "pending":
      state = <>Gmail says this address is waiting for verification: open the confirmation email Gmail sent to it{at}.</>;
      break;
    case "not_found":
      state = <>This address isn&apos;t in this account&apos;s &quot;Send mail as&quot; list in Gmail{at}.</>;
      break;
    case "primary":
      state = <>That&apos;s this account&apos;s own address{at}.</>;
      break;
    case "mismatch":
      state = <>Gmail answered for a different address, so this one can&apos;t be used{at}.</>;
      break;
    default:
      state = <>Not checked with Gmail yet.</>;
  }
  return (
    <>
      <p>{state}</p>
      {row.aliasErrorCode && (
        <p className="text-[var(--muted)]">
          The last check couldn&apos;t be completed: <span className="font-mono">{row.aliasErrorCode}</span>
        </p>
      )}
    </>
  );
}

const inputClass = "w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 py-1";

function AssistantBlock({ account, row }: { account: AccountBlock; row: IdentityRow | null }) {
  const label = account.label === "business" ? "Business" : "Personal";
  const otherDomain = row && domainOf(row.aliasAddress) !== domainOf(account.email);
  return (
    <li className="space-y-3 rounded-md border border-[var(--border)] p-3 text-sm">
      <h3 className="font-medium">
        <span className="font-mono">{account.email}</span> ({label})
      </h3>
      {row ? (
        <div className="space-y-1">
          <p>
            <span className="font-medium">{row.enabled ? "On" : "Off"}:</span>{" "}
            {row.enabled ? "you can choose to send emails from this account as your assistant." : "emails from this account are sent as you."}
          </p>
          <CheckResult row={row} />
          {otherDomain && (
            <p className="rounded-md bg-[var(--warn-bg)] px-3 py-2">
              This address isn&apos;t on this account&apos;s domain. If it isn&apos;t one of your Workspace domains, Gmail stops supporting &quot;Send mail as&quot;
              for it in January 2027.
            </p>
          )}
        </div>
      ) : (
        <p className="text-[var(--muted)]">Not set up for this account.</p>
      )}
      {!account.active && <p className="text-[var(--muted)]">Reconnect this account first (Accounts page).</p>}
      <form action={saveAssistantAction} className="space-y-2">
        <input type="hidden" name="accountId" value={account.id} />
        <label className="block space-y-1">
          <span className="font-medium">Assistant&apos;s address (the alias set up in Gmail&apos;s &quot;Send mail as&quot;)</span>
          <input name="aliasAddress" defaultValue={row?.aliasAddress ?? ""} maxLength={254} required className={`${inputClass} font-mono`} />
        </label>
        <label className="block space-y-1">
          <span className="font-medium">First name</span>
          <input name="displayName" defaultValue={row?.displayName ?? ""} maxLength={ASSISTANT_NAME_MAX} required className={inputClass} />
        </label>
        <label className="block space-y-1">
          <span className="font-medium">Title</span>
          <input name="title" defaultValue={row?.title ?? DEFAULT_ASSISTANT_TITLE} maxLength={ASSISTANT_TITLE_MAX} required className={inputClass} />
        </label>
        <label className="block space-y-1">
          <span className="font-medium">Company name</span>
          <input name="company" defaultValue={row?.company ?? ""} maxLength={ASSISTANT_COMPANY_MAX} required className={inputClass} />
        </label>
        <label className="block space-y-1">
          <span className="font-medium">Website</span>
          <input name="website" defaultValue={row?.website ?? ""} maxLength={ASSISTANT_WEBSITE_MAX} required placeholder="e.g. example.com" className={`${inputClass} font-mono`} />
        </label>
        <label className="block space-y-1">
          <span className="font-medium">How your assistant refers to you (used in AI drafts)</span>
          <input name="ownerReference" defaultValue={row?.ownerReference ?? ""} maxLength={ASSISTANT_REFERENCE_MAX} required className={inputClass} />
        </label>
        <button className="rounded-md bg-[var(--accent)] px-3 py-1.5 font-medium text-[var(--bg)]">Save and check</button>
      </form>
      {row && (
        <>
          <div>
            <p className="text-[var(--muted)]">Your assistant&apos;s signature (added to every email sent as your assistant):</p>
            <SignatureText text={assistantSignature(row)} />
          </div>
          <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border)] pt-2">
            <form action={recheckAssistantAction}>
              <input type="hidden" name="accountId" value={account.id} />
              <button className="rounded-md border border-[var(--border)] px-3 py-1.5">Check again</button>
            </form>
            {row.enabled ? (
              <form action={disableAssistantAction}>
                <input type="hidden" name="accountId" value={account.id} />
                <button className="rounded-md border border-[var(--border)] px-3 py-1.5">Turn off</button>
              </form>
            ) : (
              <form action={enableAssistantAction}>
                <input type="hidden" name="accountId" value={account.id} />
                <button disabled={row.aliasState !== "verified"} className="rounded-md border border-[var(--border)] px-3 py-1.5 disabled:opacity-50">
                  Turn on
                </button>
              </form>
            )}
            <form action={removeAssistantAction} className="flex flex-wrap items-center gap-3">
              <input type="hidden" name="accountId" value={account.id} />
              <label className="flex items-center gap-1">
                <input type="checkbox" name="confirm" value="yes" />
                Yes, remove the assistant for this account
              </label>
              <button className="rounded-md border border-[var(--border)] px-3 py-1.5 text-[var(--danger)]">Remove</button>
            </form>
          </div>
        </>
      )}
    </li>
  );
}

export function AssistantSection({ accounts, identities }: { accounts: readonly AccountBlock[]; identities: ReadonlyMap<string, IdentityRow> }) {
  return (
    <section id="assistant" className="space-y-3 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-4">
      <h2 className="text-lg font-semibold">Send as your assistant</h2>
      <p className="text-sm text-[var(--muted)]">
        For an account where you set this up and turn it on, every reply, AI draft, suggestion and new email offers a choice: send as you, or as your
        assistant, from the assistant&apos;s own address with the assistant&apos;s signature below. Set the address up in Google Workspace and in Gmail&apos;s
        &quot;Send mail as&quot; settings first (see the setup guide). Nothing is sent until you approve it.
      </p>
      {accounts.length === 0 ? (
        <p className="text-sm text-[var(--muted)]">Connect a Google account first.</p>
      ) : (
        <ul className="space-y-4">
          {accounts.map((a) => (
            <AssistantBlock key={a.id} account={a} row={identities.get(a.id) ?? null} />
          ))}
        </ul>
      )}
    </section>
  );
}
