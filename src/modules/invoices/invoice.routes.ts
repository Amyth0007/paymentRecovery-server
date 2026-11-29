/**
 * ============================================================================
 * INVOICE ROUTES  —  HTTP layer for /api/v1/invoices
 * ============================================================================
 *
 * FLOW
 *   app.ts (app.use("/api/v1/invoices", ...))
 *     └─► invoice.routes.ts   guards -> zod-parse body/query/params
 *           └─► invoice.service.ts   lifecycle rules + SQL
 *                 └─► PostgreSQL (invoices, ledger_entries, invoice_acknowledgements)
 *     ◄── sendSuccess -> { success: true, data, meta? }
 *
 * GUARDS ON EVERY ROUTE
 *   requireAuth -> requirePasswordChanged -> requireTenant ->
 *   requireEnabledModule("invoices") -> rejectMismatchedOrganization,
 *   then per route: requireRole(...) + requireActionPermission("invoices.*").
 *
 * ENDPOINTS                                   roles                          permission
 *   GET    /api/v1/invoices                    admin/sub/accounts/employee    invoices.view
 *          -> { success, data: Invoice[], meta: { page, limit, total } }
 *   POST   /api/v1/invoices                    admin/sub/accounts             invoices.create
 *          -> 201 { success, data: Invoice (documentStatus "draft") }
 *   GET    /api/v1/invoices/:id                admin/sub/accounts/employee    invoices.view
 *          -> { success, data: Invoice (with customer contact fields) }
 *   PATCH  /api/v1/invoices/:id                admin/sub/accounts             invoices.update_draft
 *          -> { success, data: Invoice }   (issued invoices: notes only)
 *   POST   /api/v1/invoices/:id/issue          admin/sub/accounts             invoices.issue
 *          -> { success, data: Invoice (documentStatus "issued") }
 *   POST   /api/v1/invoices/:id/cancel         admin/sub/accounts             invoices.cancel
 *          -> { success, data: Invoice (documentStatus "cancelled") }
 *   DELETE /api/v1/invoices/:id                admin/sub/accounts             invoices.create
 *          -> { success, data: { success: true } }   (drafts only)
 *   POST   /api/v1/invoices/:id/acknowledgements  admin/sub/accounts          invoices.acknowledge
 *          -> { success, data: { invoice, acknowledgement } }
 *   GET    /api/v1/invoices/:id/acknowledgements  admin/sub/accounts          invoices.view
 *          -> { success, data: AcknowledgementEvent[] }
 *
 * (admin = org_admin, sub = sub_admin, accounts = accounts_manager)
 * ============================================================================
 */
import { Router } from "express";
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
  cancelInvoiceSchema,
  createInvoiceDraftSchema,
  invoiceListQuerySchema,
  updateAcknowledgementSchema,
  updateInvoiceDraftSchema,
} from "./invoice.schemas.js";
import {
  cancelInvoice,
  createDraft,
  discardDraft,
  getAcknowledgementHistory,
  getInvoice,
  issueInvoice,
  listInvoices,
  updateAcknowledgement,
  updateDraft,
} from "./invoice.service.js";

/**
 * Builds the /api/v1/invoices router. Called once from app.ts.
 *
 * EXAMPLE
 *   app.use("/api/v1/invoices", createInvoiceRouter(authConfig));
 */
export function createInvoiceRouter(config: AuthConfig) {
  const router = Router();
  const requireAuth = createRequireAuth(config);

  router.use(
    requireAuth,
    requirePasswordChanged,
    requireTenant,
    requireEnabledModule("invoices"),
    rejectMismatchedOrganization,
  );

  /**
   * GET /api/v1/invoices?outstandingOnly=true&customerId=a3c9…&sort=dueDate&page=1&limit=20
   * -> 200 { "success": true,
   *          "data": [ { "id": "e71d…", "invoiceNumber": "INV-001", "amountMinor": 150000,
   *                      "outstandingMinor": 100000, "customer": { ... }, ... } ],
   *          "meta": { "page": 1, "limit": 20, "total": 1 } }
   */
  router.get(
    "/",
    requireRole("org_admin", "sub_admin", "accounts_manager", "employee"),
    requireActionPermission("invoices.view"),
    asyncHandler(async (req, res) => {
      const query = invoiceListQuerySchema.parse(req.query);
      const result = await listInvoices(req.auth!.organizationId!, query);
      sendSuccess(res, result.items, result.meta);
    }),
  );

  /**
   * POST /api/v1/invoices
   * Body: { "customerId": "a3c9…", "invoiceNumber": "INV-001", "invoiceDate": "2026-11-01",
   *         "termSource": "credit_days", "creditDays": 30, "amountMinor": 150000 }
   * -> 201 { "success": true, "data": { "id": "e71d…", "documentStatus": "draft",
   *                                     "dueDate": "2026-12-01", "outstandingMinor": 0, ... } }
   */
  router.post(
    "/",
    requireRole("org_admin", "sub_admin", "accounts_manager"),
    requireActionPermission("invoices.create"),
    asyncHandler(async (req, res) => {
      const body = createInvoiceDraftSchema.parse(req.body);
      const invoice = await createDraft(
        req.auth!,
        req.auth!.organizationId!,
        body,
        requestMeta(req),
      );
      sendSuccess(res, invoice, undefined, 201);
    }),
  );

  /** GET /api/v1/invoices/e71d… -> 200 { "success": true, "data": { ...invoice, "customer": { ... } } } */
  router.get(
    "/:id",
    requireRole("org_admin", "sub_admin", "accounts_manager", "employee"),
    requireActionPermission("invoices.view"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      sendSuccess(res, await getInvoice(req.auth!.organizationId!, id));
    }),
  );

  /**
   * PATCH /api/v1/invoices/e71d…   Body: { "amountMinor": 175000 }
   * -> 200 { "success": true, "data": { ...invoice, "amountMinor": 175000 } }
   * On an issued invoice only { "notes": "..." } is accepted (else 422 INVALID_STATE).
   */
  router.patch(
    "/:id",
    requireRole("org_admin", "sub_admin", "accounts_manager"),
    requireActionPermission("invoices.update_draft"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      const body = updateInvoiceDraftSchema.parse(req.body);
      sendSuccess(
        res,
        await updateDraft(req.auth!, req.auth!.organizationId!, id, body, requestMeta(req)),
      );
    }),
  );

  /**
   * POST /api/v1/invoices/e71d…/issue   (no body)
   * -> 200 { "success": true, "data": { ...invoice, "documentStatus": "issued", "outstandingMinor": 150000 } }
   */
  router.post(
    "/:id/issue",
    requireRole("org_admin", "sub_admin", "accounts_manager"),
    requireActionPermission("invoices.issue"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      sendSuccess(
        res,
        await issueInvoice(req.auth!, req.auth!.organizationId!, id, requestMeta(req)),
      );
    }),
  );

  /**
   * POST /api/v1/invoices/e71d…/cancel   Body: { "reason": "Raised against wrong customer" }
   * -> 200 { "success": true, "data": { ...invoice, "documentStatus": "cancelled", "outstandingMinor": 0 } }
   */
  router.post(
    "/:id/cancel",
    requireRole("org_admin", "sub_admin", "accounts_manager"),
    requireActionPermission("invoices.cancel"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      const body = cancelInvoiceSchema.parse(req.body);
      sendSuccess(
        res,
        await cancelInvoice(req.auth!, req.auth!.organizationId!, id, body, requestMeta(req)),
      );
    }),
  );

  /** DELETE /api/v1/invoices/e71d… (draft only) -> 200 { "success": true, "data": { "success": true } } */
  router.delete(
    "/:id",
    requireRole("org_admin", "sub_admin", "accounts_manager"),
    requireActionPermission("invoices.create"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      sendSuccess(
        res,
        await discardDraft(req.auth!, req.auth!.organizationId!, id, requestMeta(req)),
      );
    }),
  );

  /**
   * POST /api/v1/invoices/e71d…/acknowledgements
   * Body: { "status": "shared", "remarks": "Emailed to accounts@sharma.in" }
   * -> 200 { "success": true, "data": { "invoice": { ... "acknowledgementStatus": "shared" },
   *                                     "acknowledgement": { "id": "ak1", "status": "shared", ... } } }
   */
  router.post(
    "/:id/acknowledgements",
    requireRole("org_admin", "sub_admin", "accounts_manager"),
    requireActionPermission("invoices.acknowledge"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      const body = updateAcknowledgementSchema.parse(req.body);
      sendSuccess(
        res,
        await updateAcknowledgement(
          req.auth!,
          req.auth!.organizationId!,
          id,
          body,
          requestMeta(req),
        ),
      );
    }),
  );

  /** GET /api/v1/invoices/e71d…/acknowledgements -> 200 { "success": true, "data": [ { "status": "shared", ... } ] } */
  router.get(
    "/:id/acknowledgements",
    requireRole("org_admin", "sub_admin", "accounts_manager"),
    requireActionPermission("invoices.view"),
    asyncHandler(async (req, res) => {
      const id = objectIdSchema.parse(req.params.id);
      sendSuccess(res, await getAcknowledgementHistory(req.auth!.organizationId!, id));
    }),
  );

  return router;
}
