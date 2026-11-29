/**
 * ============================================================================
 * WORKING-TIME / BREAK CALCULATOR  (pure functions, no DB)
 * ============================================================================
 *
 * Turns a check-in and check-out instant into worked minutes, subtracting any
 * UNPAID breaks of the employee's shift that overlap the time on site.
 *
 * WHERE IT IS USED
 *   attendance.service.ts
 *     checkOut()          -> calculateWorkingMinutes(...) stored on attendance_records
 *     reviewCorrection()  -> recalculated when an approved correction moves a time
 *     halfDayThresholdMinutes() -> calculateScheduledShiftMinutes(...)
 *
 * Shift and break times are "HH:MM" wall-clock times in the ORG's time zone;
 * zonedDateTimeToUtc() turns them into real instants so they can be compared
 * with the punch timestamps (which are UTC ISO strings).
 * ============================================================================
 */
import { nextDay } from "./workday.js";

/** One break inside a shift, e.g. { name: "Lunch", startTime: "13:00", endTime: "13:30", paid: false } */
export type ShiftBreak = {
  name: string;
  startTime: string; // "HH:MM"
  endTime: string; // "HH:MM"
  paid: boolean;
};

/** The subset of a `shifts` row the calculator needs. `null` shift = no breaks to deduct. */
export type ShiftInfo = {
  startTime?: string;
  endTime?: string;
  crossesMidnight?: boolean;
  breaks?: ShiftBreak[];
};

/**
 * Converts a wall-clock date + time in `timeZone` to the matching UTC instant.
 *
 * HOW: start by guessing that the wall time IS UTC, format that guess in the
 * target zone, and shift the guess by the difference. Up to 3 passes settle it
 * even around DST transitions (Intl has no direct "zoned -> UTC" API).
 *
 * EXAMPLE
 *   zonedDateTimeToUtc("2026-11-29", "13:00", "Asia/Kolkata")
 *     // 2026-11-29T07:30:00.000Z  (IST is UTC+05:30)
 */
export function zonedDateTimeToUtc(dateStr: string, timeStr: string, timeZone: string): Date {
  const [year, month, day] = dateStr.split("-").map(Number);
  const [hour, minute] = timeStr.split(":").map(Number);
  const targetWallTime = Date.UTC(year, month - 1, day, hour, minute);
  let guess = targetWallTime;
  for (let pass = 0; pass < 3; pass += 1) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(guess));
    const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
    const actualWallTime = Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      get("hour"),
      get("minute"),
    );
    guess += targetWallTime - actualWallTime;
  }
  return new Date(guess);
}

/**
 * Length of a scheduled shift in minutes (breaks NOT subtracted). An end time
 * at or before the start time is treated as "next day".
 *
 * EXAMPLES
 *   calculateScheduledShiftMinutes("09:00", "18:00", false)  // 540
 *   calculateScheduledShiftMinutes("22:00", "06:00", true)   // 480
 */
export function calculateScheduledShiftMinutes(
  startTime: string,
  endTime: string,
  crossesMidnight: boolean,
): number {
  const [startH, startM] = startTime.split(":").map(Number);
  const [endH, endM] = endTime.split(":").map(Number);
  const startMinutes = startH * 60 + startM;
  let endMinutes = endH * 60 + endM;
  if (crossesMidnight || endMinutes <= startMinutes) {
    endMinutes += 1440;
  }
  return Math.max(0, endMinutes - startMinutes);
}

/**
 * Worked minutes between check-in and check-out, minus the part of each
 * unpaid break that falls inside that window.
 *
 * STEPS
 *   1. gross = floor((checkOut - checkIn) / 1 min)
 *   2. no shift / no breaks -> return gross as working time
 *   3. for each UNPAID break:
 *        a. place it on the right calendar date (an overnight shift's
 *           post-midnight break, e.g. 02:00, belongs to workdayDate + 1)
 *        b. convert its start/end to UTC in the org time zone
 *        c. add the overlap between [checkIn, checkOut] and [breakStart, breakEnd]
 *   4. working = max(0, gross - unpaid)
 *
 * EXAMPLE  (Asia/Kolkata, shift 09:00-18:00 with unpaid lunch 13:00-13:30)
 *   checkIn  2026-11-29T03:30:00Z  (09:00 IST)
 *   checkOut 2026-11-29T12:30:00Z  (18:00 IST)
 *   -> { totalGrossMinutes: 540, unpaidBreakMinutes: 30, totalWorkingMinutes: 510 }
 *   Leaving at 13:15 IST instead would deduct only the 15 overlapping minutes.
 */
export function calculateWorkingMinutes(
  checkIn: Date,
  checkOut: Date,
  shift: ShiftInfo | null,
  workdayDate: string,
  timezone: string,
): { totalGrossMinutes: number; unpaidBreakMinutes: number; totalWorkingMinutes: number } {
  const totalGrossMinutes = Math.max(
    0,
    Math.floor((checkOut.getTime() - checkIn.getTime()) / 60_000),
  );
  if (!shift || !shift.breaks || shift.breaks.length === 0) {
    return { totalGrossMinutes, unpaidBreakMinutes: 0, totalWorkingMinutes: totalGrossMinutes };
  }

  const [shiftStartH, shiftStartM] = (shift.startTime || "09:00").split(":").map(Number);
  const shiftStartMin = shiftStartH * 60 + shiftStartM;
  let unpaidBreakMinutes = 0;

  for (const brk of shift.breaks) {
    if (brk.paid) continue;
    const [bStartH, bStartM] = brk.startTime.split(":").map(Number);
    const [bEndH, bEndM] = brk.endTime.split(":").map(Number);
    const bStartMin = bStartH * 60 + bStartM;
    const bEndMin = bEndH * 60 + bEndM;

    // Overnight shift (22:00-06:00): a break starting before the shift start
    // time (e.g. 02:00) happens after midnight, on the next calendar date.
    let bStartDate = workdayDate;
    if (shift.crossesMidnight && bStartMin < shiftStartMin) {
      bStartDate = nextDay(workdayDate);
    }

    // A break that itself wraps midnight (23:45-00:15) ends on the following date.
    let bEndDate = bStartDate;
    if (bEndMin <= bStartMin) {
      bEndDate = nextDay(bStartDate);
    }

    const bStartUtc = zonedDateTimeToUtc(bStartDate, brk.startTime, timezone);
    const bEndUtc = zonedDateTimeToUtc(bEndDate, brk.endTime, timezone);

    // Interval intersection: only the part of the break the employee was on site counts.
    const overlapStart = Math.max(checkIn.getTime(), bStartUtc.getTime());
    const overlapEnd = Math.min(checkOut.getTime(), bEndUtc.getTime());
    if (overlapEnd > overlapStart) {
      unpaidBreakMinutes += Math.floor((overlapEnd - overlapStart) / 60_000);
    }
  }

  const totalWorkingMinutes = Math.max(0, totalGrossMinutes - unpaidBreakMinutes);
  return { totalGrossMinutes, unpaidBreakMinutes, totalWorkingMinutes };
}
