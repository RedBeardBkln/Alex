import { and, eq, ne, sql } from "drizzle-orm";
import type { Executor } from "@/db";
import { assistantIdentities, connectedAccounts, type ConnectedAccount } from "@/db/schema";
import { ReauthRequiredError } from "@/lib/accounts";
import { audit } from "@/lib/audit";
import { lockAccountForWrite } from "@/lib/db-locks";
import { sqlState } from "@/lib/pg-errors";
import { aliasCheckedDetail, assistantDisabledDetail, assistantEnabledDetail, assistantRemovedDetail, assistantSavedDetail, type DisableReason } from "./audit-details";
import type { AliasCheck } from "./check";
import { aliasErrorCode } from "./errors";
import { changedFields, sameAddress, type AssistantField, type AssistantInput } from "./identity";
import { identityFor, type AliasState } from "./store";

/**
 * Writes to the assistant identities (send-as-assistant plan §4.2, §4.9): save, record a check,
 * turn on, turn off, remove. Each write is one transaction whose first statement locks the account
 * row (lockAccountForWrite), so it can't deadlock with a Disconnect, and a Disconnect that got
 * there first leaves nothing to write (no FK error). The Gmail check runs outside any transaction,
 * through `deps.check` (production: liveAliasCheck in check.ts; tests pass a fake).
 *
 * Audit details are content-free (audit-details.ts): field names, states and codes only.
 */

export type AssistantDeps = {
  db: Executor;
  check: (account: ConnectedAccount, alias: string) => Promise<AliasCheck>;
  now?: () => Date;
};

export type AssistantError =
  | "assistant_account_gone"
  | "assistant_account_inactive"
  | "assistant_alias_own"
  | "assistant_alias_taken"
  | "assistant_missing"
  | "assistant_stale"
  | "assistant_not_verified"
  | "assistant_check_failed";

type Failure = { ok: false; error: AssistantError };
const fail = (error: AssistantError): Failure => ({ ok: false, error });

export type CheckOutcome = {
  ok: true;
  state: AliasState | null;
  code: string | null;
  enabled: boolean;
  /** Only when Gmail returned the alias entry (`verified` or `pending`): Gmail's "Treat as an alias" and whether a reply-to is set (Settings advisories). */
  warnings: { treatAsAlias: boolean; hasReplyTo: boolean } | null;
};

const ALL_FIELDS: AssistantField[] = ["alias", "name", "title", "company", "website", "reference"];

async function ownAccount(ex: Executor, userId: string, accountId: string): Promise<ConnectedAccount | null> {
  const [account] = await ex
    .select()
    .from(connectedAccounts)
    .where(and(eq(connectedAccounts.id, accountId), eq(connectedAccounts.userId, userId)))
    .limit(1);
  return account ?? null;
}

/** The check, never throwing: a reconnect-needed account and any unexpected error become codes. */
async function runCheck(deps: AssistantDeps, account: ConnectedAccount, alias: string): Promise<AliasCheck> {
  try {
    return await deps.check(account, alias);
  } catch (err) {
    return { ok: false, code: err instanceof ReauthRequiredError ? "reauth_required" : aliasErrorCode(err) };
  }
}

/**
 * The Settings advisories exist only when Gmail returned an entry for the alias itself (`verified`
 * or `pending`). For `not_found`, `mismatch` and `primary` there is no alias entry to advise on,
 * and a failed request says nothing (review F1).
 */
const warningsOf = (check: AliasCheck) =>
  check.ok && (check.state === "verified" || check.state === "pending") ? { treatAsAlias: check.treatAsAlias, hasReplyTo: check.hasReplyTo } : null;

/**
 * "Save and check": validates the account and the alias against the user's other addresses, makes
 * one check of the alias, then stores the fields and the check result in one transaction. If the
 * result isn't `verified`, the assistant is turned off (the CHECK backs this). A changed alias
 * whose check fails has no state (it was never checked).
 */
export async function saveAssistant(
  deps: AssistantDeps,
  input: { userId: string; accountId: string; fields: AssistantInput },
): Promise<(CheckOutcome & { created: boolean; changed: boolean }) | Failure> {
  const now = (deps.now ?? (() => new Date()))();
  const account = await ownAccount(deps.db, input.userId, input.accountId);
  if (!account) return fail("assistant_account_gone");
  if (account.provider !== "google" || account.status !== "active") return fail("assistant_account_inactive");
  const own = await deps.db.select({ email: connectedAccounts.email }).from(connectedAccounts).where(eq(connectedAccounts.userId, input.userId));
  if (own.some((a) => sameAddress(a.email.trim(), input.fields.aliasAddress))) return fail("assistant_alias_own");
  if (await aliasTaken(deps.db, input.userId, input.accountId, input.fields.aliasAddress)) return fail("assistant_alias_taken");

  const check = await runCheck(deps, account, input.fields.aliasAddress);
  try {
    const out = await deps.db.transaction(async (tx) => {
      // Lock order: the account first. A Disconnect that got there first leaves no account row.
      if (!(await lockAccountForWrite(tx, input.accountId))) return null;
      return saveLocked(tx, input, check, now);
    });
    if (out === null) return fail("assistant_account_gone");
    return out;
  } catch (err) {
    // The unique index on (user_id, lower(alias_address)): another account took the alias meanwhile.
    if (sqlState(err) === "23505") return fail("assistant_alias_taken");
    throw err;
  }
}

async function aliasTaken(ex: Executor, userId: string, accountId: string, alias: string): Promise<boolean> {
  const [row] = await ex
    .select({ accountId: assistantIdentities.accountId })
    .from(assistantIdentities)
    .where(
      and(
        eq(assistantIdentities.userId, userId),
        ne(assistantIdentities.accountId, accountId),
        sql`lower(${assistantIdentities.aliasAddress}) = lower(${alias})`,
      ),
    )
    .limit(1);
  return !!row;
}

async function saveLocked(
  tx: Executor,
  input: { userId: string; accountId: string; fields: AssistantInput },
  check: AliasCheck,
  now: Date,
): Promise<CheckOutcome & { created: boolean; changed: boolean }> {
  const [row] = await tx
    .select()
    .from(assistantIdentities)
    .where(and(eq(assistantIdentities.accountId, input.accountId), eq(assistantIdentities.userId, input.userId)))
    .for("update");
  const f = input.fields;
  const sameAlias = !!row && sameAddress(row.aliasAddress, f.aliasAddress);
  const before = { state: (row?.aliasState ?? null) as AliasState | null, code: row?.aliasErrorCode ?? null, enabled: row?.enabled ?? false };
  const state: AliasState | null = check.ok ? check.state : sameAlias ? before.state : null;
  const code = check.ok ? null : check.code;
  const enabled = state === "verified" ? before.enabled : false;
  const values = {
    aliasAddress: f.aliasAddress,
    displayName: f.displayName,
    title: f.title,
    company: f.company,
    website: f.website,
    ownerReference: f.ownerReference,
    aliasState: state,
    aliasErrorCode: code,
    // The time of the last definite check, like the state (review S3): a failed request keeps the
    // stored time for the same alias, and a changed alias whose check failed was never checked.
    aliasCheckedAt: check.ok ? now : sameAlias ? (row?.aliasCheckedAt ?? null) : null,
    enabled,
    updatedAt: now,
  };
  let fields: AssistantField[];
  if (row) {
    fields = changedFields(row, f);
    await tx.update(assistantIdentities).set(values).where(eq(assistantIdentities.accountId, input.accountId));
  } else {
    fields = ALL_FIELDS;
    await tx.insert(assistantIdentities).values({ accountId: input.accountId, userId: input.userId, createdAt: now, ...values });
  }
  const base = { userId: input.userId, accountId: input.accountId };
  if (!row || fields.length > 0) await audit({ ...base, action: "assistant.saved", detail: assistantSavedDetail(!row, fields) }, tx);
  if (before.state !== state || before.code !== code) await audit({ ...base, action: "assistant.alias_checked", detail: aliasCheckedDetail(state, code) }, tx);
  if (before.enabled && !enabled) await audit({ ...base, action: "assistant.disabled", detail: assistantDisabledDetail("alias_unavailable") }, tx);
  return { ok: true, state, code, enabled, warnings: warningsOf(check), created: !row, changed: !row || fields.length > 0 };
}

/**
 * Records one check result for the account's identity (Settings "Check again" and "Turn on", and
 * the executor's negative pre-send check). Nothing is recorded if the stored alias is no longer the
 * one that was checked. A definite non-verified result turns the assistant off; a failed request
 * keeps the state and its check time and only records the code. With `enable`, a verified result turns it on.
 * Audited only on a change (a repeated identical result isn't re-audited).
 */
export async function recordAliasCheck(
  ex: Executor,
  input: { userId: string; accountId: string; alias: string; check: AliasCheck; now: Date; enable?: boolean },
): Promise<CheckOutcome | Failure> {
  return ex.transaction(async (tx) => {
    // Lock order: the account first. A Disconnect that got there first leaves nothing to record.
    if (!(await lockAccountForWrite(tx, input.accountId))) return fail("assistant_account_gone");
    return recordLocked(tx, input);
  });
}

async function recordLocked(
  tx: Executor,
  input: { userId: string; accountId: string; alias: string; check: AliasCheck; now: Date; enable?: boolean },
): Promise<CheckOutcome | Failure> {
  const [row] = await tx
    .select()
    .from(assistantIdentities)
    .where(and(eq(assistantIdentities.accountId, input.accountId), eq(assistantIdentities.userId, input.userId)))
    .for("update");
  if (!row) return fail("assistant_missing");
  if (!sameAddress(row.aliasAddress, input.alias)) return fail("assistant_stale");
  const check = input.check;
  const beforeState = (row.aliasState ?? null) as AliasState | null;
  const state: AliasState | null = check.ok ? check.state : beforeState;
  const code = check.ok ? null : check.code;
  const enabled = input.enable && check.ok && state === "verified" ? true : row.enabled && state === "verified";
  await tx
    .update(assistantIdentities)
    .set({ aliasState: state, aliasErrorCode: code, ...(check.ok ? { aliasCheckedAt: input.now } : {}), enabled, ...(enabled !== row.enabled ? { updatedAt: input.now } : {}) })
    .where(eq(assistantIdentities.accountId, input.accountId));
  const base = { userId: input.userId, accountId: input.accountId };
  if (beforeState !== state || (row.aliasErrorCode ?? null) !== code) await audit({ ...base, action: "assistant.alias_checked", detail: aliasCheckedDetail(state, code) }, tx);
  if (!row.enabled && enabled) await audit({ ...base, action: "assistant.enabled", detail: assistantEnabledDetail() }, tx);
  if (row.enabled && !enabled) await audit({ ...base, action: "assistant.disabled", detail: assistantDisabledDetail("alias_unavailable") }, tx);
  return { ok: true, state, code, enabled, warnings: warningsOf(check) };
}

/** "Check again": one check of the stored alias, recorded. */
export async function recheckAssistant(deps: AssistantDeps, input: { userId: string; accountId: string }): Promise<CheckOutcome | Failure> {
  const now = (deps.now ?? (() => new Date()))();
  const account = await ownAccount(deps.db, input.userId, input.accountId);
  if (!account) return fail("assistant_account_gone");
  if (account.provider !== "google" || account.status !== "active") return fail("assistant_account_inactive");
  const row = await identityFor(deps.db, input.userId, input.accountId);
  if (!row) return fail("assistant_missing");
  const check = await runCheck(deps, account, row.aliasAddress);
  return recordAliasCheck(deps.db, { userId: input.userId, accountId: input.accountId, alias: row.aliasAddress, check, now });
}

/**
 * "Turn on": only for a stored `verified` alias, and only if a fresh check (one call, recorded)
 * says `verified` again. Otherwise refused with a fixed code; nothing is turned on.
 */
export async function enableAssistant(deps: AssistantDeps, input: { userId: string; accountId: string }): Promise<CheckOutcome | Failure> {
  const now = (deps.now ?? (() => new Date()))();
  const account = await ownAccount(deps.db, input.userId, input.accountId);
  if (!account) return fail("assistant_account_gone");
  if (account.provider !== "google" || account.status !== "active") return fail("assistant_account_inactive");
  const row = await identityFor(deps.db, input.userId, input.accountId);
  if (!row) return fail("assistant_missing");
  if (row.aliasState !== "verified") return fail("assistant_not_verified");
  const check = await runCheck(deps, account, row.aliasAddress);
  const recorded = await recordAliasCheck(deps.db, { userId: input.userId, accountId: input.accountId, alias: row.aliasAddress, check, now, enable: true });
  if (!recorded.ok) return recorded;
  if (!check.ok) return fail("assistant_check_failed");
  if (!recorded.enabled) return fail("assistant_not_verified");
  return recorded;
}

/** "Turn off" by the owner. Audited only when it was on. */
export async function disableAssistant(ex: Executor, input: { userId: string; accountId: string }): Promise<{ ok: true; changed: boolean } | Failure> {
  return ex.transaction(async (tx) => {
    if (!(await lockAccountForWrite(tx, input.accountId))) return fail("assistant_account_gone");
    return setDisabled(tx, input, "owner");
  });
}

async function setDisabled(tx: Executor, input: { userId: string; accountId: string }, reason: DisableReason): Promise<{ ok: true; changed: boolean }> {
  const rows = await tx
    .update(assistantIdentities)
    .set({ enabled: false, updatedAt: new Date() })
    .where(and(eq(assistantIdentities.accountId, input.accountId), eq(assistantIdentities.userId, input.userId), eq(assistantIdentities.enabled, true)))
    .returning({ accountId: assistantIdentities.accountId });
  if (rows.length > 0) await audit({ userId: input.userId, accountId: input.accountId, action: "assistant.disabled", detail: assistantDisabledDetail(reason) }, tx);
  return { ok: true, changed: rows.length > 0 };
}

/** "Remove": deletes the identity (turning it off first, audited, if it was on). */
export async function removeAssistant(ex: Executor, input: { userId: string; accountId: string }): Promise<{ ok: true } | Failure> {
  return ex.transaction(async (tx) => {
    if (!(await lockAccountForWrite(tx, input.accountId))) return fail("assistant_account_gone");
    return removeLocked(tx, input);
  });
}

async function removeLocked(tx: Executor, input: { userId: string; accountId: string }): Promise<{ ok: true } | Failure> {
  const rows = await tx
    .delete(assistantIdentities)
    .where(and(eq(assistantIdentities.accountId, input.accountId), eq(assistantIdentities.userId, input.userId)))
    .returning({ enabled: assistantIdentities.enabled });
  if (rows.length === 0) return fail("assistant_missing");
  const base = { userId: input.userId, accountId: input.accountId };
  if (rows[0]!.enabled) await audit({ ...base, action: "assistant.disabled", detail: assistantDisabledDetail("removed") }, tx);
  await audit({ ...base, action: "assistant.removed", detail: assistantRemovedDetail() }, tx);
  return { ok: true };
}
