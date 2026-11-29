/**
 * ============================================================================
 * ORGANIZATION SERVICE  —  tenants, plans, subscriptions and module switches
 * ============================================================================
 *
 * WHO CALLS THIS FILE
 *   platform.routes.ts      (super admin)  create / list / suspend orgs, plans, subscriptions, modules
 *   organization.routes.ts  (org admin)    read / edit OWN org profile + settings
 *   auth-guards.ts          requireTenant -> assertTenantAccessible() on EVERY tenant request
 *   user.service.ts, custom-role.service.ts, module-guards.ts -> organizationModules()
 *
 * FLOW (example: org admin edits settings)
 *   PATCH /api/v1/organization  { "settings": { "commitmentGraceDays": 2 } }
 *     └─► organization.routes.ts  (zod parse)
 *           └─► updateOwnOrganization()
 *                 ├─ SELECT organizations WHERE id = $orgId
 *                 ├─ UPDATE organizations SET settings = {...old, commitmentGraceDays: 2}
 *                 ├─ INSERT audit_logs ("organization.updated")
 *                 └─ presentOrganization()  ──► org DTO  ──► { success: true, data: {…} }
 *
 * TABLES TOUCHED
 *   organizations, organization_subscriptions, subscription_plans,
 *   users (first admin + counts), invoices (counts), audit_logs (via recordAudit)
 *
 * THE "ORG DTO" (what presentOrganization returns — used by most endpoints here)
 *   {
 *     id: "4f1c…", publicCode: "Org12", name: "Acme Traders", legalName: "Acme Traders Pvt Ltd",
 *     address: "MG Road, Pune", gstin: "27AAACA1234A1Z5", timezone: "Asia/Kolkata",
 *     showGuides: true, currency: "INR", status: "active",
 *     modules:  { reports: true, customers: true, …, attendance: false },   // every MODULES key
 *     settings: { acknowledgementEvidenceRequired: false, …, navOrder: [] }, // defaults filled in
 *     subscription: { id, status: "active", startedOn: "2026-01-05", notes: "",
 *                     plan: { id, code: "pro", name: "Pro" } } | null,
 *     usage: { userCount: 7, invoiceCount: 312, storageBytes: 0 },
 *     createdAt: Date
 *   }
 * ============================================================================
 */
import type { AuthContext } from "../../common/auth/auth-context.js";
import { hashPassword } from "../../common/auth/password.js";
import { AppError } from "../../common/errors/app-error.js";
import { calendarDate } from "../../common/utils/calendar-date.js";
import { isDuplicateKey, isUuid } from "../../common/utils/db.js";
import { asc, desc, eq } from "drizzle-orm";
import { db } from "../../database/connection.js";
import {
  invoices,
  organizations,
  organizationSubscriptions,
  subscriptionPlans,
  users,
  type BooleanMap,
  type OrganizationSettings,
} from "../../database/schema.js";
import { recordAudit, type RequestMeta } from "../audit-logs/audit.service.js";
import type {
  createOrganizationSchema,
  createPlanSchema,
  organizationListQuerySchema,
  updateOwnOrganizationSchema,
  updateStatusSchema,
  upsertSubscriptionSchema,
} from "../../common/validators/schemas.js";
import type { z } from "zod";
import { isModuleEnabled, MODULES, type ModuleKey } from "./module-registry.js";

type CreateOrganizationInput = z.infer<typeof createOrganizationSchema>;
type UpdateStatusInput = z.infer<typeof updateStatusSchema>;
type CreatePlanInput = z.infer<typeof createPlanSchema>;
type UpsertSubscriptionInput = z.infer<typeof upsertSubscriptionSchema>;
type UpdateOwnInput = z.infer<typeof updateOwnOrganizationSchema>;
type ListQuery = z.infer<typeof organizationListQuerySchema>;

/** `?sort=` value -> ORDER BY clause for listOrganizations. A "-" prefix means descending. */
const organizationSorts = {
  name: asc(organizations.name),
  "-name": desc(organizations.name),
  createdAt: asc(organizations.createdAt),
  "-createdAt": desc(organizations.createdAt),
} as const;

/** One raw `organizations` row exactly as Drizzle returns it (camelCase keys). */
export type OrganizationRow = typeof organizations.$inferSelect;

/**
 * Adapts the JSONB modules object to the Map shape `isModuleEnabled` expects.
 *
 * Example:
 *   organizationModules({ attendance: true, gmail: false })
 *   // Map { "attendance" => true, "gmail" => false }
 *   organizationModules(null) // empty Map -> every module uses its default
 */
export function organizationModules(modules: BooleanMap | null | undefined): Map<string, boolean> {
  return new Map(Object.entries(modules ?? {}));
}

/**
 * Loads one organization row, or null when not found.
 * A non-UUID id returns null up front: Postgres would otherwise throw
 * "invalid input syntax for type uuid" (a 500) instead of our clean 404.
 */
async function findOrganization(organizationId: string): Promise<OrganizationRow | null> {
  if (!isUuid(organizationId)) return null;
  const [organization] = await db
    .select()
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  return organization ?? null;
}

/**
 * Gate that runs on EVERY tenant request (via requireTenant in auth-guards.ts).
 * Returns the organization row (`id` instead of the former Mongoose `_id`).
 *
 * Steps:
 *   1. Load the org                     -> missing          => 403 FORBIDDEN
 *   2. org.status must be "active"      -> suspended/deact. => 403 TENANT_SUSPENDED
 *   3. subscription must not be cancelled (no subscription row is allowed)
 *                                       -> cancelled        => 403 TENANT_SUSPENDED
 *
 * Example:
 *   await assertTenantAccessible("4f1c…")  // -> { id: "4f1c…", name: "Acme", status: "active", … }
 *   await assertTenantAccessible("9a2b…")  // throws AppError("TENANT_SUSPENDED", …, 403)
 */
export async function assertTenantAccessible(organizationId: string): Promise<OrganizationRow> {
  const organization = await findOrganization(organizationId);
  if (!organization) {
    throw new AppError("FORBIDDEN", "Organization access is required", 403);
  }
  if (organization.status !== "active") {
    throw new AppError("TENANT_SUSPENDED", "This organization is not active", 403);
  }
  const [subscription] = await db
    .select({ status: organizationSubscriptions.status })
    .from(organizationSubscriptions)
    .where(eq(organizationSubscriptions.organizationId, organization.id))
    .limit(1);
  if (subscription?.status === "cancelled") {
    throw new AppError("TENANT_SUSPENDED", "This organization's subscription is cancelled", 403);
  }
  return organization;
}

/**
 * Fills missing settings keys with defaults so the client always gets a complete object.
 * (Older rows may have been written before a setting existed.)
 *
 * Example:
 *   presentSettings({ commitmentGraceDays: 3 })
 *   // { acknowledgementEvidenceRequired: false, pauseRemindersWhenDisputed: false,
 *   //   reminderSendHourLocal: 9, commitmentGraceDays: 3, fieldLocationCapture: "off",
 *   //   autoFollowUpOnMissedCommitment: true, navOrder: [] }
 */
function presentSettings(
  settings: Partial<OrganizationSettings> | null | undefined,
): OrganizationSettings {
  settings ??= {};
  return {
    acknowledgementEvidenceRequired: settings.acknowledgementEvidenceRequired ?? false,
    pauseRemindersWhenDisputed: settings.pauseRemindersWhenDisputed ?? false,
    reminderSendHourLocal: settings.reminderSendHourLocal ?? 9,
    commitmentGraceDays: settings.commitmentGraceDays ?? 0,
    fieldLocationCapture: settings.fieldLocationCapture ?? "off",
    autoFollowUpOnMissedCommitment: settings.autoFollowUpOnMissedCommitment ?? true,
    navOrder: Array.isArray(settings.navOrder) ? settings.navOrder : [],
  };
}

/**
 * Usage counters shown on the platform console.
 * Example: { userCount: 7, invoiceCount: 312, storageBytes: 0 }  (storage is not tracked yet)
 */
async function usageFor(organizationId: string) {
  const [userCount, invoiceCount] = await Promise.all([
    db.$count(users, eq(users.organizationId, organizationId)),
    db.$count(invoices, eq(invoices.organizationId, organizationId)),
  ]);
  return { userCount, invoiceCount, storageBytes: 0 };
}

/**
 * The org's subscription joined with its plan's id/code/name, or null if it has none.
 * Example: { id: "…", status: "trial", startedOn: "2026-11-01", notes: "",
 *            plan: { id: "…", code: "starter", name: "Starter" } }
 */
async function subscriptionSummary(organizationId: string) {
  const [subscription] = await db
    .select()
    .from(organizationSubscriptions)
    .where(eq(organizationSubscriptions.organizationId, organizationId))
    .limit(1);
  if (!subscription) {
    return null;
  }
  const [plan] = await db
    .select()
    .from(subscriptionPlans)
    .where(eq(subscriptionPlans.id, subscription.planId))
    .limit(1);
  return {
    id: subscription.id,
    status: subscription.status,
    startedOn: subscription.startedOn,
    notes: subscription.notes,
    plan: plan ? { id: plan.id, code: plan.code, name: plan.name } : null,
  };
}

/**
 * Builds the public "org DTO" (shape in the file header). Almost every endpoint in
 * this file ends by calling it, so the client always receives the same shape.
 *
 * Steps:
 *   1. Load the org row                       -> missing => 404 NOT_FOUND
 *   2. In parallel: subscription + plan, user/invoice counts
 *   3. Expand `modules` to EVERY known module key (explicit value or default)
 *   4. Fill default settings
 *
 * Example:
 *   await presentOrganization("4f1c…")
 *   // -> { id: "4f1c…", name: "Acme Traders", status: "active", modules: {…}, usage: {…}, … }
 */
export async function presentOrganization(organizationId: string) {
  const organization = await findOrganization(organizationId);
  if (!organization) {
    throw new AppError("NOT_FOUND", "Organization was not found", 404);
  }

  // Independent read-only queries, so run them at the same time.
  const [subscription, usage] = await Promise.all([
    subscriptionSummary(organization.id),
    usageFor(organization.id),
  ]);

  return {
    id: organization.id,
    publicCode: organization.publicCode,
    name: organization.name,
    legalName: organization.legalName,
    address: organization.address,
    gstin: organization.gstin,
    timezone: organization.timezone,
    showGuides: organization.showGuides ?? true,
    currency: organization.currency,
    status: organization.status,
    modules: Object.fromEntries(
      Object.keys(MODULES).map((key) => [
        key,
        isModuleEnabled(organizationModules(organization.modules), key as ModuleKey),
      ]),
    ),
    settings: presentSettings(organization.settings),
    subscription,
    usage,
    createdAt: organization.createdAt,
  };
}

/**
 * Super admin switches one module on/off for an organization.
 *
 * Steps:
 *   1. Load org (404 if missing) and remember the current effective value
 *   2. Merge `{ [moduleKey]: enabled }` into organizations.modules (other keys kept)
 *   3. Audit "organization.module_changed" with before/after
 *   4. Return the fresh org DTO
 *
 * Example:
 *   updateOrganizationModule(actor, "4f1c…", "attendance", true, meta)
 *   // modules JSON {"gmail":false} -> {"gmail":false,"attendance":true}
 *   // returns org DTO with modules.attendance === true
 */
export async function updateOrganizationModule(
  actor: AuthContext,
  organizationId: string,
  moduleKey: ModuleKey,
  enabled: boolean,
  meta: RequestMeta,
) {
  const organization = await findOrganization(organizationId);
  if (!organization) throw new AppError("NOT_FOUND", "Organization was not found", 404);
  const before = isModuleEnabled(organizationModules(organization.modules), moduleKey);
  await db
    .update(organizations)
    .set({ modules: { ...(organization.modules ?? {}), [moduleKey]: enabled } })
    .where(eq(organizations.id, organization.id));
  await recordAudit({
    actor,
    action: "organization.module_changed",
    entityType: "organization",
    entityId: organization.id,
    organizationId: organization.id,
    before: { module: moduleKey, enabled: before },
    after: { module: moduleKey, enabled },
    reason: MODULES[moduleKey].name,
    meta,
  });
  return presentOrganization(organization.id);
}

/**
 * Creates a new tenant together with its first org_admin user.
 *
 * Steps:
 *   1. Hash the admin's temporary password (outside the transaction: it is slow CPU work)
 *   2. In ONE transaction: INSERT organizations, INSERT users (role org_admin),
 *      two audit rows. If anything fails, nothing is saved.
 *   3. A duplicate admin email (users.email is unique) => 409 CONFLICT
 *   4. Return the org DTO
 *
 * Example input:
 *   { name: "Acme Traders", legalName: "Acme Traders Pvt Ltd", timezone: "Asia/Kolkata",
 *     admin: { name: "Riya Shah", email: "Riya@Acme.in ", temporaryPassword: "Start#2026" } }
 * Saved admin email: "riya@acme.in". Returns: org DTO with status "active", currency "INR".
 *
 * NOTE: `input.address` is accepted by the schema but not written here; it can be
 * set afterwards via PATCH /api/v1/organization.
 */
export async function createOrganization(
  actor: AuthContext,
  input: CreateOrganizationInput,
  meta: RequestMeta,
) {
  const passwordHash = await hashPassword(input.admin.temporaryPassword);
  let organizationId: string;
  try {
    // All-or-nothing: an org without its admin (or vice versa) must never exist.
    organizationId = await db.transaction(async (tx) => {
      const [organization] = await tx
        .insert(organizations)
        .values({
          name: input.name.trim(),
          legalName: (input.legalName ?? "").trim(),
          gstin: input.gstin ?? null,
          timezone: input.timezone ?? "Asia/Kolkata",
          currency: "INR",
          status: "active",
          createdBy: actor.userId,
        })
        .returning();
      const [admin] = await tx
        .insert(users)
        .values({
          organizationId: organization!.id,
          email: input.admin.email.trim().toLowerCase(),
          name: input.admin.name.trim(),
          passwordHash,
          role: "org_admin",
          status: "active",
          mustChangePassword: false,
          tokenVersion: 0,
        })
        .returning();

      // Audits are written with `tx` so they roll back together with the inserts.
      await recordAudit(
        {
          actor,
          action: "organization.created",
          entityType: "organization",
          entityId: organization!.id,
          organizationId: organization!.id,
          after: { name: organization!.name, status: organization!.status },
          meta,
        },
        tx,
      );
      await recordAudit(
        {
          actor,
          action: "user.created",
          entityType: "user",
          entityId: admin!.id,
          organizationId: organization!.id,
          after: { email: admin!.email, role: admin!.role },
          meta,
        },
        tx,
      );
      return organization!.id;
    });
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw new AppError("CONFLICT", "A user with this email already exists", 409);
    }
    throw error;
  }

  return presentOrganization(organizationId);
}

/**
 * Paginated list of organizations for the platform console.
 *
 * Steps:
 *   1. Page of org ids (sorted, optional status filter) + total count, in parallel
 *   2. Build the full org DTO for each id
 *
 * Example:
 *   listOrganizations({ page: 1, limit: 20, sort: "name", status: "active" })
 *   // -> { items: [ {org DTO}, … ], meta: { page: 1, limit: 20, total: 42 } }
 */
export async function listOrganizations(query: ListQuery) {
  const where = query.status ? eq(organizations.status, query.status) : undefined;
  const skip = (query.page - 1) * query.limit;
  const [rows, total] = await Promise.all([
    db
      .select({ id: organizations.id })
      .from(organizations)
      .where(where)
      .orderBy(organizationSorts[query.sort], asc(organizations.id))
      .limit(query.limit)
      .offset(skip),
    db.$count(organizations, where),
  ]);
  // PERF NOTE: N+1 — each presentOrganization() runs ~5 queries per org (≈100 for a
  // 20-row page, run concurrently on the pool). Fine at today's tenant count; if it
  // grows, batch the org rows/subscriptions/counts with `inArray` + GROUP BY instead.
  const items = await Promise.all(rows.map((organization) => presentOrganization(organization.id)));
  return { items, meta: { page: query.page, limit: query.limit, total } };
}

/**
 * Super admin changes an organization's status (active / suspended / deactivated).
 * Anything other than "active" makes assertTenantAccessible reject that org's users.
 *
 * Example:
 *   updateOrganizationStatus(actor, "4f1c…", { status: "suspended", reason: "Unpaid" }, meta)
 *   // audit: before { status: "active" } -> after { status: "suspended" }, reason "Unpaid"
 *   // returns org DTO with status "suspended"
 */
export async function updateOrganizationStatus(
  actor: AuthContext,
  organizationId: string,
  input: UpdateStatusInput,
  meta: RequestMeta,
) {
  const organization = await findOrganization(organizationId);
  if (!organization) {
    throw new AppError("NOT_FOUND", "Organization was not found", 404);
  }
  const before = organization.status;
  await db
    .update(organizations)
    .set({ status: input.status })
    .where(eq(organizations.id, organization.id));
  organization.status = input.status;
  await recordAudit({
    actor,
    action: "organization.status_changed",
    entityType: "organization",
    entityId: organization.id,
    organizationId: organization.id,
    before: { status: before },
    after: { status: organization.status },
    reason: input.reason,
    meta,
  });
  return presentOrganization(organization.id);
}

/**
 * Creates a subscription plan (platform-wide, not tied to an org).
 *
 * Example:
 *   createPlan(actor, { code: "Pro ", name: "Pro", description: "Up to 50 users" }, meta)
 *   // -> { id: "…", code: "pro", name: "Pro", description: "Up to 50 users", isActive: true }
 *   // same code again -> AppError("CONFLICT", "A plan with this code already exists", 409)
 */
export async function createPlan(actor: AuthContext, input: CreatePlanInput, meta: RequestMeta) {
  try {
    const [plan] = await db
      .insert(subscriptionPlans)
      .values({
        code: input.code.trim().toLowerCase(),
        name: input.name.trim(),
        description: input.description ?? "",
        isActive: true,
      })
      .returning();
    if (!plan) throw new Error("Plan insert returned no row");
    await recordAudit({
      actor,
      action: "plan.created",
      entityType: "plan",
      entityId: plan.id,
      organizationId: null,
      after: { code: plan.code, name: plan.name },
      meta,
    });
    return {
      id: plan.id,
      code: plan.code,
      name: plan.name,
      description: plan.description,
      isActive: plan.isActive,
    };
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw new AppError("CONFLICT", "A plan with this code already exists", 409);
    }
    throw error;
  }
}

/**
 * All plans sorted by name (active and inactive).
 * Example: [ { id: "…", code: "pro", name: "Pro", description: "", isActive: true } ]
 */
export async function listPlans() {
  const plans = await db.select().from(subscriptionPlans).orderBy(asc(subscriptionPlans.name));
  return plans.map((plan) => ({
    id: plan.id,
    code: plan.code,
    name: plan.name,
    description: plan.description,
    isActive: plan.isActive,
  }));
}

/**
 * Creates or updates an organization's single subscription row
 * (organization_subscriptions.organizationId is UNIQUE, so one per org).
 *
 * Steps:
 *   1. Org must exist (404) and plan must exist AND be active (422 INVALID_STATE)
 *   2. Existing row -> UPDATE plan/status (notes only if sent)
 *      No row       -> INSERT with startedOn = today in the org's timezone
 *   3. Audit "subscription.updated", return org DTO
 *
 * Example:
 *   upsertSubscription(actor, "4f1c…", { planId: "…", status: "active", notes: "Annual" }, meta)
 *   // returns org DTO with subscription { status: "active", startedOn: "2026-11-29", plan: {…} }
 */
export async function upsertSubscription(
  actor: AuthContext,
  organizationId: string,
  input: UpsertSubscriptionInput,
  meta: RequestMeta,
) {
  const organization = await findOrganization(organizationId);
  if (!organization) {
    throw new AppError("NOT_FOUND", "Organization was not found", 404);
  }
  const [plan] = isUuid(input.planId)
    ? await db
        .select()
        .from(subscriptionPlans)
        .where(eq(subscriptionPlans.id, input.planId))
        .limit(1)
    : [];
  if (!plan || !plan.isActive) {
    throw new AppError("INVALID_STATE", "Choose an active plan", 422);
  }
  const [existing] = await db
    .select()
    .from(organizationSubscriptions)
    .where(eq(organizationSubscriptions.organizationId, organization.id))
    .limit(1);
  const before = existing ? { status: existing.status, planId: existing.planId } : null;
  if (existing) {
    await db
      .update(organizationSubscriptions)
      .set({
        planId: plan.id,
        status: input.status,
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
      })
      .where(eq(organizationSubscriptions.id, existing.id));
  } else {
    await db.insert(organizationSubscriptions).values({
      organizationId: organization.id,
      planId: plan.id,
      status: input.status,
      startedOn: calendarDate(organization.timezone),
      notes: input.notes ?? "",
    });
  }
  await recordAudit({
    actor,
    action: "subscription.updated",
    entityType: "subscription",
    entityId: organization.id,
    organizationId: organization.id,
    before,
    after: { status: input.status, planId: plan.id },
    meta,
  });
  return presentOrganization(organization.id);
}

/** GET /api/v1/organization — same DTO as presentOrganization, for the caller's own org. */
export async function getOwnOrganization(organizationId: string) {
  return presentOrganization(organizationId);
}

/**
 * Org admin edits their own organization. Only fields present in `input` change.
 *
 * Steps:
 *   1. Load org (404), snapshot `before` for the audit log
 *   2. Apply each provided field; `settings` is MERGED over the current settings
 *      (so sending { reminderSendHourLocal: 10 } keeps every other setting)
 *   3. UPDATE organizations, then audit (an audit failure is logged, not thrown:
 *      the update already succeeded and must not be reported as failed)
 *   4. Return org DTO
 *
 * Example input:  { name: "Acme Traders", settings: { reminderSendHourLocal: 10 } }
 * Example output: org DTO with name "Acme Traders", settings.reminderSendHourLocal 10
 */
export async function updateOwnOrganization(
  actor: AuthContext,
  organizationId: string,
  input: UpdateOwnInput,
  meta: RequestMeta,
) {
  const organization = await findOrganization(organizationId);
  if (!organization) {
    throw new AppError("NOT_FOUND", "Organization was not found", 404);
  }
  const before = {
    name: organization.name,
    legalName: organization.legalName,
    address: organization.address,
    timezone: organization.timezone,
    gstin: organization.gstin,
    showGuides: organization.showGuides ?? true,
  };
  if (input.name !== undefined) {
    organization.name = input.name;
  }
  if (input.legalName !== undefined) {
    organization.legalName = input.legalName;
  }
  if (input.address !== undefined) organization.address = input.address;
  if (input.gstin !== undefined) {
    organization.gstin = input.gstin;
  }
  if (input.timezone !== undefined) {
    organization.timezone = input.timezone;
  }
  if (input.showGuides !== undefined) organization.showGuides = input.showGuides;
  if (input.settings) {
    organization.settings = { ...presentSettings(organization.settings), ...input.settings };
  }
  await db
    .update(organizations)
    .set({
      name: organization.name.trim(),
      legalName: organization.legalName.trim(),
      address: organization.address.trim(),
      gstin: organization.gstin,
      timezone: organization.timezone,
      showGuides: organization.showGuides,
      settings: organization.settings,
    })
    .where(eq(organizations.id, organization.id));
  try {
    await recordAudit({
      actor,
      action: "organization.updated",
      entityType: "organization",
      entityId: organization.id,
      organizationId: organization.id,
      before,
      after: {
        name: organization.name,
        legalName: organization.legalName,
        address: organization.address,
        timezone: organization.timezone,
        gstin: organization.gstin,
        showGuides: organization.showGuides,
      },
      meta,
    });
  } catch (error) {
    console.error("Could not record organization update audit event", {
      organizationId: organization.id,
      error,
    });
  }
  return presentOrganization(organization.id);
}
