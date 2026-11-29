/**
 * ============================================================================
 * USER ROUTES  —  team management inside one organization (staff + custom roles)
 * ============================================================================
 *
 * Mounted in app.ts at:  /api/v1/users
 *
 * FLOW
 *   app.ts ──► user.routes.ts ──┬─► user.service.ts         (staff accounts)
 *                               └─► custom-role.service.ts  (reusable permission bundles)
 *                                        └─► PostgreSQL: users, custom_roles, organizations,
 *                                            departments, office_locations, refresh_tokens, audit_logs
 *
 * GUARDS (every route, in order)
 *   requireAuth -> requirePasswordChanged -> requireTenant (org active)
 *   -> requireRole("org_admin") -> requireEnabledModule("settings") -> rejectMismatchedOrganization
 *   So ONLY organization admins can manage the team. The org is always the caller's own
 *   (`req.auth.organizationId`), never taken from the URL or body.
 *
 * ENDPOINTS  (all: org_admin)
 *   GET    /api/v1/users/roles        list active custom roles            -> role[]
 *   POST   /api/v1/users/roles        create a custom role                -> role (201)
 *   PATCH  /api/v1/users/roles/:id    replace a custom role's grants      -> role
 *   DELETE /api/v1/users/roles/:id    archive (soft-delete) a custom role -> { id, status: "archived" }
 *   GET    /api/v1/users?page&limit&sort&status   paginated staff list    -> user[] + meta
 *   POST   /api/v1/users              create a staff account              -> user (201)
 *   PATCH  /api/v1/users/:id          change role/status/permissions/password -> user
 *
 * The "/roles" routes are registered BEFORE "/:id" so "roles" is never parsed as a user id.
 * ============================================================================
 */
import { Router } from "express";
import type { AuthConfig } from "../../common/auth/auth-context.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import {
  createEmployeeSchema,
  objectIdSchema,
  updateEmployeeSchema,
  userListQuerySchema,
  customRoleInputSchema,
} from "../../common/validators/schemas.js";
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
import { createEmployee, listEmployees, updateEmployee } from "./user.service.js";
import { archiveCustomRole, listCustomRoles, saveCustomRole } from "./custom-role.service.js";

/** Builds the `/api/v1/users` router. Called once from app.ts. */
export function createUserRouter(config: AuthConfig) {
  const router = Router();
  const requireAuth = createRequireAuth(config);

  // Shared guard chain (see header). Team management is org_admin only.
  router.use(
    requireAuth,
    requirePasswordChanged,
    requireTenant,
    requireRole("org_admin"),
    requireEnabledModule("settings"),
    rejectMismatchedOrganization,
  );

  /**
   * GET /api/v1/users/roles
   * Response (200): { "success": true, "data": [ { "id": "…", "name": "Collections desk",
   *   "description": "", "modulePermissions": ["customers", "payments"],
   *   "actionPermissions": ["customers.view", "payments.record"], "deniedScreens": [],
   *   "status": "active", "createdAt": "…", "updatedAt": "…" } ] }
   */
  router.get(
    "/roles",
    asyncHandler(async (req, res) =>
      sendSuccess(res, await listCustomRoles(req.auth!.organizationId!)),
    ),
  );

  /**
   * POST /api/v1/users/roles
   * Body: { "name": "Collections desk", "modulePermissions": ["customers", "payments"],
   *         "actionPermissions": ["customers.view", "payments.record"] }
   * Response (201): the saved role (shape as in GET /roles).
   * Errors: 422 VALIDATION_ERROR (bad module/action combo), 409 CONFLICT (name taken).
   */
  router.post(
    "/roles",
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await saveCustomRole(
          req.auth!,
          req.auth!.organizationId!,
          customRoleInputSchema.parse(req.body),
          undefined,
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );

  /**
   * PATCH /api/v1/users/roles/:id
   * Body: the full role (same as POST). Response (200): the updated role.
   * Errors: 404 NOT_FOUND (missing or archived), 409 CONFLICT, 422 VALIDATION_ERROR.
   */
  router.patch(
    "/roles/:id",
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await saveCustomRole(
          req.auth!,
          req.auth!.organizationId!,
          customRoleInputSchema.parse(req.body),
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );

  /**
   * DELETE /api/v1/users/roles/:id
   * Response (200): { "success": true, "data": { "id": "…", "status": "archived" } }
   * Errors: 409 CONFLICT while any user still has this role, 404 NOT_FOUND.
   */
  router.delete(
    "/roles/:id",
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await archiveCustomRole(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );

  /**
   * GET /api/v1/users?page=1&limit=20&sort=name&status=active
   * Response (200):
   *   { "success": true,
   *     "data": [ { "id": "…", "email": "amit@acme.in", "name": "Amit", "role": "field_recovery",
   *                 "status": "active", "permissionMode": "role", … } ],
   *     "meta": { "page": 1, "limit": 20, "total": 7 } }
   */
  router.get(
    "/",
    asyncHandler(async (req, res) => {
      const query = userListQuerySchema.parse(req.query);
      const result = await listEmployees(req.auth!.organizationId!, query);
      sendSuccess(res, result.items, result.meta);
    }),
  );

  /**
   * POST /api/v1/users
   * Body: { "name": "Amit Kumar", "email": "amit@acme.in", "role": "field_recovery",
   *         "temporaryPassword": "Start#2026", "modulePermissions": ["recovery"] }
   * Response (201): the user DTO (see presentUser in user.service.ts).
   * Errors: 409 CONFLICT (email exists anywhere on the platform), 422 VALIDATION_ERROR.
   */
  router.post(
    "/",
    asyncHandler(async (req, res) => {
      const body = createEmployeeSchema.parse(req.body);
      const user = await createEmployee(
        req.auth!,
        req.auth!.organizationId!,
        body,
        requestMeta(req),
      );
      sendSuccess(res, user, undefined, 201);
    }),
  );

  /**
   * PATCH /api/v1/users/:id
   * Body (all optional): { "role", "status", "temporaryPassword", "modulePermissions",
   *   "actionPermissions", "deniedScreens", "customRoleId", "workforceScope", "permissionMode" }
   * Example: { "status": "disabled" }  -> user DTO with status "disabled" (and signed out)
   * Errors: 404 NOT_FOUND, 422 INVALID_STATE (would leave no active org_admin), 422 VALIDATION_ERROR.
   */
  router.patch(
    "/:id",
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      const body = updateEmployeeSchema.parse(req.body);
      sendSuccess(
        res,
        await updateEmployee(req.auth!, req.auth!.organizationId!, id, body, requestMeta(req)),
      );
    }),
  );

  return router;
}
