/**
 * ============================================================================
 * REPORTS ROUTES  —  read-only dashboards and receivables reports
 * ============================================================================
 *
 * REQUEST FLOW
 *   app.ts (mounted at /api/v1/reports)
 *     └─► reports.routes.ts   guards only (no request body / query params)
 *           └─► reports.service.ts   aggregate SQL (SUM / COUNT / CASE WHEN)
 *                 └─► PostgreSQL  invoices, payments, recovery_assignments, commitments, customers
 *
 * GUARDS ON EVERY ROUTE
 *   requireAuth -> requirePasswordChanged -> requireTenant
 *   -> requireEnabledModule("reports") -> rejectMismatchedOrganization
 *   Per route: roles org_admin, sub_admin, accounts_manager, employee
 *              + action permission "reports.view".
 *
 * ENDPOINTS (all GET, all return `{ success: true, data: ... }`)
 *   /api/v1/reports/dashboard              headline money + task counters
 *   /api/v1/reports/overview               6-month trend + status pipelines
 *   /api/v1/reports/aging                  overdue buckets (current, 1-30, 31-60, 61-90, 91+)
 *   /api/v1/reports/outstanding/customers  per-customer outstanding, largest first
 *
 * All amounts are integer minor units (e.g. 250000 = 2,500.00).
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
import {
  getAgingBuckets,
  getCustomerOutstandingReport,
  getDashboardMetrics,
  getOverviewInsights,
} from "./reports.service.js";

/** Builds the /api/v1/reports router. Every handler only passes the caller's org id to the service. */
export function createReportsRouter(config: AuthConfig) {
  const router = Router();
  const requireAuth = createRequireAuth(config);

  router.use(
    requireAuth,
    requirePasswordChanged,
    requireTenant,
    requireEnabledModule("reports"),
    rejectMismatchedOrganization,
  );

  /**
   * GET /api/v1/reports/dashboard
   * Response 200: { success: true, data: { totalInvoicedMinor: 1200000, totalReceivedMinor: 800000,
   *   totalOutstandingMinor: 400000, totalOverdueMinor: 150000, dueTodayMinor: 0,
   *   upcomingDue7DaysMinor: 50000, partiallyPaidCount: 3, openRecoveryTasks: 5,
   *   commitmentsDue: 2, missedCommitments: 1 } }
   */
  router.get(
    "/dashboard",
    requireRole("org_admin", "sub_admin", "accounts_manager", "employee"),
    requireActionPermission("reports.view"),
    asyncHandler(async (req, res) => {
      sendSuccess(res, await getDashboardMetrics(req.auth!.organizationId!));
    }),
  );

  /**
   * GET /api/v1/reports/overview
   * Response 200: { success: true, data: {
   *   monthly: [{ month: "2026-06", invoicedMinor: 300000, invoiceCount: 4,
   *               collectedMinor: 120000, paymentCount: 2 }, ... 6 entries ],
   *   recoveryByStatus: { assigned: 3, visit_completed: 1 },
   *   commitmentsByStatus: { upcoming: { count: 2, amountMinor: 90000, overdueCount: 0 } },
   *   draftInvoices: 1 } }
   */
  router.get(
    "/overview",
    requireRole("org_admin", "sub_admin", "accounts_manager", "employee"),
    requireActionPermission("reports.view"),
    asyncHandler(async (req, res) => {
      sendSuccess(res, await getOverviewInsights(req.auth!.organizationId!));
    }),
  );

  /**
   * GET /api/v1/reports/aging
   * Response 200: { success: true, data: { current: { count: 4, amountMinor: 200000 },
   *   days1to30: { count: 2, amountMinor: 80000 }, days31to60: { ... }, days61to90: { ... },
   *   days91Plus: { count: 1, amountMinor: 30000 } } }
   */
  router.get(
    "/aging",
    requireRole("org_admin", "sub_admin", "accounts_manager", "employee"),
    requireActionPermission("reports.view"),
    asyncHandler(async (req, res) => {
      sendSuccess(res, await getAgingBuckets(req.auth!.organizationId!));
    }),
  );

  /**
   * GET /api/v1/reports/outstanding/customers
   * Response 200: { success: true, data: [{ _id: "c1…", id: "c1…", displayName: "Acme",
   *   companyName: "Acme Pvt Ltd", phone: "+91…", email: "ap@acme.test",
   *   totalInvoicedMinor: 500000, outstandingMinor: 150000, overdueMinor: 100000,
   *   activeInvoiceCount: 2 }, ...] }
   */
  router.get(
    "/outstanding/customers",
    requireRole("org_admin", "sub_admin", "accounts_manager", "employee"),
    requireActionPermission("reports.view"),
    asyncHandler(async (req, res) => {
      sendSuccess(res, await getCustomerOutstandingReport(req.auth!.organizationId!));
    }),
  );

  return router;
}
