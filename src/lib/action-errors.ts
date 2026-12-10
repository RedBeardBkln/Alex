import { errorName, sqlState } from "@/lib/pg-errors";

/**
 * Content-free errors for the older Server Actions (H2a, B1): the approval queue, the Accounts page
 * and the thread page's AI actions. A Drizzle query error's message includes the bound parameters
 * (addresses, subjects, body text), and Next.js logs an uncaught Server Action error with its
 * message. So each service write in those actions is wrapped: the original error is logged only as
 * `{action, error, code}` and replaced by `ActionError`, whose message is fixed and which carries
 * no `cause`. In production Next.js shows the client a generic message with a digest anyway.
 *
 * Not TaskActionError (src/lib/tasks/errors.ts): its "Nothing was saved" can be false here, for
 * example after an approve whose send succeeded but whose recording failed.
 */
export const ACTION_ERROR_MESSAGE = "Alex couldn't finish that action.";

export class ActionError extends Error {
  constructor() {
    super(ACTION_ERROR_MESSAGE);
    this.name = "ActionError";
  }
}

/** Logs the action name, the error's class name and its SQLSTATE, never its message or cause. */
export function logActionError(action: string, err: unknown): void {
  console.error("server action failed", { action, error: errorName(err), code: sqlState(err) });
}

/**
 * Runs one service call and returns its result. On any error: logs it content-free and throws a
 * fresh `ActionError` (the original error is dropped, not chained). Callers keep `redirect()` and
 * `notFound()` outside `fn`, so a Next.js control-flow throw is never wrapped.
 */
export async function guardedAction<T>(action: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    logActionError(action, err);
    throw new ActionError();
  }
}
