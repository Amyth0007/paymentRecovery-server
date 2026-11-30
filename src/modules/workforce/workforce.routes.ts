/**
 * ============================================================================
 * WORKFORCE ROUTES  —  mounted at /api/v1/workforce
 * ============================================================================
 *
 * Employees (HR master data), departments, designations, shifts, shift
 * assignments and shift swaps. Pay/payroll live in payroll.routes.ts.
 *
 * FLOW
 *   app.ts -> workforce.routes.ts (auth guards + Zod parse)
 *          -> workforce.service.ts / employee-import.service.ts
 *          -> data-scope.ts (sub_admin department/location limits)
 *          -> PostgreSQL  -> { success: true, data, meta? } JSON
 *
 * GUARDS (all routes): logged in, password changed, tenant user, "workforce"
 * module enabled, org id matches the token. Then per route: role + action
 * permission (action permissions only bite for sub_admin / action-scoped team
 * members; org_admin passes them all).
 *
 * ENDPOINTS                                        ROLE / PERMISSION
 *   GET    /employees                 org_admin|sub_admin  workforce.view
 *          -> paginated employees (scoped), meta { page, limit, total }
 *   GET    /login-accounts            ...                  workforce.manage_employees
 *          -> team logins that can be linked to an employee profile
 *   POST   /employees/import-team     ...                  workforce.manage_employees
 *          -> create employee profiles for every unlinked team member (201)
 *   POST   /employees                 ...                  workforce.manage_employees
 *          -> created employee (201)
 *   PATCH  /employees/:id             ...                  workforce.manage_employees
 *          -> updated employee
 *   POST   /employees/import          ...                  workforce.manage_employees
 *          multipart "file" = .xlsx (<= 4 MB) -> import summary (201)
 *   GET    /departments               ...                  workforce.view
 *   POST   /departments               ...                  workforce.manage_departments (201)
 *   PATCH  /departments/:id           ...                  workforce.manage_departments
 *   GET    /designations              ...                  workforce.view
 *   POST   /designations              ...                  workforce.manage_departments (201)
 *   PATCH  /designations/:id          ...                  workforce.manage_departments
 *   GET    /shifts?section=...        org_admin|sub_admin|employee  workforce.view_shifts
 *          -> { shifts, assignments, ... } (section limits which lists are loaded)
 *   POST   /shifts                    org_admin|sub_admin  workforce.manage_shifts (201)
 *   PATCH  /shifts/:id                ...                  workforce.manage_shifts
 *   DELETE /shifts/:id                ...                  workforce.manage_shifts
 *   POST   /shift-assignments         ...                  workforce.manage_shifts (201)
 *   POST   /shift-swaps               org_admin|sub_admin|employee  (own profile) (201)
 *   GET    /shift-swaps/mine          org_admin|sub_admin|employee  -> my swap requests
 *   GET    /shift-swaps               org_admin|sub_admin  workforce.view_shifts -> all swaps
 *   PATCH  /shift-swaps/:id/review    org_admin|sub_admin  workforce.manage_shifts
 *   DELETE /shift-swaps/:id           org_admin|sub_admin|employee  -> cancel own pending swap
 * ============================================================================
 */
import { Router } from "express";
import multer from "multer";
import { AppError } from "../../common/errors/app-error.js";
import { TENANT_ROLES, type AuthConfig } from "../../common/auth/auth-context.js";
import { asyncHandler } from "../../common/middleware/async-handler.js";
import {
  createRequireAuth,
  rejectMismatchedOrganization,
  requireActionPermission,
  requirePasswordChanged,
  requireRole,
  requireTenant,
} from "../../common/middleware/auth-guards.js";
import { requireEnabledModule } from "../../common/middleware/module-guards.js";
import { sendSuccess } from "../../common/utils/api-response.js";
import { objectIdSchema } from "../../common/validators/schemas.js";
import { requestMeta } from "../audit-logs/audit.service.js";
import {
  createWorkforceEmployee,
  listWorkforceEmployees,
  listWorkforceLoginAccounts,
  importTeamMembersAsEmployees,
  updateWorkforceEmployee,
  listDepartments,
  saveDepartment,
  listDesignations,
  saveDesignation,
  listShifts,
  createShift,
  updateShift,
  deleteShift,
  assignShift,
  requestShiftSwap,
  listShiftSwaps,
  reviewShiftSwap,
  cancelShiftSwap,
} from "./workforce.service.js";
import {
  departmentSchema,
  designationSchema,
  employeeCreateSchema,
  employeeUpdateSchema,
  workforceListSchema,
  shiftSchema,
  shiftAssignmentSchema,
  shiftSwapCreateSchema,
  shiftSwapReviewSchema,
} from "./workforce.schemas.js";
import { importEmployeesFromWorkbook } from "./employee-import.service.js";

/**
 * Multer config for the Excel import: file kept in memory (req.file.buffer), max 4 MB, 1 file,
 * only *.xlsx names accepted (anything else -> 422 "Upload an .xlsx workbook").
 */
const uploadWorkbook = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => {
    if (!/\.xlsx$/i.test(file.originalname))
      return callback(new AppError("VALIDATION_ERROR", "Upload an .xlsx workbook", 422));
    callback(null, true);
  },
});

export function createWorkforceRouter(config: AuthConfig) {
  const router = Router();
  router.use(
    createRequireAuth(config),
    requirePasswordChanged,
    requireTenant,
    requireEnabledModule("workforce"),
    rejectMismatchedOrganization,
  );
  /**
   * GET /employees?page=1&limit=25&search=asha&status=active
   * Lists employees, filtered by the actor's workforce scope (see data-scope.ts).
   * Example response: data [{ id: "emp-1", employeeNumber: "EMP-0042", name: "Asha Rao",
   *   employmentType: "permanent", status: "active", departmentId: "dep-1", ... }],
   *   meta { page: 1, limit: 25, total: 87 }
   */
  router.get(
    "/employees",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.view"),
    asyncHandler(async (req, res) => {
      const result = await listWorkforceEmployees(
        req.auth!,
        req.auth!.organizationId!,
        workforceListSchema.parse(req.query),
      );
      sendSuccess(res, result.items, result.meta);
    }),
  );
  /**
   * GET /login-accounts
   * Example response: [{ id: "user-5", name: "Ravi K", email: "ravi@acme.in", role: "employee",
   *   status: "active", linkedEmployeeId: null }]   (scoped actors only see logins linked inside scope)
   * Used by the employee form's "link login account" dropdown.
   */
  router.get(
    "/login-accounts",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.manage_employees"),
    asyncHandler(async (req, res) =>
      sendSuccess(res, await listWorkforceLoginAccounts(req.auth!, req.auth!.organizationId!)),
    ),
  );
  /**
   * POST /employees/import-team
   * Creates one employee profile per team-member login that has none yet (organisation-wide actors
   * only; a scoped sub_admin gets 403). Example response: { createdCount: 4, skippedCount: 11 }
   */
  router.post(
    "/employees/import-team",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.manage_employees"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await importTeamMembersAsEmployees(req.auth!, req.auth!.organizationId!, requestMeta(req)),
        undefined,
        201,
      ),
    ),
  );
  /**
   * POST /employees
   * Body: employeeCreateSchema, e.g. { employeeNumber: "EMP-0042", firstName: "Asha",
   *   joiningDate: "2026-04-01", employmentType: "permanent", departmentId: "dep-1" }
   * Response (201): the stored employee, e.g. { id: "emp-1", name: "Asha", status: "active", ... }
   */
  router.post(
    "/employees",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.manage_employees"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await createWorkforceEmployee(
          req.auth!,
          req.auth!.organizationId!,
          employeeCreateSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );
  /**
   * PATCH /employees/:id
   * Body: any subset of employee fields, e.g. { status: "terminated" } -> updated employee.
   * 404 if the employee is outside the actor's scope.
   */
  router.patch(
    "/employees/:id",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.manage_employees"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await updateWorkforceEmployee(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          employeeUpdateSchema.parse(req.body),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * POST /employees/import   (multipart/form-data, field "file")
   * Steps: multer reads the workbook into memory (oversize -> 413) -> 422 if no file ->
   * importEmployeesFromWorkbook parses rows and creates employees.
   * All-or-nothing: any row error -> { createdCount: 0, errors: [{ row: 7, message: "..." }] }
   * (still 201); clean workbook -> { createdCount: 12, errors: [] }. Numbers already in the
   * DB -> 409. See employee-import.service.ts for the full walkthrough.
   */
  router.post(
    "/employees/import",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.manage_employees"),
    (req, res, next) =>
      uploadWorkbook.single("file")(req, res, (error) => {
        if (error && "code" in error && error.code === "LIMIT_FILE_SIZE")
          return next(new AppError("VALIDATION_ERROR", "Workbook must be 4 MB or smaller", 413));
        next(error);
      }),
    asyncHandler(async (req, res) => {
      if (!req.file)
        throw new AppError("VALIDATION_ERROR", "Choose an .xlsx workbook to import", 422);
      sendSuccess(
        res,
        await importEmployeesFromWorkbook(
          req.auth!,
          req.auth!.organizationId!,
          req.file.buffer,
          requestMeta(req),
        ),
        undefined,
        201,
      );
    }),
  );
  /**
   * GET /departments -> [{ id: "dep-1", name: "Sales", code: "SAL", status: "active", ... }]
   */
  router.get(
    "/departments",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.view"),
    asyncHandler(async (req, res) =>
      sendSuccess(res, await listDepartments(req.auth!.organizationId!)),
    ),
  );
  /**
   * POST /departments  body { name: "Sales", code: "SAL" } -> created department (201)
   */
  router.post(
    "/departments",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.manage_departments"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await saveDepartment(
          req.auth!,
          req.auth!.organizationId!,
          departmentSchema.parse(req.body),
          undefined,
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );
  /**
   * PATCH /departments/:id  body { name: "Inside Sales" } -> updated department
   */
  router.patch(
    "/departments/:id",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.manage_departments"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await saveDepartment(
          req.auth!,
          req.auth!.organizationId!,
          departmentSchema.parse(req.body),
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * GET /designations -> [{ id: "des-1", name: "Field Technician", status: "active", ... }]
   */
  router.get(
    "/designations",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.view"),
    asyncHandler(async (req, res) =>
      sendSuccess(res, await listDesignations(req.auth!.organizationId!)),
    ),
  );
  /**
   * POST /designations  body { name: "Field Technician" } -> created designation (201)
   */
  router.post(
    "/designations",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.manage_departments"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await saveDesignation(
          req.auth!,
          req.auth!.organizationId!,
          designationSchema.parse(req.body),
          undefined,
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );
  /**
   * PATCH /designations/:id  body { status: "inactive" } -> updated designation
   */
  router.patch(
    "/designations/:id",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.manage_departments"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await saveDesignation(
          req.auth!,
          req.auth!.organizationId!,
          designationSchema.parse(req.body),
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * GET /shifts?section=shifts|assignments|assignment-form   (anything else -> "all")
   * `section` lets the UI load only the lists a tab needs.
   * Example response: { shifts: [{ id: "sh-1", name: "Morning", startTime: "09:00", ... }],
   *   assignments: [{ id: "sa-1", employee: {...}, shift: { _id: "sh-1", name: "Morning" },
   *   effectiveFrom: "2026-12-01" }], ... }
   */
  router.get(
    "/shifts",
    requireRole("org_admin", "sub_admin", "employee"),
    requireActionPermission("workforce.view_shifts"),
    asyncHandler(async (req, res) => {
      const value = req.query.section;
      const section =
        value === "shifts" || value === "assignments" || value === "assignment-form"
          ? value
          : "all";
      sendSuccess(res, await listShifts(req.auth!, req.auth!.organizationId!, section));
    }),
  );
  /**
   * POST /shifts  body shiftSchema, e.g. { name: "Night", shiftType: "night",
   *   startTime: "22:00", endTime: "06:00", effectiveFrom: "2026-12-01" } -> created shift (201)
   */
  router.post(
    "/shifts",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.manage_shifts"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await createShift(
          req.auth!,
          req.auth!.organizationId!,
          shiftSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );
  /**
   * PATCH /shifts/:id  body: full shiftSchema -> updated shift
   */
  router.patch(
    "/shifts/:id",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.manage_shifts"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await updateShift(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          shiftSchema.parse(req.body),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * DELETE /shifts/:id -> { id, deleted: true }; 409 CONFLICT if any assignment still uses it
   */
  router.delete(
    "/shifts/:id",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.manage_shifts"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await deleteShift(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * POST /shift-assignments  body { employeeId: "emp-1", shiftId: "sh-1", effectiveFrom: "2026-12-01" }
   * -> created assignment (201). Employee must be inside the actor's scope.
   */
  router.post(
    "/shift-assignments",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.manage_shifts"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await assignShift(
          req.auth!,
          req.auth!.organizationId!,
          shiftAssignmentSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );

  // Shift swaps
  /**
   * POST /shift-swaps  (requester = the caller's own active employee profile)
   * Body { targetEmployeeId: "emp-9", shiftDate: "2026-12-05", reason: "Doctor appointment" }
   * -> pending swap (201). Swapping with yourself -> 422.
   */
  router.post(
    "/shift-swaps",
    // Own swap requests: self-service for every staff role (the service uses the caller's profile).
    requireRole(...TENANT_ROLES),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await requestShiftSwap(
          req.auth!,
          req.auth!.organizationId!,
          shiftSwapCreateSchema.parse(req.body),
          requestMeta(req),
        ),
        undefined,
        201,
      ),
    ),
  );
  /**
   * GET /shift-swaps/mine -> swaps where the caller is requester or target
   */
  router.get(
    "/shift-swaps/mine",
    // Own swap requests: self-service for every staff role (the service uses the caller's profile).
    requireRole(...TENANT_ROLES),
    asyncHandler(async (req, res) =>
      sendSuccess(res, await listShiftSwaps(req.auth!, req.auth!.organizationId!, true)),
    ),
  );
  /**
   * GET /shift-swaps -> all swap requests in the org (manager view; an `employee` role still only
   * gets their own)
   */
  router.get(
    "/shift-swaps",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.view_shifts"),
    asyncHandler(async (req, res) =>
      sendSuccess(res, await listShiftSwaps(req.auth!, req.auth!.organizationId!, false)),
    ),
  );
  /**
   * PATCH /shift-swaps/:id/review  body { decision: "approved", comment: "OK" }
   * -> updated swap { status: "approved", reviewComment: "OK", ... } (only pending swaps; else 404).
   * This records the decision; it does not itself rewrite shift assignments.
   */
  router.patch(
    "/shift-swaps/:id/review",
    requireRole("org_admin", "sub_admin"),
    requireActionPermission("workforce.manage_shifts"),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await reviewShiftSwap(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          shiftSwapReviewSchema.parse(req.body),
          requestMeta(req),
        ),
      ),
    ),
  );
  /**
   * DELETE /shift-swaps/:id -> requester cancels their own still-pending swap
   */
  router.delete(
    "/shift-swaps/:id",
    // Own swap requests: self-service for every staff role (the service uses the caller's profile).
    requireRole(...TENANT_ROLES),
    asyncHandler(async (req, res) =>
      sendSuccess(
        res,
        await cancelShiftSwap(
          req.auth!,
          req.auth!.organizationId!,
          objectIdSchema.parse(req.params.id),
          requestMeta(req),
        ),
      ),
    ),
  );

  return router;
}
