import { describe, it, expect, beforeEach } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createViewsServer } from "./server.js";
import { MemoryViewStore, validSlug } from "./store.js";

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

describe("MemoryViewStore", () => {
  it("increments and reads per slug", async () => {
    const s = new MemoryViewStore();
    expect(await s.get("a")).toBe(0);
    expect(await s.increment("a")).toBe(1);
    expect(await s.increment("a")).toBe(2);
    expect(await s.increment("b")).toBe(1);
    expect(await s.getMany(["a", "b", "c"])).toEqual({ a: 2, b: 1, c: 0 });
  });
});

describe("validSlug", () => {
  it("accepts clean slugs, rejects junk", () => {
    expect(validSlug("livraison-repas-bandal")).toBe(true);
    expect(validSlug("Bad Slug")).toBe(false);
    expect(validSlug("../etc/passwd")).toBe(false);
    expect(validSlug("")).toBe(false);
    expect(validSlug(123)).toBe(false);
  });
});

describe("createViewsServer", () => {
  let base: string;
  let server: Server;

  beforeEach(async () => {
    server = createViewsServer({ store: new MemoryViewStore() });
    base = await listen(server);
    return () => server.close();
  });

  it("POST /views/hit increments and returns the count with CORS", async () => {
    const r = await fetch(`${base}/views/hit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug: "livraison-repas-bandal" }),
    });
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    const body = await r.json();
    expect(body).toEqual({ slug: "livraison-repas-bandal", views: 1 });
  });

  it("rejects an invalid slug", async () => {
    const r = await fetch(`${base}/views/hit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug: "no spaces allowed" }),
    });
    expect(r.status).toBe(400);
  });

  it("de-dups repeat hits from the same client within the window", async () => {
    const hit = (): Promise<any> =>
      fetch(`${base}/views/hit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug: "payer-cash-a-la-livraison" }),
      }).then((r) => r.json());
    const first = await hit();
    const second = await hit();
    expect(first.views).toBe(1);
    expect(second.views).toBe(1); // not re-incremented
    expect(second.deduped).toBe(true);
  });

  it("GET /views?slug and ?slugs read counts", async () => {
    await fetch(`${base}/views/hit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug: "devenir-wewa-70-pourcent" }),
    });
    const one = (await (await fetch(`${base}/views?slug=devenir-wewa-70-pourcent`)).json()) as any;
    expect(one.views).toBe(1);
    const many = (await (await fetch(`${base}/views?slugs=devenir-wewa-70-pourcent,unknown-post`)).json()) as any;
    expect(many.views["devenir-wewa-70-pourcent"]).toBe(1);
    expect(many.views["unknown-post"]).toBe(0);
  });

  it("answers CORS preflight", async () => {
    const r = await fetch(`${base}/views/hit`, { method: "OPTIONS" });
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-methods")).toContain("POST");
  });

  it("rejects an oversized request body with 413 (memory-DoS guard)", async () => {
    const huge = JSON.stringify({ slug: "x".repeat(32 * 1024) }); // > 16 KiB cap
    const r = await fetch(`${base}/views/hit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: huge,
    });
    expect(r.status).toBe(413);
  });

  it("does not leak internal error details on a 400/500 path", async () => {
    // Malformed JSON hits the catch; the body must be a generic message.
    const r = await fetch(`${base}/views/hit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    const body = (await r.json()) as { error: string };
    expect(body.error).toBe("internal error");
    expect(body.error).not.toMatch(/SyntaxError|JSON|token/i);
  });
});

describe("views rate limiting", () => {
  it("returns 429 once the per-IP limit is exceeded", async () => {
    const server = createViewsServer({ store: new MemoryViewStore(), rateLimitPerMin: 2 });
    const base = await listen(server);
    try {
      const hit = () =>
        fetch(`${base}/views?slug=a`).then((r) => r.status);
      expect(await hit()).toBe(200);
      expect(await hit()).toBe(200);
      expect(await hit()).toBe(429); // 3rd request in the window is limited
    } finally {
      server.close();
    }
  });
});

import { FileViewStore } from "./store.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("FileViewStore — counts survive a restart", () => {
  it("persists view counts to a fresh instance", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nzela-views-"));
    try {
      const path = join(dir, "views.json");
      const s1 = new FileViewStore(path);
      await s1.increment("livraison-repas-bandal");
      await s1.increment("livraison-repas-bandal");
      expect(await s1.get("livraison-repas-bandal")).toBe(2);

      const s2 = new FileViewStore(path); // restart
      expect(await s2.get("livraison-repas-bandal")).toBe(2);
      expect(await s2.increment("livraison-repas-bandal")).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
