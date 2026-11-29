/**
 * ============================================================================
 * LOGGER  —  pino JSON logs (one line per event)
 * ============================================================================
 * Created in server.ts, passed to app.ts (pino-http request logs), the error
 * handler and background jobs. Secrets are replaced with "[redacted]".
 *
 * Example line:
 *   {"level":30,"time":1764400000000,"req":{"id":"3f2a…","method":"POST","url":"/api/v1/auth/login",
 *    "headers":{"authorization":"[redacted]"}},"res":{"statusCode":200},"responseTime":42,"msg":"request completed"}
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
