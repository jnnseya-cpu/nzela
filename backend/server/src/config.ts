import type { DeliveryZone } from "@nzela/landmark-graph";

/**
 * Every knob the production bootstrap reads, resolved from environment
 * variables in one place. Parsing lives here (not scattered through the
 * wiring) so `.env.example` and this file are the single contract for "what
 * do I need to set to go live". Missing optional values degrade safely
 * (console sender, inert analytics); missing REQUIRED values are reported by
 * `assertLaunchReady()` rather than failing silently.
 */
export interface AppConfig {
  gatewayPort: number;
  lipaPort: number;
  dataDir: string;

  stackfoodBaseUrl: string;
  stackfoodZoneIds: number[];
  stackfoodWebhookSecret: string;
  /** Admin bearer token for wallet credits (referral rewards). Optional. */
  stackfoodAdminToken: string | undefined;

  waVerifyToken: string;
  waAppSecret: string | undefined;
  waPhoneNumberId: string | undefined;
  waAccessToken: string | undefined;
  waGraphVersion: string | undefined;

  lipaIngestToken: string;

  /**
   * 32-byte key (base64 or hex) that encrypts the token / PII / financial
   * file stores at rest (AES-256-GCM). Optional — unset means plaintext on
   * disk (fine for local dev; strongly recommended in production). Generate:
   * `openssl rand -base64 32`.
   */
  dataEncryptionKey: string | undefined;

  deliveryZone: DeliveryZone;
  /** Merchant mobile-money numbers printed in the pay instructions. */
  merchantNumbers: {
    mpesa?: string;
    orange?: string;
    airtel?: string;
    africell?: string;
  };
}

const int = (v: string | undefined, fallback: number): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
};

function parseZoneIds(v: string | undefined): number[] {
  if (!v) return [1];
  try {
    const parsed = JSON.parse(v);
    if (Array.isArray(parsed)) return parsed.map(Number).filter(Number.isFinite);
  } catch {
    /* fall through to CSV */
  }
  const csv = v.split(",").map((s) => Number(s.trim())).filter(Number.isFinite);
  return csv.length ? csv : [1];
}

function parseZone(v: string | undefined): DeliveryZone {
  const n = Number(v);
  return n === 2 || n === 3 ? (n as DeliveryZone) : 1;
}

export function configFromEnv(env: Record<string, string | undefined> = process.env): AppConfig {
  return {
    gatewayPort: int(env.GATEWAY_PORT, 8080),
    lipaPort: int(env.LIPA_PORT, 8090),
    dataDir: env.DATA_DIR ?? "./data",

    stackfoodBaseUrl: env.STACKFOOD_BASE_URL ?? "https://cd.tunakula.com/api/v1",
    stackfoodZoneIds: parseZoneIds(env.STACKFOOD_ZONE_IDS),
    stackfoodWebhookSecret: env.STACKFOOD_WEBHOOK_SECRET ?? "",
    stackfoodAdminToken: env.STACKFOOD_ADMIN_TOKEN || undefined,

    waVerifyToken: env.WA_VERIFY_TOKEN ?? "",
    waAppSecret: env.WA_APP_SECRET || undefined,
    waPhoneNumberId: env.WA_PHONE_NUMBER_ID || undefined,
    waAccessToken: env.WA_ACCESS_TOKEN || undefined,
    waGraphVersion: env.WA_GRAPH_VERSION || undefined,

    lipaIngestToken: env.LIPA_INGEST_TOKEN ?? "",

    dataEncryptionKey: env.DATA_ENCRYPTION_KEY || undefined,

    deliveryZone: parseZone(env.DELIVERY_ZONE),
    merchantNumbers: {
      mpesa: env.MERCHANT_MPESA || undefined,
      orange: env.MERCHANT_ORANGE || undefined,
      airtel: env.MERCHANT_AIRTEL || undefined,
      africell: env.MERCHANT_AFRICELL || undefined,
    },
  };
}

/**
 * What MUST be set for a real customer to complete a real order. Returns the
 * list of missing keys (empty = launch-ready). The bootstrap logs these at
 * startup so a half-configured deploy is obvious rather than mysteriously
 * silent — it never fabricates a value.
 */
export function missingLaunchConfig(c: AppConfig): string[] {
  const missing: string[] = [];
  if (!c.waAccessToken) missing.push("WA_ACCESS_TOKEN");
  if (!c.waPhoneNumberId) missing.push("WA_PHONE_NUMBER_ID");
  if (!c.waVerifyToken) missing.push("WA_VERIFY_TOKEN");
  if (!c.waAppSecret) missing.push("WA_APP_SECRET");
  if (!c.lipaIngestToken) missing.push("LIPA_INGEST_TOKEN");
  if (!c.stackfoodWebhookSecret) missing.push("STACKFOOD_WEBHOOK_SECRET");
  const anyMerchant = Object.values(c.merchantNumbers).some(Boolean);
  if (!anyMerchant) missing.push("MERCHANT_MPESA (or ORANGE/AIRTEL/AFRICELL)");
  return missing;
}

/** True when the process is running as a real production deployment. */
export function isProduction(env: Record<string, string | undefined> = process.env): boolean {
  return env.NODE_ENV === "production";
}

/**
 * The security secrets that CANNOT be empty in production, because an empty
 * value makes the corresponding auth check fail OPEN (forgeable webhook/token).
 * `missingLaunchConfig` is advisory (it lists everything needed to serve a
 * customer); this is the hard security floor.
 */
const REQUIRED_SECRETS: readonly { key: keyof AppConfig; env: string }[] = [
  { key: "waAppSecret", env: "WA_APP_SECRET" },
  { key: "stackfoodWebhookSecret", env: "STACKFOOD_WEBHOOK_SECRET" },
  { key: "lipaIngestToken", env: "LIPA_INGEST_TOKEN" },
  { key: "waVerifyToken", env: "WA_VERIFY_TOKEN" },
];

/**
 * Fail CLOSED in production: if any auth secret is empty/unset, THROW rather
 * than bind a service that would accept forged inbound webhooks or SMS. In
 * dev/test (NODE_ENV !== "production") this is a no-op so the services stay
 * easy to run locally. Call this before `.listen()`.
 */
export function assertLaunchReady(
  c: AppConfig,
  env: Record<string, string | undefined> = process.env,
): void {
  if (!isProduction(env)) return;
  const empty = REQUIRED_SECRETS.filter(({ key }) => !c[key]).map(({ env: e }) => e);
  if (empty.length) {
    throw new Error(
      "Refusing to start in production with missing security secrets " +
        "(these auth checks would fail OPEN and accept forged requests):\n  - " +
        empty.join("\n  - ") +
        "\nSet them in the environment and restart.",
    );
  }
  if (!c.dataEncryptionKey) {
    throw new Error(
      "Refusing to start in production without DATA_ENCRYPTION_KEY — customer " +
        "tokens, passwords and balances would be written to disk in plaintext. " +
        "Generate one with `openssl rand -base64 32` and set DATA_ENCRYPTION_KEY.",
    );
  }
}
