/**
 * ============================================================================
 * CENTRAL ERROR HANDLER  —  last middleware in app.ts
 * ============================================================================
 *
 * FLOW
 *   route throws  ─► asyncHandler ─► next(error) ─► createErrorHandler()
 *     └─► mapError(error)  -> { statusCode, code, message, details? }
 *     └─► 5xx only: logged with the request id
 *     └─► sendError(res, mapped)  -> { success: false, error: { code, message, details? } }
 *
 * Unknown errors become a generic 500 so internal messages (SQL, stack) never
 * leak to the client.
 * ============================================================================
 */
import type { ErrorRequestHandler } from "express";
import { ZodError } from "zod";
import type { Logger } from "../../config/logger.js";
import { sendError, type MappedError } from "../utils/api-response.js";
import { AppError } from "./app-error.js";

/**
 * Converts any thrown value into the public error shape.
 *
 * Examples:
 *   mapError(new AppError("CONFLICT", "Already exists", 409))
 *   // { statusCode: 409, code: "CONFLICT", message: "Already exists" }
 *
 *   mapError(z.object({ name: z.string() }).parse({}))  // ZodError
 *   // { statusCode: 400, code: "VALIDATION_ERROR", message: "Request validation failed",
 *   //   details: [{ path: "name", message: "Invalid input: expected string, received undefined" }] }
 *
 *   mapError(new Error("password hash exploded"))
 *   // { statusCode: 500, code: "INTERNAL_ERROR", message: "Something went wrong" }
 */
export function mapError(error: unknown): MappedError {
  if (error instanceof AppError) {
    return {
      statusCode: error.statusCode,
      code: error.code,
      message: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    };
  }

  // Thrown by `someSchema.parse(req.body)` in route handlers.
  if (error instanceof ZodError) {
    return {
      statusCode: 400,
      code: "VALIDATION_ERROR",
      message: "Request validation failed",
      details: error.issues.map((issue) => ({
        path: issue.path.map(String).join("."),
        message: issue.message,
      })),
    };
  }

  return {
    statusCode: 500,
    code: "INTERNAL_ERROR",
    message: "Something went wrong",
  };
}

/**
 * Express error middleware (4 arguments). Mounted last in app.ts.
 *
 * Example log line for a 500:
 *   { "level": 50, "err": {…stack…}, "requestId": "3f2a…", "msg": "Request failed" }
 */
export function createErrorHandler(logger: Logger): ErrorRequestHandler {
  return (error, req, res, _next) => {
    const mapped = mapError(error);
    // 4xx are expected client mistakes; only server faults are logged.
    if (mapped.statusCode >= 500) {
      const requestId = "id" in req && typeof req.id === "string" ? req.id : undefined;
      logger.error({ err: error, requestId }, "Request failed");
    }
    sendError(res, mapped);
  };
}
