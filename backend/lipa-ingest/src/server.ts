import { createServer, type IncomingMessage, type Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { MemoryLedger, type LedgerSink } from "@nzela/ledger";
import { RateLimiter, detectThreat } from "@nzela/security";
import { AnalyticsSpine, NoopSink, eventIdFor } from "@nzela/analytics";
import { parseSms } from "./parsers.js";
import { verifyPayment, MemoryReplayIndex, type ReplayIndex } from "./replay.js";
import type { OpenOrder } from "./matcher.js";

/**
 * Lipa Box ingest endpoint — the HTTPS side of the SMS Ledger Bridge
 * (FR-P1). The Android forwarder on the merchant phone POSTs every
 * incoming SMS here; parsing, matching and replay protection run
 * immediately and the verdict is returned to the caller (and ledgered).
 *
 * Endpoints:
 *   GET  /healthz    — liveness + last-SMS heartbeat age
 *   POST /lipa/sms   — {from, body, receivedAt?, sim?} + X-Lipa-Token
 *
 * Compatible with any forwarder that can POST JSON to a URL with a
 * custom header (SMS-forwarder apps, MacroDroid, Tasker, android-sms-
 * gateway). The shared token is the only credential the phone holds.
 */

export interface LipaIngestConfig {
  /** Shared secret the forwarder sends as X-Lipa-Token. */
  ingestToken: string;
  /** Open (unpaid) orders lookup — Redis/Postgres in production. */
  openOrders: () => Promise<readonly OpenOrder[]>;
  /** Called on a successful match so the order flips to paid. */
  onVerified: (tkRef: string, operator: string) => Promise<void>;
  ledger?: LedgerSink;
  replayIndex?: ReplayIndex;
  /**
   * Conversion spine — fires a server-side Purchase (Meta CAPI + GA4 MP) the
   * moment a payment verifies. Optional and fail-safe: defaults to a no-op,
   * and a spine never throws, so analytics can never break the money path.
   */
  analytics?: AnalyticsSpine;
  /** Per-IP requests/minute cap (flood protection). Default 600. */
  rateLimitPerMin?: number;
}

/** Hard cap on request body size — an unbounded reader is a memory-DoS vector.
 *  SMS payloads are tiny; 64 KiB is already very generous. */
export const MAX_BODY_BYTES = 64 * 1024;

export class PayloadTooLarge extends Error {
  readonly statusCode = 413;
  constructor() {
    super("payload too large");
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      // Stop buffering (memory stays bounded); the handler drains + replies 413.
      throw new PayloadTooLarge();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function tokenOk(provided: string | string[] | undefined, expected: string) {
  // Fail CLOSED on an unconfigured token: otherwise an empty expected token
  // would authenticate an empty header, letting anyone forge paid-order SMS.
  if (!expected) return false;
  if (typeof provided !== "string") return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createLipaIngest(config: LipaIngestConfig): Server {
  const ledger = config.ledger ?? new MemoryLedger();
  const replay = config.replayIndex ?? new MemoryReplayIndex();
  const analytics = config.analytics ?? new AnalyticsSpine({ sinks: [new NoopSink()] });
  const limiter = new RateLimiter(config.rateLimitPerMin ?? 600, 60_000);
  let lastSmsAt: Date | undefined;

  return createServer(async (req, res) => {
    const json = (code: number, obj: unknown) => {
      res.writeHead(code, {
        "Content-Type": "application/json",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.method === "GET" && req.url === "/healthz") {
        return json(200, {
          ok: true,
          lastSmsAgeSec: lastSmsAt
            ? Math.round((Date.now() - lastSmsAt.getTime()) / 1000)
            : null,
        });
      }
      const ip = req.socket.remoteAddress ?? "unknown";
      if (!limiter.allow(ip, Date.now())) {
        res.setHeader?.("Retry-After", "60");
        return json(429, { error: "rate limited" });
      }
      // Early WAF on the request line + User-Agent (never the token-verified
      // SMS body), so legitimate payment-SMS text can't trip it.
      const waf = detectThreat({
        payload: `${req.method} ${req.url ?? ""} ${req.headers["user-agent"] ?? ""}`,
        ip,
      });
      if (waf.threat !== "clean" && waf.confident) {
        return json(400, { error: "bad request" });
      }
      if (req.method === "POST" && req.url === "/lipa/sms") {
        if (!tokenOk(req.headers["x-lipa-token"], config.ingestToken)) {
          return json(401, { error: "bad token" });
        }
        const sms = JSON.parse(await readBody(req)) as {
          from?: string;
          body?: string;
        };
        if (!sms.body) return json(400, { error: "body required" });
        lastSmsAt = new Date();

        const parsed = parseSms(sms.body, sms.from ?? "");
        if (!parsed) {
          // Not a payment confirmation (promo, balance alert…) — logged,
          // never an error: the forwarder sends everything.
          ledger.write({
            type: "deterministic",
            agent: "lipa",
            purpose: `non-payment SMS ignored (${(sms.from ?? "?").slice(0, 16)})`,
            costUsd: 0,
            at: new Date(),
          });
          return json(200, { verdict: "ignored" });
        }

        const result = verifyPayment(
          parsed,
          await config.openOrders(),
          replay,
          ledger,
        );
        if (result.matched) {
          await config.onVerified(result.order.tkRef, parsed.operator);
          // Server-side Purchase — the real money conversion (happens in
          // WhatsApp, not a browser). Fail-safe: emit never throws.
          await analytics.emit({
            name: "Purchase",
            eventId: eventIdFor("Purchase", result.order.tkRef),
            at: Date.now(),
            value: parsed.amountFc,
            currency: "CDF",
            tkRef: result.order.tkRef,
            custom: { operator: parsed.operator, channel: "whatsapp" },
          });
          return json(200, {
            verdict: "verified",
            tkRef: result.order.tkRef,
            operator: parsed.operator,
            amountFc: parsed.amountFc,
          });
        }
        return json(200, {
          verdict: result.replay ? "replay-rejected" : "unmatched",
          reason: "reason" in result ? result.reason : undefined,
          operator: parsed.operator,
          amountFc: parsed.amountFc,
        });
      }
      return json(404, { error: "not found" });
    } catch (err) {
      if (err instanceof PayloadTooLarge) {
        req.resume();
        return json(413, { error: "payload too large" });
      }
      return json(500, { error: "internal error" });
    }
  });
}
