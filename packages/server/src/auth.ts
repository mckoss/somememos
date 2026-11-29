// Access (PLAN.md section 7, "Access"): a bearer token on every request.
//
// The first version is a single-user server: its tokens come from the
// environment and each grants the one implicit owner. Routes only ever see
// `Authorizer.authorize(request) → { userId } | null`, and brains record
// their owner (`server_brains.owner_id`), so real accounts can replace the
// token check without changing the routes or the data.

//
// Accounts mode (./accounts.ts) authorizes a request by a client token
// (`Authorization: Bearer smm_…`) or a session cookie; `userId` is then the
// account's id, and brains are scoped to it.

import { createHash, timingSafeEqual } from 'node:crypto';
import type { AccountInfo, Accounts, ClientInfo } from './accounts.js';
import { HttpError } from './errors.js';

/**
 * The one user of a single-user server. Brains with this owner have no
 * account: a single-user server reaches only them, an accounts server none
 * of them (until the owner's account adopts them).
 */
export const OWNER_ID = 'owner';

/**
 * The session cookie of accounts mode, by its plain name: over https it is
 * `__Host-somememos_session` (`cookieName`).
 */
export const SESSION_COOKIE = 'somememos_session';

/** True when `url` is plain-http localhost (tests): cookies then go without `Secure` or `__Host-`. */
export function insecureLocal(url: URL): boolean {
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

/**
 * A cookie's name on the site of `url`: `__Host-<name>` wherever cookies are
 * `Secure` (everywhere but plain-http localhost), so that only this host,
 * over https, can set it; a sibling subdomain or a plain-http response
 * cannot plant one. The plain name is never read there.
 */
export function cookieName(url: URL, name: string): string {
  return insecureLocal(url) ? name : `__Host-${name}`;
}

/** Every value of cookie `name` in the request, in order. */
export function cookieValues(request: Request, name: string): string[] {
  const header = request.headers.get('cookie');
  if (!header) return [];
  const values: string[] = [];
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) values.push(part.slice(i + 1).trim());
  }
  return values;
}

/**
 * The value of this site's cookie `name` (by its plain name; see
 * `cookieName`), or null. A request that carries it more than once is
 * refused (400 `duplicate-cookie`): which one the browser meant is unknown,
 * and a second one is how a planted cookie would show.
 */
export function siteCookie(request: Request, name: string): string | null {
  const values = cookieValues(request, cookieName(new URL(request.url), name));
  if (values.length > 1) {
    throw new HttpError(
      400,
      'duplicate-cookie',
      "the request carries this site's cookie more than once: clear this site's cookies and sign in again",
    );
  }
  return values[0] || null;
}

export interface Principal {
  /** The owner brains are scoped to: `OWNER_ID`, or an account id. */
  readonly userId: string;
  /** How the request was authorized. Absent: the environment token (single-user). */
  readonly via?: 'session' | 'token';
  readonly account?: AccountInfo;
  /** The authenticated client (accounts mode). */
  readonly client?: ClientInfo;
}

export interface Authorizer {
  /** The user a request acts for, or null when it carries no valid credential. */
  authorize(
    request: Request,
    info?: { readonly clientAddress?: string },
  ): Principal | null | Promise<Principal | null>;
}

/**
 * Accounts mode: a client token in the `Authorization` header, else the
 * session cookie. A request with an `Authorization` header is judged by it
 * alone (a bad token never falls back to a cookie). With `allowedEmails`
 * (`SOMEMEMOS_ALLOWED_EMAILS`), an account whose address is not on the list
 * is refused on every request, by session or token alike: taking an address
 * off the list cuts its account off at once, and putting it back restores it.
 */
export function accountsAuthorizer(
  accounts: Accounts,
  allowedEmails: readonly string[] | null = null,
): Authorizer {
  const allowed = (account: AccountInfo) =>
    allowedEmails === null || allowedEmails.includes(account.email.toLowerCase());
  return {
    async authorize(request, info = {}) {
      const address = info.clientAddress ?? 'unknown';
      if (request.headers.has('authorization')) {
        const token = bearerToken(request);
        if (token === null) return null;
        const found = await accounts.tokenClient(token, address);
        return found && allowed(found.account)
          ? { userId: found.account.id, via: 'token', ...found }
          : null;
      }
      const cookie = siteCookie(request, SESSION_COOKIE);
      if (cookie === null) return null;
      const found = await accounts.session(cookie, address);
      return found && allowed(found.account)
        ? { userId: found.account.id, via: 'session', account: found.account, client: found.client }
        : null;
    },
  };
}

/**
 * Counts requests per key in fixed one-minute windows: the per-account
 * request limit and the per-address limit of the sign-in endpoints. In
 * memory, per process.
 */
export class WindowLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private windowStart = 0;
  private readonly counts = new Map<string, number>();

  constructor(limit: number, options: { windowMs?: number; now?: () => number } = {}) {
    this.limit = limit;
    this.windowMs = options.windowMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  private roll(): number {
    const t = this.now();
    if (t - this.windowStart >= this.windowMs) {
      this.windowStart = t;
      this.counts.clear();
    }
    return t;
  }

  private wait(t: number): number {
    return Math.max(1, Math.ceil((this.windowStart + this.windowMs - t) / 1000));
  }

  /** Counts one request for `key`; the seconds to wait when it is over the limit, else 0. */
  take(key: string): number {
    const t = this.roll();
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    return n <= this.limit ? 0 : this.wait(t);
  }

  /** The seconds to wait when `key` has used up its window, else 0; counts nothing. */
  peek(key: string): number {
    const t = this.roll();
    return (this.counts.get(key) ?? 0) < this.limit ? 0 : this.wait(t);
  }
}

/** SHA-256 digests of the accepted tokens. */
export interface TokenSet {
  readonly digests: readonly Buffer[];
}

/** Raw tokens shorter than this are refused: a bearer token must not be guessable. */
export const MIN_TOKEN_LENGTH = 24;

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

/** Parses `SOMEMEMOS_TOKEN`: comma-separated raw tokens or `sha256:<hex>` digests. */
export function parseTokens(text: string): { tokens: TokenSet; problems: string[] } {
  const digests: Buffer[] = [];
  const problems: string[] = [];
  const entries = text
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t !== '');
  entries.forEach((entry, i) => {
    const which = entries.length > 1 ? `entry ${i + 1}` : 'the token';
    const hashed = /^sha256:(.*)$/i.exec(entry);
    if (hashed) {
      const hex = (hashed[1] as string).trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(hex)) {
        problems.push(`${which} starts with sha256: but is not followed by 64 hex digits`);
      } else digests.push(Buffer.from(hex, 'hex'));
    } else if (entry.length < MIN_TOKEN_LENGTH) {
      problems.push(`${which} is shorter than ${MIN_TOKEN_LENGTH} characters`);
    } else if (/\s/.test(entry)) {
      problems.push(`${which} contains whitespace`);
    } else {
      digests.push(sha256(entry));
    }
  });
  return { tokens: { digests }, problems };
}

/** `sha256:<hex>` for a raw token: the form to put in `SOMEMEMOS_TOKEN` instead of the token. */
export function hashToken(token: string): string {
  return `sha256:${sha256(token).toString('hex')}`;
}

/** The bearer token of a request, or null. */
export function bearerToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return m ? (m[1] as string) : null;
}

/** True when `token` matches one of `tokens`. Compares every digest, in constant time. */
export function tokenMatches(tokens: TokenSet, token: string): boolean {
  const presented = sha256(token);
  let match = false;
  for (const digest of tokens.digests) {
    // Equal lengths (32 bytes) always; `|` so every digest is compared.
    match = timingSafeEqual(presented, digest) || match;
  }
  return match;
}

/** The single-user authorizer: any configured token is the owner. */
export function tokenAuthorizer(tokens: TokenSet): Authorizer {
  return {
    authorize(request) {
      const token = bearerToken(request);
      if (token === null || tokens.digests.length === 0) return null;
      return tokenMatches(tokens, token) ? { userId: OWNER_ID } : null;
    },
  };
}

export interface FailureLimiterOptions {
  /** The window failures are counted over, in milliseconds. Default 10 minutes. */
  readonly windowMs?: number;
  /** Failures one address may make in a window before it is throttled. Default 20. */
  readonly perAddress?: number;
  /**
   * Failures all addresses together may make in a window. Past it, every
   * address that has failed at least once in the window is throttled; an
   * address with no failures is not. Default 200.
   */
  readonly total?: number;
  /** How far apart a throttled address's requests are spaced, in milliseconds. Default 1 s. */
  readonly spacingMs?: number;
  /**
   * The longest a throttled address's request may queue for its turn, in
   * milliseconds; a request that would wait longer is refused unchecked.
   * Default 30 s.
   */
  readonly maxQueueMs?: number;
  readonly now?: () => number;
}

/** What to do with a request before its token is checked. */
export type Admission =
  | { readonly kind: 'check'; readonly delayMs: number }
  | { readonly kind: 'refuse'; readonly retryAfter: number };

/**
 * Throttles failed authentication (security review 2026-11-27, finding 3).
 *
 * Failures are counted per client address and in total over a fixed window.
 * A valid token is never refused because of other clients' failures: an
 * address that has not failed in the window is never slowed or refused, and
 * every admitted request has its token compared, so the owner gets in.
 *
 * Guessing is bounded by spacing instead of by refusal. Once an address is
 * over its own limit (or the total limit is reached and the address has
 * failed in this window), each of its requests waits for a turn, `spacingMs`
 * apart, before its token is compared at all. That address therefore learns
 * at most one guess's result per `spacingMs`, however many connections it
 * opens, and giving up on a slow answer teaches it nothing because the
 * comparison has not happened yet. Its failed attempts answer 429 instead of
 * 401. A request whose turn would be more than `maxQueueMs` away is refused
 * with 429 without comparing, which only an address flooding its own queue
 * can cause. In memory: a restart forgets, which is acceptable for a
 * single-user server.
 */
export class FailureLimiter {
  private readonly windowMs: number;
  private readonly perAddress: number;
  private readonly total: number;
  private readonly spacingMs: number;
  private readonly maxQueueMs: number;
  private readonly now: () => number;
  private windowStart = 0;
  private readonly counts = new Map<string, number>();
  private readonly nextTurn = new Map<string, number>();
  private all = 0;

  constructor(options: FailureLimiterOptions = {}) {
    this.windowMs = options.windowMs ?? 10 * 60_000;
    this.perAddress = options.perAddress ?? 20;
    this.total = options.total ?? 200;
    this.spacingMs = options.spacingMs ?? 1000;
    this.maxQueueMs = options.maxQueueMs ?? 30_000;
    this.now = options.now ?? Date.now;
  }

  private roll(): void {
    const t = this.now();
    if (t - this.windowStart >= this.windowMs) {
      this.windowStart = t;
      this.counts.clear();
      this.nextTurn.clear();
      this.all = 0;
    }
  }

  /** True when `address`'s requests are spaced out (and its failures answer 429). */
  throttled(address: string): boolean {
    this.roll();
    const mine = this.counts.get(address) ?? 0;
    return mine >= this.perAddress || (this.all >= this.total && mine > 0);
  }

  /** Seconds until the window ends: the `Retry-After` for a throttled address's failure. */
  retryAfter(): number {
    this.roll();
    return Math.max(1, Math.ceil((this.windowStart + this.windowMs - this.now()) / 1000));
  }

  /**
   * Admits a request from `address` before its token is checked: at once,
   * after a delay (its turn), or refused when its turn is too far away.
   */
  admit(address: string): Admission {
    if (!this.throttled(address)) return { kind: 'check', delayMs: 0 };
    const t = this.now();
    const turn = Math.max(t, this.nextTurn.get(address) ?? 0);
    const delayMs = turn - t;
    if (delayMs > this.maxQueueMs) {
      return { kind: 'refuse', retryAfter: Math.max(1, Math.ceil(delayMs / 1000)) };
    }
    this.nextTurn.set(address, turn + this.spacingMs);
    return { kind: 'check', delayMs };
  }

  fail(address: string): void {
    this.roll();
    this.counts.set(address, (this.counts.get(address) ?? 0) + 1);
    this.all++;
  }
}
