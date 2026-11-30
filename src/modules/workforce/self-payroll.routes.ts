/**
 * ============================================================================
 * SELF-SERVICE PAYROLL ROUTES  —  mounted at /api/v1/my-payroll
 * ============================================================================
 *
 * FLOW
 *   app.ts -> self-payroll.routes.ts -> workforce.service.listOwnPayrollRuns -> PostgreSQL
 *
 * GUARDS (all routes): logged in, password changed, tenant user, "payroll"
 * module enabled for the ORGANIZATION, org id matches the token.
 * Any staff role may open it (employee, field executive, accounts manager, guard,
 * sub admin, org admin): a payslip belongs to the person, not to a permission.
 * No per-user payroll grant is needed – the service only ever returns the
 * caller's own payslips (via the employee profile linked to their login).
 *
 * ENDPOINTS
 *   GET /api/v1/my-payroll   any staff  -> the caller's OWN payslips, only from runs
 *                                         that are finalized / partially_paid / paid
 *                                         (drafts are never visible to employees).
 * ============================================================================
 */
import { Router } from "express";
import type { AuthConfig } from "../../common/auth/auth-context.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import {
  createRequireAuth,
  rejectMismatchedOrganization,
  requirePasswordChanged,
  requireTenant,
} from "../../common/middleware/auth-guards.js";
import { requireSelfServiceModule } from "../../common/middleware/module-guards.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import { listOwnPayrollRuns } from "./workforce.service.js";

export function createSelfPayrollRouter(config: AuthConfig) {
  const router = Router();
  router.use(
    createRequireAuth(config),
    requirePasswordChanged,
    requireTenant,
    requireSelfServiceModule("payroll"),
    rejectMismatchedOrganization,
  );
  /**
   * GET /api/v1/my-payroll
   * Steps: find the employee profile linked to req.auth.userId -> list released runs that
   * include that employee -> return one payslip per run, newest period first.
   * Example response data:
   *   [{ id: "run-1", name: "Nov 2026", periodStart: "2026-11-01", periodEnd: "2026-11-30",
   *      currency: "INR", state: "finalized",
   *      payslip: { employeeId: "emp-1", grossEarningsMinor: 3200000,
   *                  deductionsMinor: 250000, netPayMinor: 2950000, lines: [...] } }]
   *   (no linked employee profile -> [])
   */
  router.get(
    "/",
    asyncHandler(async (req, res) =>
      sendSuccess(res, await listOwnPayrollRuns(req.auth!, req.auth!.organizationId!)),
    ),
  );
  return router;
}
