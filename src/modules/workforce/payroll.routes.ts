/**
 * ============================================================================
 * PAYROLL ROUTES  —  mounted at /api/v1/payroll
 * ============================================================================
 *
 * Compensation setup (components, pay structures, employee assignments),
 * daily earnings, and the payroll RUN lifecycle.
 *
 * FLOW
 *   app.ts -> payroll.routes.ts (guards + Zod parse)
 *          -> workforce.service.ts (scope check, calculations via payroll-calculations.ts)
 *          -> PostgreSQL (payroll_runs + payroll_run_employees snapshot rows)
 *
 * GUARDS (all routes): logged in, password changed, tenant, "payroll" module enabled,
 * org id matches token, role org_admin | sub_admin. Each route adds an action
 * permission (only enforced for sub_admin / action-scoped members). Scoped
 * sub_admins only see/affect employees in their departments/locations.
 *
 * PAYROLL RUN LIFECYCLE
 *
 *   POST /runs ──► draft ──submit──► pending_approval ──approve──► approved ──finalize──► finalized
 *                    │                                                                     │
 *                    └─ POST /runs/:id/cancel ─► cancelled          POST /runs/:id/payments │
 *                                                                                           ▼
 *                                                 finalized ─► partially_paid ─► paid
 *
 *   1. CREATE (draft): for every in-scope active employee with a pay structure, the service
 *      snapshots the structure + attendance for the period and computes payslip lines:
 *        monthly        -> structure components, minus approved UNPAID leave days
 *        daily / shift  -> rate x attended days (present = 1, half_day = 0.5) -> line ATTENDANCE_BASE
 *        hourly         -> rate x worked minutes / 60
 *        + approved overtime + approved daily earnings, then percentage components
 *        (e.g. PF 12% of BASIC) and employer contributions.
 *      Example payslip (minor units, INR):
 *        { employeeId: "emp-1", attendanceDays: 22, lines: [
 *            { code: "BASIC", kind: "earning",   amountMinor: 1500000 },
 *            { code: "HRA",   kind: "earning",   amountMinor:  500000 },
 *            { code: "OT",    kind: "earning",   amountMinor:   45000 },
 *            { code: "PF_EE", kind: "deduction", amountMinor:  180000 },
 *            { code: "PF_ER", kind: "employer_contribution", amountMinor: 180000 } ],
 *          grossEarningsMinor: 2045000, deductionsMinor: 180000,
 *          employerContributionsMinor: 180000, netPayMinor: 1865000, paidMinor: 0 }
 *   2. SUBMIT / APPROVE / FINALIZE: each is a guarded state change (UPDATE ... WHERE
 *      state = <expected>); a wrong current state -> 409 "cannot transition from X to Y".
 *      Once finalized the numbers are locked and employees can see the payslip
 *      (GET /api/v1/my-payroll).
 *   3. PAYMENTS: record payouts per employee; can never exceed that employee's net
 *      balance. Run becomes partially_paid, then paid when every balance is 0.
 *   4. REVISIONS: a finalized, UNPAID run can be corrected by a revision run with
 *      per-employee deltas. Finalizing the revision marks the original "reversed".
 *      Paid runs cannot be revised.
 *   5. CANCEL only works on a draft; DELETE is refused once any payment exists.
 *
 * ENDPOINTS                                       PERMISSION
 *   GET    /compensation                          payroll.view_compensation
 *   GET    /employees                             payroll.view_compensation
 *   POST   /components                            payroll.manage_compensation (201)
 *   POST   /structures                            payroll.manage_compensation (201)
 *   PATCH  /structures/:id                        payroll.manage_compensation
 *   DELETE /structures/:id                        payroll.manage_compensation
 *   POST   /assignments                           payroll.manage_compensation (201)
 *   PATCH  /assignments/:id                       payroll.manage_compensation
 *   DELETE /assignments/:id                       payroll.manage_compensation
 *   GET    /daily-earnings                        payroll.view_earnings
 *   POST   /daily-earnings                        payroll.manage_earnings (201)
 *   PATCH  /daily-earnings/:id/review             payroll.approve_earnings
 *   GET    /runs                                  payroll.view_earnings
 *   POST   /runs                                  payroll.create_run (201)
 *   POST   /runs/:id/cancel                       payroll.create_run
 *   DELETE /runs/:id                              payroll.create_run
 *   POST   /runs/:id/revisions                    payroll.create_run (201)
 *   POST   /runs/:id/cancel-revision              payroll.create_run
 *   POST   /runs/:id/submit                       payroll.submit_run
 *   POST   /runs/:id/approve                      payroll.approve_run
 *   POST   /runs/:id/finalize                     payroll.finalize_run
 *   POST   /runs/:id/payments                     payroll.record_payment
 * ============================================================================
 */
import { Router } from "express";
import type { AuthConfig } from "../../common/auth/auth-context.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import {
  createRequireAuth,
  rejectMismatchedOrganization,
  requireActionPermission,
  requirePasswordChanged,
  requireRole,
  requireTenant,
} from "../../common/middleware/auth-guards.js";
import { requireEnabledModule } from "../../common/middleware/module-guards.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import { objectIdSchema } from "../../common/validators/schemas.js";
import { eq } from "drizzle-orm";
import { db } from "../../database/connection.js";
import { organizations } from "../../database/schema.js";
import { requestMeta } from "../audit-logs/audit.service.js";
import {
  assignCompensation,
  createCompensationComponent,
  createDailyEarning,
  createPayStructure,
  listCompensation,
  listDailyEarnings,
  reviewDailyEarning,
  listPayrollRuns,
  createPayrollRun,
  createPayrollRevision,
  cancelPayrollRevision,
  submitPayrollRun,
  approvePayrollRun,
  finalizePayrollRun,
  recordPayrollPayment,
  updatePayStructure,
  deletePayStructure,
  updateCompensationAssignment,
  deleteCompensationAssignment,
  cancelPayrollRun,
  deletePayrollRun,
} from "./workforce.service.js";
import {
  compensationAssignmentSchema,
  componentSchema,
  dailyEarningCreateSchema,
  dailyEarningReviewSchema,
  payStructureSchema,
  payrollPaymentSchema,
  payrollPeriodSchema,
  payrollRevisionSchema,
  workforceListSchema,
} from "./workforce.schemas.js";
import { listPayrollEmployees } from "./workforce.service.js";

export function createPayrollRouter(config: AuthConfig) {
  const router = Router();
  router.use(
    createRequireAuth(config),
    requirePasswordChanged,
    requireTenant,
    requireEnabledModule("payroll"),
    rejectMismatchedOrganization,
    requireRole("org_admin", "sub_admin"),
  );
  /**
   * GET /compensation -> components, pay structures and employee assignments for the org (scoped)
   * Example: { components: [{ code: "BASIC", kind: "earning", calculation: "fixed", amountMinor: 1500000 }],
   *   structures: [{ id: "ps-1", name: "Technician L1", payBasis: "daily", baseRateMinor: 80000 }],
   *   assignments: [{ id: "ca-1", employee: { ... }, structure: { ... }, effectiveFrom: "2026-04-01" }] }
   */
  router.get(
    "/compensation",
    requireActionPermission("payroll.view_compensation"),
    asyncHandler(async (req, res) =>
      sendSuccess(res, await listCompensation(req.auth!, req.auth!.organizationId!)),
    ),
  );
  /**
   * GET /employees?page=&limit=&search= -> paginated employees for payroll screens (scoped), meta { page, limit, total }
   */
  router.get(
    "/employees",
    requireActionPermission("payroll.view_compensation"),
    asyncHandler(async (req, res) => {
      const result = await listPayrollEmployees(
        req.auth!,
        req.auth!.organizationId!,
        workforceListSchema.parse(req.query),
      );
      sendSuccess(res, result.items, result.meta);
    }),
  );
  /**
   * POST /components  body componentSchema, e.g. { code: "PF_EE", kind: "deduction",
   * calculation: "percentage", rateBasisPoints: 1200, basisComponentCode: "BASIC", effectiveFrom: "2026-04-01" }
   * -> created component (201)
   */
  router.post(
    "/components",
    requireActionPermission("payroll.manage_compensation"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await createCompensationComponent(
          req.auth!,
          req.auth!.organizationId!,
          componentSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );
  /**
   * POST /structures  body payStructureSchema, e.g. { name: "Technician L1", mode: "simple",
   * payBasis: "daily", baseRateMinor: 80000, effectiveFrom: "2026-04-01" } -> created structure (201)
   */
  router.post(
    "/structures",
    requireActionPermission("payroll.manage_compensation"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await createPayStructure(
          req.auth!,
          req.auth!.organizationId!,
          payStructureSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );
  /**
   * PATCH /structures/:id  body: full payStructureSchema -> updated structure
   */
  router.patch(
    "/structures/:id",
    requireActionPermission("payroll.manage_compensation"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await updatePayStructure(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          payStructureSchema.parse(req.body),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * DELETE /structures/:id -> removes a structure; 409-style error if any employee is still assigned
   */
  router.delete(
    "/structures/:id",
    requireActionPermission("payroll.manage_compensation"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await deletePayStructure(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * POST /assignments  body { employeeId: "emp-1", structureId: "ps-1", effectiveFrom: "2026-04-01" }
   * -> created compensation assignment (201)
   */
  router.post(
    "/assignments",
    requireActionPermission("payroll.manage_compensation"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await assignCompensation(
          req.auth!,
          req.auth!.organizationId!,
          compensationAssignmentSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );
  /**
   * PATCH /assignments/:id  body: full compensationAssignmentSchema -> updated assignment
   */
  router.patch(
    "/assignments/:id",
    requireActionPermission("payroll.manage_compensation"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await updateCompensationAssignment(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          compensationAssignmentSchema.parse(req.body),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * DELETE /assignments/:id -> removes an employee's compensation assignment
   */
  router.delete(
    "/assignments/:id",
    requireActionPermission("payroll.manage_compensation"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await deleteCompensationAssignment(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * GET /daily-earnings?... -> daily earnings (task, piece rate, bonus...) for in-scope employees
   */
  router.get(
    "/daily-earnings",
    requireActionPermission("payroll.view_earnings"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await listDailyEarnings(
          req.auth!,
          req.auth!.organizationId!,
          typeof req.query.from === "string" ? req.query.from : undefined,
          typeof req.query.to === "string" ? req.query.to : undefined,
          typeof req.query.employeeId === "string"
            ? objectIdSchema.parse(req.query.employeeId)
            : undefined,
        ),
      ),
    ),
  );
  /**
   * POST /daily-earnings
   * Steps: read the org currency (fallback "INR") -> createDailyEarning computes
   * amount = quantity x rate and stores it as pending.
   * Example body { employeeId: "emp-1", earningDate: "2026-11-10", source: "piece_rate",
   *   description: "Panels fitted", quantityThousandths: 1500, rateMinor: 40000 }
   * -> (201) { id: "de-1", employeeId: "emp-1", earningDate: "2026-11-10", amountMinor: 60000,
   *          rateMinor: 40000, quantityThousandths: 1500, status: "pending" }
   */
  router.post(
    "/daily-earnings",
    requireActionPermission("payroll.manage_earnings"),
    asyncHandler(async (req, res) => {
      const [organization] = await db
        .select({ currency: organizations.currency })
        .from(organizations)
        .where(eq(organizations.id, req.auth!.organizationId!))
        .limit(1);
      sendSuccess(
        res,
        await createDailyEarning(
          req.auth!,
          req.auth!.organizationId!,
          organization?.currency ?? "INR",
          dailyEarningCreateSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      );
    }),
  );
  /**
   * PATCH /daily-earnings/:id/review  body { decision: "approved" } -> only approved earnings enter payroll
   */
  router.patch(
    "/daily-earnings/:id/review",
    requireActionPermission("payroll.approve_earnings"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await reviewDailyEarning(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          dailyEarningReviewSchema.parse(req.body),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * GET /runs -> payroll runs with totals, newest first (scoped)
   */
  router.get(
    "/runs",
    requireActionPermission("payroll.view_earnings"),
    asyncHandler(async (req, res) =>
      sendSuccess(res, await listPayrollRuns(req.auth!, req.auth!.organizationId!)),
    ),
  );
  /**
   * POST /runs  (step 1 of the lifecycle in the header)
   * Steps: read org currency (fallback "INR") -> createPayrollRun builds a draft run with one
   * computed payslip per eligible employee.
   * Example body { name: "Nov 2026", periodStart: "2026-11-01", periodEnd: "2026-11-30" }
   * -> (201) { id: "run-1", name: "Nov 2026", periodKey: "2026-11-01_2026-11-30", currency: "INR",
   *          state: "draft", totals: { grossEarningsMinor: 20450000, ... }, employees: [payslips] }
   */
  router.post(
    "/runs",
    requireActionPermission("payroll.create_run"),
    asyncHandler(async (req, res) => {
      const [organization] = await db
        .select({ currency: organizations.currency })
        .from(organizations)
        .where(eq(organizations.id, req.auth!.organizationId!))
        .limit(1);
      sendSuccess(
        res,
        await createPayrollRun(
          req.auth!,
          req.auth!.organizationId!,
          organization?.currency ?? "INR",
          payrollPeriodSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      );
    }),
  );
  /**
   * POST /runs/:id/cancel -> { id, state: "cancelled" }; only a draft (else 409/INVALID_STATE)
   */
  router.post(
    "/runs/:id/cancel",
    requireActionPermission("payroll.create_run"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await cancelPayrollRun(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * DELETE /runs/:id -> deletes a run; refused once any employee payment was recorded
   */
  router.delete(
    "/runs/:id",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("payroll.create_run"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await deletePayrollRun(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * POST /runs/:id/revisions  (finalized + unpaid runs only)
   * Body { reason: "Missed night allowance",
   *   adjustments: [{ employeeId: "emp-1", grossDeltaMinor: 120000 }] }
   * -> (201) new revision run in draft that will replace the original once finalized
   */
  router.post(
    "/runs/:id/revisions",
    requireActionPermission("payroll.create_run"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await createPayrollRevision(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          payrollRevisionSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );
  /**
   * POST /runs/:id/cancel-revision -> { id, state: "cancelled" }; :id is the REVISION run and it must
   * still be draft or pending_approval
   */
  router.post(
    "/runs/:id/cancel-revision",
    requireActionPermission("payroll.create_run"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await cancelPayrollRevision(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * POST /runs/:id/submit  draft -> pending_approval. Response { id, state, totals }
   */
  router.post(
    "/runs/:id/submit",
    requireActionPermission("payroll.submit_run"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await submitPayrollRun(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * POST /runs/:id/approve  pending_approval -> approved (records approvedBy/approvedAt)
   */
  router.post(
    "/runs/:id/approve",
    requireActionPermission("payroll.approve_run"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await approvePayrollRun(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * POST /runs/:id/finalize  approved -> finalized (locks numbers; reverses the original
   * run if this is a revision). Response { id, state: "finalized", totals }
   */
  router.post(
    "/runs/:id/finalize",
    requireActionPermission("payroll.finalize_run"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await finalizePayrollRun(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * POST /runs/:id/payments  body { employeeId: "emp-1", amountMinor: 1000000, reference: "NEFT-88231" }
   * Run must be finalized/partially_paid and amount <= employee's remaining net balance (else 409).
   * -> run moves to partially_paid, or paid once all balances reach 0.
   */
  router.post(
    "/runs/:id/payments",
    requireActionPermission("payroll.record_payment"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await recordPayrollPayment(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          payrollPaymentSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );
  return router;
}
