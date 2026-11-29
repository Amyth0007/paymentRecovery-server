/**
 * ============================================================================
 * USER ACCESS SERVICE  —  "what is this user actually allowed to open?"
 * ============================================================================
 *
 * A user's grants can come from TWO places:
 *   a) a custom role  (users.customRoleId -> custom_roles row)   — wins when set
 *   b) the user's own columns (modulePermissions, actionPermissions, deniedScreens)
 * This file resolves both into ONE flat answer.
 *
 * WHO CALLS IT
 *   module-guards.ts (assertModuleAccess)  on requests to module routes, for non-admins
 *   auth-guards.ts   (action permission checks)
 *   user.service.ts  (presentSessionUser)  to build the session user payload
 *   attendance.service.ts, files.routes.ts (feature-specific access checks)
 *
 * FLOW
 *   SELECT users WHERE id = $userId
 *     ├─ has customRoleId ─► SELECT custom_roles (same org, status active)
 *     │                         ├─ found     ─► role's grants
 *     │                         └─ archived/missing ─► NO access (empty lists)
 *     └─ no custom role   ─► user's own grants
 * ============================================================================
 */
import { and, eq } from "drizzle-orm";
import { db } from "../../database/connection.js";
import { customRoles, users } from "../../database/schema.js";
import { isUuid } from "../../common/utils/db.js";

/**
 * Flattened grants. Example:
 *   { modules: ["customers", "payments"], actions: ["customers.view", "payments.record"],
 *     deniedScreens: [], customRoleName: "Collections desk" }
 */
export type EffectiveUserAccess = {
  modules: string[];
  actions: string[];
  deniedScreens: string[];
  customRoleName: string | null;
};

/**
 * Resolves the effective module / action / screen grants for one user.
 * Returns null when the id is not a UUID or the user does not exist.
 *
 * Example (user with own grants { customers: true, invoices: false }):
 *   await effectiveUserAccess("77ab…")
 *   // -> { modules: ["customers"], actions: [], deniedScreens: [], customRoleName: null }
 */
export async function effectiveUserAccess(userId: string): Promise<EffectiveUserAccess | null> {
  if (!isUuid(userId)) return null;
  const [user] = await db
    .select({
      organizationId: users.organizationId,
      modulePermissions: users.modulePermissions,
      modulePermissionsConfigured: users.modulePermissionsConfigured,
      actionPermissions: users.actionPermissions,
      deniedScreens: users.deniedScreens,
      customRoleId: users.customRoleId,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) return null;
  if (user.customRoleId && user.organizationId) {
    const [role] = await db
      .select({
        name: customRoles.name,
        modulePermissions: customRoles.modulePermissions,
        actionPermissions: customRoles.actionPermissions,
        deniedScreens: customRoles.deniedScreens,
      })
      .from(customRoles)
      .where(
        and(
          eq(customRoles.id, user.customRoleId),
          eq(customRoles.organizationId, user.organizationId),
          eq(customRoles.status, "active"),
        ),
      )
      .limit(1);
    // Fail closed: an assigned role that was archived (or moved org) grants nothing,
    // rather than silently falling back to the user's older personal grants.
    if (!role) return { modules: [], actions: [], deniedScreens: [], customRoleName: null };
    return {
      modules: role.modulePermissions,
      actions: role.actionPermissions,
      deniedScreens: role.deniedScreens ?? [],
      customRoleName: role.name,
    };
  }
  // No custom role: modulePermissions is a JSON map { module: boolean }; keep the true ones.
  return {
    modules: Object.entries(user.modulePermissions ?? {})
      .filter(([, enabled]) => enabled)
      .map(([key]) => key),
    actions: user.actionPermissions ?? [],
    deniedScreens: user.deniedScreens ?? [],
    customRoleName: null,
  };
}
