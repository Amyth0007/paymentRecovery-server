/**
 * ============================================================================
 * WORKDAY DATE HELPERS  (pure functions, no DB)
 * ============================================================================
 *
 * Dates here are plain "YYYY-MM-DD" strings in the ORGANIZATION's time zone
 * (the `attendance_date` column is a Postgres `date`, not a timestamp).
 *
 * The tricky case is an overnight shift (e.g. 22:00 -> 06:00). A punch at
 * 03:00 on 2026-11-29 belongs to the 2026-11-28 workday, so check-in uses
 * shouldUsePreviousOvernightWorkday() to decide which date to file it under:
 *
 *   attendance.service.ts checkIn()
 *     local time 2026-11-29 03:00, yesterday's shift 22:00-06:00 (crossesMidnight)
 *       └─► shouldUsePreviousOvernightWorkday(180, { crossesMidnight: true, endTime: "06:00" })
 *             -> true  -> attendanceDate = previousDay("2026-11-29") = "2026-11-28"
 *
 * Noon UTC is used as the anchor so adding/subtracting a day never trips over
 * a DST change or a UTC offset.
 * ============================================================================
 */

/**
 * EXAMPLE  previousDay("2026-03-01")  // "2026-02-28"
 */
export function previousDay(date: string): string {
  const day = new Date(`${date}T12:00:00.000Z`);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

/**
 * EXAMPLE  nextDay("2026-12-31")  // "2027-01-01"
 */
export function nextDay(date: string): string {
  const day = new Date(`${date}T12:00:00.000Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

/**
 * True when a punch at `minuteOfDay` (0–1439, org local time) still belongs to
 * YESTERDAY's overnight shift, i.e. yesterday's shift crosses midnight and the
 * punch is at or before that shift's end time.
 *
 * EXAMPLES  (shift = { crossesMidnight: true, endTime: "06:00" })
 *   shouldUsePreviousOvernightWorkday(180, shift)  // true   (03:00 <= 06:00)
 *   shouldUsePreviousOvernightWorkday(540, shift)  // false  (09:00 >  06:00)
 *   shouldUsePreviousOvernightWorkday(180, null)   // false  (no shift yesterday)
 */
export function shouldUsePreviousOvernightWorkday(
  minuteOfDay: number,
  shift: { crossesMidnight: boolean; endTime: string } | null,
): boolean {
  if (!shift?.crossesMidnight) return false;
  const [hour, minute] = shift.endTime.split(":").map(Number);
  return minuteOfDay <= hour * 60 + minute;
}
