/**
 * ============================================================================
 * KEEP-ALIVE JOB  (stops Render's free tier from putting the API to sleep)
 * ============================================================================
 *
 * WHY
 *   Render's free web services spin down after ~15 minutes with no inbound
 *   HTTP traffic. The next request then waits 30–60 s for a "cold start".
 *   This job pings our own public health URL on a fixed interval, so Render
 *   always sees recent traffic and keeps the instance warm.
 *
 * FLOW
 *   server.ts boots
 *     └─► startKeepAlive({ url, intervalMinutes, logger })
 *           └─► every N minutes:
 *                 GET https://<your-app>.onrender.com/api/v1/health
 *                   └─► goes OUT through Render's load balancer and back IN
 *                       (this is what counts as "traffic" for Render)
 *                 log: { status: 200, ms: 84 } "Keep-alive ping"
 *
 * HOW TO TURN IT OFF  (any of these)
 *   1. Comment out the `startKeepAlive(...)` line in src/server.ts, or
 *   2. Set env KEEP_ALIVE_ENABLED=false on Render, or
 *   3. Run anywhere without a public URL (e.g. locally): it stays off
 *      because RENDER_EXTERNAL_URL / KEEP_ALIVE_URL are not set.
 *
 * NOTE
 *   This only keeps a RUNNING instance awake. If the instance is already
 *   asleep, nothing inside it can run — the first real request wakes it,
 *   and the job starts again with it.
 *
 * COST
 *   One tiny GET every 14 min ≈ 103 requests/day. Uses no extra package:
 *   plain `setInterval` + built-in `fetch`.
 * ============================================================================
 */
import type { Logger } from "../config/logger.js";

export type KeepAliveOptions = {
  /**
   * Public base URL of this API.
   * Example: "https://payment-recovery-api.onrender.com"
   */
  baseUrl: string;

  /**
   * Minutes between pings. Keep it BELOW Render's 15-minute idle limit.
   * Example: 14
   */
  intervalMinutes: number;

  logger: Logger;
};

/** Path that is pinged. It is cheap: no auth and no database query. */
const HEALTH_PATH = "/api/v1/health";

/** A ping that takes longer than this is aborted, so pings never pile up. */
const PING_TIMEOUT_MS = 10_000;

/**
 * Starts the repeating ping and returns a `stop()` function.
 *
 * Example:
 *   const stop = startKeepAlive({
 *     baseUrl: "https://payment-recovery-api.onrender.com",
 *     intervalMinutes: 14,
 *     logger,
 *   });
 *   // ...later, on shutdown:
 *   stop();
 */
export function startKeepAlive(options: KeepAliveOptions): () => void {
  // "https://x.onrender.com/" + "/api/v1/health" -> "https://x.onrender.com/api/v1/health"
  const pingUrl = new URL(HEALTH_PATH, options.baseUrl).toString();
  const intervalMs = options.intervalMinutes * 60_000;

  /** Sends one GET and logs the result. Never throws. */
  async function ping(): Promise<void> {
    const startedAt = Date.now();

    try {
      const response = await fetch(pingUrl, {
        method: "GET",
        headers: { "User-Agent": "keep-alive-job" },
        signal: AbortSignal.timeout(PING_TIMEOUT_MS),
      });

      // We only need the status code; drain the body so the socket is freed.
      await response.arrayBuffer();

      options.logger.debug(
        { status: response.status, ms: Date.now() - startedAt },
        "Keep-alive ping",
      );
    } catch (error) {
      // A failed ping is not fatal: the next tick simply tries again.
      options.logger.warn(
        { message: error instanceof Error ? error.message : String(error) },
        "Keep-alive ping failed",
      );
    }
  }

  const timer = setInterval(() => {
    void ping();
  }, intervalMs);

  // `unref` means this timer alone never keeps Node running,
  // so shutdown (SIGTERM on deploy) is not delayed by it.
  timer.unref();

  options.logger.info(
    { url: pingUrl, everyMinutes: options.intervalMinutes },
    "Keep-alive job started",
  );

  return () => {
    clearInterval(timer);
  };
}
