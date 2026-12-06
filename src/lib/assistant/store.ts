import { and, eq } from "drizzle-orm";
import type { Executor } from "@/db";
import { assistantIdentities, connectedAccounts, type AssistantIdentity } from "@/db/schema";
import { assistantSignature, assistantVoice, sameAddress, type AssistantVoice } from "./identity";

/**
 * Page-safe reads of the assistant identities (send-as-assistant plan §4.1, §4.3). Selects only;
 * imports nothing from the Gmail client, the check or the service, so pages, actions and the AI
 * code can use it. Every query is scoped to the user.
 */

export type AliasState = "verified" | "pending" | "not_found" | "primary" | "mismatch";
export const ALIAS_STATES: readonly AliasState[] = ["verified", "pending", "not_found", "primary", "mismatch"];

export type IdentityRow = Pick<
  AssistantIdentity,
  "accountId" | "enabled" | "aliasAddress" | "displayName" | "title" | "company" | "website" | "ownerReference" | "aliasErrorCode" | "aliasCheckedAt"
> & { aliasState: AliasState | null };

/** An available assistant: what a save snapshots and what the AI voice is built from. */
export type AvailableAssistant = IdentityRow & { signature: string; voice: AssistantVoice };

const columns = {
  accountId: assistantIdentities.accountId,
  enabled: assistantIdentities.enabled,
  aliasAddress: assistantIdentities.aliasAddress,
  displayName: assistantIdentities.displayName,
  title: assistantIdentities.title,
  company: assistantIdentities.company,
  website: assistantIdentities.website,
  ownerReference: assistantIdentities.ownerReference,
  aliasState: assistantIdentities.aliasState,
  aliasErrorCode: assistantIdentities.aliasErrorCode,
  aliasCheckedAt: assistantIdentities.aliasCheckedAt,
};

const toRow = (r: typeof assistantIdentities.$inferSelect | (Omit<IdentityRow, "aliasState"> & { aliasState: string | null })): IdentityRow => ({
  accountId: r.accountId,
  enabled: r.enabled,
  aliasAddress: r.aliasAddress,
  displayName: r.displayName,
  title: r.title,
  company: r.company,
  website: r.website,
  ownerReference: r.ownerReference,
  aliasState: (ALIAS_STATES as readonly string[]).includes(r.aliasState ?? "") ? (r.aliasState as AliasState) : null,
  aliasErrorCode: r.aliasErrorCode,
  aliasCheckedAt: r.aliasCheckedAt,
});

/** The account's identity row (enabled or not), or null. */
export async function identityFor(ex: Executor, userId: string, accountId: string): Promise<IdentityRow | null> {
  const [row] = await ex
    .select(columns)
    .from(assistantIdentities)
    .where(and(eq(assistantIdentities.accountId, accountId), eq(assistantIdentities.userId, userId)))
    .limit(1);
  return row ? toRow(row) : null;
}

/** Every identity of the user's accounts, by account id (the Settings page). */
export async function identitiesByAccount(ex: Executor, userId: string): Promise<Map<string, IdentityRow>> {
  const rows = await ex.select(columns).from(assistantIdentities).where(eq(assistantIdentities.userId, userId));
  return new Map(rows.map((r) => [r.accountId, toRow(r)]));
}

/** Every configured alias address of the user (enabled or not): they count as the owner's own addresses. */
export async function aliasAddresses(ex: Executor, userId: string): Promise<string[]> {
  const rows = await ex.select({ alias: assistantIdentities.aliasAddress }).from(assistantIdentities).where(eq(assistantIdentities.userId, userId));
  return rows.map((r) => r.alias);
}

/** True when the row can be used to send: turned on and verified at its last definite check. */
export function isAvailable(row: Pick<IdentityRow, "enabled" | "aliasState"> | null | undefined): boolean {
  return !!row && row.enabled && row.aliasState === "verified";
}

/**
 * The availability rule (plan §4.3), in one place: the account's identity row for this user, turned
 * on and verified, on the user's active Google account. Otherwise null. Every save, approve and
 * execute of an assistant item, and every assistant-voice AI request, goes through this.
 */
export async function assistantFor(ex: Executor, userId: string, accountId: string): Promise<AvailableAssistant | null> {
  const [row] = await ex
    .select({ ...columns, provider: connectedAccounts.provider, status: connectedAccounts.status, accountUserId: connectedAccounts.userId })
    .from(assistantIdentities)
    .innerJoin(connectedAccounts, eq(connectedAccounts.id, assistantIdentities.accountId))
    .where(and(eq(assistantIdentities.accountId, accountId), eq(assistantIdentities.userId, userId), eq(connectedAccounts.userId, userId)))
    .limit(1);
  if (!row || row.provider !== "google" || row.status !== "active") return null;
  const identity = toRow(row);
  if (!isAvailable(identity)) return null;
  return { ...identity, signature: assistantSignature(identity), voice: assistantVoice(identity) };
}

/** True when an available assistant still matches a payload's sender address (ASCII case-insensitive). */
export function matchesSender(assistant: Pick<IdentityRow, "aliasAddress"> | null, senderAddress: string): boolean {
  return !!assistant && sameAddress(assistant.aliasAddress, senderAddress);
}
