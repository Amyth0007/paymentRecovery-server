import { and, asc, desc, eq, ilike, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import type { AuthContext } from "../../common/auth/auth-context.js";
import { AppError } from "../../common/errors/app-error.js";
import { escapeLike, isDuplicateKey } from "../../common/utils/db.js";
import { calendarDate } from "../../common/utils/calendar-date.js";
import { db, type DbOrTx, type Transaction } from "../../database/connection.js";
import {
  auditLogs,
  fileAssets,
  jobWorkBills,
  jobWorkDefectCategories,
  jobWorkDispatchItems,
  jobWorkDispatches,
  jobWorkInspections,
  jobWorkOrderItems,
  jobWorkOrders,
  jobWorkPayments,
  jobWorkReceiptItems,
  jobWorkReceipts,
  jobWorkReconciliations,
  jobWorkServiceCategories,
  jobWorkVendors,
  jobWorkCounters,
  organizations,
  users,
  type Address,
  type JobWorkBankDetails,
} from "../../database/schema.js";
import { recordAudit, type RequestMeta } from "../audit-logs/audit.service.js";
import { deleteJobWorkFile } from "../files/files.service.js";
import {
  DEFAULT_DEFECTS,
  DEFAULT_SERVICES,
  DISPATCHABLE,
  billStatus,
  canTransition,
  inspectionStatus,
  progressStatus,
  qtyEqual,
  roundQty,
  type OrderStatus,
} from "./job-work.calc.js";
import type { z } from "zod";
import type {
  billBodySchema,
  dispatchBodySchema,
  inspectionBodySchema,
  listQuerySchema,
  orderBodySchema,
  paymentBodySchema,
  receiptBodySchema,
  reconciliationBodySchema,
  reportQuerySchema,
  vendorBodySchema,
} from "./job-work.schemas.js";

type ListQuery = z.infer<typeof listQuerySchema>;
type VendorBody = z.infer<typeof vendorBodySchema>;
type OrderBody = z.infer<typeof orderBodySchema>;
type DispatchBody = z.infer<typeof dispatchBodySchema>;
type ReceiptBody = z.infer<typeof receiptBodySchema>;
type InspectionBody = z.infer<typeof inspectionBodySchema>;
type BillBody = z.infer<typeof billBodySchema>;
type PaymentBody = z.infer<typeof paymentBodySchema>;

const EMPTY_ADDRESS: Address = { line1: "", line2: "", city: "", state: "", postalCode: "", country: "India" };
const EMPTY_BANK: JobWorkBankDetails = { accountName: "", accountNumber: "", ifsc: "", bankName: "" };

function pageMeta(query: { page: number; limit: number }, total: number) {
  return { page: query.page, limit: query.limit, total };
}

function normalizeGst(value: string) {
  const gst = value.trim().toUpperCase();
  if (gst && !/^[0-9A-Z]{15}$/.test(gst)) throw new AppError("VALIDATION_ERROR", "GST number must be 15 letters or digits", 400);
  return gst;
}

function normalizePan(value: string) {
  const pan = value.trim().toUpperCase();
  if (pan && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) throw new AppError("VALIDATION_ERROR", "PAN number is not valid", 400);
  return pan;
}

async function orgToday(organizationId: string) {
  const [org] = await db.select({ timezone: organizations.timezone }).from(organizations).where(eq(organizations.id, organizationId)).limit(1);
  return calendarDate(org?.timezone || "Asia/Kolkata");
}

async function nextNumber(tx: Transaction, organizationId: string, kind: string, prefix: string) {
  const [row] = await tx
    .insert(jobWorkCounters)
    .values({ organizationId, kind, value: 1 })
    .onConflictDoUpdate({
      target: [jobWorkCounters.organizationId, jobWorkCounters.kind],
      set: { value: sql`${jobWorkCounters.value} + 1` },
    })
    .returning({ value: jobWorkCounters.value });
  return `${prefix}-${String(row?.value ?? 1).padStart(4, "0")}`;
}

async function assertFiles(executor: DbOrTx, organizationId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return unique;
  const rows = await executor
    .select({ id: fileAssets.id })
    .from(fileAssets)
    .where(and(eq(fileAssets.organizationId, organizationId), eq(fileAssets.purpose, "job_work_document"), inArray(fileAssets.id, unique)));
  if (rows.length !== unique.length) throw new AppError("VALIDATION_ERROR", "An attachment was not found for this organization", 400);
  return unique;
}

async function releaseFiles(actor: AuthContext, organizationId: string, ids: string[], meta: RequestMeta) {
  for (const id of ids) {
    try {
      await deleteJobWorkFile(actor, organizationId, id, meta);
    } catch {
      /* The asset may already have been removed. */
    }
  }
}

function dropped(before: string[] | null | undefined, after: string[]) {
  const keep = new Set(after);
  return (before ?? []).filter((id) => !keep.has(id));
}

async function vendorOrThrow(executor: DbOrTx, organizationId: string, vendorId: string) {
  const [vendor] = await executor
    .select()
    .from(jobWorkVendors)
    .where(and(eq(jobWorkVendors.id, vendorId), eq(jobWorkVendors.organizationId, organizationId)))
    .limit(1);
  if (!vendor) throw new AppError("NOT_FOUND", "Vendor not found", 404);
  return vendor;
}

export async function ensureCatalog(organizationId: string) {
  const services = await db.select().from(jobWorkServiceCategories).where(eq(jobWorkServiceCategories.organizationId, organizationId)).orderBy(asc(jobWorkServiceCategories.name));
  if (!services.length) {
    await db.insert(jobWorkServiceCategories).values(DEFAULT_SERVICES.map((service) => ({ organizationId, code: service.code, name: service.name }))).onConflictDoNothing();
  }
  const defects = await db.select().from(jobWorkDefectCategories).where(eq(jobWorkDefectCategories.organizationId, organizationId)).orderBy(asc(jobWorkDefectCategories.name));
  if (!defects.length) {
    await db.insert(jobWorkDefectCategories).values(DEFAULT_DEFECTS.map((name) => ({ organizationId, name }))).onConflictDoNothing();
  }
  const [serviceRows, defectRows] = await Promise.all([
    db.select().from(jobWorkServiceCategories).where(eq(jobWorkServiceCategories.organizationId, organizationId)).orderBy(asc(jobWorkServiceCategories.name)),
    db.select().from(jobWorkDefectCategories).where(eq(jobWorkDefectCategories.organizationId, organizationId)).orderBy(asc(jobWorkDefectCategories.name)),
  ]);
  return { services: serviceRows, defects: defectRows };
}

export async function addServiceCategory(organizationId: string, name: string, code?: string) {
  const slug = (code || name).trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40);
  if (!slug) throw new AppError("VALIDATION_ERROR", "Enter a service name", 400);
  try {
    const [row] = await db.insert(jobWorkServiceCategories).values({ organizationId, code: slug, name: name.trim() }).returning();
    return row;
  } catch (error) {
    if (isDuplicateKey(error)) throw new AppError("CONFLICT", "That service already exists", 409);
    throw error;
  }
}

export async function addDefectCategory(organizationId: string, name: string) {
  try {
    const [row] = await db.insert(jobWorkDefectCategories).values({ organizationId, name: name.trim() }).returning();
    return row;
  } catch (error) {
    if (isDuplicateKey(error)) throw new AppError("CONFLICT", "That defect category already exists", 409);
    throw error;
  }
}

function vendorWhere(organizationId: string, query: ListQuery): SQL {
  const filters: SQL[] = [eq(jobWorkVendors.organizationId, organizationId)];
  if (query.status) filters.push(eq(jobWorkVendors.status, query.status));
  if (query.search) {
    const term = `%${escapeLike(query.search)}%`;
    filters.push(or(ilike(jobWorkVendors.name, term), ilike(jobWorkVendors.code, term), ilike(jobWorkVendors.mobile, term), ilike(jobWorkVendors.gstNumber, term))!);
  }
  return and(...filters)!;
}

export async function listVendors(organizationId: string, query: ListQuery) {
  const where = vendorWhere(organizationId, query);
  const [countRow] = await db.select({ total: sql<number>`count(*)::int` }).from(jobWorkVendors).where(where);
  const items = await db.select().from(jobWorkVendors).where(where).orderBy(desc(jobWorkVendors.createdAt)).limit(query.limit).offset((query.page - 1) * query.limit);
  return { items, meta: pageMeta(query, Number(countRow?.total ?? 0)) };
}

export async function getVendor(organizationId: string, id: string) {
  return vendorOrThrow(db, organizationId, id);
}

export async function vendorHistory(organizationId: string, id: string) {
  await vendorOrThrow(db, organizationId, id);
  const [orders, bills, audits] = await Promise.all([
    db.select().from(jobWorkOrders).where(and(eq(jobWorkOrders.organizationId, organizationId), eq(jobWorkOrders.vendorId, id))).orderBy(desc(jobWorkOrders.createdAt)).limit(50),
    db.select().from(jobWorkBills).where(and(eq(jobWorkBills.organizationId, organizationId), eq(jobWorkBills.vendorId, id))).orderBy(desc(jobWorkBills.createdAt)).limit(50),
    db.select().from(auditLogs).where(and(eq(auditLogs.organizationId, organizationId), eq(auditLogs.entityType, "job_work_vendor"), eq(auditLogs.entityId, id))).orderBy(desc(auditLogs.createdAt)).limit(30),
  ]);
  return { orders, bills, audits };
}

export async function createVendor(actor: AuthContext, organizationId: string, body: VendorBody, meta: RequestMeta) {
  const attachmentIds = await assertFiles(db, organizationId, body.attachmentIds);
  const code = body.code?.trim() || "";
  try {
    const vendor = await db.transaction(async (tx) => {
      const [row] = await tx.insert(jobWorkVendors).values({
        organizationId,
        code: code || (await nextNumber(tx, organizationId, "vendor", "VND")),
        name: body.name.trim(),
        contactPerson: body.contactPerson.trim(),
        email: body.email.trim().toLowerCase(),
        mobile: body.mobile.trim(),
        gstNumber: normalizeGst(body.gstNumber),
        panNumber: normalizePan(body.panNumber),
        address: { ...EMPTY_ADDRESS, ...body.address },
        services: body.services,
        paymentTerms: body.paymentTerms,
        bankDetails: { ...EMPTY_BANK, ...body.bankDetails },
        notes: body.notes,
        attachmentIds,
        createdBy: actor.userId,
      }).returning();
      if (!row) throw new AppError("CONFLICT", "Vendor could not be created", 409);
      await recordAudit({ actor, action: "job_work.vendor_created", entityType: "job_work_vendor", entityId: row.id, organizationId, after: { code: row.code, name: row.name }, meta }, tx);
      return row;
    });
    return vendor;
  } catch (error) {
    if (isDuplicateKey(error)) throw new AppError("CONFLICT", "A vendor with this code already exists", 409);
    throw error;
  }
}

export async function updateVendor(actor: AuthContext, organizationId: string, id: string, body: VendorBody, meta: RequestMeta) {
  const current = await vendorOrThrow(db, organizationId, id);
  const attachmentIds = await assertFiles(db, organizationId, body.attachmentIds);
  try {
    const [row] = await db.update(jobWorkVendors).set({
      code: body.code?.trim() || current.code,
      name: body.name.trim(),
      contactPerson: body.contactPerson.trim(),
      email: body.email.trim().toLowerCase(),
      mobile: body.mobile.trim(),
      gstNumber: normalizeGst(body.gstNumber),
      panNumber: normalizePan(body.panNumber),
      address: { ...EMPTY_ADDRESS, ...body.address },
      services: body.services,
      paymentTerms: body.paymentTerms,
      bankDetails: { ...EMPTY_BANK, ...body.bankDetails },
      notes: body.notes,
      attachmentIds,
    }).where(and(eq(jobWorkVendors.id, id), eq(jobWorkVendors.organizationId, organizationId))).returning();
    await recordAudit({ actor, action: "job_work.vendor_updated", entityType: "job_work_vendor", entityId: id, organizationId, before: { name: current.name, status: current.status }, after: { name: row?.name }, meta });
    await releaseFiles(actor, organizationId, dropped(current.attachmentIds, attachmentIds), meta);
    return row;
  } catch (error) {
    if (isDuplicateKey(error)) throw new AppError("CONFLICT", "A vendor with this code already exists", 409);
    throw error;
  }
}

export async function setVendorStatus(actor: AuthContext, organizationId: string, id: string, status: "active" | "inactive", meta: RequestMeta) {
  const current = await vendorOrThrow(db, organizationId, id);
  const [row] = await db.update(jobWorkVendors).set({ status }).where(and(eq(jobWorkVendors.id, id), eq(jobWorkVendors.organizationId, organizationId))).returning();
  await recordAudit({ actor, action: "job_work.vendor_status", entityType: "job_work_vendor", entityId: id, organizationId, before: { status: current.status }, after: { status }, meta });
  return row;
}

async function orderBalances(executor: DbOrTx, organizationId: string, orderId: string) {
  const items = await executor.select().from(jobWorkOrderItems).where(and(eq(jobWorkOrderItems.organizationId, organizationId), eq(jobWorkOrderItems.orderId, orderId))).orderBy(asc(jobWorkOrderItems.sortOrder));
  const dispatchLines = await executor
    .select({ item: jobWorkDispatchItems, status: jobWorkDispatches.status })
    .from(jobWorkDispatchItems)
    .innerJoin(jobWorkDispatches, eq(jobWorkDispatches.id, jobWorkDispatchItems.dispatchId))
    .where(and(eq(jobWorkDispatches.organizationId, organizationId), eq(jobWorkDispatches.orderId, orderId), ne(jobWorkDispatches.status, "cancelled")));
  const receiptLines = await executor
    .select({ line: jobWorkReceiptItems, dispatchItemId: jobWorkReceiptItems.dispatchItemId })
    .from(jobWorkReceiptItems)
    .innerJoin(jobWorkReceipts, eq(jobWorkReceipts.id, jobWorkReceiptItems.receiptId))
    .where(and(eq(jobWorkReceipts.organizationId, organizationId), eq(jobWorkReceipts.orderId, orderId)));
  const receivedByDispatchItem = new Map<string, { received: number; accepted: number; rejected: number; damaged: number }>();
  for (const row of receiptLines) {
    const current = receivedByDispatchItem.get(row.dispatchItemId) ?? { received: 0, accepted: 0, rejected: 0, damaged: 0 };
    current.received = roundQty(current.received + row.line.receivedQty);
    current.accepted = roundQty(current.accepted + row.line.acceptedQty);
    current.rejected = roundQty(current.rejected + row.line.rejectedQty);
    current.damaged = roundQty(current.damaged + row.line.damagedQty);
    receivedByDispatchItem.set(row.dispatchItemId, current);
  }
  return items.map((item) => {
    const lines = dispatchLines.filter((row) => row.item.orderItemId === item.id);
    const dispatched = roundQty(lines.reduce((sum, row) => sum + row.item.quantity, 0));
    const totals = lines.reduce(
      (sum, row) => {
        const got = receivedByDispatchItem.get(row.item.id);
        return {
          received: roundQty(sum.received + (got?.received ?? 0)),
          accepted: roundQty(sum.accepted + (got?.accepted ?? 0)),
          rejected: roundQty(sum.rejected + (got?.rejected ?? 0)),
          damaged: roundQty(sum.damaged + (got?.damaged ?? 0)),
        };
      },
      { received: 0, accepted: 0, rejected: 0, damaged: 0 },
    );
    return {
      ...item,
      dispatchedQty: dispatched,
      remainingQty: roundQty(Math.max(0, item.quantity - dispatched)),
      receivedQty: totals.received,
      acceptedQty: totals.accepted,
      rejectedQty: totals.rejected,
      damagedQty: totals.damaged,
      pendingQty: roundQty(Math.max(0, dispatched - totals.received)),
      expectedMinor: Math.round(item.quantity * item.rateMinor),
    };
  });
}

async function syncOrderProgress(tx: Transaction, organizationId: string, orderId: string) {
  const [order] = await tx.select().from(jobWorkOrders).where(and(eq(jobWorkOrders.id, orderId), eq(jobWorkOrders.organizationId, organizationId))).for("update").limit(1);
  if (!order) return;
  const items = await orderBalances(tx, organizationId, orderId);
  const dispatched = roundQty(items.reduce((sum, item) => sum + item.dispatchedQty, 0));
  const received = roundQty(items.reduce((sum, item) => sum + item.receivedQty, 0));
  const next = progressStatus(order.status, dispatched, received);
  if (next && next !== order.status) {
    await tx.update(jobWorkOrders).set({ status: next }).where(eq(jobWorkOrders.id, orderId));
  }
}

async function presentOrder(executor: DbOrTx, organizationId: string, orderId: string) {
  const [order] = await executor.select().from(jobWorkOrders).where(and(eq(jobWorkOrders.id, orderId), eq(jobWorkOrders.organizationId, organizationId))).limit(1);
  if (!order) throw new AppError("NOT_FOUND", "Job work order not found", 404);
  const [vendor] = await executor.select().from(jobWorkVendors).where(eq(jobWorkVendors.id, order.vendorId)).limit(1);
  const [creator] = order.createdBy ? await executor.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, order.createdBy)).limit(1) : [];
  const items = await orderBalances(executor, organizationId, orderId);
  return { ...order, vendor: vendor ? { id: vendor.id, name: vendor.name, code: vendor.code, status: vendor.status } : null, createdByName: creator?.name ?? "", items, expectedMinor: items.reduce((sum, item) => sum + item.expectedMinor, 0) };
}

export async function listOrders(organizationId: string, query: ListQuery) {
  const filters: SQL[] = [eq(jobWorkOrders.organizationId, organizationId)];
  if (query.status) filters.push(eq(jobWorkOrders.status, query.status));
  if (query.vendorId) filters.push(eq(jobWorkOrders.vendorId, query.vendorId));
  if (query.fromDate) filters.push(sql`${jobWorkOrders.orderDate} >= ${query.fromDate}`);
  if (query.toDate) filters.push(sql`${jobWorkOrders.orderDate} <= ${query.toDate}`);
  if (query.search) {
    const term = `%${escapeLike(query.search)}%`;
    filters.push(or(ilike(jobWorkOrders.orderNumber, term), ilike(jobWorkVendors.name, term))!);
  }
  const where = and(...filters)!;
  const base = db.select({ order: jobWorkOrders, vendorName: jobWorkVendors.name, vendorCode: jobWorkVendors.code }).from(jobWorkOrders).innerJoin(jobWorkVendors, eq(jobWorkVendors.id, jobWorkOrders.vendorId)).where(where);
  const [countRow] = await db.select({ total: sql<number>`count(*)::int` }).from(jobWorkOrders).innerJoin(jobWorkVendors, eq(jobWorkVendors.id, jobWorkOrders.vendorId)).where(where);
  const rows = await base.orderBy(desc(jobWorkOrders.createdAt)).limit(query.limit).offset((query.page - 1) * query.limit);
  return { items: rows.map((row) => ({ ...row.order, vendorName: row.vendorName, vendorCode: row.vendorCode })), meta: pageMeta(query, Number(countRow?.total ?? 0)) };
}

export async function getOrder(organizationId: string, id: string) {
  return presentOrder(db, organizationId, id);
}

export async function createOrder(actor: AuthContext, organizationId: string, body: OrderBody, meta: RequestMeta) {
  if (body.expectedDeliveryDate < body.orderDate) throw new AppError("VALIDATION_ERROR", "Expected delivery cannot be before the order date", 400);
  const vendor = await vendorOrThrow(db, organizationId, body.vendorId);
  if (vendor.status !== "active") throw new AppError("VALIDATION_ERROR", "This vendor is inactive", 400);
  const attachmentIds = await assertFiles(db, organizationId, body.attachmentIds);
  const order = await db.transaction(async (tx) => {
    const [row] = await tx.insert(jobWorkOrders).values({
      organizationId,
      orderNumber: await nextNumber(tx, organizationId, "order", "JW"),
      vendorId: body.vendorId,
      status: body.status,
      priority: body.priority,
      orderDate: body.orderDate,
      expectedDeliveryDate: body.expectedDeliveryDate,
      instructions: body.instructions,
      attachmentIds,
      createdBy: actor.userId,
    }).returning();
    if (!row) throw new AppError("CONFLICT", "Order could not be created", 409);
    await tx.insert(jobWorkOrderItems).values(body.items.map((item, index) => ({
      organizationId,
      orderId: row.id,
      productName: item.productName.trim(),
      productCode: item.productCode.trim(),
      description: item.description,
      processingType: item.processingType,
      quantity: roundQty(item.quantity),
      unit: item.unit,
      rateMinor: item.rateMinor,
      sortOrder: index,
    })));
    await recordAudit({ actor, action: "job_work.order_created", entityType: "job_work_order", entityId: row.id, organizationId, after: { orderNumber: row.orderNumber, status: row.status }, meta }, tx);
    return row;
  });
  return presentOrder(db, organizationId, order.id);
}

export async function updateOrder(actor: AuthContext, organizationId: string, id: string, body: OrderBody, meta: RequestMeta) {
  const current = await presentOrder(db, organizationId, id);
  if (!["draft", "created"].includes(current.status)) throw new AppError("VALIDATION_ERROR", "Only draft or created orders can be edited", 400);
  if (body.expectedDeliveryDate < body.orderDate) throw new AppError("VALIDATION_ERROR", "Expected delivery cannot be before the order date", 400);
  const vendor = await vendorOrThrow(db, organizationId, body.vendorId);
  if (vendor.status !== "active" && vendor.id !== current.vendorId) throw new AppError("VALIDATION_ERROR", "This vendor is inactive", 400);
  const attachmentIds = await assertFiles(db, organizationId, body.attachmentIds);
  await db.transaction(async (tx) => {
    await tx.update(jobWorkOrders).set({
      vendorId: body.vendorId,
      priority: body.priority,
      orderDate: body.orderDate,
      expectedDeliveryDate: body.expectedDeliveryDate,
      instructions: body.instructions,
      attachmentIds,
      status: body.status === "draft" ? "draft" : current.status === "draft" ? body.status : current.status,
    }).where(eq(jobWorkOrders.id, id));
    await tx.delete(jobWorkOrderItems).where(eq(jobWorkOrderItems.orderId, id));
    await tx.insert(jobWorkOrderItems).values(body.items.map((item, index) => ({
      organizationId,
      orderId: id,
      productName: item.productName.trim(),
      productCode: item.productCode.trim(),
      description: item.description,
      processingType: item.processingType,
      quantity: roundQty(item.quantity),
      unit: item.unit,
      rateMinor: item.rateMinor,
      sortOrder: index,
    })));
    await recordAudit({ actor, action: "job_work.order_updated", entityType: "job_work_order", entityId: id, organizationId, meta }, tx);
  });
  await releaseFiles(actor, organizationId, dropped(current.attachmentIds, attachmentIds), meta);
  return presentOrder(db, organizationId, id);
}

export async function transitionOrder(actor: AuthContext, organizationId: string, id: string, status: OrderStatus, reason: string, meta: RequestMeta) {
  const order = await presentOrder(db, organizationId, id);
  if (status === "on_hold") {
    if (!canTransition(order.status as OrderStatus, "on_hold") && order.status !== "on_hold") {
      if (!["created", "approved", "material_pending", "dispatched", "in_progress", "partially_received"].includes(order.status)) {
        throw new AppError("VALIDATION_ERROR", "This order cannot be put on hold", 400);
      }
    }
  } else if (order.status === "on_hold") {
    if (status !== order.previousStatus) throw new AppError("VALIDATION_ERROR", "Resume the order to the status it had before the hold", 400);
  } else if (!canTransition(order.status as OrderStatus, status)) {
    throw new AppError("VALIDATION_ERROR", `Cannot move an order from ${order.status} to ${status}`, 400);
  }
  if (status === "cancelled") {
    const [openDispatch] = await db.select({ id: jobWorkDispatches.id }).from(jobWorkDispatches).where(and(eq(jobWorkDispatches.orderId, id), ne(jobWorkDispatches.status, "cancelled"))).limit(1);
    if (openDispatch) throw new AppError("VALIDATION_ERROR", "Cancel the material dispatches before cancelling this order", 400);
    if (!reason.trim()) throw new AppError("VALIDATION_ERROR", "A cancellation reason is required", 400);
  }
  if (status === "completed") {
    const pending = order.items.reduce((sum, item) => sum + item.pendingQty, 0);
    if (pending > 0.0000005 && !reason.trim()) throw new AppError("VALIDATION_ERROR", "Record a note to complete an order that still has material with the vendor", 400);
  }
  const patch: Partial<typeof jobWorkOrders.$inferInsert> = { status };
  if (status === "approved") {
    patch.approvedBy = actor.userId;
    patch.approvedAt = new Date();
  }
  if (status === "cancelled") {
    patch.cancelledAt = new Date();
    patch.cancelReason = reason.trim();
  }
  if (status === "on_hold") {
    patch.previousStatus = order.status;
    patch.holdReason = reason.trim();
  }
  if (order.status === "on_hold") patch.previousStatus = null;
  if (status === "completed") patch.completionNote = reason.trim();
  const [row] = await db.update(jobWorkOrders).set(patch).where(and(eq(jobWorkOrders.id, id), eq(jobWorkOrders.organizationId, organizationId))).returning();
  await recordAudit({ actor, action: "job_work.order_status", entityType: "job_work_order", entityId: id, organizationId, before: { status: order.status }, after: { status }, reason, meta });
  return row;
}

export async function listDispatches(organizationId: string, query: ListQuery) {
  const filters: SQL[] = [eq(jobWorkDispatches.organizationId, organizationId)];
  if (query.status) filters.push(eq(jobWorkDispatches.status, query.status));
  if (query.vendorId) filters.push(eq(jobWorkDispatches.vendorId, query.vendorId));
  if (query.orderId) filters.push(eq(jobWorkDispatches.orderId, query.orderId));
  if (query.fromDate) filters.push(sql`${jobWorkDispatches.dispatchDate} >= ${query.fromDate}`);
  if (query.toDate) filters.push(sql`${jobWorkDispatches.dispatchDate} <= ${query.toDate}`);
  if (query.search) {
    const term = `%${escapeLike(query.search)}%`;
    filters.push(or(ilike(jobWorkDispatches.dispatchNumber, term), ilike(jobWorkDispatches.challanNumber, term), ilike(jobWorkOrders.orderNumber, term))!);
  }
  const where = and(...filters)!;
  const [countRow] = await db.select({ total: sql<number>`count(*)::int` }).from(jobWorkDispatches).innerJoin(jobWorkOrders, eq(jobWorkOrders.id, jobWorkDispatches.orderId)).where(where);
  const rows = await db
    .select({ dispatch: jobWorkDispatches, orderNumber: jobWorkOrders.orderNumber, vendorName: jobWorkVendors.name })
    .from(jobWorkDispatches)
    .innerJoin(jobWorkOrders, eq(jobWorkOrders.id, jobWorkDispatches.orderId))
    .innerJoin(jobWorkVendors, eq(jobWorkVendors.id, jobWorkDispatches.vendorId))
    .where(where)
    .orderBy(desc(jobWorkDispatches.createdAt))
    .limit(query.limit)
    .offset((query.page - 1) * query.limit);
  return { items: rows.map((row) => ({ ...row.dispatch, orderNumber: row.orderNumber, vendorName: row.vendorName })), meta: pageMeta(query, Number(countRow?.total ?? 0)) };
}

async function presentDispatch(executor: DbOrTx, organizationId: string, id: string) {
  const [dispatch] = await executor.select().from(jobWorkDispatches).where(and(eq(jobWorkDispatches.id, id), eq(jobWorkDispatches.organizationId, organizationId))).limit(1);
  if (!dispatch) throw new AppError("NOT_FOUND", "Dispatch not found", 404);
  const lines = await executor.select().from(jobWorkDispatchItems).where(eq(jobWorkDispatchItems.dispatchId, id));
  const orderItems = await executor.select().from(jobWorkOrderItems).where(eq(jobWorkOrderItems.orderId, dispatch.orderId));
  const receipts = await executor
    .select({ dispatchItemId: jobWorkReceiptItems.dispatchItemId, received: sql<number>`coalesce(sum(${jobWorkReceiptItems.receivedQty}), 0)` })
    .from(jobWorkReceiptItems)
    .innerJoin(jobWorkReceipts, eq(jobWorkReceipts.id, jobWorkReceiptItems.receiptId))
    .where(eq(jobWorkReceipts.dispatchId, id))
    .groupBy(jobWorkReceiptItems.dispatchItemId);
  const items = lines.map((line) => {
    const product = orderItems.find((item) => item.id === line.orderItemId);
    const received = roundQty(Number(receipts.find((row) => row.dispatchItemId === line.id)?.received ?? 0));
    return { ...line, productName: product?.productName ?? "", unit: product?.unit ?? "", productCode: product?.productCode ?? "", receivedQty: received, pendingQty: roundQty(Math.max(0, line.quantity - received)) };
  });
  const [order] = await executor.select({ orderNumber: jobWorkOrders.orderNumber, status: jobWorkOrders.status }).from(jobWorkOrders).where(eq(jobWorkOrders.id, dispatch.orderId)).limit(1);
  const [vendor] = await executor.select({ name: jobWorkVendors.name, code: jobWorkVendors.code }).from(jobWorkVendors).where(eq(jobWorkVendors.id, dispatch.vendorId)).limit(1);
  return { ...dispatch, items, orderNumber: order?.orderNumber ?? "", orderStatus: order?.status ?? "", vendorName: vendor?.name ?? "", vendorCode: vendor?.code ?? "" };
}

export async function getDispatch(organizationId: string, id: string) {
  return presentDispatch(db, organizationId, id);
}

export async function createDispatch(actor: AuthContext, organizationId: string, body: DispatchBody, allowAdjustment: boolean, meta: RequestMeta) {
  const attachmentIds = await assertFiles(db, organizationId, body.attachmentIds);
  const id = await db.transaction(async (tx) => {
    const [order] = await tx.select().from(jobWorkOrders).where(and(eq(jobWorkOrders.id, body.orderId), eq(jobWorkOrders.organizationId, organizationId))).for("update").limit(1);
    if (!order) throw new AppError("NOT_FOUND", "Job work order not found", 404);
    if (!DISPATCHABLE.has(order.status)) throw new AppError("VALIDATION_ERROR", "Approve the order before dispatching material", 400);
    const balances = await orderBalances(tx, organizationId, order.id);
    const lines = body.items.map((item) => {
      const source = balances.find((row) => row.id === item.orderItemId);
      if (!source) throw new AppError("VALIDATION_ERROR", "A dispatch line does not belong to this order", 400);
      const quantity = roundQty(item.quantity);
      if (quantity - source.remainingQty > 0.0000005) {
        if (!allowAdjustment || !item.adjustmentReason.trim()) throw new AppError("VALIDATION_ERROR", `Quantity for ${source.productName} is above the remaining ${source.remainingQty} ${source.unit}. An authorised adjustment reason is required.`, 400);
      }
      return { source, quantity, adjustmentReason: quantity - source.remainingQty > 0.0000005 ? item.adjustmentReason.trim() : "" };
    });
    const [dispatch] = await tx.insert(jobWorkDispatches).values({
      organizationId,
      dispatchNumber: await nextNumber(tx, organizationId, "dispatch", "DSP"),
      orderId: order.id,
      vendorId: order.vendorId,
      challanNumber: body.challanNumber.trim(),
      dispatchDate: body.dispatchDate,
      expectedReturnDate: body.expectedReturnDate,
      transporter: body.transporter.trim(),
      vehicleNumber: body.vehicleNumber.trim(),
      remarks: body.remarks,
      attachmentIds,
      createdBy: actor.userId,
    }).returning();
    if (!dispatch) throw new AppError("CONFLICT", "Dispatch could not be created", 409);
    await tx.insert(jobWorkDispatchItems).values(lines.map((line) => ({
      organizationId,
      dispatchId: dispatch.id,
      orderItemId: line.source.id,
      quantity: line.quantity,
      adjustmentReason: line.adjustmentReason,
    })));
    await syncOrderProgress(tx, organizationId, order.id);
    await recordAudit({ actor, action: "job_work.dispatch_created", entityType: "job_work_dispatch", entityId: dispatch.id, organizationId, after: { dispatchNumber: dispatch.dispatchNumber, orderId: order.id }, meta }, tx);
    return dispatch.id;
  });
  return presentDispatch(db, organizationId, id);
}

export async function updateDispatch(actor: AuthContext, organizationId: string, id: string, body: DispatchBody, allowAdjustment: boolean, meta: RequestMeta) {
  const current = await presentDispatch(db, organizationId, id);
  if (current.status === "cancelled") throw new AppError("VALIDATION_ERROR", "A cancelled dispatch cannot be edited", 400);
  const [receipt] = await db.select({ id: jobWorkReceipts.id }).from(jobWorkReceipts).where(eq(jobWorkReceipts.dispatchId, id)).limit(1);
  if (receipt) throw new AppError("VALIDATION_ERROR", "This dispatch already has a receipt and cannot be edited", 400);
  const attachmentIds = await assertFiles(db, organizationId, body.attachmentIds);
  await db.transaction(async (tx) => {
    await tx.update(jobWorkDispatches).set({
      challanNumber: body.challanNumber.trim(),
      dispatchDate: body.dispatchDate,
      expectedReturnDate: body.expectedReturnDate,
      transporter: body.transporter.trim(),
      vehicleNumber: body.vehicleNumber.trim(),
      remarks: body.remarks,
      attachmentIds,
    }).where(eq(jobWorkDispatches.id, id));
    await tx.delete(jobWorkDispatchItems).where(eq(jobWorkDispatchItems.dispatchId, id));
    const balances = await orderBalances(tx, organizationId, current.orderId);
    const lines = body.items.map((item) => {
      const source = balances.find((row) => row.id === item.orderItemId);
      if (!source || source.orderId !== current.orderId) throw new AppError("VALIDATION_ERROR", "A dispatch line does not belong to this order", 400);
      const quantity = roundQty(item.quantity);
      if (quantity - source.remainingQty > 0.0000005 && (!allowAdjustment || !item.adjustmentReason.trim())) {
        throw new AppError("VALIDATION_ERROR", `Quantity for ${source.productName} is above the remaining quantity`, 400);
      }
      return { source, quantity, adjustmentReason: quantity - source.remainingQty > 0.0000005 ? item.adjustmentReason.trim() : "" };
    });
    await tx.insert(jobWorkDispatchItems).values(lines.map((line) => ({ organizationId, dispatchId: id, orderItemId: line.source.id, quantity: line.quantity, adjustmentReason: line.adjustmentReason })));
    await syncOrderProgress(tx, organizationId, current.orderId);
    await recordAudit({ actor, action: "job_work.dispatch_updated", entityType: "job_work_dispatch", entityId: id, organizationId, meta }, tx);
  });
  await releaseFiles(actor, organizationId, dropped(current.attachmentIds, attachmentIds), meta);
  return presentDispatch(db, organizationId, id);
}

export async function cancelDispatch(actor: AuthContext, organizationId: string, id: string, meta: RequestMeta) {
  const current = await presentDispatch(db, organizationId, id);
  const [receipt] = await db.select({ id: jobWorkReceipts.id }).from(jobWorkReceipts).where(eq(jobWorkReceipts.dispatchId, id)).limit(1);
  if (receipt) throw new AppError("VALIDATION_ERROR", "A dispatch with receipts cannot be cancelled", 400);
  await db.transaction(async (tx) => {
    await tx.update(jobWorkDispatches).set({ status: "cancelled" }).where(and(eq(jobWorkDispatches.id, id), eq(jobWorkDispatches.organizationId, organizationId)));
    await syncOrderProgress(tx, organizationId, current.orderId);
    await recordAudit({ actor, action: "job_work.dispatch_cancelled", entityType: "job_work_dispatch", entityId: id, organizationId, meta }, tx);
  });
  return presentDispatch(db, organizationId, id);
}

export async function acknowledgeDispatch(actor: AuthContext, organizationId: string, id: string, name: string, meta: RequestMeta) {
  const current = await presentDispatch(db, organizationId, id);
  if (current.status === "cancelled") throw new AppError("VALIDATION_ERROR", "A cancelled dispatch cannot be acknowledged", 400);
  const [row] = await db.update(jobWorkDispatches).set({ status: "acknowledged", acknowledgedAt: new Date(), acknowledgedByName: name.trim() }).where(and(eq(jobWorkDispatches.id, id), eq(jobWorkDispatches.organizationId, organizationId))).returning();
  await recordAudit({ actor, action: "job_work.dispatch_acknowledged", entityType: "job_work_dispatch", entityId: id, organizationId, after: { acknowledgedByName: name }, meta });
  return row;
}

function assertReceiptMath(item: { receivedQty: number; acceptedQty: number; rejectedQty: number; damagedQty: number }, label: string) {
  const received = roundQty(item.receivedQty);
  const accepted = roundQty(item.acceptedQty);
  const rejected = roundQty(item.rejectedQty);
  const damaged = roundQty(item.damagedQty);
  if (!qtyEqual(accepted + rejected + damaged, received)) {
    throw new AppError("VALIDATION_ERROR", `Accepted, rejected and damaged quantities for ${label} must add up to the received quantity`, 400);
  }
  return { received, accepted, rejected, damaged };
}

export async function listReceipts(organizationId: string, query: ListQuery) {
  const filters: SQL[] = [eq(jobWorkReceipts.organizationId, organizationId)];
  if (query.vendorId) filters.push(eq(jobWorkReceipts.vendorId, query.vendorId));
  if (query.orderId) filters.push(eq(jobWorkReceipts.orderId, query.orderId));
  if (query.dispatchId) filters.push(eq(jobWorkReceipts.dispatchId, query.dispatchId));
  if (query.fromDate) filters.push(sql`${jobWorkReceipts.receivedDate} >= ${query.fromDate}`);
  if (query.toDate) filters.push(sql`${jobWorkReceipts.receivedDate} <= ${query.toDate}`);
  if (query.search) {
    const term = `%${escapeLike(query.search)}%`;
    filters.push(or(ilike(jobWorkReceipts.receiptNumber, term), ilike(jobWorkDispatches.dispatchNumber, term))!);
  }
  const where = and(...filters)!;
  const [countRow] = await db.select({ total: sql<number>`count(*)::int` }).from(jobWorkReceipts).innerJoin(jobWorkDispatches, eq(jobWorkDispatches.id, jobWorkReceipts.dispatchId)).where(where);
  const rows = await db
    .select({ receipt: jobWorkReceipts, dispatchNumber: jobWorkDispatches.dispatchNumber, orderNumber: jobWorkOrders.orderNumber, vendorName: jobWorkVendors.name })
    .from(jobWorkReceipts)
    .innerJoin(jobWorkDispatches, eq(jobWorkDispatches.id, jobWorkReceipts.dispatchId))
    .innerJoin(jobWorkOrders, eq(jobWorkOrders.id, jobWorkReceipts.orderId))
    .innerJoin(jobWorkVendors, eq(jobWorkVendors.id, jobWorkReceipts.vendorId))
    .where(where)
    .orderBy(desc(jobWorkReceipts.createdAt))
    .limit(query.limit)
    .offset((query.page - 1) * query.limit);
  return { items: rows.map((row) => ({ ...row.receipt, dispatchNumber: row.dispatchNumber, orderNumber: row.orderNumber, vendorName: row.vendorName })), meta: pageMeta(query, Number(countRow?.total ?? 0)) };
}

async function presentReceipt(executor: DbOrTx, organizationId: string, id: string) {
  const [receipt] = await executor.select().from(jobWorkReceipts).where(and(eq(jobWorkReceipts.id, id), eq(jobWorkReceipts.organizationId, organizationId))).limit(1);
  if (!receipt) throw new AppError("NOT_FOUND", "Receipt not found", 404);
  const lines = await executor.select().from(jobWorkReceiptItems).where(eq(jobWorkReceiptItems.receiptId, id));
  const dispatch = await presentDispatch(executor, organizationId, receipt.dispatchId);
  const items = lines.map((line) => {
    const source = dispatch.items.find((item) => item.id === line.dispatchItemId);
    return { ...line, productName: source?.productName ?? "", unit: source?.unit ?? "", pendingQty: roundQty(Math.max(0, (source?.quantity ?? 0) - (source?.receivedQty ?? 0))) };
  });
  return { ...receipt, items, dispatchNumber: dispatch.dispatchNumber, orderNumber: dispatch.orderNumber, vendorName: dispatch.vendorName };
}

export async function getReceipt(organizationId: string, id: string) {
  return presentReceipt(db, organizationId, id);
}

export async function createReceipt(actor: AuthContext, organizationId: string, body: ReceiptBody, meta: RequestMeta) {
  const attachmentIds = await assertFiles(db, organizationId, body.attachmentIds);
  const id = await db.transaction(async (tx) => {
    const [dispatch] = await tx.select().from(jobWorkDispatches).where(and(eq(jobWorkDispatches.id, body.dispatchId), eq(jobWorkDispatches.organizationId, organizationId))).for("update").limit(1);
    if (!dispatch || dispatch.status === "cancelled") throw new AppError("VALIDATION_ERROR", "Choose an active dispatch", 400);
    const lines = await tx.select().from(jobWorkDispatchItems).where(eq(jobWorkDispatchItems.dispatchId, dispatch.id)).for("update");
    const existing = await tx
      .select({ dispatchItemId: jobWorkReceiptItems.dispatchItemId, received: sql<number>`coalesce(sum(${jobWorkReceiptItems.receivedQty}), 0)` })
      .from(jobWorkReceiptItems)
      .innerJoin(jobWorkReceipts, eq(jobWorkReceipts.id, jobWorkReceiptItems.receiptId))
      .where(eq(jobWorkReceipts.dispatchId, dispatch.id))
      .groupBy(jobWorkReceiptItems.dispatchItemId);
    const prepared = body.items.map((item) => {
      const source = lines.find((line) => line.id === item.dispatchItemId);
      if (!source) throw new AppError("VALIDATION_ERROR", "A receipt line does not belong to this dispatch", 400);
      const math = assertReceiptMath(item, "this material");
      const already = roundQty(Number(existing.find((row) => row.dispatchItemId === source.id)?.received ?? 0));
      if (already + math.received - source.quantity > 0.0000005) throw new AppError("VALIDATION_ERROR", "Received quantity is higher than the quantity still out with the vendor", 400);
      return { source, ...math };
    });
    const [receipt] = await tx.insert(jobWorkReceipts).values({
      organizationId,
      receiptNumber: await nextNumber(tx, organizationId, "receipt", "RCP"),
      dispatchId: dispatch.id,
      orderId: dispatch.orderId,
      vendorId: dispatch.vendorId,
      receivedDate: body.receivedDate,
      remarks: body.remarks,
      attachmentIds,
      createdBy: actor.userId,
    }).returning();
    if (!receipt) throw new AppError("CONFLICT", "Receipt could not be created", 409);
    await tx.insert(jobWorkReceiptItems).values(prepared.map((line) => ({
      organizationId,
      receiptId: receipt.id,
      dispatchItemId: line.source.id,
      receivedQty: line.received,
      acceptedQty: line.accepted,
      rejectedQty: line.rejected,
      damagedQty: line.damaged,
    })));
    await syncOrderProgress(tx, organizationId, dispatch.orderId);
    await recordAudit({ actor, action: "job_work.receipt_created", entityType: "job_work_receipt", entityId: receipt.id, organizationId, after: { receiptNumber: receipt.receiptNumber }, meta }, tx);
    return receipt.id;
  });
  return presentReceipt(db, organizationId, id);
}

export async function updateReceipt(actor: AuthContext, organizationId: string, id: string, body: ReceiptBody, meta: RequestMeta) {
  const current = await presentReceipt(db, organizationId, id);
  const [inspection] = await db.select({ id: jobWorkInspections.id }).from(jobWorkInspections).where(eq(jobWorkInspections.receiptId, id)).limit(1);
  if (inspection) throw new AppError("VALIDATION_ERROR", "This receipt already has an inspection and cannot be edited", 400);
  const attachmentIds = await assertFiles(db, organizationId, body.attachmentIds);
  await db.transaction(async (tx) => {
    const [dispatch] = await tx.select().from(jobWorkDispatches).where(eq(jobWorkDispatches.id, current.dispatchId)).for("update").limit(1);
    if (!dispatch) throw new AppError("NOT_FOUND", "Dispatch not found", 404);
    await tx.delete(jobWorkReceiptItems).where(eq(jobWorkReceiptItems.receiptId, id));
    const lines = await tx.select().from(jobWorkDispatchItems).where(eq(jobWorkDispatchItems.dispatchId, dispatch.id));
    const existing = await tx
      .select({ dispatchItemId: jobWorkReceiptItems.dispatchItemId, received: sql<number>`coalesce(sum(${jobWorkReceiptItems.receivedQty}), 0)` })
      .from(jobWorkReceiptItems)
      .innerJoin(jobWorkReceipts, eq(jobWorkReceipts.id, jobWorkReceiptItems.receiptId))
      .where(eq(jobWorkReceipts.dispatchId, dispatch.id))
      .groupBy(jobWorkReceiptItems.dispatchItemId);
    const prepared = body.items.map((item) => {
      const source = lines.find((line) => line.id === item.dispatchItemId);
      if (!source) throw new AppError("VALIDATION_ERROR", "A receipt line does not belong to this dispatch", 400);
      const math = assertReceiptMath(item, "this material");
      const already = roundQty(Number(existing.find((row) => row.dispatchItemId === source.id)?.received ?? 0));
      if (already + math.received - source.quantity > 0.0000005) throw new AppError("VALIDATION_ERROR", "Received quantity is higher than the quantity still out with the vendor", 400);
      return { source, ...math };
    });
    await tx.update(jobWorkReceipts).set({ receivedDate: body.receivedDate, remarks: body.remarks, attachmentIds }).where(eq(jobWorkReceipts.id, id));
    await tx.insert(jobWorkReceiptItems).values(prepared.map((line) => ({ organizationId, receiptId: id, dispatchItemId: line.source.id, receivedQty: line.received, acceptedQty: line.accepted, rejectedQty: line.rejected, damagedQty: line.damaged })));
    await syncOrderProgress(tx, organizationId, dispatch.orderId);
    await recordAudit({ actor, action: "job_work.receipt_updated", entityType: "job_work_receipt", entityId: id, organizationId, meta }, tx);
  });
  await releaseFiles(actor, organizationId, dropped(current.attachmentIds, attachmentIds), meta);
  return presentReceipt(db, organizationId, id);
}

export async function listInspections(organizationId: string, query: ListQuery) {
  const filters: SQL[] = [eq(jobWorkInspections.organizationId, organizationId)];
  if (query.status) filters.push(eq(jobWorkInspections.status, query.status));
  if (query.fromDate) filters.push(sql`${jobWorkInspections.inspectionDate} >= ${query.fromDate}`);
  if (query.toDate) filters.push(sql`${jobWorkInspections.inspectionDate} <= ${query.toDate}`);
  if (query.orderId) filters.push(eq(jobWorkReceipts.orderId, query.orderId));
  if (query.search) {
    const term = `%${escapeLike(query.search)}%`;
    filters.push(or(ilike(jobWorkInspections.inspectorName, term), ilike(jobWorkInspections.defectCategory, term), ilike(jobWorkOrderItems.productName, term))!);
  }
  const where = and(...filters)!;
  const joined = () => db
    .select({ inspection: jobWorkInspections, productName: jobWorkOrderItems.productName, receiptNumber: jobWorkReceipts.receiptNumber, unit: jobWorkOrderItems.unit, orderId: jobWorkReceipts.orderId, orderNumber: jobWorkOrders.orderNumber })
    .from(jobWorkInspections)
    .innerJoin(jobWorkReceiptItems, eq(jobWorkReceiptItems.id, jobWorkInspections.receiptItemId))
    .innerJoin(jobWorkReceipts, eq(jobWorkReceipts.id, jobWorkInspections.receiptId))
    .innerJoin(jobWorkOrders, eq(jobWorkOrders.id, jobWorkReceipts.orderId))
    .innerJoin(jobWorkDispatchItems, eq(jobWorkDispatchItems.id, jobWorkReceiptItems.dispatchItemId))
    .innerJoin(jobWorkOrderItems, eq(jobWorkOrderItems.id, jobWorkDispatchItems.orderItemId));
  const [countRow] = await db.select({ total: sql<number>`count(*)::int` }).from(jobWorkInspections).innerJoin(jobWorkReceiptItems, eq(jobWorkReceiptItems.id, jobWorkInspections.receiptItemId)).innerJoin(jobWorkReceipts, eq(jobWorkReceipts.id, jobWorkInspections.receiptId)).innerJoin(jobWorkDispatchItems, eq(jobWorkDispatchItems.id, jobWorkReceiptItems.dispatchItemId)).innerJoin(jobWorkOrderItems, eq(jobWorkOrderItems.id, jobWorkDispatchItems.orderItemId)).where(where);
  const rows = await joined().where(where).orderBy(desc(jobWorkInspections.createdAt)).limit(query.limit).offset((query.page - 1) * query.limit);
  return { items: rows.map((row) => ({ ...row.inspection, productName: row.productName, receiptNumber: row.receiptNumber, unit: row.unit, orderId: row.orderId, orderNumber: row.orderNumber })), meta: pageMeta(query, Number(countRow?.total ?? 0)) };
}

async function inspectionMath(body: InspectionBody) {
  const inspected = roundQty(body.inspectedQty);
  const accepted = roundQty(body.acceptedQty);
  const rejected = roundQty(body.rejectedQty);
  const rework = roundQty(body.reworkQty);
  if (!qtyEqual(accepted + rejected + rework, inspected)) throw new AppError("VALIDATION_ERROR", "Accepted, rejected and rework quantities must add up to the inspected quantity", 400);
  if ((rejected > 0 || rework > 0) && !body.rejectionReason.trim() && !body.defectCategory.trim()) throw new AppError("VALIDATION_ERROR", "Record a defect category or rejection reason", 400);
  return { inspected, accepted, rejected, rework, status: inspectionStatus(accepted, rejected, rework) };
}

export async function createInspection(actor: AuthContext, organizationId: string, body: InspectionBody, meta: RequestMeta) {
  const math = await inspectionMath(body);
  const attachmentIds = await assertFiles(db, organizationId, body.attachmentIds);
  const [row] = await db.transaction(async (tx) => {
    const [line] = await tx.select().from(jobWorkReceiptItems).where(and(eq(jobWorkReceiptItems.id, body.receiptItemId), eq(jobWorkReceiptItems.organizationId, organizationId))).for("update").limit(1);
    if (!line) throw new AppError("NOT_FOUND", "Receipt line not found", 404);
    const [already] = await tx.select({ qty: sql<number>`coalesce(sum(${jobWorkInspections.inspectedQty}), 0)` }).from(jobWorkInspections).where(eq(jobWorkInspections.receiptItemId, line.id));
    if (Number(already?.qty ?? 0) + math.inspected - line.receivedQty > 0.0000005) throw new AppError("VALIDATION_ERROR", "Inspection quantity is higher than the quantity still eligible on this receipt", 400);
    const inserted = await tx.insert(jobWorkInspections).values({
      organizationId,
      receiptId: line.receiptId,
      receiptItemId: line.id,
      inspectedQty: math.inspected,
      acceptedQty: math.accepted,
      rejectedQty: math.rejected,
      reworkQty: math.rework,
      defectCategory: body.defectCategory,
      rejectionReason: body.rejectionReason,
      notes: body.notes,
      inspectionDate: body.inspectionDate,
      inspectorName: body.inspectorName.trim(),
      status: math.status,
      attachmentIds,
      createdBy: actor.userId,
    }).returning();
    const created = inserted[0];
    if (!created) throw new AppError("CONFLICT", "Inspection could not be created", 409);
    await recordAudit({ actor, action: "job_work.inspection_created", entityType: "job_work_inspection", entityId: created.id, organizationId, after: { status: math.status }, meta }, tx);
    return inserted;
  });
  return row;
}

export async function updateInspection(actor: AuthContext, organizationId: string, id: string, body: InspectionBody, meta: RequestMeta) {
  const math = await inspectionMath(body);
  const [current] = await db.select().from(jobWorkInspections).where(and(eq(jobWorkInspections.id, id), eq(jobWorkInspections.organizationId, organizationId))).limit(1);
  if (!current) throw new AppError("NOT_FOUND", "Inspection not found", 404);
  if (current.approvedAt) throw new AppError("VALIDATION_ERROR", "An approved inspection cannot be edited", 400);
  const attachmentIds = await assertFiles(db, organizationId, body.attachmentIds);
  const [row] = await db.transaction(async (tx) => {
    const [line] = await tx.select().from(jobWorkReceiptItems).where(eq(jobWorkReceiptItems.id, body.receiptItemId)).for("update").limit(1);
    if (!line || line.organizationId !== organizationId) throw new AppError("NOT_FOUND", "Receipt line not found", 404);
    const [already] = await tx.select({ qty: sql<number>`coalesce(sum(${jobWorkInspections.inspectedQty}), 0)` }).from(jobWorkInspections).where(and(eq(jobWorkInspections.receiptItemId, line.id), ne(jobWorkInspections.id, id)));
    if (Number(already?.qty ?? 0) + math.inspected - line.receivedQty > 0.0000005) throw new AppError("VALIDATION_ERROR", "Inspection quantity is higher than the quantity still eligible on this receipt", 400);
    return tx.update(jobWorkInspections).set({
      receiptId: line.receiptId,
      receiptItemId: line.id,
      inspectedQty: math.inspected,
      acceptedQty: math.accepted,
      rejectedQty: math.rejected,
      reworkQty: math.rework,
      defectCategory: body.defectCategory,
      rejectionReason: body.rejectionReason,
      notes: body.notes,
      inspectionDate: body.inspectionDate,
      inspectorName: body.inspectorName.trim(),
      status: math.status,
      attachmentIds,
    }).where(eq(jobWorkInspections.id, id)).returning();
  });
  await recordAudit({ actor, action: "job_work.inspection_updated", entityType: "job_work_inspection", entityId: id, organizationId, meta });
  await releaseFiles(actor, organizationId, dropped(current.attachmentIds, attachmentIds), meta);
  return row;
}

export async function approveInspection(actor: AuthContext, organizationId: string, id: string, meta: RequestMeta) {
  const [current] = await db.select().from(jobWorkInspections).where(and(eq(jobWorkInspections.id, id), eq(jobWorkInspections.organizationId, organizationId))).limit(1);
  if (!current) throw new AppError("NOT_FOUND", "Inspection not found", 404);
  const [row] = await db.update(jobWorkInspections).set({ approvedAt: new Date(), approvedBy: actor.userId }).where(eq(jobWorkInspections.id, id)).returning();
  await recordAudit({ actor, action: "job_work.inspection_approved", entityType: "job_work_inspection", entityId: id, organizationId, meta });
  return row;
}

type Movement = { dispatched: number; received: number; accepted: number; rejected: number; damaged: number; pending: number; rework: number; shortage: number };

async function movementRows(organizationId: string) {
  const orders = await db.select().from(jobWorkOrders).where(eq(jobWorkOrders.organizationId, organizationId));
  const rows = [];
  for (const order of orders) {
    const items = await orderBalances(db, organizationId, order.id);
    const [reworkRow] = await db
      .select({ qty: sql<number>`coalesce(sum(${jobWorkInspections.reworkQty}), 0)` })
      .from(jobWorkInspections)
      .innerJoin(jobWorkReceipts, eq(jobWorkReceipts.id, jobWorkInspections.receiptId))
      .where(eq(jobWorkReceipts.orderId, order.id));
    const movement = items.reduce<Movement>(
      (sum, item) => ({
        dispatched: roundQty(sum.dispatched + item.dispatchedQty),
        received: roundQty(sum.received + item.receivedQty),
        accepted: roundQty(sum.accepted + item.acceptedQty),
        rejected: roundQty(sum.rejected + item.rejectedQty),
        damaged: roundQty(sum.damaged + item.damagedQty),
        pending: roundQty(sum.pending + item.pendingQty),
        rework: 0,
        shortage: 0,
      }),
      { dispatched: 0, received: 0, accepted: 0, rejected: 0, damaged: 0, pending: 0, rework: 0, shortage: 0 },
    );
    movement.rework = roundQty(Number(reworkRow?.qty ?? 0));
    movement.shortage = movement.pending;
    rows.push({ order, items, movement });
  }
  return rows;
}

export async function reconciliationView(organizationId: string, query: ListQuery) {
  const today = await orgToday(organizationId);
  let rows = await movementRows(organizationId);
  if (query.vendorId) rows = rows.filter((row) => row.order.vendorId === query.vendorId);
  if (query.orderId) rows = rows.filter((row) => row.order.id === query.orderId);
  if (query.scope === "dispatch" && query.dispatchId) {
    const dispatch = await presentDispatch(db, organizationId, query.dispatchId);
    return {
      rows: dispatch.items.map((item) => ({ label: item.productName, ...item, overdue: Boolean(dispatch.expectedReturnDate && dispatch.expectedReturnDate < today && item.pendingQty > 0) })),
      totals: dispatch.items.reduce((sum, item) => ({ dispatched: sum.dispatched + item.quantity, pending: sum.pending + item.pendingQty }), { dispatched: 0, pending: 0 }),
    };
  }
  const flagged = rows.map((row) => ({
    orderId: row.order.id,
    orderNumber: row.order.orderNumber,
    vendorId: row.order.vendorId,
    status: row.order.status,
    expectedDeliveryDate: row.order.expectedDeliveryDate,
    ...row.movement,
    overdue: row.order.expectedDeliveryDate < today && !["completed", "cancelled", "draft"].includes(row.order.status),
    mismatch: row.movement.pending > 0 || row.movement.rejected > 0,
    items: row.items,
  }));
  const start = (query.page - 1) * query.limit;
  return { rows: flagged.slice(start, start + query.limit), meta: pageMeta(query, flagged.length) };
}

export async function recordReconciliation(actor: AuthContext, organizationId: string, body: z.infer<typeof reconciliationBodySchema>, meta: RequestMeta) {
  const view = await reconciliationView(organizationId, { page: 1, limit: 100, scope: body.scope, orderId: body.scope === "order" ? body.scopeId : undefined, vendorId: body.scope === "vendor" ? body.scopeId : undefined, dispatchId: body.scope === "dispatch" ? body.scopeId : undefined });
  const [row] = await db.insert(jobWorkReconciliations).values({
    organizationId,
    scope: body.scope,
    scopeId: body.scopeId,
    notes: body.notes,
    snapshot: { capturedAt: new Date().toISOString(), view },
    createdBy: actor.userId,
  }).returning();
  await recordAudit({ actor, action: "job_work.reconciliation_recorded", entityType: "job_work_reconciliation", entityId: row?.id ?? body.scopeId, organizationId, after: { scope: body.scope }, meta });
  return row;
}

export async function listReconciliations(organizationId: string, query: ListQuery) {
  const where = eq(jobWorkReconciliations.organizationId, organizationId);
  const [countRow] = await db.select({ total: sql<number>`count(*)::int` }).from(jobWorkReconciliations).where(where);
  const items = await db.select().from(jobWorkReconciliations).where(where).orderBy(desc(jobWorkReconciliations.createdAt)).limit(query.limit).offset((query.page - 1) * query.limit);
  return { items, meta: pageMeta(query, Number(countRow?.total ?? 0)) };
}

async function paidForBills(organizationId: string, billIds: string[]) {
  if (!billIds.length) return new Map<string, number>();
  const rows = await db.select({ billId: jobWorkPayments.billId, paid: sql<number>`coalesce(sum(${jobWorkPayments.amountMinor}), 0)` }).from(jobWorkPayments).where(and(eq(jobWorkPayments.organizationId, organizationId), inArray(jobWorkPayments.billId, billIds))).groupBy(jobWorkPayments.billId);
  return new Map(rows.map((row) => [row.billId, Number(row.paid)]));
}

function withOutstanding<T extends { id: string; amountMinor: number; taxMinor: number; status: string }>(bill: T, paid: number) {
  const totalMinor = bill.amountMinor + bill.taxMinor;
  return { ...bill, paidMinor: paid, totalMinor, outstandingMinor: bill.status === "cancelled" ? 0 : Math.max(0, totalMinor - paid) };
}

export async function listBills(organizationId: string, query: ListQuery) {
  const filters: SQL[] = [eq(jobWorkBills.organizationId, organizationId)];
  if (query.status) filters.push(eq(jobWorkBills.status, query.status));
  if (query.vendorId) filters.push(eq(jobWorkBills.vendorId, query.vendorId));
  if (query.orderId) filters.push(eq(jobWorkBills.orderId, query.orderId));
  if (query.fromDate) filters.push(sql`${jobWorkBills.invoiceDate} >= ${query.fromDate}`);
  if (query.toDate) filters.push(sql`${jobWorkBills.invoiceDate} <= ${query.toDate}`);
  if (query.search) {
    const term = `%${escapeLike(query.search)}%`;
    filters.push(or(ilike(jobWorkBills.billNumber, term), ilike(jobWorkBills.vendorInvoiceNumber, term), ilike(jobWorkVendors.name, term))!);
  }
  const where = and(...filters)!;
  const [countRow] = await db.select({ total: sql<number>`count(*)::int` }).from(jobWorkBills).innerJoin(jobWorkVendors, eq(jobWorkVendors.id, jobWorkBills.vendorId)).where(where);
  const rows = await db.select({ bill: jobWorkBills, vendorName: jobWorkVendors.name, orderNumber: jobWorkOrders.orderNumber }).from(jobWorkBills).innerJoin(jobWorkVendors, eq(jobWorkVendors.id, jobWorkBills.vendorId)).leftJoin(jobWorkOrders, eq(jobWorkOrders.id, jobWorkBills.orderId)).where(where).orderBy(desc(jobWorkBills.createdAt)).limit(query.limit).offset((query.page - 1) * query.limit);
  const paid = await paidForBills(organizationId, rows.map((row) => row.bill.id));
  return { items: rows.map((row) => ({ ...withOutstanding(row.bill, paid.get(row.bill.id) ?? 0), vendorName: row.vendorName, orderNumber: row.orderNumber })), meta: pageMeta(query, Number(countRow?.total ?? 0)) };
}

export async function getBill(organizationId: string, id: string) {
  const [row] = await db.select().from(jobWorkBills).where(and(eq(jobWorkBills.id, id), eq(jobWorkBills.organizationId, organizationId))).limit(1);
  if (!row) throw new AppError("NOT_FOUND", "Vendor bill not found", 404);
  const payments = await db.select().from(jobWorkPayments).where(eq(jobWorkPayments.billId, id)).orderBy(desc(jobWorkPayments.createdAt));
  const paid = payments.reduce((sum, payment) => sum + payment.amountMinor, 0);
  const [vendor] = await db.select({ name: jobWorkVendors.name, code: jobWorkVendors.code }).from(jobWorkVendors).where(eq(jobWorkVendors.id, row.vendorId)).limit(1);
  return { ...withOutstanding(row, paid), vendorName: vendor?.name ?? "", vendorCode: vendor?.code ?? "", payments };
}

export async function createBill(actor: AuthContext, organizationId: string, body: BillBody, meta: RequestMeta) {
  if (body.dueDate < body.invoiceDate) throw new AppError("VALIDATION_ERROR", "Due date cannot be before the invoice date", 400);
  await vendorOrThrow(db, organizationId, body.vendorId);
  if (body.orderId) {
    const [order] = await db.select({ id: jobWorkOrders.id, vendorId: jobWorkOrders.vendorId }).from(jobWorkOrders).where(and(eq(jobWorkOrders.id, body.orderId), eq(jobWorkOrders.organizationId, organizationId))).limit(1);
    if (!order || order.vendorId !== body.vendorId) throw new AppError("VALIDATION_ERROR", "The job work order does not belong to this vendor", 400);
  }
  const attachmentIds = await assertFiles(db, organizationId, body.attachmentIds);
  const [row] = await db.transaction(async (tx) => {
    const inserted = await tx.insert(jobWorkBills).values({
      organizationId,
      billNumber: await nextNumber(tx, organizationId, "bill", "BIL"),
      vendorId: body.vendorId,
      orderId: body.orderId || null,
      vendorInvoiceNumber: body.vendorInvoiceNumber.trim(),
      invoiceDate: body.invoiceDate,
      dueDate: body.dueDate,
      amountMinor: body.amountMinor,
      taxMinor: body.taxMinor,
      notes: body.notes,
      attachmentIds,
      createdBy: actor.userId,
      status: billStatus(body.amountMinor, body.taxMinor, 0, false),
    }).returning();
    const created = inserted[0];
    if (!created) throw new AppError("CONFLICT", "Bill could not be created", 409);
    await recordAudit({ actor, action: "job_work.bill_created", entityType: "job_work_bill", entityId: created.id, organizationId, after: { billNumber: created.billNumber, amountMinor: created.amountMinor }, meta }, tx);
    return inserted;
  });
  return getBill(organizationId, row!.id);
}

export async function updateBill(actor: AuthContext, organizationId: string, id: string, body: BillBody, meta: RequestMeta) {
  const current = await getBill(organizationId, id);
  if (current.payments.length) throw new AppError("VALIDATION_ERROR", "A bill with payments cannot be edited", 400);
  if (current.status === "cancelled") throw new AppError("VALIDATION_ERROR", "A cancelled bill cannot be edited", 400);
  const attachmentIds = await assertFiles(db, organizationId, body.attachmentIds);
  await db.update(jobWorkBills).set({
    vendorInvoiceNumber: body.vendorInvoiceNumber.trim(),
    invoiceDate: body.invoiceDate,
    dueDate: body.dueDate,
    amountMinor: body.amountMinor,
    taxMinor: body.taxMinor,
    notes: body.notes,
    attachmentIds,
    status: billStatus(body.amountMinor, body.taxMinor, 0, false),
  }).where(eq(jobWorkBills.id, id));
  await recordAudit({ actor, action: "job_work.bill_updated", entityType: "job_work_bill", entityId: id, organizationId, meta });
  await releaseFiles(actor, organizationId, dropped(current.attachmentIds, attachmentIds), meta);
  return getBill(organizationId, id);
}

export async function recordPayment(actor: AuthContext, organizationId: string, billId: string, body: PaymentBody, meta: RequestMeta) {
  const attachmentIds = await assertFiles(db, organizationId, body.attachmentIds);
  await db.transaction(async (tx) => {
    const [bill] = await tx.select().from(jobWorkBills).where(and(eq(jobWorkBills.id, billId), eq(jobWorkBills.organizationId, organizationId))).for("update").limit(1);
    if (!bill) throw new AppError("NOT_FOUND", "Vendor bill not found", 404);
    if (bill.status === "cancelled") throw new AppError("VALIDATION_ERROR", "A cancelled bill cannot be paid", 400);
    const [paidRow] = await tx.select({ paid: sql<number>`coalesce(sum(${jobWorkPayments.amountMinor}), 0)` }).from(jobWorkPayments).where(eq(jobWorkPayments.billId, billId));
    const outstanding = bill.amountMinor + bill.taxMinor - Number(paidRow?.paid ?? 0);
    if (body.amountMinor > outstanding) throw new AppError("VALIDATION_ERROR", "Payment is higher than the outstanding balance", 400);
    const [payment] = await tx.insert(jobWorkPayments).values({
      organizationId,
      billId,
      amountMinor: body.amountMinor,
      paidOn: body.paidOn,
      method: body.method,
      reference: body.reference,
      notes: body.notes,
      attachmentIds,
      createdBy: actor.userId,
    }).returning();
    const paid = Number(paidRow?.paid ?? 0) + body.amountMinor;
    await tx.update(jobWorkBills).set({ status: billStatus(bill.amountMinor, bill.taxMinor, paid, false) }).where(eq(jobWorkBills.id, billId));
    await recordAudit({ actor, action: "job_work.payment_recorded", entityType: "job_work_payment", entityId: payment?.id ?? billId, organizationId, after: { billId, amountMinor: body.amountMinor }, meta }, tx);
  });
  return getBill(organizationId, billId);
}

export async function fileInUse(organizationId: string, fileId: string) {
  const tables = [jobWorkVendors, jobWorkOrders, jobWorkDispatches, jobWorkReceipts, jobWorkInspections, jobWorkBills, jobWorkPayments] as const;
  for (const table of tables) {
    const [row] = await db.select({ id: table.id }).from(table).where(and(eq(table.organizationId, organizationId), sql`${fileId}::uuid = ANY(${table.attachmentIds})`)).limit(1);
    if (row) return true;
  }
  return false;
}

export async function removeUnlinkedFile(actor: AuthContext, organizationId: string, fileId: string, meta: RequestMeta) {
  if (await fileInUse(organizationId, fileId)) throw new AppError("VALIDATION_ERROR", "This file is still attached to a record", 400);
  await deleteJobWorkFile(actor, organizationId, fileId, meta);
  return { deleted: true };
}

export async function dashboard(organizationId: string) {
  const today = await orgToday(organizationId);
  const [orderCounts] = await db.select({
    total: sql<number>`count(*)::int`,
    active: sql<number>`(count(*) filter (where ${jobWorkOrders.status} not in ('draft', 'completed', 'cancelled')))::int`,
    completed: sql<number>`(count(*) filter (where ${jobWorkOrders.status} = 'completed'))::int`,
    delayed: sql<number>`(count(*) filter (where ${jobWorkOrders.expectedDeliveryDate} < ${today} and ${jobWorkOrders.status} not in ('completed', 'cancelled', 'draft')))::int`,
    pendingDispatch: sql<number>`(count(*) filter (where ${jobWorkOrders.status} in ('approved', 'material_pending')))::int`,
  }).from(jobWorkOrders).where(eq(jobWorkOrders.organizationId, organizationId));
  const [dispatchQty] = await db.select({ qty: sql<number>`coalesce(sum(${jobWorkDispatchItems.quantity}), 0)` }).from(jobWorkDispatchItems).innerJoin(jobWorkDispatches, eq(jobWorkDispatches.id, jobWorkDispatchItems.dispatchId)).where(and(eq(jobWorkDispatches.organizationId, organizationId), ne(jobWorkDispatches.status, "cancelled")));
  const [receiptQty] = await db.select({
    received: sql<number>`coalesce(sum(${jobWorkReceiptItems.receivedQty}), 0)`,
    accepted: sql<number>`coalesce(sum(${jobWorkReceiptItems.acceptedQty}), 0)`,
    rejected: sql<number>`coalesce(sum(${jobWorkReceiptItems.rejectedQty}), 0)`,
    damaged: sql<number>`coalesce(sum(${jobWorkReceiptItems.damagedQty}), 0)`,
  }).from(jobWorkReceiptItems).where(eq(jobWorkReceiptItems.organizationId, organizationId));
  const [inspectionQty] = await db.select({
    rejected: sql<number>`coalesce(sum(${jobWorkInspections.rejectedQty}), 0)`,
    rework: sql<number>`coalesce(sum(${jobWorkInspections.reworkQty}), 0)`,
  }).from(jobWorkInspections).where(eq(jobWorkInspections.organizationId, organizationId));
  const [money] = await db.select({
    billed: sql<number>`coalesce(sum(${jobWorkBills.amountMinor} + ${jobWorkBills.taxMinor}) filter (where ${jobWorkBills.status} <> 'cancelled'), 0)`,
  }).from(jobWorkBills).where(eq(jobWorkBills.organizationId, organizationId));
  const [paid] = await db.select({ paid: sql<number>`coalesce(sum(${jobWorkPayments.amountMinor}), 0)` }).from(jobWorkPayments).innerJoin(jobWorkBills, eq(jobWorkBills.id, jobWorkPayments.billId)).where(and(eq(jobWorkPayments.organizationId, organizationId), ne(jobWorkBills.status, "cancelled")));
  const recent = await db.select({ order: jobWorkOrders, vendorName: jobWorkVendors.name }).from(jobWorkOrders).innerJoin(jobWorkVendors, eq(jobWorkVendors.id, jobWorkOrders.vendorId)).where(eq(jobWorkOrders.organizationId, organizationId)).orderBy(desc(jobWorkOrders.createdAt)).limit(6);
  const overdue = await db.select({ order: jobWorkOrders, vendorName: jobWorkVendors.name }).from(jobWorkOrders).innerJoin(jobWorkVendors, eq(jobWorkVendors.id, jobWorkOrders.vendorId)).where(and(eq(jobWorkOrders.organizationId, organizationId), sql`${jobWorkOrders.expectedDeliveryDate} < ${today}`, sql`${jobWorkOrders.status} not in ('completed', 'cancelled', 'draft')`)).orderBy(asc(jobWorkOrders.expectedDeliveryDate)).limit(6);
  const statusRows = await db.select({ status: jobWorkOrders.status, count: sql<number>`count(*)::int` }).from(jobWorkOrders).where(eq(jobWorkOrders.organizationId, organizationId)).groupBy(jobWorkOrders.status);
  const expenseRows = await db.select({
    month: sql<string>`left(${jobWorkBills.invoiceDate}, 7)`,
    total: sql<number>`coalesce(sum(${jobWorkBills.amountMinor} + ${jobWorkBills.taxMinor}), 0)`,
  }).from(jobWorkBills).where(and(eq(jobWorkBills.organizationId, organizationId), ne(jobWorkBills.status, "cancelled"))).groupBy(sql`left(${jobWorkBills.invoiceDate}, 7)`).orderBy(sql`left(${jobWorkBills.invoiceDate}, 7)`);
  const vendorRows = await db.select({
    vendorId: jobWorkVendors.id,
    vendorName: jobWorkVendors.name,
    orders: sql<number>`count(${jobWorkOrders.id})::int`,
    completed: sql<number>`(count(*) filter (where ${jobWorkOrders.status} = 'completed'))::int`,
    delayed: sql<number>`(count(*) filter (where ${jobWorkOrders.expectedDeliveryDate} < ${today} and ${jobWorkOrders.status} not in ('completed', 'cancelled', 'draft')))::int`,
  }).from(jobWorkVendors).leftJoin(jobWorkOrders, eq(jobWorkOrders.vendorId, jobWorkVendors.id)).where(eq(jobWorkVendors.organizationId, organizationId)).groupBy(jobWorkVendors.id, jobWorkVendors.name).orderBy(desc(sql`count(${jobWorkOrders.id})`)).limit(5);
  const dispatched = Number(dispatchQty?.qty ?? 0);
  const received = Number(receiptQty?.received ?? 0);
  const movement = await movementRows(organizationId);
  const pendingReconciliation = movement.filter((row) => row.movement.pending > 0.0000005 && !["cancelled", "draft"].includes(row.order.status)).length;
  return {
    metrics: {
      totalOrders: Number(orderCounts?.total ?? 0),
      activeOrders: Number(orderCounts?.active ?? 0),
      completedOrders: Number(orderCounts?.completed ?? 0),
      delayedOrders: Number(orderCounts?.delayed ?? 0),
      pendingDispatches: Number(orderCounts?.pendingDispatch ?? 0),
      materialWithVendors: roundQty(Math.max(0, dispatched - received)),
      pendingReceipts: roundQty(Math.max(0, dispatched - received)),
      qualityRejectionQty: roundQty(Number(inspectionQty?.rejected ?? 0)),
      outstandingMinor: Math.max(0, Number(money?.billed ?? 0) - Number(paid?.paid ?? 0)),
    },
    recent: recent.map((row) => ({ ...row.order, vendorName: row.vendorName })),
    overdue: overdue.map((row) => ({ ...row.order, vendorName: row.vendorName })),
    vendorPerformance: vendorRows.map((row) => ({ ...row, orders: Number(row.orders), completed: Number(row.completed), delayed: Number(row.delayed) })),
    movement: {
      dispatched: roundQty(dispatched),
      received: roundQty(received),
      accepted: roundQty(Number(receiptQty?.accepted ?? 0)),
      rejected: roundQty(Number(receiptQty?.rejected ?? 0)),
      damaged: roundQty(Number(receiptQty?.damaged ?? 0)),
      rework: roundQty(Number(inspectionQty?.rework ?? 0)),
    },
    monthlyExpenses: expenseRows.slice(-6).map((row) => ({ month: row.month, totalMinor: Number(row.total) })),
    statusDistribution: statusRows.map((row) => ({ status: row.status, count: Number(row.count) })),
    pendingReconciliation,
  };
}

export async function report(organizationId: string, query: z.infer<typeof reportQuerySchema>) {
  const today = await orgToday(organizationId);
  if (query.kind === "orders" || query.kind === "delayed" || query.kind === "vendor_jobs") {
    const listed = await listOrders(organizationId, { ...query, status: query.kind === "delayed" ? undefined : query.status, limit: query.limit });
    let items = listed.items;
    if (query.kind === "delayed") items = items.filter((item) => item.expectedDeliveryDate < today && !["completed", "cancelled", "draft"].includes(item.status));
    return { columns: ["Order", "Vendor", "Status", "Priority", "Order date", "Expected"], rows: items.map((item) => [item.orderNumber, item.vendorName, item.status, item.priority, item.orderDate, item.expectedDeliveryDate]), meta: listed.meta };
  }
  if (query.kind === "dispatches") {
    const listed = await listDispatches(organizationId, query);
    return { columns: ["Dispatch", "Order", "Vendor", "Date", "Vehicle", "Status"], rows: listed.items.map((item) => [item.dispatchNumber, item.orderNumber, item.vendorName, item.dispatchDate, item.vehicleNumber, item.status]), meta: listed.meta };
  }
  if (query.kind === "receipts") {
    const listed = await listReceipts(organizationId, query);
    return { columns: ["Receipt", "Dispatch", "Order", "Vendor", "Date"], rows: listed.items.map((item) => [item.receiptNumber, item.dispatchNumber, item.orderNumber, item.vendorName, item.receivedDate]), meta: listed.meta };
  }
  if (query.kind === "quality") {
    const listed = await listInspections(organizationId, query);
    return { columns: ["Date", "Receipt", "Item", "Inspected", "Rejected", "Rework", "Status"], rows: listed.items.map((item) => [item.inspectionDate, item.receiptNumber, item.productName, item.inspectedQty, item.rejectedQty, item.reworkQty, item.status]), meta: listed.meta };
  }
  if (query.kind === "bills" || query.kind === "outstanding") {
    const listed = await listBills(organizationId, query);
    const items = query.kind === "outstanding" ? listed.items.filter((item) => item.outstandingMinor > 0) : listed.items;
    return { columns: ["Bill", "Vendor invoice", "Vendor", "Invoice date", "Due", "Total", "Outstanding", "Status"], rows: items.map((item) => [item.billNumber, item.vendorInvoiceNumber, item.vendorName, item.invoiceDate, item.dueDate, item.totalMinor / 100, item.outstandingMinor / 100, item.status]), meta: listed.meta };
  }
  if (query.kind === "expenses") {
    const data = await dashboard(organizationId);
    return { columns: ["Month", "Expense"], rows: data.monthlyExpenses.map((row) => [row.month, row.totalMinor / 100]), meta: pageMeta(query, data.monthlyExpenses.length) };
  }
  if (query.kind === "vendor_performance") {
    const data = await dashboard(organizationId);
    return { columns: ["Vendor", "Orders", "Completed", "Delayed"], rows: data.vendorPerformance.map((row) => [row.vendorName, row.orders, row.completed, row.delayed]), meta: pageMeta(query, data.vendorPerformance.length) };
  }
  const view = await reconciliationView(organizationId, query);
  const rows = "rows" in view ? view.rows : [];
  return {
    columns: query.kind === "pending_material" ? ["Order", "Dispatched", "Received", "Pending", "Overdue"] : ["Order", "Dispatched", "Received", "Accepted", "Rejected", "Damaged", "Pending", "Rework"],
    rows: rows.map((row) => "orderNumber" in row ? [row.orderNumber, row.dispatched, row.received, ...(query.kind === "pending_material" ? [row.pending, row.overdue ? "Yes" : "No"] : [row.accepted, row.rejected, row.damaged, row.pending, row.rework])] : []),
    meta: "meta" in view ? view.meta : pageMeta(query, rows.length),
  };
}
