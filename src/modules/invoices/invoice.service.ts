/**
 * ============================================================================
 * INVOICE SERVICE  —  invoice lifecycle, money opening entry, acknowledgements
 * ============================================================================
 *
 * WHERE IT SITS
 *   app.ts ──► invoice.routes.ts ──► invoice.service.ts ──► PostgreSQL
 *   (mounted at /api/v1/invoices)
 *
 * LIFECYCLE  (invoices.documentStatus)
 *
 *   createDraft ──► "draft" ──issueInvoice──► "issued" ──cancelInvoice──► "cancelled"
 *                     │  ▲                       │
 *       discardDraft  │  └─ updateDraft          └─ payments (payment.service.ts)
 *   (row deleted) ◄───┘     (any field)             lower outstandingMinor
 *
 * MONEY FIELDS (integers, minor units / paise: 150000 = ₹1,500.00)
 *   amountMinor       the invoice total. Fixed once issued.
 *   outstandingMinor  what the customer still owes.
 *                       draft      -> 0        (not owed yet)
 *                       issued     -> amountMinor, then reduced by payments
 *                       cancelled  -> 0
 *
 * LEDGER ENTRIES WRITTEN HERE (ledger_entries, append-only)
 *   issueInvoice   type "invoice_issued"     +amountMinor
 *   cancelInvoice  type "invoice_cancelled"  -amountMinor
 *   (payment_allocation / payment_reversal are written by payment.service.ts)
 *
 * ACKNOWLEDGEMENT (invoices.acknowledgementStatus) — has the customer
 * accepted the invoice? Each change is also stored as a history row in
 * invoice_acknowledgements. Allowed moves are in `validAckTransitions` below.
 * ============================================================================
 */
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { z } from "zod";
import type { AuthContext } from "../../common/auth/auth-context.js";
import { AppError } from "../../common/errors/app-error.js";
import { escapeLike, isDuplicateKey } from "../../common/utils/db.js";
import { db } from "../../database/connection.js";
import {
  customers,
  fileAssets,
  invoiceAcknowledgements,
  invoices,
  ledgerEntries,
  recoveryAssignments,
  users,
} from "../../database/schema.js";
import { recordAudit, type RequestMeta } from "../audit-logs/audit.service.js";
import type {
  cancelInvoiceSchema,
  createInvoiceDraftSchema,
  invoiceListQuerySchema,
  updateAcknowledgementSchema,
  updateInvoiceDraftSchema,
} from "./invoice.schemas.js";

type CreateDraftInput = z.infer<typeof createInvoiceDraftSchema>;
type UpdateDraftInput = z.infer<typeof updateInvoiceDraftSchema>;
type CancelInput = z.infer<typeof cancelInvoiceSchema>;
type UpdateAckInput = z.infer<typeof updateAcknowledgementSchema>;
type ListQuery = z.infer<typeof invoiceListQuerySchema>;
type InvoiceRow = typeof invoices.$inferSelect;

/** Populated customer reference (only the selected fields, like Mongoose `.populate(path, fields)`). */
type PopulatedCustomer = {
  id: string;
  displayName?: string;
  companyName?: string;
  email?: string;
  phone?: string;
  gstin?: string | null;
  billingAddress?: unknown;
};

/**
 * Adds whole days to a "YYYY-MM-DD" string using UTC, so no timezone can shift the date.
 *
 * EXAMPLE
 *   addDaysToDateStr("2026-11-20", 30) -> "2026-12-20"
 *   addDaysToDateStr("2026-02-20", 10) -> "2026-03-02"   (month rollover handled by Date.UTC)
 */
export function addDaysToDateStr(dateStr: string, days: number): string {
  const [year, month, day] = dateStr.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

/**
 * Builds the invoice DTO. Pass `customer` to reproduce the old populated `customerId` output
 * (`customer: { id, ...selected fields }`); without it `customer` is omitted.
 *
 * EXAMPLE OUTPUT (issued, part paid)
 *   {
 *     "id": "e71d…", "customerId": "a3c9…",
 *     "customer": { "id": "a3c9…", "displayName": "Sharma Traders", "companyName": "Sharma Traders Pvt Ltd" },
 *     "invoiceNumber": "INV-001", "invoiceDate": "2026-11-01", "dueDate": "2026-12-01",
 *     "creditDays": 30, "termSource": "credit_days",
 *     "amountMinor": 150000, "currency": "INR", "outstandingMinor": 100000,   // ₹1,500 billed, ₹1,000 due
 *     "documentStatus": "issued", "acknowledgementStatus": "shared",
 *     "partySnapshot": { "displayName": "Sharma Traders", "gstin": "27ABCDE1234F1Z5", ... },
 *     "notes": "", "cancellation": null, "issuedAt": "2026-11-01T09:00:00.000Z", "issuedBy": "u1",
 *     "primaryFileAssetId": null, "createdAt": "…", "updatedAt": "…"
 *   }
 */
export function presentInvoice(invoice: InvoiceRow, customer?: PopulatedCustomer | null) {
  return {
    id: invoice.id,
    customerId: invoice.customerId,
    customer: customer
      ? {
          id: customer.id,
          displayName: customer.displayName,
          companyName: customer.companyName,
          email: customer.email,
          phone: customer.phone,
          gstin: customer.gstin,
          billingAddress: customer.billingAddress,
        }
      : undefined,
    invoiceNumber: invoice.invoiceNumber,
    invoiceDate: invoice.invoiceDate,
    dueDate: invoice.dueDate,
    creditDays: invoice.creditDays,
    termSource: invoice.termSource,
    amountMinor: invoice.amountMinor,
    currency: invoice.currency,
    outstandingMinor: invoice.outstandingMinor,
    documentStatus: invoice.documentStatus,
    acknowledgementStatus: invoice.acknowledgementStatus,
    partySnapshot: invoice.partySnapshot ?? null,
    notes: invoice.notes ?? "",
    cancellation: invoice.cancellation ?? null,
    issuedAt: invoice.issuedAt ?? null,
    issuedBy: invoice.issuedBy ?? null,
    primaryFileAssetId: invoice.primaryFileAssetId ?? null,
    createdAt: invoice.createdAt,
    updatedAt: invoice.updatedAt,
  };
}

/** Invoice row by id, scoped to the organization; null if missing or in another org. */
async function findInvoice(organizationId: string, invoiceId: string) {
  const [invoice] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, organizationId)))
    .limit(1);
  return invoice ?? null;
}

/** Customer row only if it is in this org AND status "active" (archived customers can't be billed). */
async function findActiveCustomer(organizationId: string, customerId: string) {
  const [customer] = await db
    .select()
    .from(customers)
    .where(
      and(
        eq(customers.id, customerId),
        eq(customers.organizationId, organizationId),
        eq(customers.status, "active"),
      ),
    )
    .limit(1);
  return customer ?? null;
}

/**
 * Creates an invoice in "draft" state. A draft is NOT owed yet: outstandingMinor = 0 and no
 * ledger entry is written until issueInvoice. POST /api/v1/invoices.
 *
 * ---------------------------------------------------------------------------
 * STEP-BY-STEP WALK-THROUGH (invoice creation)
 * ---------------------------------------------------------------------------
 *   1. Customer must be in this org and "active"                   (else 404).
 *   2. Work out the due date:
 *        termSource "credit_days"   -> dueDate = invoiceDate + creditDays
 *                                      (creditDays falls back to the
 *                                      customer's defaultCreditDays)
 *        termSource "explicit_date" -> dueDate taken from the request
 *   3. INSERT invoices row: documentStatus "draft", acknowledgementStatus
 *      "not_shared", currency "INR", outstandingMinor 0.
 *   4. Audit log "invoice.draft_created".
 *   5. Unique (organizationId, invoiceNumber) violation -> 409 CONFLICT.
 *
 * EXAMPLE
 *   Body: { "customerId": "a3c9…", "invoiceNumber": "INV-001", "invoiceDate": "2026-11-01",
 *           "termSource": "credit_days", "creditDays": 30, "amountMinor": 150000 }   // ₹1,500.00
 *   Returns: presentInvoice(...) with dueDate "2026-12-01", documentStatus "draft",
 *            amountMinor 150000, outstandingMinor 0.
 *   Errors:  404 NOT_FOUND "Customer not found or not active"
 *            409 CONFLICT  "Invoice number 'INV-001' already exists in this organization"
 */
export async function createDraft(
  actor: AuthContext,
  organizationId: string,
  input: CreateDraftInput,
  meta: RequestMeta,
) {
  // 1. Customer check.
  const customer = await findActiveCustomer(organizationId, input.customerId);
  if (!customer) {
    throw new AppError("NOT_FOUND", "Customer not found or not active", 404);
  }

  // 2. Due date. For "explicit_date" the zod schema already guaranteed dueDate >= invoiceDate.
  let computedDueDate = input.dueDate;
  let creditDays = input.creditDays ?? null;

  if (input.termSource === "credit_days") {
    creditDays = input.creditDays ?? customer.defaultCreditDays;
    computedDueDate = addDaysToDateStr(input.invoiceDate, creditDays);
  }

  try {
    // 3. Insert the draft.
    const [invoice] = await db
      .insert(invoices)
      .values({
        organizationId,
        customerId: customer.id,
        invoiceNumber: input.invoiceNumber.trim(),
        invoiceDate: input.invoiceDate,
        dueDate: computedDueDate!,
        creditDays,
        termSource: input.termSource,
        amountMinor: input.amountMinor,
        currency: "INR",
        outstandingMinor: 0,
        documentStatus: "draft",
        acknowledgementStatus: "not_shared",
        notes: (input.notes ?? "").trim(),
        primaryFileAssetId: input.primaryFileAssetId ?? null,
        createdBy: actor.userId,
        updatedBy: actor.userId,
      })
      .returning();

    // 4. Audit.
    await recordAudit({
      actor,
      action: "invoice.draft_created",
      entityType: "invoice",
      entityId: invoice.id,
      organizationId,
      after: { invoiceNumber: invoice.invoiceNumber, amountMinor: invoice.amountMinor },
      meta,
    });

    return presentInvoice(invoice);
  } catch (err) {
    // 5. Duplicate invoice number in this org (Postgres 23505).
    if (isDuplicateKey(err)) {
      throw new AppError(
        "CONFLICT",
        `Invoice number '${input.invoiceNumber}' already exists in this organization`,
        409,
      );
    }
    throw err;
  }
}

/**
 * Edits an invoice. PATCH /api/v1/invoices/:id.
 *   - draft  -> any field can change (only fields present in the body are applied);
 *               dueDate is recomputed when termSource is "credit_days".
 *   - issued / cancelled -> ONLY `notes` may change; anything else is 422.
 * No audit log and no ledger entry is written (money does not move on a draft).
 *
 * EXAMPLE
 *   draft INV-001, body { "amountMinor": 175000, "creditDays": 45 }
 *     -> { ..., "amountMinor": 175000, "creditDays": 45, "dueDate": "2026-12-16" }
 *   issued invoice, body { "notes": "Customer asked for copy" } -> notes updated
 *   issued invoice, body { "amountMinor": 1 }
 *     -> 422 INVALID_STATE "Issued invoices cannot be edited except notes"
 */
export async function updateDraft(
  actor: AuthContext,
  organizationId: string,
  invoiceId: string,
  input: UpdateDraftInput,
  _meta?: RequestMeta,
) {
  const invoice = await findInvoice(organizationId, invoiceId);
  if (!invoice) {
    throw new AppError("NOT_FOUND", "Invoice not found", 404);
  }

  if (invoice.documentStatus !== "draft") {
    // If already issued, only notes can be edited
    if (input.notes !== undefined) {
      const [updated] = await db
        .update(invoices)
        .set({ notes: input.notes.trim(), updatedBy: actor.userId })
        .where(and(eq(invoices.id, invoice.id), eq(invoices.organizationId, organizationId)))
        .returning();
      return presentInvoice(updated ?? invoice);
    }
    throw new AppError("INVALID_STATE", "Issued invoices cannot be edited except notes", 422);
  }

  // Merge the patch onto a copy of the current row, then write the whole set of editable fields.
  const next = { ...invoice };

  if (input.customerId) {
    const customer = await findActiveCustomer(organizationId, input.customerId);
    if (!customer) {
      throw new AppError("NOT_FOUND", "Customer not found", 404);
    }
    next.customerId = customer.id;
  }

  if (input.invoiceNumber) next.invoiceNumber = input.invoiceNumber.trim();
  if (input.invoiceDate) next.invoiceDate = input.invoiceDate;
  if (input.termSource) next.termSource = input.termSource;
  if (input.creditDays !== undefined) next.creditDays = input.creditDays;
  if (input.dueDate) next.dueDate = input.dueDate;
  if (input.amountMinor) next.amountMinor = input.amountMinor;
  if (input.notes !== undefined) next.notes = input.notes.trim();
  if (input.primaryFileAssetId !== undefined) {
    next.primaryFileAssetId = input.primaryFileAssetId;
  }

  // credit_days terms always win over a supplied dueDate: recompute from invoiceDate.
  if (next.termSource === "credit_days" && next.creditDays != null) {
    next.dueDate = addDaysToDateStr(next.invoiceDate, next.creditDays);
  }

  try {
    const [updated] = await db
      .update(invoices)
      .set({
        customerId: next.customerId,
        invoiceNumber: next.invoiceNumber,
        invoiceDate: next.invoiceDate,
        termSource: next.termSource,
        creditDays: next.creditDays,
        dueDate: next.dueDate,
        amountMinor: next.amountMinor,
        notes: next.notes,
        primaryFileAssetId: next.primaryFileAssetId,
        updatedBy: actor.userId,
      })
      .where(and(eq(invoices.id, invoice.id), eq(invoices.organizationId, organizationId)))
      .returning();
    if (!updated) {
      throw new AppError("NOT_FOUND", "Invoice not found", 404);
    }
    return presentInvoice(updated);
  } catch (err) {
    if (isDuplicateKey(err)) {
      throw new AppError("CONFLICT", "Invoice number already exists", 409);
    }
    throw err;
  }
}

/**
 * Issues a draft: from this moment the customer owes the money. POST /api/v1/invoices/:id/issue.
 *
 * ---------------------------------------------------------------------------
 * STEP-BY-STEP WALK-THROUGH (money enters the system)
 * ---------------------------------------------------------------------------
 *   1. Load the invoice (404) — it must be "draft" (422).
 *   2. Load its customer (404) to freeze a `partySnapshot` (name, company,
 *      GSTIN, billing address as they are TODAY; later customer edits do not
 *      change an issued invoice).
 *   3. ONE transaction:
 *        a. UPDATE invoices SET documentStatus "issued",
 *           outstandingMinor = amountMinor, partySnapshot, issuedAt/By
 *           WHERE documentStatus = 'draft'   <- guard: if a parallel request
 *           already issued it, 0 rows -> 422 and nothing is written.
 *        b. INSERT ledger_entries type "invoice_issued", +amountMinor,
 *           effectiveDate = invoiceDate.
 *   4. Audit log "invoice.issued".
 *
 * EXAMPLE
 *   draft INV-001 { amountMinor: 150000, outstandingMinor: 0 }
 *   -> { documentStatus: "issued", outstandingMinor: 150000, issuedAt: "2026-11-01T09:00:00.000Z" }
 *   ledger: { type: "invoice_issued", amountMinor: 150000, effectiveDate: "2026-11-01" }
 *   Errors: 422 INVALID_STATE "Only draft invoices can be issued. Current status: issued"
 */
export async function issueInvoice(
  actor: AuthContext,
  organizationId: string,
  invoiceId: string,
  meta: RequestMeta,
) {
  // 1. Invoice must be a draft.
  const invoice = await findInvoice(organizationId, invoiceId);
  if (!invoice) {
    throw new AppError("NOT_FOUND", "Invoice not found", 404);
  }

  if (invoice.documentStatus !== "draft") {
    throw new AppError(
      "INVALID_STATE",
      `Only draft invoices can be issued. Current status: ${invoice.documentStatus}`,
      422,
    );
  }

  // 2. Customer details for the frozen party snapshot.
  const [customer] = await db
    .select()
    .from(customers)
    .where(eq(customers.id, invoice.customerId))
    .limit(1);
  if (!customer) {
    throw new AppError("NOT_FOUND", "Customer not found", 404);
  }

  // 3. Status flip + opening ledger entry, atomically.
  const issuedAt = new Date();
  const issuedInvoice = await db.transaction(async (tx) => {
    // 3a. Guarded on documentStatus = 'draft' so a double "Issue" click issues only once.
    const [updated] = await tx
      .update(invoices)
      .set({
        partySnapshot: {
          displayName: customer.displayName,
          companyName: customer.companyName,
          gstin: customer.gstin,
          billingAddress: customer.billingAddress,
        },
        documentStatus: "issued",
        outstandingMinor: invoice.amountMinor,
        issuedAt,
        issuedBy: actor.userId,
        updatedBy: actor.userId,
      })
      .where(
        and(
          eq(invoices.id, invoice.id),
          eq(invoices.organizationId, organizationId),
          eq(invoices.documentStatus, "draft"),
        ),
      )
      .returning();

    if (!updated) {
      throw new AppError("INVALID_STATE", "This invoice has already been changed", 422);
    }

    // 3b. Opening (positive) ledger entry, e.g. +150000.
    await tx.insert(ledgerEntries).values({
      organizationId,
      customerId: customer.id,
      invoiceId: invoice.id,
      bucket: "principal",
      type: "invoice_issued",
      amountMinor: invoice.amountMinor,
      effectiveDate: invoice.invoiceDate,
      recordedBy: actor.userId,
    });

    return updated;
  });

  // 4. Audit.
  await recordAudit({
    actor,
    action: "invoice.issued",
    entityType: "invoice",
    entityId: invoice.id,
    organizationId,
    after: { invoiceNumber: invoice.invoiceNumber, amountMinor: invoice.amountMinor },
    meta,
  });

  return presentInvoice(issuedInvoice);
}

/**
 * Cancels an issued invoice that has NO payments applied. POST /api/v1/invoices/:id/cancel.
 *
 * ---------------------------------------------------------------------------
 * STEP-BY-STEP WALK-THROUGH (money leaves the system)
 * ---------------------------------------------------------------------------
 *   1. Load the invoice (404). It must be "issued" (422) and fully unpaid,
 *      i.e. outstandingMinor === amountMinor (422 — reverse payments first).
 *   2. ONE transaction:
 *        a. UPDATE invoices SET documentStatus "cancelled", outstandingMinor 0,
 *           cancellation { reason, cancelledBy, cancelledAt }
 *           WHERE status 'issued' AND outstanding = amount  <- guard: if a
 *           payment landed in between, 0 rows -> 422.
 *        b. INSERT ledger_entries type "invoice_cancelled", -amountMinor,
 *           effectiveDate = today (UTC).
 *   3. Audit log "invoice.cancelled".
 *
 * EXAMPLE
 *   Body: { "reason": "Raised against wrong customer" }
 *   issued INV-001 { amountMinor: 150000, outstandingMinor: 150000 }
 *   -> { documentStatus: "cancelled", outstandingMinor: 0,
 *        cancellation: { reason: "Raised against wrong customer", cancelledBy: "u1", cancelledAt: "…" } }
 *   ledger: { type: "invoice_cancelled", amountMinor: -150000 }
 *   Errors: 422 INVALID_STATE "Cannot cancel an invoice with payments applied. Reverse payments first."
 */
export async function cancelInvoice(
  actor: AuthContext,
  organizationId: string,
  invoiceId: string,
  input: CancelInput,
  meta: RequestMeta,
) {
  // 1. Validate state.
  const invoice = await findInvoice(organizationId, invoiceId);
  if (!invoice) {
    throw new AppError("NOT_FOUND", "Invoice not found", 404);
  }

  if (invoice.documentStatus !== "issued") {
    throw new AppError(
      "INVALID_STATE",
      `Only issued invoices can be cancelled. Current status: ${invoice.documentStatus}`,
      422,
    );
  }

  if (invoice.outstandingMinor !== invoice.amountMinor) {
    throw new AppError(
      "INVALID_STATE",
      "Cannot cancel an invoice with payments applied. Reverse payments first.",
      422,
    );
  }

  // 2. Status flip + closing ledger entry, atomically.
  const cancelledAt = new Date();
  const cancelledInvoice = await db.transaction(async (tx) => {
    // 2a. Re-checks "issued and untouched" inside the UPDATE to beat a concurrent payment.
    const [updated] = await tx
      .update(invoices)
      .set({
        documentStatus: "cancelled",
        outstandingMinor: 0,
        cancellation: {
          reason: input.reason,
          cancelledBy: actor.userId,
          cancelledAt: cancelledAt.toISOString(),
        },
        updatedBy: actor.userId,
      })
      .where(
        and(
          eq(invoices.id, invoice.id),
          eq(invoices.organizationId, organizationId),
          eq(invoices.documentStatus, "issued"),
          eq(invoices.outstandingMinor, invoice.amountMinor),
        ),
      )
      .returning();
    if (!updated) {
      throw new AppError(
        "INVALID_STATE",
        "This invoice has changed and can no longer be cancelled",
        422,
      );
    }

    // 2b. Negative entry that cancels out the original "invoice_issued" entry.
    await tx.insert(ledgerEntries).values({
      organizationId,
      customerId: invoice.customerId,
      invoiceId: invoice.id,
      bucket: "principal",
      type: "invoice_cancelled",
      amountMinor: -invoice.amountMinor,
      effectiveDate: new Date().toISOString().slice(0, 10),
      recordedBy: actor.userId,
    });

    return updated;
  });

  // 3. Audit.
  await recordAudit({
    actor,
    action: "invoice.cancelled",
    entityType: "invoice",
    entityId: invoice.id,
    organizationId,
    reason: input.reason,
    after: { status: "cancelled" },
    meta,
  });

  return presentInvoice(cancelledInvoice);
}

/**
 * Permanently deletes a DRAFT invoice (drafts never touched the ledger, so nothing to undo).
 * DELETE /api/v1/invoices/:id.
 *
 * EXAMPLE
 *   draft  -> returns { success: true }  (route wraps it: { success: true, data: { success: true } })
 *   issued -> 422 INVALID_STATE "Only draft invoices can be discarded" (cancel it instead)
 */
export async function discardDraft(
  actor: AuthContext,
  organizationId: string,
  invoiceId: string,
  meta: RequestMeta,
) {
  const invoice = await findInvoice(organizationId, invoiceId);
  if (!invoice) {
    throw new AppError("NOT_FOUND", "Invoice not found", 404);
  }

  if (invoice.documentStatus !== "draft") {
    throw new AppError("INVALID_STATE", "Only draft invoices can be discarded", 422);
  }

  // Safe to delete by id alone: findInvoice above already proved it belongs to this org.
  await db.delete(invoices).where(eq(invoices.id, invoice.id));

  await recordAudit({
    actor,
    action: "invoice.discarded",
    entityType: "invoice",
    entityId: invoice.id,
    organizationId,
    meta,
  });

  return { success: true };
}

/** Whitelist mapping `?sort=` names to columns (prevents sorting by arbitrary input). */
const invoiceSortColumns = {
  dueDate: invoices.dueDate,
  invoiceDate: invoices.invoiceDate,
  amountMinor: invoices.amountMinor,
  outstandingMinor: invoices.outstandingMinor,
  createdAt: invoices.createdAt,
} as const;

/**
 * Paginated, filterable invoice list. GET /api/v1/invoices.
 *
 * Steps: translate each query flag into a SQL condition -> AND them -> run the page query and the
 * total count in parallel -> map rows (with a small customer object) to DTOs.
 *
 * FILTER CHEAT-SHEET
 *   paymentStatus=paid     outstanding = 0
 *   paymentStatus=unpaid   outstanding = amount
 *   paymentStatus=partial  0 < outstanding < amount
 *   overdueOnly=true       issued AND outstanding > 0 AND dueDate < today
 *   dueTodayOnly=true      issued AND dueDate = today
 *   outstandingOnly=true   issued AND outstanding > 0
 *   excludeActiveRecovery  hide invoices inside an open recovery assignment
 *   search=sharma          invoiceNumber / snapshot name / current customer name (ILIKE)
 *
 * EXAMPLE
 *   ?overdueOnly=true&sort=dueDate&limit=2
 *   -> { items: [ { invoiceNumber: "INV-001", dueDate: "2026-10-01", outstandingMinor: 100000, ... },
 *                 { invoiceNumber: "INV-004", dueDate: "2026-10-15", outstandingMinor: 25000, ... } ],
 *        meta: { page: 1, limit: 2, total: 7 } }
 */
export async function listInvoices(organizationId: string, query: ListQuery) {
  const conditions: SQL[] = [eq(invoices.organizationId, organizationId)];

  // These three can be overridden by the "*Only" shortcut flags further down.
  let documentStatus: InvoiceRow["documentStatus"] | undefined = query.documentStatus;
  let dueDateCondition: SQL | undefined;
  let outstandingPositive = false;

  if (query.customerId) conditions.push(eq(invoices.customerId, query.customerId));
  if (query.acknowledgementStatus) {
    conditions.push(eq(invoices.acknowledgementStatus, query.acknowledgementStatus));
  }

  if (query.dateFrom) conditions.push(gte(invoices.invoiceDate, query.dateFrom));
  if (query.dateTo) conditions.push(lte(invoices.invoiceDate, query.dateTo));

  if (query.paymentStatus === "paid") conditions.push(eq(invoices.outstandingMinor, 0));
  if (query.paymentStatus === "unpaid")
    conditions.push(sql`${invoices.outstandingMinor} = ${invoices.amountMinor}`);
  if (query.paymentStatus === "partial") {
    conditions.push(
      gt(invoices.outstandingMinor, 0),
      sql`${invoices.outstandingMinor} < ${invoices.amountMinor}`,
    );
  }

  if (query.search) {
    // escapeLike stops "%" / "_" typed by the user acting as wildcards.
    const pattern = `%${escapeLike(query.search)}%`;
    const matchingCustomers = db
      .select({ id: customers.id })
      .from(customers)
      .where(
        and(eq(customers.organizationId, organizationId), ilike(customers.displayName, pattern)),
      );
    conditions.push(
      or(
        ilike(invoices.invoiceNumber, pattern),
        sql`(${invoices.partySnapshot} ->> 'displayName') ilike ${pattern}`,
        inArray(invoices.customerId, matchingCustomers),
      )!,
    );
  }

  // "Today" is the UTC date, matching how dates are stored ("YYYY-MM-DD").
  const todayStr = new Date().toISOString().slice(0, 10);
  if (query.overdueOnly === "true") {
    documentStatus = "issued";
    outstandingPositive = true;
    dueDateCondition = lt(invoices.dueDate, todayStr);
  }
  if (query.dueTodayOnly === "true") {
    documentStatus = "issued";
    dueDateCondition = eq(invoices.dueDate, todayStr);
  }
  if (query.outstandingOnly === "true") {
    documentStatus = "issued";
    outstandingPositive = true;
  }

  if (query.excludeActiveRecovery === "true") {
    // invoiceIds is a uuid[] column on recovery_assignments, hence `= any(...)`.
    conditions.push(sql`not exists (
      select 1 from ${recoveryAssignments}
      where ${recoveryAssignments.organizationId} = ${organizationId}
        and ${recoveryAssignments.status} not in ('closed', 'fully_recovered')
        and ${invoices.id} = any(${recoveryAssignments.invoiceIds})
    )`);
  }

  if (documentStatus) conditions.push(eq(invoices.documentStatus, documentStatus));
  if (outstandingPositive) conditions.push(gt(invoices.outstandingMinor, 0));
  if (dueDateCondition) conditions.push(dueDateCondition);

  // "-dueDate" -> dueDate DESC.
  const descending = query.sort.startsWith("-");
  const sortColumn =
    invoiceSortColumns[
      (descending ? query.sort.slice(1) : query.sort) as keyof typeof invoiceSortColumns
    ];

  const where = and(...conditions);
  const skip = (query.page - 1) * query.limit;
  const [rows, total] = await Promise.all([
    db
      .select({
        invoice: invoices,
        customer: {
          id: customers.id,
          displayName: customers.displayName,
          companyName: customers.companyName,
        },
      })
      .from(invoices)
      .leftJoin(customers, eq(customers.id, invoices.customerId))
      .where(where)
      .orderBy(descending ? desc(sortColumn) : asc(sortColumn))
      .limit(query.limit)
      .offset(skip),
    db.$count(invoices, where),
  ]);

  return {
    items: rows.map((row) => presentInvoice(row.invoice, row.customer)),
    meta: { page: query.page, limit: query.limit, total },
  };
}

/**
 * One invoice with the customer's contact details populated. GET /api/v1/invoices/:id.
 *
 * EXAMPLE
 *   getInvoice("org-1", "e71d…") -> presentInvoice(...) with
 *     customer { id, displayName, companyName, gstin, billingAddress, phone, email }
 *   unknown id -> 404 NOT_FOUND "Invoice not found"
 */
export async function getInvoice(organizationId: string, invoiceId: string) {
  const [row] = await db
    .select({
      invoice: invoices,
      customer: {
        id: customers.id,
        displayName: customers.displayName,
        companyName: customers.companyName,
        gstin: customers.gstin,
        billingAddress: customers.billingAddress,
        phone: customers.phone,
        email: customers.email,
      },
    })
    .from(invoices)
    .leftJoin(customers, eq(customers.id, invoices.customerId))
    .where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, organizationId)))
    .limit(1);
  if (!row) {
    throw new AppError("NOT_FOUND", "Invoice not found", 404);
  }
  return presentInvoice(row.invoice, row.customer);
}

/**
 * Allowed acknowledgement moves: current status -> statuses it may change to.
 * e.g. "not_shared" -> "shared" is fine; "not_shared" -> "acknowledged" is rejected
 * (the invoice must be shared with the customer first).
 */
const validAckTransitions: Record<string, string[]> = {
  not_shared: ["shared", "disputed"],
  shared: ["acknowledged", "rejected", "disputed"],
  rejected: ["shared", "disputed"],
  acknowledged: ["disputed"],
  disputed: ["acknowledged", "shared"],
};

/**
 * Moves an issued invoice's acknowledgement status and records a history event.
 * POST /api/v1/invoices/:id/acknowledgements.
 *
 * Steps:
 *   1. Invoice must exist (404) and be "issued" (422).
 *   2. The move must be allowed by validAckTransitions (422).
 *   3. "acknowledged" needs proof: every fileAssetId must be an uploaded image in this org with
 *      purpose "acknowledgement_evidence" (422 VALIDATION_ERROR otherwise).
 *   4. ONE transaction: UPDATE invoices.acknowledgementStatus + INSERT invoice_acknowledgements row.
 *   5. Audit log with before/after status.
 *
 * EXAMPLE
 *   Body: { "status": "acknowledged", "responsiblePersonName": "R. Mehta",
 *           "responsiblePersonDesignation": "Accounts Head", "fileAssetIds": ["9a8b…"] }
 *   Returns: { invoice: presentInvoice(... acknowledgementStatus: "acknowledged"),
 *              acknowledgement: { id: "ak1", status: "acknowledged", eventAt: "…",
 *                                 responsiblePersonName: "R. Mehta",
 *                                 responsiblePersonDesignation: "Accounts Head", remarks: "" } }
 *   Errors:  422 INVALID_STATE "Cannot transition acknowledgement from 'not_shared' to 'acknowledged'"
 */
export async function updateAcknowledgement(
  actor: AuthContext,
  organizationId: string,
  invoiceId: string,
  input: UpdateAckInput,
  meta: RequestMeta,
) {
  // 1. Invoice must be issued.
  const invoice = await findInvoice(organizationId, invoiceId);
  if (!invoice) {
    throw new AppError("NOT_FOUND", "Invoice not found", 404);
  }

  if (invoice.documentStatus !== "issued") {
    throw new AppError("INVALID_STATE", "Acknowledgement applies only to issued invoices", 422);
  }

  // 2. Transition rule.
  const allowed = validAckTransitions[invoice.acknowledgementStatus] ?? [];
  if (!allowed.includes(input.status)) {
    throw new AppError(
      "INVALID_STATE",
      `Cannot transition acknowledgement from '${invoice.acknowledgementStatus}' to '${input.status}'`,
      422,
    );
  }

  // 3. Evidence check for "acknowledged": all ids must resolve to image files of the right purpose.
  if (input.status === "acknowledged") {
    if (!input.fileAssetIds?.length) {
      throw new AppError("VALIDATION_ERROR", "Upload the customer-signed invoice image", 422);
    }
    const evidence = await db
      .select({ id: fileAssets.id, mimeType: fileAssets.mimeType })
      .from(fileAssets)
      .where(
        and(
          inArray(fileAssets.id, input.fileAssetIds),
          eq(fileAssets.organizationId, organizationId),
          eq(fileAssets.purpose, "acknowledgement_evidence"),
        ),
      );
    if (
      evidence.length !== input.fileAssetIds.length ||
      evidence.some((file) => !file.mimeType.startsWith("image/"))
    ) {
      throw new AppError(
        "VALIDATION_ERROR",
        "Acknowledgement evidence must be an uploaded signed invoice image",
        422,
      );
    }
  }

  const before = invoice.acknowledgementStatus;

  // 4. Status + history row together.
  const { updatedInvoice, ackEvent } = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(invoices)
      .set({ acknowledgementStatus: input.status, updatedBy: actor.userId })
      .where(and(eq(invoices.id, invoice.id), eq(invoices.organizationId, organizationId)))
      .returning();

    const [event] = await tx
      .insert(invoiceAcknowledgements)
      .values({
        organizationId,
        invoiceId: invoice.id,
        status: input.status,
        eventAt: new Date(),
        responsiblePersonName: (input.responsiblePersonName ?? "").trim(),
        responsiblePersonDesignation: (input.responsiblePersonDesignation ?? "").trim(),
        remarks: (input.remarks ?? "").trim(),
        fileAssetIds: input.fileAssetIds ?? [],
        recordedBy: actor.userId,
      })
      .returning();

    return { updatedInvoice: updated ?? invoice, ackEvent: event };
  });

  // 5. Audit.
  await recordAudit({
    actor,
    action: "invoice.acknowledgement_updated",
    entityType: "invoice",
    entityId: invoice.id,
    organizationId,
    before: { acknowledgementStatus: before },
    after: { acknowledgementStatus: input.status },
    meta,
  });

  return {
    invoice: presentInvoice(updatedInvoice),
    acknowledgement: {
      id: ackEvent.id,
      status: ackEvent.status,
      eventAt: ackEvent.eventAt,
      responsiblePersonName: ackEvent.responsiblePersonName,
      responsiblePersonDesignation: ackEvent.responsiblePersonDesignation,
      remarks: ackEvent.remarks,
    },
  };
}

/**
 * Acknowledgement history of one invoice, newest first, with evidence files and recorder name.
 * GET /api/v1/invoices/:id/acknowledgements. Uses 2 queries total (history + all files at once).
 *
 * EXAMPLE OUTPUT
 *   [ { "id": "ak2", "status": "acknowledged", "eventAt": "…",
 *       "responsiblePersonName": "R. Mehta", "responsiblePersonDesignation": "Accounts Head",
 *       "remarks": "", "files": [ { "id": "9a8b…", "originalFilename": "signed-inv-001.jpg" } ],
 *       "recordedBy": { "id": "u1", "name": "Asha" }, "createdAt": "…" },
 *     { "id": "ak1", "status": "shared", ..., "files": [] } ]
 */
export async function getAcknowledgementHistory(organizationId: string, invoiceId: string) {
  const history = await db
    .select({
      ack: invoiceAcknowledgements,
      recordedBy: { id: users.id, name: users.name },
    })
    .from(invoiceAcknowledgements)
    .leftJoin(users, eq(users.id, invoiceAcknowledgements.recordedBy))
    .where(
      and(
        eq(invoiceAcknowledgements.organizationId, organizationId),
        eq(invoiceAcknowledgements.invoiceId, invoiceId),
      ),
    )
    .orderBy(desc(invoiceAcknowledgements.createdAt));

  // Populate file assets (missing files are dropped, as Mongoose populate did).
  const fileIds = [...new Set(history.flatMap((item) => item.ack.fileAssetIds))];
  const files = fileIds.length
    ? await db
        .select({ id: fileAssets.id, originalFilename: fileAssets.originalFilename })
        .from(fileAssets)
        .where(inArray(fileAssets.id, fileIds))
    : [];
  const filesById = new Map(files.map((file) => [file.id, file]));

  return history.map(({ ack: item, recordedBy }) => ({
    id: item.id,
    status: item.status,
    eventAt: item.eventAt,
    responsiblePersonName: item.responsiblePersonName,
    responsiblePersonDesignation: item.responsiblePersonDesignation,
    remarks: item.remarks,
    files: item.fileAssetIds
      .map((fileId) => filesById.get(fileId))
      .filter((file): file is { id: string; originalFilename: string } => Boolean(file))
      .map((file) => ({
        id: file.id,
        originalFilename: file.originalFilename ?? "Acknowledgement evidence",
      })),
    recordedBy: recordedBy ? { id: recordedBy.id, name: recordedBy.name } : null,
    createdAt: item.createdAt,
  }));
}
