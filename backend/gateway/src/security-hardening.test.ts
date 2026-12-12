import { describe, it, expect } from "vitest";
import {
  signWebhook,
  verifyWebhookSignature,
  verifyMetaSignature,
  constantTimeEqual,
} from "./webhook.js";

/**
 * Regression tests for the fail-closed authentication fixes. The core risk:
 * an EMPTY secret makes an HMAC fully predictable, so accepting it lets anyone
 * forge a valid signature. These lock in "no secret → no trust".
 */
describe("webhook verification fails CLOSED on empty secrets", () => {
  const body = '{"order_id":1,"new_status":"delivered"}';

  it("rejects a StackFood signature computed with an empty secret", () => {
    // An attacker who knows the body can compute hmac(body, "") — this is the
    // forgeable case that MUST be rejected.
    const forged = signWebhook(body, "");
    expect(verifyWebhookSignature(body, forged, "")).toBe(false);
  });

  it("still accepts a correct signature under a real secret", () => {
    const sig = signWebhook(body, "real-secret");
    expect(verifyWebhookSignature(body, sig, "real-secret")).toBe(true);
    expect(verifyWebhookSignature(body, sig, "wrong-secret")).toBe(false);
  });

  it("rejects a Meta signature when the app secret is empty", () => {
    const forged = "sha256=" + signWebhook(body, "");
    expect(verifyMetaSignature(body, forged, "")).toBe(false);
  });

  it("accepts a correct Meta signature under a real app secret", () => {
    const sig = "sha256=" + signWebhook(body, "app-secret");
    expect(verifyMetaSignature(body, sig, "app-secret")).toBe(true);
  });
});

describe("constantTimeEqual", () => {
  it("rejects an empty expected secret (fail closed)", () => {
    expect(constantTimeEqual("", "")).toBe(false);
    expect(constantTimeEqual("anything", "")).toBe(false);
  });
  it("matches equal non-empty strings and rejects mismatches", () => {
    expect(constantTimeEqual("token-abc", "token-abc")).toBe(true);
    expect(constantTimeEqual("token-abc", "token-xyz")).toBe(false);
    expect(constantTimeEqual("short", "longer-value")).toBe(false);
  });
});
