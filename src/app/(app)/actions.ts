"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { db } from "@/db";
import { deleteAccount, getAccount, ReauthRequiredError, setLabel } from "@/lib/accounts";
import { ActionError, guardedAction, logActionError } from "@/lib/action-errors";
import { audit } from "@/lib/audit";
import { accountDisconnectedDetail } from "@/lib/audit-details";
import { decrypt } from "@/lib/crypto";
import { env } from "@/lib/env";
import { gmailClientFor } from "@/lib/gmail/runtime";
import { stopWatchBeforeDisconnect } from "@/lib/gmail/watch-stop";
import { googleClient } from "@/lib/google";
import { checkGoogleConnection } from "@/lib/google-api";
import { errorName, sqlState } from "@/lib/pg-errors";
import { destroySession } from "@/lib/session";
import { requireActionUser } from "./action-guard";

const idSchema = z.uuid();

export async function signOut() {
  await destroySession();
  redirect("/login");
}

/**
 * H2a: every action below except signOut starts with requireActionUser() (sign-in plus the strict
 * Origin check, B10), and every database write is wrapped so a failure is logged content-free and
 * replaced by ActionError (B1). signOut must still work without a valid session.
 */
export async function updateLabel(formData: FormData) {
  const user = await requireActionUser();
  const id = idSchema.parse(formData.get("accountId"));
  const label = z.enum(["personal", "business"]).parse(formData.get("label"));
  await guardedAction("updateLabel", async () => {
    if (await setLabel(db(), user.id, id, label)) {
      await audit({ userId: user.id, accountId: id, action: "account.label_changed", detail: { label } });
    }
  });
  revalidatePath("/");
}

export async function disconnect(formData: FormData) {
  const user = await requireActionUser();
  const id = idSchema.parse(formData.get("accountId"));
  const account = await getAccount(db(), user.id, id);
  if (!account) return;
  // Stop Gmail push notifications (best-effort; never blocks the disconnect).
  await stopWatchBeforeDisconnect(db(), account, gmailClientFor(account));
  // Revoke at Google first so the grant disappears from the user's Google security settings too.
  const token = account.refreshTokenEnc ?? account.accessTokenEnc;
  if (token) {
    await googleClient("connect")
      .revokeToken(decrypt(token, env().ALEX_ENCRYPTION_KEY))
      .catch((err) => console.warn("Google token revocation failed; deleting locally anyway", { accountId: id, error: errorName(err) }));
  }
  // Deleting the account also deletes its stored mail (ON DELETE CASCADE). The default form retries
  // a lost deadlock (40P01) up to DELETE_ACCOUNT_ATTEMPTS times.
  try {
    await deleteAccount(db(), user.id, id);
  } catch (err) {
    // H2a (B1): logged content-free; the raw error (whose message can carry bound values) is never rethrown.
    logActionError("disconnect", err);
    // Security N3 (phase-2-followups-2): a Disconnect that still fails is audited (ids and a
    // content-free code only, never the address) and stays a visible failure. The account row still
    // exists, so the audit's account FK holds; if the audit fails too (database down), that's only logged.
    try {
      await audit({ userId: user.id, accountId: id, action: "account.disconnect_failed", detail: { code: sqlState(err) ?? errorName(err) } });
    } catch (auditErr) {
      console.error("disconnect failure audit failed", { accountId: id, error: errorName(auditErr), code: sqlState(auditErr) });
    }
    throw new ActionError();
  }
  await guardedAction("disconnect", () => audit({ userId: user.id, action: "account.disconnected", detail: accountDisconnectedDetail(account) }));
  revalidatePath("/");
}

export type CheckResult = { ok: true; message: string } | { ok: false; message: string } | null;

export async function testConnection(_prev: CheckResult, formData: FormData): Promise<CheckResult> {
  const user = await requireActionUser();
  const id = idSchema.parse(formData.get("accountId"));
  const account = await getAccount(db(), user.id, id);
  if (!account) return { ok: false, message: "Account not found." };
  try {
    const r = await checkGoogleConnection(account);
    return {
      ok: true,
      message: `Working: Gmail reports ${r.gmailMessagesTotal.toLocaleString()} messages; ${r.calendars} calendars visible.`,
    };
  } catch (err) {
    if (err instanceof ReauthRequiredError) {
      revalidatePath("/");
      return { ok: false, message: "Google no longer accepts this connection. Reconnect the account." };
    }
    // H2a (B4): getJson's error message can carry part of a Google error body, so only the class name.
    console.error("Connection check failed", { accountId: id, error: errorName(err) });
    return { ok: false, message: "Check failed. See server logs for details." };
  }
}
