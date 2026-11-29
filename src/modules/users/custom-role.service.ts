/**
 * ============================================================================
 * CUSTOM ROLE SERVICE  —  reusable named permission bundles per organization
 * ============================================================================
 *
 * A custom role (table `custom_roles`) is a saved set of modules + actions +
 * hidden screens, e.g. "Collections desk". Assigning it to a user
 * (users.customRoleId) makes the user's access follow the role; editing the
 * role changes everyone on it (see user-access.service.ts).
 *
 * FLOW
 *   POST /api/v1/users/roles  { name, modulePermissions, actionPermissions, deniedScreens }
 *     └─► user.routes.ts (zod: customRoleInputSchema)
 *           └─► saveCustomRole()
 *                 ├─ validateRole()       business rules (422 on failure)
 *                 ├─ cleanDeniedScreens() screens must belong to granted modules
 *                 ├─ INSERT / UPDATE custom_roles   (unique (organization_id, name) -> 409)
 *                 └─ recordAudit("user.custom_role_created" | "…_updated")
 *
 * ROLE DTO (roleView)
 *   { id: "c1d2…", name: "Collections desk", description: "Calls + payments",
 *     modulePermissions: ["customers", "payments"],
 *     actionPermissions: ["customers.view", "payments.view", "payments.record"],
 *     deniedScreens: [], status: "active", createdAt: Date, updatedAt: Date }
 * ============================================================================
 */
import type { AuthContext } from "../../common/auth/auth-context.js";
import { AppError } from "../../common/errors/app-error.js";
import { and, asc, eq } from "drizzle-orm";
import { isDuplicateKey, isUuid } from "../../common/utils/db.js";
import { db } from "../../database/connection.js";
import { customRoles, organizations, users } from "../../database/schema.js";
import type { customRoleInputSchema } from "../../common/validators/schemas.js";
import type { z } from "zod";
import { recordAudit, type RequestMeta } from "../audit-logs/audit.service.js";
import { isModuleEnabled, type ModuleKey } from "../organizations/module-registry.js";
import { organizationModules } from "../organizations/organization.service.js";
import {
  ACTION_PERMISSIONS,
  cleanDeniedScreens,
  ScreenPermissionError,
} from "./permission-registry.js";

type RoleInput = z.infer<typeof customRoleInputSchema>;
type CustomRoleRow = typeof customRoles.$inferSelect;

/** Maps a DB row to the role DTO returned by the API (shape in the file header). */
function roleView(role: CustomRoleRow) {
  return {
    id: role.id,
    name: role.name,
    description: role.description,
    modulePermissions: role.modulePermissions,
    actionPermissions: role.actionPermissions,
    deniedScreens: role.deniedScreens ?? [],
    status: role.status,
    createdAt: role.createdAt,
    updatedAt: role.updatedAt,
  };
}

/**
 * Business rules for a role, checked in this order (first failure -> 422 VALIDATION_ERROR):
 *   1. "settings" can never be in a custom role (team admin stays org_admin-only)
 *   2. every module must be enabled for the organization
 *   3. every action must belong to one of the selected modules
 *   4. every selected module must have at least one action
 *
 * Example that fails rule 4:
 *   { modulePermissions: ["customers", "payments"], actionPermissions: ["customers.view"] }
 *   // -> 422 "Choose at least one action for the payments module"
 */
async function validateRole(organizationId: string, input: RoleInput) {
  if (input.modulePermissions.includes("settings"))
    throw new AppError(
      "VALIDATION_ERROR",
      "Custom roles cannot manage organization settings or team access",
      422,
    );
  const [organization] = isUuid(organizationId)
    ? await db
        .select({ modules: organizations.modules })
        .from(organizations)
        .where(eq(organizations.id, organizationId))
        .limit(1)
    : [];
  const modules = organization ? organizationModules(organization.modules) : undefined;
  if (input.modulePermissions.some((module) => !isModuleEnabled(modules, module)))
    throw new AppError(
      "VALIDATION_ERROR",
      "Custom roles can only use modules enabled for this organization",
      422,
    );
  const moduleSet = new Set(input.modulePermissions);
  if (
    input.actionPermissions.some(
      (key) =>
        !moduleSet.has(
          ACTION_PERMISSIONS.find((permission) => permission.key === key)?.module as ModuleKey,
        ),
    )
  )
    throw new AppError(
      "VALIDATION_ERROR",
      "Every action must belong to an enabled module selected for this role",
      422,
    );
  for (const module of input.modulePermissions)
    if (
      !input.actionPermissions.some(
        (key) => ACTION_PERMISSIONS.find((permission) => permission.key === key)?.module === module,
      )
    )
      throw new AppError(
        "VALIDATION_ERROR",
        `Choose at least one action for the ${module} module`,
        422,
      );
}

/** WHERE clause: this role id, in this org, and not archived. Keeps every query tenant-scoped. */
function activeRoleWhere(organizationId: string, roleId: string) {
  return and(
    eq(customRoles.id, roleId),
    eq(customRoles.organizationId, organizationId),
    eq(customRoles.status, "active"),
  );
}

/** One active role of this org, or null (also null for non-UUID ids, avoiding a Postgres cast error). */
async function findActiveRole(
  organizationId: string,
  roleId: string,
): Promise<CustomRoleRow | null> {
  if (!isUuid(roleId) || !isUuid(organizationId)) return null;
  const [role] = await db
    .select()
    .from(customRoles)
    .where(activeRoleWhere(organizationId, roleId))
    .limit(1);
  return role ?? null;
}

/**
 * Active roles of an organization, sorted by name.
 * Example: listCustomRoles("4f1c…") // -> [ {role DTO "Collections desk"}, {role DTO "Field team"} ]
 */
export async function listCustomRoles(organizationId: string) {
  return (
    await db
      .select()
      .from(customRoles)
      .where(and(eq(customRoles.organizationId, organizationId), eq(customRoles.status, "active")))
      .orderBy(asc(customRoles.name))
  ).map(roleView);
}

/**
 * Returns the custom role row (`id` instead of the former `_id`), for assigning to a user.
 * Throws 404 NOT_FOUND when the role is missing, archived or belongs to another org.
 *
 * Example: await getAssignableCustomRole("4f1c…", "c1d2…") // -> raw custom_roles row
 */
export async function getAssignableCustomRole(
  organizationId: string,
  roleId: string,
): Promise<CustomRoleRow> {
  const role = await findActiveRole(organizationId, roleId);
  if (!role)
    throw new AppError("NOT_FOUND", "Active custom role was not found in this organization", 404);
  return role;
}

/**
 * Creates (`id` undefined) or updates (`id` given) a custom role.
 *
 * Steps:
 *   1. validateRole()                      -> 422 on a rule violation
 *   2. cleanDeniedScreens()                -> 422 if every screen of a module is hidden
 *   3. Load the previous version (update only) for the audit "before"
 *   4. INSERT or UPDATE … RETURNING        -> 409 CONFLICT on duplicate name,
 *                                             404 if the role to update is missing/archived
 *   5. Audit, return the role DTO
 *
 * Example (create):
 *   saveCustomRole(actor, "4f1c…", { name: "Collections desk ", description: "",
 *     modulePermissions: ["payments"], actionPermissions: ["payments.view", "payments.record"],
 *     deniedScreens: [] }, undefined, meta)
 *   // -> { id: "c1d2…", name: "Collections desk", modulePermissions: ["payments"], … }
 */
export async function saveCustomRole(
  actor: AuthContext,
  organizationId: string,
  input: RoleInput,
  id: string | undefined,
  meta: RequestMeta,
) {
  await validateRole(organizationId, input);
  let deniedScreens: string[];
  try {
    deniedScreens = cleanDeniedScreens(input.deniedScreens, input.modulePermissions);
  } catch (error) {
    if (error instanceof ScreenPermissionError)
      throw new AppError("VALIDATION_ERROR", error.message, 422);
    throw error;
  }
  const previous = id ? await findActiveRole(organizationId, id) : null;
  const values = {
    name: input.name.trim(),
    description: (input.description ?? "").trim(),
    modulePermissions: input.modulePermissions,
    actionPermissions: input.actionPermissions,
    deniedScreens,
  };
  let role: CustomRoleRow | null;
  try {
    if (id) {
      role = isUuid(id)
        ? ((
            await db
              .update(customRoles)
              .set({ ...values, updatedBy: actor.userId })
              .where(activeRoleWhere(organizationId, id))
              .returning()
          )[0] ?? null)
        : null;
    } else {
      [role] = await db
        .insert(customRoles)
        .values({ ...values, organizationId, createdBy: actor.userId, updatedBy: actor.userId })
        .returning();
      role ??= null;
    }
  } catch (error) {
    if (isDuplicateKey(error))
      throw new AppError("CONFLICT", "A custom role with this name already exists", 409);
    throw error;
  }
  if (!role) throw new AppError("NOT_FOUND", "Active custom role was not found", 404);
  await recordAudit({
    actor,
    action: id ? "user.custom_role_updated" : "user.custom_role_created",
    entityType: "custom_role",
    entityId: role.id,
    organizationId,
    ...(previous ? { before: roleView(previous) } : {}),
    after: roleView(role),
    meta,
  });
  return roleView(role);
}

/**
 * Soft-deletes a role (status -> "archived"). Rows are kept for audit history.
 *
 * Steps:
 *   1. 409 CONFLICT if ANY user in the org still has this role (reassign them first)
 *   2. UPDATE … SET status = 'archived' RETURNING  -> 404 if not found / already archived
 *   3. Audit "user.custom_role_archived"
 *
 * Example: archiveCustomRole(actor, "4f1c…", "c1d2…", meta) // -> { id: "c1d2…", status: "archived" }
 */
export async function archiveCustomRole(
  actor: AuthContext,
  organizationId: string,
  id: string,
  meta: RequestMeta,
) {
  if (!isUuid(id)) throw new AppError("NOT_FOUND", "Active custom role was not found", 404);
  const inUse = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.organizationId, organizationId), eq(users.customRoleId, id)))
    .limit(1);
  if (inUse.length > 0)
    throw new AppError("CONFLICT", "Reassign everyone using this role before archiving it", 409);
  const [role] = await db
    .update(customRoles)
    .set({ status: "archived", updatedBy: actor.userId })
    .where(activeRoleWhere(organizationId, id))
    .returning();
  if (!role) throw new AppError("NOT_FOUND", "Active custom role was not found", 404);
  await recordAudit({
    actor,
    action: "user.custom_role_archived",
    entityType: "custom_role",
    entityId: id,
    organizationId,
    after: { status: role.status, name: role.name },
    meta,
  });
  return { id, status: role.status };
}
