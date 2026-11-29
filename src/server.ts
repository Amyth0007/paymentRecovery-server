/**
 * ============================================================================
 * SERVER ENTRY POINT  —  `npm run dev` / `npm start` begins here
 * ============================================================================
 *
 * STARTUP FLOW (top to bottom in this file)
 *   1. Load + validate env vars        (.env  ->  config/env.ts)
 *   2. Create logger                   (config/logger.ts, pino JSON logs)
 *   3. Build the Express app           (app.ts: middleware + all /api/v1 routes)
 *   4. Connect PostgreSQL + migrations (database/connection.ts, ./drizzle/*.sql)
 *   5. One-time data fixes             (legacy roles, first Super Admin)
 *   6. Start listening on PORT
 *   7. Start background jobs           (keep-alive ping for Render)
 *   8. Graceful shutdown on SIGINT / SIGTERM
 *
 * A REQUEST'S JOURNEY (after startup)
 *   Browser ──► Express (app.ts) ──► *.routes.ts ──► *.service.ts ──► PostgreSQL
 *           ◄── { success, data, meta }  JSON  ◄──────────────────────┘
 *   See docs/ARCHITECTURE.md for the full end-to-end picture.
 * ============================================================================
 */
import "dotenv/config";
import { createApp } from "./app.js";
import { loadEnv } from "./config/env.js";
import { createLogger } from "./config/logger.js";
import { connectDatabase, disconnectDatabase, isDatabaseConnected } from "./database/connection.js";
import { databaseOptions } from "./database/options.js";
import { startKeepAlive } from "./jobs/keep-alive.job.js";
import { ensureSuperAdmin, migrateLegacyRoles } from "./modules/auth/auth.service.js";

/* -------------------------------------------------------------------------- */
/* 1–3. Config, logger and the Express app                                    */
/* -------------------------------------------------------------------------- */

// Throws on startup if a required var is missing, e.g. "Invalid environment: DATABASE_URL: ..."
const env = loadEnv();
const logger = createLogger(env.LOG_LEVEL);

const app = createApp({
  logger,
  isDatabaseConnected,
  authConfig: {
    accessSecret: env.JWT_ACCESS_SECRET,
    accessTtlSeconds: env.ACCESS_TTL_SECONDS, // e.g. 900  (15 min access token)
    refreshTtlDays: env.REFRESH_TTL_DAYS, //     e.g. 14   (refresh cookie lifetime)
    cookieSecure: env.NODE_ENV === "production" || env.COOKIE_SECURE === "true",
    loginRateLimitMax: env.LOGIN_RATE_LIMIT_MAX,
  },
});

/* -------------------------------------------------------------------------- */
/* 4–5. Database connection, migrations and one-time data fixes               */
/* -------------------------------------------------------------------------- */
// If this fails we still start listening, so /api/v1/health can report
// "database: disconnected" (503) instead of the process crash-looping.

try {
  await connectDatabase(databaseOptions(env));
  logger.info({ poolMax: env.DB_POOL_MAX }, "PostgreSQL connected");

  await migrateLegacyRoles();

  await ensureSuperAdmin({
    email: env.SUPER_ADMIN_EMAIL,
    password: env.SUPER_ADMIN_PASSWORD,
    name: env.SUPER_ADMIN_NAME,
  });
} catch (error) {
  // Drizzle wraps the real database error (wrong password, SSL, network) in `cause`.
  const cause =
    error instanceof Error && error.cause instanceof Error
      ? {
          code: (error.cause as { code?: string }).code,
          message: error.cause.message,
        }
      : undefined;

  logger.error(
    {
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
      cause,
    },
    "PostgreSQL connection or migration failed",
  );
}

/* -------------------------------------------------------------------------- */
/* 6. Start the HTTP server                                                   */
/* -------------------------------------------------------------------------- */

const server = app.listen(env.PORT, () => {
  logger.info({ port: env.PORT }, "API listening");
});

/* -------------------------------------------------------------------------- */
/* 7. Background jobs                                                         */
/* -------------------------------------------------------------------------- */
// Keep-alive: pings our own /api/v1/health every 14 min so Render's free tier
// does not put the server to sleep (cold start). Details: jobs/keep-alive.job.ts
//
// ▶ To DISABLE: comment out the `stopKeepAlive = startKeepAlive(...)` block below,
//   or set KEEP_ALIVE_ENABLED=false in the Render dashboard.

let stopKeepAlive: (() => void) | undefined;

const keepAliveUrl = env.KEEP_ALIVE_URL ?? env.RENDER_EXTERNAL_URL;

if (env.KEEP_ALIVE_ENABLED === "true" && keepAliveUrl) {
  stopKeepAlive = startKeepAlive({
    baseUrl: keepAliveUrl,
    intervalMinutes: env.KEEP_ALIVE_INTERVAL_MINUTES,
    logger,
  });
}

/* -------------------------------------------------------------------------- */
/* 8. Graceful shutdown                                                       */
/* -------------------------------------------------------------------------- */
// Render sends SIGTERM on every deploy/restart. We stop jobs, finish
// in-flight requests, close the DB pool, then exit.

function shutdown(signal: string): void {
  logger.info({ signal }, "Shutting down");

  stopKeepAlive?.();

  server.close(() => {
    void disconnectDatabase()
      .catch((error: unknown) => {
        logger.error(
          { name: error instanceof Error ? error.name : "Error" },
          "PostgreSQL disconnect failed",
        );
      })
      .finally(() => {
        process.exit(0);
      });
  });
}

process.on("SIGINT", () => {
  shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  shutdown("SIGTERM");
});
