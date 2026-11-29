// Accounts mode in the built app (docs/server.md, "Accounts mode"): a server
// of its own with the Google variables set and a stub issuer in place of
// Google (SOMEMEMOS_OIDC_ISSUER, test-only), sharing the suite's database.
// A browser signs in, then approves a device the way `somememos login`
// asks, and the device's token reaches the account's second brain. Every
// person is invented.

import { expect } from '@playwright/test';
import { startStubIssuer } from '../../../packages/server/src/oidc-stub.testing.ts';
import { skipWithoutServer, test } from './sync-fixtures.ts';
import { TEST_TOKEN, freePort, startServer } from './sync-server.ts';

skipWithoutServer();

test('signs in through the stub issuer and approves a device', async ({ browser }, info) => {
  test.skip(info.project.name !== 'desktop', 'one viewport is enough');
  const issuer = await startStubIssuer({
    user: { sub: 'e2e-subject-1', email: 'ada@example.com', name: 'Ada Example' },
  });
  const port = freePort();
  const server = await startServer({
    port,
    databaseUrl: process.env.SYNC_E2E_DATABASE_URL as string,
    dataDir: process.env.SYNC_E2E_DATA_DIR as string,
    token: TEST_TOKEN,
    env: {
      GOOGLE_CLIENT_ID: issuer.clientId,
      GOOGLE_CLIENT_SECRET: issuer.clientSecret,
      SOMEMEMOS_OIDC_ISSUER: issuer.url,
      // Without it adapter-node takes the site for https, and the callback address with it.
      ORIGIN: `http://127.0.0.1:${port}`,
    },
  });
  const context = await browser.newContext({ baseURL: server.url, serviceWorkers: 'block' });
  const page = await context.newPage();
  try {
    const health = await (await fetch(`${server.url}/api/health`)).json();
    expect(health.auth).toEqual({ mode: 'accounts' });
    // The environment token is not accepted in accounts mode.
    const env = await fetch(`${server.url}/api/brains`, {
      headers: { authorization: `Bearer ${TEST_TOKEN}`, 'x-somememos-protocol': '2' },
    });
    expect(env.status).toBe(401);

    await page.goto('/auth/google?return=/');
    await page.waitForURL(`${server.url}/`);
    const me = await (await page.request.get('/api/auth/me')).json();
    expect(me).toMatchObject({
      mode: 'accounts',
      signedIn: true,
      via: 'session',
      account: { email: 'ada@example.com' },
      client: { kind: 'browser' },
    });

    const start = await (
      await fetch(`${server.url}/api/auth/device`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ machine: 'e2e-box' }),
      })
    ).json();
    await page.goto(start.verificationUriComplete);
    await expect(page.getByRole('heading', { name: 'Approve a device' })).toBeVisible();
    await expect(page.getByText('unverified')).toBeVisible();
    await page.getByLabel('Name this client').fill('E2E box');
    await page.getByLabel('30 days').check();
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('heading', { name: 'Approved' })).toBeVisible();

    const poll = await fetch(`${server.url}/api/auth/device/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceCode: start.deviceCode }),
    });
    expect(poll.status).toBe(200);
    const { token, client } = await poll.json();
    expect(client).toMatchObject({ name: 'E2E box', kind: 'token' });
    const brains = await (
      await fetch(`${server.url}/api/brains`, {
        headers: { authorization: `Bearer ${token}`, 'x-somememos-protocol': '2' },
      })
    ).json();
    expect(brains.brains.map((b: { id: string }) => b.id)).toEqual(['main']);
  } finally {
    await context.close();
    await server.stop();
    await issuer.close();
  }
});
