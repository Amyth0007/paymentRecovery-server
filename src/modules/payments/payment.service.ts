/**
 * ============================================================================
 * PAYMENT SERVICE  —  records money received and applies it to invoices
 * ============================================================================
 *
 * WHERE IT SITS
 *   app.ts ──► payment.routes.ts ──► payment.service.ts ──► PostgreSQL
 *   (mounted at /api/v1/payments)
 *
 * TABLES TOUCHED
 *   payments            one row per payment. kind = "collection" (money in) or
 *                       "reversal" (undo of a collection). Unique on
 *                       (organizationId, idempotencyKey) so a retried request
 *                       can never create a second payment.
 *   payment_allocations which invoice(s) a payment was applied to, and how much.
 *                       `position` keeps the order the user entered them in.
 *   invoices            `outstandingMinor` goes DOWN on a collection and back
 *                       UP on a reversal.
 *   ledger_entries      append-only money history per invoice. Never updated,
 *                       never deleted. Signed amounts:
 *                         invoice_issued      +150000   (invoice.service.ts)
 *                         payment_allocation   -50000   (createPayment)
 *                         payment_reversal     +50000   (reversePayment)
 *
 * MONEY
 *   Every amount is an integer in minor units (paise): 150000 = ₹1,500.00.
 *   There is no floating point anywhere in the money path. Only "principal"
 *   is used as a bucket today ("interest" exists in the ledger enum for later).
 *
 * WORKED EXAMPLE (one invoice, one part payment, then a reversal)
 *   Invoice INV-001 issued for 150000     -> outstanding 150000
 *   createPayment 50000 against INV-001   -> outstanding 100000, ledger -50000
 *   reversePayment on that payment        -> outstanding 150000, ledger +50000
 * ============================================================================
 */
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import type { AuthContext } from "../../common/auth/auth-context.js";
import { AppError } from "../../common/errors/app-error.js";
import { isDuplicateKey } from "../../common/utils/db.js";
import { db, type DbOrTx } from "../../database/connection.js";
import {
  customers,
  invoices,
  ledgerEntries,
  paymentAllocations,
  payments,
  users,
} from "../../database/schema.js";
import { recordAudit, type RequestMeta } from "../audit-logs/audit.service.js";
import type {
  createPaymentSchema,
  paymentListQuerySchema,
  reversePaymentSchema,
} from "./payment.schemas.js";

type CreatePaymentInput = z.infer<typeof createPaymentSchema>;
type ReverseInput = z.infer<typeof reversePaymentSchema>;
type ListQuery = z.infer<typeof paymentListQuerySchema>;
type PaymentRow = typeof payments.$inferSelect;

/** A payment allocation as it used to be embedded on the payment document. */
export type PaymentAllocationView = {
  invoiceId: string;
  bucket: string;
  amountMinor: number;
  /** Present only when the invoice reference was populated. */
  invoiceNumber?: string;
};

type PopulatedCustomer = { id: string; displayName: string; companyName: string };

/**
 * Builds the payment DTO (the JSON shape the client receives). `allocations` come from the
 * `paymentAllocations` child table (ordered by position). Pass `customer` to reproduce the old
 * populated `customerId` output.
 *
 * EXAMPLE OUTPUT
 *   {
 *     "id": "5b1f…", "customerId": "a3c9…",
 *     "customer": { "id": "a3c9…", "displayName": "Sharma Traders", "companyName": "Sharma Traders Pvt Ltd" },
 *     "kind": "collection", "reversesPaymentId": null,
 *     "paymentReference": "NEFT-8841", "paymentDate": "2026-11-20", "mode": "bank_transfer",
 *     "transactionReference": "UTR123", "amountMinor": 50000, "currency": "INR",
 *     "allocations": [{ "invoiceId": "e71d…", "invoiceNumber": "INV-001", "bucket": "principal", "amountMinor": 50000 }],
 *     "fileAssetIds": [], "remarks": "", "status": "posted",
 *     "idempotencyKey": "3e0a…", "reversedAt": null, "createdAt": "2026-11-20T10:15:00.000Z"
 *   }
 *   (`customer` is undefined, so dropped from JSON, when not passed.)
 */
export function presentPayment(
  payment: PaymentRow,
  allocations: PaymentAllocationView[],
  customer?: PopulatedCustomer | null,
) {
  return {
    id: payment.id,
    customerId: payment.customerId,
    customer: customer
      ? {
          id: customer.id,
          displayName: customer.displayName,
          companyName: customer.companyName,
        }
      : undefined,
    kind: payment.kind,
    reversesPaymentId: payment.reversesPaymentId ?? null,
    paymentReference: payment.paymentReference,
    paymentDate: payment.paymentDate,
    mode: payment.mode,
    transactionReference: payment.transactionReference ?? "",
    amountMinor: payment.amountMinor,
    currency: payment.currency,
    allocations: allocations.map((a) => ({
      invoiceId: a.invoiceId,
      invoiceNumber: a.invoiceNumber,
      bucket: a.bucket,
      amountMinor: a.amountMinor,
    })),
    fileAssetIds: payment.fileAssetIds ?? [],
    remarks: payment.remarks ?? "",
    status: payment.status,
    idempotencyKey: payment.idempotencyKey,
    reversedAt: payment.reversedAt ?? null,
    createdAt: payment.createdAt,
  };
}

/**
 * Loads allocations for the given payments in ONE query, grouped by payment id and ordered by
 * position (avoids an N+1 query per payment on list pages).
 *
 * EXAMPLE
 *   loadAllocations(["p1", "p2"], { withInvoiceNumber: true })
 *   -> Map {
 *        "p1" => [{ invoiceId: "i1", bucket: "principal", amountMinor: 50000, invoiceNumber: "INV-001" }],
 *        "p2" => [{ invoiceId: "i2", bucket: "principal", amountMinor: 20000, invoiceNumber: "INV-007" }]
 *      }
 *   A payment with no allocations is simply absent from the Map.
 */
async function loadAllocations(
  paymentIds: string[],
  options: { withInvoiceNumber?: boolean } = {},
  executor: DbOrTx = db,
): Promise<Map<string, PaymentAllocationView[]>> {
  const grouped = new Map<string, PaymentAllocationView[]>();
  if (!paymentIds.length) return grouped;

  const rows = await executor
    .select({
      paymentId: paymentAllocations.paymentId,
      invoiceId: paymentAllocations.invoiceId,
      bucket: paymentAllocations.bucket,
      amountMinor: paymentAllocations.amountMinor,
      invoiceNumber: invoices.invoiceNumber,
    })
    .from(paymentAllocations)
    .leftJoin(invoices, eq(invoices.id, paymentAllocations.invoiceId))
    .where(inArray(paymentAllocations.paymentId, paymentIds))
    .orderBy(asc(paymentAllocations.paymentId), asc(paymentAllocations.position));

  for (const row of rows) {
    const allocation: PaymentAllocationView = {
      invoiceId: row.invoiceId,
      bucket: row.bucket,
      amountMinor: row.amountMinor,
    };
    // invoiceNumber is only added when asked for, so create/reverse responses keep their old shape.
    if (options.withInvoiceNumber && row.invoiceNumber != null)
      allocation.invoiceNumber = row.invoiceNumber;
    const list = grouped.get(row.paymentId) ?? [];
    list.push(allocation);
    grouped.set(row.paymentId, list);
  }
  return grouped;
}

/** Re-reads a payment's allocations and builds the DTO without the customer object (used for idempotent replays). */
async function presentUnpopulatedPayment(payment: PaymentRow) {
  const allocations = await loadAllocations([payment.id]);
  return presentPayment(payment, allocations.get(payment.id) ?? []);
}

/**
 * Looks up an earlier payment (collection OR reversal) submitted with the same idempotency key in
 * this organization. Returns the row or null.
 */
async function findPaymentByIdempotencyKey(organizationId: string, idempotencyKey: string) {
  const [payment] = await db
    .select()
    .from(payments)
    .where(
      and(eq(payments.organizationId, organizationId), eq(payments.idempotencyKey, idempotencyKey)),
    )
    .limit(1);
  return payment ?? null;
}

/**
 * Records a customer payment (a "collection") and applies it to one or more issued invoices.
 * Called by POST /api/v1/payments.
 *
 * ---------------------------------------------------------------------------
 * STEP-BY-STEP WALK-THROUGH (core money flow)
 * ---------------------------------------------------------------------------
 *   1. Idempotency check. The route passes the `Idempotency-Key` header (or a
 *      fresh UUID). If a payment with that key already exists:
 *        - same customerId + amountMinor -> return the stored payment (a safe
 *          retry, e.g. the user double-clicked or the network dropped)
 *        - different payload             -> 409 IDEMPOTENCY_CONFLICT
 *   2. The customer must exist in this org and be "active"       (else 404).
 *   3. Pure validation of the request body (no DB):
 *        - sum(allocations.amountMinor) must equal amountMinor   (else 422)
 *        - each invoice may appear only once                     (else 422)
 *   4. Load every target invoice in ONE query. Each must belong to this
 *      customer and be "issued" (not draft / cancelled)          (else 422),
 *      and no allocation may exceed that invoice's outstanding   (else 422).
 *   5. ONE transaction (all-or-nothing):
 *        a. INSERT payments row          (kind "collection", status "posted")
 *        b. INSERT payment_allocations   (one row per invoice, with position)
 *        c. UPDATE invoices SET outstanding = outstanding - amount
 *           WHERE outstanding >= amount   <- guarded decrement. If a parallel
 *           payment already consumed the balance, 0 rows match -> 422 and the
 *           whole transaction rolls back. This is what stops over-collection.
 *        d. INSERT ledger_entries        (type "payment_allocation", NEGATIVE)
 *   6. If the INSERT hit the unique (organizationId, idempotencyKey) index
 *      (two identical requests raced past step 1), re-read the winner and
 *      replay it, or 409 if the payload differs.
 *   7. Write an audit log ("payment.recorded") and return the DTO.
 *
 * EXAMPLE
 *   Request:  POST /api/v1/payments   Idempotency-Key: 3e0a…
 *     { "customerId": "a3c9…", "paymentReference": "NEFT-8841", "paymentDate": "2026-11-20",
 *       "mode": "bank_transfer", "amountMinor": 80000,
 *       "allocations": [ { "invoiceId": "e71d…", "amountMinor": 50000 },     // INV-001 ₹500
 *                        { "invoiceId": "f02b…", "amountMinor": 30000 } ] }  // INV-002 ₹300
 *   DB effect: INV-001 outstanding 150000 -> 100000, INV-002 30000 -> 0,
 *              2 ledger rows (-50000, -30000), 2 allocation rows, 1 payment row.
 *   Returns:  presentPayment(...) with kind "collection", amountMinor 80000 (₹800.00).
 *   Errors:   422 VALIDATION_ERROR "Sum of allocations (₹700.00) must equal payment amount (₹800.00)"
 *             422 INVALID_STATE    "Allocation of ₹600.00 exceeds invoice INV-002 outstanding balance of ₹300.00"
 *             409 IDEMPOTENCY_CONFLICT (same key, different amount/customer)
 */
export async function createPayment(
  actor: AuthContext,
  organizationId: string,
  input: CreatePaymentInput,
  idempotencyKey: string,
  meta: RequestMeta,
) {
  // 1 + 2. The idempotency lookup and the customer lookup are independent reads on the global
  //        pool, so run them together. Results are still checked in the original order
  //        (idempotent replay wins over a now-archived customer).
  const [existing, [customer]] = await Promise.all([
    findPaymentByIdempotencyKey(organizationId, idempotencyKey),
    db
      .select({ id: customers.id })
      .from(customers)
      .where(
        and(
          eq(customers.id, input.customerId),
          eq(customers.organizationId, organizationId),
          eq(customers.status, "active"),
        ),
      )
      .limit(1),
  ]);

  // 1. Check idempotency key
  if (existing) {
    if (existing.amountMinor === input.amountMinor && existing.customerId === input.customerId) {
      return presentUnpopulatedPayment(existing);
    }
    throw new AppError(
      "IDEMPOTENCY_CONFLICT",
      "A payment was already submitted with this idempotency key but different payload",
      409,
    );
  }

  // 2. Validate customer
  if (!customer) {
    throw new AppError("NOT_FOUND", "Customer not found or not active", 404);
  }

  // 3. Verify total sum matches sum of allocations
  //    e.g. amountMinor 80000 vs allocations [50000, 30000] -> 80000, OK.
  const allocSum = input.allocations.reduce((sum, a) => sum + a.amountMinor, 0);
  if (allocSum !== input.amountMinor) {
    throw new AppError(
      "VALIDATION_ERROR",
      `Sum of allocations (₹${(allocSum / 100).toFixed(2)}) must equal payment amount (₹${(input.amountMinor / 100).toFixed(2)})`,
      422,
    );
  }

  const invoiceIds = input.allocations.map((a) => a.invoiceId);
  if (new Set(invoiceIds).size !== invoiceIds.length) {
    throw new AppError("VALIDATION_ERROR", "Allocate each invoice only once", 422);
  }

  // 4. Load all target invoices in one query; any missing / foreign / non-issued invoice
  //    makes the count differ from the request.
  const invoiceRows = await db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      outstandingMinor: invoices.outstandingMinor,
    })
    .from(invoices)
    .where(
      and(
        inArray(invoices.id, invoiceIds),
        eq(invoices.organizationId, organizationId),
        eq(invoices.customerId, customer.id),
        eq(invoices.documentStatus, "issued"),
      ),
    );

  if (invoiceRows.length !== invoiceIds.length) {
    throw new AppError(
      "INVALID_STATE",
      "One or more invoices do not exist, do not belong to this customer, or are not issued",
      422,
    );
  }

  // Early, friendly over-allocation check. The guarded UPDATE in step 5c is the real safety net.
  const invoiceMap = new Map(invoiceRows.map((inv) => [inv.id, inv]));
  for (const alloc of input.allocations) {
    const inv = invoiceMap.get(alloc.invoiceId)!;
    if (alloc.amountMinor > inv.outstandingMinor) {
      throw new AppError(
        "INVALID_STATE",
        `Allocation of ₹${(alloc.amountMinor / 100).toFixed(2)} exceeds invoice ${inv.invoiceNumber} outstanding balance of ₹${(inv.outstandingMinor / 100).toFixed(2)}`,
        422,
      );
    }
  }

  // Response allocations are built from the input (same order as stored `position`).
  const allocationViews: PaymentAllocationView[] = input.allocations.map((a) => ({
    invoiceId: a.invoiceId,
    bucket: "principal",
    amountMinor: a.amountMinor,
  }));

  // 5. Write everything in one transaction.
  let createdPayment: PaymentRow;
  try {
    createdPayment = await db.transaction(async (tx) => {
      // 5a. The payment header row.
      const [payment] = await tx
        .insert(payments)
        .values({
          organizationId,
          customerId: customer.id,
          kind: "collection",
          reversesPaymentId: null,
          paymentReference: input.paymentReference.trim(),
          paymentDate: input.paymentDate,
          mode: input.mode,
          transactionReference: (input.transactionReference ?? "").trim(),
          amountMinor: input.amountMinor,
          currency: "INR",
          fileAssetIds: input.fileAssetIds ?? [],
          remarks: (input.remarks ?? "").trim(),
          status: "posted",
          idempotencyKey,
          reversedAt: null,
          recordedBy: actor.userId,
        })
        .returning();

      // 5b. One allocation row per invoice, e.g. { position: 0, invoiceId: "e71d…", amountMinor: 50000 }.
      await tx.insert(paymentAllocations).values(
        input.allocations.map((a, position) => ({
          paymentId: payment.id,
          organizationId,
          position,
          invoiceId: a.invoiceId,
          bucket: "principal" as const,
          amountMinor: a.amountMinor,
        })),
      );

      // 5c. Guarded decrement: only succeeds while outstanding >= amount, so two concurrent
      //     payments can never push an invoice below zero. Row-by-row on purpose so the error
      //     can name the invoice that ran out.
      for (const alloc of input.allocations) {
        const inv = invoiceMap.get(alloc.invoiceId)!;
        const updated = await tx
          .update(invoices)
          .set({
            outstandingMinor: sql`${invoices.outstandingMinor} - ${alloc.amountMinor}`,
            updatedBy: actor.userId,
          })
          .where(
            and(
              eq(invoices.id, inv.id),
              eq(invoices.organizationId, organizationId),
              eq(invoices.documentStatus, "issued"),
              gte(invoices.outstandingMinor, alloc.amountMinor),
            ),
          )
          .returning({ id: invoices.id });
        if (updated.length !== 1) {
          throw new AppError(
            "INVALID_STATE",
            `Invoice ${inv.invoiceNumber} no longer has enough outstanding balance`,
            422,
          );
        }
      }

      // 5d. Ledger: money received is recorded as a NEGATIVE amount against the invoice
      //     (e.g. -50000), so sum(ledger for an invoice) == its outstandingMinor.
      await tx.insert(ledgerEntries).values(
        input.allocations.map((alloc) => ({
          organizationId,
          customerId: customer.id,
          invoiceId: alloc.invoiceId,
          bucket: "principal" as const,
          type: "payment_allocation" as const,
          amountMinor: -alloc.amountMinor,
          paymentId: payment.id,
          effectiveDate: input.paymentDate,
          recordedBy: actor.userId,
        })),
      );

      return payment;
    });
  } catch (error) {
    // 6. Lost a race on the unique idempotency index: replay the winner if it is the same request.
    if (isDuplicateKey(error)) {
      const duplicate = await findPaymentByIdempotencyKey(organizationId, idempotencyKey);
      if (
        duplicate &&
        duplicate.amountMinor === input.amountMinor &&
        duplicate.customerId === input.customerId
      ) {
        return presentUnpopulatedPayment(duplicate);
      }
      throw new AppError("IDEMPOTENCY_CONFLICT", "This payment request was already submitted", 409);
    }
    throw error;
  }

  // 7. Audit trail (outside the transaction: the payment is already committed).
  await recordAudit({
    actor,
    action: "payment.recorded",
    entityType: "payment",
    entityId: createdPayment.id,
    organizationId,
    after: {
      paymentReference: input.paymentReference,
      amountMinor: input.amountMinor,
      mode: input.mode,
    },
    meta,
  });

  return presentPayment(createdPayment, allocationViews);
}

/**
 * Reverses (undoes) a collection payment. The original row is never deleted: it is marked
 * `reversedAt`, and a NEW payment row with kind "reversal" mirrors it. Called by
 * POST /api/v1/payments/:id/reverse.
 *
 * ---------------------------------------------------------------------------
 * STEP-BY-STEP WALK-THROUGH (core money flow)
 * ---------------------------------------------------------------------------
 *   1. Idempotency check on the request key. If a reversal with this key
 *      exists and it reverses THIS payment -> return it (safe retry).
 *      If the key was used for anything else -> 409 IDEMPOTENCY_CONFLICT.
 *   2. Load the original payment (404 if not in this org). It must be a
 *      "collection" (422) and not already reversed (409 CONFLICT).
 *   3. Load its allocations (which invoices got how much).
 *   4. ONE transaction:
 *        a. "Claim" the original: UPDATE payments SET reversedAt = now
 *           WHERE reversedAt IS NULL. If 0 rows -> someone reversed it in
 *           parallel -> 409 CONFLICT, nothing else is written.
 *        b. INSERT the reversal payment (kind "reversal", same amount,
 *           paymentReference "REV-<original>", paymentDate = today UTC).
 *        c. INSERT the same allocations under the reversal payment.
 *        d. UPDATE invoices SET outstanding = outstanding + amount
 *           (gives the balance back; 404 if an invoice disappeared).
 *        e. INSERT ledger_entries type "payment_reversal" (POSITIVE amount).
 *   5. On a duplicate-key race for the idempotency key, replay the winner.
 *   6. Audit log ("payment.reversed") and return the reversal DTO.
 *
 * EXAMPLE
 *   Request:  POST /api/v1/payments/5b1f…/reverse   { "reason": "Cheque bounced" }
 *   DB effect: original.reversedAt set; new payment { kind: "reversal",
 *              reversesPaymentId: "5b1f…", amountMinor: 50000, paymentReference: "REV-NEFT-8841",
 *              remarks: "Reversal: Cheque bounced" }; INV-001 outstanding 100000 -> 150000;
 *              ledger +50000 (payment_reversal).
 *   Errors:   404 NOT_FOUND "Payment not found"
 *             422 INVALID_STATE "Only collection payments can be reversed"
 *             409 CONFLICT "This payment has already been reversed"
 */
export async function reversePayment(
  actor: AuthContext,
  organizationId: string,
  paymentId: string,
  input: ReverseInput,
  idempotencyKey: string,
  meta: RequestMeta,
) {
  // Returns the earlier reversal for this key if it targets this payment, null if the key is
  // unused, or throws 409 if the key belongs to some other payment.
  const replayPriorReversal = async () => {
    const priorReversal = await findPaymentByIdempotencyKey(organizationId, idempotencyKey);
    if (!priorReversal) return null;
    if (priorReversal.reversesPaymentId === paymentId) {
      return presentUnpopulatedPayment(priorReversal);
    }
    throw new AppError("IDEMPOTENCY_CONFLICT", "This reversal request key was already used", 409);
  };

  // 1. Idempotent replay.
  const prior = await replayPriorReversal();
  if (prior) return prior;

  // 2. Load + validate the original payment.
  const [original] = await db
    .select()
    .from(payments)
    .where(and(eq(payments.id, paymentId), eq(payments.organizationId, organizationId)))
    .limit(1);
  if (!original) {
    throw new AppError("NOT_FOUND", "Payment not found", 404);
  }

  if (original.kind !== "collection") {
    throw new AppError("INVALID_STATE", "Only collection payments can be reversed", 422);
  }

  if (original.reversedAt) {
    throw new AppError("CONFLICT", "This payment has already been reversed", 409);
  }

  // 3. What to give back, e.g. [{ invoiceId: "e71d…", bucket: "principal", amountMinor: 50000 }].
  const originalAllocations = (await loadAllocations([original.id])).get(original.id) ?? [];
  const reversedAt = new Date();
  // "YYYY-MM-DD" in UTC, e.g. "2026-11-29".
  const paymentDate = new Date().toISOString().slice(0, 10);

  let reversalPayment: PaymentRow;
  try {
    reversalPayment = await db.transaction(async (tx) => {
      // 4a. Atomic claim: only one concurrent reversal can flip reversedAt from NULL.
      const [claimedOriginal] = await tx
        .update(payments)
        .set({ reversedAt })
        .where(
          and(
            eq(payments.id, original.id),
            eq(payments.organizationId, organizationId),
            eq(payments.kind, "collection"),
            isNull(payments.reversedAt),
          ),
        )
        .returning({ id: payments.id });
      if (!claimedOriginal) {
        throw new AppError("CONFLICT", "This payment has already been reversed", 409);
      }

      // 4b. Mirror payment row that documents the reversal.
      const [reversal] = await tx
        .insert(payments)
        .values({
          organizationId,
          customerId: original.customerId,
          kind: "reversal",
          reversesPaymentId: original.id,
          paymentReference: `REV-${original.paymentReference}`.trim(),
          paymentDate,
          mode: original.mode,
          transactionReference: original.transactionReference,
          amountMinor: original.amountMinor,
          currency: original.currency,
          fileAssetIds: [],
          remarks: `Reversal: ${input.reason}`.trim(),
          status: "posted",
          idempotencyKey,
          reversedAt: null,
          recordedBy: actor.userId,
        })
        .returning();

      // 4c. Same allocations (positive amounts), now owned by the reversal payment.
      if (originalAllocations.length) {
        await tx.insert(paymentAllocations).values(
          originalAllocations.map((alloc, position) => ({
            paymentId: reversal.id,
            organizationId,
            position,
            invoiceId: alloc.invoiceId,
            bucket: "principal" as const,
            amountMinor: alloc.amountMinor,
          })),
        );
      }

      // 4d. Restore each invoice's outstanding balance.
      for (const alloc of originalAllocations) {
        const updated = await tx
          .update(invoices)
          .set({ outstandingMinor: sql`${invoices.outstandingMinor} + ${alloc.amountMinor}` })
          .where(and(eq(invoices.id, alloc.invoiceId), eq(invoices.organizationId, organizationId)))
          .returning({ id: invoices.id });
        if (updated.length !== 1) {
          throw new AppError("NOT_FOUND", "An invoice from this payment no longer exists", 404);
        }
      }

      // 4e. Ledger: POSITIVE amount cancels the earlier negative payment_allocation entry.
      if (originalAllocations.length) {
        await tx.insert(ledgerEntries).values(
          originalAllocations.map((alloc) => ({
            organizationId,
            customerId: original.customerId,
            invoiceId: alloc.invoiceId,
            bucket: "principal" as const,
            type: "payment_reversal" as const,
            amountMinor: alloc.amountMinor,
            paymentId: reversal.id,
            effectiveDate: paymentDate,
            recordedBy: actor.userId,
          })),
        );
      }

      return reversal;
    });
  } catch (error) {
    if (isDuplicateKey(error)) {
      // 5. A concurrent request with the same idempotency key won the race.
      const replay = await replayPriorReversal();
      if (replay) return replay;
    }
    throw error;
  }

  // 6. Audit is recorded against the ORIGINAL payment id.
  await recordAudit({
    actor,
    action: "payment.reversed",
    entityType: "payment",
    entityId: original.id,
    organizationId,
    reason: input.reason,
    after: { reversalPaymentId: reversalPayment.id },
    meta,
  });

  return presentPayment(
    reversalPayment,
    originalAllocations.map(({ invoiceId, bucket, amountMinor }) => ({
      invoiceId,
      bucket,
      amountMinor,
    })),
  );
}

/**
 * Paginated payment list for GET /api/v1/payments.
 *
 * Steps: build WHERE from filters -> run page query + total count in parallel -> load all
 * allocations for the page in one query -> map to DTOs.
 *
 * EXAMPLE
 *   query: { page: 1, limit: 20, customerId: "a3c9…", kind: "collection", sort: "-paymentDate" }
 *   returns: {
 *     items: [ presentPayment(...) with `customer` and allocations[].invoiceNumber populated ],
 *     meta:  { page: 1, limit: 20, total: 3 }
 *   }
 *   The route sends it as { success: true, data: items, meta }.
 */
export async function listPayments(organizationId: string, query: ListQuery) {
  const conditions: SQL[] = [eq(payments.organizationId, organizationId)];

  if (query.customerId) conditions.push(eq(payments.customerId, query.customerId));
  if (query.kind) conditions.push(eq(payments.kind, query.kind));
  if (query.invoiceId) {
    // "Payments that touched this invoice": subquery over payment_allocations.
    conditions.push(
      inArray(
        payments.id,
        db
          .select({ paymentId: paymentAllocations.paymentId })
          .from(paymentAllocations)
          .where(
            and(
              eq(paymentAllocations.organizationId, organizationId),
              eq(paymentAllocations.invoiceId, query.invoiceId),
            ),
          ),
      ),
    );
  }
  if (query.fromDate) conditions.push(gte(payments.paymentDate, query.fromDate));
  if (query.toDate) conditions.push(lte(payments.paymentDate, query.toDate));

  // "-paymentDate" -> paymentDate DESC; anything other than paymentDate sorts by createdAt.
  const descending = query.sort.startsWith("-");
  const sortColumn =
    (descending ? query.sort.slice(1) : query.sort) === "paymentDate"
      ? payments.paymentDate
      : payments.createdAt;

  const where = and(...conditions);
  const skip = (query.page - 1) * query.limit;
  const [rows, total] = await Promise.all([
    db
      .select({
        payment: payments,
        customer: {
          id: customers.id,
          displayName: customers.displayName,
          companyName: customers.companyName,
        },
      })
      .from(payments)
      .leftJoin(customers, eq(customers.id, payments.customerId))
      .where(where)
      .orderBy(descending ? desc(sortColumn) : asc(sortColumn))
      .limit(query.limit)
      .offset(skip),
    db.$count(payments, where),
  ]);

  const allocations = await loadAllocations(
    rows.map((row) => row.payment.id),
    { withInvoiceNumber: true },
  );

  return {
    items: rows.map((row) =>
      presentPayment(row.payment, allocations.get(row.payment.id) ?? [], row.customer),
    ),
    meta: { page: query.page, limit: query.limit, total },
  };
}

/**
 * One payment with its customer and allocations (invoice numbers included).
 * GET /api/v1/payments/:id.
 *
 * EXAMPLE
 *   getPayment("org-1", "5b1f…") -> presentPayment(...) (see example on presentPayment)
 *   unknown id / other org       -> throws AppError 404 NOT_FOUND "Payment not found"
 */
export async function getPayment(organizationId: string, paymentId: string) {
  const [row] = await db
    .select({
      payment: payments,
      customer: {
        id: customers.id,
        displayName: customers.displayName,
        companyName: customers.companyName,
      },
    })
    .from(payments)
    .leftJoin(customers, eq(customers.id, payments.customerId))
    .where(and(eq(payments.id, paymentId), eq(payments.organizationId, organizationId)))
    .limit(1);

  if (!row) {
    throw new AppError("NOT_FOUND", "Payment not found", 404);
  }
  const allocations = await loadAllocations([row.payment.id], { withInvoiceNumber: true });
  return presentPayment(row.payment, allocations.get(row.payment.id) ?? [], row.customer);
}

/**
 * The money history of one invoice, oldest first. GET /api/v1/payments/invoices/:invoiceId/ledger.
 * Running these amounts in order reproduces the invoice's current outstandingMinor.
 *
 * EXAMPLE OUTPUT
 *   [
 *     { "id": "l1", "bucket": "principal", "type": "invoice_issued",     "amountMinor": 150000,
 *       "effectiveDate": "2026-11-01", "payment": null,
 *       "recordedBy": { "id": "u1", "name": "Asha" }, "createdAt": "…" },
 *     { "id": "l2", "bucket": "principal", "type": "payment_allocation", "amountMinor": -50000,
 *       "effectiveDate": "2026-11-20", "payment": { "id": "5b1f…", "reference": "NEFT-8841" },
 *       "recordedBy": { "id": "u1", "name": "Asha" }, "createdAt": "…" }
 *   ]                                                 // 150000 - 50000 = 100000 outstanding
 *   An unknown invoice id simply returns [].
 */
export async function getInvoiceLedger(organizationId: string, invoiceId: string) {
  const entries = await db
    .select({
      entry: ledgerEntries,
      payment: { id: payments.id, paymentReference: payments.paymentReference },
      recordedBy: { id: users.id, name: users.name },
    })
    .from(ledgerEntries)
    .leftJoin(payments, eq(payments.id, ledgerEntries.paymentId))
    .leftJoin(users, eq(users.id, ledgerEntries.recordedBy))
    .where(
      and(eq(ledgerEntries.organizationId, organizationId), eq(ledgerEntries.invoiceId, invoiceId)),
    )
    .orderBy(asc(ledgerEntries.createdAt));

  return entries.map(({ entry: e, payment, recordedBy }) => ({
    id: e.id,
    bucket: e.bucket,
    type: e.type,
    amountMinor: e.amountMinor,
    effectiveDate: e.effectiveDate,
    payment: payment ? { id: payment.id, reference: payment.paymentReference } : null,
    recordedBy: recordedBy ? { id: recordedBy.id, name: recordedBy.name } : null,
    createdAt: e.createdAt,
  }));
}
