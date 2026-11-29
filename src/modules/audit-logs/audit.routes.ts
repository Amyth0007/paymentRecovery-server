/**
 * ============================================================================
 * AUDIT LOG ROUTES  —  mounted at /api/v1/audit-logs
 * ============================================================================
 *
 * FLOW
 *   app.ts ─► audit.routes.ts ─► guards ─► auditListQuerySchema ─► audit.service.listAudits ─► audit_logs
 *
 * ENDPOINTS
 *   GET /api/v1/audit-logs — org_admin only (module "settings" enabled) — this org's audit entries, newest first
 *     ?page=1&limit=20&entityType=payment&from=2026-11-01&to=2026-11-30
 *     200 { "success": true,
 *           "data": [ { "id": "…", "organizationId": "a2b4…", "actorId": "6f1c…", "actorRole": "org_admin",
 *                       "action": "payment.recorded", "entityType": "payment", "entityId": "9d0e…",
 *                       "before": null, "after": { "amountMinor": 150000, … }, "reason": null,
 *                       "createdAt": "2026-11-29T10:15:00.000Z" } ],
 *           "meta": { "page": 1, "limit": 20, "total": 1 } }
 *
 * Super admins read platform-wide entries through GET /api/v1/platform/audit-logs instead.
 * ============================================================================
 */
import { Router } from "express";
import type { AuthConfig } from "../../common/auth/auth-context.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import { auditListQuerySchema } from "../../common/validators/schemas.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import { requireEnabledModule } from "../../common/middleware/module-guards.js";
import {
  createRequireAuth,
  requirePasswordChanged,
  requireRole,
  requireTenant,
} from "../../common/middleware/auth-guards.js";
import { listAudits } from "./audit.service.js";

/** Builds the /api/v1/audit-logs router (see header). */
export function createAuditRouter(config: AuthConfig) {
  const router = Router();
  const requireAuth = createRequireAuth(config);
  router.use(
    requireAuth,
    requirePasswordChanged,
    requireTenant,
    requireRole("org_admin"),
    requireEnabledModule("settings"),
  );

  router.get(
    "/",
    asyncHandler(async (req, res) => {
      const query = auditListQuerySchema.parse(req.query);
      // Always scoped to the caller's organization; the client cannot choose another one.
      const result = await listAudits({
        ...query,
        organizationId: req.auth!.organizationId,
      });
      sendSuccess(res, result.items, result.meta);
    }),
  );

  return router;
}
