/**
 * ============================================================================
 * ATTENDANCE REQUEST VALIDATION  (Zod schemas)
 * ============================================================================
 *
 * FLOW
 *   HTTP body / query ──► attendance.routes.ts  `xxxSchema.parse(req.body)`
 *                          ├─ valid   -> typed object passed to attendance.service.ts
 *                          └─ invalid -> ZodError -> error middleware -> 400 VALIDATION_ERROR
 *
 * Formats used below
 *   date  "YYYY-MM-DD"   e.g. "2026-11-29"  (a workday in the org's time zone)
 *   time  "HH:MM" 24h    e.g. "09:30"
 *   ISO   datetime WITH offset, e.g. "2026-11-29T09:05:00+05:30" or "...Z"
 * ============================================================================
 */
import { z } from "zod";
import { objectIdSchema } from "../../common/validators/schemas.js";

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const timeSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);

/**
 * POST/PATCH /attendance/locations body.
 * EXAMPLE { name: "Pune HQ", address: "Baner, Pune", latitude: 18.559, longitude: 73.7868,
 *           geofenceRadiusM: 150, status: "active" }
 */
export const officeLocationSchema = z.object({
  name: z.string().trim().min(1).max(100),
  address: z.string().trim().min(1).max(400),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  geofenceRadiusM: z.number().int().min(20).max(5000),
  status: z.enum(["active", "inactive"]).default("active"),
});

/**
 * PATCH /attendance/policy body (whole policy is replaced).
 * EXAMPLE { expectedCheckIn: "09:00", expectedCheckOut: "18:00", gracePeriodMinutes: 10,
 *           halfDayHours: 4, gpsAccuracyThresholdM: 50, locationVerificationRequired: true,
 *           weeklyHolidays: [0], correctionRequestsEnabled: true }   // 0 = Sunday
 */
export const attendancePolicySchema = z.object({
  expectedCheckIn: timeSchema,
  expectedCheckOut: timeSchema,
  gracePeriodMinutes: z.number().int().min(0).max(240),
  halfDayHours: z.number().min(1).max(12),
  gpsAccuracyThresholdM: z.number().int().min(5).max(500),
  locationVerificationRequired: z.boolean(),
  weeklyHolidays: z.array(z.number().int().min(0).max(6)).max(7),
  correctionRequestsEnabled: z.boolean(),
});

/**
 * Self check-in / check-out body. The selfie must already be uploaded (purpose
 * "attendance_photo") and its file-asset id sent here. Location is all-or-nothing.
 * EXAMPLE { latitude: 18.5591, longitude: 73.7869, gpsAccuracyM: 12, photoAssetId: "<uuid>" }
 * EXAMPLE (no GPS, only allowed when the policy does not require location)
 *         { photoAssetId: "<uuid>" }
 */
export const attendancePunchSchema = z
  .object({
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
    gpsAccuracyM: z.number().finite().positive().max(10000).optional(),
    photoAssetId: objectIdSchema,
  })
  .refine(
    (value) =>
      [value.latitude, value.longitude, value.gpsAccuracyM].every((part) => part === undefined) ||
      [value.latitude, value.longitude, value.gpsAccuracyM].every((part) => part !== undefined),
    "Provide all location values or none",
  );

/**
 * GET /attendance/records query string.
 * EXAMPLE ?from=2026-11-01&to=2026-11-30&status=present&page=1&limit=30
 */
export const attendanceListQuerySchema = z.object({
  from: dateSchema.optional(),
  to: dateSchema.optional(),
  employeeId: objectIdSchema.optional(),
  officeLocationId: objectIdSchema.optional(),
  status: z.enum(["checked_in", "completed", "present", "half_day", "absent", "leave"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

/**
 * PUT /attendance/admin/adjustments body (admin sets a day's attendance by hand).
 * `employeeId` may be a users.id OR a workforce_employees.id (staff without a login).
 * EXAMPLE { employeeId: "<uuid>", attendanceDate: "2026-11-28", status: "present",
 *           checkInAt: "2026-11-28T09:02:00+05:30", checkOutAt: "2026-11-28T18:10:00+05:30",
 *           reason: "Biometric device offline" }
 */
export const attendanceAdjustmentSchema = z
  .object({
    employeeId: objectIdSchema,
    attendanceDate: dateSchema,
    status: z.enum(["present", "half_day", "absent", "leave"]),
    checkInAt: z.iso.datetime({ offset: true }).optional(),
    checkOutAt: z.iso.datetime({ offset: true }).optional(),
    reason: z.string().trim().min(3).max(1000),
    photoAssetId: objectIdSchema.optional(),
  })
  .refine((value) => value.status !== "present" || Boolean(value.checkInAt), {
    message: "A check-in time is required for present attendance",
    path: ["checkInAt"],
  });

/**
 * POST /attendance/guard-punch body (a guard punches someone else in/out).
 * EXAMPLE { employeeId: "<uuid>", action: "check_in", officeLocationId: "<uuid>",
 *           latitude: 18.76, longitude: 73.86, gpsAccuracyM: 9, photoAssetId: "<uuid>" }
 */
export const guardPunchSchema = attendancePunchSchema.extend({
  employeeId: objectIdSchema,
  action: z.enum(["check_in", "check_out"]),
  officeLocationId: objectIdSchema.optional(),
});

/**
 * POST /attendance/corrections body (employee asks to fix their own record).
 * EXAMPLE { attendanceRecordId: "<uuid>", requestedCheckOutAt: "2026-11-28T18:05:00+05:30",
 *           reason: "Forgot to check out" }
 */
export const correctionCreateSchema = z
  .object({
    attendanceRecordId: objectIdSchema,
    requestedCheckInAt: z.iso.datetime({ offset: true }).optional(),
    requestedCheckOutAt: z.iso.datetime({ offset: true }).optional(),
    reason: z.string().trim().min(3).max(1000),
    evidenceFileAssetId: objectIdSchema.optional(),
  })
  .refine(
    (value) => Boolean(value.requestedCheckInAt || value.requestedCheckOutAt),
    "Enter a corrected check-in time, check-out time, or both",
  );

/**
 * PATCH /attendance/corrections/:id/review body.
 * EXAMPLE { decision: "approved", comment: "Verified with CCTV" }
 */
export const correctionReviewSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  comment: z.string().trim().max(1000).default(""),
});

/**
 * GET /attendance/corrections and /corrections/mine query string.
 * EXAMPLE ?status=pending&page=1&limit=30
 */
export const correctionListQuerySchema = z.object({
  status: z.enum(["pending", "approved", "rejected"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
