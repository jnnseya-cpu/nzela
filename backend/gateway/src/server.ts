import { createServer, type IncomingMessage, type Server } from "node:http";
import { MemoryLedger, type LedgerSink } from "@nzela/ledger";
import { RateLimiter, detectThreat } from "@nzela/security";
import type { StackFoodOrderStatus } from "@nzela/stackfood-client";
import { Router, type SessionPhase } from "./router.js";
import { renderMilestone } from "./status-mapping.js";
import { verifyWebhookSignature, verifyMetaSignature, constantTimeEqual } from "./webhook.js";
import { dispatch, type DispatchDeps } from "./dispatch.js";
import type { ConversationEngine } from "./conversation.js";

/**
 * NZELA Gateway — the deployable HTTP service. Dependency-free (node:http)
 * so it runs anywhere Node 22 runs; NestJS decoration can come later
 * without changing these contracts.
 *
 * Endpoints:
 *   GET  /healthz            — liveness for the load balancer
 *   GET  /wa/webhook         — Meta webhook verification handshake
 *   POST /wa/webhook         — WhatsApp Cloud API inbound messages → Router
 *   POST /hooks/stackfood    — StackFood OrderObserver pushes (HMAC-signed)
 *
 * Message sending is behind the WhatsAppSender port so the server is fully
 * testable and the Cloud API client is one file when credentials arrive.
 */

export interface WhatsAppSender {
  sendText(waId: string, body: string): Promise<void>;
}

export interface GatewayConfig {
  /** Token echoed in Meta's GET verification handshake. */
  waVerifyToken: string;
  /** Shared secret for the StackFood observer HMAC. */
  stackfoodWebhookSecret: string;
  /**
   * Meta App Secret — when set, every inbound WhatsApp POST is verified
   * against its `X-Hub-Signature-256` header on the raw body before any
   * message is processed. Leave unset ONLY in tests/local; a live deploy
   * must set it, or forged inbound messages are accepted.
   */
  waAppSecret?: string;
  ledger?: LedgerSink;
  sender: WhatsAppSender;
  /** Session phase lookup — Redis in production, map in tests. */
  phaseFor?: (waId: string) => SessionPhase;
  /** TK ref lookup for an order id (nzela_order_map). */
  tkRefFor?: (orderId: number) => string | undefined;
  /**
   * Conversation dispatch providers (restaurants/menu/cart/checkout/status,
   * LLM agents, analytics). All optional — absent providers degrade to safe
   * canned replies so the order loop always answers. `sender`/`ledger` are
   * supplied by the gateway itself.
   */
  dispatch?: Omit<DispatchDeps, "sender" | "ledger">;
  /**
   * Full stateful conversation engine (session + cart + real order
   * placement). When set, it drives every inbound message and its replies
   * are sent — this is the live ordering path. When absent, the gateway
   * falls back to the stateless router+dispatch path.
   */
  conversation?: ConversationEngine;
  /** Per-IP requests/minute cap (flood protection). Default 600. */
  rateLimitPerMin?: number;
}

/** Hard cap on request body size — an unbounded reader is a memory-DoS vector. */
export const MAX_BODY_BYTES = 256 * 1024;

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

export function createGateway(config: GatewayConfig): Server {
  const ledger = config.ledger ?? new MemoryLedger();
  const router = new Router(ledger);
  const phaseFor = config.phaseFor ?? (() => "idle" as const);
  // Per-IP flood protection (generous default; never trips normal traffic).
  const limiter = new RateLimiter(
    config.rateLimitPerMin ?? 600,
    60_000,
  );

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://gateway");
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
      if (req.method === "GET" && url.pathname === "/healthz") {
        return json(200, { ok: true });
      }

      // Flood protection for everything except the liveness probe.
      const ip = req.socket.remoteAddress ?? "unknown";
      if (!limiter.allow(ip, Date.now())) {
        res.setHeader?.("Retry-After", "60");
        return json(429, { error: "rate limited" });
      }

      // Early WAF: reject obvious attack signatures (SQLi/XSS/traversal/cmd-
      // injection) in the request line + User-Agent before any routing. Scans
      // only path/query/UA — never the HMAC-verified webhook body — so it can
      // never false-positive on legitimate (French) message content.
      const waf = detectThreat({
        payload: `${req.method} ${url.pathname}${url.search} ${req.headers["user-agent"] ?? ""}`,
        ip,
      });
      if (waf.threat !== "clean" && waf.confident) {
        return json(400, { error: "bad request" });
      }

      // Meta verification handshake (Cloud API webhook setup).
      if (req.method === "GET" && url.pathname === "/wa/webhook") {
        const mode = url.searchParams.get("hub.mode");
        const token = url.searchParams.get("hub.verify_token");
        const challenge = url.searchParams.get("hub.challenge") ?? "";
        if (
          mode === "subscribe" &&
          constantTimeEqual(token ?? "", config.waVerifyToken)
        ) {
          res.writeHead(200, { "Content-Type": "text/plain" });
          return res.end(challenge);
        }
        return json(403, { error: "verification failed" });
      }

      // WhatsApp inbound → Router (deterministic spine first, FR-A2).
      if (req.method === "POST" && url.pathname === "/wa/webhook") {
        const raw = await readBody(req);
        // Reject forged inbound messages: verify Meta's signature on the raw
        // body before trusting anything in it.
        if (
          config.waAppSecret &&
          !verifyMetaSignature(
            raw,
            req.headers["x-hub-signature-256"] as string | undefined,
            config.waAppSecret,
          )
        ) {
          return json(401, { error: "bad signature" });
        }
        const payload = JSON.parse(raw);
        const messages =
          payload?.entry?.[0]?.changes?.[0]?.value?.messages ?? [];
        for (const m of messages) {
          const waId: string = `+${m.from}`;
          const inbound = {
            text: m.text?.body,
            buttonId:
              m.interactive?.button_reply?.id ??
              m.interactive?.list_reply?.id,
            isVoiceNote: m.type === "audio",
          };

          if (config.conversation) {
            // Live stateful ordering path: session → cart → placement.
            const { replies } = await config.conversation.handle(waId, inbound);
            for (const reply of replies) await config.sender.sendText(waId, reply);
          } else {
            // Stateless fallback: router classifies, dispatch replies.
            const decision = router.route({ waId, ...inbound }, phaseFor(waId));
            await dispatch(decision, waId, {
              sender: config.sender,
              ledger,
              ...config.dispatch,
            });
          }
        }
        return json(200, { received: messages.length });
      }

      // StackFood observer → customer milestone (FR-S2/S3).
      if (req.method === "POST" && url.pathname === "/hooks/stackfood") {
        const body = await readBody(req);
        const signature = req.headers["x-nzela-signature"];
        if (
          typeof signature !== "string" ||
          !verifyWebhookSignature(body, signature, config.stackfoodWebhookSecret)
        ) {
          return json(401, { error: "bad signature" });
        }
        const event = JSON.parse(body) as {
          order_id: number;
          new_status: StackFoodOrderStatus;
          customer_wa_id?: string;
        };
        ledger.write({
          type: "lifecycle",
          agent: "system",
          purpose: `stackfood ${event.new_status} (order ${event.order_id})`,
          costUsd: 0,
          tkRef: config.tkRefFor?.(event.order_id),
          at: new Date(),
        });
        if (event.customer_wa_id) {
          await config.sender.sendText(
            event.customer_wa_id,
            renderMilestone(event.new_status),
          );
        }
        return json(200, { ok: true });
      }

      return json(404, { error: "not found" });
    } catch (err) {
      if (err instanceof PayloadTooLarge) {
        req.resume(); // discard the rest so the socket closes cleanly
        return json(413, { error: "payload too large" });
      }
      // Never leak internals: log server-side, return a generic message.
      return json(500, { error: "internal error" });
    }
  });
}
