/**
 * ============================================================================
 * EFFECTIVE SHIFT RESOLUTION  —  "which shift is this person working on date X?"
 * ============================================================================
 *
 * FLOW
 *   attendance.service.ts (getAttendanceConfig / checkIn / checkOut / reviewCorrection)
 *     └─► getEffectiveShiftForDate(orgId, workforceEmployeeId, "2026-11-29")
 *           1. approved shift swap on that date?  -> the OTHER person's shift
 *           2. else latest shift assignment whose [effective_from, effective_to] covers the date
 *           3. else null  (callers fall back to the attendance policy's 09:00 / 18:00)
 *     └─► PostgreSQL: shift_swaps, shift_assignments, shifts
 *
 * NOTE: `employeeProfileId` is a `workforce_employees.id`, NOT a `users.id`.
 * The service first maps the logged-in user to their active profile.
 * ============================================================================
 */
import { and, desc, eq, gte, isNull, lte, or } from "drizzle-orm";
import { db } from "../../database/connection.js";
import { shiftAssignments, shifts, shiftSwaps } from "../../database/schema.js";

/**
 * A full `shifts` row, e.g.
 *   { id: "…", name: "Night", startTime: "22:00", endTime: "06:00", crossesMidnight: true,
 *     flexibleWindowMinutes: 15, breaks: [{ name: "Meal", startTime: "02:00", endTime: "02:30", paid: false }],
 *     weeklyOffs: [0] }
 */
export type EffectiveShift = typeof shifts.$inferSelect;

/** Loads one shift of the organization by id; null when the id is null or not found. */
async function loadShift(
  organizationId: string,
  shiftId: string | null,
): Promise<EffectiveShift | null> {
  if (!shiftId) return null;
  const rows = await db
    .select()
    .from(shifts)
    .where(and(eq(shifts.id, shiftId), eq(shifts.organizationId, organizationId)))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Returns the shift row effective for a workforce employee on a date, or null.
 *
 * STEPS
 *   1. Approved swap for the date where the employee is requester or target:
 *        requester -> works the target's shift, target -> works the requester's shift.
 *        (If that shift row is missing, fall through to step 2.)
 *   2. Most recent assignment with effective_from <= date AND
 *      (effective_to IS NULL OR effective_to >= date).
 *
 * EXAMPLE
 *   Assignments for profile P: Day (from 2026-01-01), Night (from 2026-11-01, no end)
 *   getEffectiveShiftForDate(org, P, "2026-11-29")  // Night shift row
 *   getEffectiveShiftForDate(org, P, "2026-10-15")  // Day shift row
 *   ...plus an approved swap on 2026-11-29 where P is requester and target works "Day"
 *   getEffectiveShiftForDate(org, P, "2026-11-29")  // Day shift row (swap wins)
 */
export async function getEffectiveShiftForDate(
  organizationId: string,
  employeeProfileId: string,
  date: string,
): Promise<EffectiveShift | null> {
  // 1. Check for an approved swap on this date
  const [swap] = await db
    .select()
    .from(shiftSwaps)
    .where(
      and(
        eq(shiftSwaps.organizationId, organizationId),
        eq(shiftSwaps.shiftDate, date),
        eq(shiftSwaps.status, "approved"),
        or(
          eq(shiftSwaps.requesterEmployeeId, employeeProfileId),
          eq(shiftSwaps.targetEmployeeId, employeeProfileId),
        ),
      ),
    )
    .limit(1);

  if (swap) {
    if (swap.requesterEmployeeId === employeeProfileId) {
      const shift = await loadShift(organizationId, swap.targetShiftId);
      if (shift) return shift;
    } else if (swap.targetEmployeeId === employeeProfileId) {
      const shift = await loadShift(organizationId, swap.requesterShiftId);
      if (shift) return shift;
    }
  }

  // 2. Regular shift assignment (newest effective_from that still covers the date)
  const [assignment] = await db
    .select({ shift: shifts })
    .from(shiftAssignments)
    .leftJoin(shifts, eq(shifts.id, shiftAssignments.shiftId))
    .where(
      and(
        eq(shiftAssignments.organizationId, organizationId),
        eq(shiftAssignments.employeeId, employeeProfileId),
        lte(shiftAssignments.effectiveFrom, date),
        or(isNull(shiftAssignments.effectiveTo), gte(shiftAssignments.effectiveTo, date)),
      ),
    )
    .orderBy(desc(shiftAssignments.effectiveFrom))
    .limit(1);

  return assignment?.shift ?? null;
}
