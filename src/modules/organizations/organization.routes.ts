/**
 * ============================================================================
 * ORGANIZATION ROUTES  —  a tenant reads / edits ITS OWN workspace profile
 * ============================================================================
 *
 * Mounted in app.ts at:  /api/v1/organization   (singular: always "my" org)
 *
 * FLOW
 *   app.ts ──► organization.routes.ts ──► organization.service.ts ──► PostgreSQL
 *                (guards + zod parse)       (presentOrganization)      organizations,
 *                                                                      organization_subscriptions,
 *                                                                      subscription_plans, users,
 *                                                                      invoices (usage counts)
 *
 * GUARDS (run for every route below, in this order)
 *   requireAuth                  valid Bearer access token          else 401 UNAUTHORIZED
 *   requirePasswordChanged       no pending temporary password       else 403 PASSWORD_CHANGE_REQUIRED
 *   requireTenant                user belongs to an ACTIVE org       else 403 FORBIDDEN / TENANT_SUSPENDED
 *   requireEnabledModule         "settings" module is on for org     else 403 MODULE_DISABLED
 *   rejectMismatchedOrganization body.organizationId (if sent) must equal the caller's org
 *
 * ENDPOINTS
 *   GET   /api/v1/organization   org_admin, accounts_manager   ->  organization DTO
 *   PATCH /api/v1/organization   org_admin only                ->  updated organization DTO
 *
 * The organization id is never taken from the URL: it always comes from the
 * caller's token (`req.auth.organizationId`), so one tenant cannot read another.
 * ============================================================================
 */
import { Router } from "express";
import type { AuthConfig } from "../../common/auth/auth-context.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import { updateOwnOrganizationSchema } from "../../common/validators/schemas.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import { requireEnabledModule } from "../../common/middleware/module-guards.js";
import {
  createRequireAuth,
  rejectMismatchedOrganization,
  requirePasswordChanged,
  requireRole,
  requireTenant,
} from "../../common/middleware/auth-guards.js";
import { requestMeta } from "../audit-logs/audit.service.js";
import { getOwnOrganization, updateOwnOrganization } from "./organization.service.js";

/**
 * Builds the `/api/v1/organization` router. Called once from app.ts.
 *
 * Example:
 *   app.use("/api/v1/organization", createOrganizationRouter(authConfig));
 */
export function createOrganizationRouter(config: AuthConfig) {
  const router = Router();
  const requireAuth = createRequireAuth(config);

  // Shared guard chain for every route in this file (see header for what each one rejects).
  router.use(
    requireAuth,
    requirePasswordChanged,
    requireTenant,
    requireEnabledModule("settings"),
    rejectMismatchedOrganization,
  );

  /**
   * GET /api/v1/organization
   * Returns the caller's own organization profile, settings, modules, plan and usage.
   *
   * Example response (200):
   *   {
   *     "success": true,
   *     "data": {
   *       "id": "4f1c…", "publicCode": "Org12", "name": "Acme Traders",
   *       "legalName": "Acme Traders Pvt Ltd", "address": "MG Road, Pune",
   *       "gstin": "27AAACA1234A1Z5", "timezone": "Asia/Kolkata", "showGuides": true,
   *       "currency": "INR", "status": "active",
   *       "modules": { "reports": true, "customers": true, "attendance": false, … },
   *       "settings": { "reminderSendHourLocal": 9, "commitmentGraceDays": 0, … },
   *       "subscription": { "id": "…", "status": "active", "startedOn": "2026-01-05",
   *                         "notes": "", "plan": { "id": "…", "code": "pro", "name": "Pro" } },
   *       "usage": { "userCount": 7, "invoiceCount": 312, "storageBytes": 0 },
   *       "createdAt": "2026-01-05T06:30:00.000Z"
   *     }
   *   }
   */
  router.get(
    "/",
    requireRole("org_admin", "accounts_manager"),
    asyncHandler(async (req, res) => {
      sendSuccess(res, await getOwnOrganization(req.auth!.organizationId!));
    }),
  );

  /**
   * PATCH /api/v1/organization
   * Partially updates the caller's organization. Every field is optional.
   *
   * Example request body:
   *   { "name": "Acme Traders", "timezone": "Asia/Kolkata",
   *     "settings": { "reminderSendHourLocal": 10, "navOrder": ["reports", "/invoices"] } }
   *
   * Response (200): the same DTO as GET above, re-read after the update.
   * Errors: 400 VALIDATION_ERROR (zod), 403 FORBIDDEN (not org_admin).
   */
  router.patch(
    "/",
    requireRole("org_admin"),
    asyncHandler(async (req, res) => {
      const body = updateOwnOrganizationSchema.parse(req.body);
      sendSuccess(
        res,
        await updateOwnOrganization(req.auth!, req.auth!.organizationId!, body, requestMeta(req)),
      );
    }),
  );

  return router;
}
