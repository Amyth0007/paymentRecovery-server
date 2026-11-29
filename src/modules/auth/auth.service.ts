/**
 * ============================================================================
 * AUTH SERVICE  —  login, refresh, logout, profile, password change, bootstrap
 * ============================================================================
 *
 * FLOW
 *   auth.routes.ts ─► auth.service.ts ─► refresh-token.service.ts (tokens, hashing)
 *                                    ─► users.service presentSessionUser (profile DTO)
 *                                    ─► organization.service assertTenantAccessible
 *                                    ─► PostgreSQL: users, refresh_tokens, audit_logs
 *
 * Also used by server.ts at startup: migrateLegacyRoles() and ensureSuperAdmin().
 * ============================================================================
 */
import type { AuthConfig, AuthContext, Role } from "../../common/auth/auth-context.js";
import { AppError } from "../../common/errors/app-error.js";
import type { changePasswordSchema, loginSchema } from "../../common/validators/schemas.js";
import { recordAudit, type RequestMeta } from "../audit-logs/audit.service.js";
import type { z } from "zod";
import { assertTenantAccessible } from "../organizations/organization.service.js";
import { presentSessionUser } from "../users/user.service.js";
import { eq, sql } from "drizzle-orm";
import { db } from "../../database/connection.js";
import { users } from "../../database/schema.js";
import {
  accessTokenFor,
  hashNewPassword,
  issueRefreshToken,
  logoutByRefreshToken,
  passwordMatches,
  revokeAllRefreshTokens,
  rotateRefreshToken,
} from "./refresh-token.service.js";

type LoginInput = z.infer<typeof loginSchema>;

// Same error for "no such email" and "wrong password" so attackers cannot probe which emails exist.
const invalidCredentials = new AppError("UNAUTHORIZED", "Invalid email or password", 401);

/**
 * Creates a full session for a user: new refresh token row + access JWT + profile.
 * Pass `familyId` to continue an existing refresh-token family.
 *
 * Example result:
 *   { accessToken: "eyJ…", refreshToken: "q3V…(raw, goes to cookie)", user: { id: "6f1c…", role: "org_admin", … } }
 */
async function sessionFor(
  user: {
    id: string;
    role: Role | string;
    organizationId?: string | null;
    tokenVersion: number;
  },
  config: AuthConfig,
  familyId?: string,
) {
  // Independent work on the shared pool: insert the refresh token, sign the JWT and load the profile together.
  const [refresh, accessToken, profile] = await Promise.all([
    issueRefreshToken(user.id, config, familyId),
    accessTokenFor(user, config),
    presentSessionUser(user.id),
  ]);
  return { accessToken, refreshToken: refresh.raw, user: profile };
}

/**
 * Email + password login.
 *
 * Steps:
 *   1. Find the user by lowercased email.
 *   2. Verify the argon2 hash; user must be "active".
 *   3. Tenant users: the organization must be active and its subscription not cancelled.
 *   4. Stamp lastLoginAt, then create a session (sessionFor).
 *
 * Example:
 *   await login({ email: "riya@acme.in", password: "Temp@1234" }, config)
 *   // { accessToken: "eyJ…", refreshToken: "q3V…", user: { id: "6f1c…", role: "org_admin", … } }
 *   // wrong password -> throws AppError 401 UNAUTHORIZED "Invalid email or password"
 */
export async function login(input: LoginInput, config: AuthConfig) {
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.email, input.email.trim().toLowerCase()))
    .limit(1);
  if (!user) {
    throw invalidCredentials;
  }
  const matches = await passwordMatches(user.passwordHash, input.password);
  if (!matches || user.status !== "active") {
    throw invalidCredentials;
  }
  if (user.organizationId) {
    await assertTenantAccessible(user.organizationId);
  }
  user.lastLoginAt = new Date();
  await db.update(users).set({ lastLoginAt: user.lastLoginAt }).where(eq(users.id, user.id));
  return sessionFor(user, config);
}

/**
 * Exchanges a refresh cookie for a new access token + rotated refresh token.
 *
 * Steps:
 *   1. rotateRefreshToken: atomically spend the old token, issue the next one in the same family.
 *   2. Re-check the organization is still accessible.
 *   3. Sign a new access JWT and load the profile.
 *
 * Example:
 *   await refresh("q3V…", config)
 *   // { accessToken: "eyJ…(new)", refreshToken: "Zx9…(new raw)", user: {…} }
 *   await refresh(undefined, config) // throws 401 UNAUTHORIZED
 */
export async function refresh(rawToken: string | undefined, config: AuthConfig) {
  if (!rawToken) {
    throw new AppError("UNAUTHORIZED", "Authentication is required", 401);
  }
  const rotated = await rotateRefreshToken(rawToken, config);
  if (rotated.user.organizationId) {
    await assertTenantAccessible(rotated.user.organizationId);
  }
  const accessToken = await accessTokenFor(rotated.user, config);
  const profile = await presentSessionUser(rotated.user.id);
  return { accessToken, refreshToken: rotated.refreshToken, user: profile };
}

/**
 * Signs the cookie's owner out everywhere: revokes the token family and bumps tokenVersion.
 * Silent no-op when there is no cookie or the token is unknown.
 */
export async function logout(rawToken: string | undefined) {
  await logoutByRefreshToken(rawToken ?? null);
}

/**
 * Profile of the signed-in user (GET /auth/me).
 *
 * Example (impersonating):
 *   await getMe({ userId: "<org admin>", impersonatorId: "<super admin>", … })
 *   // { id: "<org admin>", role: "org_admin", …, mustChangePassword: false,
 *   //   impersonatedBy: { id: "<super admin>", name: "Platform Admin", email: "admin@example.com" } }
 */
export async function getMe(actor: AuthContext) {
  const profile = await presentSessionUser(actor.userId);
  if (!actor.impersonatorId) return profile;
  const [platformAdmin] = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(eq(users.id, actor.impersonatorId))
    .limit(1);
  return {
    ...profile,
    mustChangePassword: false,
    impersonatedBy: platformAdmin ?? {
      id: actor.impersonatorId,
      name: "Platform admin",
      email: "",
    },
  };
}

type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

/**
 * Signed-in user changes their own password. Other sessions are signed out; this one receives fresh tokens.
 *
 * Steps:
 *   1. Refuse while impersonating (403).
 *   2. Verify the current password; the new one must differ (422 otherwise).
 *   3. Save the new hash, clear mustChangePassword, bump tokenVersion (kills old access tokens).
 *   4. Revoke every refresh token, write audit "user.password_changed" (best effort).
 *   5. Return a brand-new session.
 *
 * Example:
 *   await changeOwnPassword(actor, { currentPassword: "Temp@1234", newPassword: "MyNew@Pass9" }, config, meta)
 *   // { accessToken: "eyJ…", refreshToken: "…", user: { …, mustChangePassword: false } }
 */
export async function changeOwnPassword(
  actor: AuthContext,
  input: ChangePasswordInput,
  config: AuthConfig,
  meta: RequestMeta,
) {
  if (actor.impersonatorId) {
    throw new AppError(
      "FORBIDDEN",
      "Platform admins cannot change an organization user's password from inside the organization",
      403,
    );
  }
  const [user] = await db.select().from(users).where(eq(users.id, actor.userId)).limit(1);
  if (!user || !(await passwordMatches(user.passwordHash, input.currentPassword))) {
    throw new AppError("VALIDATION_ERROR", "Your current password is incorrect", 422);
  }
  if (input.currentPassword === input.newPassword) {
    throw new AppError(
      "VALIDATION_ERROR",
      "Choose a new password that is different from the current one",
      422,
    );
  }
  const nextTokenVersion = user.tokenVersion + 1;
  await db
    .update(users)
    .set({
      passwordHash: await hashNewPassword(input.newPassword),
      mustChangePassword: false,
      tokenVersion: nextTokenVersion,
    })
    .where(eq(users.id, user.id));
  await revokeAllRefreshTokens(user.id);
  await recordAudit({
    actor,
    action: "user.password_changed",
    entityType: "user",
    entityId: user.id,
    meta,
  }).catch(() => undefined);
  return sessionFor({ ...user, tokenVersion: nextTokenVersion }, config);
}

/**
 * Startup bootstrap: creates the platform super admin from SUPER_ADMIN_EMAIL /
 * SUPER_ADMIN_PASSWORD if no user with that email exists yet. Never updates an existing user.
 *
 * Example:
 *   await ensureSuperAdmin({ email: "admin@example.com", password: "ChangeMe@123" })
 *   // inserts users row { role: "super_admin", organizationId: null, name: "Platform Admin" } (first boot only)
 */
export async function ensureSuperAdmin(input: {
  email?: string;
  password?: string;
  name?: string;
}): Promise<void> {
  if (!input.email || !input.password) {
    return;
  }
  const email = input.email.trim().toLowerCase();
  const [existing] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  if (existing) {
    return;
  }
  await db.insert(users).values({
    organizationId: null,
    email,
    name: input.name?.trim() || "Platform Admin",
    passwordHash: await hashNewPassword(input.password),
    role: "super_admin",
    status: "active",
    mustChangePassword: false,
    tokenVersion: 0,
  });
}

/**
 * Startup data fix for roles that no longer exist (runs on every boot; a no-op once applied).
 *   - clears mustChangePassword for everyone
 *   - "recovery_manager" -> "accounts_manager"
 *   - "viewer" -> disabled "field_recovery" and signed out (tokenVersion + 1, refresh tokens revoked)
 */
export async function migrateLegacyRoles(): Promise<void> {
  // Each statement is an indexed-or-tiny UPDATE that touches no rows on a fresh database.
  await db
    .update(users)
    .set({ mustChangePassword: false })
    .where(eq(users.mustChangePassword, true));
  await db
    .update(users)
    .set({ role: "accounts_manager" })
    .where(eq(users.role, "recovery_manager"));

  const oldViewers = await db
    .update(users)
    .set({
      role: "field_recovery",
      status: "disabled",
      mustChangePassword: false,
      tokenVersion: sql`${users.tokenVersion} + 1`,
    })
    .where(eq(users.role, "viewer"))
    .returning({ id: users.id });
  if (oldViewers.length === 0) return;
  await Promise.all(oldViewers.map((user) => revokeAllRefreshTokens(user.id)));
}
