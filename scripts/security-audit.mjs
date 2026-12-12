#!/usr/bin/env node
// Automated security + quality scanner (zero-dependency, offline, deterministic).
// Finds classes of issues/bugs automatically and FAILS the build (exit 1) on any
// hard finding, so regressions can never merge. Runs in CI and locally:
//   node scripts/security-audit.mjs
//
// This is detection + regression-guarding. The *fixing* side is: Dependabot
// (auto dependency-update PRs), CodeQL (SAST), and this gate blocking merges.
// It makes the platform materially harder to attack — it does NOT make any
// system "impenetrable"; no system is.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const ROOT = new URL("..", import.meta.url).pathname;
const findings = [];
const fail = (check, file, detail) => findings.push({ check, file, detail });

/** Tracked files, via git (so we audit exactly what ships, not local junk). */
function tracked() {
  return execSync("git ls-files", { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
}
const files = tracked();
const read = (f) => { try { return readFileSync(ROOT + f, "utf8"); } catch { return ""; } };
const isSrc = (f) =>
  /^(backend|shared|trend-intel)\/.+\.ts$/.test(f) && !f.endsWith(".test.ts");
// This scanner necessarily contains the very patterns it hunts for (TLS,
// secrets, etc.), so it must exclude itself from every content scan or it
// flags its own rule/detail strings.
const SELF = "scripts/security-audit.mjs";
const isAnySrc = (f) =>
  /\.(ts|js|mjs|cjs)$/.test(f) && !f.includes("node_modules") && f !== SELF;

// 1. No committed env files (only the example).
for (const f of files) {
  if (/(^|\/)\.env(\.|$)/.test(f) && f !== ".env.example") fail("committed-env-file", f, "environment file committed");
}

// 2. High-signal committed secrets (low false-positive patterns).
const SECRET_PATTERNS = [
  [/-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/, "private key"],
  [/AKIA[0-9A-Z]{16}/, "AWS access key id"],
  [/xox[baprs]-[0-9A-Za-z-]{10,}/, "Slack token"],
  [/gh[pousr]_[0-9A-Za-z]{30,}/, "GitHub token"],
  [/AIza[0-9A-Za-z_\-]{35}/, "Google API key"],
  [/sk-[A-Za-z0-9]{32,}/, "OpenAI-style secret key"],
];
for (const f of files) {
  if (f === "scripts/security-audit.mjs" || f.endsWith(".md")) continue; // this file + docs name the patterns
  const c = read(f);
  for (const [re, what] of SECRET_PATTERNS) if (re.test(c)) fail("committed-secret", f, what);
}

// 3. Dangerous dynamic execution + type/lint suppression in production source.
for (const f of files.filter(isSrc)) {
  const c = read(f);
  if (/\beval\s*\(/.test(c)) fail("eval", f, "eval() in production source");
  if (/\bnew\s+Function\s*\(/.test(c)) fail("new-function", f, "new Function() in production source");
  if (/@ts-ignore|@ts-nocheck/.test(c)) fail("ts-suppression", f, "@ts-ignore/@ts-nocheck");
  if (/eslint-disable/.test(c)) fail("eslint-disable", f, "eslint-disable");
  if (/:\s*any\b|<any>|as any\b/.test(c)) fail("any-type", f, "`any` in production source");
}

// 4. TLS must never be disabled.
for (const f of files.filter(isAnySrc)) {
  const c = read(f);
  if (/rejectUnauthorized\s*:\s*false/.test(c)) fail("tls-disabled", f, "rejectUnauthorized:false");
  if (/NODE_TLS_REJECT_UNAUTHORIZED/.test(c)) fail("tls-env", f, "NODE_TLS_REJECT_UNAUTHORIZED referenced");
}

// 5. No plaintext HTTP for outbound calls (https only).
for (const f of files.filter(isSrc)) {
  const c = read(f);
  if (/\b(?:fetch|request)\s*\(\s*[`'"]http:\/\//.test(c)) fail("insecure-http", f, "outbound call over http://");
}

// 6. Regression guards: the security controls must stay present.
const must = [
  ["backend/gateway/src/server.ts", /MAX_BODY_BYTES/, "gateway body-size cap removed"],
  ["backend/gateway/src/server.ts", /RateLimiter/, "gateway rate limiter removed"],
  ["backend/gateway/src/server.ts", /verifyMetaSignature/, "gateway inbound signature check removed"],
  ["backend/gateway/src/webhook.ts", /timingSafeEqual/, "constant-time compare removed from webhook verify"],
  ["backend/lipa-ingest/src/server.ts", /MAX_BODY_BYTES/, "lipa body-size cap removed"],
  ["backend/lipa-ingest/src/server.ts", /RateLimiter/, "lipa rate limiter removed"],
  ["backend/lipa-ingest/src/server.ts", /timingSafeEqual/, "lipa token compare not constant-time"],
  ["shared/persistence/src/crypto.ts", /aes-256-gcm/, "at-rest AES-GCM removed"],
  // Fail-closed auth: empty secrets must never validate (forgeable otherwise).
  ["backend/gateway/src/webhook.ts", /if\s*\(\s*!secret\s*\)\s*return false/, "empty-secret fail-closed guard removed (HMAC verify)"],
  ["backend/gateway/src/webhook.ts", /if\s*\(\s*!appSecret\s*\)\s*return false/, "empty-secret fail-closed guard removed (Meta verify)"],
  ["backend/lipa-ingest/src/server.ts", /if\s*\(\s*!expected\s*\)\s*return false/, "empty-token fail-closed guard removed (lipa)"],
  ["backend/server/src/config.ts", /assertLaunchReady/, "production launch-readiness guard removed"],
  // Unguessable customer credentials: random + persisted, never phone-derived.
  ["shared/stackfood-client/src/auth.ts", /randomBytes/, "CSPRNG password generation removed"],
  ["shared/stackfood-client/src/auth.ts", /FilePasswordVault/, "durable password vault removed"],
  ["backend/server/src/bootstrap.ts", /FilePasswordVault/, "production wired off the durable password vault"],
  // Safe JSON-LD serialization (no </script> breakout).
  ["backend/seo-agent/src/metadata.ts", /\\\\u003c/, "JSON-LD HTML-escape removed (XSS breakout risk)"],
  // Views endpoint hardening.
  ["backend/views/src/server.ts", /MAX_BODY_BYTES/, "views body-size cap removed"],
  ["backend/views/src/server.ts", /RateLimiter/, "views rate limiter removed"],
];
for (const [f, re, msg] of must) {
  if (!re.test(read(f))) fail("control-missing", f, msg);
}

// 7. The guessable, phone-derived password MUST NOT come back.
{
  const c = read("shared/stackfood-client/src/auth.ts");
  if (/function synthesizePassword/.test(c)) {
    fail("weak-credential", "shared/stackfood-client/src/auth.ts", "phone-derived password generator reintroduced");
  }
}
// Production must not wire the in-memory (non-durable) password vault.
{
  const c = read("backend/server/src/bootstrap.ts");
  if (/new InMemoryPasswordVault/.test(c)) {
    fail("weak-credential", "backend/server/src/bootstrap.ts", "non-durable InMemoryPasswordVault wired in production");
  }
}

// --- report ---
if (findings.length === 0) {
  console.log(`✅ security-audit: ${files.length} tracked files scanned — no findings.`);
  process.exit(0);
}
console.error(`❌ security-audit: ${findings.length} finding(s):`);
for (const x of findings) console.error(`  [${x.check}] ${x.file} — ${x.detail}`);
process.exit(1);
