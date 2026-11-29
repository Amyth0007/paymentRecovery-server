/**
 * ============================================================================
 * RECOVERY SERVICE  —  business rules + SQL for field-recovery assignments
 * ============================================================================
 *
 * WHERE IT SITS
 *   app.ts -> recovery.routes.ts -> recovery.service.ts (this file) -> PostgreSQL
 *   Every function receives an already-validated input (see recovery.schemas.ts)
 *   plus the caller's AuthContext, and returns a plain DTO that the route sends
 *   back as `{ success: true, data: <DTO> }`.
 *
 * TABLES
 *   recovery_assignments     one row per "go collect these invoices from this customer"
 *                            (invoice_ids is a uuid[] column)
 *   recovery_visits          one row per on-site visit report
 *   recovery_call_attempts   one row per "Call customer" tap, per invoice
 *   audit_logs               written via recordAudit() after every change
 *
 * ACCESS SCOPING
 *   Every query is filtered by organization_id. Roles "field_recovery" and
 *   "employee" are additionally limited to rows where assignee_id = their user id
 *   (see isScopedToAssignee / findScopedAssignment), so they get 404 for others'
 *   assignments instead of 403 (no information leak).
 *
 * END-TO-END LIFECYCLE
 *   1. Admin   POST /                 createAssignment       status = "assigned"
 *   2. Field   POST /:id/invoices/:invoiceId/call-attempts   createCallAttempt (log + phone)
 *   3. Field   POST /files/upload     (photo)  then
 *              POST /:id/visits       createVisit            status -> "visit_completed"
 *                                                            or "payment_committed"
 *   4. Admin   GET  /:id              getAssignment          sees visits + call counts
 *   5. Admin   PATCH /:id             updateAssignmentStatus -> "fully_recovered" (all paid)
 *                                                            or "closed" (+ reason)
 *   A closed / fully_recovered assignment frees its invoices for a new assignment.
 * ============================================================================
 */
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  lte,
  notInArray,
  sql,
  type SQL,
} from "drizzle-orm";
import type { z } from "zod";
import type { AuthContext } from "../../common/auth/auth-context.js";
import { AppError } from "../../common/errors/app-error.js";
import { db } from "../../database/connection.js";
import {
  customers,
  fileAssets,
  invoices,
  recoveryAssignments,
  recoveryCallAttempts,
  recoveryVisits,
  users,
} from "../../database/schema.js";
import { recordAudit, type RequestMeta } from "../audit-logs/audit.service.js";
import type {
  assignmentListQuerySchema,
  createAssignmentSchema,
  createVisitSchema,
  updateAssignmentStatusSchema,
} from "./recovery.schemas.js";

type CreateAssignmentInput = z.infer<typeof createAssignmentSchema>;
type UpdateStatusInput = z.infer<typeof updateAssignmentStatusSchema>;
type CreateVisitInput = z.infer<typeof createVisitSchema>;
type ListQuery = z.infer<typeof assignmentListQuerySchema>;
type AssignmentRow = typeof recoveryAssignments.$inferSelect;
type VisitRow = typeof recoveryVisits.$inferSelect;

type PopulatedCustomer = { id: string; displayName: string; companyName: string; phone: string };
type PopulatedUser = { id: string; name: string; email?: string };
type PopulatedInvoice = {
  id: string;
  invoiceNumber: string;
  amountMinor: number;
  outstandingMinor: number;
  dueDate: string;
};
type PresentedAssignmentInvoice = {
  id: string;
  invoiceNumber?: string;
  amountMinor?: number;
  outstandingMinor?: number;
  dueDate?: string;
  callAttemptCount?: number;
};

/** True for roles that may only see assignments assigned to themselves. */
const isScopedToAssignee = (actor: AuthContext) =>
  actor.role === "field_recovery" || actor.role === "employee";

/**
 * Builds the assignment DTO. Pass the populated references to reproduce the old `.populate()` output;
 * populated invoice arrays keep the stored order and drop missing invoices like Mongoose did.
 *
 * Example (no populated data, as returned by createAssignment):
 *   presentAssignment(row)
 *   -> { id: "a1…", customerId: "c1…", customer: undefined,
 *        invoices: [{ id: "i1…" }, { id: "i2…" }], outstandingSnapshotMinor: 250000,
 *        assigneeId: "u7…", assignee: undefined, assignedBy: "u1…", assignedOn: "2026-11-29",
 *        visitDeadline: "2026-12-05", priority: "high", instructions: "", status: "assigned",
 *        closeReason: null, closedAt: null, createdAt: …, updatedAt: … }
 *
 * Example (populated, as returned by list/get):
 *   invoices: [{ id: "i1…", invoiceNumber: "INV-104", amountMinor: 200000,
 *                outstandingMinor: 150000, dueDate: "2026-10-31" }]
 *   customer: { id: "c1…", displayName: "Acme", companyName: "Acme Pvt Ltd", phone: "+91…" }
 */
export function presentAssignment(
  assignment: AssignmentRow,
  populated: {
    customer?: PopulatedCustomer | null;
    assignee?: PopulatedUser | null;
    invoices?: Map<string, PopulatedInvoice>;
  } = {},
) {
  const invoiceMap = populated.invoices;
  // With a map: full invoice objects in stored order (missing ids dropped).
  // Without one: just `{ id }` stubs.
  const presentedInvoices: PresentedAssignmentInvoice[] = invoiceMap
    ? (assignment.invoiceIds ?? [])
        .map((invoiceId) => invoiceMap.get(invoiceId))
        .filter((inv): inv is PopulatedInvoice => Boolean(inv))
        .map((inv) => ({
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          amountMinor: inv.amountMinor,
          outstandingMinor: inv.outstandingMinor,
          dueDate: inv.dueDate,
        }))
    : (assignment.invoiceIds ?? []).map((invoiceId) => ({ id: invoiceId }));

  return {
    id: assignment.id,
    customerId: assignment.customerId,
    customer: populated.customer
      ? {
          id: populated.customer.id,
          displayName: populated.customer.displayName,
          companyName: populated.customer.companyName,
          phone: populated.customer.phone,
        }
      : undefined,
    invoices: presentedInvoices,
    outstandingSnapshotMinor: assignment.outstandingSnapshotMinor,
    assigneeId: assignment.assigneeId,
    assignee: populated.assignee
      ? {
          id: populated.assignee.id,
          name: populated.assignee.name,
          email: populated.assignee.email,
        }
      : undefined,
    assignedBy: assignment.assignedBy,
    assignedOn: assignment.assignedOn,
    visitDeadline: assignment.visitDeadline,
    priority: assignment.priority,
    instructions: assignment.instructions ?? "",
    status: assignment.status,
    closeReason: assignment.closeReason ?? null,
    closedAt: assignment.closedAt ?? null,
    createdAt: assignment.createdAt,
    updatedAt: assignment.updatedAt,
  };
}

/**
 * Builds the visit DTO. Pass `employee` to reproduce the populated `employeeId` output and
 * `fileAssetIds` to override the stored ids (populated files drop missing assets).
 *
 * Example:
 *   presentVisit(row, { employee: { id: "u7…", name: "Ravi" } })
 *   -> { id: "v1…", assignmentId: "a1…", customerId: "c1…", employeeId: "u7…",
 *        employee: { id: "u7…", name: "Ravi" }, visitedAt: …, contactPersonName: "Mr. Shah",
 *        contactDesignation: "", outcome: "promised_payment", discussion: "Will pay next week",
 *        nonPaymentReason: "", promisedDate: "2026-12-06", promisedAmountMinor: 75000,
 *        commitmentId: null, fileAssetIds: ["f1…"], location: { lat: 19.07, lng: 72.87,
 *        accuracyMeters: 12 }, remarks: "", createdAt: … }
 */
export function presentVisit(
  visit: VisitRow,
  populated: { employee?: PopulatedUser | null; fileAssetIds?: string[] } = {},
) {
  return {
    id: visit.id,
    assignmentId: visit.assignmentId,
    customerId: visit.customerId,
    employeeId: visit.employeeId,
    employee: populated.employee
      ? {
          id: populated.employee.id,
          name: populated.employee.name,
        }
      : undefined,
    visitedAt: visit.visitedAt,
    contactPersonName: visit.contactPersonName,
    contactDesignation: visit.contactDesignation ?? "",
    outcome: visit.outcome,
    discussion: visit.discussion,
    nonPaymentReason: visit.nonPaymentReason ?? "",
    promisedDate: visit.promisedDate ?? null,
    promisedAmountMinor: visit.promisedAmountMinor ?? null,
    commitmentId: visit.commitmentId ?? null,
    fileAssetIds: populated.fileAssetIds ?? visit.fileAssetIds ?? [],
    location: visit.location ?? null,
    remarks: visit.remarks ?? "",
    createdAt: visit.createdAt,
  };
}

/**
 * Loads many invoices in ONE query (`WHERE id IN (...)`) and indexes them by id.
 * Example: ["i1…", "i2…", "i1…"] -> Map { "i1…" => { id, invoiceNumber: "INV-104", ... }, "i2…" => ... }
 */
async function loadInvoicesById(invoiceIds: string[]): Promise<Map<string, PopulatedInvoice>> {
  const ids = [...new Set(invoiceIds)];
  if (!ids.length) return new Map();
  const rows = await db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      amountMinor: invoices.amountMinor,
      outstandingMinor: invoices.outstandingMinor,
      dueDate: invoices.dueDate,
    })
    .from(invoices)
    .where(inArray(invoices.id, ids));
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * Fetches one assignment the caller is allowed to see, or null.
 * Admin roles: any assignment in the org. Field roles: only their own.
 * Callers turn `null` into a 404 NOT_FOUND.
 */
async function findScopedAssignment(
  actor: AuthContext,
  organizationId: string,
  assignmentId: string,
) {
  const conditions: SQL[] = [
    eq(recoveryAssignments.id, assignmentId),
    eq(recoveryAssignments.organizationId, organizationId),
  ];
  if (isScopedToAssignee(actor)) conditions.push(eq(recoveryAssignments.assigneeId, actor.userId));
  const [assignment] = await db
    .select()
    .from(recoveryAssignments)
    .where(and(...conditions))
    .limit(1);
  return assignment ?? null;
}

/**
 * Creates a recovery assignment (POST /api/v1/recovery-assignments).
 *
 * STEPS
 *   1. In parallel, read everything we need to validate:
 *        a. the customer (same org, status "active")
 *        b. the selected invoices (same org + customer, "issued", outstanding > 0)
 *        c. any OPEN assignment that already contains one of these invoices
 *           (Postgres array-overlap: invoice_ids && ARRAY[...]::uuid[])
 *        d. the assignee user (same org, status "active")
 *   2. Check the results in the original order (a -> b -> c -> d) so the first
 *      failing rule decides the error, exactly as before.
 *   3. Snapshot the total outstanding of the invoices at assignment time.
 *   4. INSERT the row with status "assigned", then write an audit log.
 *
 * EXAMPLE
 *   input:  { customerId: "c1…", invoiceIds: ["i1…", "i2…"], assigneeId: "u7…",
 *             visitDeadline: "2026-12-05", priority: "high", instructions: "Meet the CFO" }
 *   output: { id: "a1…", status: "assigned", outstandingSnapshotMinor: 250000,
 *             invoices: [{ id: "i1…" }, { id: "i2…" }], ... }   (see presentAssignment)
 *   errors: 404 NOT_FOUND "Customer not found or not active"
 *           422 INVALID_STATE "One or more invoices do not exist, ..."
 *           422 INVALID_STATE "... already part of an open recovery assignment"
 *           404 NOT_FOUND "Assignee user not found or disabled"
 */
export async function createAssignment(
  actor: AuthContext,
  organizationId: string,
  input: CreateAssignmentInput,
  meta: RequestMeta,
) {
  // Step 1: four independent reads on the shared pool, run concurrently.
  // The invoice query filters on input.customerId directly; when the customer
  // check fails we throw before ever looking at invoiceRows.
  const [[customer], invoiceRows, [alreadyAssigned], [assignee]] = await Promise.all([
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
    db
      .select({ id: invoices.id, outstandingMinor: invoices.outstandingMinor })
      .from(invoices)
      .where(
        and(
          inArray(invoices.id, input.invoiceIds),
          eq(invoices.organizationId, organizationId),
          eq(invoices.customerId, input.customerId),
          eq(invoices.documentStatus, "issued"),
          gt(invoices.outstandingMinor, 0),
        ),
      ),
    db
      .select({ id: recoveryAssignments.id })
      .from(recoveryAssignments)
      .where(
        and(
          eq(recoveryAssignments.organizationId, organizationId),
          notInArray(recoveryAssignments.status, ["closed", "fully_recovered"]),
          // invoice_ids && ARRAY['i1…','i2…']::uuid[]  -> true if ANY id overlaps
          sql`${recoveryAssignments.invoiceIds} && ${sql.raw("ARRAY[")}${sql.join(
            input.invoiceIds.map((invoiceId) => sql`${invoiceId}`),
            sql`, `,
          )}${sql.raw("]::uuid[]")}`,
        ),
      )
      .limit(1),
    db
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.id, input.assigneeId),
          eq(users.organizationId, organizationId),
          eq(users.status, "active"),
        ),
      )
      .limit(1),
  ]);

  // Step 2: validate in the original order.
  if (!customer) {
    throw new AppError("NOT_FOUND", "Customer not found or not active", 404);
  }

  // Fewer rows than requested ids = at least one id was foreign, unissued or already paid.
  if (invoiceRows.length !== input.invoiceIds.length) {
    throw new AppError(
      "INVALID_STATE",
      "One or more invoices do not exist, do not belong to customer, or have no outstanding balance",
      422,
    );
  }

  if (alreadyAssigned) {
    throw new AppError(
      "INVALID_STATE",
      "One or more selected invoices are already part of an open recovery assignment",
      422,
    );
  }

  if (!assignee) {
    throw new AppError("NOT_FOUND", "Assignee user not found or disabled", 404);
  }

  // Step 3: e.g. 150000 + 100000 -> 250000 (minor units)
  const outstandingSnapshotMinor = invoiceRows.reduce((sum, inv) => sum + inv.outstandingMinor, 0);

  const [assignment] = await db
    .insert(recoveryAssignments)
    .values({
      organizationId,
      customerId: customer.id,
      invoiceIds: input.invoiceIds,
      outstandingSnapshotMinor,
      assigneeId: assignee.id,
      assignedBy: actor.userId,
      assignedOn: new Date().toISOString().slice(0, 10),
      visitDeadline: input.visitDeadline,
      priority: input.priority,
      instructions: (input.instructions ?? "").trim(),
      status: "assigned",
    })
    .returning();

  await recordAudit({
    actor,
    action: "recovery.assigned",
    entityType: "recovery_assignment",
    entityId: assignment.id,
    organizationId,
    after: {
      customerId: customer.id,
      assigneeId: assignee.id,
      priority: assignment.priority,
    },
    meta,
  });

  return presentAssignment(assignment);
}

/**
 * Changes an assignment's status (PATCH /api/v1/recovery-assignments/:id).
 *
 * STEPS
 *   1. Load the assignment (404 if not visible to the caller).
 *   2. Rule: "fully_recovered" is only allowed when every linked invoice has
 *      outstanding_minor = 0.
 *   3. Rule: "closed" needs a closeReason; closing also stamps closed_at.
 *   4. UPDATE the row (optionally new instructions / assignee) and audit
 *      { before: { status }, after: { status } }.
 *
 * EXAMPLE
 *   input:  { status: "closed", closeReason: "Customer disputed invoice" }
 *   output: { id: "a1…", status: "closed", closeReason: "Customer disputed invoice",
 *             closedAt: 2026-11-29T10:00:00.000Z, ... }
 *   errors: 404 NOT_FOUND, 422 INVALID_STATE (balance remains), 422 VALIDATION_ERROR (no reason)
 */
export async function updateAssignmentStatus(
  actor: AuthContext,
  organizationId: string,
  assignmentId: string,
  input: UpdateStatusInput,
  meta: RequestMeta,
) {
  const assignment = await findScopedAssignment(actor, organizationId, assignmentId);
  if (!assignment) {
    throw new AppError("NOT_FOUND", "Recovery assignment not found", 404);
  }

  if (input.status === "fully_recovered") {
    const linked = assignment.invoiceIds.length
      ? await db
          .select({ outstandingMinor: invoices.outstandingMinor })
          .from(invoices)
          .where(
            and(
              inArray(invoices.id, assignment.invoiceIds),
              eq(invoices.organizationId, organizationId),
            ),
          )
      : [];
    const hasRemaining = linked.some((inv) => inv.outstandingMinor > 0);
    if (hasRemaining) {
      throw new AppError(
        "INVALID_STATE",
        "Cannot mark fully recovered while linked invoices still have outstanding balance",
        422,
      );
    }
  }

  if (input.status === "closed" && !input.closeReason) {
    throw new AppError("VALIDATION_ERROR", "A reason is required to close an assignment", 422);
  }

  const before = { status: assignment.status };

  const changes: Partial<typeof recoveryAssignments.$inferInsert> = { status: input.status };
  if (input.instructions !== undefined) changes.instructions = input.instructions.trim();
  if (input.assigneeId) changes.assigneeId = input.assigneeId;

  if (input.status === "closed") {
    changes.closeReason = input.closeReason ?? "";
    changes.closedAt = new Date();
  }

  const [updated] = await db
    .update(recoveryAssignments)
    .set(changes)
    .where(
      and(
        eq(recoveryAssignments.id, assignment.id),
        eq(recoveryAssignments.organizationId, organizationId),
      ),
    )
    .returning();
  if (!updated) {
    throw new AppError("NOT_FOUND", "Recovery assignment not found", 404);
  }

  await recordAudit({
    actor,
    action: "recovery.status_changed",
    entityType: "recovery_assignment",
    entityId: assignment.id,
    organizationId,
    before,
    after: { status: updated.status },
    reason: input.closeReason,
    meta,
  });

  return presentAssignment(updated);
}

/**
 * Records a field visit (POST /api/v1/recovery-assignments/:id/visits).
 *
 * STEPS
 *   1. Load the assignment (404 if not visible to the caller).
 *   2. Decide the automatic status change:
 *        outcome "promised_payment"                -> "payment_committed"
 *        else, if status is assigned/visit_scheduled -> "visit_completed"
 *        else                                       -> unchanged
 *   3. In ONE transaction: INSERT the visit (copying customer + invoice ids from
 *      the assignment) and UPDATE the assignment status, so both succeed or neither.
 *   4. Audit "recovery.visit_recorded" and return the visit DTO.
 *
 * EXAMPLE
 *   input:  { contactPersonName: "Mr. Shah", outcome: "promised_payment",
 *             discussion: "Will pay half next week", promisedDate: "2026-12-06",
 *             promisedAmountMinor: 75000, fileAssetIds: ["f1…"], location: { lat: 19.07, lng: 72.87 } }
 *   output: { id: "v1…", outcome: "promised_payment", promisedAmountMinor: 75000,
 *             location: { lat: 19.07, lng: 72.87, accuracyMeters: null }, ... }
 *   side effect: assignment a1… status -> "payment_committed"
 */
export async function createVisit(
  actor: AuthContext,
  organizationId: string,
  assignmentId: string,
  input: CreateVisitInput,
  meta: RequestMeta,
) {
  const assignment = await findScopedAssignment(actor, organizationId, assignmentId);
  if (!assignment) {
    throw new AppError("NOT_FOUND", "Recovery assignment not found", 404);
  }

  // Auto transition assignment status based on visit outcome if appropriate
  let nextStatus: AssignmentRow["status"] | null = null;
  if (input.outcome === "promised_payment") {
    nextStatus = "payment_committed";
  } else if (assignment.status === "assigned" || assignment.status === "visit_scheduled") {
    nextStatus = "visit_completed";
  }

  const visit = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(recoveryVisits)
      .values({
        organizationId,
        assignmentId: assignment.id,
        customerId: assignment.customerId,
        invoiceIds: assignment.invoiceIds,
        employeeId: actor.userId,
        visitedAt: new Date(),
        contactPersonName: input.contactPersonName.trim(),
        contactDesignation: (input.contactDesignation ?? "").trim(),
        outcome: input.outcome,
        discussion: input.discussion.trim(),
        nonPaymentReason: (input.nonPaymentReason ?? "").trim(),
        promisedDate: input.promisedDate ?? null,
        promisedAmountMinor: input.promisedAmountMinor ?? null,
        fileAssetIds: input.fileAssetIds ?? [],
        location: input.location
          ? {
              lat: input.location.lat,
              lng: input.location.lng,
              accuracyMeters: input.location.accuracyMeters ?? null,
            }
          : null,
        remarks: (input.remarks ?? "").trim(),
      })
      .returning();

    if (nextStatus) {
      await tx
        .update(recoveryAssignments)
        .set({ status: nextStatus })
        .where(eq(recoveryAssignments.id, assignment.id));
    }

    return created;
  });

  await recordAudit({
    actor,
    action: "recovery.visit_recorded",
    entityType: "recovery_visit",
    entityId: visit.id,
    organizationId,
    after: { outcome: visit.outcome, contactPersonName: visit.contactPersonName },
    meta,
  });

  return presentVisit(visit);
}

/** Whitelist mapping the `sort` query value (without "-") to a real column. */
const assignmentSortColumns = {
  visitDeadline: recoveryAssignments.visitDeadline,
  createdAt: recoveryAssignments.createdAt,
} as const;

/**
 * Paginated assignment list (GET /api/v1/recovery-assignments).
 *
 * STEPS
 *   1. Build WHERE conditions: org, assignee scope, optional filters
 *      (customerId, status, priority, created_at date range in UTC).
 *   2. Turn `sort` ("-createdAt") into ORDER BY created_at DESC.
 *   3. In parallel: the page of rows (LEFT JOIN customers + users) and the total count.
 *   4. One extra query loads every invoice referenced on this page (no N+1).
 *   5. Present each row with its populated customer / assignee / invoices.
 *
 * EXAMPLE
 *   query:  { page: 1, limit: 20, status: "assigned", sort: "-createdAt" }
 *   output: { items: [{ id: "a1…", customer: { displayName: "Acme", ... },
 *                       assignee: { name: "Ravi", ... }, invoices: [{ invoiceNumber: "INV-104", ... }] }],
 *             meta: { page: 1, limit: 20, total: 37 } }
 */
export async function listAssignments(
  actor: AuthContext,
  organizationId: string,
  query: ListQuery,
) {
  const conditions: SQL[] = [eq(recoveryAssignments.organizationId, organizationId)];

  // Field recovery employees see only assignments given to them
  if (isScopedToAssignee(actor)) {
    conditions.push(eq(recoveryAssignments.assigneeId, actor.userId));
  } else if (query.assigneeId) {
    conditions.push(eq(recoveryAssignments.assigneeId, query.assigneeId));
  }

  if (query.customerId) conditions.push(eq(recoveryAssignments.customerId, query.customerId));
  if (query.status) conditions.push(eq(recoveryAssignments.status, query.status));
  if (query.priority) conditions.push(eq(recoveryAssignments.priority, query.priority));
  if (query.fromDate) {
    conditions.push(
      gte(recoveryAssignments.createdAt, new Date(`${query.fromDate}T00:00:00.000Z`)),
    );
  }
  if (query.toDate) {
    conditions.push(lte(recoveryAssignments.createdAt, new Date(`${query.toDate}T23:59:59.999Z`)));
  }

  // "-visitDeadline" -> { descending: true, column: visit_deadline }
  const descending = query.sort.startsWith("-");
  const sortColumn =
    assignmentSortColumns[
      (descending ? query.sort.slice(1) : query.sort) as keyof typeof assignmentSortColumns
    ];

  const where = and(...conditions);
  const skip = (query.page - 1) * query.limit;
  const [rows, total] = await Promise.all([
    db
      .select({
        assignment: recoveryAssignments,
        customer: {
          id: customers.id,
          displayName: customers.displayName,
          companyName: customers.companyName,
          phone: customers.phone,
        },
        assignee: { id: users.id, name: users.name, email: users.email },
      })
      .from(recoveryAssignments)
      .leftJoin(customers, eq(customers.id, recoveryAssignments.customerId))
      .leftJoin(users, eq(users.id, recoveryAssignments.assigneeId))
      .where(where)
      .orderBy(descending ? desc(sortColumn) : asc(sortColumn))
      .limit(query.limit)
      .offset(skip),
    db.$count(recoveryAssignments, where),
  ]);

  const invoiceMap = await loadInvoicesById(rows.flatMap((row) => row.assignment.invoiceIds));

  return {
    items: rows.map((row) =>
      presentAssignment(row.assignment, {
        customer: row.customer,
        assignee: row.assignee,
        invoices: invoiceMap,
      }),
    ),
    meta: { page: query.page, limit: query.limit, total },
  };
}

/**
 * All visits of one assignment, newest first, each with its employee (LEFT JOIN users).
 * Returns rows shaped `{ visit: <recovery_visits row>, employee: { id, name, email } | null }`.
 */
async function loadVisits(organizationId: string, assignmentId: string) {
  return db
    .select({
      visit: recoveryVisits,
      employee: { id: users.id, name: users.name, email: users.email },
    })
    .from(recoveryVisits)
    .leftJoin(users, eq(users.id, recoveryVisits.employeeId))
    .where(
      and(
        eq(recoveryVisits.organizationId, organizationId),
        eq(recoveryVisits.assignmentId, assignmentId),
      ),
    )
    .orderBy(desc(recoveryVisits.createdAt));
}

/**
 * Assignment detail screen (GET /api/v1/recovery-assignments/:id).
 *
 * STEPS
 *   1. Load the assignment + customer + assignee in one JOIN (404 if not visible).
 *   2. In parallel: its invoices, its visits, and call-attempt counts per invoice
 *      (GROUP BY invoice_id).
 *   3. Check which visit photos still exist in file_assets (one IN query) and
 *      drop ids of deleted files.
 *   4. Attach `callAttemptCount` to every invoice and present everything.
 *
 * EXAMPLE OUTPUT
 *   { assignment: { id: "a1…", status: "visit_completed",
 *                   invoices: [{ id: "i1…", invoiceNumber: "INV-104", outstandingMinor: 150000,
 *                                callAttemptCount: 2 }], ... },
 *     visits: [{ id: "v1…", employee: { id: "u7…", name: "Ravi" }, fileAssetIds: ["f1…"], ... }] }
 */
export async function getAssignment(
  actor: AuthContext,
  organizationId: string,
  assignmentId: string,
) {
  const conditions: SQL[] = [
    eq(recoveryAssignments.id, assignmentId),
    eq(recoveryAssignments.organizationId, organizationId),
  ];
  if (isScopedToAssignee(actor)) {
    conditions.push(eq(recoveryAssignments.assigneeId, actor.userId));
  }

  const [row] = await db
    .select({
      assignment: recoveryAssignments,
      customer: {
        id: customers.id,
        displayName: customers.displayName,
        companyName: customers.companyName,
        phone: customers.phone,
      },
      assignee: { id: users.id, name: users.name, email: users.email },
    })
    .from(recoveryAssignments)
    .leftJoin(customers, eq(customers.id, recoveryAssignments.customerId))
    .leftJoin(users, eq(users.id, recoveryAssignments.assigneeId))
    .where(and(...conditions))
    .limit(1);

  if (!row) {
    throw new AppError("NOT_FOUND", "Assignment not found", 404);
  }
  const assignment = row.assignment;

  const [invoiceMap, visits, callAttemptCounts] = await Promise.all([
    loadInvoicesById(assignment.invoiceIds),
    loadVisits(organizationId, assignment.id),
    db
      .select({ invoiceId: recoveryCallAttempts.invoiceId, count: count() })
      .from(recoveryCallAttempts)
      .where(
        and(
          eq(recoveryCallAttempts.organizationId, assignment.organizationId),
          eq(recoveryCallAttempts.assignmentId, assignment.id),
        ),
      )
      .groupBy(recoveryCallAttempts.invoiceId),
  ]);

  // Populate visit files (missing assets are dropped, as Mongoose populate did).
  const visitFileIds = [...new Set(visits.flatMap(({ visit }) => visit.fileAssetIds))];
  const existingFiles = visitFileIds.length
    ? await db
        .select({ id: fileAssets.id })
        .from(fileAssets)
        .where(inArray(fileAssets.id, visitFileIds))
    : [];
  const existingFileIds = new Set(existingFiles.map((file) => file.id));

  // count() comes back as a string/bigint from Postgres; normalise to number.
  const countsByInvoiceId = new Map(
    callAttemptCounts.map((entry) => [entry.invoiceId, Number(entry.count)]),
  );
  const presentedAssignment = presentAssignment(assignment, {
    customer: row.customer,
    assignee: row.assignee,
    invoices: invoiceMap,
  });
  presentedAssignment.invoices = presentedAssignment.invoices.map((invoice) => ({
    ...invoice,
    callAttemptCount: countsByInvoiceId.get(invoice.id) ?? 0,
  }));

  return {
    assignment: presentedAssignment,
    visits: visits.map(({ visit, employee }) =>
      presentVisit(visit, {
        employee,
        fileAssetIds: visit.fileAssetIds.filter((fileId) => existingFileIds.has(fileId)),
      }),
    ),
  };
}

/**
 * Logs a "Call customer" tap for one invoice of an assignment.
 *
 * STEPS
 *   1. Load the assignment (404) and make sure the invoice belongs to it (404).
 *   2. Read the customer's phone and strip everything except digits and "+".
 *      Fewer than 5 digits -> 422 INVALID_STATE (nothing sensible to dial).
 *   3. INSERT a recovery_call_attempts row, then COUNT attempts for this
 *      assignment + invoice (the count includes the row just inserted).
 *   4. Audit and return what the phone app needs to start the call.
 *
 * EXAMPLE
 *   customer.phone "+91 98765-43210"  ->  dialable "+919876543210"
 *   output: { invoiceId: "i1…", callAttemptCount: 3, phone: "+919876543210",
 *             attemptedAt: 2026-11-29T09:12:00.000Z }
 */
export async function createCallAttempt(
  actor: AuthContext,
  organizationId: string,
  assignmentId: string,
  invoiceId: string,
  meta: RequestMeta,
) {
  const assignment = await findScopedAssignment(actor, organizationId, assignmentId);
  if (!assignment) throw new AppError("NOT_FOUND", "Assignment not found", 404);
  if (!assignment.invoiceIds.includes(invoiceId)) {
    throw new AppError("NOT_FOUND", "Invoice is not part of this recovery assignment", 404);
  }

  const [customer] = await db
    .select({ phone: customers.phone })
    .from(customers)
    .where(
      and(eq(customers.id, assignment.customerId), eq(customers.organizationId, organizationId)),
    )
    .limit(1);
  const phone = customer?.phone.trim() ?? "";
  const dialablePhone = phone.replace(/[^\d+]/g, "");
  if (dialablePhone.replace(/\D/g, "").length < 5) {
    throw new AppError("INVALID_STATE", "Add a valid customer phone number before calling", 422);
  }

  const [attempt] = await db
    .insert(recoveryCallAttempts)
    .values({
      organizationId,
      assignmentId: assignment.id,
      invoiceId,
      customerId: assignment.customerId,
      employeeId: actor.userId,
      attemptedAt: new Date(),
    })
    .returning();
  const callAttemptCount = await db.$count(
    recoveryCallAttempts,
    and(
      eq(recoveryCallAttempts.organizationId, organizationId),
      eq(recoveryCallAttempts.assignmentId, assignmentId),
      eq(recoveryCallAttempts.invoiceId, invoiceId),
    ),
  );
  await recordAudit({
    actor,
    action: "recovery.customer_call_attempted",
    entityType: "recovery_call_attempt",
    entityId: attempt.id,
    organizationId,
    after: { assignmentId, invoiceId, callAttemptCount },
    meta,
  });
  return { invoiceId, callAttemptCount, phone: dialablePhone, attemptedAt: attempt.attemptedAt };
}

/**
 * Visit history for one assignment (GET /api/v1/recovery-assignments/:id/visits).
 * Example output: [{ id: "v1…", employee: { id: "u7…", name: "Ravi" },
 *                    outcome: "payment_refused", visitedAt: …, ... }]
 * Throws 404 NOT_FOUND if the assignment is not visible to the caller.
 */
export async function listVisits(actor: AuthContext, organizationId: string, assignmentId: string) {
  const assignment = await findScopedAssignment(actor, organizationId, assignmentId);
  if (!assignment) {
    throw new AppError("NOT_FOUND", "Recovery assignment not found", 404);
  }

  const visits = await loadVisits(organizationId, assignment.id);
  return visits.map(({ visit, employee }) => presentVisit(visit, { employee }));
}
