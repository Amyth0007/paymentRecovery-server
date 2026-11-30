/**
 * ============================================================================
 * MODULE REGISTRY  —  the list of feature modules a tenant can switch on/off
 * ============================================================================
 *
 * WHAT IS A "MODULE"
 *   A product area (Invoices, Payroll, Visitors…). The super admin turns
 *   modules on/off per organization; org admins then grant modules to staff.
 *
 * WHERE THE ON/OFF STATE LIVES
 *   organizations.modules  (JSONB)  e.g. { "attendance": true, "gmail": false }
 *   A key that is MISSING from that JSON falls back to `defaultEnabled` below,
 *   so adding a new module here never needs a data migration.
 *
 * WHO READS IT
 *   module-guards.ts (requireEnabledModule)   ──► 403 MODULE_DISABLED when off
 *   organization.service.ts (presentOrganization) ──► `modules` map in the org DTO
 *   user.service.ts / custom-role.service.ts  ──► staff can only be granted enabled modules
 *   validators/schemas.ts (moduleKeySchema)   ──► valid `:moduleId` values
 * ============================================================================
 */
/**
 * Every module, keyed by its id. `name`/`description` are shown in the platform UI.
 * `as const` keeps the keys as literal types so `ModuleKey` is a precise union.
 */
export const MODULES = {
  reports: {
    name: "Dashboard & Reports",
    description: "Organization dashboards and business reports",
    defaultEnabled: true,
  },
  customers: {
    name: "Customers",
    description: "Customer records and contact details",
    defaultEnabled: true,
  },
  invoices: {
    name: "Invoices",
    description: "Invoice creation, documents, and acknowledgements",
    defaultEnabled: true,
  },
  payments: {
    name: "Payments",
    description: "Payment records, reversals, and invoice ledgers",
    defaultEnabled: true,
  },
  recovery: {
    name: "Recovery",
    description: "Recovery assignments, field visits, and call attempts",
    defaultEnabled: true,
  },
  commitments: {
    name: "Commitments",
    description: "Payment commitments and follow-up tracking",
    defaultEnabled: true,
  },
  gmail: {
    name: "Gmail integration",
    description: "Connect Gmail and send customer messages",
    defaultEnabled: true,
  },
  settings: {
    name: "Workspace settings & team",
    description: "Organization profile and staff administration",
    defaultEnabled: true,
  },
  attendance: {
    name: "Attendance",
    description: "Location-based attendance and history",
    defaultEnabled: false,
  },
  workforce: {
    name: "Workforce",
    description: "Employee profiles, departments, and job designations",
    defaultEnabled: false,
  },
  payroll: {
    name: "Payroll",
    description: "Compensation setup, daily earnings, and payroll processing",
    defaultEnabled: false,
  },
  overtime: {
    name: "Overtime",
    description: "Overtime policies, requests, review, and payable hours",
    defaultEnabled: false,
  },
  leave: {
    name: "Leave",
    description: "Leave types, balances, requests, and approvals",
    defaultEnabled: false,
  },
  compliance: {
    name: "Compliance rules",
    description: "Versioned jurisdictional payroll rule configuration",
    defaultEnabled: false,
  },
  visitors: {
    name: "Visitor Management",
    description: "Visitor forms, registration passes, QR codes, and visitor records",
    defaultEnabled: false,
  },
  job_work: {
    name: "Job Work",
    description: "Outsourced manufacturing, subcontractors, material movement and vendor bills",
    defaultEnabled: true,
  },
} as const;

/** Union of module ids, e.g. "reports" | "customers" | … | "visitors". */
export type ModuleKey = keyof typeof MODULES;

/**
 * Is `moduleKey` switched on for an organization?
 * Uses the org's explicit value when present, else the module's `defaultEnabled`.
 *
 * Example (org JSON was { "attendance": true }):
 *   isModuleEnabled(new Map([["attendance", true]]), "attendance") // true  (explicit)
 *   isModuleEnabled(new Map([["attendance", true]]), "payroll")    // false (default)
 *   isModuleEnabled(undefined, "invoices")                         // true  (default)
 */
export function isModuleEnabled(
  modules: Map<string, boolean> | undefined,
  moduleKey: ModuleKey,
): boolean {
  return modules?.get(moduleKey) ?? MODULES[moduleKey].defaultEnabled;
}
