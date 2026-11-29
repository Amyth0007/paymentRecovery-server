/**
 * ============================================================================
 * PAYROLL MONEY MATH  (pure functions, no I/O)
 * ============================================================================
 *
 * Used by workforce.service.ts while computing a payroll run:
 *   attendance / overtime / salary components  ->  these helpers  ->  payslip lines
 *
 * CONVENTIONS
 *   - All money is an integer in MINOR units (paise / cents): ₹1,234.50 -> 123450.
 *   - Fractions are fixed-point integers:
 *       quantity in thousandths   (1.5 days   -> 1500)
 *       percentage in basis points (12%       -> 1200, 0.75% -> 75)
 *       multiplier in basis points (1.5x      -> 15000)
 *   - Products are computed in BigInt so nothing overflows, then rounded
 *     HALF-UP to the nearest minor unit and returned as a safe JS number.
 *   - Any negative / non-integer input throws RangeError (a programming error,
 *     not a user error — inputs are validated upstream).
 * ============================================================================
 */

/** numerator / denominator, rounded half-up. Example: roundedRatio(2500n, 1000n) -> 3 (2.5 -> 3). */
function roundedRatio(numerator: bigint, denominator: bigint): number {
  const result = (numerator + denominator / 2n) / denominator;
  if (result > BigInt(Number.MAX_SAFE_INTEGER))
    throw new RangeError("Calculated amount exceeds the safe integer range");
  return Number(result);
}

/**
 * quantity x daily rate.
 * Example: 1.5 days (1500) x ₹800/day (80000) -> 120000 (₹1,200.00)
 */
export function calculateDailyAmountMinor(quantityThousandths: number, rateMinor: number): number {
  if (
    !Number.isSafeInteger(quantityThousandths) ||
    quantityThousandths < 0 ||
    !Number.isSafeInteger(rateMinor) ||
    rateMinor < 0
  )
    throw new RangeError("Quantity and rate must be nonnegative safe integers");
  return roundedRatio(BigInt(quantityThousandths) * BigInt(rateMinor), 1000n);
}

/**
 * Percentage of a base amount (used for PF, ESI and other statutory/percentage components).
 * Example: 12% PF (1200 bp) of ₹15,000 basic (1500000) -> 180000 (₹1,800.00)
 * Example: 0.75% ESI (75 bp) of ₹20,999 gross (2099900) -> 15749 (₹157.49, 157.4925 rounded)
 */
export function calculatePercentageMinor(basisMinor: number, rateBasisPoints: number): number {
  if (
    !Number.isSafeInteger(basisMinor) ||
    basisMinor < 0 ||
    !Number.isSafeInteger(rateBasisPoints) ||
    rateBasisPoints < 0
  )
    throw new RangeError("Basis and rate must be nonnegative safe integers");
  return roundedRatio(BigInt(basisMinor) * BigInt(rateBasisPoints), 10000n);
}

/**
 * minutes / 60 x hourly rate x multiplier. Denominator 600000 = 60 min x 10000 bp.
 * Example: 90 min at ₹200/h (20000) x 1.5 (15000 bp)
 *   -> 90 * 20000 * 15000 / 600000 = 45000 (₹450.00)
 */
export function calculateOvertimeAmountMinor(
  minutes: number,
  hourlyRateMinor: number,
  multiplierBasisPoints: number,
): number {
  if (
    ![minutes, hourlyRateMinor, multiplierBasisPoints].every(Number.isSafeInteger) ||
    minutes < 0 ||
    hourlyRateMinor < 0 ||
    multiplierBasisPoints < 0
  )
    throw new RangeError("Overtime inputs must be nonnegative safe integers");
  return roundedRatio(
    BigInt(minutes) * BigInt(hourlyRateMinor) * BigInt(multiplierBasisPoints),
    600000n,
  );
}

/**
 * amount x part / total (e.g. monthly salary for days actually employed).
 * Example: ₹30,000 (3000000) for 20 of 30 days -> 2000000 (₹20,000.00)
 */
export function calculateProRataMinor(
  amountMinor: number,
  partUnits: number,
  totalUnits: number,
): number {
  if (
    ![amountMinor, partUnits, totalUnits].every(Number.isSafeInteger) ||
    amountMinor < 0 ||
    partUnits < 0 ||
    totalUnits <= 0
  )
    throw new RangeError("Proration inputs must be safe integers and total units must be positive");
  return roundedRatio(BigInt(amountMinor) * BigInt(partUnits), BigInt(totalUnits));
}

/**
 * Base pay for attendance-paid staff (daily / shift / hourly workers).
 *   hourly        -> rate x workedMinutes / 60
 *   daily | shift -> rate x attendedDays
 * Example: ("daily",  80000, 22, 0)    -> 1760000  (22 days x ₹800)
 * Example: ("hourly", 15000, 0, 2430)  -> 607500   (40.5 h x ₹150)
 */
export function calculateAttendanceBaseMinor(
  payBasis: "daily" | "shift" | "hourly",
  rateMinor: number,
  attendedDays: number,
  workedMinutes: number,
): number {
  if (
    ![attendedDays, workedMinutes].every(Number.isSafeInteger) ||
    attendedDays < 0 ||
    workedMinutes < 0
  )
    throw new RangeError("Attendance quantities must be nonnegative safe integers");
  if (payBasis === "hourly") return calculateProRataMinor(rateMinor, workedMinutes, 60);
  return calculateDailyAmountMinor(attendedDays * 1000, rateMinor);
}
