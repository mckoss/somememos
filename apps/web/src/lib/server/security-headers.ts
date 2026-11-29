// Headers every response the server renders carries (hooks.server.ts),
// unless the response set its own: the blog and the API do. The app's
// content security policy comes from SvelteKit (vite.config.ts). Static
// files (the built app, icons) are served before the hook runs.

export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
});

/**
 * The app's own pages (HTML the server renders, not the blog's, which set
 * their own) are never stored by the browser or a proxy: a page that showed
 * a token to copy must not come back from a cache (client security review,
 * unconfirmed finding b). The offline shell is a static file the service
 * worker keeps; this does not touch it.
 */
export const APP_PAGE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'cache-control': 'no-store',
});

/** `response` with every `SECURITY_HEADERS` entry it does not already have. */
export function withSecurityHeaders(response: Response): Response {
  const html = (response.headers.get('content-type') ?? '').startsWith('text/html');
  const wanted = { ...SECURITY_HEADERS, ...(html ? APP_PAGE_HEADERS : {}) };
  const missing = Object.entries(wanted).filter(([name]) => !response.headers.has(name));
  if (missing.length === 0) return response;
  try {
    for (const [name, value] of missing) response.headers.set(name, value);
    return response;
  } catch {
    // Immutable headers (a response passed through from fetch): copy them.
    const headers = new Headers(response.headers);
    for (const [name, value] of missing) headers.set(name, value);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}
