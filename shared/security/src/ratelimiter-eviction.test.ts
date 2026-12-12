import { describe, it, expect } from "vitest";
import { RateLimiter } from "./threat.js";

/**
 * The limiter must not accumulate one Map entry per distinct IP forever —
 * that is itself a slow memory-exhaustion vector on a long-lived process.
 * Expired windows are swept so the key set stays bounded.
 */
describe("RateLimiter evicts expired windows", () => {
  it("drops keys once their window has passed", () => {
    const rl = new RateLimiter(100, 60_000);
    for (let i = 0; i < 1000; i++) rl.allow(`ip-${i}`, 0);
    expect(rl.size).toBe(1000);
    // Advance well past the window and touch one key: the sweep clears the rest.
    rl.allow("fresh", 200_000);
    expect(rl.size).toBe(1);
  });

  it("still enforces the limit within a window", () => {
    const rl = new RateLimiter(3, 60_000);
    expect(rl.allow("ip", 0)).toBe(true);
    expect(rl.allow("ip", 1)).toBe(true);
    expect(rl.allow("ip", 2)).toBe(true);
    expect(rl.allow("ip", 3)).toBe(false); // 4th request in-window is blocked
  });
});
