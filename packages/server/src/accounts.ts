// Accounts mode's records (PLAN.md section 8, "Sign-in and client tokens";
// migration 7 in pg-store): accounts, sessions, clients, sign-ins in
// progress, device approval codes, and which offline copy ids belong to
// which client.
//
// - An account is its OpenID Connect subject id; its address and display
//   name are updated at each sign-in and never identify it.
// - A browser that signs in becomes a client of kind `browser` with one
//   session. The session ends after `SESSION_IDLE_SECONDS` without use,
//   `sessionMaxSeconds` after it was opened (180 days by default) whatever
//   its use, or at sign-out (which also revokes that browser client).
// - A client of kind `token` holds one bearer token, handed out once, with
//   an expiry the owner chose (30, 90 or 365 days). Only the owner, signed
//   in, can rename, renew or revoke a client; no client can extend itself.
// - Every secret is stored as its SHA-256 digest (./secrets.ts).
//
// Times are Unix seconds from the server's clock.

import { timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import { HttpError } from './errors.js';
import { digest, newId, newSecret, newUserCode, normalizeUserCode } from './secrets.js';

/** A session ends after this long without use (30 days). */
export const SESSION_IDLE_SECONDS = 30 * 24 * 3600;
/** A session ends this long after it was opened, however much it is used (180 days). */
export const DEFAULT_SESSION_MAX_SECONDS = 180 * 24 * 3600;
/** A sign-in must come back within this long (10 minutes). */
export const SIGN_IN_SECONDS = 600;
/** A device code is good for this long (10 minutes). */
export const DEVICE_CODE_SECONDS = 600;
/** The CLI polls at most this often, in seconds (RFC 8628 `interval`). */
export const DEVICE_POLL_SECONDS = 5;
/** The expiries an owner can pick for a token client, in days. */
export const TOKEN_DAYS = [30, 90, 365] as const;
export type TokenDays = (typeof TOKEN_DAYS)[number];
export const DEFAULT_TOKEN_DAYS: TokenDays = 90;
/** Client tokens start with this, so they are recognizable (and never taken for a session). */
export const TOKEN_PREFIX = 'smm_';
/** A client's name, at most this many characters. */
export const MAX_CLIENT_NAME = 100;

export type ClientKind = 'browser' | 'token';

export interface AccountInfo {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
}

export interface ClientInfo {
  readonly id: string;
  readonly name: string;
  readonly kind: ClientKind;
  /** Token clients: when the token stops working. Null for browsers. */
  readonly expiresAt: number | null;
}

/** A client as the Clients API lists it. */
export interface ClientView extends ClientInfo {
  /** True for the client making this request. */
  readonly current: boolean;
  /** `active`; `expired` (a token past its expiry); `signed-out` (a browser with no live session); `revoked`. */
  readonly status: 'active' | 'expired' | 'signed-out' | 'revoked';
  readonly createdAt: number;
  readonly approvedAt: number;
  readonly lastUsedAt: number | null;
  /** The address the last request came from. */
  readonly lastUsedFrom: string | null;
  /** When it last changed something, and in which brain (by name). */
  readonly lastChange: { readonly at: number; readonly brain: string | null } | null;
  readonly renewedAt: number | null;
  readonly revokedAt: number | null;
  /** The offline copy ids this client holds (`bindCopies`), sorted. */
  readonly copies: readonly string[];
}

export interface AccountsOptions {
  readonly pool: pg.Pool;
  readonly now: () => number;
  /** A session's absolute lifetime, in seconds (default `DEFAULT_SESSION_MAX_SECONDS`). */
  readonly sessionMaxSeconds?: number;
}

interface ClientRow {
  client_id: string;
  account_id: string;
  name: string;
  kind: ClientKind;
  created_at: string;
  approved_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  last_used_from: string | null;
  last_change_at: string | null;
  last_change_brain: string | null;
  renewed_at: string | null;
  revoked_at: string | null;
}

const num = (v: string | number | null): number | null => (v === null ? null : Number(v));

const infoOf = (r: ClientRow): ClientInfo => ({
  id: r.client_id,
  name: r.name,
  kind: r.kind,
  expiresAt: num(r.expires_at),
});

/**
 * Characters a name never keeps because they show nothing or change how the
 * text around them shows: format characters (`\p{Cf}`: bidi overrides and
 * isolates, zero-width spaces and joiners, the byte-order mark, soft
 * hyphens), line and paragraph separators, surrogates, private-use and
 * unassigned code points, and the fillers that render as blanks.
 */
const INVISIBLE =
  /[\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Cn}\u115f\u2800\u3164\uffa0]|\u034f|\u1160|\u17b4|\u17b5/gu;

/**
 * A client or machine name as given: control characters (C0, DEL and C1)
 * become spaces, invisible characters (`INVISIBLE`) are removed, runs of
 * white space become one space, trimmed, at most `MAX_CLIENT_NAME`
 * characters. Every name that enters (device start, approval, rename, a
 * copied token) goes through it.
 */
export function cleanClientName(name: string): string {
  return [
    ...name
      .replace(/\p{Cc}/gu, ' ')
      .replace(INVISIBLE, '')
      .replace(/\s+/g, ' ')
      .trim(),
  ]
    .slice(0, MAX_CLIENT_NAME)
    .join('')
    .trim();
}

/** A browser client's name, from its user agent: "Firefox on Mac", "Safari on iPhone", … */
export function browserName(userAgent: string | null): string {
  const ua = userAgent ?? '';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /Firefox\/|FxiOS/.test(ua)
        ? 'Firefox'
        : /Chrome\/|CriOS/.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : null;
  const device = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /CrOS/.test(ua)
              ? 'ChromeOS'
              : /Linux/.test(ua)
                ? 'Linux'
                : null;
  if (browser && device) return `${browser} on ${device}`;
  return browser ?? (device ? `Browser on ${device}` : 'Browser');
}

/** What a poll of a device code gives (`POST /api/auth/device/token`). */
export type DevicePoll =
  | {
      readonly status: 'approved';
      readonly token: string;
      readonly client: ClientInfo;
      readonly account: AccountInfo;
    }
  | {
      readonly status:
        'authorization-pending' | 'slow-down' | 'access-denied' | 'expired-token' | 'invalid-grant';
      readonly interval?: number;
    };

/** A device request as its approval page shows it. */
export interface DeviceRequest {
  readonly userCode: string;
  /** What the CLI says it is: unverified. */
  readonly machine: string;
  readonly requestedFrom: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export class Accounts {
  private readonly pool: pg.Pool;
  private readonly now: () => number;
  /** A session's absolute lifetime, in seconds. */
  readonly sessionMaxSeconds: number;

  constructor(options: AccountsOptions) {
    this.pool = options.pool;
    this.now = options.now;
    this.sessionMaxSeconds = options.sessionMaxSeconds ?? DEFAULT_SESSION_MAX_SECONDS;
  }

  /** A live session was last used after `usedAfter` and opened after `openedAfter`. */
  private liveSince(): { usedAfter: number; openedAfter: number } {
    const now = this.now();
    return { usedAfter: now - SESSION_IDLE_SECONDS, openedAfter: now - this.sessionMaxSeconds };
  }

  private async tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const result = await fn(c);
      await c.query('COMMIT');
      return result;
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  }

  // --- Sign-in in progress

  /** Records a sign-in's secrets until its callback (by the state's digest). */
  async startSignIn(input: {
    state: string;
    nonce: string;
    verifier: string;
    returnTo: string;
  }): Promise<void> {
    const now = this.now();
    await this.pool.query('DELETE FROM sign_ins WHERE created_at < $1', [now - SIGN_IN_SECONDS]);
    await this.pool.query(
      `INSERT INTO sign_ins (state_hash, nonce, verifier, return_to, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [digest(input.state), input.nonce, input.verifier, input.returnTo, now],
    );
  }

  /** Takes (and removes) the sign-in `state` names; null when unknown, used or too old. */
  async takeSignIn(
    state: string,
  ): Promise<{ nonce: string; verifier: string; returnTo: string } | null> {
    const { rows } = await this.pool.query<{
      nonce: string;
      verifier: string;
      return_to: string;
      created_at: string;
    }>(
      'DELETE FROM sign_ins WHERE state_hash = $1 RETURNING nonce, verifier, return_to, created_at',
      [digest(state)],
    );
    const row = rows[0];
    if (!row || Number(row.created_at) < this.now() - SIGN_IN_SECONDS) return null;
    return { nonce: row.nonce, verifier: row.verifier, returnTo: row.return_to };
  }

  // --- Accounts and sessions

  /** The account of subject `sub`, created or updated with the address and name given. */
  async upsertAccount(input: {
    sub: string;
    email: string;
    name: string | null;
  }): Promise<{ account: AccountInfo; created: boolean }> {
    const now = this.now();
    const { rows } = await this.pool.query<{
      account_id: string;
      email: string;
      display_name: string | null;
      created: boolean;
    }>(
      `INSERT INTO accounts (account_id, google_sub, email, display_name, created_at, signed_in_at)
       VALUES ($1, $2, $3, $4, $5, $5)
       ON CONFLICT (google_sub) DO UPDATE
         SET email = EXCLUDED.email, display_name = EXCLUDED.display_name, signed_in_at = EXCLUDED.signed_in_at
       RETURNING account_id, email, display_name, (xmax = 0) AS created`,
      [newId('a_'), input.sub, input.email, input.name, now],
    );
    const row = rows[0] as (typeof rows)[number];
    return {
      account: { id: row.account_id, email: row.email, name: row.display_name },
      created: row.created,
    };
  }

  /** Registers a browser as a client of `account` and opens its session; returns the cookie's value. */
  async openSession(
    account: AccountInfo,
    input: { userAgent: string | null; address: string },
  ): Promise<{ session: string; client: ClientInfo }> {
    const now = this.now();
    const session = newSecret();
    const clientId = newId('c_');
    const name = browserName(input.userAgent);
    await this.tx(async (c) => {
      await c.query(
        `INSERT INTO clients (client_id, account_id, name, kind, created_at, approved_at,
                              last_used_at, last_used_from)
         VALUES ($1, $2, $3, 'browser', $4, $4, $4, $5)`,
        [clientId, account.id, name, now, input.address],
      );
      await c.query(
        `INSERT INTO sessions (session_hash, account_id, client_id, created_at, last_used_at)
         VALUES ($1, $2, $3, $4, $4)`,
        [digest(session), account.id, clientId, now],
      );
    });
    return { session, client: { id: clientId, name, kind: 'browser', expiresAt: null } };
  }

  /**
   * The account and browser client of a session cookie's value, or null
   * when it names no live session (unknown, idle too long, or its client
   * revoked). Records the use.
   */
  async session(
    value: string,
    address: string,
  ): Promise<{ account: AccountInfo; client: ClientInfo; sessionHash: Buffer } | null> {
    const hash = digest(value);
    const now = this.now();
    const { rows } = await this.pool.query<
      ClientRow & {
        session_hash: Buffer;
        last_session_use: string;
        session_opened: string;
        email: string;
        display_name: string | null;
      }
    >(
      `SELECT s.session_hash, s.last_used_at AS last_session_use, s.created_at AS session_opened,
              c.*, a.email, a.display_name
       FROM sessions s JOIN clients c USING (client_id) JOIN accounts a ON a.account_id = s.account_id
       WHERE s.session_hash = $1`,
      [hash],
    );
    const row = rows[0];
    if (!row || !timingSafeEqual(row.session_hash, hash)) return null;
    if (
      row.revoked_at !== null ||
      Number(row.last_session_use) + SESSION_IDLE_SECONDS <= now ||
      Number(row.session_opened) + this.sessionMaxSeconds <= now
    ) {
      await this.pool.query('DELETE FROM sessions WHERE session_hash = $1', [hash]);
      return null;
    }
    await this.pool.query(
      'UPDATE sessions SET last_used_at = $2 WHERE session_hash = $1 AND last_used_at < $2 - 60',
      [hash, now],
    );
    await this.touch(row.client_id, address);
    return {
      account: { id: row.account_id, email: row.email, name: row.display_name },
      client: infoOf(row),
      sessionHash: hash,
    };
  }

  /** Ends a session (sign-out) and revokes its browser client. */
  async endSession(value: string): Promise<boolean> {
    const now = this.now();
    return this.tx(async (c) => {
      const { rows } = await c.query<{ client_id: string }>(
        'DELETE FROM sessions WHERE session_hash = $1 RETURNING client_id',
        [digest(value)],
      );
      const row = rows[0];
      if (!row) return false;
      await c.query(
        `UPDATE clients SET revoked_at = $2 WHERE client_id = $1 AND kind = 'browser' AND revoked_at IS NULL`,
        [row.client_id, now],
      );
      return true;
    });
  }

  /** The account and client a bearer client token belongs to, or null (unknown, expired, revoked). */
  async tokenClient(
    token: string,
    address: string,
  ): Promise<{ account: AccountInfo; client: ClientInfo } | null> {
    if (!token.startsWith(TOKEN_PREFIX)) return null;
    const hash = digest(token);
    const { rows } = await this.pool.query<
      ClientRow & { token_hash: Buffer; email: string; display_name: string | null }
    >(
      `SELECT c.*, a.email, a.display_name FROM clients c JOIN accounts a USING (account_id)
       WHERE c.token_hash = $1 AND c.kind = 'token'`,
      [hash],
    );
    const row = rows[0];
    if (!row || !timingSafeEqual(row.token_hash, hash)) return null;
    if (row.revoked_at !== null) return null;
    if (row.expires_at === null || Number(row.expires_at) <= this.now()) return null;
    await this.touch(row.client_id, address);
    return {
      account: { id: row.account_id, email: row.email, name: row.display_name },
      client: infoOf(row),
    };
  }

  /** Records a client's use: when, and from which address (at most once a minute per address). */
  private async touch(clientId: string, address: string): Promise<void> {
    const now = this.now();
    await this.pool.query(
      `UPDATE clients SET last_used_at = $2, last_used_from = $3
       WHERE client_id = $1
         AND (last_used_at IS NULL OR last_used_at < $2 - 60 OR last_used_from IS DISTINCT FROM $3)`,
      [clientId, now, address],
    );
  }

  // --- Clients

  async listClients(accountId: string, currentClientId: string | null): Promise<ClientView[]> {
    const { rows } = await this.pool.query<
      ClientRow & { live: boolean; brain_name: string | null; copies: string[] }
    >(
      `SELECT c.*, b.name AS brain_name,
              ARRAY(SELECT k.copy_id FROM client_copies k WHERE k.client_id = c.client_id
                    ORDER BY k.copy_id) AS copies,
              EXISTS (SELECT 1 FROM sessions s WHERE s.client_id = c.client_id
                        AND s.last_used_at > $2 AND s.created_at > $3) AS live
       FROM clients c LEFT JOIN server_brains b ON b.brain_id = c.last_change_brain AND b.owner_id = c.account_id
       WHERE c.account_id = $1 AND (c.kind = 'browser' OR c.token_hash IS NOT NULL)
       ORDER BY c.created_at DESC, c.client_id`,
      [accountId, this.liveSince().usedAfter, this.liveSince().openedAfter],
    );
    return rows.map((r) => ({
      ...this.view(r, r.live, r.brain_name, currentClientId),
      copies: r.copies,
    }));
  }

  private view(
    r: ClientRow,
    live: boolean,
    brainName: string | null,
    currentClientId: string | null,
  ): Omit<ClientView, 'copies'> {
    const now = this.now();
    const status: ClientView['status'] =
      r.revoked_at !== null
        ? 'revoked'
        : r.kind === 'token'
          ? r.expires_at !== null && Number(r.expires_at) > now
            ? 'active'
            : 'expired'
          : live
            ? 'active'
            : 'signed-out';
    return {
      ...infoOf(r),
      current: r.client_id === currentClientId,
      status,
      createdAt: Number(r.created_at),
      approvedAt: Number(r.approved_at),
      lastUsedAt: num(r.last_used_at),
      lastUsedFrom: r.last_used_from,
      lastChange:
        r.last_change_at === null ? null : { at: Number(r.last_change_at), brain: brainName },
      renewedAt: num(r.renewed_at),
      revokedAt: num(r.revoked_at),
    };
  }

  private async one(accountId: string, clientId: string, currentClientId: string | null) {
    const list = await this.listClients(accountId, currentClientId);
    const found = list.find((c) => c.id === clientId);
    if (!found) throw new HttpError(404, 'client-not-found', 'no such client');
    return found;
  }

  /** The row of `clientId` if it belongs to `accountId`; 404 otherwise. */
  private async row(c: pg.PoolClient | pg.Pool, accountId: string, clientId: string) {
    const { rows } = await c.query<ClientRow>(
      `SELECT * FROM clients WHERE client_id = $1 AND account_id = $2
         AND (kind = 'browser' OR token_hash IS NOT NULL) FOR UPDATE`,
      [clientId, accountId],
    );
    const row = rows[0];
    if (!row) throw new HttpError(404, 'client-not-found', 'no such client');
    return row;
  }

  async renameClient(
    accountId: string,
    clientId: string,
    name: string,
    currentClientId: string | null,
  ): Promise<ClientView> {
    const clean = cleanClientName(name);
    if (clean === '') throw new HttpError(400, 'invalid-argument', 'name: must not be empty');
    await this.tx(async (c) => {
      await this.row(c, accountId, clientId);
      await c.query('UPDATE clients SET name = $2, renamed_at = $3 WHERE client_id = $1', [
        clientId,
        clean,
        this.now(),
      ]);
    });
    return this.one(accountId, clientId, currentClientId);
  }

  /**
   * Renews a token client: its token works for `days` more days from now.
   * Only the owner, signed in, renews (the route allows sessions only), and
   * never the client making the request: no client extends itself.
   */
  async renewClient(
    accountId: string,
    clientId: string,
    days: TokenDays,
    currentClientId: string | null,
  ): Promise<ClientView> {
    if (clientId === currentClientId) {
      throw new HttpError(403, 'self-renewal', 'a client cannot renew itself');
    }
    const now = this.now();
    await this.tx(async (c) => {
      const row = await this.row(c, accountId, clientId);
      if (row.kind !== 'token') {
        throw new HttpError(
          409,
          'not-renewable',
          'a browser stays signed in while it is used; it has no expiry to renew',
        );
      }
      if (row.revoked_at !== null) {
        throw new HttpError(
          409,
          'revoked',
          'a revoked client cannot be renewed; approve a new one',
        );
      }
      await c.query('UPDATE clients SET expires_at = $2, renewed_at = $3 WHERE client_id = $1', [
        clientId,
        now + days * 86400,
        now,
      ]);
    });
    return this.one(accountId, clientId, currentClientId);
  }

  /** Revokes a client: its token or sessions stop working at once. */
  async revokeClient(
    accountId: string,
    clientId: string,
    currentClientId: string | null,
  ): Promise<ClientView> {
    const now = this.now();
    await this.tx(async (c) => {
      await this.row(c, accountId, clientId);
      await c.query(
        'UPDATE clients SET revoked_at = $2 WHERE client_id = $1 AND revoked_at IS NULL',
        [clientId, now],
      );
      await c.query('DELETE FROM sessions WHERE client_id = $1', [clientId]);
    });
    return this.one(accountId, clientId, currentClientId);
  }

  /** A new token client with its token (to show once). */
  async createTokenClient(
    accountId: string,
    name: string,
    days: TokenDays,
    c: pg.PoolClient | pg.Pool = this.pool,
  ): Promise<{ token: string; client: ClientInfo }> {
    const clean = cleanClientName(name);
    if (clean === '') throw new HttpError(400, 'invalid-argument', 'name: must not be empty');
    const now = this.now();
    const token = newSecret(TOKEN_PREFIX);
    const clientId = newId('c_');
    const expiresAt = now + days * 86400;
    await c.query(
      `INSERT INTO clients (client_id, account_id, name, kind, token_hash, created_at, approved_at, expires_at)
       VALUES ($1, $2, $3, 'token', $4, $5, $5, $6)`,
      [clientId, accountId, clean, digest(token), now, expiresAt],
    );
    return { token, client: { id: clientId, name: clean, kind: 'token', expiresAt } };
  }

  // --- Device approval (RFC 8628 in spirit)

  /** A new device request: the secret code the CLI polls with, and the short code the owner types. */
  async startDevice(input: {
    machine: string;
    address: string;
  }): Promise<{ deviceCode: string; userCode: string; expiresIn: number; interval: number }> {
    const now = this.now();
    await this.pool.query('DELETE FROM device_codes WHERE expires_at < $1', [now - 3600]);
    const deviceCode = newSecret();
    for (let attempt = 0; ; attempt++) {
      const userCode = newUserCode();
      try {
        await this.pool.query(
          `INSERT INTO device_codes (device_hash, user_code, machine, requested_from, created_at,
                                     expires_at, interval_s, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')`,
          [
            digest(deviceCode),
            userCode,
            cleanClientName(input.machine) || 'unnamed machine',
            input.address,
            now,
            now + DEVICE_CODE_SECONDS,
            DEVICE_POLL_SECONDS,
          ],
        );
        return {
          deviceCode,
          userCode,
          expiresIn: DEVICE_CODE_SECONDS,
          interval: DEVICE_POLL_SECONDS,
        };
      } catch (error) {
        // A user code already in use (vanishingly rare): draw another.
        if ((error as { code?: string }).code !== '23505' || attempt >= 4) throw error;
      }
    }
  }

  /**
   * The CLI's poll. Pending: `authorization-pending` (or `slow-down` when it
   * polls faster than its interval, which then grows by 5 seconds).
   * Approved: the token, once; the code is then used up (`invalid-grant`).
   */
  async pollDevice(deviceCode: string): Promise<DevicePoll> {
    const now = this.now();
    return this.tx(async (c) => {
      const { rows } = await c.query<{
        device_hash: Buffer;
        status: string;
        expires_at: string;
        interval_s: number;
        last_poll_at: string | null;
        account_id: string | null;
        client_name: string | null;
        expires_days: number | null;
      }>('SELECT * FROM device_codes WHERE device_hash = $1 FOR UPDATE', [digest(deviceCode)]);
      const row = rows[0];
      if (!row || row.status === 'delivered') return { status: 'invalid-grant' };
      if (Number(row.expires_at) <= now) return { status: 'expired-token' };
      if (row.status === 'refused') {
        await c.query('DELETE FROM device_codes WHERE device_hash = $1', [row.device_hash]);
        return { status: 'access-denied' };
      }
      if (row.status === 'pending') {
        const early = row.last_poll_at !== null && now - Number(row.last_poll_at) < row.interval_s;
        const interval = early ? row.interval_s + 5 : row.interval_s;
        await c.query(
          'UPDATE device_codes SET last_poll_at = $2, interval_s = $3 WHERE device_hash = $1',
          [row.device_hash, now, interval],
        );
        return early ? { status: 'slow-down', interval } : { status: 'authorization-pending' };
      }
      // Approved: the token is made now and handed out this once.
      const made = await this.createTokenClient(
        row.account_id as string,
        row.client_name as string,
        (row.expires_days ?? DEFAULT_TOKEN_DAYS) as TokenDays,
        c,
      );
      await c.query(
        `UPDATE device_codes SET status = 'delivered', client_id = $2 WHERE device_hash = $1`,
        [row.device_hash, made.client.id],
      );
      const { rows: accounts } = await c.query<{ email: string; display_name: string | null }>(
        'SELECT email, display_name FROM accounts WHERE account_id = $1',
        [row.account_id],
      );
      const a = accounts[0] as (typeof accounts)[number];
      return {
        status: 'approved',
        token: made.token,
        client: made.client,
        account: { id: row.account_id as string, email: a.email, name: a.display_name },
      };
    });
  }

  /** The pending, unexpired request a typed code names, or null. */
  async findDevice(typed: string): Promise<DeviceRequest | null> {
    const code = normalizeUserCode(typed);
    if (code === null) return null;
    const { rows } = await this.pool.query<{
      user_code: string;
      machine: string;
      requested_from: string;
      created_at: string;
      expires_at: string;
    }>(
      `SELECT user_code, machine, requested_from, created_at, expires_at FROM device_codes
       WHERE user_code = $1 AND status = 'pending' AND expires_at > $2`,
      [code, this.now()],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      userCode: row.user_code,
      machine: row.machine,
      requestedFrom: row.requested_from,
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    };
  }

  /** The owner's answer to a pending request; false when the code names none (any more). */
  async decideDevice(
    accountId: string,
    typed: string,
    decision: { approve: true; name: string; days: TokenDays } | { approve: false },
  ): Promise<boolean> {
    const code = normalizeUserCode(typed);
    if (code === null) return false;
    if (decision.approve && cleanClientName(decision.name) === '') {
      throw new HttpError(400, 'invalid-argument', 'name: must not be empty');
    }
    const { rowCount } = await this.pool.query(
      `UPDATE device_codes SET status = $3, account_id = $4, client_name = $5, expires_days = $6
       WHERE user_code = $1 AND status = 'pending' AND expires_at > $2`,
      decision.approve
        ? [code, this.now(), 'approved', accountId, cleanClientName(decision.name), decision.days]
        : [code, this.now(), 'refused', accountId, null, null],
    );
    return (rowCount ?? 0) > 0;
  }

  // --- Offline copies

  /**
   * Binds the copy ids a request names (the `client` of its records, or of
   * the server engine's records for it) to the authenticated client.
   * An id is the client's own id, or a copy id this client claimed first
   * in the account, or one nobody on the server has claimed (claimed now).
   * A copy id another account holds is refused, whatever became of its
   * client: an offline copy belongs to one account. A copy id whose
   * client was revoked, expired or signed out passes to the new client (a
   * re-approved CLI or a browser signed in again keeps its copy); everything
   * already stored keeps its own attribution. Anything else is refused
   * (403 `client-mismatch`): no client writes as another.
   */
  async bindCopies(
    accountId: string,
    client: ClientInfo,
    copyIds: Iterable<string>,
  ): Promise<void> {
    const ids = [...new Set(copyIds)].filter((id) => id !== client.id);
    if (ids.length === 0) return;
    const mismatch = () =>
      new HttpError(
        403,
        'client-mismatch',
        'the request names a client id that belongs to another client',
      );
    // Ids the server makes (accounts, clients, brains) and its own are never a copy's.
    if (ids.some((id) => /^[abc]_[0-9a-z]{26}$/.test(id) || id === 'server')) throw mismatch();
    const now = this.now();
    await this.pool.query(
      `INSERT INTO client_copies (owner_id, copy_id, client_id, claimed_at)
       SELECT $1, u.id, $3, $4 FROM unnest($2::text[]) AS u(id)
       ON CONFLICT DO NOTHING`,
      [accountId, ids, client.id, now],
    );
    const { rows } = await this.pool.query<{
      owner_id: string;
      copy_id: string;
      client_id: string;
      passes: boolean;
    }>(
      `SELECT k.owner_id, k.copy_id, k.client_id,
              (c.revoked_at IS NOT NULL
               OR (c.kind = 'token' AND (c.expires_at IS NULL OR c.expires_at <= $2))
               OR (c.kind = 'browser' AND NOT EXISTS (
                     SELECT 1 FROM sessions s WHERE s.client_id = c.client_id
                       AND s.last_used_at > $3 AND s.created_at > $4))) AS passes
       FROM client_copies k JOIN clients c USING (client_id)
       WHERE k.copy_id = ANY($1::text[])`,
      [ids, now, this.liveSince().usedAfter, this.liveSince().openedAfter],
    );
    // Another account's copy: the same answer as another client's, so it reveals nothing more.
    if (rows.some((r) => r.owner_id !== accountId)) throw mismatch();
    const others = rows.filter((r) => r.client_id !== client.id);
    if (others.some((r) => !r.passes)) throw mismatch();
    if (others.length > 0) {
      await this.pool.query(
        `UPDATE client_copies SET client_id = $3, claimed_at = $4
         WHERE owner_id = $1 AND copy_id = ANY($2::text[])`,
        [accountId, others.map((r) => r.copy_id), client.id, now],
      );
    }
  }

  /** The names of clients by id (for attribution), within one account. */
  async clientNames(accountId: string, ids: Iterable<string>): Promise<Map<string, string>> {
    const list = [...new Set(ids)];
    if (list.length === 0) return new Map();
    const { rows } = await this.pool.query<{ client_id: string; name: string }>(
      'SELECT client_id, name FROM clients WHERE account_id = $1 AND client_id = ANY($2::text[])',
      [accountId, list],
    );
    return new Map(rows.map((r) => [r.client_id, r.name]));
  }
}
