/**
 * ============================================================================
 * WORKFORCE DATA SCOPE  —  "which employees may this user see / touch?"
 * ============================================================================
 *
 * WHERE IT SITS
 *   app.ts -> workforce|payroll|leave|overtime|*.routes.ts -> *.service.ts
 *          -> data-scope.ts (builds a WHERE fragment) -> PostgreSQL
 *
 * THE RULE
 *   - Admins / normal role-based users          -> organisation-wide (no filter).
 *   - Action-permission users (sub_admin, or a team member with
 *     `actionScoped = true`) whose `workforceScope.mode` is "selected"
 *     are restricted to the INTERSECTION of their populated dimensions:
 *
 *       workforceScope = { mode: "selected",
 *                          departmentIds: ["dep-sales"],
 *                          locationIds:   ["loc-pune", "loc-mumbai"] }
 *       => employee.departmentId IN ('dep-sales')
 *          AND employee.workLocationId IN ('loc-pune','loc-mumbai')
 *
 *   - An empty dimension means "any value" for that dimension.
 *   - "selected" with BOTH dimensions empty means "nothing" (SQL `false`),
 *     so a misconfigured scope fails closed, never open.
 *
 * Services call these helpers before listing, reading or writing employee
 * data, payroll lines, leave, overtime, etc.
 * ============================================================================
 */
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { usesActionPermissions, type AuthContext } from "../../common/auth/auth-context.js";
import { AppError } from "../../common/errors/app-error.js";
import { db } from "../../database/connection.js";
import { workforceEmployees } from "../../database/schema.js";

/**
 * True when the actor uses action-level permissions (sub_admin or configured team member)
 * with a "selected" workforce scope (i.e. not organization-wide).
 *
 * Example:
 *   { role: "sub_admin", workforceScope: { mode: "selected", ... } }     -> true
 *   { role: "sub_admin", workforceScope: { mode: "organization", ... } } -> false
 *   { role: "admin" }                                                    -> false
 */
export function isWorkforceScopeRestricted(actor: AuthContext): boolean {
  const scope = actor.workforceScope;
  return usesActionPermissions(actor) && Boolean(scope) && scope!.mode !== "organization";
}

/**
 * A selected workforce scope is the intersection of every populated dimension.
 * Empty dimensions are unrestricted; a selected scope with no dimensions is denied.
 *
 * Returns a condition on `workforceEmployees` to AND into a query, or `undefined` when the actor
 * has organization-wide access (no restriction). A restricted scope with no dimensions yields `false`.
 *
 * Example:
 *   scope { departmentIds: ["d1"], locationIds: [] }
 *     -> SQL: workforce_employees.department_id IN ('d1')
 *   scope { departmentIds: [], locationIds: [] } -> SQL: false   (sees nobody)
 *   admin                                         -> undefined   (sees everybody)
 */
export function workforceEmployeeScopeCondition(actor: AuthContext): SQL | undefined {
  if (!isWorkforceScopeRestricted(actor)) return undefined;
  const scope = actor.workforceScope!;
  const clauses: SQL[] = [];
  if (scope.departmentIds.length)
    clauses.push(inArray(workforceEmployees.departmentId, scope.departmentIds));
  if (scope.locationIds.length)
    clauses.push(inArray(workforceEmployees.workLocationId, scope.locationIds));
  return clauses.length ? and(...clauses)! : sql`false`;
}

/**
 * Resolves the actor's scope into a concrete list of employee ids, for queries on tables that
 * only store `employeeId` (payroll lines, leave requests, overtime...) and so cannot join on
 * department/location directly.
 *
 * Steps: build the scope condition -> if none, return `null` -> else SELECT matching ids.
 *
 * Example:
 *   admin                         -> null          (caller skips the filter)
 *   sub_admin scoped to Sales     -> ["emp-1", "emp-7"]
 *   sub_admin with empty scope    -> []            (caller must return nothing)
 */
export async function accessibleWorkforceEmployeeIds(
  organizationId: string,
  actor: AuthContext,
): Promise<string[] | null> {
  const condition = workforceEmployeeScopeCondition(actor);
  if (!condition) return null;
  const employees = await db
    .select({ id: workforceEmployees.id })
    .from(workforceEmployees)
    .where(and(eq(workforceEmployees.organizationId, organizationId), condition));
  return employees.map((employee) => employee.id);
}

/**
 * Guard for single-employee endpoints: throws 404 when the employee exists but lies outside
 * the actor's scope (404, not 403, so a scoped user cannot probe for ids in other teams).
 * No-op for organisation-wide actors.
 *
 * Example:
 *   assertWorkforceEmployeeAccessible("org-1", salesSubAdmin, "emp-in-finance")
 *     -> throws AppError NOT_FOUND "Employee was not found in your assigned workforce scope"
 */
export async function assertWorkforceEmployeeAccessible(
  organizationId: string,
  actor: AuthContext,
  employeeId: string,
) {
  const condition = workforceEmployeeScopeCondition(actor);
  if (!condition) return;
  const rows = await db
    .select({ id: workforceEmployees.id })
    .from(workforceEmployees)
    .where(
      and(
        eq(workforceEmployees.id, employeeId),
        eq(workforceEmployees.organizationId, organizationId),
        condition,
      ),
    )
    .limit(1);
  if (!rows.length)
    throw new AppError("NOT_FOUND", "Employee was not found in your assigned workforce scope", 404);
}

/**
 * Guard for create/update: a scoped actor may only place an employee INTO a department and
 * location they themselves cover (otherwise they could move someone out of reach, or create
 * staff they could never see again).
 *
 * Example (scope departmentIds ["d-sales"], locationIds []):
 *   (actor, "d-sales", null)   -> ok
 *   (actor, "d-hr", "loc-1")   -> 403 "The employee must belong to one of your assigned departments"
 *   (actor with both lists empty, ...) -> 403 "No workforce scope is assigned to your account"
 */
export function assertWorkforceAssignmentWithinScope(
  actor: AuthContext,
  departmentId?: string | null,
  locationId?: string | null,
) {
  const scope = actor.workforceScope;
  if (!usesActionPermissions(actor) || !scope || scope.mode === "organization") return;
  if (scope.departmentIds.length && (!departmentId || !scope.departmentIds.includes(departmentId)))
    throw new AppError(
      "FORBIDDEN",
      "The employee must belong to one of your assigned departments",
      403,
    );
  if (scope.locationIds.length && (!locationId || !scope.locationIds.includes(locationId)))
    throw new AppError(
      "FORBIDDEN",
      "The employee must belong to one of your assigned work locations",
      403,
    );
  if (!scope.departmentIds.length && !scope.locationIds.length)
    throw new AppError("FORBIDDEN", "No workforce scope is assigned to your account", 403);
}
