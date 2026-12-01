# Security

## The honest headline
This platform is built for **defense-in-depth and least-privilege**, and an
**automated pipeline continuously finds and helps fix** security issues and
bugs. It is **not — and cannot be — "impenetrable" or "hacker-proof."** No
software is. Anyone who tells you otherwise is selling something. What we do is
make a successful attack materially harder, detectable, and recoverable, and
keep the bar rising automatically on every change.

## Automated issue / bug / vulnerability pipeline
Every push and PR runs (see `.github/workflows/`):
1. **`pnpm verify`** — strict TypeScript typecheck (`noUncheckedIndexedAccess`)
   + the full test suite (money-path, auth, replay, encryption, HTTP hardening).
   A regression fails the build.
2. **`pnpm security`** (`scripts/security-audit.mjs`) — zero-dep static scan that
   **fails the build** on: committed secrets or `.env` files, `eval`/`new
   Function`, `@ts-ignore`/`eslint-disable`/`any` in production source, disabled
   TLS, plaintext-HTTP outbound calls, and **removal of any security control**
   (body-size caps, rate limiters, signature verification, at-rest encryption).
3. **`pnpm audit --prod`** — fails on any known production-dependency vulnerability.
4. **CodeQL** (`codeql.yml`) — GitHub-native SAST (security-extended) on push/PR
   and weekly.
5. **Dependabot** (`dependabot.yml`) — opens dependency/Action/Docker update PRs
   automatically; CI gates them, so a fix merges only if everything stays green.

The *fixing* loop: Dependabot proposes fixes → CI's security job verifies them →
merge only on green. New classes of bug are blocked at the gate, not after.

## Defense-in-depth controls (in code, test-covered)
- **Authentication of inbound traffic:** WhatsApp `X-Hub-Signature-256` and
  StackFood `X-NZELA-Signature` verified with **constant-time** HMAC on the raw
  body; Lipa ingest guarded by a constant-time shared-token compare. Forged
  requests are rejected before any processing.
- **DoS resistance:** bounded request bodies (256 KiB gateway / 64 KiB lipa →
  `413`, memory stays bounded) and **per-IP rate limiting** (`429` + `Retry-After`).
- **Money-path integrity:** server-authoritative pricing (a client can never set
  a price), idempotent order placement (no double-charge), payment **replay
  burn** (no double-credit), asymmetric no-underpayment tolerance.
- **Least privilege & isolation:** per-customer StackFood tokens (no shared prod
  token); installation-scoped trend-intelligence storage (a read never resolves
  another tenant's rows); typed action firewall (a model output can't become a
  privileged action); approval binding (no self-approval of a live change) +
  re-authorisation at execution.
- **Secrets & data at rest:** secrets live only in the environment (never
  committed — enforced by the scanner); optional **AES-256-GCM at-rest
  encryption** (authenticated: tamper is detected, wrong key fails loudly).
- **No information leakage:** `500`s return a generic message (no stack/internal
  detail); hardened response headers (`nosniff`, `no-store`, `no-referrer`);
  the static site sets `X-Content-Type-Options`, `X-Frame-Options`,
  `Referrer-Policy`.
- **Transport:** TLS everywhere; TLS-disabling is blocked by the scanner.

## What still raises the bar further (honest, not yet done)
- A third-party **penetration test** (self-certification is not security).
- A **managed secrets store / KMS** (the encryption key currently lives in env).
- An **edge WAF / DDoS** layer in front of the services (app-level limits are
  not a network DDoS defense).
- Centralized **security logging/alerting** and anomaly detection.
- For multi-instance: move rate-limit/replay/session state to Redis so limits
  hold across instances.

## Reporting a vulnerability
Email the maintainer (see repo owner) with steps to reproduce. Please do not
open a public issue for an unpatched vulnerability. We aim to acknowledge
quickly and fix verified reports on a priority track.

## Our promise
We will keep hardening and automating. We will **never** claim the platform is
unhackable, and we will state plainly what is protected, what is detected, and
what still needs work.
