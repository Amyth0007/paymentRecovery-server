/**
 * ============================================================================
 * WORKFORCE REQUEST SCHEMAS  (Zod)  —  the shape of every request body/query
 * ============================================================================
 *
 * FLOW
 *   HTTP body/query ─► *.routes.ts calls `xxxSchema.parse(req.body)` ─► typed
 *   input passed to *.service.ts. A failed parse throws ZodError, which the
 *   global error handler turns into 422 VALIDATION_ERROR.
 *
 * CONVENTIONS
 *   - Dates are plain "YYYY-MM-DD" strings (no time zone): "2026-11-01".
 *   - Times are "HH:mm" 24h strings: "09:30".
 *   - Money is an integer in MINOR units (paise/cents): ₹1,500.00 -> 150000.
 *   - Percentages / multipliers are basis points: 12% -> 1200, 1.5x -> 15000.
 *   - Ids are validated by `objectIdSchema` (shared validator).
 * ============================================================================
 */
import { z } from "zod";
import { objectIdSchema } from "../../common/validators/schemas.js";

/** "YYYY-MM-DD" calendar day, e.g. "2026-11-29". Only the format is checked here. */
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/* -------------------------------------------------------------------------- */
/* Employees, departments, designations                                       */
/* -------------------------------------------------------------------------- */

/**
 * POST /api/v1/workforce/employees body.
 * Example:
 *   { employeeNumber: "EMP-0042", firstName: "Asha", lastName: "Rao",
 *     email: "Asha.Rao@acme.in" (-> stored lower-cased), joiningDate: "2026-04-01",
 *     employmentType: "permanent", departmentId: "dep-1", workLocationId: "loc-1",
 *     userId: null }   // userId links an existing login account (optional)
 *   email "" is allowed and means "no email".
 */
export const employeeCreateSchema = z.object({
  userId: objectIdSchema.nullable().optional(),
  employeeNumber: z.string().trim().min(1).max(40),
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().max(100).optional(),
  email: z.email().trim().toLowerCase().optional().or(z.literal("")),
  phone: z.string().trim().max(40).optional(),
  dateOfBirth: daySchema.nullable().optional(),
  joiningDate: daySchema,
  employmentType: z.enum([
    "permanent",
    "contract",
    "temporary",
    "daily_wage",
    "hourly",
    "part_time",
    "intern",
    "freelance",
  ]),
  status: z.enum(["active", "inactive", "on_leave", "terminated"]).optional(),
  departmentId: objectIdSchema.nullable().optional(),
  designationId: objectIdSchema.nullable().optional(),
  reportingManagerId: objectIdSchema.nullable().optional(),
  workLocationId: objectIdSchema.nullable().optional(),
  notes: z.string().trim().max(2000).optional(),
});
/** PATCH /employees/:id body: any subset of the create fields, but at least one. Example: { status: "on_leave" } */
export const employeeUpdateSchema = employeeCreateSchema
  .partial()
  .refine((value) => Object.keys(value).length > 0, "No changes were provided");
/** GET /employees query string. Example: ?page=2&limit=25&search=asha&status=active -> { page: 2, limit: 25, search: "asha", status: "active" } */
export const workforceListSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  search: z.string().trim().max(100).optional(),
  status: z.enum(["active", "inactive", "on_leave", "terminated"]).optional(),
  departmentId: objectIdSchema.optional(),
  employmentType: z
    .enum([
      "permanent",
      "contract",
      "temporary",
      "daily_wage",
      "hourly",
      "part_time",
      "intern",
      "freelance",
    ])
    .optional(),
});
/** Department create/update. Example: { name: "Sales", code: "SAL", managerEmployeeId: "emp-7" } */
export const departmentSchema = z.object({
  name: z.string().trim().min(1).max(100),
  code: z.string().trim().max(20).optional(),
  managerEmployeeId: objectIdSchema.nullable().optional(),
  status: z.enum(["active", "inactive"]).optional(),
});
/** Designation (job title) create/update. Example: { name: "Field Technician", description: "On-site repairs" } */
export const designationSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).optional(),
  status: z.enum(["active", "inactive"]).optional(),
});
/* -------------------------------------------------------------------------- */
/* Shifts                                                                     */
/* -------------------------------------------------------------------------- */

/** "HH:mm" 24-hour time, "00:00".."23:59". */
const timeSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
/**
 * Shift template. A night shift may end "before" it starts (22:00 -> 06:00).
 * Example:
 *   { name: "Morning", shiftType: "fixed", startTime: "09:00", endTime: "18:00",
 *     breaks: [{ name: "Lunch", startTime: "13:00", endTime: "13:30", paid: false }],
 *     weeklyOffs: [0] (0 = Sunday .. 6 = Saturday), effectiveFrom: "2026-11-01" }
 */
export const shiftSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    shiftType: z.enum(["fixed", "rotational", "night", "flexible", "split"]),
    startTime: timeSchema,
    endTime: timeSchema,
    flexibleWindowMinutes: z.number().int().min(0).max(720).default(0),
    breaks: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(60),
          startTime: timeSchema,
          endTime: timeSchema,
          paid: z.boolean().default(false),
        }),
      )
      .max(12)
      .default([]),
    weeklyOffs: z.array(z.number().int().min(0).max(6)).max(7).default([]),
    effectiveFrom: daySchema,
    effectiveTo: daySchema.nullable().optional(),
    status: z.enum(["active", "inactive"]).default("active"),
  })
  .refine((value) => !value.effectiveTo || value.effectiveTo >= value.effectiveFrom, {
    message: "Effective end date must be on or after the start date",
    path: ["effectiveTo"],
  });
/** Assign a shift to an employee for a date range. Example: { employeeId: "emp-1", shiftId: "sh-1", effectiveFrom: "2026-12-01", effectiveTo: null } */
export const shiftAssignmentSchema = z
  .object({
    employeeId: objectIdSchema,
    shiftId: objectIdSchema,
    effectiveFrom: daySchema,
    effectiveTo: daySchema.nullable().optional(),
  })
  .refine((value) => !value.effectiveTo || value.effectiveTo >= value.effectiveFrom, {
    message: "Assignment end date must be on or after the start date",
    path: ["effectiveTo"],
  });
/** Ask to swap one day's shift with a colleague. Example: { targetEmployeeId: "emp-9", shiftDate: "2026-12-05", reason: "Doctor appointment" } */
export const shiftSwapCreateSchema = z.object({
  targetEmployeeId: objectIdSchema,
  shiftDate: daySchema,
  reason: z.string().trim().min(3).max(500),
});
/** Manager decision on a swap. Example: { decision: "approved", comment: "OK" } */
export const shiftSwapReviewSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  comment: z.string().trim().max(500).optional(),
});
/* -------------------------------------------------------------------------- */
/* Pay components, structures and compensation                                */
/* -------------------------------------------------------------------------- */

/**
 * A salary component (one payslip line). `code` is upper-cased.
 * Example fixed earning:
 *   { code: "hra", -> "HRA", name: "House Rent", kind: "earning", calculation: "fixed",
 *     amountMinor: 500000, effectiveFrom: "2026-04-01" }
 * Example percentage deduction (12% of BASIC):
 *   { code: "PF_EE", name: "PF (employee)", kind: "deduction", calculation: "percentage",
 *     rateBasisPoints: 1200, basisComponentCode: "BASIC", effectiveFrom: "2026-04-01" }
 */
export const componentSchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(2)
      .max(30)
      .regex(/^[A-Za-z0-9_-]+$/)
      .transform((value) => value.toUpperCase()),
    name: z.string().trim().min(1).max(100),
    kind: z.enum(["earning", "deduction", "employer_contribution"]),
    calculation: z.enum(["fixed", "percentage"]),
    amountMinor: z.number().int().min(0).default(0),
    rateBasisPoints: z.number().int().min(0).max(100000).default(0),
    basisComponentCode: z.string().trim().max(30).default(""),
    effectiveFrom: daySchema,
    effectiveTo: daySchema.nullable().optional(),
    status: z.enum(["active", "inactive"]).default("active"),
  })
  .refine((value) => value.calculation !== "percentage" || Boolean(value.basisComponentCode), {
    message: "Percentage components need a basis component code",
    path: ["basisComponentCode"],
  });
/**
 * Pay structure = base rate + a list of components, applied to employees via compensation.
 * baseRateMinor meaning depends on payBasis: monthly salary, per day, per hour, per shift...
 * Example: { name: "Technician L1", mode: "professional", payBasis: "daily",
 *            baseRateMinor: 80000, componentIds: ["cmp-hra", "cmp-pf"], effectiveFrom: "2026-04-01" }
 */
export const payStructureSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    mode: z.enum(["simple", "professional"]),
    payBasis: z.enum(["monthly", "daily", "hourly", "shift", "piece"]),
    baseRateMinor: z.number().int().min(0),
    componentIds: z.array(objectIdSchema).max(50).default([]),
    effectiveFrom: daySchema,
    effectiveTo: daySchema.nullable().optional(),
    status: z.enum(["active", "inactive"]).default("active"),
  })
  .refine((value) => !value.effectiveTo || value.effectiveTo >= value.effectiveFrom, {
    message: "Effective end date must be on or after the start date",
    path: ["effectiveTo"],
  });
/** Link an employee to a pay structure for a date range. Example: { employeeId: "emp-1", structureId: "ps-1", effectiveFrom: "2026-04-01" } */
export const compensationAssignmentSchema = z
  .object({
    employeeId: objectIdSchema,
    structureId: objectIdSchema,
    effectiveFrom: daySchema,
    effectiveTo: daySchema.nullable().optional(),
  })
  .refine((value) => !value.effectiveTo || value.effectiveTo >= value.effectiveFrom, {
    message: "Assignment end date must be on or after the start date",
    path: ["effectiveTo"],
  });
/**
 * Ad-hoc daily earning (task, piece rate, bonus...). Amount = quantity x rate.
 * Example: 1.5 units at ₹400 -> { employeeId: "emp-1", earningDate: "2026-11-10",
 *   source: "piece_rate", description: "Panels fitted", quantityThousandths: 1500, rateMinor: 40000 }
 *   (amount computed later = 60000 = ₹600)
 */
export const dailyEarningCreateSchema = z.object({
  employeeId: objectIdSchema,
  earningDate: daySchema,
  source: z.enum(["attendance", "overtime", "task", "piece_rate", "bonus", "manual", "adjustment"]),
  description: z.string().trim().min(1).max(300),
  quantityThousandths: z.number().int().positive().max(100000000),
  rateMinor: z.number().int().nonnegative().max(1000000000),
});
/** Approve/reject a pending daily earning. Example: { decision: "approved" } */
export const dailyEarningReviewSchema = z.object({ decision: z.enum(["approved", "rejected"]) });
/* -------------------------------------------------------------------------- */
/* Overtime                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * How overtime minutes become money.
 *   multiplier   -> employee hourly rate x multiplierBasisPoints (15000 = 1.5x)
 *   fixed_hourly -> hourlyRateMinor per hour
 * minimumMinutes: below this nothing is paid; roundingMinutes: minutes are rounded to this step;
 * maximumMinutesPerDay: cap per day.
 * Example: { name: "Standard OT", calculation: "multiplier", multiplierBasisPoints: 15000,
 *            minimumMinutes: 30, roundingMinutes: 15, maximumMinutesPerDay: 240,
 *            effectiveFrom: "2026-04-01" }
 */
export const overtimePolicySchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    calculation: z.enum(["multiplier", "fixed_hourly"]),
    multiplierBasisPoints: z.number().int().min(10000).max(100000).default(15000),
    hourlyRateMinor: z.number().int().min(0).default(0),
    minimumMinutes: z.number().int().min(1).max(1440).default(1),
    roundingMinutes: z
      .union([
        z.literal(1),
        z.literal(5),
        z.literal(10),
        z.literal(15),
        z.literal(30),
        z.literal(60),
      ])
      .default(1),
    maximumMinutesPerDay: z.number().int().min(1).max(1440).default(240),
    effectiveFrom: daySchema,
    effectiveTo: daySchema.nullable().optional(),
    status: z.enum(["active", "inactive"]).default("active"),
  })
  .refine((value) => !value.effectiveTo || value.effectiveTo >= value.effectiveFrom, {
    message: "Effective end date must be on or after the start date",
    path: ["effectiveTo"],
  });
/** Record overtime worked. Example: { employeeId: "emp-1", workDate: "2026-11-12", policyId: "ot-1", actualMinutes: 95, reason: "Stock audit" } */
export const overtimeCreateSchema = z.object({
  employeeId: objectIdSchema,
  workDate: daySchema,
  policyId: objectIdSchema,
  actualMinutes: z.number().int().min(0).max(1440),
  reason: z.string().trim().min(3).max(500),
});
/** Self-service overtime request: the employee is always the caller, so no employeeId is accepted. */
export const ownOvertimeCreateSchema = overtimeCreateSchema.omit({ employeeId: true });
/* -------------------------------------------------------------------------- */
/* Payroll runs                                                               */
/* -------------------------------------------------------------------------- */

/** Create a payroll run for a period. Example: { name: "Nov 2026", periodStart: "2026-11-01", periodEnd: "2026-11-30" } */
export const payrollPeriodSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    periodStart: daySchema,
    periodEnd: daySchema,
  })
  .refine((value) => value.periodEnd >= value.periodStart, {
    message: "Period end must be on or after period start",
    path: ["periodEnd"],
  });
/** Record a (partial) payout to one employee of a finalized run. Example: { employeeId: "emp-1", amountMinor: 2950000, reference: "NEFT-88231" } */
export const payrollPaymentSchema = z.object({
  employeeId: objectIdSchema,
  amountMinor: z.number().int().positive(),
  reference: z.string().trim().max(200).optional(),
});
/**
 * Correct a finalized run with signed deltas (max one adjustment per employee, each must change
 * at least one total).
 * Example: { reason: "Missed night allowance",
 *            adjustments: [{ employeeId: "emp-1", grossDeltaMinor: 120000, deductionsDeltaMinor: 0 }] }
 */
export const payrollRevisionSchema = z
  .object({
    reason: z.string().trim().min(3).max(500),
    adjustments: z
      .array(
        z
          .object({
            employeeId: objectIdSchema,
            grossDeltaMinor: z
              .number()
              .int()
              .min(-Number.MAX_SAFE_INTEGER)
              .max(Number.MAX_SAFE_INTEGER)
              .default(0),
            deductionsDeltaMinor: z
              .number()
              .int()
              .min(-Number.MAX_SAFE_INTEGER)
              .max(Number.MAX_SAFE_INTEGER)
              .default(0),
            employerContributionsDeltaMinor: z
              .number()
              .int()
              .min(-Number.MAX_SAFE_INTEGER)
              .max(Number.MAX_SAFE_INTEGER)
              .default(0),
          })
          .refine(
            (item) =>
              item.grossDeltaMinor !== 0 ||
              item.deductionsDeltaMinor !== 0 ||
              item.employerContributionsDeltaMinor !== 0,
            "Each adjustment must change at least one total",
          ),
      )
      .min(1)
      .max(200),
  })
  .refine(
    (value) =>
      new Set(value.adjustments.map((item) => item.employeeId)).size === value.adjustments.length,
    { message: "Only one adjustment per employee is allowed in a payroll revision" },
  );
/* -------------------------------------------------------------------------- */
/* Leave                                                                      */
/* -------------------------------------------------------------------------- */

/** Leave type. Example: { code: "cl" -> "CL", name: "Casual Leave", paid: true, annualEntitlementDays: 12 } */
export const leaveTypeSchema = z.object({
  code: z
    .string()
    .trim()
    .min(2)
    .max(20)
    .transform((value) => value.toUpperCase()),
  name: z.string().trim().min(1).max(100),
  paid: z.boolean().default(true),
  annualEntitlementDays: z.number().min(0).max(366),
  status: z.enum(["active", "inactive"]).default("active"),
});
/** Employee leave request; days in half-day steps. Example: { leaveTypeId: "lt-cl", startDate: "2026-12-01", endDate: "2026-12-02", days: 1.5, reason: "Family function" } */
export const leaveRequestSchema = z
  .object({
    leaveTypeId: objectIdSchema,
    startDate: daySchema,
    endDate: daySchema,
    days: z.number().min(0.5).max(366).multipleOf(0.5),
    reason: z.string().trim().min(3).max(500),
  })
  .refine((value) => value.endDate >= value.startDate, {
    message: "Leave end date must be on or after the start date",
    path: ["endDate"],
  });
/** Manager decision on a leave request. Example: { decision: "rejected", comment: "Year-end freeze" } */
export const leaveReviewSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  comment: z.string().trim().max(500).optional(),
});
/* -------------------------------------------------------------------------- */
/* Compliance rule sets                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Org-drafted statutory rule (needs platform legal review before activation).
 * "state" jurisdiction needs a regionCode; parameter codes must be unique; at least one source.
 * Example (Provident Fund):
 *   { name: "EPF 2026", jurisdiction: "central", industry: "Manufacturing",
 *     employeeCategory: "All", ruleCode: "provident_fund",
 *     parameters: [{ code: "employee_rate", value: 12, unit: "percent" },
 *                  { code: "wage_ceiling", value: 15000, unit: "INR/month" }],
 *     sources: [{ title: "EPF Act", url: "https://www.epfindia.gov.in/" }],
 *     effectiveFrom: "2026-04-01" }
 */
export const complianceRuleSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    jurisdiction: z.enum(["central", "state"]),
    regionCode: z.string().trim().max(10).default(""),
    industry: z.string().trim().min(1).max(100),
    employeeCategory: z.string().trim().min(1).max(100),
    ruleCode: z.enum([
      "minimum_wage",
      "working_hours",
      "overtime",
      "provident_fund",
      "employee_insurance",
      "professional_tax",
      "income_tax",
      "bonus",
      "gratuity",
      "leave_encashment",
    ]),
    parameters: z
      .array(
        z.object({
          code: z.string().trim().min(1).max(60),
          value: z.number().finite(),
          unit: z.string().trim().min(1).max(40),
        }),
      )
      .max(50),
    sources: z
      .array(
        z.object({
          title: z.string().trim().min(1).max(200),
          url: z.url(),
          publishedOn: daySchema.nullable().optional(),
        }),
      )
      .min(1)
      .max(10),
    effectiveFrom: daySchema,
    effectiveTo: daySchema.nullable().optional(),
  })
  .refine((value) => value.jurisdiction !== "state" || value.regionCode.length > 0, {
    message: "State jurisdiction requires a region code",
    path: ["regionCode"],
  })
  .refine((value) => !value.effectiveTo || value.effectiveTo >= value.effectiveFrom, {
    message: "Effective end date must be on or after start date",
    path: ["effectiveTo"],
  })
  .refine(
    (value) =>
      new Set(value.parameters.map((parameter) => parameter.code)).size === value.parameters.length,
    { message: "Parameter codes must be unique", path: ["parameters"] },
  );
/** Platform review decision. Example: { decision: "validated", legalReviewReference: "LEGAL-2026-114" } */
export const complianceReviewSchema = z.object({
  decision: z.enum(["validated", "rejected"]),
  legalReviewReference: z.string().trim().min(5).max(300),
});
