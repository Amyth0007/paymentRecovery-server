/**
 * ============================================================================
 * WORKFORCE REPORTS  (attendance / payroll / overtime / leave summaries)
 * ============================================================================
 *
 * WHAT THIS FILE DOES
 *   Read-only aggregate reports over a date range [from, to] (YYYY-MM-DD,
 *   inclusive). Every report respects the caller's WORKFORCE DATA SCOPE.
 *
 * REQUEST FLOW
 *   app.ts -> /api/v1/workforce-reports -> workforce-reports.routes.ts
 *     GET /attendance?from&to -> attendanceReport
 *     GET /payroll?from&to    -> payrollReport
 *     GET /overtime?from&to   -> overtimeReport
 *     GET /leave?from&to      -> leaveReport
 *       └─► workforce-reports.service.ts ──► PostgreSQL (aggregate SELECTs only)
 *
 * DATA SCOPE (who sees whom) — see data-scope.ts
 *   accessibleWorkforceEmployeeIds(org, actor) returns:
 *     null      -> org-wide access (org_admin, or scope mode "organization"):
 *                  no employee filter is added at all.
 *     ["e1",..] -> restricted sub-admin: only these workforce_employees ids.
 *     []        -> restricted with nothing visible: every query matches nothing.
 *
 * ID SPACES (easy to trip over)
 *   attendance_records / attendance_adjustments .employeeId = USER id (users.id)
 *   leave_requests / overtime_entries / payroll_run_employees .employeeId
 *     = WORKFORCE EMPLOYEE id (workforce_employees.id)
 *   attendanceReport therefore maps workforce ids -> user ids first.
 *
 * Some outputs keep a `_id` key: that is the legacy MongoDB response shape the
 * frontend still reads, so it is preserved deliberately.
 * ============================================================================
 */
import { and, asc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { AuthContext } from "../../common/auth/auth-context.js";
import { db } from "../../database/connection.js";
import {
  attendanceAdjustments,
  attendanceRecords,
  leaveRequests,
  overtimeEntries,
  payrollRunEmployees,
  payrollRuns,
  workforceEmployees,
} from "../../database/schema.js";
import { accessibleWorkforceEmployeeIds } from "./data-scope.js";

/** SQL `coalesce(sum(x), 0)` returned as a JS number (0 when no rows). */
const sumNumber = (value: SQL | unknown) => sql<number>`coalesce(sum(${value}), 0)`.mapWith(Number);
/** SQL `count(*)` returned as a JS number. */
const countNumber = () => sql<number>`count(*)`.mapWith(Number);
/** SQL `count(*) filter (where ...)`: e.g. countWhere(eq(status, "completed")) -> 12. */
const countWhere = (condition: SQL) =>
  sql<number>`count(*) filter (where ${condition})`.mapWith(Number);

/** `inArray` that matches nothing for an empty list (Mongo `$in: []` semantics). */
function inIds(column: Parameters<typeof inArray>[0], ids: string[]): SQL {
  return ids.length ? inArray(column, ids) : sql`false`;
}

/**
 * Attendance summary for a date range.
 * GET /api/v1/workforce-reports/attendance?from=2025-03-01&to=2025-03-31
 *
 * Steps
 *   1. Resolve visible workforce employee ids (null = everyone).
 *   2. If restricted, convert them to USER ids (attendance tables key on users.id);
 *      employees without a linked login are dropped.
 *   3. Run three independent aggregates in parallel:
 *        a. attendance_records counts + total working minutes
 *        b. attendance_adjustments counted per status
 *        c. APPROVED leave_requests overlapping the range (start <= to AND end >= from)
 *   4. Shape the result; when nothing matched, return zeroed objects WITHOUT `_id`
 *      (mirrors the old Mongo $group behaviour the frontend expects).
 *
 * Example output
 *   { from: "2025-03-01", to: "2025-03-31",
 *     attendance: { _id: null, totalRecords: 120, completed: 115, currentlyCheckedIn: 2,
 *                   lateArrivals: 9, totalWorkingMinutes: 55200 },
 *     adjustments: { pending: 3, approved: 7, rejected: 1 },
 *     approvedLeave: { _id: null, approvedRequests: 4, approvedDays: 9 } }
 */
export async function attendanceReport(
  actor: AuthContext,
  orgId: string,
  from: string,
  to: string,
) {
  const profileIds = await accessibleWorkforceEmployeeIds(orgId, actor);
  const profiles = profileIds
    ? profileIds.length
      ? await db
          .select({ userId: workforceEmployees.userId })
          .from(workforceEmployees)
          .where(
            and(
              eq(workforceEmployees.organizationId, orgId),
              inArray(workforceEmployees.id, profileIds),
            ),
          )
      : []
    : null;
  const userIds = profiles
    ? profiles.map((profile) => profile.userId).filter((id): id is string => Boolean(id))
    : null;
  const [records, adjustments, leave] = await Promise.all([
    db
      .select({
        totalRecords: countNumber(),
        completed: countWhere(eq(attendanceRecords.status, "completed")),
        currentlyCheckedIn: countWhere(eq(attendanceRecords.status, "checked_in")),
        lateArrivals: countWhere(eq(attendanceRecords.lateArrival, true)),
        totalWorkingMinutes: sumNumber(attendanceRecords.totalWorkingMinutes),
      })
      .from(attendanceRecords)
      .where(
        and(
          eq(attendanceRecords.organizationId, orgId),
          userIds ? inIds(attendanceRecords.employeeId, userIds) : undefined,
          gte(attendanceRecords.attendanceDate, from),
          lte(attendanceRecords.attendanceDate, to),
        ),
      ),
    db
      .select({ status: attendanceAdjustments.status, count: countNumber() })
      .from(attendanceAdjustments)
      .where(
        and(
          eq(attendanceAdjustments.organizationId, orgId),
          userIds ? inIds(attendanceAdjustments.employeeId, userIds) : undefined,
          gte(attendanceAdjustments.attendanceDate, from),
          lte(attendanceAdjustments.attendanceDate, to),
        ),
      )
      .groupBy(attendanceAdjustments.status),
    db
      .select({ approvedRequests: countNumber(), approvedDays: sumNumber(leaveRequests.days) })
      .from(leaveRequests)
      .where(
        and(
          eq(leaveRequests.organizationId, orgId),
          profileIds ? inIds(leaveRequests.employeeId, profileIds) : undefined,
          eq(leaveRequests.status, "approved"),
          lte(leaveRequests.startDate, to),
          gte(leaveRequests.endDate, from),
        ),
      ),
  ]);
  // A Mongo `$group: { _id: null }` produced no row when nothing matched, and `{ _id: null, ... }` otherwise.
  const attendance =
    records[0] && records[0].totalRecords > 0
      ? { _id: null, ...records[0] }
      : {
          totalRecords: 0,
          completed: 0,
          currentlyCheckedIn: 0,
          lateArrivals: 0,
          totalWorkingMinutes: 0,
        };
  const approvedLeave =
    leave[0] && leave[0].approvedRequests > 0
      ? { _id: null, ...leave[0] }
      : { approvedRequests: 0, approvedDays: 0 };
  return {
    from,
    to,
    attendance,
    adjustments: Object.fromEntries(adjustments.map((item) => [item.status, item.count])),
    approvedLeave,
  };
}

/**
 * Payroll totals per run whose period lies inside [from, to].
 * GET /api/v1/workforce-reports/payroll?from=2025-01-01&to=2025-03-31
 *
 * Steps
 *   1. Resolve visible workforce employee ids (null = everyone).
 *   2. Select runs in state finalized / partially_paid / paid (drafts are excluded)
 *      with periodStart >= from AND periodEnd <= to. A restricted actor only gets
 *      runs that contain at least one visible employee (EXISTS subquery).
 *   3. Load all payslip lines for those runs in ONE query (inArray on runId),
 *      then group them by runId in memory.
 *   4. Per run: drop employees outside the scope, sum totals (minor units), and
 *      compute unpaidMinor = max(0, Σ(netPay - paid)).
 *
 * Example output (INR, minor units = paise)
 *   [{ periodKey: "2025-03", periodStart: "2025-03-01", periodEnd: "2025-03-31", currency: "INR",
 *      totals: { employees: 2, grossEarningsMinor: 9_000_000, deductionsMinor: 1_080_000,
 *                employerContributionsMinor: 540_000, netPayMinor: 7_920_000 },
 *      unpaidMinor: 3_960_000,
 *      employees: [{ employeeNumber: "E001", employeeName: "Asha Rao",
 *                    netPayMinor: 3_960_000, paidMinor: 3_960_000 },
 *                  { employeeNumber: "E002", employeeName: "Ravi Kumar",
 *                    netPayMinor: 3_960_000, paidMinor: 0 }] }]
 */
export async function payrollReport(actor: AuthContext, orgId: string, from: string, to: string) {
  const employeeIds = await accessibleWorkforceEmployeeIds(orgId, actor);
  const runs = await db
    .select({
      id: payrollRuns.id,
      periodKey: payrollRuns.periodKey,
      periodStart: payrollRuns.periodStart,
      periodEnd: payrollRuns.periodEnd,
      currency: payrollRuns.currency,
    })
    .from(payrollRuns)
    .where(
      and(
        eq(payrollRuns.organizationId, orgId),
        inArray(payrollRuns.state, ["finalized", "partially_paid", "paid"]),
        employeeIds
          ? employeeIds.length
            ? sql`exists (select 1 from ${payrollRunEmployees} where ${payrollRunEmployees.runId} = ${payrollRuns.id} and ${inArray(payrollRunEmployees.employeeId, employeeIds)})`
            : sql`false`
          : undefined,
        gte(payrollRuns.periodStart, from),
        lte(payrollRuns.periodEnd, to),
      ),
    )
    .orderBy(asc(payrollRuns.periodStart));
  const runIds = runs.map((run) => run.id);
  const employeeRows = runIds.length
    ? await db
        .select({
          runId: payrollRunEmployees.runId,
          employeeId: payrollRunEmployees.employeeId,
          employeeNumber: payrollRunEmployees.employeeNumber,
          employeeName: payrollRunEmployees.employeeName,
          grossEarningsMinor: payrollRunEmployees.grossEarningsMinor,
          deductionsMinor: payrollRunEmployees.deductionsMinor,
          employerContributionsMinor: payrollRunEmployees.employerContributionsMinor,
          netPayMinor: payrollRunEmployees.netPayMinor,
          paidMinor: payrollRunEmployees.paidMinor,
        })
        .from(payrollRunEmployees)
        .where(inArray(payrollRunEmployees.runId, runIds))
        .orderBy(asc(payrollRunEmployees.runId), asc(payrollRunEmployees.position))
    : [];
  // Group payslip lines by run: Map<runId, rows[]> (rows already ordered by position).
  const employeesByRun = new Map<string, typeof employeeRows>();
  for (const row of employeeRows) {
    const list = employeesByRun.get(row.runId) ?? [];
    list.push(row);
    employeesByRun.set(row.runId, list);
  }
  // A run can contain visible and hidden employees: only visible lines count toward totals.
  const visible = employeeIds ? new Set(employeeIds) : null;
  return runs.map((run) => {
    const runEmployees = employeesByRun.get(run.id) ?? [];
    const employees = visible
      ? runEmployees.filter((employee) => visible.has(employee.employeeId))
      : runEmployees;
    const totals = {
      employees: employees.length,
      grossEarningsMinor: employees.reduce((sum, employee) => sum + employee.grossEarningsMinor, 0),
      deductionsMinor: employees.reduce((sum, employee) => sum + employee.deductionsMinor, 0),
      employerContributionsMinor: employees.reduce(
        (sum, employee) => sum + employee.employerContributionsMinor,
        0,
      ),
      netPayMinor: employees.reduce((sum, employee) => sum + employee.netPayMinor, 0),
    };
    return {
      periodKey: run.periodKey,
      periodStart: run.periodStart,
      periodEnd: run.periodEnd,
      currency: run.currency,
      totals,
      unpaidMinor: Math.max(
        0,
        employees.reduce((sum, employee) => sum + employee.netPayMinor - employee.paidMinor, 0),
      ),
      employees: employees.map((employee) => ({
        employeeNumber: employee.employeeNumber,
        employeeName: employee.employeeName,
        netPayMinor: employee.netPayMinor,
        paidMinor: employee.paidMinor,
      })),
    };
  });
}

/**
 * Overtime entries in [from, to] grouped by status.
 * GET /api/v1/workforce-reports/overtime?from=2025-03-01&to=2025-03-31
 *
 * Steps
 *   1. Resolve visible workforce employee ids (null = everyone).
 *   2. One GROUP BY status query summing minutes and payable amount.
 *
 * Example output
 *   { from: "2025-03-01", to: "2025-03-31",
 *     byStatus: [{ _id: "approved", entries: 5, actualMinutes: 600, calculatedMinutes: 600,
 *                  approvedMinutes: 540, payableAmountMinor: 405_000 },
 *                { _id: "pending", entries: 2, actualMinutes: 180, calculatedMinutes: 180,
 *                  approvedMinutes: 0, payableAmountMinor: 0 }] }
 */
export async function overtimeReport(actor: AuthContext, orgId: string, from: string, to: string) {
  const employeeIds = await accessibleWorkforceEmployeeIds(orgId, actor);
  const result = await db
    .select({
      _id: overtimeEntries.status,
      entries: countNumber(),
      actualMinutes: sumNumber(overtimeEntries.actualMinutes),
      calculatedMinutes: sumNumber(overtimeEntries.calculatedMinutes),
      approvedMinutes: sumNumber(overtimeEntries.approvedMinutes),
      payableAmountMinor: sumNumber(overtimeEntries.payableAmountMinor),
    })
    .from(overtimeEntries)
    .where(
      and(
        eq(overtimeEntries.organizationId, orgId),
        employeeIds ? inIds(overtimeEntries.employeeId, employeeIds) : undefined,
        gte(overtimeEntries.workDate, from),
        lte(overtimeEntries.workDate, to),
      ),
    )
    .groupBy(overtimeEntries.status)
    .orderBy(asc(overtimeEntries.status));
  return { from, to, byStatus: result };
}

/**
 * Leave requests overlapping [from, to] grouped by status.
 * GET /api/v1/workforce-reports/leave?from=2025-03-01&to=2025-03-31
 *
 * Steps
 *   1. Resolve visible workforce employee ids (null = everyone).
 *   2. One GROUP BY status query; a request counts if it overlaps the range
 *      (startDate <= to AND endDate >= from). `days` is the full request length,
 *      not clipped to the range.
 *
 * Example output
 *   { from: "2025-03-01", to: "2025-03-31",
 *     byStatus: [{ _id: "approved", requests: 4, days: 9 },
 *                { _id: "pending", requests: 1, days: 2 }] }
 */
export async function leaveReport(actor: AuthContext, orgId: string, from: string, to: string) {
  const employeeIds = await accessibleWorkforceEmployeeIds(orgId, actor);
  const result = await db
    .select({
      _id: leaveRequests.status,
      requests: countNumber(),
      days: sumNumber(leaveRequests.days),
    })
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.organizationId, orgId),
        employeeIds ? inIds(leaveRequests.employeeId, employeeIds) : undefined,
        lte(leaveRequests.startDate, to),
        gte(leaveRequests.endDate, from),
      ),
    )
    .groupBy(leaveRequests.status)
    .orderBy(asc(leaveRequests.status));
  return { from, to, byStatus: result };
}
