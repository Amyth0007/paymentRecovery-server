/**
 * ============================================================================
 * API RESPONSE ENVELOPE  —  every JSON response uses one of these two shapes
 * ============================================================================
 *
 * SUCCESS
 *   { "success": true, "data": <payload> }
 *   { "success": true, "data": [ … ], "meta": { "page": 1, "limit": 20, "total": 57 } }  // lists
 *
 * ERROR
 *   { "success": false, "error": { "code": "FORBIDDEN", "message": "…", "details"?: … } }
 *
 * WHERE IT SITS
 *   *.routes.ts handler ─► sendSuccess(res, data, meta?)
 *   error-handler.ts / not-found.ts / rate limiter ─► sendError(res, mapped)
 * ============================================================================
 */
import type { Response } from "express";

/** Public error shape produced by mapError (error-handler.ts). */
export type MappedError = {
  statusCode: number;
  code: string;
  message: string;
  details?: unknown;
};

/** Pagination info returned with list endpoints. Example: { page: 2, limit: 20, total: 57 } */
export type PageMeta = {
  page: number;
  limit: number;
  total: number;
};

/**
 * Writes a success envelope. `meta` is included only when given.
 *
 * Examples:
 *   sendSuccess(res, { loggedOut: true })
 *   // 200 { "success": true, "data": { "loggedOut": true } }
 *
 *   sendSuccess(res, items, { page: 1, limit: 20, total: 2 })
 *   // 200 { "success": true, "data": [ {…}, {…} ], "meta": { "page": 1, "limit": 20, "total": 2 } }
 *
 *   sendSuccess(res, payment, undefined, 201)
 *   // 201 { "success": true, "data": { "id": "…", "amountMinor": 150000, … } }
 */
export function sendSuccess<T>(res: Response, data: T, meta?: PageMeta, statusCode = 200): void {
  if (meta) {
    res.status(statusCode).json({ success: true, data, meta });
    return;
  }
  res.status(statusCode).json({ success: true, data });
}

/**
 * Writes an error envelope with the mapped status code.
 *
 * Example:
 *   sendError(res, { statusCode: 429, code: "RATE_LIMITED", message: "Too many login attempts. Try again later." })
 *   // 429 { "success": false, "error": { "code": "RATE_LIMITED", "message": "Too many login attempts. Try again later." } }
 */
export function sendError(res: Response, error: MappedError): void {
  const body: {
    success: false;
    error: { code: string; message: string; details?: unknown };
  } = {
    success: false,
    error: {
      code: error.code,
      message: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    },
  };
  res.status(error.statusCode).json(body);
}
