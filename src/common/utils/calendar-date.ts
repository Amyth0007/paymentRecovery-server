/**
 * ============================================================================
 * CALENDAR DATE HELPERS  —  "what day is it" in an organization's timezone
 * ============================================================================
 * Used by attendance / workforce services (today's date for an org) and by
 * the organization schemas (validating the `timezone` field).
 * ============================================================================
 */

/**
 * Returns the local calendar date as YYYY-MM-DD in the given IANA timezone.
 * ("en-CA" is used only because it formats dates as YYYY-MM-DD.)
 *
 * Example:
 *   calendarDate("Asia/Kolkata", new Date("2026-11-29T20:00:00Z")) // "2026-11-30"
 *   calendarDate("UTC",          new Date("2026-11-29T20:00:00Z")) // "2026-11-29"
 */
export function calendarDate(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * True when Intl knows the timezone name.
 *
 * Example:
 *   isValidTimeZone("Asia/Kolkata") // true
 *   isValidTimeZone("Mars/Base")    // false
 */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    calendarDate(timeZone);
    return true;
  } catch {
    return false;
  }
}
