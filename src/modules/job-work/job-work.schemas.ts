import { z } from "zod";
import { objectIdSchema } from "../../common/validators/schemas.js";
import { ORDER_STATUSES } from "./job-work.calc.js";

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a YYYY-MM-DD date");
const qtySchema = z.number().positive().max(1_000_000_000);
const moneySchema = z.number().int().nonnegative().max(9_000_000_000_000_000);
const attachmentsSchema = z.array(objectIdSchema).max(12).default([]);

const addressSchema = z.object({
  line1: z.string().trim().max(200).default(""),
  line2: z.string().trim().max(200).default(""),
  city: z.string().trim().max(80).default(""),
  state: z.string().trim().max(80).default(""),
  postalCode: z.string().trim().max(12).default(""),
  country: z.string().trim().max(80).default("India"),
});

const bankSchema = z.object({
  accountName: z.string().trim().max(120).default(""),
  accountNumber: z.string().trim().max(40).default(""),
  ifsc: z.string().trim().max(20).default(""),
  bankName: z.string().trim().max(120).default(""),
});

export const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(120).optional(),
  status: z.string().trim().max(40).optional(),
  vendorId: objectIdSchema.optional(),
  orderId: objectIdSchema.optional(),
  dispatchId: objectIdSchema.optional(),
  fromDate: dateSchema.optional(),
  toDate: dateSchema.optional(),
  scope: z.enum(["order", "dispatch", "vendor", "item"]).optional(),
});

export const vendorBodySchema = z.object({
  name: z.string().trim().min(1).max(160),
  code: z.string().trim().max(40).optional(),
  contactPerson: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(160).or(z.literal("")).default(""),
  mobile: z.string().trim().min(8).max(20),
  gstNumber: z.string().trim().max(15).default(""),
  panNumber: z.string().trim().max(10).default(""),
  address: addressSchema.default({ line1: "", line2: "", city: "", state: "", postalCode: "", country: "India" }),
  services: z.array(z.string().trim().min(1).max(40)).max(30).default([]),
  paymentTerms: z.string().trim().max(200).default(""),
  bankDetails: bankSchema.default({ accountName: "", accountNumber: "", ifsc: "", bankName: "" }),
  notes: z.string().trim().max(2000).default(""),
  attachmentIds: attachmentsSchema,
});

export const vendorStatusSchema = z.object({ status: z.enum(["active", "inactive"]) });

export const orderItemSchema = z.object({
  productName: z.string().trim().min(1).max(160),
  productCode: z.string().trim().max(60).default(""),
  description: z.string().trim().max(500).default(""),
  processingType: z.string().trim().max(80).default(""),
  quantity: qtySchema,
  unit: z.string().trim().min(1).max(20),
  rateMinor: moneySchema,
});

export const orderBodySchema = z.object({
  vendorId: objectIdSchema,
  priority: z.enum(["low", "normal", "high", "urgent"]).default("normal"),
  orderDate: dateSchema,
  expectedDeliveryDate: dateSchema,
  instructions: z.string().trim().max(4000).default(""),
  attachmentIds: attachmentsSchema,
  items: z.array(orderItemSchema).min(1).max(50),
  status: z.enum(["draft", "created"]).default("created"),
});

export const transitionSchema = z.object({
  status: z.enum(ORDER_STATUSES),
  reason: z.string().trim().max(500).default(""),
});

export const dispatchItemSchema = z.object({
  orderItemId: objectIdSchema,
  quantity: qtySchema,
  adjustmentReason: z.string().trim().max(300).default(""),
});

export const dispatchBodySchema = z.object({
  orderId: objectIdSchema,
  challanNumber: z.string().trim().max(60).default(""),
  dispatchDate: dateSchema,
  expectedReturnDate: dateSchema.or(z.literal("")).default(""),
  transporter: z.string().trim().max(120).default(""),
  vehicleNumber: z.string().trim().max(40).default(""),
  remarks: z.string().trim().max(2000).default(""),
  attachmentIds: attachmentsSchema,
  items: z.array(dispatchItemSchema).min(1).max(50),
});

export const acknowledgeSchema = z.object({ acknowledgedByName: z.string().trim().min(1).max(120) });

export const receiptItemSchema = z.object({
  dispatchItemId: objectIdSchema,
  receivedQty: qtySchema,
  acceptedQty: z.number().nonnegative().max(1_000_000_000),
  rejectedQty: z.number().nonnegative().max(1_000_000_000),
  damagedQty: z.number().nonnegative().max(1_000_000_000),
});

export const receiptBodySchema = z.object({
  dispatchId: objectIdSchema,
  receivedDate: dateSchema,
  remarks: z.string().trim().max(2000).default(""),
  attachmentIds: attachmentsSchema,
  items: z.array(receiptItemSchema).min(1).max(50),
});

export const inspectionBodySchema = z.object({
  receiptItemId: objectIdSchema,
  inspectedQty: qtySchema,
  acceptedQty: z.number().nonnegative(),
  rejectedQty: z.number().nonnegative(),
  reworkQty: z.number().nonnegative(),
  defectCategory: z.string().trim().max(80).default(""),
  rejectionReason: z.string().trim().max(500).default(""),
  notes: z.string().trim().max(2000).default(""),
  inspectionDate: dateSchema,
  inspectorName: z.string().trim().min(1).max(120),
  attachmentIds: attachmentsSchema,
});

export const reconciliationBodySchema = z.object({
  scope: z.enum(["order", "dispatch", "vendor", "item"]),
  scopeId: objectIdSchema,
  notes: z.string().trim().max(2000).default(""),
});

export const billBodySchema = z.object({
  vendorId: objectIdSchema,
  orderId: objectIdSchema.optional().nullable(),
  vendorInvoiceNumber: z.string().trim().max(80).default(""),
  invoiceDate: dateSchema,
  dueDate: dateSchema,
  amountMinor: moneySchema,
  taxMinor: moneySchema.default(0),
  notes: z.string().trim().max(2000).default(""),
  attachmentIds: attachmentsSchema,
});

export const paymentBodySchema = z.object({
  amountMinor: z.number().int().positive(),
  paidOn: dateSchema,
  method: z.string().trim().max(40).default(""),
  reference: z.string().trim().max(80).default(""),
  notes: z.string().trim().max(500).default(""),
  attachmentIds: attachmentsSchema,
});

export const categoryBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  code: z.string().trim().min(1).max(40).optional(),
});

export const reportQuerySchema = listQuerySchema.extend({
  kind: z.enum([
    "orders",
    "vendor_jobs",
    "pending_material",
    "delayed",
    "dispatches",
    "receipts",
    "reconciliation",
    "quality",
    "vendor_performance",
    "bills",
    "outstanding",
    "expenses",
  ]),
});
