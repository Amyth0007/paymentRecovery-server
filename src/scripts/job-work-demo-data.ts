/**
 * Job Work demo data for the demo organization ("Vertex Distribution Pvt Ltd").
 *
 * Everything goes through the real job-work service functions, so order statuses, balances,
 * bill statuses and audit entries are exactly what the app itself would produce. Afterwards the
 * created/updated timestamps are moved back to the business dates so lists and charts look natural.
 *
 * Cases covered
 *   Vendors   active with full details, multi-service, inactive vendor with history, new vendor with no jobs
 *   Orders    every status: draft, created, approved, material_pending, dispatched, in_progress,
 *             partially_received, completed (clean + with shortage note), on_hold, cancelled;
 *             every priority; delayed (past expected delivery) and on-time; multi-item orders
 *   Dispatch  acknowledged / not acknowledged, split dispatches, cancelled dispatch, over-dispatch
 *             with an authorised adjustment reason, overdue expected return
 *   Receipts  full, partial, with rejected and damaged quantities, several receipts per dispatch
 *   Quality   passed, partially passed, rework required, rejected; approved and pending approval
 *   Bills     paid, partially paid, issued (not yet due), overdue, bill without an order,
 *             several payments per bill, spread over six months for the expense chart
 *   Reconciliation snapshots for order, dispatch and vendor scope
 *
 * Re-running removes only this organization's job-work rows first, so it is safe to repeat.
 */
import { and, eq, like } from "drizzle-orm";
import { db } from "../database/connection.js";
import * as t from "../database/schema.js";
import type { AuthContext } from "../common/auth/auth-context.js";
import type { RequestMeta } from "../modules/audit-logs/audit.service.js";
import {
  acknowledgeDispatch,
  addDefectCategory,
  addServiceCategory,
  approveInspection,
  cancelDispatch,
  createBill,
  createDispatch,
  createInspection,
  createOrder,
  createReceipt,
  createVendor,
  ensureCatalog,
  recordPayment,
  recordReconciliation,
  setVendorStatus,
  transitionOrder,
} from "../modules/job-work/job-work.service.js";

const IST_OFFSET_MIN = 330;
const today = () =>
  new Date(Date.now() + IST_OFFSET_MIN * 60_000).toISOString().slice(0, 10);
function day(offset: number) {
  const date = new Date(`${today()}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}
/** A business date at a working hour (IST), never in the future. */
function stamp(date: string, hour = 11) {
  const value = new Date(`${date}T${String(hour).padStart(2, "0")}:00:00+05:30`);
  return value.getTime() > Date.now() ? new Date(Date.now() - 60_000) : value;
}
const rupees = (value: number) => Math.round(value * 100);
/** Payment amount meaning "whatever is still outstanding on the bill (incl. GST)". */
const FULL = -1;

type Order = Awaited<ReturnType<typeof createOrder>>;
type Dispatch = Awaited<ReturnType<typeof createDispatch>>;
type Receipt = Awaited<ReturnType<typeof createReceipt>>;

/** Removes every job-work row of one organization (children first). */
export async function clearJobWork(organizationId: string) {
  const org = (table: any) => eq(table.organizationId, organizationId);
  await db.delete(t.jobWorkPayments).where(org(t.jobWorkPayments));
  await db.delete(t.jobWorkBills).where(org(t.jobWorkBills));
  await db.delete(t.jobWorkReconciliations).where(org(t.jobWorkReconciliations));
  await db.delete(t.jobWorkInspections).where(org(t.jobWorkInspections));
  await db.delete(t.jobWorkReceiptItems).where(org(t.jobWorkReceiptItems));
  await db.delete(t.jobWorkReceipts).where(org(t.jobWorkReceipts));
  await db.delete(t.jobWorkDispatchItems).where(org(t.jobWorkDispatchItems));
  await db.delete(t.jobWorkDispatches).where(org(t.jobWorkDispatches));
  await db.delete(t.jobWorkOrderItems).where(org(t.jobWorkOrderItems));
  await db.delete(t.jobWorkOrders).where(org(t.jobWorkOrders));
  await db.delete(t.jobWorkVendors).where(org(t.jobWorkVendors));
  await db.delete(t.jobWorkServiceCategories).where(org(t.jobWorkServiceCategories));
  await db.delete(t.jobWorkDefectCategories).where(org(t.jobWorkDefectCategories));
  await db.delete(t.jobWorkCounters).where(org(t.jobWorkCounters));
  await db
    .delete(t.auditLogs)
    .where(and(org(t.auditLogs), like(t.auditLogs.action, "job_work.%")));
}

export async function seedJobWork(actor: AuthContext, meta: RequestMeta) {
  const orgId = actor.organizationId!;
  await clearJobWork(orgId);

  // Entity id -> business date, used at the end to back-date rows and their audit entries.
  const dated: Array<{ table: any; id: string; date: string; hour?: number }> = [];

  // ---------- catalog ----------
  await ensureCatalog(orgId);
  await addServiceCategory(orgId, "Laser Cutting");
  await addServiceCategory(orgId, "Anodizing");
  await addDefectCategory(orgId, "Burr / sharp edge");
  await addDefectCategory(orgId, "Rust / oxidation");

  // ---------- vendors ----------
  const vendorSeed = [
    {
      key: "cnc",
      name: "Precision CNC Works",
      contactPerson: "Rajesh Kulkarni",
      email: "rajesh@precisioncnc.test",
      mobile: "9822011223",
      gstNumber: "27AABCP1234F1Z5",
      panNumber: "AABCP1234F",
      address: { line1: "Plot 42, MIDC Bhosari", line2: "", city: "Pune", state: "Maharashtra", postalCode: "411026", country: "India" },
      services: ["cnc", "laser_cutting"],
      paymentTerms: "30 days from invoice",
      bankDetails: { accountName: "Precision CNC Works", accountNumber: "50200012345678", ifsc: "HDFC0000123", bankName: "HDFC Bank" },
      notes: "Preferred vendor for turned and milled components. Tolerances up to ±0.01 mm.",
      date: day(-170),
    },
    {
      key: "heat",
      name: "Shakti Heat Treaters",
      contactPerson: "Mahesh Patil",
      email: "accounts@shaktiheat.test",
      mobile: "9890456712",
      gstNumber: "27AAFFS5678K1Z2",
      panNumber: "AAFFS5678K",
      address: { line1: "Gat No. 118, Chakan Industrial Area", line2: "", city: "Pune", state: "Maharashtra", postalCode: "410501", country: "India" },
      services: ["heat_treatment"],
      paymentTerms: "45 days",
      bankDetails: { accountName: "Shakti Heat Treaters", accountNumber: "912020034567890", ifsc: "UTIB0001234", bankName: "Axis Bank" },
      notes: "Hardening, tempering and case carburising. Batch furnace runs on Tue/Fri.",
      date: day(-165),
    },
    {
      key: "powder",
      name: "ColorCoat Powder Coating",
      contactPerson: "Sunita Deshmukh",
      email: "sunita@colorcoat.test",
      mobile: "9767341289",
      gstNumber: "27AAJCC9012M1Z8",
      panNumber: "AAJCC9012M",
      address: { line1: "Shed 7, Sector 10, PCNTDA", line2: "", city: "Pimpri-Chinchwad", state: "Maharashtra", postalCode: "411019", country: "India" },
      services: ["powder_coating", "painting"],
      paymentTerms: "15 days",
      bankDetails: { accountName: "ColorCoat Powder Coating LLP", accountNumber: "006705012345", ifsc: "ICIC0000067", bankName: "ICICI Bank" },
      notes: "RAL colour shades. Minimum batch 200 pcs.",
      date: day(-160),
    },
    {
      key: "plating",
      name: "Bright Electroplaters",
      contactPerson: "Imran Shaikh",
      email: "imran@brightplating.test",
      mobile: "9823567810",
      gstNumber: "27AAKFB3456P1Z1",
      panNumber: "AAKFB3456P",
      address: { line1: "Unit 3, Kondhwa Industrial Estate", line2: "", city: "Pune", state: "Maharashtra", postalCode: "411048", country: "India" },
      services: ["electroplating", "anodizing"],
      paymentTerms: "30 days",
      bankDetails: { accountName: "Bright Electroplaters", accountNumber: "3456789012", ifsc: "KKBK0001765", bankName: "Kotak Mahindra Bank" },
      notes: "Zinc, nickel and chrome plating. Salt-spray test report with every lot.",
      date: day(-150),
    },
    {
      key: "weld",
      name: "Weldtech Fabricators",
      contactPerson: "Gurpreet Singh",
      email: "gurpreet@weldtech.test",
      mobile: "9881234098",
      gstNumber: "27AAGFW7890Q1Z4",
      panNumber: "AAGFW7890Q",
      address: { line1: "S. No. 56, Talawade Road", line2: "", city: "Pune", state: "Maharashtra", postalCode: "412114", country: "India" },
      services: ["welding", "fabrication"],
      paymentTerms: "Advance 30%, balance on delivery",
      bankDetails: { accountName: "Weldtech Fabricators", accountNumber: "11223344556", ifsc: "SBIN0004567", bankName: "State Bank of India" },
      notes: "MIG/TIG welding and frame fabrication.",
      date: day(-140),
    },
    {
      key: "paint",
      name: "Royal Paints & Finishes",
      contactPerson: "Anil Joshi",
      email: "",
      mobile: "9922887766",
      gstNumber: "",
      panNumber: "",
      address: { line1: "Near Hadapsar Gaon", line2: "", city: "Pune", state: "Maharashtra", postalCode: "411028", country: "India" },
      services: ["painting"],
      paymentTerms: "Cash on delivery",
      bankDetails: { accountName: "", accountNumber: "", ifsc: "", bankName: "" },
      notes: "Small unregistered vendor (no GST). Used for touch-up and rework painting only.",
      date: day(-120),
    },
    {
      key: "old",
      name: "Sai Engineering Works",
      contactPerson: "Prakash More",
      email: "sai.engg@sai.test",
      mobile: "9850012345",
      gstNumber: "27AAHFS2345R1Z9",
      panNumber: "AAHFS2345R",
      address: { line1: "Bhosari Gaon", line2: "", city: "Pune", state: "Maharashtra", postalCode: "411039", country: "India" },
      services: ["cnc", "other"],
      paymentTerms: "30 days",
      bankDetails: { accountName: "Sai Engineering Works", accountNumber: "60123456789", ifsc: "MAHB0000456", bankName: "Bank of Maharashtra" },
      notes: "Deactivated after repeated quality failures. Kept for history.",
      date: day(-175),
    },
    {
      key: "new",
      name: "Nova Laser Solutions",
      contactPerson: "Priya Nair",
      email: "priya@novalaser.test",
      mobile: "9765012398",
      gstNumber: "27AAICN6789S1Z3",
      panNumber: "AAICN6789S",
      address: { line1: "Hinjewadi Phase 2", line2: "", city: "Pune", state: "Maharashtra", postalCode: "411057", country: "India" },
      services: ["laser_cutting"],
      paymentTerms: "30 days",
      bankDetails: { accountName: "Nova Laser Solutions Pvt Ltd", accountNumber: "77889900112", ifsc: "YESB0000221", bankName: "Yes Bank" },
      notes: "Newly onboarded – trial order planned.",
      date: day(-3),
    },
  ];
  const vendors: Record<string, string> = {};
  for (const { key, date, ...body } of vendorSeed) {
    const vendor = await createVendor(actor, orgId, { ...body, attachmentIds: [] }, meta);
    vendors[key] = vendor.id;
    dated.push({ table: t.jobWorkVendors, id: vendor.id, date, hour: 10 });
  }

  // ---------- helpers ----------
  let challan = 140;
  type Line = { productName: string; productCode: string; processingType: string; quantity: number; unit: string; rate: number; description?: string };
  async function order(
    vendor: string,
    orderDate: string,
    expectedDeliveryDate: string,
    items: Line[],
    opts: { priority?: "low" | "normal" | "high" | "urgent"; instructions?: string; draft?: boolean } = {},
  ): Promise<Order> {
    const created = await createOrder(
      actor,
      orgId,
      {
        vendorId: vendors[vendor]!,
        priority: opts.priority ?? "normal",
        orderDate,
        expectedDeliveryDate,
        instructions: opts.instructions ?? "",
        attachmentIds: [],
        status: opts.draft ? "draft" : "created",
        items: items.map((item) => ({
          productName: item.productName,
          productCode: item.productCode,
          description: item.description ?? "",
          processingType: item.processingType,
          quantity: item.quantity,
          unit: item.unit,
          rateMinor: rupees(item.rate),
        })),
      },
      meta,
    );
    dated.push({ table: t.jobWorkOrders, id: created.id, date: orderDate, hour: 10 });
    return created;
  }
  /** Manual status change; skipped when material movement already put the order in that status. */
  async function move(o: Order, status: Parameters<typeof transitionOrder>[3], reason = "") {
    const [current] = await db.select({ status: t.jobWorkOrders.status }).from(t.jobWorkOrders).where(eq(t.jobWorkOrders.id, o.id)).limit(1);
    if (current?.status === status) return;
    await transitionOrder(actor, orgId, o.id, status, reason, meta);
  }
  async function approve(o: Order, date: string) {
    await move(o, "approved");
    await db.update(t.jobWorkOrders).set({ approvedAt: stamp(date, 15) }).where(eq(t.jobWorkOrders.id, o.id));
  }
  async function dispatch(
    o: Order,
    date: string,
    expectedReturnDate: string,
    qty: number[],
    opts: { transporter?: string; vehicle?: string; remarks?: string; adjustment?: string[]; ack?: string } = {},
  ): Promise<Dispatch> {
    const created = await createDispatch(
      actor,
      orgId,
      {
        orderId: o.id,
        challanNumber: `DC/${date.slice(2, 4)}${date.slice(5, 7)}/${String(++challan).padStart(3, "0")}`,
        dispatchDate: date,
        expectedReturnDate,
        transporter: opts.transporter ?? "Own tempo",
        vehicleNumber: opts.vehicle ?? "MH12 KT 4521",
        remarks: opts.remarks ?? "",
        attachmentIds: [],
        items: o.items
          .map((item, index) => ({ orderItemId: item.id, quantity: qty[index] ?? 0, adjustmentReason: opts.adjustment?.[index] ?? "" }))
          .filter((line) => line.quantity > 0),
      },
      Boolean(opts.adjustment),
      meta,
    );
    dated.push({ table: t.jobWorkDispatches, id: created.id, date, hour: 12 });
    if (opts.ack) {
      await acknowledgeDispatch(actor, orgId, created.id, opts.ack, meta);
      await db.update(t.jobWorkDispatches).set({ acknowledgedAt: stamp(date, 17) }).where(eq(t.jobWorkDispatches.id, created.id));
    }
    return created;
  }
  /** lines: [received, accepted, rejected, damaged] per dispatch line (same order as the dispatch). */
  async function receive(d: Dispatch, date: string, lines: Array<[number, number, number, number]>, remarks = ""): Promise<Receipt> {
    const created = await createReceipt(
      actor,
      orgId,
      {
        dispatchId: d.id,
        receivedDate: date,
        remarks,
        attachmentIds: [],
        items: d.items
          .map((item, index) => {
            const [receivedQty, acceptedQty, rejectedQty, damagedQty] = lines[index] ?? [0, 0, 0, 0];
            return { dispatchItemId: item.id, receivedQty, acceptedQty, rejectedQty, damagedQty };
          })
          .filter((line) => line.receivedQty > 0),
      },
      meta,
    );
    dated.push({ table: t.jobWorkReceipts, id: created.id, date, hour: 14 });
    return created;
  }
  async function inspect(
    r: Receipt,
    lineIndex: number,
    date: string,
    q: { inspected: number; accepted: number; rejected?: number; rework?: number; defect?: string; reason?: string; notes?: string; approve?: boolean; inspector?: string },
  ) {
    const line = r.items[lineIndex]!;
    const row = await createInspection(
      actor,
      orgId,
      {
        receiptItemId: line.id,
        inspectedQty: q.inspected,
        acceptedQty: q.accepted,
        rejectedQty: q.rejected ?? 0,
        reworkQty: q.rework ?? 0,
        defectCategory: q.defect ?? "",
        rejectionReason: q.reason ?? "",
        notes: q.notes ?? "",
        inspectionDate: date,
        inspectorName: q.inspector ?? "Vikram Rao (QC)",
        attachmentIds: [],
      },
      meta,
    );
    dated.push({ table: t.jobWorkInspections, id: row!.id, date, hour: 16 });
    if (q.approve !== false) {
      await approveInspection(actor, orgId, row!.id, meta);
      await db.update(t.jobWorkInspections).set({ approvedAt: stamp(date, 18) }).where(eq(t.jobWorkInspections.id, row!.id));
    }
  }
  async function bill(
    vendor: string,
    o: Order | null,
    invoiceDate: string,
    dueDate: string,
    amount: number,
    opts: { invoiceNo: string; gst?: boolean; notes?: string; payments?: Array<{ amount: number; date: string; method: string; reference: string; notes?: string }> },
  ) {
    const amountMinor = rupees(amount);
    const taxMinor = opts.gst === false ? 0 : Math.round(amountMinor * 0.18);
    const created = await createBill(
      actor,
      orgId,
      { vendorId: vendors[vendor]!, orderId: o?.id ?? null, vendorInvoiceNumber: opts.invoiceNo, invoiceDate, dueDate, amountMinor, taxMinor, notes: opts.notes ?? "", attachmentIds: [] },
      meta,
    );
    dated.push({ table: t.jobWorkBills, id: created.id, date: invoiceDate, hour: 13 });
    let outstanding = amountMinor + taxMinor;
    for (const payment of opts.payments ?? []) {
      const amountPaid = payment.amount === FULL ? outstanding : rupees(payment.amount);
      outstanding -= amountPaid;
      await recordPayment(actor, orgId, created.id, { amountMinor: amountPaid, paidOn: payment.date, method: payment.method, reference: payment.reference, notes: payment.notes ?? "", attachmentIds: [] }, meta);
    }
    return created;
  }

  // =================================================================
  // HISTORY – completed jobs spread over six months (expense chart, vendor performance)
  // =================================================================
  const shaft = (qty: number): Line => ({ productName: "Drive Shaft Ø25", productCode: "VD-SH-025", processingType: "cnc", quantity: qty, unit: "pcs", rate: 85, description: "EN8 bar, turn + mill keyway" });
  const flange = (qty: number): Line => ({ productName: "Mounting Flange 100 mm", productCode: "VD-FL-100", processingType: "cnc", quantity: qty, unit: "pcs", rate: 140 });
  const gear = (qty: number): Line => ({ productName: "Spur Gear 40T", productCode: "VD-GR-040", processingType: "heat_treatment", quantity: qty, unit: "pcs", rate: 32, description: "Case carburise to 58-62 HRC" });
  const bracket = (qty: number): Line => ({ productName: "Rack Bracket L-type", productCode: "VD-BR-L01", processingType: "powder_coating", quantity: qty, unit: "pcs", rate: 18, description: "RAL 7035 light grey, 60-80 micron" });
  const fastener = (kg: number): Line => ({ productName: "Hex Bolt M10 (bulk)", productCode: "VD-HB-M10", processingType: "electroplating", quantity: kg, unit: "kg", rate: 42, description: "Zinc yellow passivation, 8-12 micron" });
  const frame = (qty: number): Line => ({ productName: "Pallet Rack Frame 2.4 m", productCode: "VD-RF-240", processingType: "welding", quantity: qty, unit: "pcs", rate: 650 });

  // H1 – clean completed job, fully paid (≈ 5 months ago)
  {
    const o = await order("cnc", day(-150), day(-135), [shaft(400), flange(150)], { instructions: "Supply with dimensional report for first 5 pcs." });
    await approve(o, day(-150));
    const d = await dispatch(o, day(-148), day(-136), [400, 150], { ack: "Rajesh Kulkarni" });
    const r = await receive(d, day(-137), [[400, 400, 0, 0], [150, 150, 0, 0]], "Received in full. Packing OK.");
    await inspect(r, 0, day(-136), { inspected: 400, accepted: 400, notes: "All dimensions within tolerance." });
    await inspect(r, 1, day(-136), { inspected: 150, accepted: 150 });
    await move(o, "in_progress");
    await move(o, "completed");
    await bill("cnc", o, day(-135), day(-105), 400 * 85 + 150 * 140, { invoiceNo: "PCW/24-25/0381", payments: [{ amount: FULL, date: day(-108), method: "NEFT", reference: "UTR HDFCN52618890" }] });
  }
  // H2 – heat treatment, completed, paid in two instalments (≈ 4 months ago)
  {
    const o = await order("heat", day(-125), day(-115), [gear(1200)], { priority: "high" });
    await approve(o, day(-125));
    const d = await dispatch(o, day(-124), day(-117), [1200], { transporter: "Shree Logistics", vehicle: "MH14 GD 9087", ack: "Mahesh Patil" });
    const r = await receive(d, day(-116), [[1200, 1188, 12, 0]], "12 pcs cracked during quench – vendor informed.");
    await inspect(r, 0, day(-115), { inspected: 1200, accepted: 1188, rejected: 12, defect: "Crack", reason: "Quench cracks at tooth root" });
    await move(o, "in_progress");
    await move(o, "completed");
    await bill("heat", o, day(-115), day(-70), 1188 * 32, { invoiceNo: "SHT/1127", notes: "Billed for accepted quantity only.", payments: [
      { amount: 20000, date: day(-90), method: "Cheque", reference: "CHQ 004512" },
      { amount: FULL, date: day(-72), method: "NEFT", reference: "UTR UTIBN11872230", notes: "Balance payment" },
    ] });
  }
  // H3 – old vendor (later deactivated): completed with a large rejection
  {
    const o = await order("old", day(-110), day(-95), [flange(300)], { priority: "low" });
    await approve(o, day(-110));
    const d = await dispatch(o, day(-108), day(-96), [300], { ack: "Prakash More" });
    const r = await receive(d, day(-92), [[300, 210, 75, 15]], "Late by 4 days. Many pieces out of tolerance, 15 dented in transit.");
    await inspect(r, 0, day(-91), { inspected: 300, accepted: 210, rejected: 60, rework: 30, defect: "Dimension", reason: "Bore oversize by 0.08 mm" });
    await move(o, "in_progress");
    await move(o, "completed", "Closed after vendor agreed to debit note for rejected pieces.");
    await bill("old", o, day(-90), day(-60), 210 * 140, { invoiceNo: "SEW/2291", payments: [{ amount: FULL, date: day(-58), method: "RTGS", reference: "UTR MAHBR20056712" }] });
  }
  // H4 – powder coating, completed, paid (≈ 3 months ago)
  {
    const o = await order("powder", day(-95), day(-85), [bracket(2500)]);
    await approve(o, day(-95));
    const d = await dispatch(o, day(-94), day(-86), [2500], { ack: "Sunita Deshmukh" });
    const r = await receive(d, day(-86), [[2500, 2480, 20, 0]]);
    await inspect(r, 0, day(-85), { inspected: 2500, accepted: 2480, rejected: 20, defect: "Coating", reason: "Orange peel / thin coat on edges" });
    await move(o, "in_progress");
    await move(o, "completed");
    await bill("powder", o, day(-85), day(-70), 2480 * 18, { invoiceNo: "CC/0915", payments: [{ amount: FULL, date: day(-71), method: "UPI", reference: "UPI 431298776512" }] });
  }
  // H5 – electroplating, completed with shortage note, bill partially paid (≈ 2 months ago)
  let h5: Order;
  {
    const o = (h5 = await order("plating", day(-65), day(-50), [fastener(500)]));
    await approve(o, day(-65));
    const d = await dispatch(o, day(-63), day(-52), [500], { ack: "Imran Shaikh" });
    const r = await receive(d, day(-50), [[480, 476, 4, 0]], "Short by 20 kg – vendor claims process loss.");
    await inspect(r, 0, day(-49), { inspected: 480, accepted: 476, rejected: 4, defect: "Coating", reason: "White rust spots" });
    await move(o, "completed", "20 kg short accepted as process loss as per agreement; debit note raised.");
    await bill("plating", o, day(-48), day(-18), 476 * 42, { invoiceNo: "BEP/24-25/774", payments: [{ amount: 10000, date: day(-30), method: "NEFT", reference: "UTR KKBKN30098712" }] });
  }
  // H6 – fabrication, completed last month, unpaid & overdue bill
  {
    const o = await order("weld", day(-45), day(-25), [frame(60)], { priority: "high", instructions: "Weld as per drawing VD-RF-240 rev C. Grind all joints flush." });
    await approve(o, day(-45));
    const d1 = await dispatch(o, day(-44), day(-30), [30], { transporter: "Raj Transport", vehicle: "MH12 RS 7712", ack: "Gurpreet Singh" });
    const d2 = await dispatch(o, day(-38), day(-26), [30], { transporter: "Raj Transport", vehicle: "MH12 RS 7712", ack: "Gurpreet Singh" });
    const r1 = await receive(d1, day(-29), [[30, 30, 0, 0]]);
    const r2 = await receive(d2, day(-24), [[30, 29, 0, 1]], "1 frame bent during unloading.");
    await inspect(r1, 0, day(-28), { inspected: 30, accepted: 30 });
    await inspect(r2, 0, day(-23), { inspected: 29, accepted: 29, notes: "Bent frame excluded from inspection (damaged in transit)." });
    await move(o, "in_progress");
    await move(o, "completed");
    await bill("weld", o, day(-22), day(-7), 60 * 650, { invoiceNo: "WTF/1045", notes: "Follow up – payment overdue." });
  }

  // =================================================================
  // LIVE PIPELINE – one order per status
  // =================================================================
  // in_progress, DELAYED: dispatched + acknowledged, vendor working, expected delivery passed
  {
    const o = await order("cnc", day(-28), day(-6), [shaft(800), { productName: "Coupling Hub", productCode: "VD-CH-030", processingType: "cnc", quantity: 250, unit: "pcs", rate: 95 }], { priority: "urgent", instructions: "Urgent for Mehta Traders order. Call before dispatch." });
    await approve(o, day(-27));
    await dispatch(o, day(-26), day(-8), [800, 250], { ack: "Rajesh Kulkarni", remarks: "Raw bars – 2 bundles." });
    await move(o, "in_progress");
  }
  // partially_received: two dispatches, partial receipt with rejection, damage and rework
  let partial: { order: Order; receipt: Receipt };
  {
    const o = await order("heat", day(-20), day(5), [gear(2000), { productName: "Pinion Shaft", productCode: "VD-PS-018", processingType: "heat_treatment", quantity: 600, unit: "pcs", rate: 28 }], { priority: "high" });
    await approve(o, day(-20));
    const d1 = await dispatch(o, day(-19), day(-9), [1200, 600], { transporter: "Shree Logistics", vehicle: "MH14 GD 9087", ack: "Mahesh Patil" });
    await dispatch(o, day(-12), day(2), [800, 0], { transporter: "Shree Logistics", vehicle: "MH14 HJ 1230" });
    const r = await receive(d1, day(-8), [[1000, 940, 40, 20], [600, 600, 0, 0]], "Balance 200 gears from first lot still at vendor.");
    await inspect(r, 0, day(-7), { inspected: 1000, accepted: 920, rejected: 40, rework: 40, defect: "Incomplete process", reason: "Hardness below 56 HRC on 40 pcs – re-temper", approve: false, notes: "Awaiting QC manager approval." });
    await inspect(r, 1, day(-7), { inspected: 600, accepted: 600 });
    partial = { order: o, receipt: r };
  }
  // in_progress after full receipt: inspection fully REJECTED, rework sent to vendor
  {
    const o = await order("paint", day(-18), day(-4), [{ productName: "Cabinet Door Panel", productCode: "VD-DP-600", processingType: "painting", quantity: 120, unit: "pcs", rate: 55 }], { instructions: "Touch-up paint after powder-coat rejection." });
    await approve(o, day(-18));
    const d = await dispatch(o, day(-17), day(-10), [120], { transporter: "Hand delivery", vehicle: "", ack: "Anil Joshi" });
    const r = await receive(d, day(-9), [[120, 120, 0, 0]]);
    await inspect(r, 0, day(-8), { inspected: 80, accepted: 0, rejected: 80, defect: "Surface finish", reason: "Paint runs and dust inclusion on all inspected pieces" });
    await inspect(r, 0, day(-6), { inspected: 40, accepted: 0, rework: 40, defect: "Surface finish", reason: "Uneven shade – send back for rework", approve: false });
    await move(o, "in_progress");
    await bill("paint", o, day(-9), day(-9), 120 * 55, { invoiceNo: "RP-118", gst: false, notes: "Cash bill. On hold until rework is done." });
  }
  // dispatched: material with vendor, not yet acknowledged, return due soon
  {
    const o = await order("powder", day(-6), day(8), [bracket(3000), { productName: "Shelf Panel 900 mm", productCode: "VD-SP-900", processingType: "powder_coating", quantity: 800, unit: "pcs", rate: 26 }]);
    await approve(o, day(-6));
    await dispatch(o, day(-4), day(6), [3000, 800], { transporter: "VRL Logistics", vehicle: "MH12 PQ 3344", remarks: "Challan copy pending signature." });
  }
  // dispatched with OVER-DISPATCH adjustment (extra material for process allowance)
  {
    const o = await order("cnc", day(-10), day(10), [flange(500)]);
    await approve(o, day(-10));
    await dispatch(o, day(-9), day(9), [525], { adjustment: ["5% extra blanks for setup and machining allowance – approved by plant head"], ack: "Rajesh Kulkarni" });
  }
  // dispatched, return OVERDUE (expected return passed, nothing received)
  {
    const o = await order("plating", day(-30), day(-2), [fastener(350)], { priority: "high" });
    await approve(o, day(-30));
    await dispatch(o, day(-29), day(-12), [350], { ack: "Imran Shaikh", remarks: "Vendor reported plant shutdown for 1 week." });
  }
  // material_pending: approved, waiting for raw material from stores
  {
    const o = await order("weld", day(-5), day(20), [frame(40), { productName: "Base Plate 200x200", productCode: "VD-BP-200", processingType: "fabrication", quantity: 160, unit: "pcs", rate: 75 }], { instructions: "Steel sections expected from supplier on Friday." });
    await approve(o, day(-5));
    await move(o, "material_pending");
  }
  // approved: ready to dispatch
  {
    const o = await order("heat", day(-3), day(12), [gear(1500)]);
    await approve(o, day(-2));
  }
  // created: awaiting approval (urgent)
  await order("plating", day(-1), day(10), [fastener(250), { productName: "Washer M10 (bulk)", productCode: "VD-WS-M10", processingType: "electroplating", quantity: 80, unit: "kg", rate: 38 }], { priority: "urgent", instructions: "Customer audit next week – prioritise." });
  // created: low priority
  await order("powder", day(0), day(25), [bracket(1000)], { priority: "low" });
  // draft: not yet submitted
  await order("cnc", day(0), day(21), [{ productName: "Trial Spindle", productCode: "VD-TS-001", processingType: "cnc", quantity: 20, unit: "pcs", rate: 450 }], { draft: true, instructions: "Draft – waiting for final drawing from design." });
  // on_hold: dispatched, then held
  {
    const o = await order("weld", day(-15), day(3), [frame(25)]);
    await approve(o, day(-15));
    await dispatch(o, day(-14), day(1), [25], { transporter: "Raj Transport", vehicle: "MH12 RS 7712", ack: "Gurpreet Singh" });
    await move(o, "on_hold", "Customer changed frame height – waiting for revised drawing.");
  }
  // on_hold: created, then held before approval
  {
    const o = await order("cnc", day(-8), day(15), [shaft(300)], { priority: "low" });
    await move(o, "on_hold", "Budget approval pending for this quarter.");
  }
  // cancelled: dispatch cancelled first, then order cancelled
  {
    const o = await order("powder", day(-22), day(-8), [bracket(1500)]);
    await approve(o, day(-22));
    const d = await dispatch(o, day(-21), day(-10), [1500]);
    await cancelDispatch(actor, orgId, d.id, meta);
    await move(o, "cancelled", "Customer order cancelled – material returned to stores before pickup.");
  }
  // cancelled: draft scrapped
  {
    const o = await order("paint", day(-12), day(-2), [{ productName: "Signage Board", productCode: "VD-SB-01", processingType: "painting", quantity: 10, unit: "pcs", rate: 300 }], { draft: true });
    await move(o, "cancelled", "Duplicate order entered by mistake.");
  }

  // =================================================================
  // BILLS not tied to a single order, and future-due bills
  // =================================================================
  await bill("cnc", null, day(-14), day(16), 18500, { invoiceNo: "PCW/24-25/0512", notes: "Fixture making charges – general, not linked to an order." });
  await bill("heat", partial.order, day(-6), day(39), 600 * 28, { invoiceNo: "SHT/1203", notes: "Part bill for pinion shafts received." });
  await bill("weld", null, day(-40), day(-10), 8000, { invoiceNo: "WTF/0998", notes: "Advance for frame jig – paid.", payments: [{ amount: FULL, date: day(-39), method: "NEFT", reference: "UTR SBINN39001234" }] });

  // ---------- reconciliations ----------
  const recDates: Array<{ id?: string; date: string }> = [];
  const r1 = await recordReconciliation(actor, orgId, { scope: "order", scopeId: h5.id, notes: "20 kg shortage accepted as process loss. Debit note DN-031 issued." }, meta);
  recDates.push({ id: r1?.id, date: day(-47) });
  const r2 = await recordReconciliation(actor, orgId, { scope: "dispatch", scopeId: partial.receipt.dispatchId, notes: "200 gears still with vendor; 20 damaged in transit claimed with transporter." }, meta);
  recDates.push({ id: r2?.id, date: day(-7) });
  const r3 = await recordReconciliation(actor, orgId, { scope: "vendor", scopeId: vendors.old!, notes: "Final reconciliation before deactivating vendor." }, meta);
  recDates.push({ id: r3?.id, date: day(-60) });
  for (const rec of recDates) if (rec.id) await db.update(t.jobWorkReconciliations).set({ createdAt: stamp(rec.date, 17) }).where(eq(t.jobWorkReconciliations.id, rec.id));

  // ---------- vendor deactivated after history ----------
  await setVendorStatus(actor, orgId, vendors.old!, "inactive", meta);

  // ---------- back-date rows and their audit entries ----------
  for (const entry of dated) {
    const when = stamp(entry.date, entry.hour);
    const values: Record<string, Date> = { createdAt: when };
    if ("updatedAt" in entry.table) values.updatedAt = when;
    await db.update(entry.table).set(values).where(eq(entry.table.id, entry.id));
    await db.update(t.auditLogs).set({ createdAt: when }).where(and(eq(t.auditLogs.organizationId, orgId), eq(t.auditLogs.entityId, entry.id)));
  }
  const paymentRows = await db.select({ id: t.jobWorkPayments.id, paidOn: t.jobWorkPayments.paidOn }).from(t.jobWorkPayments).where(eq(t.jobWorkPayments.organizationId, orgId));
  for (const payment of paymentRows) {
    await db.update(t.jobWorkPayments).set({ createdAt: stamp(payment.paidOn, 15) }).where(eq(t.jobWorkPayments.id, payment.id));
    await db.update(t.auditLogs).set({ createdAt: stamp(payment.paidOn, 15) }).where(eq(t.auditLogs.entityId, payment.id));
  }

  const count = (table: any) => db.$count(table, eq(table.organizationId, orgId));
  const statuses = await db.select({ status: t.jobWorkOrders.status }).from(t.jobWorkOrders).where(eq(t.jobWorkOrders.organizationId, orgId));
  const bills = await db.select({ status: t.jobWorkBills.status }).from(t.jobWorkBills).where(eq(t.jobWorkBills.organizationId, orgId));
  const tally = (rows: Array<{ status: string }>) => rows.reduce<Record<string, number>>((acc, row) => ({ ...acc, [row.status]: (acc[row.status] ?? 0) + 1 }), {});
  return {
    vendors: await count(t.jobWorkVendors),
    orders: statuses.length,
    dispatches: await count(t.jobWorkDispatches),
    receipts: await count(t.jobWorkReceipts),
    inspections: await count(t.jobWorkInspections),
    bills: bills.length,
    payments: await count(t.jobWorkPayments),
    reconciliations: await count(t.jobWorkReconciliations),
    orderStatuses: tally(statuses),
    billStatuses: tally(bills),
  };
}
