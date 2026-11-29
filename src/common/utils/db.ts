/**
 * ============================================================================
 * DATABASE HELPERS  —  small utilities shared by every *.service.ts
 * ============================================================================
 * Shared helpers for the PostgreSQL (Drizzle) data layer.
 * See docs/POSTGRES_CONVENTIONS.md for when to use each one.
 * ============================================================================
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Replacement for mongoose `Types.ObjectId.isValid`. Used before querying so a
 * bad id returns "not found" instead of a Postgres "invalid uuid" error (500).
 *
 * Example:
 *   isUuid("3f2a1c9e-7b1d-4c3a-9a8e-0b6c2d1e4f50") // true
 *   isUuid("123")                                  // false
 */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/**
 * Finds the 5-character SQLSTATE code (e.g. "23505") on a driver error.
 * Drizzle wraps driver errors, so we walk up to 5 levels of `cause`.
 */
function pgErrorCode(error: unknown): string | undefined {
  // Drizzle wraps driver errors in DrizzleQueryError with the original error in `cause`.
  for (
    let current: any = error, depth = 0;
    current && depth < 5;
    current = current.cause, depth += 1
  ) {
    if (typeof current.code === "string" && /^[0-9A-Z]{5}$/.test(current.code)) return current.code;
  }
  return undefined;
}

/**
 * True for a unique-constraint violation (Postgres 23505; replaces Mongo duplicate key 11000).
 *
 * Example:
 *   try { await db.insert(customers).values(dup) }
 *   catch (e) { if (isDuplicateKey(e)) throw new AppError("CONFLICT", "Already exists", 409) }
 */
export function isDuplicateKey(error: unknown): boolean {
  return pgErrorCode(error) === "23505";
}

/** True for a foreign-key violation (Postgres 23503), e.g. deleting a row still referenced elsewhere. */
export function isForeignKeyViolation(error: unknown): boolean {
  return pgErrorCode(error) === "23503";
}

/**
 * Escapes `%`, `_` and `\` for use inside ILIKE patterns (replaces Mongo `$regex` searches).
 *
 * Example:
 *   ilike(customers.displayName, `%${escapeLike("50%_off")}%`)  // matches the literal "50%_off"
 *   escapeLike("50%_off") // "50\\%\\_off"
 */
export function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (match) => `\\${match}`);
}

/**
 * Adds a Mongo-style `_id` alias next to `id` for API responses that used to return raw Mongoose
 * documents, so the client keeps working unchanged.
 *
 * Example:
 *   withMongoId({ id: "3f2a…", name: "Main gate" })
 *   // { _id: "3f2a…", id: "3f2a…", name: "Main gate" }
 */
export function withMongoId<T extends { id: string }>(row: T): T & { _id: string } {
  return { _id: row.id, ...row };
}

/**
 * First row of a `.returning()` / select result, or null.
 *
 * Example:
 *   first(await db.update(t).set(v).where(w).returning()) // row | null
 */
export function first<T>(rows: T[]): T | null {
  return rows[0] ?? null;
}
