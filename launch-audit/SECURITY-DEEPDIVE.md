# Security deep-dive — full-system audit & fixes

Date: 2026-12-12 · Branch: `claude/new-session-yygh5a`

Scope: every HTTP entry point, auth/signature path, crypto and persistence
layer, the StackFood/WhatsApp/analytics transports, the SMS parser, the static
frontend (generators + shipped JS + service workers), and the production
bootstrap. Methodology: manual review of the security-critical core plus two
fan-out audits across the whole tree for injection/SSRF/traversal/prototype-
pollution/ReDoS/eval/insecure-randomness and frontend XSS/secrets/SW/CSP.

**Honest framing:** this closes the concrete vulnerabilities found and adds
layered hardening. It does **not** make the system "impenetrable" — no system
is (see `docs/SECURITY.md`).

---

## Findings fixed

### CRITICAL
1. **Account takeover via phone-derived passwords.**
   `shared/stackfood-client/src/auth.ts` generated every customer's StackFood
   password deterministically from their public phone number (`Tk!` + last 6
   digits + a trivial non-secret hash), and `bootstrap.ts` wired this into
   production. Anyone knowing a customer's number could compute their password
   and log in as them (PII, addresses, order history, wallet).
   **Fix:** passwords are now generated from `crypto.randomBytes(24)` and
   stored in a durable, AES-256-GCM-encrypted `FilePasswordVault`
   (persisted so the account stays usable across restarts, never re-derivable).
   Regression-guarded + tested (`password-vault.test.ts`).

2. **Fail-open authentication on empty secrets.**
   Config defaulted `STACKFOOD_WEBHOOK_SECRET` / `WA_VERIFY_TOKEN` /
   `LIPA_INGEST_TOKEN` to `""`, `WA_APP_SECRET` to unset, and `main.ts` only
   *warned* then started anyway. With an empty secret, an HMAC is predictable
   (attacker computes `hmac(body, "")`) and the empty lipa token authenticated
   an empty header → forged payment-verifications marking real orders paid, and
   forged StackFood/WhatsApp webhooks.
   **Fix:** `verifyWebhookSignature`, `verifyMetaSignature`, lipa `tokenOk` and
   the Meta verify-token compare all **reject an empty secret**; a new
   `assertLaunchReady` **throws before binding** in production if any auth
   secret (or `DATA_ENCRYPTION_KEY`) is missing. Tested
   (`security-hardening.test.ts`, `launch-guard.test.ts`).

### HIGH
3. **JSON-LD breakout XSS.** `backend/seo-agent/src/metadata.ts` embedded
   `JSON.stringify(...)` into `<script type="application/ld+json">` without
   escaping `<`/`</script>`. A post/FAQ field containing `</script><img
   onerror=...>` would execute on the page.
   **Fix:** a single `jsonLd()` serializer escapes `< > & U+2028 U+2029` to
   `\uXXXX` at all five emit sites. Tested (`jsonld-xss.test.ts`).

### MEDIUM
4. **Unescaped title/description in generated blog HTML** (index cards,
   related-posts links) — stored XSS if a title contained markup.
   **Fix:** routed through a (now quote-aware) `esc()`.
5. **Views endpoint unhardened** — unbounded request body (memory DoS), no
   rate limiting, and it echoed internal error strings to clients.
   **Fix:** 16 KiB body cap → `413`, per-IP rate limiter → `429`, generic
   `500`, `nosniff` header, bounded dedup map. Tested (`views.test.ts`).
6. **Application WAF existed but was never wired.** `detectThreat` (the
   signature filter) was dead code relative to the live endpoints.
   **Fix:** wired as an early filter on request line + User-Agent in gateway,
   lipa and views (never the signed body).

### LOW
7. **RateLimiter key map grew unbounded** (slow memory exhaustion) → added
   stale-window eviction. Tested (`ratelimiter-eviction.test.ts`).
8. **ReDoS in the SMS amount parser** (`parsers.ts`) — polynomial backtracking
   on a crafted body (authenticated + body-capped) → bounded the inner
   quantifier.
9. **Citation href/rel not attribute-escaped** and could carry a
   `javascript:` scheme → attribute-escaped + `https:`-only `safeUrl()`.
10. **`marked` raw-HTML passthrough** of author/LLM markdown → configured
    `marked` to escape embedded raw HTML.
11. **Store files written with default permissions** → now `0600` in a `0700`
    data dir (protects plaintext stores when encryption is off).
12. **Non-constant-time Meta verify-token compare** → constant-time.
13. **StackFood numeric query params** interpolated unchecked (defensive, not
    reachable today) → coerced via `num()`.
14. **Service workers cached same-origin HTML** (cross-user leak risk on the
    authenticated `/pro` surface) → documents are now network-only, and only
    non-`private`/`no-store` static assets are cached.
15. **No CSP on the static site** → added a `Content-Security-Policy` (+
    `Cross-Origin-Opener-Policy`). Partial (`'unsafe-inline'` remains because
    pages use inline scripts); the authoritative XSS defense is the output
    encoding above, with CSP as the second layer.

## Audited and found clean (explicitly)
SSRF / unvalidated outbound (all hosts fixed or from trusted env), path
traversal (no fs path built from external input; FileKV keys are object
properties, not path segments), prototype pollution (no reachable `__proto__`
key; `JSON.parse` not spread into config), `eval`/`new Function`/`vm`,
command injection (no `child_process`), insecure randomness in security code,
and client-side leakage of Meta CAPI / GA4 secrets (confirmed server-side
only).

## Residual (needs human / infra — unchanged by code)
- Third-party penetration test.
- Managed secrets store / KMS (encryption key still lives in env).
- Edge WAF / network-DDoS layer; trusted-proxy `X-Forwarded-For` config so the
  per-IP limiter sees real client IPs behind a reverse proxy.
- Centralized security logging / alerting.
- Multi-instance: move rate-limit/replay/session state to Redis.
- The `+44` pilot WhatsApp number is published site-wide; replace with the
  business `+243` line before launch (and scrub history if it is personal).

## Verification (this change)
- `pnpm typecheck` — clean.
- `pnpm test` — **377 passed** (57 files; +21 new security regression tests).
- `pnpm security` — 290 files scanned, 0 findings (with new regression guards).
- `pnpm audit --prod` — no known vulnerabilities.
