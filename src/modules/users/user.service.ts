/**
 * ============================================================================
 * USER SERVICE  —  staff accounts of an organization and their permissions
 * ============================================================================
 *
 * WHO CALLS THIS FILE
 *   user.routes.ts       GET/POST/PATCH /api/v1/users      (org_admin manages the team)
 *   auth.service.ts      presentSessionUser()  -> login / refresh / "me" session payload
 *   platform.service.ts  presentSessionUser()  -> impersonation session payload
 *
 * FLOW (example: org admin adds a field agent)
 *   POST /api/v1/users { name, email, role: "field_recovery", temporaryPassword, modulePermissions }
 *     └─► user.routes.ts (zod: createEmployeeSchema)
 *           └─► createEmployee()
 *                 ├─ validate permission mode / modules / actions / data scope (422s)
 *                 ├─ hash password
 *                 ├─ INSERT users                      (unique email -> 409 CONFLICT)
 *                 ├─ recordAudit("user.created")
 *                 └─ presentUser(row) ──► { success: true, data: {user DTO} }
 *
 * PERMISSION MODEL (how much a user may do)
 *   org_admin   full access to everything in the org; permission columns are ignored.
 *   sub_admin   ALWAYS "actions" mode: only the granted modules + action keys.
 *   team member (accounts_manager, field_recovery, employee, guard):
 *       "role" mode    (default) -> fixed defaults of their role
 *       "actions" mode (actionPermissionsConfigured = true) -> governed like a sub_admin
 *   Any user in actions mode may also have:
 *       customRoleId    -> grants come from that custom role instead of their own columns
 *       workforceScope  -> limit to selected departments / office locations
 *   deniedScreens hides individual menu pages (client-side only).
 *
 * USER DTO (presentUser) — never contains passwordHash or tokenVersion
 *   { id: "77ab…", email: "amit@acme.in", name: "Amit Kumar", role: "field_recovery",
 *     status: "active", organizationId: "4f1c…", mustChangePassword: false,
 *     modulePermissions: { recovery: true }, modulePermissionsConfigured: true,
 *     actionPermissions: [], permissionMode: "role", actionPermissionsConfigured: false,
 *     deniedScreens: [], customRoleId: null, customRoleName: null,
 *     workforceScope: { mode: "organization", departmentIds: [], locationIds: [] } }
 * ============================================================================
 */
import {
  isTeamMemberRole,
  type AuthContext,
  type TenantRole,
} from "../../common/auth/auth-context.js";
import { hashPassword } from "../../common/auth/password.js";
import { AppError } from "../../common/errors/app-error.js";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import { isDuplicateKey, isUuid } from "../../common/utils/db.js";
import { db } from "../../database/connection.js";
import {
  customRoles,
  departments,
  officeLocations,
  organizations,
  users,
  type BooleanMap,
  type WorkforceScope,
} from "../../database/schema.js";
import type {
  createEmployeeSchema,
  updateEmployeeSchema,
  userListQuerySchema,
} from "../../common/validators/schemas.js";
import type { z } from "zod";
import { recordAudit, type RequestMeta } from "../audit-logs/audit.service.js";
import { organizationModules } from "../organizations/organization.service.js";
import { isModuleEnabled, MODULES, type ModuleKey } from "../organizations/module-registry.js";
import { revokeAllRefreshTokens } from "../auth/refresh-token.service.js";
import {
  ACTION_PERMISSIONS,
  cleanDeniedScreens,
  ScreenPermissionError,
  type ActionPermissionKey,
} from "./permission-registry.js";
import { effectiveUserAccess } from "./user-access.service.js";
import { getAssignableCustomRole } from "./custom-role.service.js";

type CreateEmployeeInput = z.infer<typeof createEmployeeSchema>;
type UpdateEmployeeInput = z.infer<typeof updateEmployeeSchema>;
type ListQuery = z.infer<typeof userListQuerySchema>;

/** `?sort=` value -> ORDER BY clause for listEmployees. A "-" prefix means descending. */
const userSorts = {
  name: asc(users.name),
  "-name": desc(users.name),
  email: asc(users.email),
  "-email": desc(users.email),
  createdAt: asc(users.createdAt),
  "-createdAt": desc(users.createdAt),
} as const;

type UserRow = typeof users.$inferSelect;

/** The custom role columns presentUser needs (joined from custom_roles). */
type PopulatedCustomRole = {
  id: string;
  name: string;
  modulePermissions: string[];
  actionPermissions: string[];
  deniedScreens?: string[] | null;
  status: string;
};

/** Converts a screen validation failure into the API's 422 error. */
function screensFor(
  deniedScreens: readonly string[] | undefined,
  grantedModules: readonly string[],
) {
  try {
    return cleanDeniedScreens(deniedScreens, grantedModules);
  } catch (error) {
    if (error instanceof ScreenPermissionError)
      throw new AppError("VALIDATION_ERROR", error.message, 422);
    throw error;
  }
}

/** "Whole organization" data scope — the default for everyone not explicitly scoped. */
const DEFAULT_WORKFORCE_SCOPE: WorkforceScope = {
  mode: "organization",
  departmentIds: [],
  locationIds: [],
};

/**
 * Subadmins always, and team members once switched to action-level permissions, are governed like a subadmin.
 *
 * Examples:
 *   usesActionMode("sub_admin", false)       // true
 *   usesActionMode("field_recovery", true)   // true
 *   usesActionMode("field_recovery", false)  // false (role defaults)
 *   usesActionMode("org_admin", true)        // false (admins are never restricted)
 */
function usesActionMode(role: string, actionPermissionsConfigured: boolean | undefined) {
  return role === "sub_admin" || (isTeamMemberRole(role) && actionPermissionsConfigured === true);
}

/** The org's module switches as a Map (see organizationModules), or undefined if not found. */
async function findOrganizationModules(
  organizationId: string,
): Promise<Map<string, boolean> | undefined> {
  if (!isUuid(organizationId)) return undefined;
  const [organization] = await db
    .select({ modules: organizations.modules })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  return organization ? organizationModules(organization.modules) : undefined;
}

/**
 * Guards a "selected" workforce scope against cross-tenant ids: every department and
 * office location id must exist IN THIS ORG. Counts matches with one query per table.
 *
 * Example: scope { departmentIds: ["d1", "d2"], locationIds: [] } but only d1 is ours
 *   // count 1 !== 2 -> 422 "Every scoped department and location must belong to this organization"
 */
async function assertScopeBelongsToOrganization(
  organizationId: string,
  scope: { departmentIds: string[]; locationIds: string[] },
) {
  const [departmentCount, locationCount] = await Promise.all([
    scope.departmentIds.length
      ? db.$count(
          departments,
          and(
            eq(departments.organizationId, organizationId),
            inArray(departments.id, scope.departmentIds),
          ),
        )
      : Promise.resolve(0),
    scope.locationIds.length
      ? db.$count(
          officeLocations,
          and(
            eq(officeLocations.organizationId, organizationId),
            inArray(officeLocations.id, scope.locationIds),
          ),
        )
      : Promise.resolve(0),
  ]);
  if (departmentCount !== scope.departmentIds.length || locationCount !== scope.locationIds.length)
    throw new AppError(
      "VALIDATION_ERROR",
      "Every scoped department and location must belong to this organization",
      422,
    );
}

/**
 * `customRole` reproduces the former `.populate("customRoleId")`: pass `undefined` when the role was not
 * populated, `null` when it was populated but no longer exists, or the role row.
 *
 * Turns a users row into the public user DTO (shape in the file header). When a custom role
 * is supplied, the DTO shows the ROLE's grants (an archived role shows empty grants).
 *
 * Example:
 *   presentUser(row, { id: "c1d2…", name: "Collections desk", status: "active",
 *     modulePermissions: ["payments"], actionPermissions: ["payments.record"], deniedScreens: [] })
 *   // -> { …, modulePermissions: { payments: true }, modulePermissionsConfigured: true,
 *   //      actionPermissions: ["payments.record"], customRoleId: "c1d2…",
 *   //      customRoleName: "Collections desk", … }
 */
export function presentUser(
  user: {
    id: string;
    email: string;
    name: string;
    role: string;
    status: string;
    organizationId?: string | null;
    mustChangePassword: boolean;
    modulePermissions?: BooleanMap | null;
    modulePermissionsConfigured?: boolean;
    actionPermissions?: string[];
    actionPermissionsConfigured?: boolean;
    deniedScreens?: string[];
    workforceScope?: WorkforceScope | null;
    customRoleId?: string | null;
  },
  customRole?: PopulatedCustomRole | null,
) {
  const populatedCustomRole = customRole ?? null;
  const roleModulePermissions =
    populatedCustomRole?.status === "active" ? (populatedCustomRole.modulePermissions ?? []) : [];
  const roleActionPermissions =
    populatedCustomRole?.status === "active" ? (populatedCustomRole.actionPermissions ?? []) : [];
  const customRoleId =
    customRole === undefined
      ? (user.customRoleId ?? null)
      : user.customRoleId && customRole
        ? customRole.id
        : null;
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    status: user.status,
    organizationId: user.organizationId ?? null,
    mustChangePassword: user.mustChangePassword,
    modulePermissions: populatedCustomRole
      ? Object.fromEntries(roleModulePermissions.map((module) => [module, true]))
      : (user.modulePermissions ?? {}),
    modulePermissionsConfigured: populatedCustomRole
      ? true
      : (user.modulePermissionsConfigured ?? false),
    actionPermissions: populatedCustomRole ? roleActionPermissions : (user.actionPermissions ?? []),
    /** "actions": module and action grants are enforced (subadmin model). "role": the role's defaults apply. */
    permissionMode: usesActionMode(user.role, user.actionPermissionsConfigured)
      ? ("actions" as const)
      : ("role" as const),
    actionPermissionsConfigured: usesActionMode(user.role, user.actionPermissionsConfigured),
    deniedScreens: populatedCustomRole
      ? populatedCustomRole.status === "active"
        ? (populatedCustomRole.deniedScreens ?? [])
        : []
      : (user.deniedScreens ?? []),
    customRoleId,
    customRoleName: populatedCustomRole?.name ?? null,
    workforceScope: user.workforceScope
      ? {
          mode: user.workforceScope.mode,
          departmentIds: [...user.workforceScope.departmentIds],
          locationIds: [...user.workforceScope.locationIds],
        }
      : { mode: "organization", departmentIds: [], locationIds: [] },
  };
}

/**
 * The signed-in user's session payload: user DTO + effective grants + a slim org summary.
 * Used after login / refresh / impersonation so the client can build its menu.
 *
 * Steps:
 *   1. Load the user                          -> missing => 401 UNAUTHORIZED
 *   2. In parallel: the user's organization (null for super admin) and, when a
 *      custom role is assigned, the role-resolved grants (effectiveUserAccess)
 *   3. Overlay role grants on the DTO and attach the org summary
 *
 * Example output:
 *   { id: "77ab…", email: "amit@acme.in", role: "field_recovery", …user DTO…,
 *     organization: { id: "4f1c…", publicCode: "Org12", name: "Acme Traders",
 *       legalName: "…", address: "…", status: "active", timezone: "Asia/Kolkata",
 *       showGuides: true, currency: "INR", modules: { reports: true, … }, navOrder: [] } }
 */
export async function presentSessionUser(userId: string) {
  const [user] = isUuid(userId)
    ? await db.select().from(users).where(eq(users.id, userId)).limit(1)
    : [];
  if (!user) {
    throw new AppError("UNAUTHORIZED", "Authentication is required", 401);
  }

  // Both reads depend only on `user`, not on each other, so run them together.
  const [[organization], effectiveAccess] = await Promise.all([
    user.organizationId
      ? db.select().from(organizations).where(eq(organizations.id, user.organizationId)).limit(1)
      : Promise.resolve([]),
    user.customRoleId ? effectiveUserAccess(userId) : Promise.resolve(null),
  ]);

  return {
    ...presentUser(user),
    ...(effectiveAccess
      ? {
          modulePermissions: Object.fromEntries(
            effectiveAccess.modules.map((module) => [module, true]),
          ),
          modulePermissionsConfigured: true,
          actionPermissions: effectiveAccess.actions,
          deniedScreens: effectiveAccess.deniedScreens,
          customRoleName: effectiveAccess.customRoleName,
        }
      : {}),
    organization: organization
      ? {
          id: organization.id,
          publicCode: organization.publicCode,
          name: organization.name,
          legalName: organization.legalName,
          address: organization.address,
          status: organization.status,
          timezone: organization.timezone,
          showGuides: organization.showGuides ?? true,
          currency: organization.currency,
          modules: Object.fromEntries(
            Object.keys(MODULES).map((key) => [
              key,
              isModuleEnabled(organizationModules(organization.modules), key as ModuleKey),
            ]),
          ),
          navOrder: Array.isArray(organization.settings?.navOrder)
            ? organization.settings.navOrder
            : [],
        }
      : null,
  };
}

/**
 * Creates a staff account in the caller's organization.
 *
 * Steps (each failure -> 422 VALIDATION_ERROR unless noted):
 *   1. Load the org's module switches
 *   2. permissionMode only for team members (or "actions" for sub_admin);
 *      "role" mode cannot be combined with actions / custom role / data scope
 *   3. Decide actionMode: sub_admin, or team member who asked for "actions" or
 *      sent actions / custom role / scope
 *   4. Resolve the custom role (404 if not assignable); its grants replace the input's
 *   5. Reject "settings" in actions mode, actions outside granted modules,
 *      modules disabled for the org, and foreign departments/locations in the scope
 *   6. Clean deniedScreens, hash password, INSERT users, audit "user.created"
 *   7. Duplicate email anywhere on the platform -> 409 CONFLICT
 *
 * Example input:
 *   { name: "Amit Kumar", email: "amit@acme.in", role: "field_recovery",
 *     temporaryPassword: "Start#2026", modulePermissions: ["recovery"] }
 * Example output (user DTO):
 *   { id: "77ab…", role: "field_recovery", permissionMode: "role",
 *     modulePermissions: { recovery: true }, modulePermissionsConfigured: true,
 *     actionPermissions: [], customRoleName: null, … }
 */
export async function createEmployee(
  actor: AuthContext,
  organizationId: string,
  input: CreateEmployeeInput,
  meta: RequestMeta,
) {
  try {
    const organizationModuleMap = await findOrganizationModules(organizationId);
    const teamMember = isTeamMemberRole(input.role);
    if (
      input.permissionMode !== undefined &&
      !teamMember &&
      !(input.role === "sub_admin" && input.permissionMode === "actions")
    )
      throw new AppError(
        "VALIDATION_ERROR",
        "Permission mode can only be chosen for team members",
        422,
      );
    if (
      input.permissionMode === "role" &&
      (input.customRoleId || input.actionPermissions?.length || input.workforceScope)
    )
      throw new AppError(
        "VALIDATION_ERROR",
        "Role defaults cannot be combined with action permissions, a custom role or a data scope",
        422,
      );
    // Implicit switch: a team member who is sent actions, a custom role or a scope
    // (without an explicit permissionMode) is moved to action-level permissions.
    const actionMode =
      input.role === "sub_admin" ||
      (teamMember &&
        (input.permissionMode === "actions" ||
          (input.permissionMode === undefined &&
            Boolean(
              input.customRoleId || input.actionPermissions?.length || input.workforceScope,
            ))));
    // A custom role's grants replace whatever modules/actions were sent in the body.
    const customRole =
      actionMode && input.customRoleId
        ? await getAssignableCustomRole(organizationId, input.customRoleId)
        : null;
    const modulePermissions = customRole?.modulePermissions ?? input.modulePermissions ?? [];
    const actionPermissions = customRole?.actionPermissions ?? input.actionPermissions ?? [];
    if (actionMode && modulePermissions.includes("settings"))
      throw new AppError(
        "VALIDATION_ERROR",
        "Only organization administrators can manage organization settings and team access",
        422,
      );
    if (!actionMode && input.actionPermissions?.length)
      throw new AppError(
        "VALIDATION_ERROR",
        "Action permissions need action-level permission mode",
        422,
      );
    if (
      !customRole &&
      input.actionPermissions?.some(
        (key) =>
          !modulePermissions.includes(
            ACTION_PERMISSIONS.find((permission) => permission.key === key)?.module as ModuleKey,
          ),
      )
    )
      throw new AppError(
        "VALIDATION_ERROR",
        "Action permissions require access to their parent module",
        422,
      );
    if (
      input.role !== "org_admin" &&
      modulePermissions.some((key) => !isModuleEnabled(organizationModuleMap, key as ModuleKey))
    )
      throw new AppError(
        "VALIDATION_ERROR",
        "Staff can only be granted screens enabled for this organization",
        422,
      );
    if (input.workforceScope?.mode === "selected") {
      await assertScopeBelongsToOrganization(organizationId, input.workforceScope);
    }
    const deniedScreens =
      input.role === "org_admin"
        ? []
        : customRole
          ? (customRole.deniedScreens ?? [])
          : screensFor(input.deniedScreens, modulePermissions);
    const passwordHash = await hashPassword(input.temporaryPassword);
    const [user] = await db
      .insert(users)
      .values({
        organizationId,
        email: input.email.trim().toLowerCase(),
        name: input.name.trim(),
        passwordHash,
        role: input.role,
        modulePermissions:
          input.role !== "org_admin"
            ? Object.fromEntries(modulePermissions.map((key) => [key, true]))
            : {},
        modulePermissionsConfigured:
          input.role !== "org_admin" &&
          (input.modulePermissions !== undefined || Boolean(customRole)),
        actionPermissions: actionMode ? actionPermissions : [],
        actionPermissionsConfigured: teamMember && actionMode,
        deniedScreens,
        customRoleId: customRole?.id ?? null,
        workforceScope: actionMode
          ? (input.workforceScope ?? DEFAULT_WORKFORCE_SCOPE)
          : DEFAULT_WORKFORCE_SCOPE,
        status: "active",
        mustChangePassword: false,
        tokenVersion: 0,
      })
      .returning();
    if (!user) throw new Error("User insert returned no row");
    await recordAudit({
      actor,
      action: "user.created",
      entityType: "user",
      entityId: user.id,
      organizationId,
      after: {
        email: user.email,
        role: user.role,
        permissionMode: actionMode ? "actions" : "role",
        customRoleId: customRole?.id ?? null,
        customRoleName: customRole?.name ?? null,
        modulePermissions: user.modulePermissions ?? {},
        actionPermissions: user.actionPermissions ?? [],
      },
      meta,
    });
    return { ...presentUser(user), customRoleName: customRole?.name ?? null };
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw new AppError("CONFLICT", "A user with this email already exists", 409);
    }
    throw error;
  }
}

/**
 * Paginated staff list of one organization, each row joined to its custom role
 * (LEFT JOIN, one query — no per-user role lookups).
 *
 * Example:
 *   listEmployees("4f1c…", { page: 1, limit: 20, sort: "name", status: "active" })
 *   // -> { items: [ {user DTO}, … ], meta: { page: 1, limit: 20, total: 7 } }
 */
export async function listEmployees(organizationId: string, query: ListQuery) {
  const where = and(
    eq(users.organizationId, organizationId),
    query.status ? eq(users.status, query.status) : undefined,
  );
  const skip = (query.page - 1) * query.limit;
  const [rows, total] = await Promise.all([
    db
      .select({
        user: users,
        role: {
          id: customRoles.id,
          name: customRoles.name,
          modulePermissions: customRoles.modulePermissions,
          actionPermissions: customRoles.actionPermissions,
          deniedScreens: customRoles.deniedScreens,
          status: customRoles.status,
        },
      })
      .from(users)
      // LEFT JOIN: users without a custom role still appear (role = null).
      .leftJoin(customRoles, eq(customRoles.id, users.customRoleId))
      .where(where)
      .orderBy(userSorts[query.sort], asc(users.id))
      .limit(query.limit)
      .offset(skip),
    db.$count(users, where),
  ]);
  return {
    items: rows.map(({ user, role }) => presentUser(user, role)),
    meta: { page: query.page, limit: query.limit, total },
  };
}

/**
 * Changes a staff account. Every input field is optional; the steps below apply only
 * to the fields that were sent. The user row is copied, mutated in memory, then saved
 * with ONE UPDATE at the end.
 *
 * Steps:
 *   1. Load user in this org                                  -> 404 NOT_FOUND
 *   2. Last-admin guard: demoting/disabling the only active org_admin -> 422 INVALID_STATE
 *   3. Role change resets role-specific grants (see inline comments)
 *   4. permissionMode / implicit switch to action mode for team members
 *   5. In action mode, strip "settings" from module grants
 *   6. workforceScope, customRoleId, modulePermissions, actionPermissions, deniedScreens
 *      each validated (422) and applied
 *   7. temporaryPassword or status "disabled" -> tokenVersion+1 and revoke refresh tokens
 *      (signs the user out everywhere)
 *   8. UPDATE users, audit "user.updated" (audit failure is logged, not thrown)
 *
 * Example input:  { "role": "sub_admin", "modulePermissions": ["payments"],
 *                   "actionPermissions": ["payments.view", "payments.record"] }
 * Example output: user DTO with role "sub_admin", permissionMode "actions",
 *                 actionPermissions ["payments.view", "payments.record"]
 */
export async function updateEmployee(
  actor: AuthContext,
  organizationId: string,
  userId: string,
  input: UpdateEmployeeInput,
  meta: RequestMeta,
) {
  const [found] =
    isUuid(userId) && isUuid(organizationId)
      ? await db
          .select()
          .from(users)
          .where(and(eq(users.id, userId), eq(users.organizationId, organizationId)))
          .limit(1)
      : [];
  if (!found) {
    throw new AppError("NOT_FOUND", "Employee was not found", 404);
  }
  // Mutable working copy; `found` keeps the original values for comparisons.
  const user: UserRow = { ...found };

  const nextRole = input.role ?? user.role;
  const nextStatus = input.status ?? user.status;
  // Never allow the organization to end up with zero active administrators.
  if (
    user.role === "org_admin" &&
    user.status === "active" &&
    (nextRole !== "org_admin" || nextStatus !== "active")
  ) {
    const otherAdmins = await db.$count(
      users,
      and(
        eq(users.organizationId, organizationId),
        eq(users.role, "org_admin"),
        eq(users.status, "active"),
        ne(users.id, user.id),
      ),
    );
    if (otherAdmins === 0) {
      throw new AppError(
        "INVALID_STATE",
        "The organization must keep one active administrator",
        422,
      );
    }
  }

  const before = {
    role: user.role,
    status: user.status,
    workforceScope: user.workforceScope,
    customRoleId: user.customRoleId ?? null,
    modulePermissions: user.modulePermissions ?? {},
    modulePermissionsConfigured: user.modulePermissionsConfigured,
    actionPermissions: user.actionPermissions ?? [],
    actionPermissionsConfigured: user.actionPermissionsConfigured,
    deniedScreens: user.deniedScreens ?? [],
  };
  if (input.role && input.role !== user.role) {
    // A new role starts from its defaults; permissions sent in the same request are applied below.
    // Moving between subadmin and organization admin is the only change that keeps action grants.
    if (input.role !== "sub_admin") {
      user.actionPermissions = [];
      user.customRoleId = null;
      user.workforceScope = DEFAULT_WORKFORCE_SCOPE;
    }
    user.actionPermissionsConfigured = false;
  }
  if (input.role) {
    user.role = input.role;
    if (!user.workforceScope) user.workforceScope = DEFAULT_WORKFORCE_SCOPE;
  }
  if (input.status) {
    user.status = input.status;
  }
  // Org admins have full access, so all fine-grained grants are cleared.
  if (input.role && input.role === "org_admin") {
    user.modulePermissions = {};
    user.modulePermissionsConfigured = false;
    user.deniedScreens = [];
    user.actionPermissions = [];
    user.customRoleId = null;
    user.workforceScope = DEFAULT_WORKFORCE_SCOPE;
  }

  const teamMember = isTeamMemberRole(user.role);
  if (input.permissionMode !== undefined) {
    if (user.role === "org_admin")
      throw new AppError("VALIDATION_ERROR", "Organization administrators have full access", 422);
    if (user.role === "sub_admin" && input.permissionMode === "role")
      throw new AppError("VALIDATION_ERROR", "Subadmins always use action-level permissions", 422);
    if (
      input.permissionMode === "role" &&
      (input.customRoleId ||
        input.actionPermissions !== undefined ||
        input.workforceScope !== undefined)
    )
      throw new AppError(
        "VALIDATION_ERROR",
        "Role defaults cannot be combined with action permissions, a custom role or a data scope",
        422,
      );
    if (teamMember) {
      user.actionPermissionsConfigured = input.permissionMode === "actions";
      if (input.permissionMode === "role") {
        user.actionPermissions = [];
        user.customRoleId = null;
        user.workforceScope = DEFAULT_WORKFORCE_SCOPE;
      }
    }
  } else if (
    teamMember &&
    (input.actionPermissions !== undefined ||
      input.customRoleId ||
      input.workforceScope !== undefined)
  ) {
    // Granting actions, a custom role or a data scope switches a team member to action-level permissions.
    user.actionPermissionsConfigured = true;
  }
  const actionMode = usesActionMode(user.role, user.actionPermissionsConfigured);
  if (actionMode) {
    // Only organization administrators manage workspace settings and team access.
    const { settings: _settings, ...rest } = user.modulePermissions ?? {};
    user.modulePermissions = rest;
  }
  if (input.workforceScope !== undefined) {
    if (!actionMode)
      throw new AppError("VALIDATION_ERROR", "Data scopes need action-level permissions", 422);
    if (input.workforceScope.mode === "selected") {
      await assertScopeBelongsToOrganization(organizationId, input.workforceScope);
    }
    user.workforceScope = {
      mode: input.workforceScope.mode,
      departmentIds: [...input.workforceScope.departmentIds],
      locationIds: [...input.workforceScope.locationIds],
    };
  }
  let customRoleName: string | null = null;
  if (input.customRoleId !== undefined) {
    if (input.customRoleId === null) user.customRoleId = null;
    else {
      if (!actionMode)
        throw new AppError("VALIDATION_ERROR", "Custom roles need action-level permissions", 422);
      const role = await getAssignableCustomRole(organizationId, input.customRoleId);
      user.customRoleId = role.id;
      user.modulePermissions = Object.fromEntries(role.modulePermissions.map((key) => [key, true]));
      user.modulePermissionsConfigured = true;
      user.actionPermissions = role.actionPermissions as ActionPermissionKey[];
      user.deniedScreens = role.deniedScreens ?? [];
      customRoleName = role.name;
    }
  }
  // Hand-editing any grant detaches the user from their custom role.
  if (
    input.modulePermissions !== undefined ||
    input.actionPermissions !== undefined ||
    input.deniedScreens !== undefined
  )
    user.customRoleId = null;
  if (input.modulePermissions !== undefined) {
    const organizationModuleMap = await findOrganizationModules(organizationId);
    if (user.role === "org_admin")
      throw new AppError(
        "VALIDATION_ERROR",
        "Organization administrators have full module access",
        422,
      );
    if (actionMode && input.modulePermissions.includes("settings"))
      throw new AppError(
        "VALIDATION_ERROR",
        "Only organization administrators can manage organization settings and team access",
        422,
      );
    if (input.modulePermissions.some((key) => !isModuleEnabled(organizationModuleMap, key)))
      throw new AppError(
        "VALIDATION_ERROR",
        "Staff can only be granted screens enabled for this organization",
        422,
      );
    user.modulePermissions = Object.fromEntries(input.modulePermissions.map((key) => [key, true]));
    user.modulePermissionsConfigured = true;
    // Drop actions whose module was just revoked.
    const grantedModules = new Set<string>(input.modulePermissions);
    user.actionPermissions = (user.actionPermissions ?? []).filter((key) =>
      grantedModules.has(
        ACTION_PERMISSIONS.find((permission) => permission.key === key)?.module ?? "",
      ),
    );
  }
  if (input.actionPermissions !== undefined) {
    if (!actionMode)
      throw new AppError(
        "VALIDATION_ERROR",
        "Action permissions need action-level permission mode",
        422,
      );
    const grantedModules = new Set<string>(
      input.modulePermissions ?? Object.keys(user.modulePermissions ?? {}),
    );
    if (
      input.actionPermissions.some(
        (key) =>
          !grantedModules.has(
            ACTION_PERMISSIONS.find((permission) => permission.key === key)!.module,
          ),
      )
    )
      throw new AppError(
        "VALIDATION_ERROR",
        "Action permissions require access to their parent module",
        422,
      );
    user.actionPermissions = input.actionPermissions as ActionPermissionKey[];
  }
  if (input.deniedScreens !== undefined && user.role === "org_admin")
    throw new AppError(
      "VALIDATION_ERROR",
      "Organization administrators can open every screen",
      422,
    );
  if (input.deniedScreens !== undefined || input.modulePermissions !== undefined) {
    // Re-validate against the final module grant: hidden screens of revoked modules are dropped.
    const grantedModules = Object.entries(user.modulePermissions ?? {})
      .filter(([, on]) => on)
      .map(([key]) => key);
    user.deniedScreens = screensFor(
      input.deniedScreens ?? user.deniedScreens ?? [],
      grantedModules,
    );
  }
  // tokenVersion+1 invalidates every access token already issued to this user.
  if (input.temporaryPassword) {
    user.passwordHash = await hashPassword(input.temporaryPassword);
    user.mustChangePassword = false;
    user.tokenVersion += 1;
    await revokeAllRefreshTokens(user.id);
  }
  if (input.status === "disabled") {
    user.tokenVersion += 1;
    await revokeAllRefreshTokens(user.id);
  }
  // Only used for the role NAME in the audit/response; a stale role id yields null.
  const accessRole = user.customRoleId
    ? await getAssignableCustomRole(organizationId, user.customRoleId).catch(() => null)
    : null;
  await db
    .update(users)
    .set({
      role: user.role,
      status: user.status,
      workforceScope: user.workforceScope,
      modulePermissions: user.modulePermissions,
      modulePermissionsConfigured: user.modulePermissionsConfigured,
      actionPermissions: user.actionPermissions,
      actionPermissionsConfigured: user.actionPermissionsConfigured,
      deniedScreens: user.deniedScreens,
      customRoleId: user.customRoleId,
      passwordHash: user.passwordHash,
      mustChangePassword: user.mustChangePassword,
      tokenVersion: user.tokenVersion,
    })
    .where(eq(users.id, user.id));
  try {
    await recordAudit({
      actor,
      action: "user.updated",
      entityType: "user",
      entityId: user.id,
      organizationId,
      before,
      after: {
        role: user.role,
        status: user.status,
        customRoleId: user.customRoleId ?? null,
        customRoleName: customRoleName ?? accessRole?.name ?? null,
        modulePermissions: user.modulePermissions ?? {},
        modulePermissionsConfigured: user.modulePermissionsConfigured,
        actionPermissions: user.actionPermissions ?? [],
        actionPermissionsConfigured: user.actionPermissionsConfigured,
        deniedScreens: user.deniedScreens ?? [],
        passwordReset: Boolean(input.temporaryPassword),
      },
      meta,
    });
  } catch (error) {
    // The user update is already committed. An audit store outage must not report
    // the role change as failed after it has taken effect.
    console.error("Could not record user update audit event", {
      userId: user.id,
      organizationId,
      error,
    });
  }
  return { ...presentUser(user), customRoleName: customRoleName ?? accessRole?.name ?? null };
}

/**
 * Type guard: every role except "super_admin" belongs to a tenant.
 * Example: isTenantRole("org_admin") // true;  isTenantRole("super_admin") // false
 */
export function isTenantRole(role: string): role is TenantRole {
  return role !== "super_admin";
}
