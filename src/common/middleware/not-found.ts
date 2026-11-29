/**
 * ============================================================================
 * 404 HANDLER  —  mounted in app.ts after every router
 * ============================================================================
 * Runs only when no route matched.
 *   GET /api/v1/does-not-exist
 *   -> 404 { "success": false, "error": { "code": "NOT_FOUND", "message": "Route not found" } }
 * ============================================================================
 */
import type { Request, Response } from "express";
import { sendError } from "../utils/api-response.js";

/** Sends the standard 404 error envelope (see example above). */
export function notFoundHandler(_req: Request, res: Response): void {
  sendError(res, {
    statusCode: 404,
    code: "NOT_FOUND",
    message: "Route not found",
  });
}
