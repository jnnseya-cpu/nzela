import { randomBytes } from "node:crypto";
import { FileKV } from "@nzela/persistence";
import type { StackFoodClient } from "./client.js";
import { StackFoodHttpError } from "./client.js";

/**
 * Identity strategy — Integration Spec §2: one StackFood customer per
 * WhatsApp number. On first order the Adapter auto-provisions an account
 * keyed to the customer's wa_id; passwords live only in the secrets vault,
 * customers never see them.
 */

export interface TokenCache {
  /** Key convention: `token:cust:<wa_id>`. */
  get(key: string): Promise<string | undefined>;
  set(key: string, token: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export class MemoryTokenCache implements TokenCache {
  private readonly store = new Map<string, string>();
  async get(key: string): Promise<string | undefined> {
    return this.store.get(key);
  }
  async set(key: string, token: string): Promise<void> {
    this.store.set(key, token);
  }
  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

/**
 * Durable token cache — customer bearer tokens survive a restart, so a
 * single gateway instance doesn't re-login every customer (and hammer
 * StackFood's /auth/login) after every deploy or crash. File-backed via the
 * same atomic FileKV used for the money-critical stores. Tokens are
 * re-obtainable secrets (a lost/expired token just triggers a fresh login),
 * so file persistence is acceptable for single-instance production; a
 * multi-instance deploy puts Redis behind this same interface.
 */
export class FileTokenCache implements TokenCache {
  private readonly kv: FileKV;
  /** `encryptionKey` (32-byte base64/hex) encrypts tokens at rest (AES-GCM). */
  constructor(path: string, encryptionKey?: string | Buffer) {
    this.kv = new FileKV(path, { encryptionKey });
  }
  async get(key: string): Promise<string | undefined> {
    return this.kv.get<string>(key);
  }
  async set(key: string, token: string): Promise<void> {
    this.kv.set(key, token);
  }
  async delete(key: string): Promise<void> {
    this.kv.delete(key);
  }
}

export interface PasswordVault {
  /** Returns the stored password for the wa_id, generating on first use. */
  passwordFor(waId: string): Promise<string>;
}

/**
 * In-memory PasswordVault for dev/test. Generates a CRYPTOGRAPHICALLY RANDOM
 * strong password per wa_id on first use and remembers it for the process
 * lifetime. It is NOT derived from the wa_id — a password that can be computed
 * from the customer's (public) phone number is an account-takeover primitive.
 * Not durable across restarts, so it is for dev/test only; production uses
 * `FilePasswordVault` (durable + encrypted at rest).
 */
export class InMemoryPasswordVault implements PasswordVault {
  private readonly store = new Map<string, string>();
  async passwordFor(waId: string): Promise<string> {
    const existing = this.store.get(waId);
    if (existing) return existing;
    const pw = generatePassword();
    this.store.set(waId, pw);
    return pw;
  }
}

/**
 * Durable, encrypted-at-rest PasswordVault — the production implementation.
 * Each customer's StackFood password is generated once from a CSPRNG and
 * persisted (AES-256-GCM via FileKV when an encryption key is supplied), so
 * it SURVIVES A RESTART while never being derivable from the phone number.
 * Because the password is random and stored (not re-derivable), persistence
 * is mandatory: losing it would lock the customer's auto-provisioned account.
 */
export class FilePasswordVault implements PasswordVault {
  private readonly kv: FileKV;
  /** `encryptionKey` (32-byte base64/hex) encrypts passwords at rest. */
  constructor(path: string, encryptionKey?: string | Buffer) {
    this.kv = new FileKV(path, { encryptionKey });
  }
  async passwordFor(waId: string): Promise<string> {
    const key = `pw:${waId}`;
    const existing = this.kv.get<string>(key);
    if (existing) return existing;
    const pw = generatePassword();
    this.kv.set(key, pw);
    return pw;
  }
}

/**
 * A strong, unguessable password: 24 bytes of CSPRNG entropy (base64url) plus
 * a fixed symbol/letter/digit so it always satisfies StackFood's complexity
 * rules. The entropy — not the shape — is what makes it secure.
 */
function generatePassword(): string {
  const entropy = randomBytes(24).toString("base64url");
  return `Tk!9${entropy}`;
}

/** Synthetic e-mail per §2: `<phone>@wa.tunakula.com` (no leading +). */
export function emailForWaId(waId: string): string {
  return `${waId.replace(/^\+/, "")}@wa.tunakula.com`;
}

export const tokenCacheKey = (waId: string): string => `token:cust:${waId}`;

export class CustomerAuthProvisioner {
  constructor(
    private readonly client: StackFoodClient,
    private readonly cache: TokenCache,
    private readonly vault: PasswordVault,
  ) {}

  /**
   * Returns a bearer token for the wa_id: cached when warm; login when the
   * account exists; register-then-login on first contact. A 401/403 on
   * login for an unknown account falls through to registration.
   */
  async tokenFor(waId: string): Promise<string> {
    const cached = await this.cache.get(tokenCacheKey(waId));
    if (cached) return cached;

    const password = await this.vault.passwordFor(waId);
    let token: string;
    try {
      token = await this.login(waId, password);
    } catch (err) {
      if (err instanceof StackFoodHttpError && err.status < 500) {
        await this.register(waId, password);
        token = await this.login(waId, password);
      } else {
        throw err;
      }
    }
    await this.cache.set(tokenCacheKey(waId), token);
    return token;
  }

  /** Drop a cached token after a 401 so the next call re-authenticates. */
  async invalidate(waId: string): Promise<void> {
    await this.cache.delete(tokenCacheKey(waId));
  }

  private async login(waId: string, password: string): Promise<string> {
    const res = await this.client.request<{ token: string }>(`/auth/login`, {
      method: "POST",
      body: { phone: waId, password },
    });
    return res.token;
  }

  private async register(waId: string, password: string): Promise<void> {
    await this.client.request(`/auth/register`, {
      method: "POST",
      body: {
        f_name: "Client",
        l_name: "WhatsApp",
        phone: waId,
        email: emailForWaId(waId),
        password,
      },
    });
  }
}
