import type { ConnectedAccount } from "@/db/schema";
import { ReauthRequiredError } from "@/lib/accounts";
import { SendAsMismatchError, type GmailClient } from "@/lib/gmail/client";
import { gmailClientFor } from "@/lib/gmail/runtime";
import { aliasErrorCode } from "./errors";
import type { AliasState } from "./store";

/**
 * The assistant alias check (send-as-assistant plan §4.1): one users.settings.sendAs.get of the
 * alias with the account's own client (an existing read, existing gmail.modify scope; Alex never
 * writes Gmail settings). Used on Settings ("Save and check", "Check again", "Turn on") and by the
 * executor right before every assistant send (owner Q3 a).
 *
 * Fail closed: only an entry that Gmail returns for exactly this address, that isn't the account's
 * primary address and whose verificationStatus is "accepted" is `verified`. Anything else Gmail
 * answers definitely (a 404, the primary address, a pending, missing or unknown status, another
 * address) is a negative state. A failed request (HTTP error, timeout, bad shape) is an error code
 * in the signature code format, which leaves the stored state unchanged. Only ReauthRequiredError
 * is thrown (the caller decides how to report a reconnect).
 */

export type AliasCheck =
  | {
      ok: true;
      state: AliasState;
      /** Gmail's "Treat as an alias" for the address: true only when Gmail says so (owner Q4: a warning, not a block). */
      treatAsAlias: boolean;
      /** Gmail has a reply-to address set for the alias (Alex never shows or stores it). */
      hasReplyTo: boolean;
    }
  | { ok: false; code: string };

export async function checkAlias(gmail: Pick<GmailClient, "getSendAs">, alias: string): Promise<AliasCheck> {
  try {
    const res = await gmail.getSendAs(alias, { details: true });
    if (res.kind === "not_found") return { ok: true, state: "not_found", treatAsAlias: false, hasReplyTo: false };
    const extra = { treatAsAlias: res.treatAsAlias === true, hasReplyTo: res.hasReplyTo === true };
    if (res.isPrimary === true) return { ok: true, state: "primary", ...extra };
    if (res.verificationStatus === "accepted") return { ok: true, state: "verified", ...extra };
    return { ok: true, state: "pending", ...extra };
  } catch (err) {
    if (err instanceof ReauthRequiredError) throw err;
    if (err instanceof SendAsMismatchError) return { ok: true, state: "mismatch", treatAsAlias: false, hasReplyTo: false };
    return { ok: false, code: aliasErrorCode(err) };
  }
}

/**
 * Production wiring: the check with the account's stored tokens. A reconnect-needed account is
 * reported as the code `reauth_required` (never thrown), so callers handle one result type.
 */
export async function liveAliasCheck(account: ConnectedAccount, alias: string): Promise<AliasCheck> {
  try {
    return await checkAlias(gmailClientFor(account), alias);
  } catch (err) {
    if (err instanceof ReauthRequiredError) return { ok: false, code: "reauth_required" };
    return { ok: false, code: aliasErrorCode(err) };
  }
}
