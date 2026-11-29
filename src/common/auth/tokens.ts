/**
 * ============================================================================
 * TOKENS  —  access JWTs and opaque refresh tokens
 * ============================================================================
 *
 * TWO KINDS OF TOKEN
 *   Access token  : short-lived JWT (default 15 min) sent by the client as
 *                   `Authorization: Bearer <jwt>`. Verified on every request
 *                   by requireAuth (auth-guards.ts).
 *   Refresh token : 32 random bytes (base64url) stored in an httpOnly cookie.
 *                   Only its SHA-256 hash is saved in the refresh_tokens table.
 *
 * WHERE IT SITS
 *   auth.service.ts ─► refresh-token.service.ts ─► signAccessToken / createRefreshTokenValue
 *   auth-guards.ts requireAuth ─► readAccessToken
 *   platform.service.ts impersonateOrganization ─► signImpersonationToken
 *
 * JWT PAYLOAD EXAMPLE (decoded)
 *   { "sub": "6f1c…", "role": "org_admin", "organizationId": "a2b4…",
 *     "tokenVersion": 3, "iat": 1764400000, "exp": 1764400900 }
 *   Impersonation adds: "imp": "<super admin id>", "impTv": <super admin tokenVersion>
 * ============================================================================
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import jwt, { type JwtPayload } from "jsonwebtoken";
import { ROLES, type AuthConfig, type Role } from "./auth-context.js";

/** Claims carried by an access token, after parsing. */
export type AccessClaims = {
  sub: string;
  role: Role;
  organizationId: string | null;
  tokenVersion: number;
  /** Set when a platform super admin is acting inside an organization. */
  impersonatorId?: string;
  impersonatorTokenVersion?: number;
};

/**
 * Signs a normal access token that expires after `config.accessTtlSeconds`.
 *
 * Example:
 *   signAccessToken({ sub: "6f1c…", role: "employee", organizationId: "a2b4…", tokenVersion: 0 }, config)
 *   // "eyJhbGciOiJIUzI1NiIs…"
 */
export function signAccessToken(claims: AccessClaims, config: AuthConfig): string {
  return jwt.sign(
    {
      role: claims.role,
      organizationId: claims.organizationId,
      tokenVersion: claims.tokenVersion,
    },
    config.accessSecret,
    { subject: claims.sub, expiresIn: config.accessTtlSeconds },
  );
}

/**
 * Short-lived token that lets a super admin act as an organization's admin without touching their own session.
 * The `imp` / `impTv` claims let requireAuth re-check the super admin on every request,
 * so signing the super admin out also ends the impersonation.
 *
 * Example:
 *   signImpersonationToken(
 *     { sub: "<org admin id>", role: "org_admin", organizationId: "a2b4…", tokenVersion: 1,
 *       impersonatorId: "<super admin id>", impersonatorTokenVersion: 0 },
 *     config,
 *     7200, // 2 hours
 *   )
 */
export function signImpersonationToken(
  claims: AccessClaims & { impersonatorId: string; impersonatorTokenVersion: number },
  config: AuthConfig,
  ttlSeconds: number,
): string {
  return jwt.sign(
    {
      role: claims.role,
      organizationId: claims.organizationId,
      tokenVersion: claims.tokenVersion,
      imp: claims.impersonatorId,
      impTv: claims.impersonatorTokenVersion,
    },
    config.accessSecret,
    { subject: claims.sub, expiresIn: ttlSeconds },
  );
}

/**
 * Verifies signature + expiry and returns typed claims. Throws on any problem
 * (requireAuth turns that into a 401 UNAUTHORIZED).
 *
 * Example:
 *   readAccessToken("eyJ…", config)
 *   // { sub: "6f1c…", role: "org_admin", organizationId: "a2b4…", tokenVersion: 3 }
 *   readAccessToken("expired-or-forged", config) // throws
 */
export function readAccessToken(token: string, config: AuthConfig): AccessClaims {
  const decoded = jwt.verify(token, config.accessSecret);
  if (typeof decoded === "string") {
    throw new Error("Unexpected access token payload");
  }
  return parseClaims(decoded);
}

/** Validates the shape of a decoded payload; rejects tokens with missing/unknown claims. */
function parseClaims(decoded: JwtPayload): AccessClaims {
  const role = decoded.role;
  const tokenVersion = decoded.tokenVersion;
  const organizationId = decoded.organizationId;
  if (typeof decoded.sub !== "string" || !isRole(role) || typeof tokenVersion !== "number") {
    throw new Error("Access token is missing required claims");
  }
  if (organizationId !== null && typeof organizationId !== "string") {
    throw new Error("Access token organization is invalid");
  }
  // Only impersonation tokens carry both `imp` and `impTv`.
  const impersonation =
    typeof decoded.imp === "string" && typeof decoded.impTv === "number"
      ? { impersonatorId: decoded.imp, impersonatorTokenVersion: decoded.impTv }
      : {};
  return {
    sub: decoded.sub,
    role,
    organizationId,
    tokenVersion,
    ...impersonation,
  };
}

function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

/**
 * Creates a new refresh token. `raw` goes to the browser cookie; only
 * `tokenHash` is stored. `familyId` groups all rotations of one login session.
 *
 * Example:
 *   createRefreshTokenValue()
 *   // { raw: "q3V…43 chars", tokenHash: "9f86d0…64 hex", familyId: "c0ffee…-uuid" }
 */
export function createRefreshTokenValue(): { raw: string; tokenHash: string; familyId: string } {
  const raw = randomBytes(32).toString("base64url");
  return { raw, tokenHash: hashRefreshToken(raw), familyId: randomUUID() };
}

/**
 * SHA-256 hex of a raw refresh token (how it is looked up in the DB).
 *
 * Example:
 *   hashRefreshToken("q3V…") // "9f86d081884c7d65…"
 */
export function hashRefreshToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}
