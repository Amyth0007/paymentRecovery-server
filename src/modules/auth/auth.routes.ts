/**
 * ============================================================================
 * AUTH ROUTES  —  mounted at /api/v1/auth
 * ============================================================================
 *
 * FLOW
 *   app.ts ─► auth.routes.ts ─► auth.service.ts ─► refresh-token.service.ts ─► PostgreSQL
 *                                                   (users, refresh_tokens, audit_logs)
 *
 * TOKENS
 *   accessToken  -> returned in JSON; client sends it as `Authorization: Bearer …`
 *   refreshToken -> httpOnly cookie "refresh_token" (path /api/v1/auth), never in JSON
 *
 * ENDPOINTS
 *   POST /api/v1/auth/login            — public, rate limited     — { accessToken, user } + sets cookie
 *   POST /api/v1/auth/refresh          — public (needs cookie)    — { accessToken, user } + rotates cookie
 *   POST /api/v1/auth/logout           — public (cookie optional) — { loggedOut: true } + clears cookie
 *   GET  /api/v1/auth/me               — any signed-in user       — session user profile
 *   POST /api/v1/auth/change-password  — any signed-in user, rate limited — { accessToken, user } + new cookie
 *
 * Note: /me and /change-password deliberately skip requirePasswordChanged, so a
 * user with a temporary password can still load their profile and change it.
 * ============================================================================
 */
import type { CookieOptions, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { Router } from "express";
import type { AuthConfig } from "../../common/auth/auth-context.js";
import { sendError, sendSuccess } from "../../common/utils/api-response.js";
import { changePasswordSchema, loginSchema } from "../../common/validators/schemas.js";
import { requestMeta } from "../audit-logs/audit.service.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import { createRequireAuth } from "../../common/middleware/auth-guards.js";
import { changeOwnPassword, getMe, login, logout, refresh } from "./auth.service.js";

/** Name of the httpOnly cookie that carries the raw refresh token. */
export const REFRESH_COOKIE = "refresh_token";

/**
 * Refresh cookie settings. `path: "/api/v1/auth"` means the browser only sends
 * it to auth endpoints, never to the rest of the API.
 * Example (14 days, production): httpOnly; Secure; SameSite=Lax; Path=/api/v1/auth; Max-Age=1209600
 */
function cookieOptions(config: AuthConfig): CookieOptions {
  return {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: "lax",
    path: "/api/v1/auth",
    maxAge: config.refreshTtlDays * 24 * 60 * 60 * 1000,
  };
}

/** Returns the raw refresh token from the cookie, or undefined. */
function readRefreshCookie(req: Request): string | undefined {
  const cookies = req.cookies as Record<string, unknown> | undefined;
  const value = cookies?.[REFRESH_COOKIE];
  return typeof value === "string" ? value : undefined;
}

function setRefreshCookie(res: Response, token: string, config: AuthConfig) {
  res.cookie(REFRESH_COOKIE, token, cookieOptions(config));
}

/** Builds the /api/v1/auth router (see endpoint list in the file header). */
export function createAuthRouter(config: AuthConfig) {
  const router = Router();
  const requireAuth = createRequireAuth(config);
  // Max `loginRateLimitMax` attempts per IP per 15 minutes (login + change-password).
  const limitLogin = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: config.loginRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      sendError(res, {
        statusCode: 429,
        code: "RATE_LIMITED",
        message: "Too many login attempts. Try again later.",
      });
    },
  });

  /**
   * POST /login
   * Request:  { "email": "riya@acme.in", "password": "Temp@1234" }
   * Response: 200 { "success": true, "data": { "accessToken": "eyJ…",
   *             "user": { "id": "6f1c…", "email": "riya@acme.in", "role": "org_admin",
   *                       "mustChangePassword": false, "organization": { "id": "a2b4…", "name": "Acme", … }, … } } }
   *           + Set-Cookie: refresh_token=…; HttpOnly
   * Errors:   401 UNAUTHORIZED "Invalid email or password", 403 TENANT_SUSPENDED, 429 RATE_LIMITED
   */
  router.post(
    "/login",
    limitLogin,
    asyncHandler(async (req, res) => {
      const body = loginSchema.parse(req.body);
      const session = await login(body, config);
      setRefreshCookie(res, session.refreshToken, config);
      sendSuccess(res, { accessToken: session.accessToken, user: session.user });
    }),
  );

  /**
   * POST /refresh  (no body; reads the refresh_token cookie)
   * Response: same as /login, with a NEW cookie (the old token is now single-use spent).
   * Errors:   401 UNAUTHORIZED when the cookie is missing, expired, revoked or reused.
   */
  router.post(
    "/refresh",
    asyncHandler(async (req, res) => {
      const session = await refresh(readRefreshCookie(req), config);
      setRefreshCookie(res, session.refreshToken, config);
      sendSuccess(res, { accessToken: session.accessToken, user: session.user });
    }),
  );

  /**
   * POST /logout
   * Revokes the cookie's token family and bumps the user's tokenVersion (all
   * access tokens stop working), then clears the cookie.
   * Response: 200 { "success": true, "data": { "loggedOut": true } }  (also when no cookie was sent)
   */
  router.post(
    "/logout",
    asyncHandler(async (req, res) => {
      await logout(readRefreshCookie(req));
      res.clearCookie(REFRESH_COOKIE, cookieOptions(config));
      sendSuccess(res, { loggedOut: true });
    }),
  );

  /**
   * GET /me
   * Response: 200 { "success": true, "data": { "id": "6f1c…", "name": "Riya", "role": "org_admin", … } }
   * While impersonating, data also has "impersonatedBy": { "id", "name", "email" }.
   */
  router.get(
    "/me",
    requireAuth,
    asyncHandler(async (req, res) => {
      sendSuccess(res, await getMe(req.auth!));
    }),
  );

  /**
   * POST /change-password
   * Request:  { "currentPassword": "Temp@1234", "newPassword": "MyNew@Pass9" }
   * Response: 200 { accessToken, user } + new cookie (all other sessions are signed out)
   * Errors:   422 VALIDATION_ERROR "Your current password is incorrect", 403 FORBIDDEN while impersonating
   */
  router.post(
    "/change-password",
    requireAuth,
    limitLogin,
    asyncHandler(async (req, res) => {
      const body = changePasswordSchema.parse(req.body);
      const session = await changeOwnPassword(req.auth!, body, config, requestMeta(req));
      setRefreshCookie(res, session.refreshToken, config);
      sendSuccess(res, { accessToken: session.accessToken, user: session.user });
    }),
  );

  return router;
}
