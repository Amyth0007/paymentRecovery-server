/**
 * ============================================================================
 * AUTH GUARDS  —  the middleware chain that decides "may this caller do this?"
 * ============================================================================
 *
 * A typical tenant router applies them in this order:
 *
 *   router.use(
 *     requireAuth,                    // 401 unless a valid Bearer JWT + active user  -> sets req.auth
 *     requirePasswordChanged,         // 403 PASSWORD_CHANGE_REQUIRED on a temp password
 *     requireTenant,                  // 403 unless the user's organization is active/not cancelled
 *     requireEnabledModule("payments"),  // (module-guards.ts) 403 MODULE_DISABLED
 *     rejectMismatchedOrganization,   // 403 if body.organizationId != caller's org (and audits it)
 *   );
 *   router.post("/", requireRole(...), requireActionPermission("payments.record"), handler);
 *
 * Each guard either calls next() or throws/next(AppError) -> error-handler.ts.
 * ============================================================================
 */
import type { RequestHandler } from "express";
import { AppError } from "../errors/app-error.js";
import {
  isTeamMemberRole,
  usesActionPermissions,
  type AuthConfig,
  type Role,
} from "../auth/auth-context.js";
import {
  ACTIONS_NOT_IMPLYING_VIEW,
  type ActionPermissionKey,
} from "../../modules/users/permission-registry.js";
import { readAccessToken } from "../auth/tokens.js";
import { asyncHandler } from "./async-handler.js";
import { eq } from "drizzle-orm";
import { db } from "../../database/connection.js";
import { users } from "../../database/schema.js";
import { isUuid } from "../utils/db.js";
import { effectiveUserAccess } from "../../modules/users/user-access.service.js";
import { assertTenantAccessible } from "../../modules/organizations/organization.service.js";
import { recordAudit, requestMeta } from "../../modules/audit-logs/audit.service.js";

/**
 * Builds the `requireAuth` middleware.
 *
 * Steps:
 *   1. Read `Authorization: Bearer <jwt>`; verify signature + expiry.
 *   2. Load the user row; it must exist, be "active" and have the same tokenVersion
 *      as the token (bumping tokenVersion = instant logout of every access token).
 *   3. If the token is an impersonation token, re-check the super admin the same way.
 *   4. Put the caller on `req.auth`.
 *
 * Example:
 *   GET /api/v1/auth/me   Authorization: Bearer eyJ…
 *   -> req.auth = { userId: "6f1c…", role: "org_admin", organizationId: "a2b4…",
 *                   tokenVersion: 3, mustChangePassword: false, actionScoped: false }
 *   Missing / expired / revoked token -> 401 { code: "UNAUTHORIZED", message: "Authentication is required" }
 */
export function createRequireAuth(config: AuthConfig): RequestHandler {
  return asyncHandler(async (req, _res, next) => {
    const header = req.header("authorization");
    if (!header?.startsWith("Bearer ")) {
      throw new AppError("UNAUTHORIZED", "Authentication is required", 401);
    }

    let claims;
    try {
      claims = readAccessToken(header.slice("Bearer ".length).trim(), config);
    } catch {
      throw new AppError("UNAUTHORIZED", "Authentication is required", 401);
    }

    // The JWT alone is not trusted: the user may have been disabled or signed out since it was issued.
    const [user] = isUuid(claims.sub)
      ? await db.select().from(users).where(eq(users.id, claims.sub)).limit(1)
      : [];
    if (!user || user.status !== "active" || user.tokenVersion !== claims.tokenVersion) {
      throw new AppError("UNAUTHORIZED", "Authentication is required", 401);
    }

    // Impersonation: the super admin behind the token must still be active and not signed out.
    let impersonatorId: string | undefined;
    if (claims.impersonatorId) {
      const [impersonator] = isUuid(claims.impersonatorId)
        ? await db
            .select({
              id: users.id,
              role: users.role,
              status: users.status,
              tokenVersion: users.tokenVersion,
            })
            .from(users)
            .where(eq(users.id, claims.impersonatorId))
            .limit(1)
        : [];
      if (
        !impersonator ||
        impersonator.role !== "super_admin" ||
        impersonator.status !== "active" ||
        impersonator.tokenVersion !== claims.impersonatorTokenVersion
      ) {
        throw new AppError("UNAUTHORIZED", "Authentication is required", 401);
      }
      impersonatorId = impersonator.id;
    }

    // Sub admins always, team members only once an admin switched them to action-level permissions.
    const actionScoped =
      user.role === "sub_admin" ||
      (isTeamMemberRole(user.role) && user.actionPermissionsConfigured);
    req.auth = {
      userId: user.id,
      role: user.role as Role,
      organizationId: user.organizationId ?? null,
      tokenVersion: user.tokenVersion,
      // A platform admin acting in the organization is never blocked by the admin's pending password change.
      mustChangePassword: impersonatorId ? false : user.mustChangePassword,
      impersonatorId,
      actionScoped,
      workforceScope:
        actionScoped && user.workforceScope
          ? {
              mode: user.workforceScope.mode,
              departmentIds: [...user.workforceScope.departmentIds],
              locationIds: [...user.workforceScope.locationIds],
            }
          : undefined,
    };
    next();
  });
}

/**
 * Blocks users who still have a temporary password (set by an admin) from
 * everything except /auth/me and /auth/change-password.
 *
 * Example:
 *   req.auth.mustChangePassword === true
 *   -> 403 { code: "PASSWORD_CHANGE_REQUIRED", message: "Change the temporary password before continuing" }
 */
export const requirePasswordChanged: RequestHandler = (req, _res, next) => {
  if (req.auth?.mustChangePassword) {
    next(
      new AppError(
        "PASSWORD_CHANGE_REQUIRED",
        "Change the temporary password before continuing",
        403,
      ),
    );
    return;
  }
  next();
};

/**
 * Requires the caller to belong to an organization that is usable right now.
 * Super admins (organizationId = null) are rejected here.
 *
 * Example:
 *   org.status = "suspended"         -> 403 TENANT_SUSPENDED "This organization is not active"
 *   subscription.status = "cancelled" -> 403 TENANT_SUSPENDED
 *   super admin                       -> 403 FORBIDDEN "Organization access is required"
 */
export const requireTenant: RequestHandler = asyncHandler(async (req, _res, next) => {
  const organizationId = req.auth?.organizationId;
  if (!req.auth || !organizationId) {
    throw new AppError("FORBIDDEN", "Organization access is required", 403);
  }
  await assertTenantAccessible(organizationId);
  next();
});

/**
 * Allows only the listed roles. A team member with action-level permissions is
 * treated like a sub admin when "sub_admin" is in the list.
 *
 * Example:
 *   requireRole("org_admin", "sub_admin", "accounts_manager")
 *   role "employee" (no action grants) -> 403 { code: "FORBIDDEN", message: "You do not have access to this action" }
 *   role "employee" with actionScoped   -> passes (requireActionPermission then decides)
 */
export function requireRole(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    // A team member with action-level permissions can use subadmin routes; each of those routes
    // checks the specific action permission, so the grant – not the role – decides what they can do.
    const allowedByActionGrant =
      Boolean(req.auth) && roles.includes("sub_admin") && usesActionPermissions(req.auth!);
    if (!req.auth || (!roles.includes(req.auth.role) && !allowedByActionGrant)) {
      next(new AppError("FORBIDDEN", "You do not have access to this action", 403));
      return;
    }
    next();
  };
}

/**
 * Requires one specific action permission (e.g. "payments.record").
 * Shorthand for requireAnyActionPermission(permission).
 */
export function requireActionPermission(permission: ActionPermissionKey): RequestHandler {
  return requireAnyActionPermission(permission);
}

/**
 * Passes when the caller holds at least one of the given action permissions.
 *
 * Steps:
 *   1. org_admin / super_admin: always pass.
 *   2. Users on role defaults (not action-scoped): pass — requireRole already decided.
 *   3. Otherwise load their effective grants (direct grants or custom role) and check.
 *      A "<module>.view" permission is also satisfied by any other "<module>.*" grant, except the
 *      narrow duties in ACTIONS_NOT_IMPLYING_VIEW (e.g. leave.request does not reveal everyone's leave).
 *
 * Example:
 *   requireActionPermission("customers.archive")
 *   sub_admin with actions ["customers.view"]
 *   -> 403 { code: "FORBIDDEN", message: "Your administrator has not granted permission for this action" }
 *
 *   requireActionPermission("customers.view")
 *   sub_admin with actions ["customers.create"] -> passes (create implies view)
 */
export function requireAnyActionPermission(...permissions: ActionPermissionKey[]): RequestHandler {
  return asyncHandler(async (req, _res, next) => {
    if (!req.auth) throw new AppError("UNAUTHORIZED", "Authentication is required", 401);
    if (req.auth.role === "org_admin" || req.auth.role === "super_admin") {
      next();
      return;
    }
    if (!usesActionPermissions(req.auth)) {
      next();
      return;
    }
    // PERF NOTE: requireEnabledModule (module-guards.ts) also calls effectiveUserAccess for the same
    // user on the same request. Caching the result on `req` would save one lookup per request.
    const access = await effectiveUserAccess(req.auth.userId);
    const hasPermission =
      access?.actions.some((grant) => permissions.includes(grant as ActionPermissionKey)) ?? false;
    const grantsModuleView = permissions.some(
      (permission) =>
        permission.endsWith(".view") &&
        Boolean(
          access?.actions.some(
            (grant) =>
              grant.startsWith(`${permission.slice(0, -5)}.`) &&
              grant !== permission &&
              !ACTIONS_NOT_IMPLYING_VIEW.has(grant),
          ),
        ),
    );
    if (!hasPermission && !grantsModuleView) {
      throw new AppError(
        "FORBIDDEN",
        "Your administrator has not granted permission for this action",
        403,
      );
    }
    next();
  });
}

/**
 * Defence against cross-tenant writes: if the body contains an `organizationId`
 * it must equal the caller's own organization. A mismatch is audited as
 * "cross_tenant_rejected" before the 403.
 *
 * Example:
 *   POST /api/v1/customers  { "organizationId": "<other org>", "displayName": "Acme" }
 *   -> audit row { action: "cross_tenant_rejected", entityType: "organization", entityId: "<other org>" }
 *   -> 403 { code: "FORBIDDEN", message: "Organization id does not match the signed-in user" }
 *   Body without organizationId (or null) -> passes untouched.
 */
export const rejectMismatchedOrganization: RequestHandler = asyncHandler(
  async (req, _res, next) => {
    const body: unknown = req.body;
    if (!body || typeof body !== "object" || !("organizationId" in body)) {
      next();
      return;
    }
    const supplied = body.organizationId;
    if (supplied == null) {
      next();
      return;
    }
    const actual = req.auth?.organizationId ?? null;
    if (typeof supplied === "string" && supplied === actual) {
      next();
      return;
    }
    if (req.auth) {
      await recordAudit({
        actor: req.auth,
        action: "cross_tenant_rejected",
        entityType: "organization",
        entityId: typeof supplied === "string" ? supplied : "invalid",
        organizationId: actual,
        meta: requestMeta(req),
      });
    }
    throw new AppError("FORBIDDEN", "Organization id does not match the signed-in user", 403);
  },
);
