/**
 * ============================================================================
 * MODULE GUARDS  —  "is this feature switched on for the organization / user?"
 * ============================================================================
 *
 * Two layers:
 *   1. Organization level: organizations.modules JSON, e.g. { "payroll": false }.
 *      Missing keys fall back to MODULES[key].defaultEnabled (module-registry.ts).
 *      A super admin toggles these via PATCH /api/v1/platform/organizations/:id/modules/:moduleId.
 *   2. User level: non-admins must also have the module in their effective grants.
 *
 * FLOW
 *   router.use(..., requireEnabledModule("payments"), ...)
 *     └─► assertModuleAccess ─► assertModuleEnabled (org) ─► effectiveUserAccess (user)
 *   Failure -> 403 { code: "MODULE_DISABLED", … } or 403 FORBIDDEN
 * ============================================================================
 */
import type { RequestHandler } from "express";
import { AppError } from "../errors/app-error.js";
import { asyncHandler } from "./async-handler.js";
import { eq } from "drizzle-orm";
import { db } from "../../database/connection.js";
import { organizations } from "../../database/schema.js";
import { isUuid } from "../utils/db.js";
import { organizationModules } from "../../modules/organizations/organization.service.js";
import { effectiveUserAccess } from "../../modules/users/user-access.service.js";
import { usesActionPermissions, type AuthContext } from "../auth/auth-context.js";
import { isModuleEnabled, type ModuleKey } from "../../modules/organizations/module-registry.js";

/**
 * Throws unless the module is enabled for the organization.
 *
 * Example:
 *   organizations.modules = { "payroll": false }
 *   await assertModuleEnabled(orgId, "payroll")
 *   // throws 403 { code: "MODULE_DISABLED", message: "This module is not enabled for your organization" }
 */
export async function assertModuleEnabled(
  organizationId: string,
  moduleKey: ModuleKey,
): Promise<void> {
  const [organization] = isUuid(organizationId)
    ? await db
        .select({ modules: organizations.modules })
        .from(organizations)
        .where(eq(organizations.id, organizationId))
        .limit(1)
    : [];
  if (!organization || !isModuleEnabled(organizationModules(organization.modules), moduleKey)) {
    throw new AppError("MODULE_DISABLED", "This module is not enabled for your organization", 403);
  }
}

/**
 * Organization check + (for non-admins) per-user module grant check.
 * Also callable from services that need the same rule outside a route.
 *
 * Example:
 *   employee whose grants do not include "reports"
 *   -> 403 { code: "MODULE_DISABLED", message: "Your administrator has not granted access to this screen" }
 *   action-scoped sub admin with "reports" module but no "reports.*" action
 *   -> 403 { code: "FORBIDDEN", message: "Your administrator has not granted access to this module's actions" }
 */
export async function assertModuleAccess(
  organizationId: string,
  moduleKey: ModuleKey,
  actor?: AuthContext,
): Promise<void> {
  await assertModuleEnabled(organizationId, moduleKey);
  // Guards only have attendance station routes; those routes have their own role checks.
  // Allow the attendance module gate so the employee picker and punch station work for guard accounts.
  if (actor?.role === "guard" && moduleKey === "attendance") return;
  if (actor && actor.role !== "org_admin" && actor.role !== "super_admin") {
    const access = await effectiveUserAccess(actor.userId);
    if (!access?.modules.includes(moduleKey)) {
      throw new AppError(
        "MODULE_DISABLED",
        "Your administrator has not granted access to this screen",
        403,
      );
    }
    if (
      usesActionPermissions(actor) &&
      !access.actions.some((permission) => permission.startsWith(`${moduleKey}.`))
    ) {
      throw new AppError(
        "FORBIDDEN",
        "Your administrator has not granted access to this module's actions",
        403,
      );
    }
  }
}

/**
 * Self-service gate: only checks that the ORGANIZATION has the module switched on.
 *
 * Every staff account may always work with its OWN records (clock in/out, own attendance history,
 * own leave, own overtime, own payslips) – that is part of being an employee, not a permission an
 * administrator hands out. Per-user module and action grants only decide MANAGEMENT access
 * (other people's records, approvals, configuration). Services behind these routes must therefore
 * restrict data to the caller (see e.g. listOwnPayrollRuns, listOwnOvertime).
 *
 * Example:
 *   router.get("/mine", requireSelfServiceModule("overtime"), handler)
 *   field executive, overtime on for the org, no overtime grant -> passes
 *   overtime switched off for the org                           -> 403 MODULE_DISABLED
 *   platform super admin (no organization)                      -> 403 FORBIDDEN
 */
export function requireSelfServiceModule(moduleKey: ModuleKey): RequestHandler {
  return asyncHandler(async (req, _res, next) => {
    const organizationId = req.auth?.organizationId;
    if (!organizationId || req.auth?.role === "super_admin") {
      throw new AppError("FORBIDDEN", "Organization access is required", 403);
    }
    await assertModuleEnabled(organizationId, moduleKey);
    next();
  });
}

/**
 * Route middleware form of assertModuleAccess for the caller's own organization.
 *
 * Example:
 *   router.use(requireAuth, requireTenant, requireEnabledModule("invoices"))
 */
export function requireEnabledModule(moduleKey: ModuleKey): RequestHandler {
  return asyncHandler(async (req, _res, next) => {
    const organizationId = req.auth?.organizationId;
    if (!organizationId) throw new AppError("FORBIDDEN", "Organization access is required", 403);
    await assertModuleAccess(organizationId, moduleKey, req.auth);
    next();
  });
}
