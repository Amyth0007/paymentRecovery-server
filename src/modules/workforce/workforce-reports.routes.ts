/**
 * ============================================================================
 * WORKFORCE REPORTS ROUTES  —  mounted at /api/v1/workforce-reports
 * ============================================================================
 *
 * FLOW
 *   app.ts -> workforce-reports.routes.ts (validate ?from&to)
 *          -> workforce-reports.service.ts (scoped aggregate SELECTs) -> PostgreSQL
 *
 * GUARDS (all routes): logged in, password changed, tenant, org id matches
 * token, "reports" module enabled. Each route additionally needs its own module
 * enabled and an action permission (role is not restricted here).
 *
 * ENDPOINTS  (all take ?from=YYYY-MM-DD&to=YYYY-MM-DD, inclusive, to >= from)
 *   GET /attendance   module attendance  attendance.view_all
 *   GET /payroll      module payroll     payroll.view_earnings
 *   GET /overtime     module overtime    overtime.view
 *   GET /leave        module leave       leave.view
 *   Response shapes + examples: see workforce-reports.service.ts.
 * ============================================================================
 */
import { Router } from "express";
import type { AuthConfig } from "../../common/auth/auth-context.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import {
  createRequireAuth,
  rejectMismatchedOrganization,
  requireActionPermission,
  requireRole,
  requirePasswordChanged,
  requireTenant,
} from "../../common/middleware/auth-guards.js";
import { requireEnabledModule } from "../../common/middleware/module-guards.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import { z } from "zod";
import {
  attendanceReport,
  leaveReport,
  overtimeReport,
  payrollReport,
} from "./workforce-reports.service.js";

/** ?from&to query. Example: ?from=2026-11-01&to=2026-11-30; to < from -> 422 on "to". */
const querySchema = z
  .object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  })
  .refine((value) => value.to >= value.from, {
    message: "End date must be on or after start date",
    path: ["to"],
  });

export function createWorkforceReportsRouter(config: AuthConfig) {
  const router = Router();
  router.use(
    createRequireAuth(config),
    requirePasswordChanged,
    requireTenant,
    rejectMismatchedOrganization,
    requireEnabledModule("reports"),
    // Org-wide HR data (everyone's attendance, pay, overtime, leave). Classic-role team members
    // (field executive, employee, …) skip action checks, so without this role gate a "Reports"
    // module grant alone exposed payroll to them. Action-scoped team members still pass here and
    // then need the specific permission on each report.
    requireRole("org_admin", "sub_admin"),
  );
  /**
   * GET /attendance?from=2026-11-01&to=2026-11-30 -> per-employee attendance summary for the range
   */
  router.get(
    "/attendance",
    requireEnabledModule("attendance"),
    requireActionPermission("attendance.view_all"),
    asyncHandler(async (req, res) => {
      const query = querySchema.parse(req.query);
      sendSuccess(
        res,
        await attendanceReport(req.auth!, req.auth!.organizationId!, query.from, query.to),
      );
    }),
  );
  /**
   * GET /payroll?from=2026-11-01&to=2026-11-30 -> payroll totals for runs in the range
   */
  router.get(
    "/payroll",
    requireEnabledModule("payroll"),
    requireActionPermission("payroll.view_earnings"),
    asyncHandler(async (req, res) => {
      const query = querySchema.parse(req.query);
      sendSuccess(
        res,
        await payrollReport(req.auth!, req.auth!.organizationId!, query.from, query.to),
      );
    }),
  );
  /**
   * GET /overtime?from=2026-11-01&to=2026-11-30 -> { from, to, byStatus: [...] } overtime totals grouped by status
   */
  router.get(
    "/overtime",
    requireEnabledModule("overtime"),
    requireActionPermission("overtime.view"),
    asyncHandler(async (req, res) => {
      const query = querySchema.parse(req.query);
      sendSuccess(
        res,
        await overtimeReport(req.auth!, req.auth!.organizationId!, query.from, query.to),
      );
    }),
  );
  /**
   * GET /leave?from=2026-11-01&to=2026-11-30 -> { from, to, byStatus: [...] } leave totals grouped by status
   */
  router.get(
    "/leave",
    requireEnabledModule("leave"),
    requireActionPermission("leave.view"),
    asyncHandler(async (req, res) => {
      const query = querySchema.parse(req.query);
      sendSuccess(
        res,
        await leaveReport(req.auth!, req.auth!.organizationId!, query.from, query.to),
      );
    }),
  );
  return router;
}
