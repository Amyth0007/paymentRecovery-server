/**
 * ============================================================================
 * ATTENDANCE ROUTES  —  mounted at /api/v1/attendance  (see src/app.ts)
 * ============================================================================
 *
 * REQUEST FLOW
 *   app.ts ──► attendance.routes.ts ──► attendance.schemas.ts (Zod parse)
 *          ──► attendance.service.ts ──► PostgreSQL
 *          ◄── sendSuccess(): { success: true, data, meta? }
 *
 * GUARDS ON EVERY ROUTE (router.use below, in this order)
 *   requireAuth                -> valid access token, sets req.auth
 *   requirePasswordChanged     -> blocks users who must still change a temp password
 *   requireTenant              -> caller belongs to an org (not a platform super admin)
 *   requireSelfServiceModule   -> org has the "attendance" module switched on
 *   rejectMismatchedOrganization -> stops cross-tenant ids in the URL/body
 *
 * TWO KINDS OF ROUTES
 *   self-service  every staff member, for their OWN attendance (no grant needed)
 *   management    `manage` (per-user attendance module grant) + requireRole + action permission
 *
 * PERMISSIONS
 *   requireRole(...)              -> caller's role must be listed (sub_admin also lets
 *                                    action-scoped team members through)
 *   requireActionPermission("x")  -> org_admin always passes; action-scoped users need grant "x";
 *                                    classic role users pass (the role check decides)
 *
 * ENDPOINTS                                       ROLE / PERMISSION                     RETURNS
 *   GET    /config                               self-service                          { policy, locations, todayShift }
 *   GET    /employees                            admin|sub_admin|guard + view_all|adjust|guard_punch   [{ id, name, email, employeeNumber, profileId, hasLogin }]
 *   GET    /guard-config                         admin|sub_admin|guard + guard_punch   { policy, locations }
 *   POST   /guard-punch                          admin|sub_admin|guard + guard_punch   201 adjustment summary
 *   PATCH  /policy                               admin|sub_admin + manage_policy       policy
 *   POST   /locations                            admin|sub_admin + manage_locations    201 { id, ...location }
 *   PATCH  /locations/:id                        admin|sub_admin + manage_locations    { id, ...location }
 *   DELETE /locations/:id                        admin|sub_admin + manage_locations    { id, status: "inactive" }  (soft delete)
 *   PUT    /admin/adjustments                    admin|sub_admin + adjust              adjustment summary
 *   GET    /dashboard?date=YYYY-MM-DD            admin|sub_admin + view_all            today's counters
 *   GET    /records?from&to&status&page&limit    self-service                          records[] + meta (own only unless view_all/adjust)
 *   POST   /check-in                             self-service                          201 attendance record
 *   POST   /check-out                            self-service                          attendance record
 *   POST   /corrections                          self-service (own record)             201 correction
 *   GET    /corrections/mine                     self-service                          corrections[] + meta
 *   GET    /corrections                          admin|sub_admin + review_corrections  corrections[] + meta
 *   PATCH  /corrections/:id/review               admin|sub_admin + review_corrections  correction
 *   (All permission names above are prefixed "attendance.", e.g. attendance.view_all.)
 * ============================================================================
 */
import { Router } from "express";
import type { AuthConfig } from "../../common/auth/auth-context.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import {
  createRequireAuth,
  rejectMismatchedOrganization,
  requirePasswordChanged,
  requireActionPermission,
  requireAnyActionPermission,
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
  attendanceDashboard,
  checkIn,
  checkOut,
  createCorrectionRequest,
  createOfficeLocation,
  getAttendanceConfig,
  listAttendanceEmployees,
  listAttendanceRecords,
  listCorrections,
  listEmployeeCorrections,
  reviewCorrection,
  updateAttendancePolicy,
  updateOfficeLocation,
  deleteOfficeLocation,
  upsertAttendanceAdjustment,
  recordGuardPunch,
} from "./attendance.service.js";
import {
  attendanceListQuerySchema,
  attendancePolicySchema,
  attendancePunchSchema,
  correctionCreateSchema,
  correctionListQuerySchema,
  correctionReviewSchema,
  officeLocationSchema,
  attendanceAdjustmentSchema,
  guardPunchSchema,
} from "./attendance.schemas.js";

/**
 * Builds the /api/v1/attendance router. Called once from app.ts with the JWT config.
 * Every handler: parse input with Zod -> call one service function -> sendSuccess().
 * `requestMeta(req)` ({ ip, userAgent }) is passed to writes so they land in the audit log.
 */
export function createAttendanceRouter(config: AuthConfig) {
  const router = Router();
  const requireAuth = createRequireAuth(config);
  // Every staff member may record and see their OWN attendance once the organization has the
  // module on. Management routes below add `manage` (the per-user module grant) plus their role and
  // action checks.
  router.use(
    requireAuth,
    requirePasswordChanged,
    requireTenant,
    requireSelfServiceModule("attendance"),
    rejectMismatchedOrganization,
  );
  const manage = requireEnabledModule("attendance");

  /* ------------------------------------------------------------------------ */
  /* Configuration (policy, offices, today's shift)                           */
  /* ------------------------------------------------------------------------ */

  // GET /config -> { policy: {...}, locations: [...], todayShift: {...} | null }
  // Used by the mobile/web check-in screen before showing the punch button.
  router.get(
    "/config",
    asyncHandler(async (req, res) => {
      sendSuccess(res, await getAttendanceConfig(req.auth!, req.auth!.organizationId!));
    }),
  );

  // GET /employees -> people an admin/guard can pick when adjusting or punching for someone.
  router.get(
    "/employees",
    manage,
    requireRole("org_admin", "sub_admin", "guard"),
    requireAnyActionPermission(
      "attendance.view_all",
      "attendance.adjust",
      "attendance.guard_punch",
    ),
    asyncHandler(async (req, res) => {
      sendSuccess(res, await listAttendanceEmployees(req.auth!.organizationId!));
    }),
  );

  // GET /guard-config -> { policy, locations } (same as /config without the caller's own shift).
  router.get(
    "/guard-config",
    manage,
    requireRole("org_admin", "sub_admin", "guard"),
    // Punching for someone else is its own duty: seeing or adjusting records does not include it.
    requireActionPermission("attendance.guard_punch"),
    asyncHandler(async (req, res) => {
      const config = await getAttendanceConfig(req.auth!, req.auth!.organizationId!);
      sendSuccess(res, { policy: config.policy, locations: config.locations });
    }),
  );

  // POST /guard-punch  body: guardPunchSchema  -> 201 adjustment summary
  // A guard records check-in/out for another employee (stored as an attendance_adjustment).
  router.post(
    "/guard-punch",
    manage,
    requireRole("org_admin", "sub_admin", "guard"),
    // Punching for someone else is its own duty: seeing or adjusting records does not include it.
    requireActionPermission("attendance.guard_punch"),
    asyncHandler(async (req, res) => {
      sendSuccess(
        res,
        await recordGuardPunch(
          req.auth!,
          req.auth!.organizationId!,
          guardPunchSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      );
    }),
  );

  // PATCH /policy  body: attendancePolicySchema -> saved policy (upsert, one row per org)
  router.patch(
    "/policy",
    manage,
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("attendance.manage_policy"),
    asyncHandler(async (req, res) => {
      const input = attendancePolicySchema.parse(req.body);
      sendSuccess(
        res,
        await updateAttendancePolicy(req.auth!, req.auth!.organizationId!, input, requestMeta(req)),
      );
    }),
  );

  /* ------------------------------------------------------------------------ */
  /* Office locations (geofences)                                             */
  /* ------------------------------------------------------------------------ */

  // POST /locations  body: officeLocationSchema -> 201 { id, name, address, latitude, ... }
  router.post(
    "/locations",
    manage,
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("attendance.manage_locations"),
    asyncHandler(async (req, res) => {
      const input = officeLocationSchema.parse(req.body);
      sendSuccess(
        res,
        await createOfficeLocation(req.auth!, req.auth!.organizationId!, input, requestMeta(req)),
        undefined,
        201,
      );
    }),
  );

  // PATCH /locations/:id  body: officeLocationSchema (full replace) -> { id, ...location }
  router.patch(
    "/locations/:id",
    manage,
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("attendance.manage_locations"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      const input = officeLocationSchema.parse(req.body);
      sendSuccess(
        res,
        await updateOfficeLocation(
          req.auth!,
          req.auth!.organizationId!,
          id,
          input,
          requestMeta(req),
        ),
      );
    }),
  );

  // DELETE /locations/:id -> { id, status: "inactive" }  (soft delete; history keeps the id)
  router.delete(
    "/locations/:id",
    manage,
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("attendance.manage_locations"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      sendSuccess(
        res,
        await deleteOfficeLocation(req.auth!, req.auth!.organizationId!, id, requestMeta(req)),
      );
    }),
  );

  /* ------------------------------------------------------------------------ */
  /* Admin views and manual adjustments                                       */
  /* ------------------------------------------------------------------------ */

  // PUT /admin/adjustments  body: attendanceAdjustmentSchema -> adjustment summary
  // Idempotent per (employee, date): creates or overwrites the admin override for that day.
  router.put(
    "/admin/adjustments",
    manage,
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("attendance.adjust"),
    asyncHandler(async (req, res) => {
      const input = attendanceAdjustmentSchema.parse(req.body);
      sendSuccess(
        res,
        await upsertAttendanceAdjustment(
          req.auth!,
          req.auth!.organizationId!,
          input,
          requestMeta(req),
        ),
      );
    }),
  );

  // GET /dashboard?date=2026-11-29 -> { date, totalEmployees, presentToday, absentToday, ... }
  // `date` defaults to "today" in the org's time zone.
  router.get(
    "/dashboard",
    manage,
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("attendance.view_all"),
    asyncHandler(async (req, res) => {
      const date = typeof req.query.date === "string" ? req.query.date : undefined;
      sendSuccess(res, await attendanceDashboard(req.auth!.organizationId!, date));
    }),
  );

  // GET /records?from=2026-11-01&to=2026-11-30&page=1 -> records[] + { page, limit, total }
  // Non-admins only ever see their own rows (enforced in the service).
  router.get(
    "/records",
    asyncHandler(async (req, res) => {
      const query = attendanceListQuerySchema.parse(req.query);
      const result = await listAttendanceRecords(req.auth!, req.auth!.organizationId!, query);
      sendSuccess(res, result.items, result.meta);
    }),
  );

  /* ------------------------------------------------------------------------ */
  /* Self check-in / check-out  (see the walkthrough in attendance.service.ts)*/
  /* ------------------------------------------------------------------------ */

  // POST /check-in  body: { latitude, longitude, gpsAccuracyM, photoAssetId, officeLocationId? }
  // -> 201 { id, attendanceDate, checkIn: Punch, status: "checked_in", lateArrival, ... }
  router.post(
    "/check-in",
    asyncHandler(async (req, res) => {
      const input = attendancePunchSchema
        .extend({ officeLocationId: objectIdSchema.optional() })
        .parse(req.body);
      sendSuccess(
        res,
        await checkIn(req.auth!, req.auth!.organizationId!, input, requestMeta(req)),
        undefined,
        201,
      );
    }),
  );

  // POST /check-out  body: { latitude, longitude, gpsAccuracyM, photoAssetId }
  // -> { ..., checkOut: Punch, status: "completed", totalWorkingMinutes, unpaidBreakMinutes, halfDay }
  // The office is taken from the open check-in record, so it is not sent here.
  router.post(
    "/check-out",
    asyncHandler(async (req, res) => {
      const input = attendancePunchSchema.parse(req.body);
      sendSuccess(
        res,
        await checkOut(req.auth!, req.auth!.organizationId!, input, requestMeta(req)),
      );
    }),
  );

  /* ------------------------------------------------------------------------ */
  /* Correction requests (employee asks -> admin approves/rejects)            */
  /* ------------------------------------------------------------------------ */

  // POST /corrections  body: correctionCreateSchema -> 201 { id, status: "pending", ... }
  router.post(
    "/corrections",
    asyncHandler(async (req, res) => {
      const input = correctionCreateSchema.parse(req.body);
      sendSuccess(
        res,
        await createCorrectionRequest(
          req.auth!,
          req.auth!.organizationId!,
          input,
          requestMeta(req),
        ),
        undefined,
        201,
      );
    }),
  );

  // GET /corrections/mine?status=pending -> caller's own corrections + meta
  router.get(
    "/corrections/mine",
    asyncHandler(async (req, res) => {
      const query = correctionListQuerySchema.parse(req.query);
      const result = await listEmployeeCorrections(req.auth!, req.auth!.organizationId!, query);
      sendSuccess(res, result.items, result.meta);
    }),
  );

  // GET /corrections?status=pending -> all corrections in the org, with employee name/email
  router.get(
    "/corrections",
    manage,
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("attendance.review_corrections"),
    asyncHandler(async (req, res) => {
      const query = correctionListQuerySchema.parse(req.query);
      const result = await listCorrections(req.auth!.organizationId!, query);
      sendSuccess(res, result.items, result.meta);
    }),
  );

  // PATCH /corrections/:id/review  body: { decision: "approved" | "rejected", comment }
  // Approving rewrites the attendance record's times and recomputes worked minutes.
  router.patch(
    "/corrections/:id/review",
    manage,
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("attendance.review_corrections"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      const input = correctionReviewSchema.parse(req.body);
      sendSuccess(
        res,
        await reviewCorrection(req.auth!, req.auth!.organizationId!, id, input, requestMeta(req)),
      );
    }),
  );

  return router;
}
