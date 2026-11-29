// A stub OpenID Connect issuer for tests (test-only, excluded from the
// build): discovery, keys, an authorization endpoint that signs in whoever
// the test chose at once (no page), and a token endpoint that checks the
// client's secret, the code (single use), the redirect address and PKCE,
// and returns an RS256-signed ID token. A test can tamper with the next ID
// token (audience, nonce, email verification) to see the server refuse it.
//
// Point a server at it with `SOMEMEMOS_OIDC_ISSUER=<url>` (or the config's
// `oidc.issuer`); the built app in Playwright can use it the same way. Every
// person in it is invented.

import { createHash, randomBytes } from 'node:crypto';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

export interface StubUser {
  readonly sub: string;
  readonly email: string;
  readonly emailVerified?: boolean;
  readonly name?: string;
}

/** Changes to the next ID token the stub issues (then forgotten). */
export interface StubTamper {
  readonly audience?: string;
  readonly nonce?: string;
  readonly issuer?: string;
}

export interface StubIssuer {
  readonly url: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** Who the next authorization signs in as. */
  user: StubUser;
  /** Applied to the next ID token only. */
  tamper: StubTamper | null;
  /** How many codes the token endpoint refused (reused, wrong verifier, …). */
  readonly refused: number;
  close(): Promise<void>;
}

interface Grant {
  readonly user: StubUser;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly nonce: string | null;
  readonly challenge: string | null;
  used: boolean;
}

const b64url = (b: Buffer) => b.toString('base64url');

/** Starts a stub issuer on 127.0.0.1 at a free port. */
export async function startStubIssuer(
  options: { clientId?: string; clientSecret?: string; user?: StubUser } = {},
): Promise<StubIssuer> {
  const clientId = options.clientId ?? 'stub-client-id.apps.example.test';
  const clientSecret = options.clientSecret ?? 'stub-client-secret-0123456789';
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'stub-1', alg: 'RS256', use: 'sig' };
  const grants = new Map<string, Grant>();
  let url = '';
  const state = {
    user: options.user ?? {
      sub: '100000000000000000001',
      email: 'ada@example.com',
      name: 'Ada Example',
    },
    tamper: null as StubTamper | null,
    refused: 0,
  };

  const send = (res: ServerResponse, status: number, body: unknown, headers = {}) => {
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      ...headers,
    });
    res.end(JSON.stringify(body));
  };
  const refuse = (res: ServerResponse, error: string) => {
    state.refused++;
    send(res, 400, { error });
  };
  const readForm = (req: IncomingMessage) =>
    new Promise<URLSearchParams>((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
      req.on('error', reject);
    });

  const server = createServer((req, res) => {
    void (async () => {
      const u = new URL(req.url ?? '/', url);
      if (u.pathname === '/.well-known/openid-configuration') {
        return send(res, 200, {
          issuer: url,
          authorization_endpoint: `${url}/authorize`,
          token_endpoint: `${url}/token`,
          jwks_uri: `${url}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
          scopes_supported: ['openid', 'email', 'profile'],
        });
      }
      if (u.pathname === '/jwks') return send(res, 200, { keys: [jwk] });
      if (u.pathname === '/authorize') {
        const q = u.searchParams;
        const redirectUri = q.get('redirect_uri') ?? '';
        if (q.get('client_id') !== clientId || q.get('response_type') !== 'code' || !redirectUri) {
          return send(res, 400, { error: 'invalid_request' });
        }
        const code = b64url(randomBytes(24));
        grants.set(code, {
          user: state.user,
          clientId,
          redirectUri,
          nonce: q.get('nonce'),
          challenge: q.get('code_challenge_method') === 'S256' ? q.get('code_challenge') : null,
          used: false,
        });
        const back = new URL(redirectUri);
        back.searchParams.set('code', code);
        if (q.get('state') !== null) back.searchParams.set('state', q.get('state') as string);
        res.writeHead(302, { location: back.href });
        return res.end();
      }
      if (u.pathname === '/token' && req.method === 'POST') {
        const form = await readForm(req);
        let id = form.get('client_id');
        let secret = form.get('client_secret');
        const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '');
        if (basic) {
          const [i, s] = Buffer.from(basic[1] as string, 'base64')
            .toString('utf8')
            .split(':');
          id = decodeURIComponent(i ?? '');
          secret = decodeURIComponent(s ?? '');
        }
        if (id !== clientId || secret !== clientSecret) return refuse(res, 'invalid_client');
        const grant = grants.get(form.get('code') ?? '');
        if (!grant || grant.used || form.get('grant_type') !== 'authorization_code') {
          return refuse(res, 'invalid_grant');
        }
        grant.used = true;
        if (form.get('redirect_uri') !== grant.redirectUri) return refuse(res, 'invalid_grant');
        const verifier = form.get('code_verifier') ?? '';
        const challenge = b64url(createHash('sha256').update(verifier).digest());
        if (grant.challenge === null || challenge !== grant.challenge) {
          return refuse(res, 'invalid_grant');
        }
        const tamper = state.tamper ?? {};
        state.tamper = null;
        const now = Math.floor(Date.now() / 1000);
        const nonce = tamper.nonce ?? grant.nonce;
        const idToken = await new SignJWT({
          email: grant.user.email,
          email_verified: grant.user.emailVerified ?? true,
          ...(grant.user.name ? { name: grant.user.name } : {}),
          ...(nonce ? { nonce } : {}),
        })
          .setProtectedHeader({ alg: 'RS256', kid: 'stub-1' })
          .setIssuer(tamper.issuer ?? url)
          .setAudience(tamper.audience ?? grant.clientId)
          .setSubject(grant.user.sub)
          .setIssuedAt(now)
          .setExpirationTime(now + 3600)
          .sign(privateKey);
        return send(res, 200, {
          access_token: b64url(randomBytes(24)),
          token_type: 'Bearer',
          expires_in: 3600,
          id_token: idToken,
        });
      }
      send(res, 404, { error: 'not_found' });
    })().catch((error: unknown) => send(res, 500, { error: String(error) }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    clientId,
    clientSecret,
    get user() {
      return state.user;
    },
    set user(user: StubUser) {
      state.user = user;
    },
    get tamper() {
      return state.tamper;
    },
    set tamper(t: StubTamper | null) {
      state.tamper = t;
    },
    get refused() {
      return state.refused;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
