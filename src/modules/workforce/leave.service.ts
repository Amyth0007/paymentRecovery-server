/**
 * ============================================================================
 * LEAVE SERVICE  (leave types, balances, requests and approvals)
 * ============================================================================
 *
 * REQUEST FLOW
 *   app.ts -> /api/v1/leave -> leave.routes.ts -> leave.service.ts -> PostgreSQL
 *     GET    /types                 org_admin/sub_admin -> listLeaveTypes (types + all balances)
 *     GET    /types/available       employee            -> listLeaveTypes(org, false)
 *     POST   /types                 org_admin/sub_admin -> createLeaveType
 *     PATCH  /types/:id             org_admin/sub_admin -> updateLeaveType
 *     DELETE /types/:id             org_admin/sub_admin -> deleteLeaveType
 *     POST   /requests              any role with an employee profile -> requestLeave
 *     GET    /requests/mine         employee            -> listOwnLeaveRequests
 *     GET    /requests              org_admin/sub_admin -> listLeaveRequests (data-scoped)
 *     PATCH  /requests/:id/review   org_admin/sub_admin -> reviewLeave
 *
 * TABLES
 *   leave_types     per-org catalogue, e.g. { code: "CL", name: "Casual Leave",
 *                   paid: true, annualEntitlementDays: 12, status: "active" }
 *   leave_balances  one row per (org, employee, leaveType, year):
 *                   { year: 2025, entitlementDays: 12, usedDays: 3 } -> available 9
 *   leave_requests  { employeeId, leaveTypeId, startDate, endDate, days, reason,
 *                     status: "pending" | "approved" | "rejected", reviewedBy, ... }
 *   (employeeId here is workforce_employees.id, not users.id.)
 *
 * LEAVE APPROVAL FLOW (end to end)
 *   1. Employee POST /requests { leaveTypeId, startDate, endDate, days, reason }
 *        requestLeave: validate dates -> no overlap with pending/approved ->
 *        lazily create the year's balance (entitlement copied from the type) ->
 *        for PAID types check  entitlement - used - (other pending days) >= days
 *        -> insert request with status "pending". Balance is NOT deducted yet.
 *   2. Manager GET /requests sees it (only employees inside their data scope).
 *   3. Manager PATCH /requests/:id/review { decision, comment }
 *        reviewLeave (in ONE transaction):
 *          "rejected" -> status rejected, balance untouched.
 *          "approved" -> status approved AND, for paid types,
 *                        usedDays += days only if enough balance remains;
 *                        if not, the whole transaction rolls back (409) and the
 *                        request stays "pending".
 *   4. Approved leave later shows in attendance/leave reports and payroll.
 *
 *   Worked example (Casual Leave, 12 days/yr):
 *     balance { entitlement 12, used 3 }, another pending request of 2 days
 *     new request days=5  -> 12 - 3 - 2 = 7 >= 5  -> created "pending"
 *     approve             -> used 3 -> 8 (available 4)
 *     unpaid types (paid=false) skip both balance checks entirely.
 * ============================================================================
 */
import { and, asc, desc, eq, gte, inArray, like, lte, sql, type SQL } from "drizzle-orm";
import { AppError } from "../../common/errors/app-error.js";
import type { AuthContext } from "../../common/auth/auth-context.js";
import { recordAudit, type RequestMeta } from "../audit-logs/audit.service.js";
import { db } from "../../database/connection.js";
import {
  leaveBalances,
  leaveRequests,
  leaveTypes,
  workforceEmployees,
} from "../../database/schema.js";
import { accessibleWorkforceEmployeeIds, assertWorkforceEmployeeAccessible } from "./data-scope.js";
import type {
  leaveRequestSchema,
  leaveReviewSchema,
  leaveTypeSchema,
} from "./workforce.schemas.js";
import type { z } from "zod";

/** Body of POST/PATCH /types, e.g. { code: "cl", name: "Casual Leave", paid: true, annualEntitlementDays: 12 }. */
type LeaveTypeInput = z.infer<typeof leaveTypeSchema>;
/** Body of POST /requests, e.g. { leaveTypeId, startDate: "2025-03-10", endDate: "2025-03-12", days: 3, reason: "Family function" }. */
type LeaveInput = z.infer<typeof leaveRequestSchema>;

type PopulatedEmployee = {
  _id: string;
  employeeNumber: string;
  firstName: string;
  lastName: string;
} | null;
type PopulatedLeaveType = { _id: string; code: string; name: string; paid: boolean } | null;

/** Applies the former Mongoose setters (code uppercase+trim, name trim). */
function normalizeLeaveType<T extends Partial<LeaveTypeInput>>(input: T): T {
  return {
    ...input,
    ...(input.code !== undefined ? { code: input.code.trim().toUpperCase() } : {}),
    ...(input.name !== undefined ? { name: input.name.trim() } : {}),
  };
}

/**
 * Loads `{ _id, employeeNumber, firstName, lastName }` / `{ _id, code, name, paid }` like the former `.populate()` calls.
 *
 * Batches lookups: 2 queries total (employees + leave types) regardless of how
 * many rows reference them, then returns O(1) lookup functions.
 *
 * Example
 *   const p = await populateEmployeesAndTypes(["e1", "e1", "e2"], ["lt1"]);
 *   p.employee("e1")  -> { _id: "e1", employeeNumber: "E001", firstName: "Asha", lastName: "Rao" }
 *   p.leaveType("lt1") -> { _id: "lt1", code: "CL", name: "Casual Leave", paid: true }
 *   p.employee("gone") -> null
 */
async function populateEmployeesAndTypes(employeeIds: string[], leaveTypeIds: string[]) {
  const uniqueEmployeeIds = [...new Set(employeeIds)];
  const uniqueTypeIds = [...new Set(leaveTypeIds)];
  const [employees, types] = await Promise.all([
    uniqueEmployeeIds.length
      ? db
          .select({
            id: workforceEmployees.id,
            employeeNumber: workforceEmployees.employeeNumber,
            firstName: workforceEmployees.firstName,
            lastName: workforceEmployees.lastName,
          })
          .from(workforceEmployees)
          .where(inArray(workforceEmployees.id, uniqueEmployeeIds))
      : Promise.resolve([]),
    uniqueTypeIds.length
      ? db
          .select({
            id: leaveTypes.id,
            code: leaveTypes.code,
            name: leaveTypes.name,
            paid: leaveTypes.paid,
          })
          .from(leaveTypes)
          .where(inArray(leaveTypes.id, uniqueTypeIds))
      : Promise.resolve([]),
  ]);
  const employeeMap = new Map<string, PopulatedEmployee>(
    employees.map((item) => [
      item.id,
      {
        _id: item.id,
        employeeNumber: item.employeeNumber,
        firstName: item.firstName,
        lastName: item.lastName,
      },
    ]),
  );
  const typeMap = new Map<string, PopulatedLeaveType>(
    types.map((item) => [
      item.id,
      { _id: item.id, code: item.code, name: item.name, paid: item.paid },
    ]),
  );
  return {
    employee: (id: string): PopulatedEmployee => employeeMap.get(id) ?? null,
    leaveType: (id: string): PopulatedLeaveType => typeMap.get(id) ?? null,
  };
}

/**
 * Lists leave types (and optionally every balance in the org).
 *
 * includeBalances = false (employee picker, GET /types/available):
 *   only ACTIVE types, legacy `_id` key, balances always [].
 *   -> { types: [{ _id: "lt1", code: "CL", name: "Casual Leave", paid: true,
 *                  annualEntitlementDays: 12, status: "active" }], balances: [] }
 *
 * includeBalances = true (admin view, GET /types):
 *   all types (active + inactive) and all balances (newest year first),
 *   each balance populated with employee + type and a derived availableDays.
 *   -> { types: [{ id: "lt1", code: "CL", ... }],
 *        balances: [{ id: "b1", employee: { _id: "e1", employeeNumber: "E001", ... },
 *                     leaveType: { _id: "lt1", code: "CL", ... }, year: 2025,
 *                     entitlementDays: 12, usedDays: 3, availableDays: 9 }] }
 */
export async function listLeaveTypes(orgId: string, includeBalances = true) {
  if (!includeBalances) {
    const types = await db
      .select({
        id: leaveTypes.id,
        code: leaveTypes.code,
        name: leaveTypes.name,
        paid: leaveTypes.paid,
        annualEntitlementDays: leaveTypes.annualEntitlementDays,
        status: leaveTypes.status,
      })
      .from(leaveTypes)
      .where(and(eq(leaveTypes.organizationId, orgId), eq(leaveTypes.status, "active")))
      .orderBy(asc(leaveTypes.name));
    // Former `.select(...).lean()` result: `_id` plus the selected fields.
    return { types: types.map(({ id, ...rest }) => ({ _id: id, ...rest })), balances: [] };
  }
  const [types, balances] = await Promise.all([
    db
      .select()
      .from(leaveTypes)
      .where(eq(leaveTypes.organizationId, orgId))
      .orderBy(asc(leaveTypes.name)),
    db
      .select()
      .from(leaveBalances)
      .where(eq(leaveBalances.organizationId, orgId))
      .orderBy(desc(leaveBalances.year)),
  ]);
  const populated = await populateEmployeesAndTypes(
    balances.map((item) => item.employeeId),
    balances.map((item) => item.leaveTypeId),
  );
  return {
    types: types.map((item) => ({
      id: item.id,
      code: item.code,
      name: item.name,
      paid: item.paid,
      annualEntitlementDays: item.annualEntitlementDays,
      status: item.status,
    })),
    balances: balances.map((item) => ({
      id: item.id,
      employee: populated.employee(item.employeeId),
      leaveType: populated.leaveType(item.leaveTypeId),
      year: item.year,
      entitlementDays: item.entitlementDays,
      usedDays: item.usedDays,
      availableDays: Math.max(0, item.entitlementDays - item.usedDays),
    })),
  };
}

/**
 * Creates a leave type for the org and audits "leave.type_created".
 *
 * Example
 *   input { code: " cl ", name: "Casual Leave", paid: true, annualEntitlementDays: 12, status: "active" }
 *   -> stored as code "CL"; returns { id: "lt1", ...input }
 *   (the response echoes the input as received, as before.)
 */
export async function createLeaveType(
  actor: AuthContext,
  orgId: string,
  input: LeaveTypeInput,
  meta: RequestMeta,
) {
  const [item] = await db
    .insert(leaveTypes)
    .values({ ...normalizeLeaveType(input), organizationId: orgId })
    .returning();
  await recordAudit({
    actor,
    action: "leave.type_created",
    entityType: "leave_type",
    entityId: item.id,
    organizationId: orgId,
    after: input,
    meta,
  });
  return { id: item.id, ...input };
}

/**
 * Updates a leave type (same normalisation as create). 404 if not in this org.
 * Changing annualEntitlementDays does NOT rewrite balances that already exist;
 * it only applies to balances created later.
 *
 * Example
 *   updateLeaveType(actor, "org-1", "lt1", { ..., annualEntitlementDays: 15 }, meta)
 *   -> { id: "lt1", code: "CL", name: "Casual Leave", paid: true, annualEntitlementDays: 15, status: "active" }
 */
export async function updateLeaveType(
  actor: AuthContext,
  orgId: string,
  id: string,
  input: LeaveTypeInput,
  meta: RequestMeta,
) {
  const [item] = await db
    .update(leaveTypes)
    .set(normalizeLeaveType(input))
    .where(and(eq(leaveTypes.id, id), eq(leaveTypes.organizationId, orgId)))
    .returning({ id: leaveTypes.id });
  if (!item) throw new AppError("NOT_FOUND", "Leave type not found", 404);
  await recordAudit({
    actor,
    action: "leave.type_updated",
    entityType: "leave_type",
    entityId: id,
    organizationId: orgId,
    after: input,
    meta,
  });
  return { id, ...input };
}

/**
 * Hard-deletes a leave type only if it was never used.
 *
 * Steps
 *   1. 404 if the type is not in this org.
 *   2. Check (in parallel) for any request or balance referencing it;
 *      if either exists -> 409 CONFLICT (deactivate instead, to keep history).
 *   3. Delete + audit "leave.type_deleted".
 *
 * Example
 *   deleteLeaveType(actor, "org-1", "lt9", meta) -> { id: "lt9", deleted: true }
 */
export async function deleteLeaveType(
  actor: AuthContext,
  orgId: string,
  id: string,
  meta: RequestMeta,
) {
  const [item] = await db
    .select()
    .from(leaveTypes)
    .where(and(eq(leaveTypes.id, id), eq(leaveTypes.organizationId, orgId)))
    .limit(1);
  if (!item) throw new AppError("NOT_FOUND", "Leave type not found", 404);
  const [requests, balances] = await Promise.all([
    db
      .select({ id: leaveRequests.id })
      .from(leaveRequests)
      .where(and(eq(leaveRequests.organizationId, orgId), eq(leaveRequests.leaveTypeId, id)))
      .limit(1),
    db
      .select({ id: leaveBalances.id })
      .from(leaveBalances)
      .where(and(eq(leaveBalances.organizationId, orgId), eq(leaveBalances.leaveTypeId, id)))
      .limit(1),
  ]);
  if (requests.length || balances.length)
    throw new AppError(
      "CONFLICT",
      "This leave type has employee requests or balance history. Edit it or set it inactive instead.",
      409,
    );
  await db
    .delete(leaveTypes)
    .where(and(eq(leaveTypes.id, id), eq(leaveTypes.organizationId, orgId)));
  await recordAudit({
    actor,
    action: "leave.type_deleted",
    entityType: "leave_type",
    entityId: id,
    organizationId: orgId,
    before: { code: item.code, name: item.name },
    meta,
  });
  return { id, deleted: true };
}

/**
 * Employee submits a leave request (step 1 of the approval flow above).
 *
 * Steps
 *   1. Find the caller's ACTIVE workforce employee profile (users.id -> workforce_employees.id).
 *   2. Validate: days <= calendar days in the range; range within one calendar year.
 *   3. Load the active leave type and check for overlapping pending/approved requests.
 *   4. Ensure the (employee, type, year) balance row exists (insert-if-missing).
 *   5. Read that balance and the sum of this year's other PENDING requests of the type.
 *   6. Paid types only: entitlement - used - pending must be >= days, else 422.
 *   7. Insert the request as "pending" and audit "leave.requested".
 *
 * Example
 *   input { leaveTypeId: "lt1", startDate: "2025-03-10", endDate: "2025-03-12",
 *           days: 3, reason: "Family function" }
 *   balance { entitlementDays: 12, usedDays: 3 }, pending days 0 -> 9 >= 3 OK
 *   -> { id: "lr1", startDate: "2025-03-10", endDate: "2025-03-12", days: 3, status: "pending",
 *        leaveType: { id: "lt1", name: "Casual Leave", paid: true } }
 *   days: 4 for that 3-day range -> 422 "Requested leave days exceed the selected calendar date range"
 *
 * NOTE: steps 3-7 are not one transaction, so two requests submitted at the
 * same instant could both pass the balance check. reviewLeave re-checks the
 * balance atomically on approval, so usedDays can never exceed entitlement.
 */
export async function requestLeave(
  actor: AuthContext,
  orgId: string,
  input: LeaveInput,
  meta: RequestMeta,
) {
  const [employee] = await db
    .select({ id: workforceEmployees.id })
    .from(workforceEmployees)
    .where(
      and(
        eq(workforceEmployees.organizationId, orgId),
        eq(workforceEmployees.userId, actor.userId),
        eq(workforceEmployees.status, "active"),
      ),
    )
    .limit(1);
  if (!employee)
    throw new AppError(
      "NOT_FOUND",
      "An active employee profile linked to your account is required",
      404,
    );
  // Inclusive calendar days, e.g. 2025-03-10..2025-03-12 -> 3. Half days (0.5) are allowed below this.
  const start = Date.parse(`${input.startDate}T00:00:00Z`);
  const end = Date.parse(`${input.endDate}T00:00:00Z`);
  const maxDays = Math.floor((end - start) / 86400000) + 1;
  if (input.days > maxDays)
    throw new AppError(
      "VALIDATION_ERROR",
      "Requested leave days exceed the selected calendar date range",
      422,
    );
  const year = Number(input.startDate.slice(0, 4));
  if (Number(input.endDate.slice(0, 4)) !== year)
    throw new AppError(
      "VALIDATION_ERROR",
      "Submit separate requests for leave spanning calendar years",
      422,
    );
  // Independent reads, run in parallel; errors are still checked in the original order.
  const [[leaveType], overlap] = await Promise.all([
    db
      .select()
      .from(leaveTypes)
      .where(
        and(
          eq(leaveTypes.id, input.leaveTypeId),
          eq(leaveTypes.organizationId, orgId),
          eq(leaveTypes.status, "active"),
        ),
      )
      .limit(1),
    // Any pending/approved request whose dates intersect [startDate, endDate].
    db
      .select({ id: leaveRequests.id })
      .from(leaveRequests)
      .where(
        and(
          eq(leaveRequests.organizationId, orgId),
          eq(leaveRequests.employeeId, employee.id),
          lte(leaveRequests.startDate, input.endDate),
          gte(leaveRequests.endDate, input.startDate),
          inArray(leaveRequests.status, ["pending", "approved"]),
        ),
      )
      .limit(1),
  ]);
  if (!leaveType) throw new AppError("NOT_FOUND", "Active leave type not found", 404);
  if (overlap.length)
    throw new AppError(
      "CONFLICT",
      "This request overlaps an existing pending or approved leave request",
      409,
    );
  // Upsert with "$setOnInsert" semantics: create the balance when missing, never overwrite an existing one.
  await db
    .insert(leaveBalances)
    .values({
      organizationId: orgId,
      employeeId: employee.id,
      leaveTypeId: leaveType.id,
      year,
      entitlementDays: leaveType.annualEntitlementDays,
      usedDays: 0,
    })
    .onConflictDoNothing({
      target: [
        leaveBalances.organizationId,
        leaveBalances.employeeId,
        leaveBalances.leaveTypeId,
        leaveBalances.year,
      ],
    });
  // Read the (now guaranteed) balance and this year's still-pending days in parallel.
  const [[balance], [pending]] = await Promise.all([
    db
      .select()
      .from(leaveBalances)
      .where(
        and(
          eq(leaveBalances.organizationId, orgId),
          eq(leaveBalances.employeeId, employee.id),
          eq(leaveBalances.leaveTypeId, leaveType.id),
          eq(leaveBalances.year, year),
        ),
      )
      .limit(1),
    // Pending days already "reserved" against this type this year (startDate like "2025%").
    db
      .select({ days: sql<number>`coalesce(sum(${leaveRequests.days}), 0)`.mapWith(Number) })
      .from(leaveRequests)
      .where(
        and(
          eq(leaveRequests.organizationId, orgId),
          eq(leaveRequests.employeeId, employee.id),
          eq(leaveRequests.leaveTypeId, leaveType.id),
          eq(leaveRequests.status, "pending"),
          like(leaveRequests.startDate, `${year}%`),
        ),
      ),
  ]);
  const requestedOutstanding = pending?.days ?? 0;
  // Unpaid leave types are never limited by balance.
  if (
    leaveType.paid &&
    balance.entitlementDays - balance.usedDays - requestedOutstanding < input.days
  )
    throw new AppError("VALIDATION_ERROR", "This request exceeds the available leave balance", 422);
  const [request] = await db
    .insert(leaveRequests)
    .values({
      ...input,
      reason: input.reason.trim(),
      organizationId: orgId,
      employeeId: employee.id,
      status: "pending",
    })
    .returning();
  await recordAudit({
    actor,
    action: "leave.requested",
    entityType: "leave_request",
    entityId: request.id,
    organizationId: orgId,
    after: input,
    meta,
  });
  return {
    id: request.id,
    startDate: request.startDate,
    endDate: request.endDate,
    days: request.days,
    status: request.status,
    leaveType: { id: leaveType.id, name: leaveType.name, paid: leaveType.paid },
  };
}

/**
 * Lists up to 500 leave requests (newest start date first), populated with employee + type.
 *
 * Who sees what
 *   - actor given (admin route): restricted sub-admins only see employees in their
 *     department/location scope (empty scope -> nothing); org-wide actors see all.
 *   - actor omitted (internal call from listOwnLeaveRequests): no scope filter;
 *     the caller already narrowed to one employeeId.
 *   - employeeId given: further narrows to that one employee.
 *
 * Example
 *   -> [{ id: "lr1", employee: { _id: "e1", employeeNumber: "E001", firstName: "Asha", lastName: "Rao" },
 *         leaveType: { _id: "lt1", code: "CL", name: "Casual Leave", paid: true },
 *         startDate: "2025-03-10", endDate: "2025-03-12", days: 3, reason: "Family function",
 *         status: "pending", reviewedBy: null, reviewedAt: null, reviewComment: "",
 *         createdAt: "2025-03-01T09:00:00.000Z" }]
 */
export async function listLeaveRequests(orgId: string, employeeId?: string, actor?: AuthContext) {
  const visibleEmployeeIds = actor ? await accessibleWorkforceEmployeeIds(orgId, actor) : null;
  const conditions: (SQL | undefined)[] = [
    eq(leaveRequests.organizationId, orgId),
    visibleEmployeeIds
      ? visibleEmployeeIds.length
        ? inArray(leaveRequests.employeeId, visibleEmployeeIds)
        : sql`false`
      : undefined,
    employeeId ? eq(leaveRequests.employeeId, employeeId) : undefined,
  ];
  const requests = await db
    .select()
    .from(leaveRequests)
    .where(and(...conditions))
    .orderBy(desc(leaveRequests.startDate), desc(leaveRequests.createdAt))
    .limit(500);
  const populated = await populateEmployeesAndTypes(
    requests.map((item) => item.employeeId),
    requests.map((item) => item.leaveTypeId),
  );
  return requests.map((item) => ({
    id: item.id,
    employee: populated.employee(item.employeeId),
    leaveType: populated.leaveType(item.leaveTypeId),
    startDate: item.startDate,
    endDate: item.endDate,
    days: item.days,
    reason: item.reason,
    status: item.status,
    reviewedBy: item.reviewedBy ?? null,
    reviewedAt: item.reviewedAt,
    reviewComment: item.reviewComment,
    createdAt: item.createdAt,
  }));
}

/**
 * The caller's own leave requests (GET /requests/mine).
 * Maps users.id -> workforce_employees.id (any status, so ex-employees still see history),
 * then reuses listLeaveRequests. No linked profile -> [].
 */
export async function listOwnLeaveRequests(actor: AuthContext, orgId: string) {
  const [employee] = await db
    .select({ id: workforceEmployees.id })
    .from(workforceEmployees)
    .where(
      and(
        eq(workforceEmployees.organizationId, orgId),
        eq(workforceEmployees.userId, actor.userId),
      ),
    )
    .limit(1);
  return employee ? listLeaveRequests(orgId, employee.id) : [];
}

/**
 * Manager approves or rejects a pending request (step 3 of the approval flow).
 *
 * Steps
 *   1. Load the request; must be "pending" in this org, else 404.
 *   2. Data scope: 404 if the employee is outside the reviewer's department/location scope.
 *   3. Transaction:
 *        a. UPDATE status/reviewedBy/reviewedAt/reviewComment WHERE still "pending"
 *           (guards against two reviewers racing; loser gets 404).
 *        b. If approved and the type is paid: usedDays += days, but only where
 *           entitlement - used >= days. No row -> throw 409 -> whole tx rolls back,
 *           request stays "pending".
 *   4. Audit "leave.request_approved" / "leave.request_rejected" (after commit).
 *
 * Example
 *   input { decision: "approved", comment: "Enjoy" }, request days 3,
 *   balance { entitlementDays: 12, usedDays: 3 } -> usedDays 6
 *   -> { id: "lr1", status: "approved", reviewComment: "Enjoy" }
 */
export async function reviewLeave(
  actor: AuthContext,
  orgId: string,
  id: string,
  input: z.infer<typeof leaveReviewSchema>,
  meta: RequestMeta,
) {
  const [request] = await db
    .select()
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.id, id),
        eq(leaveRequests.organizationId, orgId),
        eq(leaveRequests.status, "pending"),
      ),
    )
    .limit(1);
  if (!request) throw new AppError("NOT_FOUND", "Pending leave request not found", 404);
  await assertWorkforceEmployeeAccessible(orgId, actor, request.employeeId);
  const reviewComment = input.comment ?? "";
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(leaveRequests)
      .set({
        status: input.decision,
        reviewedBy: actor.userId,
        reviewedAt: new Date(),
        reviewComment,
      })
      .where(
        and(
          eq(leaveRequests.id, id),
          eq(leaveRequests.organizationId, orgId),
          eq(leaveRequests.status, "pending"),
        ),
      )
      .returning();
    if (!row) throw new AppError("NOT_FOUND", "Pending leave request not found", 404);
    if (input.decision === "approved") {
      // Requests never span years (enforced in requestLeave), so startDate's year picks the balance row.
      const year = Number(row.startDate.slice(0, 4));
      const [leaveType] = await tx
        .select({ paid: leaveTypes.paid })
        .from(leaveTypes)
        .where(and(eq(leaveTypes.id, row.leaveTypeId), eq(leaveTypes.organizationId, orgId)))
        .limit(1);
      if (leaveType?.paid) {
        const balance = await tx
          .update(leaveBalances)
          .set({ usedDays: sql`${leaveBalances.usedDays} + ${row.days}` })
          .where(
            and(
              eq(leaveBalances.organizationId, orgId),
              eq(leaveBalances.employeeId, row.employeeId),
              eq(leaveBalances.leaveTypeId, row.leaveTypeId),
              eq(leaveBalances.year, year),
              sql`${leaveBalances.entitlementDays} - ${leaveBalances.usedDays} >= ${row.days}`,
            ),
          )
          .returning({ id: leaveBalances.id });
        // Throwing rolls back the request update, so the request remains pending.
        if (!balance.length)
          throw new AppError(
            "CONFLICT",
            "Leave balance changed before approval; request remains pending",
            409,
          );
      }
    }
    return row;
  });
  await recordAudit({
    actor,
    action: `leave.request_${input.decision}`,
    entityType: "leave_request",
    entityId: id,
    organizationId: orgId,
    after: { status: input.decision, comment: input.comment ?? "" },
    meta,
  });
  return { id, status: updated.status, reviewComment: updated.reviewComment };
}
