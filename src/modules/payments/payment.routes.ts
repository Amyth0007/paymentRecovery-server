/**
 * ============================================================================
 * PAYMENT ROUTES  —  HTTP layer for /api/v1/payments
 * ============================================================================
 *
 * FLOW
 *   app.ts (app.use("/api/v1/payments", ...))
 *     └─► payment.routes.ts   guards -> zod-parse body/query/params
 *           └─► payment.service.ts   business rules + SQL
 *                 └─► PostgreSQL (payments, payment_allocations, invoices, ledger_entries)
 *     ◄── sendSuccess -> { success: true, data, meta? }
 *
 * GUARDS ON EVERY ROUTE (in order)
 *   requireAuth              valid access token -> req.auth            (401)
 *   requirePasswordChanged   no temporary password pending             (403)
 *   requireTenant            user belongs to an accessible org         (403)
 *   requireEnabledModule     org has the "payments" module switched on (403)
 *   rejectMismatchedOrganization  body.organizationId, if sent, must be the user's org (403)
 *   then per route: requireRole(...) + requireActionPermission("payments.*")
 *
 * ENDPOINTS
 *   GET  /api/v1/payments                              admin/sub/accounts/employee  payments.view
 *        -> paginated list:  { success, data: Payment[], meta: { page, limit, total } }
 *   POST /api/v1/payments                              admin/sub/accounts           payments.record
 *        header Idempotency-Key (optional) -> 201 { success, data: Payment }
 *   GET  /api/v1/payments/invoices/:invoiceId/ledger   admin/sub/accounts/employee  payments.view
 *        -> { success, data: LedgerEntry[] }  (money history of one invoice)
 *   GET  /api/v1/payments/:id                          admin/sub/accounts/employee  payments.view
 *        -> { success, data: Payment }
 *   POST /api/v1/payments/:id/reverse                  admin/sub/accounts           payments.reverse
 *        header Idempotency-Key (optional) -> { success, data: Payment (kind "reversal") }
 *
 * NOTE: /invoices/:invoiceId/ledger is registered BEFORE /:id so "invoices" is
 * never parsed as a payment id.
 * ============================================================================
 */
import { Router } from "express";
import { randomUUID } from "node:crypto";
import type { AuthConfig } from "../../common/auth/auth-context.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import { requireEnabledModule } from "../../common/middleware/module-guards.js";
import {
  createRequireAuth,
  rejectMismatchedOrganization,
  requirePasswordChanged,
  requireRole,
  requireActionPermission,
  requireTenant,
} from "../../common/middleware/auth-guards.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import { objectIdSchema } from "../../common/validators/schemas.js";
import { requestMeta } from "../audit-logs/audit.service.js";
import {
  createPaymentSchema,
  paymentListQuerySchema,
  reversePaymentSchema,
} from "./payment.schemas.js";
import {
  createPayment,
  getInvoiceLedger,
  getPayment,
  listPayments,
  reversePayment,
} from "./payment.service.js";

/**
 * Builds the /api/v1/payments router. Called once from app.ts with the JWT config.
 *
 * EXAMPLE
 *   app.use("/api/v1/payments", createPaymentRouter(authConfig));
 */
export function createPaymentRouter(config: AuthConfig) {
  const router = Router();
  const requireAuth = createRequireAuth(config);

  router.use(
    requireAuth,
    requirePasswordChanged,
    requireTenant,
    requireEnabledModule("payments"),
    rejectMismatchedOrganization,
  );

  /**
   * GET /api/v1/payments?page=1&limit=20&customerId=a3c9…&invoiceId=e71d…&kind=collection
   *                     &fromDate=2026-11-01&toDate=2026-11-30&sort=-paymentDate
   * -> 200 { "success": true, "data": [ { "id": "5b1f…", "amountMinor": 50000, ... } ],
   *          "meta": { "page": 1, "limit": 20, "total": 1 } }
   * Bad query (e.g. limit=500) -> 400 VALIDATION_ERROR from the zod parse.
   */
  router.get(
    "/",
    requireRole("org_admin", "sub_admin", "accounts_manager", "employee"),
    requireActionPermission("payments.view"),
    asyncHandler(async (req, res) => {
      const query = paymentListQuerySchema.parse(req.query);
      const result = await listPayments(req.auth!.organizationId!, query);
      sendSuccess(res, result.items, result.meta);
    }),
  );

  /**
   * POST /api/v1/payments   (Idempotency-Key: 3e0a…)
   * Body: { "customerId": "a3c9…", "paymentReference": "NEFT-8841", "paymentDate": "2026-11-20",
   *         "mode": "bank_transfer", "amountMinor": 50000,
   *         "allocations": [ { "invoiceId": "e71d…", "amountMinor": 50000 } ] }
   * -> 201 { "success": true, "data": { "id": "5b1f…", "kind": "collection", "amountMinor": 50000, ... } }
   * Sending the same key + same payload again returns the same payment (no duplicate).
   */
  router.post(
    "/",
    requireRole("org_admin", "sub_admin", "accounts_manager"),
    requireActionPermission("payments.record"),
    asyncHandler(async (req, res) => {
      const body = createPaymentSchema.parse(req.body);
      // Without a client key every request is treated as new (no retry protection).
      const idempotencyKey =
        req.header("Idempotency-Key") || req.header("idempotency-key") || randomUUID();

      const payment = await createPayment(
        req.auth!,
        req.auth!.organizationId!,
        body,
        idempotencyKey,
        requestMeta(req),
      );
      sendSuccess(res, payment, undefined, 201);
    }),
  );

  /**
   * GET /api/v1/payments/invoices/e71d…/ledger
   * -> 200 { "success": true, "data": [ { "type": "invoice_issued", "amountMinor": 150000, ... },
   *                                     { "type": "payment_allocation", "amountMinor": -50000, ... } ] }
   */
  router.get(
    "/invoices/:invoiceId/ledger",
    requireRole("org_admin", "sub_admin", "accounts_manager", "employee"),
    requireActionPermission("payments.view"),
    asyncHandler(async (req, res) => {
      const invoiceId = objectIdSchema.parse(req.params.invoiceId);
      sendSuccess(res, await getInvoiceLedger(req.auth!.organizationId!, invoiceId));
    }),
  );

  /**
   * GET /api/v1/payments/5b1f…
   * -> 200 { "success": true, "data": { "id": "5b1f…", "customer": { ... }, "allocations": [ ... ] } }
   * -> 404 { "success": false, "error": { "code": "NOT_FOUND", "message": "Payment not found" } }
   */
  router.get(
    "/:id",
    requireRole("org_admin", "sub_admin", "accounts_manager", "employee"),
    requireActionPermission("payments.view"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      sendSuccess(res, await getPayment(req.auth!.organizationId!, id));
    }),
  );

  /**
   * POST /api/v1/payments/5b1f…/reverse   (Idempotency-Key: 9c44…)
   * Body: { "reason": "Cheque bounced" }
   * -> 200 { "success": true, "data": { "kind": "reversal", "reversesPaymentId": "5b1f…",
   *                                     "paymentReference": "REV-NEFT-8841", "amountMinor": 50000, ... } }
   * -> 409 CONFLICT "This payment has already been reversed"
   */
  router.post(
    "/:id/reverse",
    requireRole("org_admin", "sub_admin", "accounts_manager"),
    requireActionPermission("payments.reverse"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      const body = reversePaymentSchema.parse(req.body);
      const idempotencyKey =
        req.header("Idempotency-Key") || req.header("idempotency-key") || randomUUID();

      const reversal = await reversePayment(
        req.auth!,
        req.auth!.organizationId!,
        id,
        body,
        idempotencyKey,
        requestMeta(req),
      );
      sendSuccess(res, reversal);
    }),
  );

  return router;
}
