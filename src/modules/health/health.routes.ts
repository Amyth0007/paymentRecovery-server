/**
 * ============================================================================
 * HEALTH ROUTES  —  mounted at /api/v1/health (public, no auth, no DB query)
 * ============================================================================
 *
 * FLOW
 *   app.ts ─► health.routes.ts ─► isDatabaseConnected() (in-memory flag from database/connection.ts)
 *
 * ENDPOINTS
 *   GET /api/v1/health — anyone (load balancer, keep-alive job, uptime monitors)
 *     200 { "success": true, "data": { "status": "ok", "database": "connected" } }
 *     503 { "success": false, "error": { "code": "SERVICE_UNAVAILABLE",
 *           "message": "Database is not reachable", "details": { "database": "disconnected" } } }
 * ============================================================================
 */
import { Router } from "express";
import { AppError } from "../../common/errors/app-error.js";
import { sendSuccess } from "../../common/utils/api-response.js";

/**
 * Builds the health router. `isDatabaseConnected` is injected so tests can fake it.
 * Kept cheap on purpose: jobs/keep-alive.job.ts calls it every 14 minutes.
 */
export function createHealthRouter(isDatabaseConnected: () => boolean): Router {
  const router = Router();

  router.get("/", (_req, res, next) => {
    try {
      if (!isDatabaseConnected()) {
        throw new AppError("SERVICE_UNAVAILABLE", "Database is not reachable", 503, {
          database: "disconnected",
        });
      }
      sendSuccess(res, { status: "ok", database: "connected" });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
