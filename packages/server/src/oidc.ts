// Sign in with Google: the OpenID Connect authorization-code flow with PKCE,
// state and nonce (PLAN.md section 8), through `openid-client` (which also
// checks the ID token's issuer, audience, expiry, nonce and, with
// non-repudiation checks on, its signature against the issuer's keys).
//
// The issuer is Google's unless `SOMEMEMOS_OIDC_ISSUER` names another (a
// local stub in tests; http is allowed only for localhost there). Nothing
// from the issuer is kept but the subject, the email address (only when
// verified) and the display name: no Google token is stored.

import * as client from 'openid-client';
import type { OidcConfig } from './config.js';

/** What a sign-in yields: the issuer's subject id, address and display name. */
export interface SignInClaims {
  readonly sub: string;
  readonly email: string | null;
  readonly emailVerified: boolean;
  readonly name: string | null;
}

/** The secrets of one sign-in in progress (kept on the server, single use). */
export interface SignInChecks {
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
}

/** A refused sign-in: the detail is for the server's log, never for the page. */
export class SignInError extends Error {
  override name = 'SignInError';
}

export class OidcClient {
  private readonly oidc: OidcConfig;
  private configuration: Promise<client.Configuration> | null = null;

  constructor(oidc: OidcConfig) {
    this.oidc = oidc;
  }

  get issuer(): string {
    return this.oidc.issuer;
  }

  private config(): Promise<client.Configuration> {
    if (!this.configuration) {
      const url = new URL(this.oidc.issuer);
      const insecure = url.protocol === 'http:';
      const pending = client
        .discovery(
          url,
          this.oidc.clientId,
          undefined,
          client.ClientSecretPost(this.oidc.clientSecret),
          { ...(insecure ? { execute: [client.allowInsecureRequests] } : {}), timeout: 10 },
        )
        .then((config) => {
          client.enableNonRepudiationChecks(config);
          return config;
        });
      // A failed discovery is tried again on the next sign-in.
      pending.catch(() => {
        if (this.configuration === pending) this.configuration = null;
      });
      this.configuration = pending;
    }
    return this.configuration;
  }

  /** Fresh secrets for one sign-in. */
  static checks(): SignInChecks {
    return {
      state: client.randomState(),
      nonce: client.randomNonce(),
      verifier: client.randomPKCECodeVerifier(),
    };
  }

  /** The issuer's authorization address for a sign-in that returns to `redirectUri`. */
  async authorizationUrl(redirectUri: string, checks: SignInChecks): Promise<URL> {
    const config = await this.config();
    return client.buildAuthorizationUrl(config, {
      redirect_uri: redirectUri,
      scope: 'openid email profile',
      response_type: 'code',
      state: checks.state,
      nonce: checks.nonce,
      code_challenge: await client.calculatePKCECodeChallenge(checks.verifier),
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
  }

  /**
   * Exchanges the code in `callback` (the callback request's query, on
   * `redirectUri`) for the ID token's claims, checking state, nonce and PKCE.
   * Throws `SignInError` when anything does not match.
   */
  async finish(
    redirectUri: string,
    callback: URLSearchParams,
    checks: SignInChecks,
  ): Promise<SignInClaims> {
    const config = await this.config();
    const current = new URL(redirectUri);
    current.search = callback.toString();
    let claims: client.IDToken | undefined;
    try {
      const tokens = await client.authorizationCodeGrant(config, current, {
        pkceCodeVerifier: checks.verifier,
        expectedState: checks.state,
        expectedNonce: checks.nonce,
        idTokenExpected: true,
      });
      claims = tokens.claims();
    } catch (error) {
      throw new SignInError(
        `the issuer's answer was refused: ${(error as Error)?.message ?? String(error)}`,
      );
    }
    if (!claims || typeof claims.sub !== 'string' || claims.sub === '') {
      throw new SignInError('the ID token has no subject');
    }
    const email = typeof claims.email === 'string' ? claims.email : null;
    return {
      sub: claims.sub,
      email,
      emailVerified: claims.email_verified === true,
      name: typeof claims.name === 'string' ? claims.name.slice(0, 200) : null,
    };
  }
}
