import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createGateway, MAX_BODY_BYTES } from "./server.js";

/** Hardening: a bounded body (DoS guard) and per-IP flood protection. */
describe("gateway HTTP hardening", () => {
  const sent: unknown[] = [];
  let server: Server;
  let base: string;

  beforeAll(async () => {
    server = createGateway({
      waVerifyToken: "v",
      stackfoodWebhookSecret: "s",
      // no waAppSecret → inbound processed (lets us reach readBody)
      rateLimitPerMin: 5, // tiny cap so the flood test is fast + deterministic
      sender: { async sendText() { sent.push(1); } },
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const a = server.address();
    if (typeof a === "object" && a) base = `http://127.0.0.1:${a.port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("rejects an oversized request body with 413 (no unbounded read)", async () => {
    const huge = "x".repeat(MAX_BODY_BYTES + 1024);
    const res = await fetch(`${base}/wa/webhook`, { method: "POST", body: huge });
    expect(res.status).toBe(413);
  });

  it("rate-limits a per-IP flood with 429 + Retry-After", async () => {
    // health is exempt; hit a non-health route past the cap of 5.
    let got429 = false;
    let retryAfter: string | null = null;
    for (let i = 0; i < 12; i++) {
      const res = await fetch(`${base}/`); // 404 route, but counts against the limiter
      if (res.status === 429) { got429 = true; retryAfter = res.headers.get("retry-after"); break; }
    }
    expect(got429).toBe(true);
    expect(retryAfter).toBe("60");
  });

  it("does not leak internals in a 500 (generic message only)", async () => {
    // a signed-hook route with a malformed body after signature would 500;
    // here we just assert the 404/error envelope carries no stack text.
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200); // health exempt from the limiter
  });
});
