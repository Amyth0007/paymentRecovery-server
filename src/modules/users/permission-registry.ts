/**
 * ============================================================================
 * PERMISSION REGISTRY  —  the catalogue of fine-grained permissions
 * ============================================================================
 *
 * THREE LEVELS OF ACCESS (coarse -> fine)
 *   1. Module   e.g. "payments"           (MODULES in organizations/module-registry.ts)
 *   2. Action   e.g. "payments.reverse"   (ACTION_PERMISSIONS below — enforced by the API)
 *   3. Screen   e.g. "payments.list"      (SCREENS below — hidden in the client menu only)
 *
 * Every action and screen belongs to exactly one module. A user may only hold an
 * action / screen whose module they were granted.
 *
 * WHERE THESE KEYS ARE STORED
 *   users.actionPermissions / custom_roles.actionPermissions   text[]  ["payments.record", …]
 *   users.deniedScreens     / custom_roles.deniedScreens       text[]  ["reports.workforce"]
 *
 * WHO USES IT
 *   validators/schemas.ts       z.enum(ACTION_PERMISSION_KEYS / SCREEN_KEYS) for request bodies
 *   auth-guards.ts              requireActionPermission("payments.reverse") on routes
 *   user.service.ts, custom-role.service.ts   validation + cleanDeniedScreens()
 * ============================================================================
 */

/** Every action permission. `key` is stored in the DB; `name` is the UI label. */
export const ACTION_PERMISSIONS = [
  { key: "customers.view", module: "customers", name: "View customers" },
  { key: "customers.create", module: "customers", name: "Create customers" },
  { key: "customers.update", module: "customers", name: "Edit customers" },
  { key: "customers.archive", module: "customers", name: "Archive customers" },
  { key: "invoices.view", module: "invoices", name: "View invoices" },
  { key: "invoices.create", module: "invoices", name: "Create drafts" },
  { key: "invoices.update_draft", module: "invoices", name: "Edit drafts" },
  { key: "invoices.issue", module: "invoices", name: "Issue invoices" },
  { key: "invoices.cancel", module: "invoices", name: "Cancel invoices" },
  { key: "invoices.acknowledge", module: "invoices", name: "Record acknowledgements" },
  { key: "payments.view", module: "payments", name: "View payments and ledgers" },
  { key: "payments.record", module: "payments", name: "Record payments" },
  { key: "payments.reverse", module: "payments", name: "Reverse payments" },
  { key: "recovery.view", module: "recovery", name: "View assignments and visits" },
  { key: "recovery.assign", module: "recovery", name: "Create assignments" },
  { key: "recovery.manage", module: "recovery", name: "Manage assignments" },
  { key: "recovery.record_visit", module: "recovery", name: "Record visits and calls" },
  { key: "commitments.view", module: "commitments", name: "View commitments" },
  { key: "commitments.create", module: "commitments", name: "Record commitments" },
  { key: "commitments.cancel", module: "commitments", name: "Cancel commitments" },
  { key: "commitments.evaluate", module: "commitments", name: "Evaluate commitments" },
  { key: "reports.view", module: "reports", name: "View reports" },
  { key: "gmail.send", module: "gmail", name: "Send customer emails" },
  // Legacy key: own attendance is self-service for everyone now; kept so stored grants stay valid.
  { key: "attendance.view", module: "attendance", name: "View my attendance (always allowed)" },
  { key: "attendance.view_all", module: "attendance", name: "View organization attendance" },
  { key: "attendance.manage_policy", module: "attendance", name: "Manage attendance rules" },
  { key: "attendance.manage_locations", module: "attendance", name: "Manage office locations" },
  { key: "attendance.adjust", module: "attendance", name: "Adjust attendance records" },
  {
    key: "attendance.guard_punch",
    module: "attendance",
    name: "Record employee check-in/out on the guard station",
  },
  {
    key: "attendance.review_corrections",
    module: "attendance",
    name: "Review correction requests",
  },
  { key: "workforce.view", module: "workforce", name: "View employee profiles" },
  { key: "workforce.manage_employees", module: "workforce", name: "Manage employee profiles" },
  {
    key: "workforce.manage_departments",
    module: "workforce",
    name: "Manage departments and designations",
  },
  { key: "workforce.view_shifts", module: "workforce", name: "View work schedules" },
  { key: "workforce.manage_shifts", module: "workforce", name: "Manage shifts and assignments" },
  { key: "payroll.view_compensation", module: "payroll", name: "View compensation setup" },
  {
    key: "payroll.manage_compensation",
    module: "payroll",
    name: "Manage components and salary structures",
  },
  { key: "payroll.view_earnings", module: "payroll", name: "View daily earnings" },
  { key: "payroll.manage_earnings", module: "payroll", name: "Create daily earning entries" },
  { key: "payroll.approve_earnings", module: "payroll", name: "Approve daily earnings" },
  { key: "overtime.view", module: "overtime", name: "View overtime records" },
  { key: "overtime.manage_policy", module: "overtime", name: "Manage overtime policy" },
  { key: "overtime.create", module: "overtime", name: "Record or request overtime" },
  { key: "overtime.approve", module: "overtime", name: "Approve overtime" },
  { key: "payroll.create_run", module: "payroll", name: "Preview payroll runs" },
  { key: "payroll.submit_run", module: "payroll", name: "Submit payroll for approval" },
  { key: "payroll.approve_run", module: "payroll", name: "Approve payroll runs" },
  { key: "payroll.finalize_run", module: "payroll", name: "Finalize and lock payroll" },
  { key: "payroll.record_payment", module: "payroll", name: "Record salary payments" },
  { key: "leave.view", module: "leave", name: "View leave balances and requests" },
  { key: "leave.manage_types", module: "leave", name: "Manage leave types and allocations" },
  // Legacy key: applying for your own leave is self-service for everyone now.
  { key: "leave.request", module: "leave", name: "Apply for own leave (always allowed)" },
  { key: "leave.approve", module: "leave", name: "Approve or reject leave" },
  { key: "compliance.view", module: "compliance", name: "View compliance rule versions" },
  { key: "compliance.manage", module: "compliance", name: "Draft compliance rule versions" },
  { key: "visitors.view", module: "visitors", name: "View visitor registrations" },
  { key: "visitors.register", module: "visitors", name: "Register visitors" },
  {
    key: "visitors.manage_forms",
    module: "visitors",
    name: "Manage forms and registration passes",
  },
  { key: "visitors.check_in", module: "visitors", name: "Check visitors in" },
  { key: "visitors.check_out", module: "visitors", name: "Check visitors out" },
  { key: "job_work.view_dashboard", module: "job_work", name: "View dashboard" },
  { key: "job_work.view_vendors", module: "job_work", name: "View vendors" },
  { key: "job_work.create_vendor", module: "job_work", name: "Create vendor" },
  { key: "job_work.update_vendor", module: "job_work", name: "Edit vendor" },
  { key: "job_work.deactivate_vendor", module: "job_work", name: "Deactivate vendor" },
  { key: "job_work.export_vendors", module: "job_work", name: "Export vendors" },
  { key: "job_work.view_orders", module: "job_work", name: "View orders" },
  { key: "job_work.create_order", module: "job_work", name: "Create order" },
  { key: "job_work.update_order", module: "job_work", name: "Edit order" },
  { key: "job_work.approve_order", module: "job_work", name: "Approve order" },
  { key: "job_work.cancel_order", module: "job_work", name: "Cancel order" },
  { key: "job_work.export_orders", module: "job_work", name: "Export orders" },
  { key: "job_work.view_dispatch", module: "job_work", name: "View dispatch" },
  { key: "job_work.create_dispatch", module: "job_work", name: "Create dispatch" },
  { key: "job_work.update_dispatch", module: "job_work", name: "Edit dispatch" },
  { key: "job_work.approve_dispatch", module: "job_work", name: "Approve dispatch adjustment" },
  { key: "job_work.cancel_dispatch", module: "job_work", name: "Cancel dispatch" },
  { key: "job_work.generate_challan", module: "job_work", name: "Generate challan" },
  { key: "job_work.view_receipt", module: "job_work", name: "View receipt" },
  { key: "job_work.create_receipt", module: "job_work", name: "Create receipt" },
  { key: "job_work.update_receipt", module: "job_work", name: "Edit receipt" },
  { key: "job_work.export_receipt", module: "job_work", name: "Export receipt" },
  { key: "job_work.view_inspection", module: "job_work", name: "View inspection" },
  { key: "job_work.create_inspection", module: "job_work", name: "Create inspection" },
  { key: "job_work.update_inspection", module: "job_work", name: "Edit inspection" },
  { key: "job_work.approve_inspection", module: "job_work", name: "Approve inspection" },
  { key: "job_work.view_reconciliation", module: "job_work", name: "View reconciliation" },
  { key: "job_work.perform_reconciliation", module: "job_work", name: "Perform reconciliation" },
  { key: "job_work.export_reconciliation", module: "job_work", name: "Export reconciliation" },
  { key: "job_work.view_bills", module: "job_work", name: "View bills" },
  { key: "job_work.create_bill", module: "job_work", name: "Create bill" },
  { key: "job_work.update_bill", module: "job_work", name: "Edit bill" },
  { key: "job_work.record_payment", module: "job_work", name: "Record payment" },
  { key: "job_work.view_payments", module: "job_work", name: "View payment history" },
  { key: "job_work.export_finance", module: "job_work", name: "Export financial reports" },
  { key: "job_work.view_reports", module: "job_work", name: "View reports" },
  { key: "job_work.export_reports", module: "job_work", name: "Export reports" },
] as const;

/**
 * Keys that describe what a person does with their OWN records. They are no longer required by any
 * route (self-service is open to every staff member) and the permission editor hides them.
 */
export const SELF_SERVICE_ACTIONS: ReadonlySet<string> = new Set([
  "attendance.view",
  "leave.request",
]);

/**
 * Actions that do NOT imply the module's "<module>.view" permission. Normally holding any action of a
 * module (e.g. "customers.create") implies you can see its list ("customers.view"). These are narrow
 * duties whose holder must not see everyone's records just because of them:
 *   attendance.guard_punch   punching for someone at the gate      ≠ seeing org attendance
 *   workforce.view_shifts    seeing the roster                     ≠ seeing employee profiles
 *   visitors.register / check_in / check_out   front-desk duties  ≠ the full registrations log
 *   + the self-service keys above
 */
export const ACTIONS_NOT_IMPLYING_VIEW: ReadonlySet<string> = new Set([
  ...SELF_SERVICE_ACTIONS,
  "attendance.guard_punch",
  "workforce.view_shifts",
  "visitors.register",
  "visitors.check_in",
  "visitors.check_out",
]);

/** Union of all action keys, e.g. "customers.view" | "payments.record" | … */
export type ActionPermissionKey = (typeof ACTION_PERMISSIONS)[number]["key"];

/** Just the keys, typed as a non-empty tuple so `z.enum(ACTION_PERMISSION_KEYS)` accepts it. */
export const ACTION_PERMISSION_KEYS = ACTION_PERMISSIONS.map((permission) => permission.key) as [
  ActionPermissionKey,
  ...ActionPermissionKey[],
];

/**
 * Individual screens (menu pages) inside each module. Admins can hide screens a person does not need even
 * though the module is granted. Stored as a deny-list (`deniedScreens`) so access granted before screens
 * existed is unchanged. Screen visibility is enforced by the client router and menu; data access is still
 * governed by module and action permissions on the API.
 */
export const SCREENS = [
  { key: "reports.overview", module: "reports", name: "Overview dashboard" },
  { key: "reports.workforce", module: "reports", name: "Workforce reports" },
  { key: "customers.list", module: "customers", name: "Customers" },
  { key: "invoices.list", module: "invoices", name: "Invoices" },
  { key: "payments.list", module: "payments", name: "Payments" },
  { key: "recovery.list", module: "recovery", name: "Recovery assignments" },
  { key: "commitments.list", module: "commitments", name: "Commitments" },
  { key: "attendance.main", module: "attendance", name: "Attendance" },
  { key: "attendance.guard_station", module: "attendance", name: "Guard station punches" },
  { key: "workforce.employees", module: "workforce", name: "Employees" },
  { key: "workforce.shifts", module: "workforce", name: "Shifts & schedules" },
  { key: "payroll.earnings", module: "payroll", name: "Earnings & pay" },
  { key: "payroll.history", module: "payroll", name: "Payroll history" },
  { key: "overtime.main", module: "overtime", name: "Overtime" },
  { key: "leave.main", module: "leave", name: "Leave & approvals" },
  { key: "compliance.main", module: "compliance", name: "Compliance rules" },
  { key: "visitors.forms", module: "visitors", name: "Forms & passes" },
  { key: "visitors.register", module: "visitors", name: "Register a visitor" },
  { key: "visitors.checkin", module: "visitors", name: "Check in / out" },
  { key: "visitors.records", module: "visitors", name: "Registrations" },
  { key: "settings.main", module: "settings", name: "Settings & team" },
  { key: "job_work.dashboard", module: "job_work", name: "Dashboard" },
  { key: "job_work.vendors", module: "job_work", name: "Vendors" },
  { key: "job_work.orders", module: "job_work", name: "Job work orders" },
  { key: "job_work.dispatch", module: "job_work", name: "Material dispatch" },
  { key: "job_work.receipts", module: "job_work", name: "Material receipt" },
  { key: "job_work.inspections", module: "job_work", name: "Quality inspection" },
  { key: "job_work.reconciliation", module: "job_work", name: "Material reconciliation" },
  { key: "job_work.bills", module: "job_work", name: "Vendor bills & payments" },
  { key: "job_work.reports", module: "job_work", name: "Reports" },
] as const;

/** Union of all screen keys, e.g. "reports.overview" | "invoices.list" | … */
export type ScreenKey = (typeof SCREENS)[number]["key"];
export const SCREEN_KEYS = SCREENS.map((screen) => screen.key) as [ScreenKey, ...ScreenKey[]];

/**
 * Keeps only known screens whose module is granted, and rejects hiding every screen of a granted module
 * (that would grant a module nobody can open – revoke the module instead).
 *
 * Steps:
 *   1. De-duplicate, drop unknown keys and screens of modules NOT granted
 *   2. For each granted module, throw if ALL of its screens ended up denied
 *
 * Examples:
 *   cleanDeniedScreens(["reports.workforce", "invoices.list", "bogus"], ["reports"])
 *   // -> ["reports.workforce"]   ("invoices.list": module not granted; "bogus": unknown)
 *
 *   cleanDeniedScreens(["customers.list"], ["customers"])
 *   // throws ScreenPermissionError("customers")  (customers has only that one screen)
 */
export function cleanDeniedScreens(
  deniedScreens: readonly string[] | undefined,
  grantedModules: readonly string[],
): ScreenKey[] {
  const granted = new Set(grantedModules);
  const denied = [...new Set(deniedScreens ?? [])].filter((key): key is ScreenKey =>
    SCREENS.some((screen) => screen.key === key && granted.has(screen.module)),
  );
  for (const module of granted) {
    const moduleScreens = SCREENS.filter((screen) => screen.module === module);
    if (moduleScreens.length && moduleScreens.every((screen) => denied.includes(screen.key))) {
      throw new ScreenPermissionError(module);
    }
  }
  return denied;
}

/**
 * Thrown by cleanDeniedScreens. Services convert it to
 * AppError("VALIDATION_ERROR", message, 422) so the API returns a clean 422.
 */
export class ScreenPermissionError extends Error {
  constructor(readonly module: string) {
    super(`Keep at least one ${module} screen visible, or remove the ${module} module instead`);
  }
}
