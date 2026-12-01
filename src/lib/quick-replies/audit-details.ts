/**
 * `detail` payloads for the quick-reply template audit entries (QR1, plan A.6). Content-free: never
 * a title or body, only the template id. Every entry carries `user_id` and a null `account_id`
 * (templates belong to the owner, not to an account). Import-free.
 */

export type QuickReplyAuditAction =
  | "quick_reply.template_created"
  | "quick_reply.template_updated"
  | "quick_reply.template_deleted"
  | "quick_reply.templates_reordered";

/** `quick_reply.template_created`, `quick_reply.template_updated`, `quick_reply.template_deleted`. */
export function templateIdDetail(templateId: string): Record<string, unknown> {
  return { templateId };
}

/** `quick_reply.templates_reordered`: nothing (the order says nothing worth keeping). */
export function templatesReorderedDetail(): Record<string, unknown> {
  return {};
}
