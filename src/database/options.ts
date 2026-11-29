/**
 * ============================================================================
 * DATABASE OPTIONS  —  maps env vars to connectDatabase() options
 * ============================================================================
 * server.ts: connectDatabase(databaseOptions(env))
 * ============================================================================
 */
import type { Env } from "../config/env.js";
import type { DatabaseOptions } from "./connection.js";

/**
 * Example:
 *   databaseOptions({ DATABASE_URL: "postgres://…:6543/postgres", DIRECT_URL: "postgres://…:5432/postgres",
 *                     DB_POOL_MAX: 10, DB_SSL: undefined, RUN_MIGRATIONS: "true", … })
 *   // { url: "postgres://…:6543/postgres", migrationUrl: "postgres://…:5432/postgres",
 *   //   poolMax: 10, runMigrations: true }      (no `ssl` key -> auto: off for localhost, "require" otherwise)
 */
export function databaseOptions(env: Env): DatabaseOptions {
  return {
    url: env.DATABASE_URL,
    migrationUrl: env.DIRECT_URL,
    poolMax: env.DB_POOL_MAX,
    ...(env.DB_SSL ? { ssl: env.DB_SSL === "true" } : {}),
    runMigrations: env.RUN_MIGRATIONS !== "false",
  };
}
