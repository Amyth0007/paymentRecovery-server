/**
 * ============================================================================
 * COMPLIANCE RULE REGISTRY  (statutory rules: PF, ESI, minimum wage, PT ...)
 * ============================================================================
 *
 * WHAT THIS FILE DOES
 *   Stores VERSIONED, LEGALLY-REVIEWED rule sets per organization. It does
 *   NOT compute PF/ESI amounts itself: it only keeps the parameters (rates,
 *   wage ceilings, thresholds) plus their legal sources, and moves each
 *   version through a review lifecycle so payroll only ever relies on rules a
 *   reviewer has validated.
 *
 * REQUEST FLOW
 *   Org side:      app.ts -> /api/v1/compliance          -> compliance.routes.ts
 *   Platform side: app.ts -> /api/v1/platform/compliance -> compliance-platform.routes.ts
 *                    └─► compliance.service.ts ──► PostgreSQL (compliance_rule_sets)
 *                                              └─► audit_logs (recordAudit)
 *
 * RULE LIFECYCLE (status column)
 *
 *   createComplianceRule      submitComplianceRule        reviewComplianceRule
 *   (org_admin / sub_admin)   (needs >= 1 source)         (super_admin, platform)
 *        │                          │                           │
 *        ▼                          ▼                           ▼
 *     "draft" ───────────────► "pending_review" ──validated──► "validated"
 *        ▲                                       │                   │
 *        └──────────────────────rejected─────────┘                   │
 *                                         activateComplianceRule     ▼
 *                                         (org_admin, no overlap) "active"
 *
 *   A new version of the same rule "identity" (ruleCode + jurisdiction +
 *   regionCode + industry + employeeCategory) gets version = previous max + 1.
 *   Only ONE active version may cover any given date for that identity.
 *
 * EXAMPLE RULE (Employees' Provident Fund, central, all industries)
 *   {
 *     name: "EPF 2024", ruleCode: "provident_fund", jurisdiction: "central",
 *     regionCode: "", industry: "All", employeeCategory: "Regular",
 *     parameters: [
 *       { code: "employee_rate", value: 12,    unit: "percent" },
 *       { code: "employer_rate", value: 12,    unit: "percent" },
 *       { code: "wage_ceiling",  value: 15000, unit: "INR/month" }
 *     ],
 *     sources: [{ title: "EPF Scheme 1952", url: "https://www.epfindia.gov.in/..." }],
 *     effectiveFrom: "2024-04-01", effectiveTo: null
 *   }
 *   How payroll would read it (minor units = paise):
 *     basic = 20,000.00 INR -> capped at ceiling 15,000.00 -> 1_500_000 paise
 *     employee PF = 12% of 1_500_000 = 180_000 paise (1,800.00 INR deduction)
 *   ESI example (ruleCode "employee_insurance", employee 0.75%, employer 3.25%,
 *   eligibility ceiling 21,000 INR gross): gross 18,000.00 INR = 1_800_000 paise
 *     -> employee 13_500 paise (135.00), employer 58_500 paise (585.00).
 * ============================================================================
 */
import { and, asc, desc, eq, gte, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { AppError } from "../../common/errors/app-error.js";
import type { AuthContext } from "../../common/auth/auth-context.js";
import { recordAudit, type RequestMeta } from "../audit-logs/audit.service.js";
import { db } from "../../database/connection.js";
import { complianceRuleSets, organizations } from "../../database/schema.js";
import type { complianceReviewSchema, complianceRuleSchema } from "./workforce.schemas.js";
import type { z } from "zod";

/** Validated body of POST /api/v1/compliance/rules (see complianceRuleSchema). */
type RuleInput = z.infer<typeof complianceRuleSchema>;

/**
 * Lists every rule version of one organization (all statuses).
 * Used by GET /api/v1/compliance/rules.
 *
 * Steps
 *   1. Select all compliance_rule_sets rows for the org.
 *   2. Order by ruleCode, then newest effectiveFrom, then highest version,
 *      so versions of the same rule sit together with the latest first.
 *   3. Map to the public shape (internal columns like createdBy/activationHistory are dropped).
 *
 * Example
 *   listComplianceRules("org-1")
 *   -> [{ id: "r-2", name: "EPF 2024", ruleCode: "provident_fund", version: 2,
 *         status: "active", effectiveFrom: "2024-04-01", effectiveTo: null,
 *         parameters: [{ code: "employee_rate", value: 12, unit: "percent" }], ... },
 *       { id: "r-1", name: "EPF 2023", ruleCode: "provident_fund", version: 1,
 *         status: "validated", ... }]
 */
export async function listComplianceRules(organizationId: string) {
  const rules = await db
    .select()
    .from(complianceRuleSets)
    .where(eq(complianceRuleSets.organizationId, organizationId))
    .orderBy(
      asc(complianceRuleSets.ruleCode),
      desc(complianceRuleSets.effectiveFrom),
      desc(complianceRuleSets.version),
    );
  return rules.map((rule) => ({
    id: rule.id,
    name: rule.name,
    jurisdiction: rule.jurisdiction,
    regionCode: rule.regionCode,
    industry: rule.industry,
    employeeCategory: rule.employeeCategory,
    ruleCode: rule.ruleCode,
    parameters: rule.parameters,
    sources: rule.sources,
    effectiveFrom: rule.effectiveFrom,
    effectiveTo: rule.effectiveTo,
    version: rule.version,
    status: rule.status,
    legalReviewReference: rule.legalReviewReference,
    reviewedAt: rule.reviewedAt,
  }));
}

/**
 * Platform review queue: every rule in "pending_review" across ALL organizations.
 * Used by GET /api/v1/platform/compliance/pending (super_admin only).
 *
 * Steps
 *   1. LEFT JOIN organizations so each rule carries its org name.
 *   2. Oldest submission first (FIFO review queue).
 *
 * Example
 *   -> [{ id: "r-7", organization: { id: "org-1", name: "Acme Pvt Ltd" },
 *         name: "ESI 2025", ruleCode: "employee_insurance", version: 1,
 *         createdAt: "2025-03-02T10:00:00.000Z", ... }]
 */
export async function listPendingComplianceRules() {
  const rows = await db
    .select({
      rule: complianceRuleSets,
      organization: { id: organizations.id, name: organizations.name },
    })
    .from(complianceRuleSets)
    .leftJoin(organizations, eq(organizations.id, complianceRuleSets.organizationId))
    .where(eq(complianceRuleSets.status, "pending_review"))
    .orderBy(asc(complianceRuleSets.createdAt));
  return rows.map(({ rule, organization }) => ({
    id: rule.id,
    organization: organization ? { id: organization.id, name: organization.name } : null,
    name: rule.name,
    jurisdiction: rule.jurisdiction,
    regionCode: rule.regionCode,
    industry: rule.industry,
    employeeCategory: rule.employeeCategory,
    ruleCode: rule.ruleCode,
    parameters: rule.parameters,
    sources: rule.sources,
    effectiveFrom: rule.effectiveFrom,
    effectiveTo: rule.effectiveTo,
    version: rule.version,
    createdAt: rule.createdAt,
  }));
}

/**
 * Creates a new DRAFT version of a compliance rule.
 * Used by POST /api/v1/compliance/rules.
 *
 * Steps
 *   1. Normalise text (trim; regionCode upper-cased, "" = whole country).
 *   2. Find the highest existing version for the same rule identity
 *      (org + ruleCode + jurisdiction + regionCode + industry + employeeCategory).
 *   3. Insert the row with version = max + 1 and status "draft".
 *   4. Write an audit entry "compliance.rule_drafted".
 *
 * Example
 *   input: { name: " PT Karnataka ", ruleCode: "professional_tax", jurisdiction: "state",
 *            regionCode: "ka", industry: "IT", employeeCategory: "Regular",
 *            parameters: [{ code: "monthly_amount", value: 200, unit: "INR" }],
 *            sources: [], effectiveFrom: "2025-04-01" }
 *   existing max version for that identity: 1
 *   -> { id: "r-9", name: "PT Karnataka", ruleCode: "professional_tax", version: 2, status: "draft" }
 */
export async function createComplianceRule(
  actor: AuthContext,
  organizationId: string,
  input: RuleInput,
  meta: RequestMeta,
) {
  // Former Mongoose setters: trim on text fields, uppercase+trim on regionCode.
  const regionCode = (input.regionCode ?? "").trim().toUpperCase();
  const industry = input.industry.trim();
  const employeeCategory = input.employeeCategory.trim();
  const [matching] = await db
    .select({ version: complianceRuleSets.version })
    .from(complianceRuleSets)
    .where(
      and(
        eq(complianceRuleSets.organizationId, organizationId),
        eq(complianceRuleSets.ruleCode, input.ruleCode),
        eq(complianceRuleSets.jurisdiction, input.jurisdiction),
        eq(complianceRuleSets.regionCode, regionCode),
        eq(complianceRuleSets.industry, industry),
        eq(complianceRuleSets.employeeCategory, employeeCategory),
      ),
    )
    .orderBy(desc(complianceRuleSets.version))
    .limit(1);
  const [rule] = await db
    .insert(complianceRuleSets)
    .values({
      name: input.name.trim(),
      jurisdiction: input.jurisdiction,
      regionCode,
      industry,
      employeeCategory,
      ruleCode: input.ruleCode,
      parameters: input.parameters.map((parameter) => ({
        code: parameter.code.trim(),
        value: parameter.value,
        unit: parameter.unit.trim(),
      })),
      sources: input.sources.map((source) => ({
        title: source.title.trim(),
        url: source.url.trim(),
        publishedOn: source.publishedOn ?? null,
      })),
      effectiveFrom: input.effectiveFrom,
      effectiveTo: input.effectiveTo ?? null,
      organizationId,
      version: (matching?.version ?? 0) + 1,
      status: "draft",
      createdBy: actor.userId,
    })
    .returning();
  await recordAudit({
    actor,
    action: "compliance.rule_drafted",
    entityType: "compliance_rule_set",
    entityId: rule.id,
    organizationId,
    after: {
      name: rule.name,
      ruleCode: rule.ruleCode,
      jurisdiction: rule.jurisdiction,
      regionCode: rule.regionCode,
      version: rule.version,
      effectiveFrom: rule.effectiveFrom,
    },
    meta,
  });
  return {
    id: rule.id,
    name: rule.name,
    ruleCode: rule.ruleCode,
    version: rule.version,
    status: rule.status,
  };
}

/**
 * Sends a draft to the platform legal-review queue ("draft" -> "pending_review").
 * Used by POST /api/v1/compliance/rules/:id/submit.
 *
 * Steps
 *   1. One conditional UPDATE: only succeeds if the row belongs to the org,
 *      is still "draft" AND has at least one legal source (jsonb array length > 0).
 *   2. No row updated -> 409 INVALID_STATE (wrong status, no sources, or not found).
 *   3. Audit "compliance.rule_submitted".
 *
 * Example
 *   submitComplianceRule(actor, "org-1", "r-9", meta) -> { id: "r-9", status: "pending_review" }
 */
export async function submitComplianceRule(
  actor: AuthContext,
  organizationId: string,
  id: string,
  meta: RequestMeta,
) {
  const [rule] = await db
    .update(complianceRuleSets)
    .set({ status: "pending_review" })
    .where(
      and(
        eq(complianceRuleSets.id, id),
        eq(complianceRuleSets.organizationId, organizationId),
        eq(complianceRuleSets.status, "draft"),
        sql`jsonb_array_length(${complianceRuleSets.sources}) > 0`,
      ),
    )
    .returning();
  if (!rule)
    throw new AppError(
      "INVALID_STATE",
      "A draft with at least one source is required for review",
      409,
    );
  await recordAudit({
    actor,
    action: "compliance.rule_submitted",
    entityType: "compliance_rule_set",
    entityId: id,
    organizationId,
    after: { status: rule.status },
    meta,
  });
  return { id, status: rule.status };
}

/**
 * Platform (super_admin) legal review of a pending rule.
 * Used by POST /api/v1/platform/compliance/:organizationId/rules/:id/review.
 *
 * Steps
 *   1. 404 if the organization does not exist.
 *   2. Conditional UPDATE on a "pending_review" row of that org:
 *        decision "validated" -> status "validated"
 *        decision "rejected"  -> status back to "draft" (org can fix and resubmit)
 *      and stamp reviewedBy / reviewedAt / legalReviewReference.
 *   3. 404 if nothing was pending; otherwise audit "compliance.rule_<decision>".
 *
 * Example
 *   input: { decision: "validated", legalReviewReference: "LEGAL-2025-014 (K&Co)" }
 *   -> { id: "r-9", status: "validated", reviewedAt: "2025-03-05T08:12:00.000Z",
 *        legalReviewReference: "LEGAL-2025-014 (K&Co)" }
 */
export async function reviewComplianceRule(
  actor: AuthContext,
  organizationId: string,
  id: string,
  input: z.infer<typeof complianceReviewSchema>,
  meta: RequestMeta,
) {
  const organization = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  if (!organization.length) throw new AppError("NOT_FOUND", "Organization not found", 404);
  const [rule] = await db
    .update(complianceRuleSets)
    .set({
      status: input.decision === "validated" ? "validated" : "draft",
      reviewedBy: actor.userId,
      reviewedAt: new Date(),
      legalReviewReference: input.legalReviewReference,
    })
    .where(
      and(
        eq(complianceRuleSets.id, id),
        eq(complianceRuleSets.organizationId, organizationId),
        eq(complianceRuleSets.status, "pending_review"),
      ),
    )
    .returning();
  if (!rule) throw new AppError("NOT_FOUND", "Compliance rule pending review was not found", 404);
  await recordAudit({
    actor,
    action: `compliance.rule_${input.decision}`,
    entityType: "compliance_rule_set",
    entityId: id,
    organizationId,
    after: { status: rule.status, legalReviewReference: input.legalReviewReference },
    meta,
  });
  return {
    id,
    status: rule.status,
    reviewedAt: rule.reviewedAt,
    legalReviewReference: rule.legalReviewReference,
  };
}

/**
 * Makes a validated rule version "active" so payroll may use it.
 * Used by POST /api/v1/compliance/rules/:id/activate (org_admin only).
 *
 * Steps
 *   1. Load the rule; it must be "validated", have a reviewer and a non-empty
 *      legalReviewReference, else 409 INVALID_STATE.
 *   2. Overlap check: another ACTIVE version of the same identity whose date
 *      range intersects [effectiveFrom, effectiveTo ?? 9999-12-31] -> 409 CONFLICT.
 *      e.g. active v1 covers 2024-04-01..open-ended, new v2 from 2025-04-01
 *      -> conflict until v1 gets an effectiveTo of 2025-03-31.
 *   3. UPDATE status to "active" (guarded by status = "validated" so a
 *      concurrent activation cannot double-apply) and append
 *      { status, changedBy, changedAt } to the activationHistory jsonb array.
 *   4. Audit "compliance.rule_activated".
 *
 * Example
 *   activateComplianceRule(actor, "org-1", "r-9", meta)
 *   -> { id: "r-9", status: "active", version: 2 }
 */
export async function activateComplianceRule(
  actor: AuthContext,
  organizationId: string,
  id: string,
  meta: RequestMeta,
) {
  const [rule] = await db
    .select()
    .from(complianceRuleSets)
    .where(
      and(
        eq(complianceRuleSets.id, id),
        eq(complianceRuleSets.organizationId, organizationId),
        eq(complianceRuleSets.status, "validated"),
        isNotNull(complianceRuleSets.reviewedBy),
        ne(complianceRuleSets.legalReviewReference, ""),
      ),
    )
    .limit(1);
  if (!rule)
    throw new AppError(
      "INVALID_STATE",
      "Only externally reviewed and validated versions can be activated",
      409,
    );
  const overlap = await db
    .select({ id: complianceRuleSets.id })
    .from(complianceRuleSets)
    .where(
      and(
        eq(complianceRuleSets.organizationId, organizationId),
        eq(complianceRuleSets.ruleCode, rule.ruleCode),
        eq(complianceRuleSets.jurisdiction, rule.jurisdiction),
        eq(complianceRuleSets.regionCode, rule.regionCode),
        eq(complianceRuleSets.industry, rule.industry),
        eq(complianceRuleSets.employeeCategory, rule.employeeCategory),
        eq(complianceRuleSets.status, "active"),
        lte(complianceRuleSets.effectiveFrom, rule.effectiveTo ?? "9999-12-31"),
        or(
          isNull(complianceRuleSets.effectiveTo),
          gte(complianceRuleSets.effectiveTo, rule.effectiveFrom),
        ),
      ),
    )
    .limit(1);
  if (overlap.length)
    throw new AppError(
      "CONFLICT",
      "Another active rule version overlaps this effective date range",
      409,
    );
  const activation = {
    status: "active",
    changedBy: actor.userId,
    changedAt: new Date().toISOString(),
  };
  const [updated] = await db
    .update(complianceRuleSets)
    .set({
      status: "active",
      activationHistory: sql`${complianceRuleSets.activationHistory} || ${JSON.stringify([activation])}::jsonb`,
    })
    .where(and(eq(complianceRuleSets.id, rule.id), eq(complianceRuleSets.status, "validated")))
    .returning();
  if (!updated)
    throw new AppError(
      "INVALID_STATE",
      "Only externally reviewed and validated versions can be activated",
      409,
    );
  await recordAudit({
    actor,
    action: "compliance.rule_activated",
    entityType: "compliance_rule_set",
    entityId: id,
    organizationId,
    after: {
      status: updated.status,
      version: updated.version,
      effectiveFrom: updated.effectiveFrom,
    },
    meta,
  });
  return { id, status: updated.status, version: updated.version };
}
