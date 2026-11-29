/**
 * ============================================================================
 * APP ERROR  —  the one error type services throw on purpose
 * ============================================================================
 *
 * FLOW
 *   service: throw new AppError("NOT_FOUND", "Customer not found", 404)
 *     └─► asyncHandler catches it ─► next(error)
 *           └─► error-handler.ts mapError ─► sendError
 *                 └─► 404 { "success": false,
 *                           "error": { "code": "NOT_FOUND", "message": "Customer not found" } }
 *
 * COMMON CODES
 *   400 VALIDATION_ERROR (zod)   401 UNAUTHORIZED          403 FORBIDDEN
 *   403 PASSWORD_CHANGE_REQUIRED 403 TENANT_SUSPENDED      403 MODULE_DISABLED
 *   404 NOT_FOUND                409 CONFLICT / IDEMPOTENCY_CONFLICT
 *   422 VALIDATION_ERROR / INVALID_STATE (business rule)   429 RATE_LIMITED
 * ============================================================================
 */
export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: unknown;

  /**
   * Example:
   *   new AppError("SERVICE_UNAVAILABLE", "Database is not reachable", 503, { database: "disconnected" })
   *   // -> 503 { success: false, error: { code, message, details: { database: "disconnected" } } }
   */
  constructor(code: string, message: string, statusCode: number, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.statusCode = statusCode;
    // Only set when given, so the JSON envelope omits `details` otherwise.
    if (details !== undefined) {
      this.details = details;
    }
  }
}
