// The web app on a server in accounts mode (docs/server.md, "Accounts mode";
// docs/web-app.md, "Signing in"): signing in with the stub issuer in place
// of Google, syncing with the session cookie, signing out, a session that
// ended, a browser signed in to another account, the device approval page,
// the token to copy, the Clients page, and the change log naming and
// filtering by client. Signed out and offline, the app works as before.
// One server per project, shared by the tests of this file; every person
// and machine is invented.

import type { Browser, BrowserContext, Page, TestInfo } from '@playwright/test';
import {
  startStubIssuer,
  type StubIssuer,
} from '../../../packages/server/src/oidc-stub.testing.ts';
import { clientGo, screenshotPath } from './fixtures.ts';
import { engineCall, expect, expectSynced, skipWithoutServer, test } from './sync-fixtures.ts';
import { TEST_TOKEN, freePort, startServer, type RunningServer } from './sync-server.ts';

skipWithoutServer();
test.describe.configure({ mode: 'serial' });

const PROTOCOL = { 'x-somememos-protocol': '2' } as const;

let issuer: StubIssuer;
let server: RunningServer;
/** A per-project tag, so the two projects' accounts never meet in the shared database. */
let tag = '';

const person = (name: string) => ({
  sub: `e2e-${tag}-${name}`,
  email: `${name}.${tag}@example.com`,
  name: `${name[0]!.toUpperCase()}${name.slice(1)} Example`,
});

test.beforeAll(async ({ browserName: _browser }, info) => {
  tag = info.project.name;
  issuer = await startStubIssuer({ user: person('ada') });
  const port = freePort();
  server = await startServer({
    port,
    databaseUrl: process.env.SYNC_E2E_DATABASE_URL as string,
    dataDir: process.env.SYNC_E2E_DATA_DIR as string,
    token: TEST_TOKEN,
    env: {
      GOOGLE_CLIENT_ID: issuer.clientId,
      GOOGLE_CLIENT_SECRET: issuer.clientSecret,
      SOMEMEMOS_OIDC_ISSUER: issuer.url,
      ORIGIN: `http://127.0.0.1:${port}`,
      // Every sign-in here comes from one address: the per-address limit would stop the suite.
      SOMEMEMOS_LIMIT_AUTH_REQUESTS: '10000',
    },
  });
});

test.afterAll(async () => {
  await server?.stop();
  await issuer?.close();
});

async function device(
  browser: Browser,
  info: TestInfo,
  colorScheme: 'light' | 'dark' = 'light',
): Promise<{ context: BrowserContext; page: Page }> {
  const use = info.project.use;
  const context = await browser.newContext({
    baseURL: server.url,
    viewport: use.viewport ?? null,
    isMobile: use.isMobile ?? false,
    hasTouch: use.hasTouch ?? false,
    deviceScaleFactor: 2,
    serviceWorkers: 'block',
    colorScheme,
  });
  return { context, page: await context.newPage() };
}

/** Opens the app where `path` says and waits for the brain. */
async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await page.waitForFunction(() => 'somememos' in globalThis);
}

/** Signs in through More → Sync as `who`, and comes back there. */
async function signInViaUi(page: Page, who: ReturnType<typeof person>): Promise<void> {
  issuer.user = who;
  await open(page, '/more#sync');
  await page.locator('#sync').getByTestId('sign-in').click();
  await page.waitForURL(/\/more#sync$/);
  await page.waitForFunction(() => 'somememos' in globalThis);
  await expect(page.getByTestId('signed-in-as')).toContainText(who.name);
}

/** Signs in without the app (a second browser for the same person, say). */
async function signInDirect(page: Page, who: ReturnType<typeof person>): Promise<void> {
  issuer.user = who;
  await page.goto('/auth/google?return=/more');
  await page.waitForURL(/\/more$/);
}

/** After signing in: chooses `main` and confirms the plan. */
async function connectMain(page: Page, kind: string): Promise<void> {
  const section = page.locator('#sync');
  await expect(section.getByText('Which second brain should this device sync with?')).toBeVisible();
  await section.getByRole('radio', { name: /^main\b/ }).check();
  await section.getByRole('button', { name: 'Next' }).click();
  await expect(section.getByTestId('sync-plan')).toHaveAttribute('data-kind', kind);
  await section.getByTestId('sync-confirm').click();
  await expect(section.getByTestId('sync-status')).toBeVisible();
  await expectSynced(page);
}

async function save(page: Page, path: string, text: string, message: string): Promise<void> {
  await engineCall(page, 'saveNote', path, text, { message });
}

/** Reads a note on the server through the browser's own session. */
async function serverNote(page: Page, path: string): Promise<number> {
  const r = await page.request.get(`/api/brains/main/notes/${path}?record=false`, {
    headers: PROTOCOL,
  });
  return r.status();
}

async function shot(page: Page, name: string, info: TestInfo, scheme = 'light'): Promise<void> {
  await page.screenshot({
    path: screenshotPath(`accounts-${name}-${scheme}`, info.project.name),
    fullPage: true,
    animations: 'disabled',
  });
}

/** The same page in the dark theme, then back to light. */
async function shotDark(page: Page, name: string, info: TestInfo): Promise<void> {
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot(page, name, info, 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
}

test('signs in, syncs with the session, and signs out', async ({ browser }, info) => {
  const ada = person('ada');
  const { context, page } = await device(browser, info);
  try {
    await open(page, '/more#sync');
    // Accounts mode: sign-in in place of the access token.
    const section = page.locator('#sync');
    await expect(section.getByTestId('sign-in')).toBeVisible();
    await expect(section.getByTestId('sync-token')).toHaveCount(0);
    await save(page, 'memos/Tea.md', '# Tea\n\nGreen, then black.\n', 'tea');
    await shot(page, 'signed-out', info);

    await signInViaUi(page, ada);
    await shot(page, 'choose', info);
    await connectMain(page, 'upload');
    await expect(section.getByTestId('sync-account')).toContainText(ada.name);
    await expect(section.getByTestId('sync-token-hint')).toHaveCount(0);
    expect(await serverNote(page, 'memos/Tea.md')).toBe(200);
    // Nothing secret reached the app's storage or URL.
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }));
    expect(stored).not.toMatch(/smm_|session/i);
    expect(page.url()).not.toMatch(/code=|token|session/);
    await shot(page, 'connected', info);
    await shotDark(page, 'connected', info);

    // Sign out: this device disconnects, its notes stay.
    await section.getByTestId('sign-out').click();
    await expect(page.getByRole('dialog')).toContainText('stay on this device');
    await page.getByTestId('sign-out-confirm').click();
    await expect(section.getByTestId('sign-in')).toBeVisible();
    await expect(page.getByTestId('sync-indicator')).toHaveCount(0);
    const me = await (await page.request.get('/api/auth/me')).json();
    expect(me).toMatchObject({ mode: 'accounts', signedIn: false });
    const note = await engineCall<{ text: string }>(page, 'readNote', 'memos/Tea.md', {
      record: false,
    });
    expect(note.text).toContain('Green, then black.');
  } finally {
    await context.close();
  }
});

test('a session that ended needs attention until the person signs in again', async ({
  browser,
}, info) => {
  const ada = person('ada');
  const { context, page } = await device(browser, info);
  const other = await device(browser, info);
  try {
    await open(page, '/');
    await signInViaUi(page, ada);
    await connectMain(page, 'download');

    // Ada revokes this browser from another one: its session ends at once.
    await signInDirect(other.page, ada);
    const list = (await (await other.page.request.get('/api/clients')).json()) as {
      clients: { id: string; kind: string; current: boolean; status: string }[];
    };
    const mine = (await (await page.request.get('/api/auth/me')).json()).client.id as string;
    expect(list.clients.find((c) => c.id === mine)?.status).toBe('active');
    const revoked = await other.page.request.post(`/api/clients/${mine}/revoke`, {
      headers: { origin: server.url },
    });
    expect(revoked.status()).toBe(200);

    await save(page, 'memos/Coffee.md', '# Coffee\n\nAfter the tea.\n', 'coffee');
    await page.locator('#sync').getByTestId('sync-now').click();
    const indicator = page.getByTestId('sync-indicator');
    await expect(indicator).toHaveAttribute('data-state', 'attention');
    await expect(indicator).toContainText('Sign in again');
    await expect(page.getByTestId('sync-problem')).toContainText('Your sign-in has ended');
    const view = await page.evaluate(() =>
      (
        globalThis as unknown as { somememos: { host: { sync: { status(): Promise<unknown> } } } }
      ).somememos.host.sync.status(),
    );
    expect(view).toMatchObject({ autoSync: false, via: 'session' });
    await shot(page, 'ended', info);

    // Signing in again comes back here, and sync carries on by itself.
    issuer.user = ada;
    await page.getByTestId('sync-sign-in-again').getByRole('link').click();
    await page.waitForURL(/\/more#sync$/);
    await expectSynced(page);
    expect(await serverNote(page, 'memos/Coffee.md')).toBe(200);
  } finally {
    await context.close();
    await other.context.close();
  }
});

test('never syncs one account’s copy into another’s', async ({ browser }, info) => {
  const ada = person('ada');
  const eve = person('eve');
  const { context, page } = await device(browser, info);
  try {
    await open(page, '/');
    await signInViaUi(page, ada);
    await connectMain(page, 'download');
    await save(page, 'memos/Secret.md', '# Secret\n\nOnly for Ada.\n', 'secret');

    // Eve signs in on the same browser without Ada signing out.
    await signInDirect(page, eve);
    await page.waitForFunction(() => 'somememos' in globalThis);
    await page.goto('/more#sync');
    await page.waitForFunction(() => 'somememos' in globalThis);
    const section = page.locator('#sync');
    await expect(page.getByTestId('sync-indicator')).toHaveAttribute('data-state', 'attention');
    await expect(section.getByTestId('sync-problem')).toContainText(ada.email);
    const choices = section.getByTestId('sync-account-mismatch');
    await expect(choices.getByRole('link', { name: `Sign in as ${ada.email}` })).toBeVisible();
    await shot(page, 'other-account', info);
    await shotDark(page, 'other-account', info);
    // Eve's own second brain never got Ada's note.
    expect(await serverNote(page, 'memos/Secret.md')).toBe(404);

    // Disconnecting keeps the notes here, and connecting as Eve is refused.
    await choices.getByRole('button', { name: /Disconnect/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Disconnect' }).click();
    await expect(
      section.getByText('Which second brain should this device sync with?'),
    ).toBeVisible();
    await section.getByRole('radio', { name: /^main\b/ }).check();
    await section.getByRole('button', { name: 'Next' }).click();
    await expect(section.getByTestId('sync-error')).toContainText('belongs to another account');
    await expect(section.getByTestId('sync-error')).toContainText(ada.email);
    expect(await serverNote(page, 'memos/Secret.md')).toBe(404);
    const note = await engineCall<{ text: string }>(page, 'readNote', 'memos/Secret.md', {
      record: false,
    });
    expect(note.text).toContain('Only for Ada.');
  } finally {
    await context.close();
  }
});

test('a sign-in that changes after the account check reaches nothing', async ({
  browser,
}, info) => {
  // Client security review, unconfirmed finding a: the app checks who is
  // signed in, and another account signs in before its sync request goes.
  // Every brain request names this copy's account, so the server refuses it.
  const fay = person('fay');
  const eve = person('eve');
  const { context, page } = await device(browser, info);
  try {
    await open(page, '/');
    await signInViaUi(page, fay);
    await connectMain(page, 'empty');
    const me = (await (await page.request.get('/api/auth/me')).json()) as {
      account: { id: string };
    };
    // The account check keeps seeing Fay, as it would in the moment before Eve's sign-in lands.
    await page.route('**/api/auth/me', (route) => route.fulfill({ json: me }));
    await signInDirect(page, eve);
    await page.goto('/more#sync');
    await page.waitForFunction(() => 'somememos' in globalThis);
    await save(page, 'memos/Late.md', '# Late\n\nWritten after the switch.\n', 'late');
    const answer = page.waitForResponse((r) => r.url().endsWith('/api/brains/main/sync'));
    await page.locator('#sync').getByTestId('sync-now').click();
    const response = await answer;
    expect(response.request().headers()['x-somememos-account']).toBe(me.account.id);
    expect(response.status()).toBe(403);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      'account-mismatch',
    );
    await expect(page.locator('#sync').getByTestId('sync-problem')).toContainText(
      'signed in to a different account',
    );
    await page.unroute('**/api/auth/me');
    expect(await serverNote(page, 'memos/Late.md')).toBe(404);
  } finally {
    await context.close();
  }
});

test('the approval page approves and refuses a device', async ({ browser }, info) => {
  const ada = person('ada');
  for (const scheme of ['light', 'dark'] as const) {
    const { context, page } = await device(browser, info, scheme);
    try {
      await signInDirect(page, ada);
      const start = async (machine: string) =>
        (await (
          await fetch(`${server.url}/api/auth/device`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ machine }),
          })
        ).json()) as { deviceCode: string; userCode: string; verificationUriComplete: string };
      const poll = (deviceCode: string) =>
        fetch(`${server.url}/api/auth/device/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ deviceCode }),
        });

      const one = await start(`lab-box-${scheme}`);
      await page.goto(one.verificationUriComplete);
      await expect(page.getByRole('heading', { name: 'Approve a device' })).toBeVisible();
      await expect(page.getByText(one.userCode)).toBeVisible();
      await expect(page.getByText(/unverified/)).toBeVisible();
      await expect(page.getByText(/Approve only a request you started yourself/)).toBeVisible();
      await expect(page.getByLabel('90 days')).toBeChecked();
      await shot(page, 'approve', info, scheme);
      await page.getByLabel('Name this client').fill(`Hermes ${scheme}`);
      await page.getByLabel('365 days').check();
      // Keyboard reachable: the buttons take focus.
      await page.getByRole('button', { name: 'Approve' }).focus();
      await expect(page.getByRole('button', { name: 'Approve' })).toBeFocused();
      await page.getByRole('button', { name: 'Approve' }).click();
      await expect(page.getByRole('heading', { name: 'Approved' })).toBeVisible();
      await shot(page, 'approved', info, scheme);
      const got = await poll(one.deviceCode);
      expect(got.status).toBe(200);
      expect((await got.json()).client).toMatchObject({ name: `Hermes ${scheme}` });

      const two = await start(`unknown-${scheme}`);
      await page.goto(two.verificationUriComplete);
      await page.getByRole('button', { name: 'Refuse' }).click();
      await expect(page.getByRole('heading', { name: 'Refused' })).toBeVisible();
      const refused = await poll(two.deviceCode);
      expect((await refused.json()).error.code).toBe('access-denied');

      // A sign-in error page, in the same style.
      await page.goto('/auth/google/callback?error=access_denied');
      await expect(page.getByRole('heading', { name: 'Sign-in was cancelled' })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Try again' })).toBeVisible();
      await shot(page, 'signin-error', info, scheme);
    } finally {
      await context.close();
    }
  }
});

test('a token to copy is gone from the page once the person leaves it', async ({
  browser,
}, info) => {
  // Client security review, unconfirmed finding b: the token sat in an input
  // that the back/forward cache could keep, and app pages were cacheable.
  const ada = person('ada');
  const { context, page } = await device(browser, info);
  try {
    await open(page, '/');
    await signInViaUi(page, ada);
    const shell = await page.request.get('/more');
    expect(shell.headers()['cache-control']).toBe('no-store');
    await page.goto('/more#access');
    await page.waitForFunction(() => 'somememos' in globalThis);
    const access = page.locator('#access');
    await access.getByTestId('token-name').fill('Back button box');
    await access.getByTestId('token-create').click();
    const token = await access.getByTestId('token-value').inputValue();
    expect(token).toMatch(/^smm_/);
    // Leave the page (pagehide), then come back with the back button.
    await page.goto('/api/health');
    await page.goBack();
    await page.waitForFunction(() => 'somememos' in globalThis);
    await expect(page.locator('#access').getByTestId('token-create')).toBeVisible();
    await expect(page.getByTestId('token-value')).toHaveCount(0);
    expect(await page.content()).not.toContain(token);
    // The pagehide handler also empties the field itself, in case a page is kept.
    await page.goto('/more#access');
    await page.waitForFunction(() => 'somememos' in globalThis);
    await access.getByTestId('token-name').fill('Pagehide box');
    await access.getByTestId('token-create').click();
    const second = await access.getByTestId('token-value').inputValue();
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
    await expect(page.getByTestId('token-value')).toHaveCount(0);
    expect(await page.content()).not.toContain(second);
  } finally {
    await context.close();
  }
});

test('a token to copy is shown once; Clients renames, renews and revokes', async ({
  browser,
}, info) => {
  const ada = person('ada');
  const { context, page } = await device(browser, info);
  try {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.url });
    await open(page, '/');
    await signInViaUi(page, ada);
    await page.goto('/more#access');
    await page.waitForFunction(() => 'somememos' in globalThis);
    const access = page.locator('#access');
    await access.getByTestId('token-name').fill('Night shift box');
    await access.getByLabel('30 days').check();
    await access.getByTestId('token-create').click();
    const value = access.getByTestId('token-value');
    await expect(value).toHaveValue(/^smm_[A-Za-z0-9_-]{43}$/);
    await expect(access).toContainText('it will not be shown again');
    const token = await value.inputValue();
    await access.getByTestId('token-copy').click();
    await expect(access).toContainText('Copied.');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(token);
    await shot(page, 'token', info);
    await shotDark(page, 'token', info);
    const works = await fetch(`${server.url}/api/brains`, {
      headers: { authorization: `Bearer ${token}`, ...PROTOCOL },
    });
    expect(works.status).toBe(200);
    await access.getByTestId('token-done').click();
    await expect(access.getByTestId('token-value')).toHaveCount(0);
    expect(await page.content()).not.toContain(token);
    const stored = await page.evaluate(() =>
      JSON.stringify({ ...localStorage, ...sessionStorage }),
    );
    expect(stored).not.toContain(token);

    // The Clients page, from the More menu.
    await page
      .getByRole('navigation', { name: 'On this page' })
      .getByRole('link', { name: 'Clients' })
      .click();
    await expect(page.getByRole('heading', { name: 'Clients', level: 1 })).toBeVisible();
    await expect(page.getByTestId('client-current')).toBeVisible();
    const card = page.getByTestId('client').filter({ hasText: 'Night shift box' });
    await expect(card).toContainText('Token (an agent or another machine)');
    await shot(page, 'clients', info);
    await shotDark(page, 'clients', info);

    await card.getByRole('button', { name: /^Rename/ }).click();
    await page.getByRole('dialog').getByLabel('Name').fill('Night owl');
    await page.getByRole('dialog').getByRole('button', { name: 'Rename' }).click();
    const owl = page.getByTestId('client').filter({ hasText: 'Night owl' });
    await expect(owl).toBeVisible();

    await owl.getByRole('button', { name: /^Renew/ }).click();
    await page
      .getByRole('dialog')
      .getByLabel(/365 days/)
      .check();
    await page.getByRole('dialog').getByRole('button', { name: 'Renew' }).click();
    await expect(page.getByTestId('clients-info')).toContainText('now works until');

    await owl.getByRole('button', { name: /^Revoke/ }).click();
    await expect(page.getByRole('dialog')).toContainText('loses access');
    await page.getByRole('dialog').getByRole('button', { name: 'Revoke' }).click();
    await expect(owl).toHaveAttribute('data-status', 'revoked');
    await expect(owl.getByRole('button', { name: /^Revoke/ })).toHaveCount(0);
    // Ended clients are folded into a closed section, after the active ones.
    const ended = page.getByTestId('clients-ended');
    // Earlier sign-ins of this invented person on the shared test server end up there too.
    await expect(ended.locator('summary')).toHaveText(/^No longer active \(\d+\)$/);
    await expect(owl).toBeHidden();
    await expect(page.getByTestId('clients').getByTestId('client-current')).toBeVisible();
    await ended.locator('summary').click();
    await expect(owl).toBeVisible();
    const refused = await fetch(`${server.url}/api/brains`, {
      headers: { authorization: `Bearer ${token}`, ...PROTOCOL },
    });
    expect(refused.status).toBe(401);
  } finally {
    await context.close();
  }
});

test('the change log and a note’s history name the client, and filter by it', async ({
  browser,
}, info) => {
  const grace = person('grace');
  const { context, page } = await device(browser, info);
  try {
    await open(page, '/');
    await signInViaUi(page, grace);
    await save(page, 'memos/Bread.md', '# Bread\n\nFlour and water.\n', 'bread from the browser');
    await connectMain(page, 'upload');
    // An agent with a token of its own changes the note, under its own copy id.
    const made = await page.request.post('/api/clients', {
      headers: { origin: server.url },
      data: { name: 'Hermes', expiresInDays: 30 },
    });
    const { token } = (await made.json()) as { token: string };
    const read = await fetch(`${server.url}/api/brains/main/notes/memos/Bread.md?record=false`, {
      headers: { authorization: `Bearer ${token}`, ...PROTOCOL },
    });
    const { hash } = (await read.json()) as { hash: string };
    const put = await fetch(`${server.url}/api/brains/main/notes/memos/Bread.md`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        // A copy id belongs to one account on the whole server, so each project uses its own.
        'x-somememos-client': `hermes-copy-${tag}`,
        ...PROTOCOL,
      },
      body: JSON.stringify({
        text: '# Bread\n\nFlour, water and salt.\n',
        baseHash: hash,
        message: 'salt from the agent',
      }),
    });
    expect(put.status).toBe(200);
    await page.locator('#sync').getByTestId('sync-now').click();
    await expectSynced(page);

    await page
      .getByRole('navigation', { name: 'On this page' })
      .getByRole('link', { name: 'Change log' })
      .click();
    await expect(page.getByRole('heading', { name: 'Change log', level: 1 })).toBeVisible();
    const changes = page.getByTestId('change');
    const agent = changes.filter({ hasText: 'salt from the agent' });
    const mine = changes.filter({ hasText: 'bread from the browser' });
    await expect(agent.getByTestId('change-by')).toHaveText('by Hermes');
    await expect(mine.getByTestId('change-by')).toHaveText('by This browser');
    await shot(page, 'changes', info);
    await shotDark(page, 'changes', info);
    await page.getByTestId('changes-client').selectOption({ label: 'Hermes' });
    await expect(agent).toHaveCount(1);
    await expect(mine).toHaveCount(0);

    // The note's history names them too.
    await agent.getByRole('link', { name: 'memos/Bread.md' }).click();
    const history = page.getByTestId('history');
    await expect(history).toContainText('by Hermes');
    await expect(history).toContainText('by This browser');

    // Offline, the names come from this device (both pages were loaded once already:
    // the tests block the service worker that would cache them).
    await context.setOffline(true);
    await clientGo(page, '/changes');
    await expect(agent.getByTestId('change-by')).toHaveText('by Hermes');
    await clientGo(page, '/note/memos/Bread.md');
    await expect(history).toContainText('by Hermes');
    await page.getByTestId('history-client').selectOption({ label: 'This browser' });
    await expect(history).toContainText('by This browser');
    await expect(history).not.toContainText('by Hermes');
    await context.setOffline(false);
  } finally {
    await context.close();
  }
});

test('a change is credited to the client that made it, after its copy id passed on', async ({
  browser,
}, info) => {
  // Client security review, finding 5: the change log named a change by
  // whoever holds its copy id now, so a revoked agent's edit showed under
  // the client that took the id over.
  const hal = person('hal');
  const { context, page } = await device(browser, info);
  try {
    await open(page, '/');
    await signInViaUi(page, hal);
    await connectMain(page, 'empty');
    const copy = `shared-copy-${tag}`;
    const agent = async (name: string) =>
      (await (
        await page.request.post('/api/clients', {
          headers: { origin: server.url },
          data: { name, expiresInDays: 30 },
        })
      ).json()) as { token: string; client: { id: string } };
    const put = (token: string, path: string, text: string, message: string) =>
      fetch(`${server.url}/api/brains/main/notes/${path}`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-somememos-client': copy,
          ...PROTOCOL,
        },
        body: JSON.stringify({ text, message }),
      });
    const old = await agent('Old agent');
    expect((await put(old.token, 'memos/Jam.md', '# Jam\n', 'jam from the old agent')).status).toBe(
      200,
    );
    const revoked = await page.request.post(`/api/clients/${old.client.id}/revoke`, {
      headers: { origin: server.url },
    });
    expect(revoked.status()).toBe(200);
    // The copy id passes to the next client that uses it.
    const next = await agent('New agent');
    expect(
      (await put(next.token, 'memos/Toast.md', '# Toast\n', 'toast from the new agent')).status,
    ).toBe(200);

    await page.locator('#sync').getByTestId('sync-now').click();
    await expectSynced(page);
    await clientGo(page, '/changes');
    const changes = page.getByTestId('change');
    await expect(
      changes.filter({ hasText: 'jam from the old agent' }).getByTestId('change-by'),
    ).toHaveText('by Old agent');
    await expect(
      changes.filter({ hasText: 'toast from the new agent' }).getByTestId('change-by'),
    ).toHaveText('by New agent');
    await page.getByTestId('changes-client').selectOption({ label: 'New agent' });
    await expect(changes).toHaveCount(1);
    await shot(page, 'changes-copy-passed-on', info);
  } finally {
    await context.close();
  }
});

test('signed out and offline, the app works as before', async ({ browser }, info) => {
  const { context, page } = await device(browser, info);
  try {
    // The tests block the service worker that caches the app, so the pages are
    // loaded once online, and the rest happens offline inside the app.
    await open(page, '/more');
    await save(page, 'memos/Offline.md', '# Offline\n\nWritten on a train.\n', 'offline');
    await clientGo(page, '/note/memos/Offline.md');
    await expect(page.getByText('Written on a train.')).toBeVisible();
    await context.setOffline(true);
    await clientGo(page, '/more#sync');
    await expect(page.locator('#sync')).toContainText(/can’t be reached|Sign in with Google/);
    const view = await page.evaluate(() =>
      (
        globalThis as unknown as { somememos: { host: { sync: { status(): Promise<unknown> } } } }
      ).somememos.host.sync.status(),
    );
    expect(view).toMatchObject({ connected: false, indicator: 'off' });
    await save(page, 'memos/Offline.md', '# Offline\n\nWritten on a train, then a bus.\n', 'bus');
    await clientGo(page, '/note/memos/Offline.md');
    await expect(page.getByText('Written on a train, then a bus.')).toBeVisible();
    await expect(page.getByTestId('sync-indicator')).toHaveCount(0);
    await context.setOffline(false);
  } finally {
    await context.close();
  }
});
