/**
 * ============================================================================
 * REPORTS SERVICE  —  aggregate SQL behind the dashboard and report screens
 * ============================================================================
 *
 * WHERE IT SITS
 *   app.ts -> reports.routes.ts -> reports.service.ts (this file) -> PostgreSQL
 *
 * HOW THE AGGREGATIONS WORK
 *   Instead of loading rows into Node and adding them up, every report asks
 *   Postgres for the totals in a single SELECT using conditional sums:
 *
 *     SELECT coalesce(sum(case when due_date < '2026-11-29' then outstanding_minor else 0 end), 0)
 *       FROM invoices WHERE organization_id = $1 AND document_status = 'issued';
 *
 *   `sumOf` / `sumWhen` below build those expressions. Independent queries for
 *   the same report run concurrently with Promise.all.
 *
 * DATES
 *   "Today" is the current UTC date as "YYYY-MM-DD". invoices.due_date,
 *   invoice_date and payment_date are text "YYYY-MM-DD", so plain string
 *   comparison (<, >=) orders them correctly.
 *
 * Only "issued" invoices count as receivables (drafts are excluded everywhere
 * except the draftInvoices counter in the overview).
 * ============================================================================
 */
import { and, asc, desc, eq, lte, notInArray, sql, type SQL } from "drizzle-orm";
import { db } from "../../database/connection.js";
import {
  commitments,
  customers,
  invoices,
  payments,
  recoveryAssignments,
} from "../../database/schema.js";

/**
 * `coalesce(sum(<expr>), 0)` as a JS number (Postgres returns bigint/numeric sums as strings).
 * Example: sumOf(sql`${invoices.amountMinor}`) -> SQL `coalesce(sum("amount_minor"), 0)` -> 1200000
 */
function sumOf(expression: SQL) {
  return sql<number>`coalesce(sum(${expression}), 0)`.mapWith(Number);
}

/**
 * Sum of `value` over rows matching `condition` (Mongo `$sum: { $cond: [...] }`).
 * Pass `1` as value to COUNT matching rows.
 * Example: sumWhen(sql`due_date < '2026-11-29'`, 1)
 *   -> SQL `coalesce(sum(case when due_date < '2026-11-29' then 1 else 0 end), 0)` -> 3
 */
function sumWhen(condition: SQL, value: SQL | number) {
  const then = typeof value === "number" ? sql.raw(String(Math.trunc(value))) : value;
  return sumOf(sql`case when ${condition} then ${then} else 0 end`);
}

/**
 * Headline numbers for the dashboard (GET /api/v1/reports/dashboard).
 *
 * STEPS
 *   1. today = "2026-11-29", next7Days = "2026-12-06" (UTC).
 *   2. Five queries in parallel:
 *        1. issued invoices: total invoiced / outstanding, overdue (due < today),
 *           due today, due in the next 7 days, partially-paid count
 *        2. payments of kind "collection": total collected
 *        3. open recovery assignments (not closed / fully_recovered)
 *        4. "upcoming" commitments promised on or before next7Days
 *        5. "missed" commitments
 *   3. Flatten into one object, defaulting missing values to 0.
 *
 * EXAMPLE OUTPUT
 *   { totalInvoicedMinor: 1200000, totalReceivedMinor: 800000, totalOutstandingMinor: 400000,
 *     totalOverdueMinor: 150000, dueTodayMinor: 0, upcomingDue7DaysMinor: 50000,
 *     partiallyPaidCount: 3, openRecoveryTasks: 5, commitmentsDue: 2, missedCommitments: 1 }
 */
export async function getDashboardMetrics(organizationId: string) {
  const todayStr = new Date().toISOString().slice(0, 10);

  // Date.UTC rolls day overflow into the next month: Nov 29 + 7 -> "2026-12-06".
  const [year, month, day] = todayStr.split("-").map(Number);
  const next7Days = new Date(Date.UTC(year, month - 1, day + 7)).toISOString().slice(0, 10);

  const outstandingPositive = sql`${invoices.outstandingMinor} > 0`;

  const [[invoiceMetrics], [paymentMetrics], openRecoveryTasks, commitmentsDue, missedCommitments] =
    await Promise.all([
      // 1. Invoice totals: issued invoices
      db
        .select({
          totalInvoicedMinor: sumOf(sql`${invoices.amountMinor}`),
          totalOutstandingMinor: sumOf(sql`${invoices.outstandingMinor}`),
          totalOverdueMinor: sumWhen(
            sql`${outstandingPositive} and ${invoices.dueDate} < ${todayStr}`,
            sql`${invoices.outstandingMinor}`,
          ),
          dueTodayMinor: sumWhen(
            sql`${outstandingPositive} and ${invoices.dueDate} = ${todayStr}`,
            sql`${invoices.outstandingMinor}`,
          ),
          upcomingDue7DaysMinor: sumWhen(
            sql`${outstandingPositive} and ${invoices.dueDate} > ${todayStr} and ${invoices.dueDate} <= ${next7Days}`,
            sql`${invoices.outstandingMinor}`,
          ),
          partiallyPaidCount: sumWhen(
            sql`${outstandingPositive} and ${invoices.outstandingMinor} < ${invoices.amountMinor}`,
            1,
          ),
        })
        .from(invoices)
        .where(
          and(eq(invoices.organizationId, organizationId), eq(invoices.documentStatus, "issued")),
        ),

      // 2. Payments: total collected
      db
        .select({ totalCollectedMinor: sumOf(sql`${payments.amountMinor}`) })
        .from(payments)
        .where(and(eq(payments.organizationId, organizationId), eq(payments.kind, "collection"))),

      // 3. Open recovery assignments
      db.$count(
        recoveryAssignments,
        and(
          eq(recoveryAssignments.organizationId, organizationId),
          notInArray(recoveryAssignments.status, ["closed", "fully_recovered"]),
        ),
      ),

      // 4. Commitments
      db.$count(
        commitments,
        and(
          eq(commitments.organizationId, organizationId),
          eq(commitments.status, "upcoming"),
          lte(commitments.promisedDate, next7Days),
        ),
      ),
      db.$count(
        commitments,
        and(eq(commitments.organizationId, organizationId), eq(commitments.status, "missed")),
      ),
    ]);

  return {
    totalInvoicedMinor: invoiceMetrics?.totalInvoicedMinor ?? 0,
    totalReceivedMinor: paymentMetrics?.totalCollectedMinor ?? 0,
    totalOutstandingMinor: invoiceMetrics?.totalOutstandingMinor ?? 0,
    totalOverdueMinor: invoiceMetrics?.totalOverdueMinor ?? 0,
    dueTodayMinor: invoiceMetrics?.dueTodayMinor ?? 0,
    upcomingDue7DaysMinor: invoiceMetrics?.upcomingDue7DaysMinor ?? 0,
    partiallyPaidCount: invoiceMetrics?.partiallyPaidCount ?? 0,
    openRecoveryTasks,
    commitmentsDue,
    missedCommitments,
  };
}

/**
 * Receivables aging (GET /api/v1/reports/aging): how long unpaid invoices are past due.
 *
 * STEPS
 *   1. Compute cut-off dates: today, 30, 60 and 90 days ago (UTC "YYYY-MM-DD").
 *   2. ONE query over issued invoices with outstanding > 0, producing a count and
 *      an amount per bucket via conditional sums:
 *        current     due_date >= today
 *        1-30        today-30 <= due_date < today
 *        31-60       today-60 <= due_date < today-30
 *        61-90       today-90 <= due_date < today-60
 *        91+         due_date < today-90
 *   3. Reshape into nested { count, amountMinor } objects.
 *
 * EXAMPLE OUTPUT
 *   { current: { count: 4, amountMinor: 200000 }, days1to30: { count: 2, amountMinor: 80000 },
 *     days31to60: { count: 0, amountMinor: 0 }, days61to90: { count: 1, amountMinor: 20000 },
 *     days91Plus: { count: 1, amountMinor: 30000 } }
 */
export async function getAgingBuckets(organizationId: string) {
  const today = new Date();
  const todayStr = today.toISOString().slice(0, 10);

  // Helper date subtraction in UTC
  const daysAgo = (d: number) => {
    const dt = new Date(today.getTime() - d * 24 * 60 * 60 * 1000);
    return dt.toISOString().slice(0, 10);
  };

  const day30Ago = daysAgo(30);
  const day60Ago = daysAgo(60);
  const day90Ago = daysAgo(90);

  const dueDate = invoices.dueDate;
  const outstanding = sql`${invoices.outstandingMinor}`;
  const current = sql`${dueDate} >= ${todayStr}`;
  const bucket1To30 = sql`${dueDate} < ${todayStr} and ${dueDate} >= ${day30Ago}`;
  const bucket31To60 = sql`${dueDate} < ${day30Ago} and ${dueDate} >= ${day60Ago}`;
  const bucket61To90 = sql`${dueDate} < ${day60Ago} and ${dueDate} >= ${day90Ago}`;
  const bucket91Plus = sql`${dueDate} < ${day90Ago}`;

  const [aging] = await db
    .select({
      currentCount: sumWhen(current, 1),
      currentAmountMinor: sumWhen(current, outstanding),
      bucket1To30Count: sumWhen(bucket1To30, 1),
      bucket1To30AmountMinor: sumWhen(bucket1To30, outstanding),
      bucket31To60Count: sumWhen(bucket31To60, 1),
      bucket31To60AmountMinor: sumWhen(bucket31To60, outstanding),
      bucket61To90Count: sumWhen(bucket61To90, 1),
      bucket61To90AmountMinor: sumWhen(bucket61To90, outstanding),
      bucket91PlusCount: sumWhen(bucket91Plus, 1),
      bucket91PlusAmountMinor: sumWhen(bucket91Plus, outstanding),
    })
    .from(invoices)
    .where(
      and(
        eq(invoices.organizationId, organizationId),
        eq(invoices.documentStatus, "issued"),
        sql`${invoices.outstandingMinor} > 0`,
      ),
    );

  return {
    current: {
      count: aging?.currentCount ?? 0,
      amountMinor: aging?.currentAmountMinor ?? 0,
    },
    days1to30: {
      count: aging?.bucket1To30Count ?? 0,
      amountMinor: aging?.bucket1To30AmountMinor ?? 0,
    },
    days31to60: {
      count: aging?.bucket31To60Count ?? 0,
      amountMinor: aging?.bucket31To60AmountMinor ?? 0,
    },
    days61to90: {
      count: aging?.bucket61To90Count ?? 0,
      amountMinor: aging?.bucket61To90AmountMinor ?? 0,
    },
    days91Plus: {
      count: aging?.bucket91PlusCount ?? 0,
      amountMinor: aging?.bucket91PlusAmountMinor ?? 0,
    },
  };
}

/**
 * Per-customer receivables (GET /api/v1/reports/outstanding/customers).
 *
 * STEPS
 *   1. customers LEFT JOIN issued invoices, filtered to active customers of the org.
 *   2. GROUP BY customer: total invoiced, outstanding, overdue (outstanding with
 *      due_date < today) and number of invoices still open.
 *   3. ORDER BY outstanding DESC, then oldest customer first.
 *   4. Add `_id` (= id) for backward compatibility with the old Mongo response.
 *
 * EXAMPLE OUTPUT
 *   [{ _id: "c1…", id: "c1…", displayName: "Acme", companyName: "Acme Pvt Ltd",
 *      phone: "+91…", email: "ap@acme.test", totalInvoicedMinor: 500000,
 *      outstandingMinor: 150000, overdueMinor: 100000, activeInvoiceCount: 2 },
 *    { _id: "c2…", ..., outstandingMinor: 0, activeInvoiceCount: 0 }]   // no invoices -> zeros
 */
export async function getCustomerOutstandingReport(organizationId: string) {
  const todayStr = new Date().toISOString().slice(0, 10);

  // Left join keeps customers without issued invoices (Mongo $lookup produced an empty array → 0 sums).
  const outstandingMinor = sumOf(sql`${invoices.outstandingMinor}`);
  const rows = await db
    .select({
      id: customers.id,
      displayName: customers.displayName,
      companyName: customers.companyName,
      phone: customers.phone,
      email: customers.email,
      totalInvoicedMinor: sumOf(sql`${invoices.amountMinor}`),
      outstandingMinor,
      overdueMinor: sumWhen(
        sql`${invoices.outstandingMinor} > 0 and ${invoices.dueDate} < ${todayStr}`,
        sql`${invoices.outstandingMinor}`,
      ),
      activeInvoiceCount:
        sql<number>`count(*) filter (where ${invoices.outstandingMinor} > 0)`.mapWith(Number),
    })
    .from(customers)
    .leftJoin(
      invoices,
      and(eq(invoices.customerId, customers.id), eq(invoices.documentStatus, "issued")),
    )
    .where(and(eq(customers.organizationId, organizationId), eq(customers.status, "active")))
    .groupBy(customers.id)
    .orderBy(desc(sql`coalesce(sum(${invoices.outstandingMinor}), 0)`), asc(customers.createdAt));

  // The aggregation used to return raw documents, which carried `_id` alongside the projected `id`.
  return rows.map((row) => ({ _id: row.id, ...row }));
}

/**
 * Month key (YYYY-MM) for `monthsBack` months before the current UTC month.
 * Example (today 2026-11-29): monthKey(0) -> "2026-11", monthKey(5) -> "2026-06".
 */
function monthKey(monthsBack: number) {
  const now = new Date();
  const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsBack, 1));
  return date.toISOString().slice(0, 7);
}

/**
 * Six-month invoiced vs collected trend plus recovery and commitment pipelines for the overview screen
 * (GET /api/v1/reports/overview).
 *
 * STEPS
 *   1. months = last 6 month keys, oldest first, e.g. ["2026-06", ..., "2026-11"];
 *      fromDate = "2026-06-01".
 *   2. Five queries in parallel:
 *        a. issued invoices since fromDate, grouped by substr(invoice_date, 1, 7)
 *        b. payments since fromDate grouped by month; collections add, other
 *           kinds (refunds / reversals) subtract
 *        c. recovery assignments grouped by status
 *        d. commitments grouped by status (+ amount and how many are past their date)
 *        e. count of draft invoices
 *   3. Fill every one of the 6 months (0 when a month has no rows) and turn the
 *      status groups into lookup objects.
 *
 * EXAMPLE OUTPUT
 *   { monthly: [{ month: "2026-06", invoicedMinor: 300000, invoiceCount: 4,
 *                 collectedMinor: 120000, paymentCount: 2 }, ...],
 *     recoveryByStatus: { assigned: 3, visit_completed: 1, closed: 4 },
 *     commitmentsByStatus: { upcoming: { count: 2, amountMinor: 90000, overdueCount: 0 },
 *                            missed: { count: 1, amountMinor: 40000, overdueCount: 1 } },
 *     draftInvoices: 1 }
 */
export async function getOverviewInsights(organizationId: string) {
  const months = Array.from({ length: 6 }, (_, index) => monthKey(5 - index));
  const fromDate = `${months[0]}-01`;
  const todayStr = new Date().toISOString().slice(0, 10);

  const [invoiceMonths, paymentMonths, recoveryStatuses, commitmentStatuses, draftCount] =
    await Promise.all([
      db
        .select({
          month: sql<string>`substr(${invoices.invoiceDate}, 1, 7)`,
          invoicedMinor: sumOf(sql`${invoices.amountMinor}`),
          count: sql<number>`count(*)`.mapWith(Number),
        })
        .from(invoices)
        .where(
          and(
            eq(invoices.organizationId, organizationId),
            eq(invoices.documentStatus, "issued"),
            sql`${invoices.invoiceDate} >= ${fromDate}`,
          ),
        )
        .groupBy(sql`substr(${invoices.invoiceDate}, 1, 7)`),
      db
        .select({
          month: sql<string>`substr(${payments.paymentDate}, 1, 7)`,
          collectedMinor: sumOf(
            sql`case when ${payments.kind} = 'collection' then ${payments.amountMinor} else -${payments.amountMinor} end`,
          ),
          count: sql<number>`count(*) filter (where ${payments.kind} = 'collection')`.mapWith(
            Number,
          ),
        })
        .from(payments)
        .where(
          and(
            eq(payments.organizationId, organizationId),
            sql`${payments.paymentDate} >= ${fromDate}`,
          ),
        )
        .groupBy(sql`substr(${payments.paymentDate}, 1, 7)`),
      db
        .select({
          status: recoveryAssignments.status,
          count: sql<number>`count(*)`.mapWith(Number),
        })
        .from(recoveryAssignments)
        .where(eq(recoveryAssignments.organizationId, organizationId))
        .groupBy(recoveryAssignments.status),
      db
        .select({
          status: commitments.status,
          count: sql<number>`count(*)`.mapWith(Number),
          amountMinor: sumOf(sql`${commitments.promisedAmountMinor}`),
          overdueCount:
            sql<number>`count(*) filter (where ${commitments.promisedDate} < ${todayStr})`.mapWith(
              Number,
            ),
        })
        .from(commitments)
        .where(eq(commitments.organizationId, organizationId))
        .groupBy(commitments.status),
      db.$count(
        invoices,
        and(eq(invoices.organizationId, organizationId), eq(invoices.documentStatus, "draft")),
      ),
    ]);

  const invoicedByMonth = new Map(invoiceMonths.map((row) => [row.month, row]));
  const collectedByMonth = new Map(paymentMonths.map((row) => [row.month, row]));

  return {
    monthly: months.map((month) => ({
      month,
      invoicedMinor: invoicedByMonth.get(month)?.invoicedMinor ?? 0,
      invoiceCount: invoicedByMonth.get(month)?.count ?? 0,
      collectedMinor: collectedByMonth.get(month)?.collectedMinor ?? 0,
      paymentCount: collectedByMonth.get(month)?.count ?? 0,
    })),
    recoveryByStatus: Object.fromEntries(recoveryStatuses.map((row) => [row.status, row.count])),
    commitmentsByStatus: Object.fromEntries(
      commitmentStatuses.map((row) => [
        row.status,
        { count: row.count, amountMinor: row.amountMinor, overdueCount: row.overdueCount },
      ]),
    ),
    draftInvoices: draftCount,
  };
}
