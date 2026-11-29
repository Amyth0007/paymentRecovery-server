/**
 * ============================================================================
 * DATABASE CONNECTION  —  the shared Drizzle `db` handle (postgres.js driver)
 * ============================================================================
 *
 * STARTUP FLOW (called once from server.ts)
 *   connectDatabase(options)
 *     1. Run pending SQL migrations from ./drizzle on ONE short-lived connection
 *        (direct URL, Supabase port 5432) — skipped when RUN_MIGRATIONS=false.
 *     2. Open the pooled client (DATABASE_URL, Supabase transaction pooler 6543).
 *     3. `select 1` to prove connectivity, then mark healthy (GET /api/v1/health).
 *
 * USE IN SERVICES
 *   import { db, type DbOrTx } from "../../database/connection.js";
 *   const rows = await db.select().from(customers).where(eq(customers.organizationId, orgId));
 *   await db.transaction(async (tx) => { await tx.insert(...); await tx.update(...); });
 *
 * `casing: "snake_case"` maps TS names (organizationId) to columns (organization_id).
 * ============================================================================
 */
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type Sql } from "postgres";
import { fileURLToPath } from "node:url";
import * as schema from "./schema.js";

export type Database = PostgresJsDatabase<typeof schema>;
/** A transaction handle; accepts the same query API as `db`. */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
/** Use in helpers that should work both inside and outside a transaction. */
export type DbOrTx = Database | Transaction;

export type DatabaseOptions = {
  /** Pooled connection string. On Supabase use the transaction pooler (port 6543). */
  url: string;
  /** Direct/session connection used only for migrations (Supabase port 5432). Falls back to `url`. */
  migrationUrl?: string;
  /** Max connections this process opens to the pooler. */
  poolMax?: number;
  /** Seconds before an idle pooled connection is closed. */
  idleTimeoutSeconds?: number;
  ssl?: boolean;
  /** Apply pending SQL migrations from ./drizzle at startup (default true). */
  runMigrations?: boolean;
};

// Module-level singletons, filled by connectDatabase() and cleared by disconnectDatabase().
let client: Sql | null = null;
let instance: Database | null = null;
let healthy = false;

/** Creates a postgres.js client with `max` connections. SSL is off for localhost, required otherwise. */
function createClient(url: string, options: DatabaseOptions, max: number) {
  return postgres(url, {
    max,
    idle_timeout: options.idleTimeoutSeconds ?? 20,
    connect_timeout: 10,
    max_lifetime: 60 * 30,
    // Supabase's transaction pooler (Supavisor/PgBouncer, port 6543) does not support prepared statements.
    prepare: false,
    ssl:
      options.ssl === false
        ? false
        : url.includes("localhost") || url.includes("127.0.0.1")
          ? false
          : "require",
    onnotice: () => undefined,
  });
}

/**
 * Opens the shared connection pool, applies pending migrations, and verifies connectivity.
 * Must run before the first query (server.ts does this at startup).
 *
 * Example:
 *   await connectDatabase({ url: process.env.DATABASE_URL!, poolMax: 10 });
 *   isDatabaseConnected(); // true
 *   // Wrong password / unreachable host -> throws (server.ts logs it and keeps serving /health as 503)
 */
export async function connectDatabase(options: DatabaseOptions): Promise<void> {
  if (options.runMigrations !== false) {
    // Migrations use a single short-lived connection, ideally direct (not through the transaction pooler).
    const migrationClient = createClient(options.migrationUrl || options.url, options, 1);
    try {
      await migrate(drizzle(migrationClient, { casing: "snake_case" }), {
        migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)),
      });
    } finally {
      await migrationClient.end({ timeout: 5 });
    }
  }
  client = createClient(options.url, options, options.poolMax ?? 10);
  instance = drizzle(client, { schema, casing: "snake_case" });
  await client`select 1`;
  healthy = true;
}

/**
 * Shared Drizzle instance. Throws if used before connectDatabase().
 * It is a Proxy so modules can `import { db }` at load time, before the real
 * client exists; every property access is forwarded to the live instance.
 */
export const db: Database = new Proxy({} as Database, {
  get(_target, property) {
    if (!instance) throw new Error("Database used before connectDatabase() was called");
    const value = (instance as unknown as Record<PropertyKey, unknown>)[property];
    return typeof value === "function"
      ? (value as (...args: unknown[]) => unknown).bind(instance)
      : value;
  },
});

/** In-memory flag read by GET /api/v1/health. No query is run. */
export function isDatabaseConnected(): boolean {
  return healthy && client !== null;
}

/** Closes the pool (waits up to 5 s for in-flight queries). Called on SIGTERM/SIGINT in server.ts. */
export async function disconnectDatabase(): Promise<void> {
  healthy = false;
  await client?.end({ timeout: 5 });
  client = null;
  instance = null;
}
