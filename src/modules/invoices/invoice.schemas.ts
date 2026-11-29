/**
 * ============================================================================
 * INVOICE SCHEMAS  —  zod validation for /api/v1/invoices input
 * ============================================================================
 *
 * FLOW
 *   invoice.routes.ts calls `<schema>.parse(req.body | req.query)`.
 *   Valid   -> typed object handed to invoice.service.ts
 *   Invalid -> ZodError -> error-handler.ts -> 400 VALIDATION_ERROR
 *
 * Money is an integer in minor units (paise): 150000 = ₹1,500.00.
 * Dates are plain "YYYY-MM-DD" strings (no time, no timezone).
 * ============================================================================
 */
import { z } from "zod";
import { objectIdSchema } from "../../common/validators/schemas.js";

const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Body of POST /api/v1/invoices (creates a draft).
 *
 * Payment terms come in one of two forms:
 *   { "termSource": "credit_days",   "creditDays": 30 }           -> due = invoiceDate + 30 days
 *   { "termSource": "explicit_date", "dueDate": "2026-12-15" }    -> due date as given (>= invoiceDate)
 *
 * EXAMPLE
 *   { "customerId": "a3c9…", "invoiceNumber": "INV-001", "invoiceDate": "2026-11-01",
 *     "termSource": "credit_days", "creditDays": 30, "amountMinor": 150000, "notes": "Oct supplies" }
 */
export const createInvoiceDraftSchema = z
  .object({
    customerId: objectIdSchema,
    invoiceNumber: z.string().trim().min(1).max(100),
    invoiceDate: z.string().regex(dateRegex, "Date must be YYYY-MM-DD"),
    termSource: z.enum(["credit_days", "explicit_date"]),
    creditDays: z.coerce.number().int().min(0).max(365).optional(),
    dueDate: z.string().regex(dateRegex, "Date must be YYYY-MM-DD").optional(),
    amountMinor: z.coerce.number().int().min(1, "Amount must be at least 1 paisa"),
    notes: z.string().trim().max(2000).optional(),
    primaryFileAssetId: objectIdSchema.nullable().optional(),
  })
  // Cross-field rule: the field matching termSource must be present.
  // "YYYY-MM-DD" strings compare correctly as plain strings.
  .refine(
    (data) => {
      if (data.termSource === "credit_days") {
        return data.creditDays !== undefined && data.creditDays >= 0;
      }
      return data.dueDate !== undefined && data.dueDate >= data.invoiceDate;
    },
    {
      message: "Provide either creditDays >= 0 or explicit dueDate on or after invoiceDate",
    },
  );

/** Body of PATCH /api/v1/invoices/:id. Every field optional. Example: { "amountMinor": 175000 } */
export const updateInvoiceDraftSchema = z.object({
  customerId: objectIdSchema.optional(),
  invoiceNumber: z.string().trim().min(1).max(100).optional(),
  invoiceDate: z.string().regex(dateRegex).optional(),
  termSource: z.enum(["credit_days", "explicit_date"]).optional(),
  creditDays: z.coerce.number().int().min(0).max(365).optional(),
  dueDate: z.string().regex(dateRegex).optional(),
  amountMinor: z.coerce.number().int().min(1).optional(),
  notes: z.string().trim().max(2000).optional(),
  primaryFileAssetId: objectIdSchema.nullable().optional(),
});

/** Body of POST /api/v1/invoices/:id/cancel. Example: { "reason": "Duplicate invoice" } */
export const cancelInvoiceSchema = z.object({
  reason: z.string().trim().min(3).max(500),
});

/**
 * Body of POST /api/v1/invoices/:id/acknowledgements.
 * Example: { "status": "acknowledged", "responsiblePersonName": "R. Mehta",
 *            "fileAssetIds": ["9a8b…"] }   (fileAssetIds required by the service for "acknowledged")
 */
export const updateAcknowledgementSchema = z.object({
  status: z.enum(["shared", "acknowledged", "rejected", "disputed"]),
  responsiblePersonName: z.string().trim().max(120).optional(),
  responsiblePersonDesignation: z.string().trim().max(120).optional(),
  remarks: z.string().trim().max(1000).optional(),
  fileAssetIds: z.array(objectIdSchema).optional(),
});

/**
 * Query string of GET /api/v1/invoices.
 * Example: ?search=sharma&paymentStatus=partial&dateFrom=2026-10-01&dateTo=2026-10-31&sort=-amountMinor
 * Boolean flags arrive as the strings "true" / "false". Defaults: page 1, limit 20, sort "-createdAt".
 */
export const invoiceListQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    customerId: objectIdSchema.optional(),
    documentStatus: z.enum(["draft", "issued", "cancelled"]).optional(),
    acknowledgementStatus: z
      .enum(["not_shared", "shared", "acknowledged", "rejected", "disputed"])
      .optional(),
    search: z.string().trim().optional(),
    dateFrom: z.string().regex(dateRegex, "Date must be YYYY-MM-DD").optional(),
    dateTo: z.string().regex(dateRegex, "Date must be YYYY-MM-DD").optional(),
    paymentStatus: z.enum(["unpaid", "partial", "paid"]).optional(),
    overdueOnly: z.enum(["true", "false"]).optional(),
    dueTodayOnly: z.enum(["true", "false"]).optional(),
    outstandingOnly: z.enum(["true", "false"]).optional(),
    /** Hide invoices already linked to an open (not closed / fully recovered) recovery assignment. */
    excludeActiveRecovery: z.enum(["true", "false"]).optional(),
    sort: z
      .enum([
        "dueDate",
        "-dueDate",
        "invoiceDate",
        "-invoiceDate",
        "amountMinor",
        "-amountMinor",
        "outstandingMinor",
        "-outstandingMinor",
        "createdAt",
        "-createdAt",
      ])
      .default("-createdAt"),
  })
  .refine((query) => !query.dateFrom || !query.dateTo || query.dateFrom <= query.dateTo, {
    message: "Start date must be on or before end date",
  });
