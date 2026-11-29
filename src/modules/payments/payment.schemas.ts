/**
 * ============================================================================
 * PAYMENT SCHEMAS  —  zod validation for /api/v1/payments input
 * ============================================================================
 *
 * FLOW
 *   payment.routes.ts calls `<schema>.parse(req.body | req.query)`.
 *   Valid   -> typed object handed to payment.service.ts
 *   Invalid -> ZodError -> error-handler.ts -> 400 VALIDATION_ERROR
 *
 * Money fields are integers in minor units (paise): 150000 = ₹1,500.00.
 * `z.coerce.number()` also accepts numeric strings ("150000") from forms.
 * ============================================================================
 */
import { z } from "zod";
import { objectIdSchema } from "../../common/validators/schemas.js";

const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

/** One invoice share of a payment. Example: { "invoiceId": "e71d…", "amountMinor": 50000 } */
const allocationInputSchema = z.object({
  invoiceId: objectIdSchema,
  amountMinor: z.coerce.number().int().min(1, "Allocation must be at least 1 paisa"),
});

/**
 * Body of POST /api/v1/payments.
 *
 * EXAMPLE
 *   { "customerId": "a3c9…", "paymentReference": "NEFT-8841", "paymentDate": "2026-11-20",
 *     "mode": "upi", "transactionReference": "UTR123", "amountMinor": 80000,
 *     "allocations": [ { "invoiceId": "e71d…", "amountMinor": 50000 },
 *                      { "invoiceId": "f02b…", "amountMinor": 30000 } ],
 *     "remarks": "Part payment" }
 *   (Sum-of-allocations == amountMinor is checked in the service, not here.)
 */
export const createPaymentSchema = z.object({
  customerId: objectIdSchema,
  paymentReference: z.string().trim().min(1).max(100),
  paymentDate: z.string().regex(dateRegex, "Date must be YYYY-MM-DD"),
  mode: z.enum(["bank_transfer", "upi", "cheque", "cash", "card", "other"]),
  transactionReference: z.string().trim().max(100).optional(),
  amountMinor: z.coerce.number().int().min(1, "Payment amount must be at least 1 paisa"),
  allocations: z.array(allocationInputSchema).min(1, "At least one invoice allocation is required"),
  fileAssetIds: z.array(objectIdSchema).optional(),
  remarks: z.string().trim().max(1000).optional(),
});

/** Body of POST /api/v1/payments/:id/reverse. Example: { "reason": "Cheque bounced" } */
export const reversePaymentSchema = z.object({
  reason: z.string().trim().min(3).max(500),
});

/**
 * Query string of GET /api/v1/payments.
 * Example: ?page=2&limit=50&kind=reversal&fromDate=2026-11-01&sort=paymentDate
 *   -> { page: 2, limit: 50, kind: "reversal", fromDate: "2026-11-01", sort: "paymentDate" }
 * Defaults: page 1, limit 20 (max 100), sort "-createdAt" (newest first).
 */
export const paymentListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  customerId: objectIdSchema.optional(),
  invoiceId: objectIdSchema.optional(),
  kind: z.enum(["collection", "reversal"]).optional(),
  fromDate: z.string().regex(dateRegex).optional(),
  toDate: z.string().regex(dateRegex).optional(),
  sort: z.enum(["paymentDate", "-paymentDate", "createdAt", "-createdAt"]).default("-createdAt"),
});
