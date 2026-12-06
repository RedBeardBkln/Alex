import { GmailApiError, GmailShapeError } from "@/lib/gmail/client";

/**
 * Content-free code of a failed alias check (send-as-assistant), in the same format as the signature
 * read's codes (`signatureErrorCode` in src/lib/signatures/refresh.ts, which only the sync imports):
 * `http_<status>[:<reason>]`, `shape`, or `error[:<Error.name>]`. Never a message or an address.
 */
const NAME_RE = /^[A-Za-z]{1,40}$/;

export function aliasErrorCode(err: unknown): string {
  if (err instanceof GmailApiError) return `http_${err.status}${err.reason ? `:${err.reason}` : ""}`;
  if (err instanceof GmailShapeError) return "shape";
  if (err instanceof Error && NAME_RE.test(err.name)) return `error:${err.name}`;
  return "error";
}
