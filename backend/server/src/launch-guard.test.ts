import { describe, it, expect } from "vitest";
import { configFromEnv, assertLaunchReady } from "./config.js";

/**
 * The production launch guard must FAIL CLOSED: a deploy missing an auth
 * secret would otherwise bind services whose webhook/token checks accept
 * forged requests. In dev/test it must stay a no-op so local runs are easy.
 */
const FULL_ENV = {
  WA_APP_SECRET: "app-secret",
  STACKFOOD_WEBHOOK_SECRET: "sf-secret",
  LIPA_INGEST_TOKEN: "lipa-token",
  WA_VERIFY_TOKEN: "verify-token",
  DATA_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
};

describe("assertLaunchReady", () => {
  it("throws in production when a required auth secret is missing", () => {
    const { WA_APP_SECRET: _omit, ...withoutAppSecret } = FULL_ENV;
    const config = configFromEnv(withoutAppSecret);
    expect(() => assertLaunchReady(config, { ...withoutAppSecret, NODE_ENV: "production" })).toThrow(
      /WA_APP_SECRET/,
    );
  });

  it("throws in production without a data encryption key", () => {
    const { DATA_ENCRYPTION_KEY: _omit, ...withoutKey } = FULL_ENV;
    const config = configFromEnv(withoutKey);
    expect(() => assertLaunchReady(config, { ...withoutKey, NODE_ENV: "production" })).toThrow(
      /DATA_ENCRYPTION_KEY/,
    );
  });

  it("passes in production when every secret is present", () => {
    const config = configFromEnv(FULL_ENV);
    expect(() => assertLaunchReady(config, { ...FULL_ENV, NODE_ENV: "production" })).not.toThrow();
  });

  it("is a no-op outside production even with everything missing", () => {
    const config = configFromEnv({});
    expect(() => assertLaunchReady(config, { NODE_ENV: "development" })).not.toThrow();
    expect(() => assertLaunchReady(config, {})).not.toThrow();
  });
});
