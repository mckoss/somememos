// The few server-rendered pages sign-in needs (accounts mode): errors on the
// way back from the issuer, and the device approval page of `somememos
// login`. Plain, accessible HTML with no script, a strict content security
// policy, and never cached. The web app may restyle them later.

import type { DeviceRequest } from './accounts.js';
import { TOKEN_DAYS, DEFAULT_TOKEN_DAYS } from './accounts.js';

const ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** `text` safe to put in HTML text or a quoted attribute. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c] as string);
}

export const PAGE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  // Not no-referrer: a form posted from a no-referrer page sends `Origin: null`, which the same-site check refuses.
  'referrer-policy': 'same-origin',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
});

const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; line-height: 1.5; }
  body { max-width: 34rem; margin: 2rem auto; padding: 0 1rem; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin-top: 1rem; font-weight: 600; }
  input[type=text] { font: inherit; padding: .4rem; width: 100%; box-sizing: border-box; }
  fieldset { margin-top: 1rem; border: 1px solid #8884; }
  fieldset label { display: inline; font-weight: normal; margin-right: 1rem; }
  .code { font-family: ui-monospace, monospace; font-size: 1.3rem; letter-spacing: .1em; }
  .note { color: #b45309; }
  .actions { margin-top: 1.5rem; display: flex; gap: 1rem; }
  button { font: inherit; padding: .5rem 1rem; }
`;

/** A whole page. `body` is HTML the caller built from escaped parts. */
export function page(
  status: number,
  title: string,
  body: string,
  headers: Record<string, string> | Headers = {},
): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · somememos</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
${body}
</main>
</body>
</html>
`;
  const all = new Headers(headers);
  for (const [k, v] of Object.entries(PAGE_HEADERS)) if (!all.has(k)) all.set(k, v);
  return new Response(html, { status, headers: all });
}

/** A page with one paragraph and a way back. */
export function messagePage(
  status: number,
  title: string,
  message: string,
  headers: Record<string, string> | Headers = {},
): Response {
  return page(
    status,
    title,
    `<p>${escapeHtml(message)}</p>\n<p><a href="/">Back to somememos</a></p>`,
    headers,
  );
}

/** The device page's first step: type the code the CLI shows. */
export function codeEntryPage(status = 200, problem: string | null = null): Response {
  return page(
    status,
    'Approve a device',
    `${problem ? `<p class="note" role="alert">${escapeHtml(problem)}</p>\n` : ''}<p>Type the code that <code>somememos login</code> shows on the machine you want to sign in.</p>
<form method="get" action="/auth/device">
<label for="code">Code</label>
<input type="text" id="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" required>
<div class="actions"><button type="submit">Continue</button></div>
</form>`,
  );
}

const ago = (seconds: number) =>
  seconds < 90 ? 'just now' : `${Math.round(seconds / 60)} minutes ago`;

/** The approval form: who is asking, a name for the client, the expiry, approve or refuse. */
export function approvalPage(request: DeviceRequest, now: number, email: string): Response {
  const days = TOKEN_DAYS.map(
    (d) =>
      `<input type="radio" id="days-${d}" name="days" value="${d}"${d === DEFAULT_TOKEN_DAYS ? ' checked' : ''}> <label for="days-${d}">${d} days</label>`,
  ).join('\n');
  return page(
    200,
    'Approve a device',
    `<p>A device asks to use your second brains as <strong>${escapeHtml(email)}</strong>.</p>
<dl>
<dt>Code</dt><dd class="code">${escapeHtml(request.userCode)}</dd>
<dt>It calls itself</dt><dd><strong>${escapeHtml(request.machine)}</strong> <span class="note">(unverified: the machine named itself)</span></dd>
<dt>Asked from</dt><dd>${escapeHtml(request.requestedFrom)}, ${ago(now - request.createdAt)}</dd>
</dl>
<p>Approve only if you just ran <code>somememos login</code> there and it shows this code.</p>
<form method="post" action="/auth/device">
<input type="hidden" name="code" value="${escapeHtml(request.userCode)}">
<label for="name">Name this client</label>
<input type="text" id="name" name="name" maxlength="100" value="${escapeHtml(request.machine)}" required>
<fieldset><legend>Its token expires after</legend>
${days}
</fieldset>
<div class="actions">
<button type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="refuse">Refuse</button>
</div>
</form>`,
  );
}
