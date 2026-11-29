/**
 * ============================================================================
 * PLATFORM ROUTES  —  the Super Admin console (manages ALL tenants)
 * ============================================================================
 *
 * Mounted in app.ts at:  /api/v1/platform
 *
 * FLOW
 *   app.ts ──► platform.routes.ts ──┬─► organization.service.ts  (orgs, plans, subscriptions, modules)
 *                                   ├─► platform.service.ts      (insights, impersonation, admin reset)
 *                                   └─► audit.service.ts         (platform-level audit log)
 *                                            └─► PostgreSQL
 *
 * GUARDS (every route): requireAuth -> requirePasswordChanged -> requireRole("super_admin")
 *                       -> rejectMismatchedOrganization
 *   A super admin has `organizationId = null`, so there is no requireTenant here.
 *
 * ENDPOINTS  (all: super_admin only)
 *   POST  /api/v1/platform/organizations                          create org + its first org_admin  -> org DTO (201)
 *   GET   /api/v1/platform/organizations?page&limit&sort&status   paginated org DTO list + meta
 *   GET   /api/v1/platform/organizations/:id                      one org DTO
 *   PATCH /api/v1/platform/organizations/:id/modules/:moduleId    turn a module on/off              -> org DTO
 *   PATCH /api/v1/platform/organizations/:id/status               active / suspended / deactivated  -> org DTO
 *   PATCH /api/v1/platform/organizations/:id/subscription         set plan + subscription status    -> org DTO
 *   POST  /api/v1/platform/plans                                  create a subscription plan        -> plan (201)
 *   GET   /api/v1/platform/plans                                  all plans
 *   GET   /api/v1/platform/insights                               platform totals + per-org numbers
 *   GET   /api/v1/platform/organizations/:id/insights             deep dive into one org
 *   POST  /api/v1/platform/organizations/:id/impersonate          master password -> 2h org_admin token (rate limited)
 *   POST  /api/v1/platform/organizations/:id/admins/:userId/password  reset a locked-out org_admin
 *   GET   /api/v1/platform/audit-logs                             audit entries made by super admins
 * ============================================================================
 */
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { sendError } from "../../common/utils/api-response.js";
import { passwordSchema } from "../../common/validators/schemas.js";
import {
  getOrganizationInsights,
  getPlatformInsights,
  impersonateOrganization,
  resetOrganizationAdminPassword,
} from "./platform.service.js";
import type { AuthConfig } from "../../common/auth/auth-context.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import {
  createOrganizationSchema,
  createPlanSchema,
  objectIdSchema,
  organizationListQuerySchema,
  updateStatusSchema,
  moduleKeySchema,
  updateModuleSchema,
  upsertSubscriptionSchema,
} from "../../common/validators/schemas.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import {
  createRequireAuth,
  rejectMismatchedOrganization,
  requirePasswordChanged,
  requireRole,
} from "../../common/middleware/auth-guards.js";
import { requestMeta } from "../audit-logs/audit.service.js";
import { listAudits } from "../audit-logs/audit.service.js";
import { auditListQuerySchema } from "../../common/validators/schemas.js";
import {
  createOrganization,
  createPlan,
  listOrganizations,
  listPlans,
  presentOrganization,
  updateOrganizationStatus,
  updateOrganizationModule,
  upsertSubscription,
} from "./organization.service.js";

/**
 * Builds the `/api/v1/platform` router. Called once from app.ts.
 * `config` is also passed into impersonation so it can sign a JWT.
 */
export function createPlatformRouter(config: AuthConfig) {
  const router = Router();
  const requireAuth = createRequireAuth(config);

  // Every platform route is super-admin only.
  router.use(
    requireAuth,
    requirePasswordChanged,
    requireRole("super_admin"),
    rejectMismatchedOrganization,
  );

  /**
   * POST /api/v1/platform/organizations
   * Creates a tenant and its first org_admin in one transaction.
   *
   * Example request body:
   *   { "name": "Acme Traders", "legalName": "Acme Traders Pvt Ltd", "timezone": "Asia/Kolkata",
   *     "admin": { "name": "Riya Shah", "email": "riya@acme.in", "temporaryPassword": "Start#2026" } }
   * Response (201): { "success": true, "data": { "id": "…", "publicCode": "Org12", "name": "Acme Traders", … } }
   * Errors: 409 CONFLICT if the admin email already exists.
   */
  router.post(
    "/organizations",
    asyncHandler(async (req, res) => {
      const body = createOrganizationSchema.parse(req.body);
      const organization = await createOrganization(req.auth!, body, requestMeta(req));
      sendSuccess(res, organization, undefined, 201);
    }),
  );

  /**
   * GET /api/v1/platform/organizations?page=1&limit=20&sort=-createdAt&status=active
   * Response (200):
   *   { "success": true, "data": [ {org DTO}, … ], "meta": { "page": 1, "limit": 20, "total": 42 } }
   */
  router.get(
    "/organizations",
    asyncHandler(async (req, res) => {
      const query = organizationListQuerySchema.parse(req.query);
      const result = await listOrganizations(query);
      sendSuccess(res, result.items, result.meta);
    }),
  );

  /**
   * GET /api/v1/platform/organizations/:id
   * Response (200): { "success": true, "data": {org DTO} }   Errors: 404 NOT_FOUND.
   */
  router.get(
    "/organizations/:id",
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      sendSuccess(res, await presentOrganization(id));
    }),
  );

  /**
   * PATCH /api/v1/platform/organizations/:id/modules/attendance
   * Body: { "enabled": true }
   * Response (200): org DTO with `modules.attendance === true`.
   * `:moduleId` must be a key of MODULES (module-registry.ts), else 400 VALIDATION_ERROR.
   */
  router.patch(
    "/organizations/:id/modules/:moduleId",
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      const moduleId = moduleKeySchema.parse(req.params.moduleId);
      const body = updateModuleSchema.parse(req.body);
      sendSuccess(
        res,
        await updateOrganizationModule(req.auth!, id, moduleId, body.enabled, requestMeta(req)),
      );
    }),
  );

  /**
   * PATCH /api/v1/platform/organizations/:id/status
   * Body: { "status": "suspended", "reason": "Unpaid invoice for March" }
   * Response (200): org DTO with `status: "suspended"`.
   * A suspended org's users then get 403 TENANT_SUSPENDED from requireTenant.
   */
  router.patch(
    "/organizations/:id/status",
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      const body = updateStatusSchema.parse(req.body);
      sendSuccess(res, await updateOrganizationStatus(req.auth!, id, body, requestMeta(req)));
    }),
  );

  /**
   * POST /api/v1/platform/plans
   * Body: { "code": "pro", "name": "Pro", "description": "Up to 50 users" }
   * Response (201): { "success": true, "data": { "id": "…", "code": "pro", "name": "Pro",
   *                   "description": "Up to 50 users", "isActive": true } }
   * Errors: 409 CONFLICT if the code is taken.
   */
  router.post(
    "/plans",
    asyncHandler(async (req, res) => {
      const body = createPlanSchema.parse(req.body);
      sendSuccess(res, await createPlan(req.auth!, body, requestMeta(req)), undefined, 201);
    }),
  );

  /** GET /api/v1/platform/plans -> { "success": true, "data": [ {plan}, … ] } sorted by name. */
  router.get(
    "/plans",
    asyncHandler(async (_req, res) => {
      sendSuccess(res, await listPlans());
    }),
  );

  /**
   * PATCH /api/v1/platform/organizations/:id/subscription
   * Body: { "planId": "<plan uuid>", "status": "active", "notes": "Annual, paid by NEFT" }
   * Response (200): org DTO with the new `subscription` block.
   * Errors: 404 NOT_FOUND (org), 422 INVALID_STATE (plan missing or inactive).
   */
  router.patch(
    "/organizations/:id/subscription",
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      const body = upsertSubscriptionSchema.parse(req.body);
      sendSuccess(res, await upsertSubscription(req.auth!, id, body, requestMeta(req)));
    }),
  );

  // Brute-force protection for the master password: 10 attempts per 15 minutes per IP.
  const limitImpersonation = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) =>
      sendError(res, {
        statusCode: 429,
        code: "RATE_LIMITED",
        message: "Too many attempts. Try again later.",
      }),
  });

  /**
   * GET /api/v1/platform/insights
   * Response (200): { "success": true, "data": {
   *   "totals": { "organizations": 3, "activeOrganizations": 2, "users": 25, … },
   *   "items": [ { "id": "…", "name": "Acme", "outstandingMinor": 4500000, … } ],
   *   "masterPasswordConfigured": true } }
   */
  router.get(
    "/insights",
    asyncHandler(async (_req, res) => {
      sendSuccess(res, await getPlatformInsights());
    }),
  );

  /**
   * GET /api/v1/platform/organizations/:id/insights
   * Response (200): { metrics, aging, topDebtors[5], admins[], usersByRole{}, recentActivity[12] }
   */
  router.get(
    "/organizations/:id/insights",
    asyncHandler(async (req, res) => {
      sendSuccess(res, await getOrganizationInsights(objectIdSchema.parse(req.params.id)));
    }),
  );

  /**
   * POST /api/v1/platform/organizations/:id/impersonate
   * Body: { "masterPassword": "…" }
   * Response (200): { "success": true, "data": { "accessToken": "eyJ…",
   *                   "expiresAt": "2026-11-29T12:00:00.000Z", "user": {session user of the org_admin} } }
   * Errors: 403 FORBIDDEN (wrong password), 503 FEATURE_DISABLED (MASTER_PASSWORD unset),
   *         422 INVALID_STATE (no active org_admin), 429 RATE_LIMITED.
   */
  router.post(
    "/organizations/:id/impersonate",
    limitImpersonation,
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      const body = z.object({ masterPassword: z.string().min(1).max(256) }).parse(req.body);
      sendSuccess(
        res,
        await impersonateOrganization(req.auth!, id, body.masterPassword, config, requestMeta(req)),
      );
    }),
  );

  /**
   * POST /api/v1/platform/organizations/:id/admins/:userId/password
   * Body: { "temporaryPassword": "Reset#2026" }
   * Response (200): { "success": true, "data": { "reset": true } }
   * Side effects: bumps the admin's tokenVersion and revokes all refresh tokens (signs them out).
   */
  router.post(
    "/organizations/:id/admins/:userId/password",
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      const userId = objectIdSchema.parse(req.params.userId);
      const body = z.object({ temporaryPassword: passwordSchema }).parse(req.body);
      sendSuccess(
        res,
        await resetOrganizationAdminPassword(
          req.auth!,
          id,
          userId,
          body.temporaryPassword,
          requestMeta(req),
        ),
      );
    }),
  );

  /**
   * GET /api/v1/platform/audit-logs?page=1&limit=20
   * Only entries whose actor was a super admin (forced via `actorRole`).
   * Response (200): { "success": true, "data": [ {audit entry}, … ], "meta": { page, limit, total } }
   */
  router.get(
    "/audit-logs",
    asyncHandler(async (req, res) => {
      const query = auditListQuerySchema.parse(req.query);
      const result = await listAudits({ ...query, actorRole: "super_admin" });
      sendSuccess(res, result.items, result.meta);
    }),
  );

  return router;
}
