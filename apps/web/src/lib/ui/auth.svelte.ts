// Sign-in (accounts mode, docs/server.md "Accounts mode"): which mode the
// server the app came from is in, and who this browser is signed in as.
//
// The browser holds only the server's HttpOnly session cookie; nothing here
// stores a token, a session id or a code, and none is ever put in an app
// page's URL. Signing in is a navigation to the server's own page
// (`/auth/google`), which comes back to the page the person was on.

import type { AuthMe } from '#lib/brain/host.ts';

export const auth = $state({
  /** The server's answer, or null when it hasn't answered (offline, no server). */
  me: null as AuthMe | null,
  /** True once the first check finished, whatever its outcome. */
  checked: false,
});

let inflight: Promise<AuthMe | null> | null = null;

/** Asks the server (`GET /api/auth/me`). Resolves to null when it can't be asked. */
export function loadMe(): Promise<AuthMe | null> {
  inflight ??= (async () => {
    try {
      const r = await fetch('/api/auth/me', {
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
      const type = r.headers.get('content-type') ?? '';
      if (!r.ok || !/\bjson\b/i.test(type)) return null;
      const body = (await r.json()) as Partial<AuthMe>;
      if (body.mode !== 'single' && body.mode !== 'accounts') return null;
      auth.me = body as AuthMe;
      return auth.me;
    } catch {
      return null;
    } finally {
      auth.checked = true;
      inflight = null;
    }
  })();
  return inflight;
}

/** True when the server runs in accounts mode (sign in with Google). */
export const isAccounts = (): boolean => auth.me?.mode === 'accounts';

/** True when this browser is signed in with its session (accounts mode). */
export const signedIn = (): boolean =>
  auth.me?.mode === 'accounts' && auth.me.signedIn && auth.me.via === 'session';

/**
 * The address that signs in and comes back to `returnTo` (by default, the
 * page the person is on, with its `#section`). The server accepts only a
 * path on this site.
 */
export function signInHref(returnTo?: string): string {
  const back =
    returnTo ??
    (typeof location === 'undefined'
      ? '/'
      : `${location.pathname}${location.search}${location.hash}`);
  return `/auth/google?return=${encodeURIComponent(back)}`;
}

/** Ends this browser's session on the server. */
export async function signOut(): Promise<void> {
  const r = await fetch('/api/auth/sign-out', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
    cache: 'no-store',
  });
  if (!r.ok) throw new Error('The server could not sign you out. Try again.');
  auth.me = auth.me ? { mode: auth.me.mode, signedIn: false } : null;
}

/** A failed request to the clients API, in words. Never repeats a token. */
export class AccountError extends Error {
  readonly status: number;
  readonly code: string;
  override name = 'AccountError';
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const WORDS: Readonly<Record<string, string>> = {
  unauthorized: 'Your sign-in has ended. Sign in again.',
  'session-required': 'Sign in to manage your clients.',
  'self-renewal': 'This browser can’t renew itself.',
  'not-renewable': 'A browser stays signed in while it is used; it has nothing to renew.',
  revoked: 'A revoked client can’t be renewed. Approve a new one instead.',
  'client-not-found': 'That client is no longer on your account.',
  'cross-origin': 'The server refused the request because it didn’t come from this site.',
  'limit-exceeded': 'Your account is at its limit.',
  'rate-limited': 'Too many requests in a short while. Wait a minute, then try again.',
  'single-user': 'This server runs for a single person and has no sign-in.',
};

/** A JSON request to the clients API with the browser's session (`path` under `/api`). */
export async function accountApi<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<T> {
  let r: Response;
  try {
    r = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new AccountError(
      0,
      'network',
      'The server can’t be reached. Check that this device is online, then try again.',
    );
  }
  const json = (await r.json().catch(() => null)) as {
    error?: { code?: string; message?: string };
  } | null;
  if (!r.ok) {
    const code = json?.error?.code ?? 'error';
    if (r.status === 401) auth.me = auth.me ? { mode: auth.me.mode, signedIn: false } : null;
    throw new AccountError(
      r.status,
      code,
      WORDS[code] ?? `The server refused: ${json?.error?.message ?? r.statusText}.`,
    );
  }
  return json as T;
}
