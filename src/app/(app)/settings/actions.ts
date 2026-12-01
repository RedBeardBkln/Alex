"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { db } from "@/db";
import { createTemplate, deleteTemplate, moveTemplate, parseTemplateInput, updateTemplate } from "@/lib/quick-replies/templates";
import { setTimeZone } from "@/lib/settings";
import { guardedWrite } from "@/lib/tasks/errors";
import { normalizeTimeZone } from "@/lib/tasks/time";
import { requireActionUser } from "../action-guard";

/**
 * Saves the owner's time zone (Phase T, plan 6.1). The typed name (`zone_text`, filled by the
 * "Use this browser's zone" button when the browser's name isn't in the list) wins over the select.
 * Either way it is validated and canonicalised on the server; an unknown name is refused by code.
 */
export async function setTimeZoneAction(formData: FormData) {
  const user = await requireActionUser();
  const typed = formData.get("zone_text");
  const picked = formData.get("zone");
  const raw = typeof typed === "string" && typed.trim() !== "" ? typed : typeof picked === "string" ? picked : "";
  const zone = raw.length <= 200 ? normalizeTimeZone(raw) : null;
  if (!zone) redirect("/settings?error=zone_invalid");
  await guardedWrite("setTimeZone", () => setTimeZone(db(), user.id, zone));
  revalidatePath("/", "layout");
  redirect("/settings?notice=saved");
}

// ---- Quick replies (QR1, plan A.6) ----------------------------------------------------------------
// Each action: sign-in plus the strict Origin check first; ids and the direction through zod; the
// title and body through parseTemplateInput (which refuses oversize raw input before parsing);
// refusals as fixed codes in the URL (typed text never goes into a URL); the write wrapped by
// guardedWrite, so a database error (whose message would include the template text) is logged
// content-free and replaced by a fixed error. Redirects are outside the wrapped call.

const templateIdSchema = z.uuid();
const directionSchema = z.enum(["up", "down"]);

function text(formData: FormData, name: string): string {
  const v = formData.get(name);
  return typeof v === "string" ? v : "";
}

function readTemplateId(formData: FormData): string | null {
  const r = templateIdSchema.safeParse(formData.get("templateId"));
  return r.success ? r.data : null;
}

const settingsNotice = (code: string) => `/settings?notice=${code}#quick-replies`;
const settingsError = (code: string) => `/settings?error=${code}#quick-replies`;

export async function createTemplateAction(formData: FormData) {
  const user = await requireActionUser();
  const parsed = parseTemplateInput(text(formData, "title"), text(formData, "body"));
  if (!parsed.ok) redirect(settingsError(parsed.error));
  const result = await guardedWrite("createTemplate", () => createTemplate(db(), user.id, parsed.value));
  if (!result.ok) redirect(settingsError(result.error));
  revalidatePath("/settings");
  redirect(settingsNotice("template_added"));
}

export async function updateTemplateAction(formData: FormData) {
  const user = await requireActionUser();
  const templateId = readTemplateId(formData);
  if (!templateId) redirect(settingsError("template_gone"));
  const parsed = parseTemplateInput(text(formData, "title"), text(formData, "body"));
  if (!parsed.ok) redirect(settingsError(parsed.error));
  const result = await guardedWrite("updateTemplate", () => updateTemplate(db(), user.id, templateId, parsed.value));
  if (!result.ok) redirect(settingsError("template_gone"));
  revalidatePath("/settings");
  redirect(settingsNotice(result.changed ? "template_saved" : "template_unchanged"));
}

export async function deleteTemplateAction(formData: FormData) {
  const user = await requireActionUser();
  const templateId = readTemplateId(formData);
  if (!templateId) redirect(settingsError("template_gone"));
  if (text(formData, "confirm") !== "yes") redirect(settingsError("confirm_delete"));
  const result = await guardedWrite("deleteTemplate", () => deleteTemplate(db(), user.id, templateId));
  if (!result.ok) redirect(settingsError("template_gone"));
  revalidatePath("/settings");
  redirect(settingsNotice("template_deleted"));
}

export async function moveTemplateAction(formData: FormData) {
  const user = await requireActionUser();
  const templateId = readTemplateId(formData);
  if (!templateId) redirect(settingsError("template_gone"));
  const direction = directionSchema.safeParse(formData.get("direction"));
  if (!direction.success) redirect(settingsError("form_invalid"));
  const result = await guardedWrite("moveTemplate", () => moveTemplate(db(), user.id, templateId, direction.data));
  if (!result.ok) redirect(settingsError("template_gone"));
  revalidatePath("/settings");
  redirect(result.moved ? settingsNotice("template_moved") : "/settings#quick-replies");
}
