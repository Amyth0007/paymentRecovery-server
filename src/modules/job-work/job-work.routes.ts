import { Router } from "express";
import type { AuthContext, AuthConfig } from "../../common/auth/auth-context.js";
import { usesActionPermissions } from "../../common/auth/auth-context.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import { requireEnabledModule } from "../../common/middleware/module-guards.js";
import {
  createRequireAuth,
  rejectMismatchedOrganization,
  requireActionPermission,
  requireAnyActionPermission,
  requirePasswordChanged,
  requireRole,
  requireTenant,
} from "../../common/middleware/auth-guards.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import { objectIdSchema } from "../../common/validators/schemas.js";
import { requestMeta } from "../audit-logs/audit.service.js";
import { effectiveUserAccess } from "../users/user-access.service.js";
import {
  acknowledgeSchema,
  billBodySchema,
  categoryBodySchema,
  dispatchBodySchema,
  inspectionBodySchema,
  listQuerySchema,
  orderBodySchema,
  paymentBodySchema,
  receiptBodySchema,
  reconciliationBodySchema,
  reportQuerySchema,
  transitionSchema,
  vendorBodySchema,
  vendorStatusSchema,
} from "./job-work.schemas.js";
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
  dashboard,
  ensureCatalog,
  getBill,
  getDispatch,
  getOrder,
  getReceipt,
  getVendor,
  listBills,
  listDispatches,
  listInspections,
  listOrders,
  listReceipts,
  listReconciliations,
  listVendors,
  recordPayment,
  recordReconciliation,
  reconciliationView,
  removeUnlinkedFile,
  report,
  setVendorStatus,
  transitionOrder,
  updateBill,
  updateDispatch,
  updateInspection,
  updateOrder,
  updateReceipt,
  updateVendor,
  vendorHistory,
} from "./job-work.service.js";

const staff = ["org_admin", "sub_admin", "accounts_manager", "employee"] as const;

async function mayAdjustDispatch(auth: AuthContext) {
  if (auth.role === "org_admin" || auth.role === "super_admin" || !usesActionPermissions(auth)) return true;
  const access = await effectiveUserAccess(auth.userId);
  return access?.actions.includes("job_work.approve_dispatch") ?? false;
}

export function createJobWorkRouter(config: AuthConfig) {
  const router = Router();
  const requireAuth = createRequireAuth(config);
  router.use(requireAuth, requirePasswordChanged, requireTenant, requireEnabledModule("job_work"), rejectMismatchedOrganization);

  router.get("/dashboard", requireRole(...staff), requireActionPermission("job_work.view_dashboard"), asyncHandler(async (req, res) => {
    sendSuccess(res, await dashboard(req.auth!.organizationId!));
  }));
  router.get("/catalog", requireRole(...staff), requireAnyActionPermission("job_work.view_vendors", "job_work.view_orders", "job_work.view_inspection"), asyncHandler(async (req, res) => {
    sendSuccess(res, await ensureCatalog(req.auth!.organizationId!));
  }));
  router.post("/service-categories", requireRole(...staff), requireActionPermission("job_work.create_vendor"), asyncHandler(async (req, res) => {
    const body = categoryBodySchema.parse(req.body);
    sendSuccess(res, await addServiceCategory(req.auth!.organizationId!, body.name, body.code), undefined, 201);
  }));
  router.post("/defect-categories", requireRole(...staff), requireActionPermission("job_work.create_inspection"), asyncHandler(async (req, res) => {
    const body = categoryBodySchema.parse(req.body);
    sendSuccess(res, await addDefectCategory(req.auth!.organizationId!, body.name), undefined, 201);
  }));
  router.delete("/attachments/:id", requireRole(...staff), requireAnyActionPermission("job_work.update_vendor", "job_work.update_order", "job_work.update_dispatch", "job_work.update_receipt", "job_work.update_inspection", "job_work.update_bill", "job_work.record_payment"), asyncHandler(async (req, res) => {
    const id = objectIdSchema.parse(req.params.id);
    sendSuccess(res, await removeUnlinkedFile(req.auth!, req.auth!.organizationId!, id, requestMeta(req)));
  }));

  router.get("/vendors", requireRole(...staff), requireActionPermission("job_work.view_vendors"), asyncHandler(async (req, res) => {
    const result = await listVendors(req.auth!.organizationId!, listQuerySchema.parse(req.query));
    sendSuccess(res, result.items, result.meta);
  }));
  router.post("/vendors", requireRole(...staff), requireActionPermission("job_work.create_vendor"), asyncHandler(async (req, res) => {
    sendSuccess(res, await createVendor(req.auth!, req.auth!.organizationId!, vendorBodySchema.parse(req.body), requestMeta(req)), undefined, 201);
  }));
  router.get("/vendors/:id", requireRole(...staff), requireActionPermission("job_work.view_vendors"), asyncHandler(async (req, res) => {
    sendSuccess(res, await getVendor(req.auth!.organizationId!, objectIdSchema.parse(req.params.id)));
  }));
  router.get("/vendors/:id/history", requireRole(...staff), requireActionPermission("job_work.view_vendors"), asyncHandler(async (req, res) => {
    sendSuccess(res, await vendorHistory(req.auth!.organizationId!, objectIdSchema.parse(req.params.id)));
  }));
  router.patch("/vendors/:id", requireRole(...staff), requireActionPermission("job_work.update_vendor"), asyncHandler(async (req, res) => {
    sendSuccess(res, await updateVendor(req.auth!, req.auth!.organizationId!, objectIdSchema.parse(req.params.id), vendorBodySchema.parse(req.body), requestMeta(req)));
  }));
  router.post("/vendors/:id/status", requireRole(...staff), requireActionPermission("job_work.deactivate_vendor"), asyncHandler(async (req, res) => {
    const body = vendorStatusSchema.parse(req.body);
    sendSuccess(res, await setVendorStatus(req.auth!, req.auth!.organizationId!, objectIdSchema.parse(req.params.id), body.status, requestMeta(req)));
  }));

  router.get("/orders", requireRole(...staff), requireActionPermission("job_work.view_orders"), asyncHandler(async (req, res) => {
    const result = await listOrders(req.auth!.organizationId!, listQuerySchema.parse(req.query));
    sendSuccess(res, result.items, result.meta);
  }));
  router.post("/orders", requireRole(...staff), requireActionPermission("job_work.create_order"), asyncHandler(async (req, res) => {
    sendSuccess(res, await createOrder(req.auth!, req.auth!.organizationId!, orderBodySchema.parse(req.body), requestMeta(req)), undefined, 201);
  }));
  router.get("/orders/:id", requireRole(...staff), requireActionPermission("job_work.view_orders"), asyncHandler(async (req, res) => {
    sendSuccess(res, await getOrder(req.auth!.organizationId!, objectIdSchema.parse(req.params.id)));
  }));
  router.patch("/orders/:id", requireRole(...staff), requireActionPermission("job_work.update_order"), asyncHandler(async (req, res) => {
    sendSuccess(res, await updateOrder(req.auth!, req.auth!.organizationId!, objectIdSchema.parse(req.params.id), orderBodySchema.parse(req.body), requestMeta(req)));
  }));
  router.post("/orders/:id/transition", requireRole(...staff), asyncHandler(async (req, res) => {
    const body = transitionSchema.parse(req.body);
    const permission = body.status === "approved" ? "job_work.approve_order" : body.status === "cancelled" ? "job_work.cancel_order" : "job_work.update_order";
    await new Promise<void>((resolve, reject) => {
      requireActionPermission(permission)(req, res, (error) => (error ? reject(error) : resolve()));
    });
    sendSuccess(res, await transitionOrder(req.auth!, req.auth!.organizationId!, objectIdSchema.parse(req.params.id), body.status, body.reason, requestMeta(req)));
  }));

  router.get("/dispatches", requireRole(...staff), requireActionPermission("job_work.view_dispatch"), asyncHandler(async (req, res) => {
    const result = await listDispatches(req.auth!.organizationId!, listQuerySchema.parse(req.query));
    sendSuccess(res, result.items, result.meta);
  }));
  router.post("/dispatches", requireRole(...staff), requireActionPermission("job_work.create_dispatch"), asyncHandler(async (req, res) => {
    const body = dispatchBodySchema.parse(req.body);
    sendSuccess(res, await createDispatch(req.auth!, req.auth!.organizationId!, body, await mayAdjustDispatch(req.auth!), requestMeta(req)), undefined, 201);
  }));
  router.get("/dispatches/:id", requireRole(...staff), requireActionPermission("job_work.view_dispatch"), asyncHandler(async (req, res) => {
    sendSuccess(res, await getDispatch(req.auth!.organizationId!, objectIdSchema.parse(req.params.id)));
  }));
  router.patch("/dispatches/:id", requireRole(...staff), requireActionPermission("job_work.update_dispatch"), asyncHandler(async (req, res) => {
    sendSuccess(res, await updateDispatch(req.auth!, req.auth!.organizationId!, objectIdSchema.parse(req.params.id), dispatchBodySchema.parse(req.body), await mayAdjustDispatch(req.auth!), requestMeta(req)));
  }));
  router.post("/dispatches/:id/cancel", requireRole(...staff), requireActionPermission("job_work.cancel_dispatch"), asyncHandler(async (req, res) => {
    sendSuccess(res, await cancelDispatch(req.auth!, req.auth!.organizationId!, objectIdSchema.parse(req.params.id), requestMeta(req)));
  }));
  router.post("/dispatches/:id/acknowledge", requireRole(...staff), requireActionPermission("job_work.update_dispatch"), asyncHandler(async (req, res) => {
    const body = acknowledgeSchema.parse(req.body);
    sendSuccess(res, await acknowledgeDispatch(req.auth!, req.auth!.organizationId!, objectIdSchema.parse(req.params.id), body.acknowledgedByName, requestMeta(req)));
  }));

  router.get("/receipts", requireRole(...staff), requireActionPermission("job_work.view_receipt"), asyncHandler(async (req, res) => {
    const result = await listReceipts(req.auth!.organizationId!, listQuerySchema.parse(req.query));
    sendSuccess(res, result.items, result.meta);
  }));
  router.post("/receipts", requireRole(...staff), requireActionPermission("job_work.create_receipt"), asyncHandler(async (req, res) => {
    sendSuccess(res, await createReceipt(req.auth!, req.auth!.organizationId!, receiptBodySchema.parse(req.body), requestMeta(req)), undefined, 201);
  }));
  router.get("/receipts/:id", requireRole(...staff), requireActionPermission("job_work.view_receipt"), asyncHandler(async (req, res) => {
    sendSuccess(res, await getReceipt(req.auth!.organizationId!, objectIdSchema.parse(req.params.id)));
  }));
  router.patch("/receipts/:id", requireRole(...staff), requireActionPermission("job_work.update_receipt"), asyncHandler(async (req, res) => {
    sendSuccess(res, await updateReceipt(req.auth!, req.auth!.organizationId!, objectIdSchema.parse(req.params.id), receiptBodySchema.parse(req.body), requestMeta(req)));
  }));

  router.get("/inspections", requireRole(...staff), requireActionPermission("job_work.view_inspection"), asyncHandler(async (req, res) => {
    const result = await listInspections(req.auth!.organizationId!, listQuerySchema.parse(req.query));
    sendSuccess(res, result.items, result.meta);
  }));
  router.post("/inspections", requireRole(...staff), requireActionPermission("job_work.create_inspection"), asyncHandler(async (req, res) => {
    sendSuccess(res, await createInspection(req.auth!, req.auth!.organizationId!, inspectionBodySchema.parse(req.body), requestMeta(req)), undefined, 201);
  }));
  router.patch("/inspections/:id", requireRole(...staff), requireActionPermission("job_work.update_inspection"), asyncHandler(async (req, res) => {
    sendSuccess(res, await updateInspection(req.auth!, req.auth!.organizationId!, objectIdSchema.parse(req.params.id), inspectionBodySchema.parse(req.body), requestMeta(req)));
  }));
  router.post("/inspections/:id/approve", requireRole(...staff), requireActionPermission("job_work.approve_inspection"), asyncHandler(async (req, res) => {
    sendSuccess(res, await approveInspection(req.auth!, req.auth!.organizationId!, objectIdSchema.parse(req.params.id), requestMeta(req)));
  }));

  router.get("/reconciliation", requireRole(...staff), requireActionPermission("job_work.view_reconciliation"), asyncHandler(async (req, res) => {
    sendSuccess(res, await reconciliationView(req.auth!.organizationId!, listQuerySchema.parse(req.query)));
  }));
  router.get("/reconciliation/history", requireRole(...staff), requireActionPermission("job_work.view_reconciliation"), asyncHandler(async (req, res) => {
    const result = await listReconciliations(req.auth!.organizationId!, listQuerySchema.parse(req.query));
    sendSuccess(res, result.items, result.meta);
  }));
  router.post("/reconciliation", requireRole(...staff), requireActionPermission("job_work.perform_reconciliation"), asyncHandler(async (req, res) => {
    sendSuccess(res, await recordReconciliation(req.auth!, req.auth!.organizationId!, reconciliationBodySchema.parse(req.body), requestMeta(req)), undefined, 201);
  }));

  router.get("/bills", requireRole(...staff), requireActionPermission("job_work.view_bills"), asyncHandler(async (req, res) => {
    const result = await listBills(req.auth!.organizationId!, listQuerySchema.parse(req.query));
    sendSuccess(res, result.items, result.meta);
  }));
  router.post("/bills", requireRole(...staff), requireActionPermission("job_work.create_bill"), asyncHandler(async (req, res) => {
    sendSuccess(res, await createBill(req.auth!, req.auth!.organizationId!, billBodySchema.parse(req.body), requestMeta(req)), undefined, 201);
  }));
  router.get("/bills/:id", requireRole(...staff), requireActionPermission("job_work.view_bills"), asyncHandler(async (req, res) => {
    sendSuccess(res, await getBill(req.auth!.organizationId!, objectIdSchema.parse(req.params.id)));
  }));
  router.patch("/bills/:id", requireRole(...staff), requireActionPermission("job_work.update_bill"), asyncHandler(async (req, res) => {
    sendSuccess(res, await updateBill(req.auth!, req.auth!.organizationId!, objectIdSchema.parse(req.params.id), billBodySchema.parse(req.body), requestMeta(req)));
  }));
  router.get("/bills/:id/payments", requireRole(...staff), requireActionPermission("job_work.view_payments"), asyncHandler(async (req, res) => {
    const bill = await getBill(req.auth!.organizationId!, objectIdSchema.parse(req.params.id));
    sendSuccess(res, bill.payments);
  }));
  router.post("/bills/:id/payments", requireRole(...staff), requireActionPermission("job_work.record_payment"), asyncHandler(async (req, res) => {
    sendSuccess(res, await recordPayment(req.auth!, req.auth!.organizationId!, objectIdSchema.parse(req.params.id), paymentBodySchema.parse(req.body), requestMeta(req)), undefined, 201);
  }));

  router.get("/reports", requireRole(...staff), requireActionPermission("job_work.view_reports"), asyncHandler(async (req, res) => {
    sendSuccess(res, await report(req.auth!.organizationId!, reportQuerySchema.parse(req.query)));
  }));

  return router;
}
