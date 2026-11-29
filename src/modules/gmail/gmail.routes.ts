/**
 * ============================================================================
 * GMAIL ROUTES  —  connect an org's Gmail account and send customer emails
 * ============================================================================
 *
 * REQUEST FLOW
 *   app.ts (mounted at /api/v1/gmail)
 *     └─► gmail.routes.ts   guards + Zod
 *           └─► gmail.service.ts   OAuth with Google, token encryption, MIME build, Gmail API
 *                 └─► PostgreSQL  gmail_oauth_states, gmail_connections, gmail_emails
 *
 * ENDPOINTS (under /api/v1/gmail)
 *   GET  /oauth/callback   PUBLIC (Google redirects the browser here; identity comes
 *                          from the signed `state`, not a cookie) -> 302 to the web app
 *   ---- everything below: requireAuth, requirePasswordChanged, requireTenant,
 *        requireEnabledModule("gmail") ----
 *   GET  /connection       org_admin, sub_admin, accounts_manager -> connection status
 *   POST /oauth/start      org_admin -> { authorizationUrl } to open in the browser
 *   POST /disconnect       org_admin -> { disconnected: true }
 *   POST /send             org_admin, sub_admin, accounts_manager + "gmail.send"
 *                          -> 201 { id, gmailMessageId, sentAt }
 *
 * CONNECT FLOW (browser <-> API <-> Google)
 *   1. Web app  POST /oauth/start          -> API stores hashed random `state`,
 *                                            returns Google consent URL
 *   2. Browser  opens the URL, admin approves "send email as you"
 *   3. Google   302 -> GET /oauth/callback?code=...&state=...
 *   4. API      verifies state, swaps code for tokens, encrypts refresh token,
 *               upserts gmail_connections
 *   5. API      302 -> <CLIENT_ORIGIN>/settings?gmail=connected
 *               (or ?gmail=error&reason=access_denied if the admin declined)
 * ============================================================================
 */
import { Router } from "express";
import { z } from "zod";
import type { AuthConfig } from "../../common/auth/auth-context.js";
import { AppError } from "../../common/errors/app-error.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import { requireEnabledModule } from "../../common/middleware/module-guards.js";
import {
  createRequireAuth,
  requireActionPermission,
  requirePasswordChanged,
  requireRole,
  requireTenant,
} from "../../common/middleware/auth-guards.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import { objectIdSchema } from "../../common/validators/schemas.js";
import {
  beginGmailAuthorization,
  completeGmailAuthorization,
  disconnectGmail,
  gmailConnectionStatus,
  sendGmail,
} from "./gmail.service.js";

/**
 * POST /send body.
 * Example: { "customerId": "c1…", "invoiceId": "i1…", "recipientEmail": "ap@acme.test",
 *            "subject": "Payment reminder: INV-104", "body": "Dear team,\nINV-104 is overdue." }
 */
const sendEmailSchema = z.object({
  customerId: objectIdSchema,
  invoiceId: objectIdSchema.optional(),
  recipientEmail: z.email().max(254),
  subject: z.string().trim().min(1).max(998),
  body: z.string().trim().min(1).max(100_000),
});

/** Builds the /api/v1/gmail router. The OAuth callback is registered BEFORE the auth guards. */
export function createGmailRouter(config: AuthConfig) {
  const router = Router();
  const requireAuth = createRequireAuth(config);

  /**
   * GET /api/v1/gmail/oauth/callback?code=4/0Ab…&state=Xy9…   (public, called by Google)
   * Success: 302 -> http://localhost:5173/settings?gmail=connected
   * Declined: ?error=access_denied -> 302 -> .../settings?gmail=error&reason=access_denied
   * Missing code/state: 400 INVALID_OAUTH_CALLBACK (JSON error envelope).
   */
  router.get(
    "/oauth/callback",
    asyncHandler(async (req, res) => {
      const origin = process.env.CLIENT_ORIGIN || "http://localhost:5173";
      if (typeof req.query.error === "string") {
        res.redirect(
          `${origin}/settings?gmail=error&reason=${encodeURIComponent(req.query.error)}`,
        );
        return;
      }
      if (typeof req.query.code !== "string" || typeof req.query.state !== "string") {
        throw new AppError(
          "INVALID_OAUTH_CALLBACK",
          "Google authorization response is incomplete",
          400,
        );
      }
      const clientOrigin = await completeGmailAuthorization(req.query.code, req.query.state);
      res.redirect(`${clientOrigin}/settings?gmail=connected`);
    }),
  );

  // All routes registered after this line require a logged-in tenant user.
  router.use(requireAuth, requirePasswordChanged, requireTenant, requireEnabledModule("gmail"));

  /**
   * GET /api/v1/gmail/connection
   * Response 200: { success: true, data: { connected: true, status: "connected",
   *   email: "billing@acme.test", connectedAt: "2026-11-01T…", lastSuccessfulEmailAt: "2026-11-28T…" } }
   */
  router.get(
    "/connection",
    requireRole("org_admin", "sub_admin", "accounts_manager"),
    asyncHandler(async (req, res) => {
      sendSuccess(res, await gmailConnectionStatus(req.auth!.organizationId!));
    }),
  );

  /**
   * POST /api/v1/gmail/oauth/start
   * Response 200: { success: true, data: { authorizationUrl:
   *   "https://accounts.google.com/o/oauth2/v2/auth?client_id=…&state=…" } }
   * Errors: 503 GMAIL_NOT_CONFIGURED when Google env vars are missing.
   */
  router.post(
    "/oauth/start",
    requireRole("org_admin"),
    asyncHandler(async (req, res) => {
      sendSuccess(res, { authorizationUrl: await beginGmailAuthorization(req.auth!) });
    }),
  );

  /**
   * POST /api/v1/gmail/disconnect
   * Revokes the Google token (best effort) and deletes the stored connection.
   * Response 200: { success: true, data: { disconnected: true } }
   */
  router.post(
    "/disconnect",
    requireRole("org_admin"),
    asyncHandler(async (req, res) => {
      await disconnectGmail(req.auth!.organizationId!);
      sendSuccess(res, { disconnected: true });
    }),
  );

  /**
   * POST /api/v1/gmail/send   (body: see sendEmailSchema)
   * Response 201: { success: true, data: { id: "e1…", gmailMessageId: "18c2f…",
   *                 sentAt: "2026-11-29T09:30:00Z" } }
   * Errors: 404 NOT_FOUND (customer / invoice), 409 GMAIL_NOT_CONNECTED,
   *         409 GMAIL_REAUTH_REQUIRED, 502 GMAIL_PROVIDER_ERROR.
   */
  router.post(
    "/send",
    requireRole("org_admin", "sub_admin", "accounts_manager"),
    requireActionPermission("gmail.send"),
    asyncHandler(async (req, res) => {
      const input = sendEmailSchema.parse(req.body);
      sendSuccess(res, await sendGmail(req.auth!, input), undefined, 201);
    }),
  );

  return router;
}
