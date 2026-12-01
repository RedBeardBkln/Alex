import { and, asc, eq, sql } from "drizzle-orm";
import type { Executor } from "@/db";
import { replyTemplates, type ReplyTemplate } from "@/db/schema";
import { audit } from "@/lib/audit";
import { hasDisallowedControl, isBidiControl, stripInvisible, wellFormed } from "@/lib/approvals/text";
import { templateIdDetail, templatesReorderedDetail, type QuickReplyAuditAction } from "./audit-details";

/**
 * Quick reply templates (QR1, plan A.6): short replies the owner writes on /settings. One set for
 * every account (owner Q5), so nothing here references an account and a Disconnect leaves them.
 *
 * Page-safe: imports only the database types and schema, drizzle-orm, the audit helper and the
 * import-free text helpers. Never src/lib/ai/** (pages import this module).
 *
 * Every query is scoped by `user_id`. Each write is one transaction whose first statement takes a
 * per-user advisory lock (so two creates can't both pass the limit and two moves can't interleave),
 * then the change and its audit row. No account lock: no template row references an account, and
 * the audit rows carry a null account id (as setTimeZone and the task writes). Audit details hold
 * the template id only, never a title or body.
 */

/** Owner Q5: at most 20 templates, title 1-60 and body 1-2,000 UTF-16 units after trimming. */
export const TEMPLATE_LIMIT = 20;
export const TEMPLATE_TITLE_MAX = 60;
export const TEMPLATE_BODY_MAX = 2_000;
/** What the form fields accept before the rules run: longer raw input is refused as too long without parsing. */
export const TEMPLATE_TITLE_FORM_MAX = 1_000;
export const TEMPLATE_BODY_FORM_MAX = 10_000;

export type TemplateInputError = "title_invalid" | "title_empty" | "title_too_long" | "body_invalid" | "body_empty" | "body_too_long";
export type TemplateInput = { title: string; body: string };

const normalizeNewlines = (s: string) => s.replace(/\r\n?/g, "\n");

/**
 * C0 controls (tab and newline included), DEL, C1 controls, bidi controls and U+2028/U+2029: none
 * belongs in a one-line title. The same rule as task titles (src/lib/tasks/validate.ts).
 */
function hasTitleForbidden(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f) || c === 0x2028 || c === 0x2029 || isBidiControl(c)) return true;
  }
  return false;
}

/** C1 or bidi controls (the body allows tab and newline; other C0 controls and DEL are checked by hasDisallowedControl). */
function hasC1OrBidi(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 0x80 && c <= 0x9f) || isBidiControl(c)) return true;
  }
  return false;
}

/**
 * The owner's title and body to stored values, or a fixed refusal code (typed text never appears
 * in one). CRLF and CR become LF; lone surrogates become U+FFFD. A value made only of invisible
 * characters counts as empty; other invisible characters (e.g. ZWJ in emoji) are kept, and the
 * approval page's invisible-character warning still shows them.
 */
export function parseTemplateInput(rawTitle: string, rawBody: string): { ok: true; value: TemplateInput } | { ok: false; error: TemplateInputError } {
  if (rawTitle.length > TEMPLATE_TITLE_FORM_MAX) return { ok: false, error: "title_too_long" };
  if (rawBody.length > TEMPLATE_BODY_FORM_MAX) return { ok: false, error: "body_too_long" };

  const titleText = normalizeNewlines(rawTitle);
  if (hasTitleForbidden(titleText)) return { ok: false, error: "title_invalid" };
  const title = wellFormed(titleText.trim());
  if (stripInvisible(title).trim().length === 0) return { ok: false, error: "title_empty" };
  if (title.length > TEMPLATE_TITLE_MAX) return { ok: false, error: "title_too_long" };

  const bodyText = normalizeNewlines(rawBody);
  if (hasDisallowedControl(bodyText) || hasC1OrBidi(bodyText)) return { ok: false, error: "body_invalid" };
  const body = wellFormed(bodyText.trim());
  if (stripInvisible(body).trim().length === 0) return { ok: false, error: "body_empty" };
  if (body.length > TEMPLATE_BODY_MAX) return { ok: false, error: "body_too_long" };

  return { ok: true, value: { title, body } };
}

export type TemplateRow = Pick<ReplyTemplate, "id" | "title" | "body" | "position">;

const rowColumns = { id: replyTemplates.id, title: replyTemplates.title, body: replyTemplates.body, position: replyTemplates.position };
const ORDER = [asc(replyTemplates.position), asc(replyTemplates.createdAt), asc(replyTemplates.id)];

/** The owner's templates in their order (position, then created_at, then id). */
export async function listTemplates(ex: Executor, userId: string): Promise<TemplateRow[]> {
  return ex
    .select(rowColumns)
    .from(replyTemplates)
    .where(eq(replyTemplates.userId, userId))
    .orderBy(...ORDER)
    .limit(TEMPLATE_LIMIT);
}

/** One of the owner's templates, or null (missing, or another user's). */
export async function getTemplate(ex: Executor, userId: string, templateId: string): Promise<TemplateRow | null> {
  const [row] = await ex
    .select(rowColumns)
    .from(replyTemplates)
    .where(and(eq(replyTemplates.id, templateId), eq(replyTemplates.userId, userId)))
    .limit(1);
  return row ?? null;
}

async function lockTemplates(tx: Executor, userId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`alex-reply-templates:${userId}`}))`);
}

async function auditTemplate(tx: Executor, userId: string, action: QuickReplyAuditAction, detail: Record<string, unknown>): Promise<void> {
  await audit({ userId, accountId: null, action, detail }, tx);
}

/** Adds a template at the end of the list. Refused at TEMPLATE_LIMIT, also under concurrent creates. */
export async function createTemplate(
  ex: Executor,
  userId: string,
  input: TemplateInput,
): Promise<{ ok: true; templateId: string } | { ok: false; error: "limit_reached" }> {
  return ex.transaction(async (tx) => {
    await lockTemplates(tx, userId);
    const [stats] = await tx
      .select({ n: sql<number>`count(*)::int`, max: sql<number>`coalesce(max(${replyTemplates.position}), -1)::int` })
      .from(replyTemplates)
      .where(eq(replyTemplates.userId, userId));
    if ((stats?.n ?? 0) >= TEMPLATE_LIMIT) return { ok: false as const, error: "limit_reached" as const };
    const [row] = await tx
      .insert(replyTemplates)
      .values({ userId, title: input.title, body: input.body, position: (stats?.max ?? -1) + 1 })
      .returning({ id: replyTemplates.id });
    await auditTemplate(tx, userId, "quick_reply.template_created", templateIdDetail(row!.id));
    return { ok: true as const, templateId: row!.id };
  });
}

/** Saves a new title and body. `changed: false` (and no audit) when both are what is stored. */
export async function updateTemplate(
  ex: Executor,
  userId: string,
  templateId: string,
  input: TemplateInput,
): Promise<{ ok: true; changed: boolean } | { ok: false; error: "not_found" }> {
  return ex.transaction(async (tx) => {
    await lockTemplates(tx, userId);
    const [row] = await tx
      .update(replyTemplates)
      .set({ title: input.title, body: input.body, updatedAt: new Date() })
      .where(
        and(
          eq(replyTemplates.id, templateId),
          eq(replyTemplates.userId, userId),
          sql`(${replyTemplates.title}, ${replyTemplates.body}) IS DISTINCT FROM (${input.title}::text, ${input.body}::text)`,
        ),
      )
      .returning({ id: replyTemplates.id });
    if (!row) {
      const [exists] = await tx
        .select({ id: replyTemplates.id })
        .from(replyTemplates)
        .where(and(eq(replyTemplates.id, templateId), eq(replyTemplates.userId, userId)))
        .limit(1);
      return exists ? { ok: true as const, changed: false } : { ok: false as const, error: "not_found" as const };
    }
    await auditTemplate(tx, userId, "quick_reply.template_updated", templateIdDetail(templateId));
    return { ok: true as const, changed: true };
  });
}

export async function deleteTemplate(ex: Executor, userId: string, templateId: string): Promise<{ ok: true } | { ok: false; error: "not_found" }> {
  return ex.transaction(async (tx) => {
    await lockTemplates(tx, userId);
    const [row] = await tx
      .delete(replyTemplates)
      .where(and(eq(replyTemplates.id, templateId), eq(replyTemplates.userId, userId)))
      .returning({ id: replyTemplates.id });
    if (!row) return { ok: false as const, error: "not_found" as const };
    await auditTemplate(tx, userId, "quick_reply.template_deleted", templateIdDetail(templateId));
    return { ok: true as const };
  });
}

/**
 * Moves a template one place up or down. At an edge it is a no-op (`moved: false`, no audit).
 * The positions are rewritten as 0..n-1 in the new order, so ties or gaps left by deletes never
 * make a move ineffective.
 */
export async function moveTemplate(
  ex: Executor,
  userId: string,
  templateId: string,
  direction: "up" | "down",
): Promise<{ ok: true; moved: boolean } | { ok: false; error: "not_found" }> {
  return ex.transaction(async (tx) => {
    await lockTemplates(tx, userId);
    const rows = await tx
      .select({ id: replyTemplates.id, position: replyTemplates.position })
      .from(replyTemplates)
      .where(eq(replyTemplates.userId, userId))
      .orderBy(...ORDER);
    const i = rows.findIndex((r) => r.id === templateId);
    if (i < 0) return { ok: false as const, error: "not_found" as const };
    const j = direction === "up" ? i - 1 : i + 1;
    if (j < 0 || j >= rows.length) return { ok: true as const, moved: false };
    const order = [...rows];
    [order[i], order[j]] = [order[j]!, order[i]!];
    for (let k = 0; k < order.length; k++) {
      if (order[k]!.position === k) continue;
      await tx
        .update(replyTemplates)
        .set({ position: k })
        .where(and(eq(replyTemplates.id, order[k]!.id), eq(replyTemplates.userId, userId)));
    }
    await auditTemplate(tx, userId, "quick_reply.templates_reordered", templatesReorderedDetail());
    return { ok: true as const, moved: true };
  });
}
