import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Executor } from "@/db";
import { replySuggestions } from "@/db/schema";
import { SUGGESTION_MAX_COUNT, usableSuggestions } from "./suggestion-rules";

/**
 * Reading stored AI suggested replies (QR2, plan B.6). Page-safe: the database types and schema,
 * drizzle-orm, zod and the suggestion rules only; never src/lib/ai/**. Every query is scoped by
 * `user_id`. The stored strings are model output, so they are re-checked on every read (zod shape,
 * then usableSuggestions): a set with nothing usable left reads as none.
 */

export type SuggestionSet = {
  id: string;
  threadId: string;
  /** The message the suggestions answer: shown and usable only while it is the thread's newest visible message. */
  parentMessageId: string;
  suggestions: string[];
  /** Send-as-assistant: who the set was written for; a click sends as this sender. Absent means "me". */
  sender?: "me" | "assistant";
  createdAt: Date;
};

const storedShape = z.array(z.string()).min(1).max(SUGGESTION_MAX_COUNT);

const columns = {
  id: replySuggestions.id,
  threadId: replySuggestions.threadId,
  parentMessageId: replySuggestions.parentMessageId,
  suggestions: replySuggestions.suggestions,
  sender: replySuggestions.sender,
  createdAt: replySuggestions.createdAt,
};

function toSet(row: { id: string; threadId: string; parentMessageId: string; suggestions: unknown; sender: string; createdAt: Date } | undefined): SuggestionSet | null {
  if (!row) return null;
  const parsed = storedShape.safeParse(row.suggestions);
  if (!parsed.success) return null;
  const suggestions = usableSuggestions(parsed.data);
  if (suggestions.length === 0) return null;
  // Anything but "assistant" (the CHECK allows only me/assistant) reads as the owner.
  const sender = row.sender === "assistant" ? "assistant" : "me";
  return { id: row.id, threadId: row.threadId, parentMessageId: row.parentMessageId, suggestions, sender, createdAt: row.createdAt };
}

/** The thread's latest set (there is at most one per thread), or null. */
export async function latestSuggestions(ex: Executor, userId: string, threadId: string): Promise<SuggestionSet | null> {
  const [row] = await ex
    .select(columns)
    .from(replySuggestions)
    .where(and(eq(replySuggestions.threadId, threadId), eq(replySuggestions.userId, userId)))
    .limit(1);
  return toSet(row);
}

/** A set by id (for the click), or null if it is missing, another user's, or has nothing usable. */
export async function getSuggestionSet(ex: Executor, userId: string, id: string): Promise<SuggestionSet | null> {
  const [row] = await ex
    .select(columns)
    .from(replySuggestions)
    .where(and(eq(replySuggestions.id, id), eq(replySuggestions.userId, userId)))
    .limit(1);
  return toSet(row);
}
