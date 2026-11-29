/**
 * ============================================================================
 * EXPRESS TYPE AUGMENTATION
 * ============================================================================
 * Adds `req.auth` to Express's Request type. It is set by requireAuth
 * (common/middleware/auth-guards.ts) and is `undefined` on public routes.
 *
 * Example inside a guarded handler:
 *   const orgId = req.auth!.organizationId!;  // "a2b4…"
 * ============================================================================
 */
import type { AuthContext } from "../common/auth/auth-context.js";

export {};

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}
