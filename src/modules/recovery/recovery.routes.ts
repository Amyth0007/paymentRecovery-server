/**
 * ============================================================================
 * RECOVERY ROUTES  —  field-recovery assignments, visits and call attempts
 * ============================================================================
 *
 * WHAT THIS FILE DOES
 *   HTTP layer only: checks who is calling, validates the request with Zod
 *   (recovery.schemas.ts), calls one service function and wraps the result in
 *   the standard `{ success, data, meta }` envelope via `sendSuccess`.
 *   All business rules and SQL live in recovery.service.ts.
 *
 * REQUEST FLOW
 *   app.ts  (mounted at /api/v1/recovery-assignments)
 *     └─► recovery.routes.ts   guards + Zod parse
 *           └─► recovery.service.ts   rules + Drizzle queries
 *                 └─► PostgreSQL  recovery_assignments / recovery_visits /
 *                                 recovery_call_attempts (+ customers, invoices, users)
 *
 * GUARDS APPLIED TO EVERY ROUTE (in order)
 *   requireAuth                 valid access token -> req.auth
 *   requirePasswordChanged      blocks users still on a temporary password
 *   requireTenant               caller must belong to an organization
 *   requireEnabledModule        the org must have the "recovery" module on
 *   rejectMismatchedOrganization  a client-sent org id must match the token's org
 *
 * ENDPOINTS  (all under /api/v1/recovery-assignments)
 *   GET    /                                   view    admins, accounts, field_recovery, employee
 *          -> paginated assignment list (field staff only see their own)
 *   POST   /                                   assign  org_admin, sub_admin, accounts_manager
 *          -> 201 new assignment
 *   GET    /:id                                view    same roles as list
 *          -> { assignment, visits }
 *   PATCH  /:id                                manage  org_admin, sub_admin, accounts_manager
 *          -> updated assignment (status change / close / reassign)
 *   POST   /:id/invoices/:invoiceId/call-attempts  record_visit  all recovery roles
 *          -> 201 { invoiceId, callAttemptCount, phone, attemptedAt }
 *   POST   /:id/visits                         record_visit  all recovery roles
 *          -> 201 new visit (may auto-advance the assignment status)
 *   GET    /:id/visits                         view    all recovery roles
 *          -> visit list, newest first
 *   ("view" = action permission "recovery.view", etc.)
 *
 * ASSIGNMENT LIFECYCLE (status values, see ASSIGNMENT_STATUSES in schema.ts)
 *   POST /                    -> "assigned"
 *   POST /:id/visits          -> "visit_completed"     (if it was assigned / visit_scheduled)
 *                             -> "payment_committed"   (if outcome = promised_payment)
 *   PATCH /:id                -> any status chosen by an admin, with rules:
 *                                "fully_recovered" only when every invoice is paid off,
 *                                "closed" requires a closeReason.
 * ============================================================================
 */
import { Router } from "express";
import type { AuthConfig } from "../../common/auth/auth-context.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import { requireEnabledModule } from "../../common/middleware/module-guards.js";
import {
  createRequireAuth,
  rejectMismatchedOrganization,
  requirePasswordChanged,
  requireRole,
  requireActionPermission,
  requireTenant,
} from "../../common/middleware/auth-guards.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import { objectIdSchema } from "../../common/validators/schemas.js";
import { requestMeta } from "../audit-logs/audit.service.js";
import {
  assignmentListQuerySchema,
  createAssignmentSchema,
  createVisitSchema,
  updateAssignmentStatusSchema,
} from "./recovery.schemas.js";
import {
  createAssignment,
  createCallAttempt,
  createVisit,
  getAssignment,
  listAssignments,
  listVisits,
  updateAssignmentStatus,
} from "./recovery.service.js";

/**
 * Builds the Express router for /api/v1/recovery-assignments.
 *
 * Example (app.ts):
 *   app.use("/api/v1/recovery-assignments", createRecoveryRouter(authConfig));
 */
export function createRecoveryRouter(config: AuthConfig) {
  const router = Router();
  const requireAuth = createRequireAuth(config);

  router.use(
    requireAuth,
    requirePasswordChanged,
    requireTenant,
    requireEnabledModule("recovery"),
    rejectMismatchedOrganization,
  );

  /**
   * GET /api/v1/recovery-assignments?page=1&limit=20&status=assigned&sort=-createdAt
   * Lists assignments for the caller's org (field_recovery / employee: only their own).
   *
   * Response 200:
   *   { success: true,
   *     data: [{ id: "a1…", customer: { displayName: "Acme" }, invoices: [...],
   *              status: "assigned", priority: "high", visitDeadline: "2026-12-05", ... }],
   *     meta: { page: 1, limit: 20, total: 37 } }
   */
  router.get(
    "/",
    requireRole("org_admin", "sub_admin", "accounts_manager", "field_recovery", "employee"),
    requireActionPermission("recovery.view"),
    asyncHandler(async (req, res) => {
      const query = assignmentListQuerySchema.parse(req.query);
      const result = await listAssignments(req.auth!, req.auth!.organizationId!, query);
      sendSuccess(res, result.items, result.meta);
    }),
  );

  /**
   * POST /api/v1/recovery-assignments
   * Hands one customer's unpaid invoices to a field employee.
   *
   * Body:
   *   { "customerId": "c1…", "invoiceIds": ["i1…", "i2…"], "assigneeId": "u7…",
   *     "visitDeadline": "2026-12-05", "priority": "high", "instructions": "Meet the CFO" }
   * Response 201: { success: true, data: { id: "a1…", status: "assigned",
   *                 outstandingSnapshotMinor: 250000, invoices: [{ id: "i1…" }, ...], ... } }
   * Errors: 404 NOT_FOUND (customer / assignee), 422 INVALID_STATE (invoice not eligible
   *         or already in an open assignment).
   */
  router.post(
    "/",
    requireRole("org_admin", "sub_admin", "accounts_manager"),
    requireActionPermission("recovery.assign"),
    asyncHandler(async (req, res) => {
      const body = createAssignmentSchema.parse(req.body);
      const assignment = await createAssignment(
        req.auth!,
        req.auth!.organizationId!,
        body,
        requestMeta(req),
      );
      sendSuccess(res, assignment, undefined, 201);
    }),
  );

  /**
   * GET /api/v1/recovery-assignments/:id
   * One assignment with populated customer / assignee / invoices (+ call counts) and its visits.
   *
   * Response 200:
   *   { success: true, data: {
   *       assignment: { id: "a1…", invoices: [{ id: "i1…", invoiceNumber: "INV-104",
   *                     outstandingMinor: 150000, callAttemptCount: 2 }], ... },
   *       visits: [{ id: "v1…", outcome: "promised_payment", employee: { name: "Ravi" }, ... }] } }
   * Errors: 404 NOT_FOUND when the id is not in this org (or not assigned to a field user).
   */
  router.get(
    "/:id",
    requireRole("org_admin", "sub_admin", "accounts_manager", "field_recovery", "employee"),
    requireActionPermission("recovery.view"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      sendSuccess(res, await getAssignment(req.auth!, req.auth!.organizationId!, id));
    }),
  );

  /**
   * PATCH /api/v1/recovery-assignments/:id
   * Changes status, and optionally instructions / assignee.
   *
   * Body: { "status": "closed", "closeReason": "Customer disputed invoice" }
   * Response 200: { success: true, data: { id: "a1…", status: "closed",
   *                 closeReason: "Customer disputed invoice", closedAt: "2026-11-29T10:00:00Z" } }
   * Errors: 422 VALIDATION_ERROR (closed without reason),
   *         422 INVALID_STATE (fully_recovered while balance remains).
   */
  router.patch(
    "/:id",
    requireRole("org_admin", "sub_admin", "accounts_manager"),
    requireActionPermission("recovery.manage"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      const body = updateAssignmentStatusSchema.parse(req.body);
      sendSuccess(
        res,
        await updateAssignmentStatus(
          req.auth!,
          req.auth!.organizationId!,
          id,
          body,
          requestMeta(req),
        ),
      );
    }),
  );

  /**
   * POST /api/v1/recovery-assignments/:id/invoices/:invoiceId/call-attempts
   * Logs that the employee tapped "Call customer" for one invoice; the client then dials `phone`.
   *
   * Body: none.
   * Response 201: { success: true, data: { invoiceId: "i1…", callAttemptCount: 3,
   *                 phone: "+919876543210", attemptedAt: "2026-11-29T09:12:00Z" } }
   * Errors: 404 (assignment / invoice not in it), 422 INVALID_STATE (customer has no usable phone).
   */
  router.post(
    "/:id/invoices/:invoiceId/call-attempts",
    requireRole("org_admin", "sub_admin", "accounts_manager", "field_recovery", "employee"),
    requireActionPermission("recovery.record_visit"),
    asyncHandler(async (req, res) => {
      const assignmentId = objectIdSchema.parse(req.params.id);
      const invoiceId = objectIdSchema.parse(req.params.invoiceId);
      sendSuccess(
        res,
        await createCallAttempt(
          req.auth!,
          req.auth!.organizationId!,
          assignmentId,
          invoiceId,
          requestMeta(req),
        ),
        undefined,
        201,
      );
    }),
  );

  /**
   * POST /api/v1/recovery-assignments/:id/visits
   * Records an on-site visit. The photo must be uploaded first via POST /api/v1/files/upload
   * (purpose "visit_evidence"); its id goes in `fileAssetIds`.
   *
   * Body:
   *   { "contactPersonName": "Mr. Shah", "outcome": "promised_payment",
   *     "discussion": "Will pay half next week", "promisedDate": "2026-12-06",
   *     "promisedAmountMinor": 75000, "fileAssetIds": ["f1…"],
   *     "location": { "lat": 19.07, "lng": 72.87, "accuracyMeters": 12 } }
   * Response 201: { success: true, data: { id: "v1…", outcome: "promised_payment", ... } }
   */
  router.post(
    "/:id/visits",
    requireRole("org_admin", "sub_admin", "accounts_manager", "field_recovery", "employee"),
    requireActionPermission("recovery.record_visit"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      const body = createVisitSchema.parse(req.body);
      const visit = await createVisit(
        req.auth!,
        req.auth!.organizationId!,
        id,
        body,
        requestMeta(req),
      );
      sendSuccess(res, visit, undefined, 201);
    }),
  );

  /**
   * GET /api/v1/recovery-assignments/:id/visits
   * Visit history for one assignment, newest first.
   *
   * Response 200: { success: true, data: [{ id: "v1…", employee: { id: "u7…", name: "Ravi" },
   *                 outcome: "person_unavailable", visitedAt: "2026-11-28T11:00:00Z", ... }] }
   */
  router.get(
    "/:id/visits",
    requireRole("org_admin", "sub_admin", "accounts_manager", "field_recovery", "employee"),
    requireActionPermission("recovery.view"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      sendSuccess(res, await listVisits(req.auth!, req.auth!.organizationId!, id));
    }),
  );

  return router;
}
