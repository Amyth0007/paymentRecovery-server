/**
 * ============================================================================
 * ASYNC HANDLER  —  forwards rejected promises to the error handler
 * ============================================================================
 *
 * FLOW
 *   router.post("/", asyncHandler(async (req, res) => { … throw new AppError(…) }))
 *     └─► promise rejects ─► .catch(next) ─► error-handler.ts ─► JSON error envelope
 *
 * Without this wrapper an `await` that throws inside a handler would never
 * reach the error middleware and the request would hang.
 * ============================================================================
 */
import type { NextFunction, Request, RequestHandler, Response } from "express";

/**
 * Wraps an async route handler or middleware.
 *
 * Example:
 *   router.get(
 *     "/:id",
 *     asyncHandler(async (req, res) => {
 *       sendSuccess(res, await getCustomer(orgId, req.params.id)); // may throw AppError 404
 *     }),
 *   );
 */
export function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
}
