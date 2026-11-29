/**
 * ============================================================================
 * GEOFENCE MATH  (pure functions, no DB)
 * ============================================================================
 *
 * Decides whether a phone's GPS fix is "inside" an office's circular geofence.
 *
 * WHERE IT IS USED
 *   POST /api/v1/attendance/check-in | check-out | guard-punch
 *     └─► attendance.service.ts validatePunch()
 *           ├─► haversineMeters(phone, office)       -> distance in metres
 *           └─► evaluateGeofence(distance, accuracy) -> "inside" | ... | "low_accuracy"
 *
 * The GPS accuracy reported by the browser is treated as an uncertainty circle
 * around the fix. A punch only counts as "inside" when that WHOLE circle fits
 * inside the office radius.
 * ============================================================================
 */

/** Outcome of a geofence check. Anything other than "inside" is rejected by validatePunch(). */
export type GeofenceResult = "inside" | "outside" | "ambiguous" | "low_accuracy";

/**
 * Great-circle distance between two lat/lng points (haversine formula, Earth radius 6,371 km).
 *
 * EXAMPLE
 *   haversineMeters(18.5590, 73.7868, 18.5599, 73.7868)  // ≈ 100 (metres, 0.0009° of latitude)
 */
export function haversineMeters(latA: number, lonA: number, latB: number, lonB: number): number {
  const radians = (value: number) => (value * Math.PI) / 180;
  const dLat = radians(latB - latA);
  const dLon = radians(lonB - lonA);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(latA)) * Math.cos(radians(latB)) * Math.sin(dLon / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Classifies a GPS fix against an office geofence. Checks run in this order:
 *   1. accuracy worse than the org's threshold     -> "low_accuracy"
 *   2. even the NEAREST edge of the uncertainty circle is outside the radius -> "outside"
 *   3. the FARTHEST edge pokes outside the radius  -> "ambiguous" (straddles the boundary)
 *   4. otherwise the whole circle is inside        -> "inside"
 *
 * EXAMPLES (radius 150 m, accuracy threshold 50 m)
 *   evaluateGeofence(100, 20, 150, 50)  // "inside"        (100 + 20 = 120 <= 150)
 *   evaluateGeofence(140, 20, 150, 50)  // "ambiguous"     (140 + 20 = 160 >  150, 140 - 20 <= 150)
 *   evaluateGeofence(400, 20, 150, 50)  // "outside"       (400 - 20 = 380 >  150)
 *   evaluateGeofence(10,  80, 150, 50)  // "low_accuracy"  (80 > 50)
 */
export function evaluateGeofence(
  distanceM: number,
  accuracyM: number,
  radiusM: number,
  accuracyThresholdM: number,
): GeofenceResult {
  if (accuracyM > accuracyThresholdM) return "low_accuracy";
  if (distanceM - accuracyM > radiusM) return "outside";
  if (distanceM + accuracyM > radiusM) return "ambiguous";
  return "inside";
}
