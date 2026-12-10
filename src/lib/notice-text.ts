/**
 * H2a (B34): the fixed text for a key that came from the query string, or null. Own keys only, so
 * `?notice=constructor`, `__proto__`, `toString` or `hasOwnProperty` never reach a prototype
 * member. Import-free (used by public and signed-in pages alike).
 */
export function noticeText(map: Readonly<Record<string, string>>, key: unknown): string | null {
  return typeof key === "string" && Object.hasOwn(map, key) ? (map[key] ?? null) : null;
}
