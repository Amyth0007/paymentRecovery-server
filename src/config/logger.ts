/**
 * ============================================================================
 * LOGGER  —  pino JSON logs (one line per event)
 * ============================================================================
 * Created in server.ts, passed to app.ts (pino-http request logs), the error
 * handler and background jobs. Secrets are replaced with "[redacted]".
 *
 * Example lines (request logs are shaped in app.ts):
 *   {"level":"info","time":"2026-11-29T10:15:02.120Z","reqId":"3f2a…","msg":"POST /api/v1/auth/login 200 42ms"}
 *   {"level":"info","time":"2026-11-29T10:15:00.004Z","port":4000,"msg":"API listening"}
 * ============================================================================
 */
import pino from "pino";

/**
 * Creates the app logger at the given level ("info" by default via LOG_LEVEL).
 *
 * Example:
 *   const logger = createLogger("info");
 *   logger.info({ port: 4000 }, "API listening");
 */
export function createLogger(level: pino.LevelWithSilent) {
  return pino({
    level,
    // No pid / hostname on every line: one process per container, they add only noise.
    base: null,
    // "2026-11-29T10:15:02.120Z" instead of 1795958529090.
    timestamp: pino.stdTimeFunctions.isoTime,
    // "info" instead of 30.
    formatters: {
      level: (label) => ({ level: label }),
    },
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "password",
        "passwordHash",
        "temporaryPassword",
        "refreshToken",
        "token",
        "req.body.password",
        "req.body.temporaryPassword",
        "req.body.currentPassword",
        "req.body.newPassword",
        "req.body.admin.temporaryPassword",
        "*.password",
        "*.passwordHash",
        "*.temporaryPassword",
        "*.refreshToken",
        "*.token",
      ],
      censor: "[redacted]",
    },
  });
}

export type Logger = ReturnType<typeof createLogger>;
