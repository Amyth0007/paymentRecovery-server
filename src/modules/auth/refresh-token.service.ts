/**
 * ============================================================================
 * REFRESH TOKEN SERVICE  —  issue, rotate, revoke (refresh_tokens table)
 * ============================================================================
 *
 * MODEL
 *   One row per issued refresh token: { userId, tokenHash, familyId, expiresAt,
 *   revokedAt, replacedByTokenId }. A "family" = one login session; every
 *   /auth/refresh spends the current token and issues the next one in the family.
 *
 * REUSE DETECTION
 *   If an already-spent token is presented again (stolen cookie replayed), the
 *   whole family is revoked and the user's tokenVersion is bumped, signing the
 *   user out on every device.
 *
 *   login ─► issueRefreshToken (family F, token T1)
 *   refresh(T1) ─► T1.revokedAt=now, T1.replacedBy=T2, issue T2 (family F)
 *   refresh(T1) again ─► claim fails ─► revoke family F + bump tokenVersion ─► 401
 * ============================================================================
 */
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { AuthConfig, Role } from "../../common/auth/auth-context.js";
import { hashPassword, verifyPassword } from "../../common/auth/password.js";
import {
  createRefreshTokenValue,
  hashRefreshToken,
  signAccessToken,
} from "../../common/auth/tokens.js";
import { AppError } from "../../common/errors/app-error.js";
import { isUuid } from "../../common/utils/db.js";
import { db } from "../../database/connection.js";
import { refreshTokens, users } from "../../database/schema.js";

/** now + refreshTtlDays. Example: 14 days -> 2026-12-13T…Z */
function expiry(config: AuthConfig): Date {
  return new Date(Date.now() + config.refreshTtlDays * 24 * 60 * 60 * 1000);
}

/**
 * Inserts a new refresh token row and returns the RAW value (for the cookie).
 *
 * Example:
 *   await issueRefreshToken("6f1c…", config)
 *   // { raw: "q3V…", id: "<row uuid>", familyId: "<new family uuid>" }
 *   await issueRefreshToken("6f1c…", config, "c0ffee…")  // continues family "c0ffee…"
 */
export async function issueRefreshToken(userId: string, config: AuthConfig, familyId?: string) {
  const created = createRefreshTokenValue();
  const [token] = await db
    .insert(refreshTokens)
    .values({
      userId,
      tokenHash: created.tokenHash,
      familyId: familyId ?? created.familyId,
      expiresAt: expiry(config),
      revokedAt: null,
      replacedByTokenId: null,
    })
    .returning({ id: refreshTokens.id, familyId: refreshTokens.familyId });
  return { raw: created.raw, id: token!.id, familyId: token!.familyId };
}

/** Marks every token in a family as revoked (ends one login session). */
export async function revokeFamily(familyId: string): Promise<void> {
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(eq(refreshTokens.familyId, familyId));
}

/** Revokes all still-active refresh tokens of a user (every device). Used on password change and by user/platform admin actions. */
export async function revokeAllRefreshTokens(userId: string): Promise<void> {
  if (!isUuid(userId)) return;
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
}

/** users.tokenVersion + 1: every access token issued before now fails requireAuth. */
async function bumpTokenVersion(userId: string): Promise<void> {
  if (!isUuid(userId)) return;
  await db
    .update(users)
    .set({ tokenVersion: sql`${users.tokenVersion} + 1` })
    .where(eq(users.id, userId));
}

/**
 * Signs an access JWT for a user row.
 * `user` is a users row (or anything with `id`); previously it took a Mongoose document with `_id`.
 *
 * Example:
 *   await accessTokenFor({ id: "6f1c…", role: "employee", organizationId: "a2b4…", tokenVersion: 2 }, config)
 *   // "eyJhbGciOiJIUzI1NiIs…"
 */
export async function accessTokenFor(
  user: {
    id: string;
    role: Role | string;
    organizationId?: string | null;
    tokenVersion: number;
  },
  config: AuthConfig,
) {
  return signAccessToken(
    {
      sub: user.id,
      role: user.role as Role,
      organizationId: user.organizationId ?? null,
      tokenVersion: user.tokenVersion,
    },
    config,
  );
}

/**
 * Spends `rawToken` and issues the next token in the same family.
 * Returns `{ user, refreshToken }` where `user` is the users row (`id` instead of `_id`).
 *
 * Steps:
 *   1. Look up the token by hash (unknown -> 401).
 *   2. Atomically claim it: UPDATE … SET revokedAt WHERE not revoked, not replaced, not expired.
 *      If no row was claimed the token was reused/expired -> revoke family + bump tokenVersion -> 401.
 *   3. User must still be active.
 *   4. Issue the next token in the family and link old.replacedByTokenId -> new.id.
 *
 * Example:
 *   await rotateRefreshToken("q3V…", config)
 *   // { user: { id: "6f1c…", role: "org_admin", … }, refreshToken: "Zx9…(new raw)" }
 */
export async function rotateRefreshToken(rawToken: string, config: AuthConfig) {
  const [existing] = await db
    .select()
    .from(refreshTokens)
    .where(eq(refreshTokens.tokenHash, hashRefreshToken(rawToken)))
    .limit(1);
  if (!existing) {
    throw new AppError("UNAUTHORIZED", "Authentication is required", 401);
  }

  // The WHERE clause is the guard: only one concurrent request can claim the token.
  const [claimed] = await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(refreshTokens.id, existing.id),
        isNull(refreshTokens.revokedAt),
        isNull(refreshTokens.replacedByTokenId),
        gt(refreshTokens.expiresAt, new Date()),
      ),
    )
    .returning({ id: refreshTokens.id });
  if (!claimed) {
    await revokeFamily(existing.familyId);
    await bumpTokenVersion(existing.userId);
    throw new AppError("UNAUTHORIZED", "Authentication is required", 401);
  }

  const [user] = await db.select().from(users).where(eq(users.id, existing.userId)).limit(1);
  if (!user || user.status !== "active") {
    throw new AppError("UNAUTHORIZED", "Authentication is required", 401);
  }

  const next = await issueRefreshToken(user.id, config, existing.familyId);
  await db
    .update(refreshTokens)
    .set({ replacedByTokenId: next.id })
    .where(eq(refreshTokens.id, existing.id));
  return { user, refreshToken: next.raw };
}

/**
 * Signs a user out: revokes the family of `rawToken` (if it belongs to them) and bumps tokenVersion.
 */
export async function logoutUser(userId: string, rawToken: string | null): Promise<void> {
  if (!isUuid(userId)) return;
  if (rawToken) {
    const [existing] = await db
      .select({ familyId: refreshTokens.familyId })
      .from(refreshTokens)
      .where(
        and(
          eq(refreshTokens.tokenHash, hashRefreshToken(rawToken)),
          eq(refreshTokens.userId, userId),
        ),
      )
      .limit(1);
    if (existing) {
      await revokeFamily(existing.familyId);
    }
  }
  await bumpTokenVersion(userId);
}

/** Logout by cookie alone (POST /auth/logout): find the owner of the token, then logoutUser. */
export async function logoutByRefreshToken(rawToken: string | null): Promise<void> {
  if (!rawToken) return;
  const [existing] = await db
    .select({ userId: refreshTokens.userId })
    .from(refreshTokens)
    .where(eq(refreshTokens.tokenHash, hashRefreshToken(rawToken)))
    .limit(1);
  if (existing) await logoutUser(existing.userId, rawToken);
}

/** Thin wrapper over common/auth/password.ts hashPassword (argon2id). */
export async function hashNewPassword(password: string): Promise<string> {
  return hashPassword(password);
}

/** Thin wrapper over verifyPassword. Example: await passwordMatches(user.passwordHash, "Temp@1234") // true */
export async function passwordMatches(passwordHash: string, password: string): Promise<boolean> {
  return verifyPassword(passwordHash, password);
}
