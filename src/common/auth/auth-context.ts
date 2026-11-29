/**
 * ============================================================================
 * AUTH CONTEXT  —  roles and the "who is calling" object (req.auth)
 * ============================================================================
 *
 * RESPONSIBILITY
 *   Defines the role list, the AuthContext that requireAuth puts on `req.auth`,
 *   and the AuthConfig (JWT secret, token lifetimes) passed from server.ts.
 *
 * WHERE IT SITS
 *   Authorization: Bearer <jwt>
 *     └─► auth-guards.ts createRequireAuth()  builds  req.auth: AuthContext
 *           └─► requireRole / requireActionPermission / services read req.auth
 *
 * ROLES
 *   super_admin       platform owner, no organization (organizationId = null)
 *   org_admin         full access inside one organization
 *   sub_admin         admin limited by module + action grants
 *   accounts_manager, field_recovery, employee, guard   team members
 * ============================================================================
 */

/** Every role a user row can have. */
export const ROLES = [
  "super_admin",
  "org_admin",
  "sub_admin",
  "accounts_manager",
  "field_recovery",
  "employee",
  "guard",
] as const;

export type Role = (typeof ROLES)[number];

/** Roles that belong to an organization (everything except super_admin). */
export const TENANT_ROLES = [
  "org_admin",
  "sub_admin",
  "accounts_manager",
  "field_recovery",
  "employee",
  "guard",
] as const;

export type TenantRole = (typeof TENANT_ROLES)[number];

/** Team member roles. They follow role defaults until an administrator gives them action-level permissions. */
export const TEAM_MEMBER_ROLES = [
  "accounts_manager",
  "field_recovery",
  "employee",
  "guard",
] as const;

/**
 * True for the four team member roles.
 *
 * Example:
 *   isTeamMemberRole("employee")  // true
 *   isTeamMemberRole("org_admin") // false
 */
export function isTeamMemberRole(role: string): boolean {
  return (TEAM_MEMBER_ROLES as readonly string[]).includes(role);
}

/**
 * The signed-in caller, attached to `req.auth` by requireAuth.
 *
 * Example:
 *   {
 *     userId: "6f1c…-…", role: "accounts_manager",
 *     organizationId: "a2b4…-…", tokenVersion: 3, mustChangePassword: false,
 *     actionScoped: true,
 *     workforceScope: { mode: "selected", departmentIds: ["d1…"], locationIds: [] },
 *   }
 */
export type AuthContext = {
  userId: string;
  role: Role;
  organizationId: string | null;
  tokenVersion: number;
  mustChangePassword: boolean;
  /**
   * True when module and action grants are enforced for this user, like for a subadmin: always for
   * subadmins, and for team members an administrator switched to action-level permissions.
   */
  actionScoped?: boolean;
  workforceScope?: {
    mode: "organization" | "selected";
    departmentIds: string[];
    locationIds: string[];
  };
  /** Platform super admin acting inside this organization (see platform impersonation). */
  impersonatorId?: string;
};

/**
 * Auth settings built from env vars in server.ts and passed to every router.
 *
 * Example:
 *   { accessSecret: "…", accessTtlSeconds: 900, refreshTtlDays: 14, cookieSecure: true, loginRateLimitMax: 10 }
 */
export type AuthConfig = {
  accessSecret: string;
  accessTtlSeconds: number;
  refreshTtlDays: number;
  cookieSecure: boolean;
  loginRateLimitMax: number;
};

/**
 * Whether action-level permissions (and the workforce data scope) apply to this signed-in user.
 *
 * Example:
 *   usesActionPermissions({ role: "sub_admin" })                       // true
 *   usesActionPermissions({ role: "employee", actionScoped: true })    // true
 *   usesActionPermissions({ role: "employee" })                        // false (role defaults)
 *   usesActionPermissions({ role: "org_admin", actionScoped: true })   // false (admins bypass)
 */
export function usesActionPermissions(actor: Pick<AuthContext, "role" | "actionScoped">): boolean {
  return (
    actor.role === "sub_admin" || (actor.actionScoped === true && isTeamMemberRole(actor.role))
  );
}
