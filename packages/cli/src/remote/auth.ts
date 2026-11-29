// The client side of accounts mode (docs/server.md, "Accounts mode"): a
// remote client opened with whichever credential applies (SOMEMEMOS_TOKEN, a
// token file, or the token `somememos login` stored), `GET /api/auth/me`, and
// the warning in a token's last 14 days.
//
// The warning is one line on stderr, at most once per command (never on
// stdout, so `--json` output stays one record). For a stored login the
// expiry is known from the login and confirmed with the server (at most once
// an hour) only in the last 14 days, because the owner may have renewed it.
// For a client token from the environment or a token file the CLI asks the
// server at most once a day, and caches the answer under a hash of the
// token (./credentials.ts).

import { type Context, clockOf } from '../context.js';
import { warn } from '../brain/output.js';
import { CLIENT_TOKEN_PREFIX, type RemoteClient, createRemoteClient } from './client.js';
import {
  type Credential,
  type ServerOrigin,
  insecureAllowed,
  resolveCredential,
} from './config.js';
import { readTokenStatus, updateLoginExpiry, writeTokenStatus } from './credentials.js';

const DAY = 86_400;
const HOUR = 3_600;
/** A token warns in its last 14 days (PLAN.md section 8). */
export const EXPIRY_WARNING_DAYS = 14;

/** `GET /api/auth/me` (docs/server.md, "JSON routes"). */
export interface AuthMe {
  readonly mode: 'single' | 'accounts';
  readonly signedIn: boolean;
  readonly via?: 'session' | 'token';
  readonly account?: { readonly id: string; readonly email: string; readonly name: string | null };
  readonly client?: {
    readonly id: string;
    readonly name: string;
    readonly kind: 'browser' | 'token';
    readonly expiresAt: number | null;
  };
}

export interface OpenClientOptions {
  readonly server: string;
  readonly brainId: string;
  readonly clientId: string;
  /** Where the server came from: decides which credential may go to it (`resolveCredential`). */
  readonly origin: ServerOrigin;
  /** `--allow-insecure` (SOMEMEMOS_ALLOW_INSECURE=1 also allows it). */
  readonly allowInsecure?: boolean;
  readonly timeoutMs?: number;
}

/** A remote client with the credential that applies to its server. */
export function openClient(
  ctx: Context,
  options: OpenClientOptions,
): { client: RemoteClient; credential: Credential } {
  const credential = resolveCredential(ctx.env, ctx.cwd, options.server, options.origin);
  const client = createRemoteClient({
    server: options.server,
    brainId: options.brainId,
    clientId: options.clientId,
    token: credential.token,
    credentialSource: credential.source,
    account: credential.trust?.account?.id ?? null,
    allowInsecure: insecureAllowed(ctx.env, options.allowInsecure),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  return { client, credential };
}

/** Who the client's credential is: `GET /api/auth/me` (never 401; a refused token is `signedIn: false`). */
export async function authMe(client: RemoteClient, timeoutMs = 10_000): Promise<AuthMe> {
  return client.request<AuthMe>('GET', 'auth/me', { timeoutMs });
}

/** `YYYY-MM-DD` in local time. */
export function localDate(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const checked = new WeakSet<Context>();

/** Asks the server about the token; null when it cannot say (unreachable, refused, an older server). */
async function ask(client: RemoteClient): Promise<AuthMe | null> {
  try {
    const me = await authMe(client, 5_000);
    return me && (me.mode === 'single' || me.mode === 'accounts') ? me : null;
  } catch {
    return null;
  }
}

/**
 * Warns on stderr when the token is in its last 14 days: once per command
 * (per context), never failing it.
 */
export async function checkTokenExpiry(
  ctx: Context,
  client: RemoteClient,
  credential: Credential,
): Promise<void> {
  if (checked.has(ctx)) return;
  checked.add(ctx);
  try {
    const now = clockOf(ctx)();
    const near = (at: number | null) => at !== null && at - now <= EXPIRY_WARNING_DAYS * DAY;
    let expiresAt: number | null;
    let name: string | null;
    if (credential.source === 'login' && credential.login) {
      const login = credential.login;
      expiresAt = login.expiresAt;
      name = login.clientName;
      if (!near(expiresAt)) return;
      if (now - login.checkedAt >= HOUR) {
        const me = await ask(client);
        if (me?.via === 'token' && me.client) {
          expiresAt = me.client.expiresAt;
          name = me.client.name;
          updateLoginExpiry(ctx.env, client.server, credential.token, expiresAt, name, now);
        }
      }
    } else {
      // Only a client token expires; a single-user server's token never does.
      if (!credential.token.startsWith(CLIENT_TOKEN_PREFIX)) return;
      const status = readTokenStatus(ctx.env, client.server, credential.token);
      expiresAt = status?.expiresAt ?? null;
      name = status?.clientName ?? null;
      const stale =
        !status ||
        now - status.checkedAt >= DAY ||
        (near(status.expiresAt) && now - status.checkedAt >= HOUR);
      if (stale) {
        const me = await ask(client);
        if (me && (me.mode === 'single' || (me.via === 'token' && me.client))) {
          expiresAt = me.client?.expiresAt ?? null;
          name = me.client?.name ?? null;
          writeTokenStatus(ctx.env, client.server, credential.token, {
            mode: me.mode,
            expiresAt,
            clientName: name,
            checkedAt: now,
          });
        }
      }
    }
    if (expiresAt === null || !near(expiresAt) || expiresAt <= now) return;
    const days = Math.max(1, Math.ceil((expiresAt - now) / DAY));
    warn(
      ctx,
      `this machine's token for ${new URL(client.server).host}${name ? ` (client "${name}")` : ''} expires on ${localDate(expiresAt)}, in ${days === 1 ? '1 day' : `${days} days`}; the brain's owner renews it on the Clients page (a client cannot renew itself); once it has expired, run somememos login again`,
    );
  } catch {
    // A warning never fails a command.
  }
}
