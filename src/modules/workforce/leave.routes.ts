/**
 * ============================================================================
 * LEAVE ROUTES  —  mounted at /api/v1/leave
 * ============================================================================
 *
 * FLOW
 *   app.ts -> leave.routes.ts -> leave.service.ts -> PostgreSQL
 *   (full approval walkthrough + balance example in the leave.service.ts header)
 *
 * GUARDS (all routes): logged in, password changed, tenant, "leave" module
 * enabled, org id matches token. Role + action permission per route.
 *
 * LEAVE APPROVAL FLOW (short)
 *   employee POST /requests  -> "pending" (balance checked, not deducted)
 *   manager  GET  /requests  -> sees requests of employees in their scope
 *   manager  PATCH /requests/:id/review { decision }
 *            approved -> balance.usedDays += days (paid types)  | rejected -> no change
 *
 * ENDPOINTS                         ROLE                         PERMISSION
 *   GET    /types                   org_admin|sub_admin          leave.view
 *   GET    /types/available         any staff (self-service)     -
 *   POST   /types                   org_admin|sub_admin          leave.manage_types (201)
 *   PATCH  /types/:id               org_admin|sub_admin          leave.manage_types
 *   DELETE /types/:id               org_admin|sub_admin          leave.manage_types
 *   POST   /requests                any staff (self-service)     - (201, own profile only)
 *   GET    /requests/mine           any staff (self-service)     -
 *   GET    /requests                org_admin|sub_admin          leave.view
 *   PATCH  /requests/:id/review     org_admin|sub_admin          leave.approve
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
  createLeaveType,
  deleteLeaveType,
  updateLeaveType,
  listLeaveRequests,
  listLeaveTypes,
  listOwnLeaveRequests,
  requestLeave,
  reviewLeave,
} from "./leave.service.js";
import { leaveRequestSchema, leaveReviewSchema, leaveTypeSchema } from "./workforce.schemas.js";

export function createLeaveRouter(config: AuthConfig) {
  const router = Router();
  router.use(
    createRequireAuth(config),
    requirePasswordChanged,
    requireTenant,
    requireSelfServiceModule("leave"),
    rejectMismatchedOrganization,
  );
  // Applying for and tracking your OWN leave is self-service for every staff member (any role) once
  // the organization has the module on. Management routes add `manage` (per-user module grant).
  const manage = requireEnabledModule("leave");
  /**
   * GET /types -> all leave types (incl. inactive) with balances, for the admin screen
   */
  router.get(
    "/types",
    manage,
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("leave.view"),
    asyncHandler(async (req, res) =>
      sendSuccess(res, await listLeaveTypes(req.auth!.organizationId!)),
    ),
  );
  /**
   * GET /types/available -> only ACTIVE types an employee can apply for,
   * e.g. [{ id: "lt-cl", code: "CL", name: "Casual Leave", paid: true, annualEntitlementDays: 12 }]
   */
  router.get(
    "/types/available",
    asyncHandler(async (req, res) =>
      sendSuccess(res, await listLeaveTypes(req.auth!.organizationId!, false)),
    ),
  );
  /**
   * POST /types  body { code: "cl", name: "Casual Leave", annualEntitlementDays: 12 } -> created type (201, code "CL")
   */
  router.post(
    "/types",
    manage,
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("leave.manage_types"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await createLeaveType(
          req.auth!,
          req.auth!.organizationId!,
          leaveTypeSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );
  /**
   * PATCH /types/:id  body: full leaveTypeSchema -> updated type
   */
  router.patch(
    "/types/:id",
    manage,
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("leave.manage_types"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await updateLeaveType(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          leaveTypeSchema.parse(req.body),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * DELETE /types/:id -> deletes a leave type; 409 CONFLICT once requests/balances reference it
   */
  router.delete(
    "/types/:id",
    manage,
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("leave.manage_types"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await deleteLeaveType(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * POST /requests  (for the caller's own employee profile)
   * Body { leaveTypeId: "lt-cl", startDate: "2026-12-01", endDate: "2026-12-02", days: 1.5, reason: "Family function" }
   * -> (201) { id: "lr-1", status: "pending", days: 1.5, ... }; 409 on overlap or insufficient balance.
   */
  router.post(
    "/requests",
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await requestLeave(
          req.auth!,
          req.auth!.organizationId!,
          leaveRequestSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );
  /**
   * GET /requests/mine -> the caller's own leave requests ([] if no employee profile is linked)
   */
  router.get(
    "/requests/mine",
    asyncHandler(async (req, res) => {
      const requests = await listOwnLeaveRequests(req.auth!, req.auth!.organizationId!);
      sendSuccess(res, requests);
    }),
  );
  /**
   * GET /requests -> every leave request the actor may see (data-scoped)
   */
  router.get(
    "/requests",
    manage,
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("leave.view"),
    asyncHandler(async (req, res) =>
      sendSuccess(res, await listLeaveRequests(req.auth!.organizationId!, undefined, req.auth!)),
    ),
  );
  /**
   * PATCH /requests/:id/review  body { decision: "approved", comment: "Enjoy" }
   * -> updated request; approving a paid type deducts the balance in the same transaction.
   */
  router.patch(
    "/requests/:id/review",
    manage,
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("leave.approve"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await reviewLeave(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          leaveReviewSchema.parse(req.body),
          requestMeta(req),
        ),
      ),
    ),
  );
  return router;
}
