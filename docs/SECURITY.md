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
  body; Lipa ingest and the Meta verify-token guarded by a constant-time
  compare. Forged requests are rejected before any processing.
- **Fail-closed authentication:** every signature/token check **rejects an
  empty secret** (an empty-key HMAC is forgeable), and the production entry
  point (`assertLaunchReady`) **refuses to start** when any auth secret — or
  the at-rest encryption key — is missing. A half-configured deploy cannot
  come up fail-open.
- **Unguessable customer credentials:** each customer's StackFood password is
  generated from a CSPRNG and **persisted encrypted at rest** — never derived
  from the (public) phone number, so knowing a number reveals nothing.
- **DoS resistance:** bounded request bodies (256 KiB gateway / 64 KiB lipa /
  16 KiB views → `413`, memory stays bounded) and **per-IP rate limiting**
  (`429` + `Retry-After`) with automatic eviction of stale keys. SMS parsing
  uses bounded regexes (no catastrophic backtracking).
- **Application WAF:** a deterministic signature filter (`detectThreat`) runs
  on the request line + User-Agent of every gateway/lipa/views request and
  rejects obvious SQLi / XSS / traversal / command-injection probes early —
  it never scans the signed webhook body, so legitimate message content can't
  trip it.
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
- **No information leakage:** every `500` (all services, including views)
  returns a generic message (no stack/internal detail); hardened response
  headers (`nosniff`, `no-store`, `no-referrer`); the static site sets
  `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, a
  **Content-Security-Policy** (confines script/connect/frame origins; blocks
  plugin, base-tag and framing abuse), and `Cross-Origin-Opener-Policy`.
- **Output encoding (XSS):** all generated HTML is escaped at every
  interpolation point; **JSON-LD is serialized with a `</script>`-safe
  encoder**; blog link hrefs are scheme-validated (`https:` only); author
  markdown is rendered with raw-HTML passthrough disabled.
- **File permissions:** durable stores (tokens, passwords, balances, PII) are
  written `0600` in a `0700` data directory, so other local users can't read
  them even when at-rest encryption is off.
- **Transport:** TLS everywhere; TLS-disabling is blocked by the scanner.

## What still raises the bar further (honest, not yet done)
- A third-party **penetration test** (self-certification is not security).
- A **managed secrets store / KMS** (the encryption key currently lives in env).
- An **edge WAF / DDoS** layer in front of the services — the app-level WAF and
  rate limits are real but are not a network-layer DDoS defense, and behind a
  reverse proxy the per-IP limiter needs a trusted `X-Forwarded-For` config to
  see true client IPs.
- Tightening the CSP to drop `'unsafe-inline'` (the pages still use inline
  `<script>`/`<style>`; the authoritative XSS defense today is output encoding,
  with CSP as the second layer).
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
