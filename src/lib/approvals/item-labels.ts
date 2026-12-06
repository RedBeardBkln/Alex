/**
 * Labels for an approval item's origin (QR1/QR2, plan B.6). Import-free, so the queue pages can use
 * it, and so the origin values are named here rather than under src/app (ai-static pins that).
 */

export type ItemLabels = {
  /** The coloured badge next to the item kind: "AI suggestion" or "AI draft", or none. */
  badge: string | null;
  /** The line under the heading on the approval page for AI-written text, or none. */
  aiLine: string | null;
  /** True for items started from a quick-reply template (the "Quick reply" badge). */
  quickReply: boolean;
};

export function itemLabels(item: { source: "owner" | "ai"; origin: "template" | "ai_draft" | "ai_suggestion" | null }): ItemLabels {
  if (item.origin === "ai_suggestion") {
    return { badge: "AI suggestion", aiLine: "Suggested by AI (Haiku 5.5); check it before approving.", quickReply: false };
  }
  if (item.source === "ai") {
    // An Opus draft (origin ai_draft) or a legacy AI item from before QR1 (origin null): unchanged text.
    return { badge: "AI draft", aiLine: "Written by AI (Opus 5.5); check every line before approving.", quickReply: false };
  }
  return { badge: null, aiLine: null, quickReply: item.origin === "template" };
}

/** Send-as-assistant: the "As your assistant" badge for an item whose payload has an assistant sender. */
export const ASSISTANT_BADGE = "As your assistant";

export function sentAsAssistant(payload: unknown): boolean {
  if (payload === null || typeof payload !== "object" || !("sender" in payload)) return false;
  const sender = (payload as { sender: unknown }).sender;
  return sender !== null && typeof sender === "object" && (sender as { as?: unknown }).as === "assistant";
}
