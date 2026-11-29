/**
 * ============================================================================
 * SHARED ZOD SCHEMAS  —  request validation for auth, platform, organization, users, audit
 * ============================================================================
 *
 * FLOW
 *   route handler:  const body = loginSchema.parse(req.body)
 *     ├─ valid   -> typed, normalized object (trimmed, lowercased emails, defaults filled)
 *     └─ invalid -> ZodError -> error-handler.ts
 *                   -> 400 { code: "VALIDATION_ERROR", details: [{ path: "email", message: "Invalid email address" }] }
 *
 * Feature modules keep their own schemas in <module>/<module>.schemas.ts;
 * this file holds the ones shared across several routers.
 * ============================================================================
 */
import { z } from "zod";
import { TENANT_ROLES } from "../../common/auth/auth-context.js";
import { isValidTimeZone } from "../../common/utils/calendar-date.js";
import { MODULES } from "../../modules/organizations/module-registry.js";
import { ACTION_PERMISSION_KEYS, SCREEN_KEYS } from "../../modules/users/permission-registry.js";

/** Record identifiers are PostgreSQL UUIDs (the name is kept from the MongoDB era to avoid churn). */
export const objectIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "Invalid id");

/** New password rule: 8–128 characters. Example: "Welcome@123" */
export const passwordSchema = z.string().min(8).max(128);

const gstinSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/, "Invalid GSTIN");

const timezoneSchema = z.string().trim().refine(isValidTimeZone, "Invalid timezone");

/**
 * Organization settings (all optional, partial update).
 * Example: { "reminderSendHourLocal": 10, "commitmentGraceDays": 3, "navOrder": ["dashboard", "customers"] }
 */
export const settingsSchema = z.object({
  acknowledgementEvidenceRequired: z.boolean().optional(),
  pauseRemindersWhenDisputed: z.boolean().optional(),
  reminderSendHourLocal: z.number().int().min(0).max(23).optional(),
  commitmentGraceDays: z.number().int().min(0).max(365).optional(),
  fieldLocationCapture: z.enum(["off", "optional"]).optional(),
  autoFollowUpOnMissedCommitment: z.boolean().optional(),
  navOrder: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(80)
        .regex(/^[a-z0-9/_-]+$/i),
    )
    .max(80)
    .refine((keys) => new Set(keys).size === keys.length, {
      message: "Menu order must not contain duplicates",
    })
    .optional(),
});

/**
 * POST /api/v1/platform/organizations body.
 * Example:
 *   { "name": "Acme Traders", "gstin": "27aapfu0939f1zv", "timezone": "Asia/Kolkata",
 *     "admin": { "name": "Riya", "email": " Riya@Acme.in ", "temporaryPassword": "Temp@1234" } }
 *   -> gstin becomes "27AAPFU0939F1ZV", admin.email becomes "riya@acme.in"
 */
export const createOrganizationSchema = z.object({
  name: z.string().trim().min(1).max(160),
  legalName: z.string().trim().max(200).optional(),
  address: z.string().trim().max(500).optional(),
  gstin: gstinSchema.optional(),
  timezone: timezoneSchema.optional(),
  admin: z.object({
    name: z.string().trim().min(1).max(120),
    email: z.email().trim().toLowerCase(),
    temporaryPassword: passwordSchema,
  }),
});

/** Organization status change. Example: { "status": "suspended", "reason": "Unpaid invoice" } */
export const updateStatusSchema = z.object({
  status: z.enum(["active", "suspended", "deactivated"]),
  reason: z.string().trim().min(3).max(500),
});

/** Any key of MODULES (module-registry.ts). Example: "payments" */
export const moduleKeySchema = z.enum(
  Object.keys(MODULES) as [keyof typeof MODULES, ...(keyof typeof MODULES)[]],
);
/** Example: { "enabled": false } */
export const updateModuleSchema = z.object({ enabled: z.boolean() });

/**
 * Custom role create/update body.
 * Example:
 *   { "name": "Collections clerk", "modulePermissions": ["payments"],
 *     "actionPermissions": ["payments.view", "payments.record"], "deniedScreens": [] }
 */
export const customRoleInputSchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    description: z.string().trim().max(300).default(""),
    modulePermissions: z.array(moduleKeySchema).min(1).max(30),
    actionPermissions: z.array(z.enum(ACTION_PERMISSION_KEYS)).min(1).max(100),
    deniedScreens: z.array(z.enum(SCREEN_KEYS)).max(50).default([]),
  })
  .refine(
    (value) =>
      new Set(value.modulePermissions).size === value.modulePermissions.length &&
      new Set(value.actionPermissions).size === value.actionPermissions.length,
    { message: "Modules and actions must not contain duplicates" },
  );

/** Subscription plan. Example: { "code": "pro", "name": "Pro", "description": "Up to 50 users" } */
export const createPlanSchema = z.object({
  code: z
    .string()
    .trim()
    .toLowerCase()
    .min(2)
    .max(40)
    .regex(/^[a-z0-9-]+$/),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional(),
});

/** Example: { "planId": "<uuid>", "status": "active", "notes": "Annual" } */
export const upsertSubscriptionSchema = z.object({
  planId: objectIdSchema,
  status: z.enum(["trial", "active", "past_due", "cancelled"]),
  notes: z.string().trim().max(500).optional(),
});

/** PATCH /api/v1/organization body (org admin edits own org). Example: { "timezone": "Asia/Kolkata", "showGuides": false } */
export const updateOwnOrganizationSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  legalName: z.string().trim().max(200).optional(),
  address: z.string().trim().max(500).optional(),
  gstin: gstinSchema.nullable().optional(),
  timezone: timezoneSchema.optional(),
  showGuides: z.boolean().optional(),
  settings: settingsSchema.optional(),
});

/** Query string for listing organizations. Example: ?page=1&limit=20&sort=-createdAt&status=active */
export const organizationListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  sort: z.enum(["name", "-name", "createdAt", "-createdAt"]).default("name"),
  status: z.enum(["active", "suspended", "deactivated"]).optional(),
});

/**
 * Which part of the workforce an action-scoped user may see.
 * Example: { "mode": "selected", "departmentIds": ["<uuid>"], "locationIds": [] }
 */
export const workforceScopeSchema = z
  .object({
    mode: z.enum(["organization", "selected"]).default("organization"),
    departmentIds: z.array(objectIdSchema).max(100).default([]),
    locationIds: z.array(objectIdSchema).max(100).default([]),
  })
  .refine(
    (scope) =>
      scope.mode !== "selected" || scope.departmentIds.length > 0 || scope.locationIds.length > 0,
    { message: "Choose at least one department or work location for a restricted scope" },
  )
  .refine(
    (scope) =>
      new Set(scope.departmentIds).size === scope.departmentIds.length &&
      new Set(scope.locationIds).size === scope.locationIds.length,
    { message: "Scope selections must not contain duplicates" },
  );

/**
 * POST /api/v1/users body (create a login for a team member).
 * Example:
 *   { "name": "Arjun", "email": "arjun@acme.in", "role": "accounts_manager",
 *     "temporaryPassword": "Temp@1234", "permissionMode": "role" }
 */
export const createEmployeeSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    email: z.email().trim().toLowerCase(),
    role: z.enum(TENANT_ROLES),
    temporaryPassword: passwordSchema,
    modulePermissions: z.array(moduleKeySchema).optional(),
    actionPermissions: z.array(z.enum(ACTION_PERMISSION_KEYS)).optional(),
    deniedScreens: z.array(z.enum(SCREEN_KEYS)).max(50).optional(),
    customRoleId: objectIdSchema.nullable().optional(),
    workforceScope: workforceScopeSchema.optional(),
    /** Team members only: "role" keeps role defaults, "actions" enforces action permissions like a subadmin. */
    permissionMode: z.enum(["role", "actions"]).optional(),
  })
  .refine((value) => !value.workforceScope || value.role !== "org_admin", {
    message: "Organization administrators always see the whole organization",
    path: ["workforceScope"],
  })
  .refine(
    (value) =>
      !value.customRoleId ||
      (value.role !== "org_admin" &&
        !value.modulePermissions?.length &&
        !value.actionPermissions?.length &&
        !value.deniedScreens?.length),
    {
      message:
        "Custom roles cannot be combined with separate permission overrides or assigned to organization administrators",
      path: ["customRoleId"],
    },
  );

/**
 * PATCH /api/v1/users/:id body. At least one field is required.
 * Example: { "status": "disabled" }   or   { "role": "sub_admin", "actionPermissions": ["customers.view"] }
 */
export const updateEmployeeSchema = z
  .object({
    role: z.enum(TENANT_ROLES).optional(),
    status: z.enum(["active", "disabled"]).optional(),
    temporaryPassword: passwordSchema.optional(),
    modulePermissions: z.array(moduleKeySchema).optional(),
    actionPermissions: z.array(z.enum(ACTION_PERMISSION_KEYS)).optional(),
    deniedScreens: z.array(z.enum(SCREEN_KEYS)).max(50).optional(),
    customRoleId: objectIdSchema.nullable().optional(),
    workforceScope: workforceScopeSchema.optional(),
    permissionMode: z.enum(["role", "actions"]).optional(),
  })
  .refine((value) => value.workforceScope === undefined || value.role !== "org_admin", {
    message: "Organization administrators always see the whole organization",
    path: ["workforceScope"],
  })
  .refine((value) => !value.customRoleId || value.role !== "org_admin", {
    message: "Custom roles cannot be assigned to organization administrators",
    path: ["customRoleId"],
  })
  .refine(
    (value) =>
      value.customRoleId === undefined ||
      (value.modulePermissions === undefined &&
        value.actionPermissions === undefined &&
        value.deniedScreens === undefined),
    {
      message: "Custom roles cannot be combined with separate permission overrides",
      path: ["customRoleId"],
    },
  )
  .refine(
    (value) =>
      value.role !== undefined ||
      value.status !== undefined ||
      value.temporaryPassword !== undefined ||
      value.modulePermissions !== undefined ||
      value.actionPermissions !== undefined ||
      value.customRoleId !== undefined ||
      value.workforceScope !== undefined ||
      value.deniedScreens !== undefined ||
      value.permissionMode !== undefined,
    {
      message: "No changes were provided",
    },
  );

/** Example: ?page=1&limit=20&sort=email&status=active */
export const userListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  sort: z.enum(["name", "-name", "email", "-email", "createdAt", "-createdAt"]).default("name"),
  status: z.enum(["active", "disabled"]).optional(),
});

/** POST /api/v1/auth/login body. Example: { "email": "Riya@Acme.in", "password": "Temp@1234" } -> email lowercased */
export const loginSchema = z.object({
  email: z.email().trim().toLowerCase(),
  password: z.string().min(1).max(128),
});

/** POST /api/v1/auth/change-password body. Example: { "currentPassword": "Temp@1234", "newPassword": "MyNew@Pass9" } */
export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: passwordSchema,
});

/**
 * GET /api/v1/audit-logs query. `from` / `to` are inclusive calendar days (UTC).
 * Example: ?page=1&limit=20&entityType=payment&from=2026-11-01&to=2026-11-30
 */
export const auditListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  entityType: z
    .enum([
      "organization",
      "user",
      "subscription",
      "plan",
      "customer",
      "invoice",
      "payment",
      "recovery_assignment",
      "recovery_visit",
      "commitment",
      "file",
    ])
    .optional(),
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});
