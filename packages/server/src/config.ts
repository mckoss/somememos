// Server configuration from environment variables, validated once at
// startup. A server without `DATABASE_URL` still serves the offline web app;
// its API then answers 503 (the web app works without a server).
//
//   DATABASE_URL         postgres://… — the server's database. Unset: no API.
//   SOMEMEMOS_DATA_DIR   where brains' git repositories live (`<dir>/brains/<id>/`).
//                        Required with DATABASE_URL. Put it on a persistent volume.
//   SOMEMEMOS_TOKEN      the bearer token(s), comma-separated. Each is a raw token of
//                        at least 24 characters, or `sha256:<64 hex>`, the SHA-256 of
//                        one, so the raw token need not sit in the environment.
//                        Required with DATABASE_URL.
//                        Single-user mode only (ignored, with a warning, in accounts mode).
//   PORT                 the HTTP port (read by adapter-node itself; checked here).
//   SOMEMEMOS_MAX_PAGE   optional: mutations per sync response page (default 2000).
//
// Accounts mode (PLAN.md section 8, "Sign-in and client tokens") is on when
// both of these are set; with neither, the server is single-user, as before:
//
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET   the Google OAuth client.
//   SOMEMEMOS_ALLOWED_EMAILS   optional: comma-separated addresses; only they may sign in.
//   SOMEMEMOS_OWNER_EMAIL      optional: the account with this verified address adopts
//                              the brains a single-user server left (no owner).
//   SOMEMEMOS_LIMIT_BRAINS, SOMEMEMOS_LIMIT_NOTES, SOMEMEMOS_LIMIT_NAME_RECORDS, SOMEMEMOS_LIMIT_BYTES,
//   SOMEMEMOS_LIMIT_EVENTS,
//   SOMEMEMOS_LIMIT_REQUESTS, SOMEMEMOS_LIMIT_AUTH_REQUESTS   per-account limits and the
//                              per-address limit of the sign-in endpoints (`DEFAULT_LIMITS`).
//   SOMEMEMOS_SESSION_MAX_DAYS optional: a session's absolute lifetime in days (default 180),
//                              beside the 30 days without use that also end it.
//   ADDRESS_HEADER             adapter-node's client address header; accounts mode warns at
//                              start-up when it is unset (docs/deploy.md).
//   SOMEMEMOS_OIDC_ISSUER      TEST ONLY: an OpenID Connect issuer in place of Google's
//                              (a local stub). http is allowed only for localhost.

import { isAbsolute, resolve } from 'node:path';
import { type TokenSet, parseTokens } from './auth.js';

/** `single`: one owner, the environment token. `accounts`: Google sign-in, sessions and client tokens. */
export type AuthMode = 'single' | 'accounts';

/** Google's issuer; `SOMEMEMOS_OIDC_ISSUER` replaces it in tests. */
export const GOOGLE_ISSUER = 'https://accounts.google.com';

export interface OidcConfig {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

/** Limits per account (accounts mode), and of the unauthenticated sign-in endpoints per address. */
export interface Limits {
  /** Second brains per account. */
  readonly brains: number;
  /** Notes with text, over all the account's brains. */
  readonly notes: number;
  /** Accepted name records (creates, renames, moves, deletes), over all the account's brains. */
  readonly nameRecords: number;
  /** Bytes of note text stored, over all the account's brains. */
  readonly bytes: number;
  /** Stored events (reads, edits, …; not name records), over all the account's brains. */
  readonly events: number;
  /** API requests per minute per account. */
  readonly requestsPerMinute: number;
  /** Requests per minute per address to the sign-in and device endpoints. */
  readonly authRequestsPerMinute: number;
}

export const DEFAULT_LIMITS: Limits = Object.freeze({
  brains: 100,
  notes: 100_000,
  nameRecords: 1_000_000,
  bytes: 5 * 1024 * 1024 * 1024,
  events: 10_000_000,
  requestsPerMinute: 600,
  authRequestsPerMinute: 30,
});

/** A session's absolute lifetime, in days, unless `SOMEMEMOS_SESSION_MAX_DAYS` says otherwise. */
export const DEFAULT_SESSION_MAX_DAYS = 180;

const LIMIT_VARS: readonly (readonly [keyof Limits, string])[] = [
  ['brains', 'SOMEMEMOS_LIMIT_BRAINS'],
  ['notes', 'SOMEMEMOS_LIMIT_NOTES'],
  ['nameRecords', 'SOMEMEMOS_LIMIT_NAME_RECORDS'],
  ['bytes', 'SOMEMEMOS_LIMIT_BYTES'],
  ['events', 'SOMEMEMOS_LIMIT_EVENTS'],
  ['requestsPerMinute', 'SOMEMEMOS_LIMIT_REQUESTS'],
  ['authRequestsPerMinute', 'SOMEMEMOS_LIMIT_AUTH_REQUESTS'],
];

export interface ServerConfig {
  /** Null when `DATABASE_URL` is unset: the API is off. */
  readonly databaseUrl: string | null;
  /** Absolute. Null without a database. */
  readonly dataDir: string | null;
  readonly tokens: TokenSet;
  readonly port: number | null;
  /** Mutations per sync response page. */
  readonly pageSize: number;
  /** Defaults to `single` (tests and older callers). */
  readonly mode?: AuthMode;
  /** Accounts mode: the OpenID Connect client. */
  readonly oidc?: OidcConfig | null;
  /** Accounts mode: lower-cased addresses allowed to sign in; null: anyone. */
  readonly allowedEmails?: readonly string[] | null;
  /** Accounts mode: the lower-cased address whose account adopts ownerless brains. */
  readonly ownerEmail?: string | null;
  readonly limits?: Limits;
  /** Accounts mode: days a session lasts from sign-in, however much it is used. Default 180. */
  readonly sessionMaxDays?: number;
  /** Things worth logging at start-up that are not errors (no secrets). */
  readonly warnings?: readonly string[];
}

export type ConfigResult =
  | { readonly ok: true; readonly config: ServerConfig }
  | { readonly ok: false; readonly problems: readonly string[] };

/** Reads and validates the server's configuration. Never echoes a secret. */
export function loadServerConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ConfigResult {
  const problems: string[] = [];
  const raw = (name: string): string | null => {
    const v = env[name];
    return v === undefined || v.trim() === '' ? null : v.trim();
  };

  const databaseUrl = raw('DATABASE_URL');
  if (databaseUrl !== null) {
    let url: URL | null = null;
    try {
      url = new URL(databaseUrl);
    } catch {
      problems.push(
        'DATABASE_URL is not a URL (expected postgres://user:password@host:port/database)',
      );
    }
    if (url && url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
      problems.push('DATABASE_URL must start with postgres:// or postgresql://');
    }
  }

  let dataDir: string | null = null;
  const dir = raw('SOMEMEMOS_DATA_DIR');
  if (dir !== null) {
    dataDir = isAbsolute(dir) ? dir : resolve(dir);
  } else if (databaseUrl !== null) {
    problems.push(
      "SOMEMEMOS_DATA_DIR is not set: set it to a directory on a persistent volume, where the brains' git repositories are kept",
    );
  }

  const warnings: string[] = [];
  const googleId = raw('GOOGLE_CLIENT_ID');
  const googleSecret = raw('GOOGLE_CLIENT_SECRET');
  if ((googleId === null) !== (googleSecret === null)) {
    problems.push(
      `${googleId === null ? 'GOOGLE_CLIENT_ID' : 'GOOGLE_CLIENT_SECRET'} is not set: set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET for accounts mode, or neither for a single-user server`,
    );
  }
  const mode: AuthMode = googleId !== null && googleSecret !== null ? 'accounts' : 'single';
  let issuer = GOOGLE_ISSUER;
  const issuerText = raw('SOMEMEMOS_OIDC_ISSUER');
  if (issuerText !== null) {
    let url: URL | null = null;
    try {
      url = new URL(issuerText);
    } catch {
      problems.push('SOMEMEMOS_OIDC_ISSUER is not a URL');
    }
    if (url) {
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
        problems.push('SOMEMEMOS_OIDC_ISSUER must be https (http only for localhost)');
      } else {
        issuer = issuerText.replace(/\/+$/, '');
        warnings.push(
          'SOMEMEMOS_OIDC_ISSUER is set: sign-in uses a test issuer, not Google (never set it in production)',
        );
      }
    }
  }
  const addresses = (name: string): string[] | null => {
    const text = raw(name);
    if (text === null) return null;
    const list = text
      .split(',')
      .map((a) => a.trim().toLowerCase())
      .filter((a) => a !== '');
    if (list.some((a) => !/^[^\s@]+@[^\s@]+$/.test(a))) {
      problems.push(`${name} must be comma-separated email addresses`);
    }
    return list;
  };
  const allowedEmails = addresses('SOMEMEMOS_ALLOWED_EMAILS');
  const owner = addresses('SOMEMEMOS_OWNER_EMAIL');
  if (owner !== null && owner.length !== 1) {
    problems.push('SOMEMEMOS_OWNER_EMAIL must be one email address');
  }
  const ownerEmail = owner?.[0] ?? null;
  const limits: Record<keyof Limits, number> = { ...DEFAULT_LIMITS };
  for (const [key, name] of LIMIT_VARS) {
    const text = raw(name);
    if (text === null) continue;
    const n = Number(text);
    if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(n) || n < 1) {
      problems.push(`${name} must be a positive integer`);
    } else limits[key] = n;
  }

  let sessionMaxDays = DEFAULT_SESSION_MAX_DAYS;
  const sessionText = raw('SOMEMEMOS_SESSION_MAX_DAYS');
  if (sessionText !== null) {
    const n = Number(sessionText);
    if (!/^[0-9]+$/.test(sessionText) || n < 1 || n > 3650) {
      problems.push('SOMEMEMOS_SESSION_MAX_DAYS must be a whole number of days from 1 to 3650');
    } else sessionMaxDays = n;
  }

  if (mode === 'accounts' && raw('ADDRESS_HEADER') === null) {
    warnings.push(
      'accounts mode without ADDRESS_HEADER: behind a proxy every request seems to come from the proxy, so the per-address limits of the sign-in endpoints are one budget shared by every visitor, and the device approval page\'s "asked from" line and the Clients page show the proxy. Set ADDRESS_HEADER (and XFF_DEPTH) as docs/deploy.md says',
    );
  }

  const tokenText = raw('SOMEMEMOS_TOKEN');
  const parsed = parseTokens(mode === 'accounts' ? '' : (tokenText ?? ''));
  problems.push(...parsed.problems.map((p) => `SOMEMEMOS_TOKEN: ${p}`));
  if (mode === 'accounts' && tokenText !== null) {
    warnings.push(
      'SOMEMEMOS_TOKEN is set but ignored: in accounts mode only sessions and client tokens are accepted',
    );
  }
  if (mode === 'single' && databaseUrl !== null && tokenText === null) {
    problems.push(
      'SOMEMEMOS_TOKEN is not set: every API request needs a bearer token (a random string of 24 or more characters, or sha256:<hex of one>)',
    );
  }

  let port: number | null = null;
  const portText = raw('PORT');
  if (portText !== null) {
    port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      problems.push('PORT must be an integer from 1 to 65535');
      port = null;
    }
  }

  let pageSize = 2000;
  const pageText = raw('SOMEMEMOS_MAX_PAGE');
  if (pageText !== null) {
    pageSize = Number(pageText);
    if (!Number.isInteger(pageSize) || pageSize < 10 || pageSize > 100_000) {
      problems.push('SOMEMEMOS_MAX_PAGE must be an integer from 10 to 100000');
      pageSize = 2000;
    }
  }

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    config: {
      databaseUrl,
      dataDir: databaseUrl === null ? null : dataDir,
      tokens: parsed.tokens,
      port,
      pageSize,
      mode,
      oidc:
        mode === 'accounts'
          ? { issuer, clientId: googleId as string, clientSecret: googleSecret as string }
          : null,
      allowedEmails,
      ownerEmail,
      limits,
      sessionMaxDays,
      warnings,
    },
  };
}
