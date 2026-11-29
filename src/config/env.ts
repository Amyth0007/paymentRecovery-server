/**
 * ============================================================================
 * ENVIRONMENT CONFIG  —  validated once at startup
 * ============================================================================
 *
 * FLOW
 *   .env / Render dashboard ─► process.env ─► loadEnv() (zod) ─► typed `env` in server.ts
 *     └─► authConfig (app.ts), databaseOptions (database/options.ts), logger level, keep-alive
 *
 * A missing/invalid required variable stops the server immediately with e.g.
 *   Error: Invalid environment: DATABASE_URL: Invalid input: expected string, received undefined
 *
 * Minimal local .env example:
 *   DATABASE_URL=postgres://postgres:postgres@localhost:5432/payment_recovery
 *   JWT_ACCESS_SECRET=change-me-to-at-least-32-characters-long
 *   SUPER_ADMIN_EMAIL=admin@example.com
 *   SUPER_ADMIN_PASSWORD=ChangeMe@123
 * ============================================================================
 */
import { z } from "zod";

/** Optional var where an empty string (`FOO=`) counts as "not set". */
function optional<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => (value === "" ? undefined : value), schema.optional());
}

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  /** Pooled Postgres URL. On Supabase: the transaction pooler (port 6543). */
  DATABASE_URL: z.string().min(1),
  /** Direct/session Postgres URL used for migrations (Supabase port 5432). Optional; falls back to DATABASE_URL. */
  DIRECT_URL: optional(z.string().min(1)),
  /** Max pooled connections per API process. Keep (instances x DB_POOL_MAX) under the pooler limit. */
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DB_SSL: z.enum(["true", "false"]).optional(),
  RUN_MIGRATIONS: z.enum(["true", "false"]).default("true"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  JWT_ACCESS_SECRET: z.string().min(32),
  ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
  COOKIE_SECURE: z.enum(["true", "false"]).default("false"),
  LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(10000).default(10),
  CLIENT_ORIGIN: optional(z.url()),
  GOOGLE_CLIENT_ID: optional(z.string().trim().min(1)),
  GOOGLE_CLIENT_SECRET: optional(z.string().trim().min(1)),
  GOOGLE_REDIRECT_URI: optional(z.url()),
  GMAIL_TOKEN_ENCRYPTION_KEY: optional(z.string().regex(/^[\da-fA-F]{64}$/, "must be 32-byte hex")),
  SUPER_ADMIN_EMAIL: optional(z.email()),
  SUPER_ADMIN_PASSWORD: optional(z.string().min(8).max(128)),
  SUPER_ADMIN_NAME: optional(z.string().trim().min(1).max(120)),
  /** Master password a super admin must enter to open an organization as its admin. Feature is disabled when unset. */
  MASTER_PASSWORD: optional(z.string().min(12).max(256)),
  CLOUDINARY_CLOUD_NAME: optional(z.string().trim().min(1)),
  CLOUDINARY_API_KEY: optional(z.string().trim().min(1)),
  CLOUDINARY_API_SECRET: optional(z.string().trim().min(1)),

  /* ---------------- Keep-alive job (see src/jobs/keep-alive.job.ts) ---------------- */
  /** "false" turns the keep-alive ping off. Example: KEEP_ALIVE_ENABLED=false */
  KEEP_ALIVE_ENABLED: z.enum(["true", "false"]).default("true"),
  /** Public URL to ping. Falls back to RENDER_EXTERNAL_URL. Example: https://my-api.onrender.com */
  KEEP_ALIVE_URL: optional(z.url()),
  /** Set automatically by Render for every web service. Example: https://my-api.onrender.com */
  RENDER_EXTERNAL_URL: optional(z.url()),
  /** Minutes between pings. Must stay below Render's 15-minute idle limit. Example: 14 */
  KEEP_ALIVE_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(60).default(14),
});

export type Env = z.infer<typeof envSchema>;

/**
 * Parses and validates environment variables, applying defaults.
 *
 * Example:
 *   loadEnv({ DATABASE_URL: "postgres://…", JWT_ACCESS_SECRET: "x".repeat(32) })
 *   // { NODE_ENV: "development", PORT: 4000, DB_POOL_MAX: 10, ACCESS_TTL_SECONDS: 900,
 *   //   REFRESH_TTL_DAYS: 14, KEEP_ALIVE_ENABLED: "true", KEEP_ALIVE_INTERVAL_MINUTES: 14, … }
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment: ${details}`);
  }
  return parsed.data;
}
