// The few server-rendered pages sign-in needs (accounts mode): errors on the
// way back from the issuer, and the device approval page of `somememos
// login`. Plain, accessible HTML with no script (they work without
// JavaScript), a strict content security policy, and never cached.
//
// They look like the web app: its palette (a light/dark pair for every
// color, following the device's setting), its type, buttons and cards, at
// phone and desktop width. The styles are inline because the policy allows
// nothing else; they mirror apps/web/src/app.css, which stays the source of
// the palette.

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
:root {
  color-scheme: light dark;
  --bg: light-dark(#fbfaf7, #15171a);
  --surface: light-dark(#ffffff, #1d2024);
  --surface-2: light-dark(#f2f0eb, #262a2f);
  --border: light-dark(#dedad2, #363b42);
  --border-strong: light-dark(#b9b3a8, #4c535c);
  --text: light-dark(#1d1f22, #e9e7e3);
  --text-muted: light-dark(#5b5f66, #a7acb3);
  --accent: light-dark(#2f5d9b, #8fb6ee);
  --accent-strong: light-dark(#234a7d, #b3cdf4);
  --accent-soft: light-dark(#e3ecf8, #22324a);
  --on-accent: light-dark(#ffffff, #10151c);
  --up: light-dark(#2f7a3d, #84d192);
  --danger: light-dark(#b3261e, #ff8f87);
  --danger-soft: light-dark(#fbe4e2, #3e1f1d);
  --warn-soft: light-dark(#fff3cd, #3a3017);
  --warn-text: light-dark(#5c4300, #f1d58a);
  --focus: light-dark(#1f6feb, #79b0ff);
  --font-sans: system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif;
  --font-mono: ui-monospace, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace;
  --radius: 10px;
  --radius-sm: 6px;
  --target: 24px;
}
@media (pointer: coarse) { :root { --target: 44px; } }
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
body {
  margin: 0; background: var(--bg); color: var(--text);
  font-family: var(--font-sans); font-size: 1rem; line-height: 1.5; overflow-wrap: break-word;
}
a { color: var(--accent); }
a:hover { color: var(--accent-strong); }
code { font-family: var(--font-mono); font-size: 0.9em; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; border-radius: 4px; }
.top {
  display: flex; align-items: center; min-height: 3.25rem; padding: 0 1rem;
  border-bottom: 1px solid var(--border); background: var(--surface);
}
.brand { color: var(--text); font-weight: 700; font-size: 1.05rem; text-decoration: none; }
.brand:hover { color: var(--text); }
main { max-width: 34rem; margin: 0 auto; padding: 1.5rem 1rem 3rem; }
.card {
  background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 1.25rem; border-top: 4px solid var(--accent);
}
.card.error { border-top-color: var(--danger); }
.card.ok { border-top-color: var(--up); }
h1 { margin: 0 0 0.75rem; font-size: 1.45rem; line-height: 1.25; }
p { margin: 0 0 0.75rem; }
.muted { color: var(--text-muted); font-size: 0.9rem; }
form + .muted { margin: 1rem 0 0; }
.facts { display: grid; gap: 0.5rem; margin: 0 0 1rem; }
.facts div { padding: 0.5rem 0.75rem; background: var(--surface-2); border-radius: var(--radius-sm); }
.facts dt { font-size: 0.8rem; color: var(--text-muted); }
.facts dd { margin: 0; }
.code { font-family: var(--font-mono); font-size: 1.35rem; letter-spacing: 0.12em; font-weight: 700; }
.unverified {
  display: inline-block; margin-left: 0.25rem; padding: 0 0.5rem; border-radius: 999px;
  border: 1px solid currentColor; color: var(--warn-text); background: var(--warn-soft);
  font-size: 0.78rem; font-weight: 600; white-space: nowrap;
}
.notice { border-radius: var(--radius-sm); padding: 0.75rem 1rem; background: var(--warn-soft); color: var(--warn-text); }
.notice.error { background: var(--danger-soft); color: var(--danger); }
.asked { font-size: 1.1rem; padding: 0.6rem 0.75rem; background: var(--surface-2); border-radius: var(--radius-sm); }
.asked .address { font-family: var(--font-mono); font-size: 1.15rem; }
form { display: grid; gap: 1rem; margin: 0; }
.field { display: grid; gap: 0.25rem; }
label, legend { font-weight: 600; font-size: 0.9rem; }
input[type=text] {
  width: 100%; min-height: var(--target); padding: 0.45rem 0.65rem; font: inherit;
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
  background: var(--surface); color: var(--text);
}
fieldset { border: 0; margin: 0; padding: 0; }
legend { margin-bottom: 0.25rem; padding: 0; }
.choices { display: flex; flex-wrap: wrap; gap: 0.25rem 1.25rem; }
.choices label { display: flex; align-items: center; gap: 0.5rem; min-height: var(--target); font-weight: 400; font-size: 1rem; }
.choices input { width: 1.1rem; height: 1.1rem; margin: 0; accent-color: var(--accent); }
.actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
button, .button {
  display: inline-flex; align-items: center; justify-content: center;
  min-height: var(--target); min-width: var(--target); padding: 0.4rem 0.9rem;
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
  background: var(--surface); color: var(--text); font: inherit; font-size: 0.95rem; line-height: 1.2;
  text-decoration: none; cursor: pointer;
}
button:hover, .button:hover { background: var(--surface-2); color: var(--text); }
.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); font-weight: 600; }
.primary:hover { background: var(--accent-strong); border-color: var(--accent-strong); color: var(--on-accent); }
.danger { color: var(--danger); border-color: currentColor; }
.danger:hover { color: var(--danger); }
@media (min-width: 40rem) {
  main { padding-top: 3rem; }
  .card { padding: 1.5rem 1.75rem; }
  .facts { grid-template-columns: 1fr 1fr; }
  .facts .wide { grid-column: 1 / -1; }
}
`;

export type PageTone = 'info' | 'ok' | 'error';

/** A whole page. `body` is HTML the caller built from escaped parts. */
export function page(
  status: number,
  title: string,
  body: string,
  headers: Record<string, string> | Headers = {},
  tone: PageTone = status >= 400 ? 'error' : 'info',
): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)} · somememos</title>
<style>${STYLE}</style>
</head>
<body>
<header class="top"><a class="brand" href="/">somememos</a></header>
<main>
<div class="card ${tone}">
<h1>${escapeHtml(title)}</h1>
${body}
</div>
</main>
</body>
</html>
`;
  const all = new Headers(headers);
  for (const [k, v] of Object.entries(PAGE_HEADERS)) if (!all.has(k)) all.set(k, v);
  return new Response(html, { status, headers: all });
}

/** A link offered on a message page. */
export interface PageLink {
  readonly href: string;
  readonly label: string;
  readonly primary?: boolean;
}

const BACK: PageLink = { href: '/', label: 'Back to somememos' };
const SIGN_IN_AGAIN: PageLink = { href: '/auth/google', label: 'Sign in again', primary: true };

/** The way on from each message page the sign-in routes show, by its title. */
const LINKS_BY_TITLE: Readonly<Record<string, readonly PageLink[]>> = {
  'Sign-in did not work': [SIGN_IN_AGAIN, BACK],
  'Sign-in was cancelled': [{ ...SIGN_IN_AGAIN, label: 'Try again' }, BACK],
  'Sign in first': [
    { href: '/auth/google?return=%2Fauth%2Fdevice', label: 'Sign in', primary: true },
    BACK,
  ],
  'Sign-in is unavailable': [{ ...SIGN_IN_AGAIN, label: 'Try again' }, BACK],
};

/** A page with one paragraph and a way on (by default, back to the app). */
export function messagePage(
  status: number,
  title: string,
  message: string,
  headers: Record<string, string> | Headers = {},
  links: readonly PageLink[] = LINKS_BY_TITLE[title] ?? [BACK],
): Response {
  const actions = links
    .map(
      (l) =>
        `<a class="button${l.primary ? ' primary' : ''}" href="${escapeHtml(l.href)}">${escapeHtml(l.label)}</a>`,
    )
    .join('\n');
  return page(
    status,
    title,
    `<p>${escapeHtml(message)}</p>\n<div class="actions">${actions}</div>`,
    headers,
    status >= 400 ? 'error' : status === 200 && title !== 'Refused' ? 'ok' : 'info',
  );
}

/** The page after the owner approved a device: `name` is the client's name, isolated from the text around it. */
export function approvedPage(name: string, days: number): Response {
  return page(
    200,
    'Approved',
    `<p>“<bdi>${escapeHtml(name.slice(0, 100))}</bdi>” can now finish signing in, and its token works for ${days} days. You can close this page.</p>
<div class="actions"><a class="button" href="/clients">See your clients</a><a class="button" href="/">Back to somememos</a></div>`,
    {},
    'ok',
  );
}

/** The device page's first step: type the code the CLI shows. */
export function codeEntryPage(status = 200, problem: string | null = null): Response {
  return page(
    status,
    'Approve a device',
    `${problem ? `<p class="notice error" role="alert">${escapeHtml(problem)}</p>\n` : ''}<p>Type the code that <code>somememos login</code> shows on the machine you want to give access.</p>
<form method="get" action="/auth/device">
<div class="field">
<label for="code">Code</label>
<input type="text" id="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" required>
</div>
<div class="actions"><button type="submit" class="primary">Continue</button></div>
</form>`,
    {},
    status >= 400 ? 'error' : 'info',
  );
}

const ago = (seconds: number) =>
  seconds < 90 ? 'just now' : `${Math.round(seconds / 60)} minutes ago`;

/**
 * The approval form: who is asking, a name for the client, the expiry,
 * approve or refuse. `approver` is the address the server sees this page's
 * request come from; when the login was asked from another address, a plain
 * warning says so (client security review, finding 3: a server that relays
 * a login asks from its own address, not the owner's machine).
 */
export function approvalPage(
  request: DeviceRequest,
  now: number,
  email: string,
  approver: string,
): Response {
  const elsewhere = request.requestedFrom !== approver;
  const days = TOKEN_DAYS.map(
    (d) =>
      `<label for="days-${d}"><input type="radio" id="days-${d}" name="days" value="${d}"${d === DEFAULT_TOKEN_DAYS ? ' checked' : ''}> ${d} days</label>`,
  ).join('\n');
  return page(
    200,
    'Approve a device',
    `<p>A machine asks to read and change your second brains as <strong>${escapeHtml(email)}</strong>.</p>
<p class="asked" data-testid="asked-from">Asked from <strong class="address">${escapeHtml(request.requestedFrom)}</strong>, ${ago(now - request.createdAt)}</p>
${
  elsewhere
    ? `<p class="notice error" data-testid="asked-elsewhere">This request was made from another address (${escapeHtml(request.requestedFrom)}) than the one you are using now (${escapeHtml(approver)}). That is expected if you ran <code>somememos login</code> on another machine or network; if you did not, refuse: someone may be passing a login on to keep its token.</p>
`
    : ''
}<dl class="facts">
<div><dt>Code</dt><dd class="code">${escapeHtml(request.userCode)}</dd></div>
<div class="wide"><dt>It calls itself</dt><dd><strong><bdi>${escapeHtml(request.machine)}</bdi></strong> <span class="unverified">unverified: the machine named itself</span></dd></div>
</dl>
<p class="notice">Approve only a request you started yourself: you just ran <code>somememos login</code> on that machine, and it shows this same code. If not, refuse.</p>
<form method="post" action="/auth/device">
<input type="hidden" name="code" value="${escapeHtml(request.userCode)}">
<div class="field">
<label for="name">Name this client</label>
<input type="text" id="name" name="name" maxlength="100" value="${escapeHtml(request.machine)}" autocomplete="off" required aria-describedby="name-hint">
<span class="muted" id="name-hint">The change log shows this name for everything it changes. For example, “Hermes on the Mac mini”.</span>
</div>
<fieldset>
<legend>Its token works for</legend>
<div class="choices">
${days}
</div>
</fieldset>
<div class="actions">
<button type="submit" name="decision" value="approve" class="primary">Approve</button>
<button type="submit" name="decision" value="refuse" class="danger" formnovalidate>Refuse</button>
</div>
</form>
<p class="muted">You can rename, renew or revoke it later on the Clients page.</p>`,
  );
}
