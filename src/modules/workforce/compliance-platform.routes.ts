/**
 * ============================================================================
 * PLATFORM COMPLIANCE REVIEW ROUTES  —  mounted at /api/v1/platform/compliance
 * ============================================================================
 *
 * Organisations draft compliance rule sets (PF, ESI, professional tax...) and
 * submit them for legal review (compliance.routes.ts). A platform super admin
 * reviews them here before an org can activate them for payroll.
 *
 * FLOW
 *   app.ts -> compliance-platform.routes.ts -> compliance.service.ts -> PostgreSQL
 *
 * GUARDS (all routes): logged in, password changed, role = super_admin.
 *
 * ENDPOINTS
 *   GET  /api/v1/platform/compliance/pending
 *        super_admin -> every rule set (all orgs) in status "pending_review", oldest first
 *   POST /api/v1/platform/compliance/:organizationId/rules/:id/review
 *        super_admin -> body { decision: "validated" | "rejected", legalReviewReference }
 *                       "validated" -> status validated; "rejected" -> back to draft
 * ============================================================================
 */
import { Router } from "express";
import type { AuthConfig } from "../../common/auth/auth-context.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import {
  createRequireAuth,
  requirePasswordChanged,
  requireRole,
} from "../../common/middleware/auth-guards.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import { objectIdSchema } from "../../common/validators/schemas.js";
import { requestMeta } from "../audit-logs/audit.service.js";
import { listPendingComplianceRules, reviewComplianceRule } from "./compliance.service.js";
import { complianceReviewSchema } from "./workforce.schemas.js";

export function createCompliancePlatformRouter(config: AuthConfig) {
  const router = Router();
  router.use(createRequireAuth(config), requirePasswordChanged, requireRole("super_admin"));
  /**
   * GET /pending
   * Example response data:
   *   [{ id: "rule-1", organization: { id: "org-1", name: "Acme" }, name: "PF Maharashtra",
   *      jurisdiction: "IN", regionCode: "MH", ruleCode: "IN_PF", status: "pending_review", ... }]
   */
  router.get(
    "/pending",
    asyncHandler(async (_req, res) => sendSuccess(res, await listPendingComplianceRules())),
  );
  /**
   * POST /:organizationId/rules/:id/review
   * Steps: validate ids + body -> org must exist (404) -> UPDATE only if still pending_review
   *        (404 otherwise) -> audit "compliance.rule_validated|rejected" -> return new status.
   * Example: body { decision: "validated", legalReviewReference: "LEGAL-2026-114" }
   *   -> { id: "rule-1", status: "validated", reviewedAt: "2026-11-29T10:00:00Z",
   *        legalReviewReference: "LEGAL-2026-114" }
   */
  router.post(
    "/:organizationId/rules/:id/review",
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await reviewComplianceRule(
          req.auth!,
          objectIdSchema.parse(req.params.organizationId),
          objectIdSchema.parse(req.params.id),
          complianceReviewSchema.parse(req.body),
          requestMeta(req),
        ),
      ),
    ),
  );
  return router;
}
