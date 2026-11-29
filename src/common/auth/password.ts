/**
 * ============================================================================
 * PASSWORD HASHING  (argon2id)
 * ============================================================================
 *
 * WHERE IT SITS
 *   auth.service.ts / user.service.ts ──► refresh-token.service.ts
 *     (hashNewPassword / passwordMatches) ──► this file ──► argon2
 *
 * Only the hash is stored (users.passwordHash). Plain passwords are never
 * logged (see redact list in config/logger.ts).
 * ============================================================================
 */
import argon2 from "argon2";

/**
 * Hashes a plain password with argon2id (random salt included in the output).
 *
 * Example:
 *   await hashPassword("Welcome@123")
 *   // "$argon2id$v=19$m=65536,t=3,p=4$Qm9…$k1Z…"
 */
export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id });
}

/**
 * Checks a plain password against a stored hash. Never throws: a malformed
 * hash simply counts as "does not match".
 *
 * Example:
 *   await verifyPassword("$argon2id$…", "Welcome@123") // true
 *   await verifyPassword("not-a-hash", "x")            // false
 */
export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(passwordHash, password);
  } catch {
    return false;
  }
}
