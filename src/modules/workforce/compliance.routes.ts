/**
 * ============================================================================
 * COMPLIANCE RULE ROUTES (organisation side)  —  mounted at /api/v1/compliance
 * ============================================================================
 *
 * Organisations record statutory rules (minimum wage, PF, ESI, professional
 * tax, ...) with parameters and legal sources. A rule only becomes usable after
 * platform legal review (compliance-platform.routes.ts).
 *
 * FLOW
 *   app.ts -> compliance.routes.ts -> compliance.service.ts -> PostgreSQL
 *
 * RULE LIFECYCLE
 *   POST /rules -> draft --submit--> pending_review --(super admin)--> validated --activate--> active
 *                                         └──── rejected by super admin ────► draft
 *
 * GUARDS (all routes): logged in, password changed, tenant, "compliance" module
 * enabled, org id matches token, role org_admin | sub_admin.
 *
 * ENDPOINTS                         PERMISSION
 *   GET  /rules                      compliance.view
 *   POST /rules                      compliance.manage (201)
 *   POST /rules/:id/submit           compliance.manage
 *   POST /rules/:id/activate         org_admin only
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
import { requestMeta } from "../audit-logs/audit.service.js";
import {
  activateComplianceRule,
  createComplianceRule,
  listComplianceRules,
  submitComplianceRule,
} from "./compliance.service.js";
import { complianceRuleSchema } from "./workforce.schemas.js";

export function createComplianceRouter(config: AuthConfig) {
  const router = Router();
  router.use(
    createRequireAuth(config),
    requirePasswordChanged,
    requireTenant,
    requireEnabledModule("compliance"),
    rejectMismatchedOrganization,
    requireRole("org_admin", "sub_admin"),
  );
  /**
   * GET /rules -> the org's rule sets, e.g. [{ id: "rule-1", name: "EPF 2026", ruleCode: "provident_fund",
   *   parameters: [{ code: "employee_rate", value: 12, unit: "percent" }], status: "draft", version: 1, ... }]
   */
  router.get(
    "/rules",
    requireActionPermission("compliance.view"),
    asyncHandler(async (req, res) =>
      sendSuccess(res, await listComplianceRules(req.auth!.organizationId!)),
    ),
  );
  /**
   * POST /rules  body complianceRuleSchema (see workforce.schemas.ts) -> created rule in "draft" (201)
   */
  router.post(
    "/rules",
    requireActionPermission("compliance.manage"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await createComplianceRule(
          req.auth!,
          req.auth!.organizationId!,
          complianceRuleSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );
  /**
   * POST /rules/:id/submit -> draft -> pending_review (appears in the platform review queue)
   */
  router.post(
    "/rules/:id/submit",
    requireActionPermission("compliance.manage"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await submitComplianceRule(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * POST /rules/:id/activate  (org_admin only) -> validated -> active
   */
  router.post(
    "/rules/:id/activate",
    requireRole("org_admin"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await activateComplianceRule(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );
  return router;
}
