import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryPasswordVault, FilePasswordVault } from "./auth.js";

/**
 * Regression tests for the account-takeover fix. The old implementation
 * derived every customer's password deterministically from their (public)
 * phone number, so anyone who knew the number could compute the password.
 * These lock in: passwords are random (NOT a function of the wa_id) and the
 * production vault is durable.
 */
describe("passwords are unguessable (not derived from the phone number)", () => {
  const WA = "+243810000047";

  it("InMemoryPasswordVault yields DIFFERENT passwords across instances for the same wa_id", () => {
    // If the password were a pure function of the wa_id (the old bug), two
    // independent vaults would agree. Random generation makes them disagree.
    const a = new InMemoryPasswordVault();
    const b = new InMemoryPasswordVault();
    return Promise.all([a.passwordFor(WA), b.passwordFor(WA)]).then(([pa, pb]) => {
      expect(pa).not.toBe(pb);
    });
  });

  it("password does not embed the phone's digits in the old pattern", async () => {
    const pw = await new InMemoryPasswordVault().passwordFor(WA);
    // Old scheme was `Tk!` + last 6 digits of the number; assert that exact
    // predictable prefix is gone.
    expect(pw.startsWith("Tk!000047")).toBe(false);
    expect(pw).toMatch(/[!@#$%^&*]/);
    expect(pw.length).toBeGreaterThanOrEqual(12);
  });

  it("FilePasswordVault is stable per wa_id and DURABLE across restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nzela-pwvault-"));
    const path = join(dir, "pw.json");
    try {
      const v1 = new FilePasswordVault(path);
      const first = await v1.passwordFor(WA);
      // A fresh instance (simulated restart) reads the persisted password.
      const v2 = new FilePasswordVault(path);
      expect(await v2.passwordFor(WA)).toBe(first);
      // Distinct wa_ids get distinct passwords.
      expect(await v2.passwordFor("+243990000011")).not.toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("FilePasswordVault encrypts at rest when a key is supplied", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nzela-pwvault-enc-"));
    const path = join(dir, "pw.json");
    const key = Buffer.alloc(32, 7); // deterministic 32-byte test key
    try {
      const v = new FilePasswordVault(path, key);
      const pw = await v.passwordFor(WA);
      const raw = (await import("node:fs")).readFileSync(path, "utf8");
      // The cleartext password must not be visible on disk.
      expect(raw).not.toContain(pw);
      expect(raw).toContain("aes-256-gcm");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
