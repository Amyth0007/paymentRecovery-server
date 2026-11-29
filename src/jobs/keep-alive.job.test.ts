import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../config/logger.js";
import { startKeepAlive } from "./keep-alive.job.js";

describe("startKeepAlive", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("pings the health URL once per interval and stops when asked", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const stop = startKeepAlive({
      baseUrl: "https://example.onrender.com",
      intervalMinutes: 14,
      logger: createLogger("silent"),
    });

    // Nothing is sent before the first interval elapses.
    expect(fetchMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://example.onrender.com/api/v1/health");

    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    stop();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not throw when a ping fails", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );

    const stop = startKeepAlive({
      baseUrl: "https://example.onrender.com",
      intervalMinutes: 1,
      logger: createLogger("silent"),
    });

    await expect(vi.advanceTimersByTimeAsync(60_000)).resolves.not.toThrow();
    stop();
  });
});
