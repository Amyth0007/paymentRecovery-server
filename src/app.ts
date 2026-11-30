/**
 * ============================================================================
 * EXPRESS APP FACTORY  —  every HTTP request passes through this file
 * ============================================================================
 *
 * RESPONSIBILITY
 *   Builds the Express app: global middleware (security headers, CORS, cookies,
 *   JSON body, request logging), then mounts one router per feature module
 *   under /api/v1, then the 404 and error handlers. It does NOT listen on a
 *   port (server.ts does) so tests can drive it with supertest.
 *
 * WHERE IT SITS
 *   server.ts ──► createApp() ──► app.use("/api/v1/<module>", <module>.routes.ts)
 *                                    └─► guards ─► zod schema ─► <module>.service.ts ─► PostgreSQL
 *
 * ORDER OF MIDDLEWARE (top to bottom = order a request sees them)
 *   helmet ─► cors ─► cookieParser ─► express.json ─► pino-http (X-Request-Id)
 *     ─► /api/v1/* routers ─► notFoundHandler (404) ─► error handler
 *
 * See docs/ARCHITECTURE.md for the full API map and request lifecycle.
 * ============================================================================
 */
import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { pinoHttp } from "pino-http";
import type { AuthConfig } from "./common/auth/auth-context.js";
import { createErrorHandler } from "./common/errors/error-handler.js";
import { notFoundHandler } from "./common/middleware/not-found.js";
import type { Logger } from "./config/logger.js";
import { createAuditRouter } from "./modules/audit-logs/audit.routes.js";
import { createAuthRouter } from "./modules/auth/auth.routes.js";
import { createCommitmentRouter } from "./modules/commitments/commitment.routes.js";
import { createCustomerRouter } from "./modules/customers/customer.routes.js";
import { createFilesRouter } from "./modules/files/files.routes.js";
import { createHealthRouter } from "./modules/health/health.routes.js";
import { createInvoiceRouter } from "./modules/invoices/invoice.routes.js";
import { createOrganizationRouter } from "./modules/organizations/organization.routes.js";
import { createPlatformRouter } from "./modules/organizations/platform.routes.js";
import { createPaymentRouter } from "./modules/payments/payment.routes.js";
import { createRecoveryRouter } from "./modules/recovery/recovery.routes.js";
import { createReportsRouter } from "./modules/reports/reports.routes.js";
import { createUserRouter } from "./modules/users/user.routes.js";
import { createGmailRouter } from "./modules/gmail/gmail.routes.js";
import { createAttendanceRouter } from "./modules/attendance/attendance.routes.js";
import { createWorkforceRouter } from "./modules/workforce/workforce.routes.js";
import { createPayrollRouter } from "./modules/workforce/payroll.routes.js";
import { createOvertimeRouter } from "./modules/workforce/overtime.routes.js";
import { createSelfPayrollRouter } from "./modules/workforce/self-payroll.routes.js";
import { createLeaveRouter } from "./modules/workforce/leave.routes.js";
import { createWorkforceReportsRouter } from "./modules/workforce/workforce-reports.routes.js";
import { createComplianceRouter } from "./modules/workforce/compliance.routes.js";
import { createCompliancePlatformRouter } from "./modules/workforce/compliance-platform.routes.js";
import "./types/express.js";
import { createVisitorRouter } from "./modules/visitors/visitor.routes.js";
import { createJobWorkRouter } from "./modules/job-work/job-work.routes.js";

/**
 * Things the app needs from the outside world. Injected (instead of imported) so
 * tests can pass a fake logger / fake DB status.
 *
 * Example:
 *   {
 *     logger,
 *     isDatabaseConnected: () => true,
 *     authConfig: { accessSecret: "…32+ chars…", accessTtlSeconds: 900, refreshTtlDays: 14,
 *                   cookieSecure: false, loginRateLimitMax: 10 },
 *   }
 */
/** Health-check paths: logged only when they fail. Example: "/", "/api/v1/health" */
const QUIET_PATHS = new Set(["/", "/api/v1/health", "/api/v1/health/"]);

/**
 * Path without query string, e.g. "/api/v1/payments?page=2" -> "/api/v1/payments".
 * Uses originalUrl because Express shortens req.url inside mounted routers.
 */
function requestPath(req: IncomingMessage): string {
  const url = (req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? "/";
  const queryStart = url.indexOf("?");
  return queryStart === -1 ? url : url.slice(0, queryStart);
}

export type AppDependencies = {
  logger: Logger;
  isDatabaseConnected: () => boolean;
  authConfig: AuthConfig;
};

/**
 * Creates the configured Express app (not yet listening).
 *
 * Steps:
 *   1. Global middleware: security headers, CORS, cookies, JSON body (max 1 MB), request logs.
 *   2. Mount every module router under /api/v1/<name>.
 *   3. 404 handler for unknown routes, then the central error handler.
 *
 * Example:
 *   const app = createApp({ logger, isDatabaseConnected, authConfig });
 *   app.listen(4000);
 *   // GET /api/v1/health  ->  200 { "success": true, "data": { "status": "ok", "database": "connected" } }
 *   // GET /api/v1/nope    ->  404 { "success": false, "error": { "code": "NOT_FOUND", "message": "Route not found" } }
 */
export function createApp(dependencies: AppDependencies) {
  const app = express();

  /* ---------------------------- Global middleware ---------------------------- */

  // Don't advertise "Express" in response headers.
  app.disable("x-powered-by");
  app.use(helmet());

  // `origin: true` reflects the caller's Origin and `credentials: true` lets the
  // browser send the httpOnly refresh cookie on /api/v1/auth/refresh.
  app.use(
    cors({
      origin: true,
      credentials: true,
      allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key", "X-Request-Id"],
      exposedHeaders: ["X-Request-Id"],
    }),
  );
  // Fills req.cookies (used for the "refresh_token" cookie).
  app.use(cookieParser());
  // Fills req.body from JSON. Example body: { "email": "a@b.com", "password": "secret123" }
  app.use(express.json({ limit: "1mb" }));

  // One JSON log line per request. Each request gets an id (reused from an
  // X-Request-Id header already set on the response, otherwise a new UUID)
  // which is echoed back in the X-Request-Id response header for tracing.
  app.use(
    pinoHttp({
      logger: dependencies.logger,
      genReqId: (_req, res) => {
        const existing = res.getHeader("X-Request-Id");
        if (typeof existing === "string" && existing.length > 0) {
          return existing;
        }
        const requestId = randomUUID();
        res.setHeader("X-Request-Id", requestId);
        return requestId;
      },

      // One short line per request instead of every header:
      //   {"level":"info","time":"…","reqId":"b3cc…","msg":"GET /api/v1/payments 200 12ms"}
      serializers: {
        req: () => undefined,
        res: () => undefined,
      },
      customProps: (req) => ({ reqId: req.id }),
      customSuccessMessage: (req, res, responseTime) =>
        `${req.method} ${requestPath(req)} ${res.statusCode} ${Math.round(responseTime)}ms`,
      customErrorMessage: (req, res, error) =>
        `${req.method} ${requestPath(req)} ${res.statusCode} ${error.message}`,

      // info for normal requests, warn for 4xx, error for 5xx.
      // Health checks (Render probe on "/", keep-alive ping) are not logged unless they fail.
      customLogLevel: (req, res, error) => {
        if (error || res.statusCode >= 500) {
          return "error";
        }
        if (QUIET_PATHS.has(requestPath(req)) && res.statusCode < 400) {
          return "silent";
        }
        if (res.statusCode >= 400) {
          return "warn";
        }
        return "info";
      },
    }),
  );

  /* ------------------------------ Root probe ------------------------------ */
  // Render / uptime checkers call "GET /". Answer 200 instead of a 404 log line.
  app.get("/", (_req, res) => {
    res.json({ status: "ok" });
  });

  /* ------------------------------ Module routers ------------------------------ */
  // Each router applies its own guard chain (see common/middleware/auth-guards.ts).
  // Public (no login): /health, /auth/login|refresh|logout, /gmail/oauth/callback, /visitors/public/*.

  app.use("/api/v1/health", createHealthRouter(dependencies.isDatabaseConnected));
  app.use("/api/v1/auth", createAuthRouter(dependencies.authConfig));
  app.use("/api/v1/platform", createPlatformRouter(dependencies.authConfig));
  app.use("/api/v1/organization", createOrganizationRouter(dependencies.authConfig));
  app.use("/api/v1/users", createUserRouter(dependencies.authConfig));
  app.use("/api/v1/audit-logs", createAuditRouter(dependencies.authConfig));
  app.use("/api/v1/files", createFilesRouter(dependencies.authConfig));
  app.use("/api/v1/customers", createCustomerRouter(dependencies.authConfig));
  app.use("/api/v1/invoices", createInvoiceRouter(dependencies.authConfig));
  app.use("/api/v1/payments", createPaymentRouter(dependencies.authConfig));
  app.use("/api/v1/recovery-assignments", createRecoveryRouter(dependencies.authConfig));
  app.use("/api/v1/commitments", createCommitmentRouter(dependencies.authConfig));
  app.use("/api/v1/reports", createReportsRouter(dependencies.authConfig));
  app.use("/api/v1/gmail", createGmailRouter(dependencies.authConfig));
  app.use("/api/v1/attendance", createAttendanceRouter(dependencies.authConfig));
  app.use("/api/v1/workforce", createWorkforceRouter(dependencies.authConfig));
  app.use("/api/v1/payroll", createPayrollRouter(dependencies.authConfig));
  app.use("/api/v1/overtime", createOvertimeRouter(dependencies.authConfig));
  app.use("/api/v1/my-payroll", createSelfPayrollRouter(dependencies.authConfig));
  app.use("/api/v1/leave", createLeaveRouter(dependencies.authConfig));
  app.use("/api/v1/visitors", createVisitorRouter(dependencies.authConfig));
  app.use("/api/v1/job-work", createJobWorkRouter(dependencies.authConfig));
  app.use("/api/v1/workforce-reports", createWorkforceReportsRouter(dependencies.authConfig));
  app.use("/api/v1/compliance", createComplianceRouter(dependencies.authConfig));
  app.use("/api/v1/platform/compliance", createCompliancePlatformRouter(dependencies.authConfig));
  /* ------------------------- Fallbacks (must be last) ------------------------- */

  // No router matched -> 404 NOT_FOUND envelope.
  app.use(notFoundHandler);
  // Any thrown error (AppError, ZodError, unknown) -> { success: false, error: {...} }.
  app.use(createErrorHandler(dependencies.logger));

  return app;
}
