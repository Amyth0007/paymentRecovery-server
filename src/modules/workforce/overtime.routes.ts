/**
 * ============================================================================
 * OVERTIME ROUTES  —  mounted at /api/v1/overtime
 * ============================================================================
 *
 * FLOW
 *   app.ts -> overtime.routes.ts -> workforce.service.ts (overtime section)
 *          -> payroll-calculations.calculateOvertimeAmountMinor -> PostgreSQL
 *
 * GUARDS (all routes): logged in, password changed, tenant, "overtime" module
 * enabled for the organization, org id matches token.
 *   /mine routes      self-service for EVERY staff role (own records only, no grant needed)
 *   everything else   per-user overtime grant + role org_admin | sub_admin (+ action permission)
 *
 * OVERTIME FLOW
 *   1. Admin defines a policy (multiplier e.g. 1.5x, or fixed hourly rate; min
 *      minutes, rounding step, daily cap).
 *   2. Manager records an entry for an ACTIVE employee in scope: actual minutes
 *      -> payable minutes (min / rounding / cap) -> amount. Status "pending".
 *      Example: 95 actual min, rounding 15 -> 90 min; ₹200/h x 1.5 -> 45000 (₹450).
 *   3. Manager reviews: approved | rejected (only pending entries).
 *   4. Approved entries inside a payroll period are added as earnings when that run is created.
 *
 * ENDPOINTS                                    PERMISSION
 *   GET    /mine                               self-service -> { linked, policies (active), entries (own) }
 *   POST   /mine                               self-service (201) – request overtime for yourself
 *   GET    /?section=policies|entries          overtime.view  (else "all")
 *   POST   /policies                           overtime.manage_policy (201)
 *   PATCH  /policies/:id                       overtime.manage_policy
 *   DELETE /policies/:id                       overtime.manage_policy
 *   POST   /entries                            overtime.create (201)
 *   PATCH  /entries/:id/review                 overtime.approve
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
import {
  requireEnabledModule,
  requireSelfServiceModule,
} from "../../common/middleware/module-guards.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import { objectIdSchema } from "../../common/validators/schemas.js";
import { requestMeta } from "../audit-logs/audit.service.js";
import {
  createOvertimeEntry,
  createOvertimePolicy,
  createOwnOvertimeEntry,
  deleteOvertimePolicy,
  listOvertime,
  listOwnOvertime,
  reviewOvertime,
  updateOvertimePolicy,
} from "./workforce.service.js";
import {
  dailyEarningReviewSchema,
  overtimeCreateSchema,
  overtimePolicySchema,
  ownOvertimeCreateSchema,
} from "./workforce.schemas.js";

export function createOvertimeRouter(config: AuthConfig) {
  const router = Router();
  router.use(
    createRequireAuth(config),
    requirePasswordChanged,
    requireTenant,
    requireSelfServiceModule("overtime"),
    rejectMismatchedOrganization,
  );

  /* ---------------- Self-service (any staff member, own records only) ---------------- */

  /** GET /mine -> { linked: boolean, policies: active policies, entries: the caller's own entries } */
  router.get(
    "/mine",
    asyncHandler(async (req, res) =>
      sendSuccess(res, await listOwnOvertime(req.auth!, req.auth!.organizationId!)),
    ),
  );
  /**
   * POST /mine  body { workDate, policyId, actualMinutes, reason } -> (201) pending entry for the caller.
   * Any employeeId in the body is ignored: the entry is always for the caller's own profile.
   */
  router.post(
    "/mine",
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await createOwnOvertimeEntry(
          req.auth!,
          req.auth!.organizationId!,
          ownOvertimeCreateSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );

  /* ---------------- Management (others' records, policies, approvals) ---------------- */
  router.use(requireEnabledModule("overtime"), requireRole("org_admin", "sub_admin"));
  /**
   * GET /?section=policies|entries -> { policies: [...], entries: [...] } (entries scoped to the
   * actor's employees; `section` skips the list the screen does not need)
   */
  router.get(
    "/",
    requireActionPermission("overtime.view"),
    asyncHandler(async (req, res) => {
      const section =
        req.query.section === "policies" || req.query.section === "entries"
          ? req.query.section
          : "all";
      sendSuccess(res, await listOvertime(req.auth!, req.auth!.organizationId!, section));
    }),
  );
  /**
   * POST /policies  body overtimePolicySchema, e.g. { name: "Standard OT", calculation: "multiplier",
   * multiplierBasisPoints: 15000, roundingMinutes: 15, effectiveFrom: "2026-04-01" } -> created policy (201)
   */
  router.post(
    "/policies",
    requireActionPermission("overtime.manage_policy"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await createOvertimePolicy(
          req.auth!,
          req.auth!.organizationId!,
          overtimePolicySchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );
  /**
   * PATCH /policies/:id  body: full overtimePolicySchema -> updated policy
   */
  router.patch(
    "/policies/:id",
    requireActionPermission("overtime.manage_policy"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await updateOvertimePolicy(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          overtimePolicySchema.parse(req.body),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * DELETE /policies/:id -> removes the policy; 409 CONFLICT if overtime records use it
   */
  router.delete(
    "/policies/:id",
    requireActionPermission("overtime.manage_policy"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await deleteOvertimePolicy(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * POST /entries  body { employeeId: "emp-1", workDate: "2026-11-12", policyId: "ot-1",
   *   actualMinutes: 95, reason: "Stock audit" }
   * -> (201) { id, ..., status: "pending" }. 404 if the employee is not active, 422 if no active policy
   * applies on that date.
   */
  router.post(
    "/entries",
    requireActionPermission("overtime.create"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await createOvertimeEntry(
          req.auth!,
          req.auth!.organizationId!,
          overtimeCreateSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );
  /**
   * PATCH /entries/:id/review  body { decision: "approved" | "rejected" }
   * (re-uses dailyEarningReviewSchema). Only pending entries -> else 404 "Pending overtime record not found".
   */
  router.patch(
    "/entries/:id/review",
    requireActionPermission("overtime.approve"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await reviewOvertime(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          dailyEarningReviewSchema.parse(req.body),
          requestMeta(req),
        ),
      ),
    ),
  );
  return router;
}
