/**
 * `detail` payloads for the assistant identity audit entries (send-as-assistant plan §4.9).
 * Content-free: never a name, title, company, website, address or text; only field names, states
 * and content-free codes. Import-free.
 */

import type { AssistantField } from "./identity";
import type { AliasState } from "./store";

export type AssistantAuditAction = "assistant.saved" | "assistant.enabled" | "assistant.disabled" | "assistant.removed" | "assistant.alias_checked";

const FIELD_NAMES: Record<AssistantField, string> = {
  alias: "alias",
  name: "name",
  title: "title",
  company: "company",
  website: "website",
  reference: "owner_reference",
};

/** `assistant.saved`: whether the row was created and which fields changed (names only). */
export function assistantSavedDetail(created: boolean, fields: readonly AssistantField[]): Record<string, unknown> {
  return { created, fields: fields.map((f) => FIELD_NAMES[f]) };
}

/** `assistant.enabled`: nothing. */
export function assistantEnabledDetail(): Record<string, unknown> {
  return {};
}

export type DisableReason = "owner" | "alias_unavailable" | "removed";

/** `assistant.disabled`: why. */
export function assistantDisabledDetail(reason: DisableReason): Record<string, unknown> {
  return { reason };
}

/** `assistant.removed`: nothing. */
export function assistantRemovedDetail(): Record<string, unknown> {
  return {};
}

/** `assistant.alias_checked`: the state after the check and, for a failed request, its content-free code. */
export function aliasCheckedDetail(state: AliasState | null, code: string | null): Record<string, unknown> {
  return code ? { state, code } : { state };
}
