// Sign-in, sessions, device approval and the clients API (accounts mode;
// PLAN.md section 8, "Sign-in and client tokens"). docs/server.md, "Accounts
// mode", is the contract.
//
// Pages (browser navigation, HTML or redirects):
//
//   GET  /auth/google?return=/path      → 302 to the issuer (sets the sign-in cookie)
//   GET  /auth/google/callback          → 303 to the return path (sets the session cookie), or an error page
//   POST /auth/sign-out                 → 303 to / (a form; the API route below is the same)
//   GET  /auth/device?code=XXXX-XXXX    → the approval page (signed in), or 303 to sign in first
//   POST /auth/device                   → the owner's decision (form: code, decision, name, days)
//
// JSON (under /api, no protocol header needed):
//
//   GET  /api/auth/me                   → who is signed in, and the server's mode
//   POST /api/auth/sign-out             → ends the session
//   POST /api/auth/device               → { deviceCode, userCode, verificationUri, … } (the CLI; no credential)
//   POST /api/auth/device/token         → the token once approved (the CLI's poll; no credential)
//   GET  /api/clients                   → the account's clients          (session only)
//   POST /api/clients                   → a token to copy, shown once     (session only)
//   POST /api/clients/{id}/rename|renew|revoke                           (session only)

import {
  type Accounts,
  DEFAULT_TOKEN_DAYS,
  TOKEN_DAYS,
  type TokenDays,
  cleanClientName,
} from './accounts.js';

import { approvalPage, codeEntryPage, messagePage } from './auth-pages.js';
import {
  type Authorizer,
  type FailureLimiter,
  type Principal,
  SESSION_COOKIE,
  type WindowLimiter,
  cookieName,
  insecureLocal,
  siteCookie,
} from './auth.js';
import type { BrainService } from './brains.js';
import type { AuthMode } from './config.js';
import { HttpError } from './errors.js';
import { OidcClient, SignInError } from './oidc.js';
import {
  ClientCreateBody,
  ClientRenameBody,
  ClientRenewBody,
  DeviceStartBody,
  DeviceTokenBody,
} from './requests.js';
import { body, json, readBody } from './respond.js';
import { normalizeUserCode, sameSecret } from './secrets.js';

/** The cookie that carries a sign-in's state from `/auth/google` to its callback (`__Host-` over https). */
export const SIGN_IN_COOKIE = 'somememos_signin';
/** The second brain every account gets at its first sign-in. */
export const FIRST_BRAIN = 'main';

export interface AuthRoutesOptions {
  readonly mode: AuthMode;
  readonly accounts: Accounts | null;
  readonly oidc: OidcClient | null;
  readonly service: BrainService | null;
  readonly authorizer: Authorizer | null;
  readonly allowedEmails: readonly string[] | null;
  readonly ownerEmail: string | null;
  /** Requests per address to the unauthenticated sign-in and device endpoints. */
  readonly authLimiter: WindowLimiter;
  /** Codes typed on the approval page that named nothing, per account and per address. */
  readonly guessLimiter: WindowLimiter;
  /** Failed credentials (unknown device codes count). */
  readonly failures: FailureLimiter;
  readonly now: () => number;
  readonly log: Pick<Console, 'error' | 'info' | 'warn'>;
}

/**
 * A `Set-Cookie` value with the attributes every cookie here has, for cookie
 * `name` (its plain name: `__Host-<name>` wherever it is `Secure`, which
 * also requires `Path=/` and no `Domain`).
 */
export function cookie(url: URL, name: string, value: string, options: { maxAge: number }): string {
  return [
    `${cookieName(url, name)}=${value}`,
    'Path=/',
    `Max-Age=${options.maxAge}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(insecureLocal(url) ? [] : ['Secure']),
  ].join('; ');
}

/**
 * A path on this site to return to after sign-in; anything else becomes `/`.
 * Characters outside printable ASCII (a space, `é`, `✓`) are percent-encoded,
 * so the path always fits in a `Location` header; control characters,
 * backslashes and text that cannot be encoded (a lone surrogate) give `/`.
 */
export function safeReturn(value: string | null): string {
  if (value === null || value.length > 1000) return '/';
  // eslint-disable-next-line no-control-regex
  const unsafe = /[\\\u0000-\u001f\u007f-\u009f]/;
  if (!value.startsWith('/') || value.startsWith('//') || unsafe.test(value)) return '/';
  let encoded: string;
  try {
    encoded = value.replace(/[^\u0021-\u007e]+/gu, (run) => encodeURIComponent(run));
  } catch {
    return '/'; // a lone surrogate
  }
  return encoded.length > 3000 ? '/' : encoded;
}

/**
 * True when `origin` (an `Origin` header) is the origin of `url`: the same
 * scheme, host and port. `null` (a sandboxed page or a file) and anything
 * that is not an origin are never this site.
 */
export function sameOrigin(origin: string, url: URL): boolean {
  try {
    const parsed = new URL(origin);
    return parsed.origin !== 'null' && parsed.origin === url.origin;
  } catch {
    return false;
  }
}

/** True when a cookie-authenticated request that changes state comes from this site. */
export function sameSite(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (origin !== null) return sameOrigin(origin, new URL(request.url));
  return request.headers.get('sec-fetch-site') === 'same-origin';
}

export class AuthRoutes {
  private readonly o: AuthRoutesOptions;
  constructor(options: AuthRoutesOptions) {
    this.o = options;
  }

  private get accounts(): Accounts {
    if (!this.o.accounts) throw new HttpError(404, 'single-user', 'this server has no sign-in');
    return this.o.accounts;
  }

  /**
   * The address's turn at a sign-in endpoint (429 past the limit). The key is
   * the address, prefixed for the endpoints counted apart (`callback:`,
   * `approve:`, `poll:`); sign-in starts and device starts share the plain one.
   */
  private admit(address: string): void {
    const wait = this.o.authLimiter.take(address);
    if (wait > 0) {
      throw new HttpError(429, 'too-many-requests', 'too many requests; try again later', {
        'retry-after': String(wait),
      });
    }
  }

  /** The signed-in browser of a request (session cookie), or null. */
  private async sessionOf(request: Request, address: string): Promise<Principal | null> {
    if (!this.o.authorizer || siteCookie(request, SESSION_COOKIE) === null) return null;
    const principal = await this.o.authorizer.authorize(request, { clientAddress: address });
    return principal?.via === 'session' ? principal : null;
  }

  // --- Pages

  /** `/auth/…`: HTML pages and redirects. */
  async page(request: Request, segments: readonly string[], address: string): Promise<Response> {
    if (this.o.mode !== 'accounts' || !this.o.accounts || !this.o.oidc || !this.o.service) {
      return messagePage(404, 'Not here', 'This server has no sign-in: it runs for a single user.');
    }
    const path = segments.join('/');
    const method = request.method;
    try {
      if (path === 'google' && method === 'GET') return await this.start(request, address);
      if (path === 'google/callback' && method === 'GET') {
        return await this.callback(request, address);
      }
      if (path === 'sign-out' && method === 'POST') {
        if (!sameSite(request)) {
          return messagePage(403, 'Not allowed', 'Sign out from this site itself.');
        }
        return await this.signOut(request, { location: '/' });
      }
      if (path === 'device' && (method === 'GET' || method === 'POST')) {
        return await this.device(request, address);
      }
      return messagePage(404, 'Not found', 'There is no page at this address.');
    } catch (error) {
      if (error instanceof HttpError) {
        return messagePage(error.status, 'Something went wrong', error.message, error.headers);
      }
      this.o.log.error(
        `somememos: ${method} /auth/${segments[0] ?? ''} failed: ${(error as Error)?.stack ?? String(error)}`,
      );
      return messagePage(
        500,
        'Something went wrong',
        'The server could not finish this. Try again.',
      );
    }
  }

  private async start(request: Request, address: string): Promise<Response> {
    this.admit(address);
    const url = new URL(request.url);
    const checks = OidcClient.checks();
    const returnTo = safeReturn(url.searchParams.get('return'));
    const redirectUri = new URL('/auth/google/callback', url).href;
    let location: URL;
    try {
      location = await (this.o.oidc as OidcClient).authorizationUrl(redirectUri, checks);
    } catch (error) {
      this.o.log.error(
        `somememos: the sign-in issuer could not be reached: ${(error as Error)?.message ?? String(error)}`,
      );
      return messagePage(
        503,
        'Sign-in is unavailable',
        'The sign-in service could not be reached. Try again in a minute.',
      );
    }
    await this.accounts.startSignIn({ ...checks, returnTo });
    return new Response(null, {
      status: 302,
      headers: {
        location: location.href,
        'cache-control': 'no-store',
        'set-cookie': cookie(url, SIGN_IN_COOKIE, checks.state, { maxAge: 600 }),
      },
    });
  }

  private async callback(request: Request, address: string): Promise<Response> {
    // Counted apart from the starts: a flood of starts from one address (or
    // from everyone behind one proxy) cannot stop a sign-in already under way.
    this.admit(`callback:${address}`);
    const url = new URL(request.url);
    const clearSignIn = cookie(url, SIGN_IN_COOKIE, '', { maxAge: 0 });
    const headers = new Headers({ 'set-cookie': clearSignIn });
    const invalid = () =>
      messagePage(
        400,
        'Sign-in did not work',
        'This sign-in link is no longer valid (it was used already, has expired, or was started in another browser). Start again.',
        headers,
      );
    if (url.searchParams.has('error')) {
      return messagePage(
        400,
        'Sign-in was cancelled',
        'Nothing changed. You can start again.',
        headers,
      );
    }
    const state = url.searchParams.get('state');
    const cookieState = siteCookie(request, SIGN_IN_COOKIE);
    if (state === null || cookieState === null || !sameSecret(state, cookieState)) return invalid();
    const pending = await this.accounts.takeSignIn(state);
    if (!pending) return invalid();
    // The answer's headers, but for the session cookie, are made before anything is
    // stored, so a bad header can never leave a session (or a browser client) behind.
    const redirect = new Headers(headers);
    redirect.set('location', safeReturn(pending.returnTo));
    redirect.set('cache-control', 'no-store');
    const redirectUri = new URL('/auth/google/callback', url).href;
    let claims;
    try {
      claims = await (this.o.oidc as OidcClient).finish(redirectUri, url.searchParams, {
        state,
        nonce: pending.nonce,
        verifier: pending.verifier,
      });
    } catch (error) {
      if (!(error instanceof SignInError)) throw error;
      this.o.log.warn(`somememos: a sign-in was refused: ${error.message}`);
      return invalid();
    }
    if (claims.email === null || !claims.emailVerified) {
      return messagePage(
        403,
        'Email address not verified',
        'Your Google account has no verified email address, so it cannot sign in here.',
        headers,
      );
    }
    const email = claims.email.toLowerCase();
    if (this.o.allowedEmails !== null && !this.o.allowedEmails.includes(email)) {
      return messagePage(
        403,
        'This server is private',
        'Only the people its owner has invited can sign in to this server.',
        headers,
      );
    }
    const svc = this.o.service as BrainService;
    const { account } = await this.accounts.upsertAccount({
      sub: claims.sub,
      email: claims.email,
      name: claims.name,
    });
    if (this.o.ownerEmail !== null && email === this.o.ownerEmail) {
      const adopted = await svc.adopt(account.id);
      if (adopted > 0) {
        this.o.log.info(
          `somememos: the owner's account adopted ${adopted} brain(s) of the single-user server`,
        );
      }
    }
    if ((await svc.list(account.id)).length === 0) {
      await svc.create(account.id, FIRST_BRAIN, null).catch((error: unknown) => {
        // Two first sign-ins at once: the other made it.
        if ((error as { code?: string }).code !== 'brain-exists') throw error;
      });
    }
    const { session } = await this.accounts.openSession(account, {
      userAgent: request.headers.get('user-agent'),
      address,
    });
    redirect.append(
      'set-cookie',
      // The browser keeps it as long as the session can last; the server ends idle ones itself.
      cookie(url, SESSION_COOKIE, session, { maxAge: this.accounts.sessionMaxSeconds }),
    );
    return new Response(null, { status: 303, headers: redirect });
  }

  private async signOut(request: Request, as: { location: string } | null): Promise<Response> {
    const url = new URL(request.url);
    const value = siteCookie(request, SESSION_COOKIE);
    const signedOut = value !== null && (await this.accounts.endSession(value));
    const clear = cookie(url, SESSION_COOKIE, '', { maxAge: 0 });
    if (as) {
      return new Response(null, {
        status: 303,
        headers: { location: as.location, 'set-cookie': clear, 'cache-control': 'no-store' },
      });
    }
    return json(200, { signedOut }, { 'set-cookie': clear });
  }

  private async device(request: Request, address: string): Promise<Response> {
    // The owner's approval page, counted apart from the unauthenticated device starts.
    this.admit(`approve:${address}`);
    const url = new URL(request.url);
    const principal = await this.sessionOf(request, address);
    if (!principal?.account) {
      if (request.method === 'POST') {
        return messagePage(
          401,
          'Sign in first',
          'Your session ended. Open the address again to sign in.',
        );
      }
      const back = `/auth/device${url.search}`;
      return new Response(null, {
        status: 303,
        headers: {
          location: `/auth/google?return=${encodeURIComponent(back)}`,
          'cache-control': 'no-store',
        },
      });
    }
    const account = principal.account;
    const guessKeys = [`account:${account.id}`, `address:${address}`];
    const guessed = () => guessKeys.map((k) => this.o.guessLimiter.peek(k)).find((w) => w > 0) ?? 0;
    const missed = (status: number) => {
      for (const k of guessKeys) this.o.guessLimiter.take(k);
      return codeEntryPage(
        status,
        'No request with that code is waiting. Codes work once and for 10 minutes; check the code, or run somememos login again.',
      );
    };
    const tooMany = (wait: number) =>
      messagePage(
        429,
        'Too many tries',
        'Too many codes did not match. Wait a few minutes and try again.',
        {
          'retry-after': String(wait),
        },
      );

    if (request.method === 'GET') {
      const typed = url.searchParams.get('code');
      if (typed === null || typed.trim() === '') return codeEntryPage();
      const wait = guessed();
      if (wait > 0) return tooMany(wait);
      const found = await this.accounts.findDevice(typed);
      if (!found) return missed(404);
      return approvalPage(found, this.o.now(), account.email);
    }

    // POST: the owner's decision, from this site only.
    if (!sameSite(request))
      return messagePage(403, 'Not allowed', 'Approve devices from this site itself.');
    const type = request.headers.get('content-type') ?? '';
    if (!/^application\/x-www-form-urlencoded\b/i.test(type)) {
      return messagePage(415, 'Not understood', 'Send the approval form.');
    }
    const form = new URLSearchParams((await readBody(request, 8192)).toString('utf8'));
    const code = form.get('code') ?? '';
    const decision = form.get('decision');
    const wait = guessed();
    if (wait > 0) return tooMany(wait);
    if (decision !== 'approve' && decision !== 'refuse') {
      return messagePage(400, 'Not understood', 'Choose Approve or Refuse.');
    }
    const found = normalizeUserCode(code) === null ? null : await this.accounts.findDevice(code);
    if (!found) return missed(404);
    if (decision === 'refuse') {
      await this.accounts.decideDevice(account.id, code, { approve: false });
      return messagePage(200, 'Refused', 'The device was refused. It gets no access.');
    }
    const days = Number(form.get('days') ?? DEFAULT_TOKEN_DAYS);
    if (!(TOKEN_DAYS as readonly number[]).includes(days)) {
      return messagePage(400, 'Not understood', 'Choose 30, 90 or 365 days.');
    }
    const name = cleanClientName(form.get('name') ?? '') || found.machine;
    const done = await this.accounts.decideDevice(account.id, code, {
      approve: true,
      name,
      days: days as TokenDays,
    });
    if (!done) return missed(404);
    return messagePage(
      200,
      'Approved',
      `"${name}" can now finish signing in, and its token works for ${days} days. You can close this page.`,
    );
  }

  // --- JSON

  /**
   * `/api/auth/…` and `/api/clients…`. `authenticate` is the API's check
   * (failed attempts limited, per-account rate limit, same-origin for
   * cookies); `optional` lets `me` answer a request with no credential.
   */
  async api(
    request: Request,
    segments: readonly string[],
    address: string,
    authenticate: (optional: boolean) => Promise<Principal | null>,
  ): Promise<Response> {
    const method = request.method;
    const path = segments.join('/');
    const allow = (...methods: string[]) => {
      if (!methods.includes(method)) {
        throw new HttpError(405, 'method-not-allowed', `use ${methods.join(' or ')}`, {
          allow: methods.join(', '),
        });
      }
    };

    if (path === 'auth/me') {
      allow('GET');
      const principal = await authenticate(true);
      return json(200, {
        mode: this.o.mode,
        signedIn: principal !== null,
        ...(principal?.via
          ? {
              via: principal.via,
              account: principal.account,
              client: principal.client,
            }
          : {}),
      });
    }
    if (this.o.mode !== 'accounts') {
      throw new HttpError(
        404,
        'single-user',
        'this server runs for a single user: it has no sign-in or clients',
      );
    }
    if (path === 'auth/sign-out') {
      allow('POST');
      if (!sameSite(request))
        throw new HttpError(403, 'cross-origin', 'cross-origin requests are not allowed');
      return this.signOut(request, null);
    }
    if (path === 'auth/device') {
      allow('POST');
      this.admit(address);
      const { machine } = await body(request, DeviceStartBody);
      const started = await this.accounts.startDevice({ machine: machine ?? '', address });
      const origin = new URL(request.url).origin;
      return json(200, {
        deviceCode: started.deviceCode,
        userCode: started.userCode,
        verificationUri: `${origin}/auth/device`,
        verificationUriComplete: `${origin}/auth/device?code=${encodeURIComponent(started.userCode)}`,
        expiresIn: started.expiresIn,
        interval: started.interval,
      });
    }
    if (path === 'auth/device/token') {
      allow('POST');
      // Polls are limited per address apart from the other sign-in endpoints (a poll every 5 s fits).
      this.admit(`poll:${address}`);
      const { deviceCode } = await body(request, DeviceTokenBody);
      const poll = await this.accounts.pollDevice(deviceCode);
      if (poll.status === 'approved') {
        return json(200, { token: poll.token, client: poll.client, account: poll.account });
      }
      if (poll.status === 'invalid-grant') this.o.failures.fail(address);
      const messages: Record<typeof poll.status, string> = {
        'authorization-pending': 'waiting for the owner to approve',
        'slow-down': 'polling too often: wait longer between requests',
        'access-denied': 'the owner refused this device',
        'expired-token': 'the code has expired: start again',
        'invalid-grant': 'no such device code, or its token was already handed out',
      };
      throw new HttpError(
        400,
        poll.status,
        messages[poll.status],
        {},
        poll.interval !== undefined ? { interval: poll.interval } : {},
      );
    }

    if (segments[0] === 'clients') {
      const principal = await authenticate(false);
      if (principal?.via !== 'session' || !principal.account || !principal.client) {
        throw new HttpError(403, 'session-required', 'only the owner, signed in, manages clients');
      }
      const account = principal.account.id;
      const me = principal.client.id;
      if (segments.length === 1) {
        allow('GET', 'POST');
        if (method === 'GET')
          return json(200, { clients: await this.accounts.listClients(account, me) });
        const { name, expiresInDays } = await body(request, ClientCreateBody);
        const made = await this.accounts.createTokenClient(
          account,
          name,
          expiresInDays ?? DEFAULT_TOKEN_DAYS,
        );
        return json(201, { token: made.token, client: made.client });
      }
      const id = segments[1] as string;
      if (segments.length === 3 && /^c_[0-9a-z]{26}$/.test(id)) {
        const action = segments[2];
        allow('POST');
        if (action === 'rename') {
          const { name } = await body(request, ClientRenameBody);
          return json(200, await this.accounts.renameClient(account, id, name, me));
        }
        if (action === 'renew') {
          const { expiresInDays } = await body(request, ClientRenewBody);
          return json(
            200,
            await this.accounts.renewClient(account, id, expiresInDays ?? DEFAULT_TOKEN_DAYS, me),
          );
        }
        if (action === 'revoke')
          return json(200, await this.accounts.revokeClient(account, id, me));
      }
      if (segments.length >= 2 && !/^c_[0-9a-z]{26}$/.test(id)) {
        throw new HttpError(404, 'client-not-found', 'no such client');
      }
    }
    throw new HttpError(404, 'not-found', 'no such route');
  }
}
