// A synced device that an older version of the app left with a version 1
// database (notes by path) meets the real server after the upgrade (PLAN.md
// section 4, "Upgrading"; apps/web/src/lib/brain/upgrade.ts): with nothing
// waiting to send it starts again from the server by itself; with changes
// the server never received it stops and asks, and starts again only when
// told to. The version 1 file is written in Node and put into the app's
// storage by the storage harness (built by the storage suite,
// playwright.storage.config.ts). Invented notes only.

import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { storage } from '../../../packages/core/src/index.ts';
import {
  API_HEADERS,
  TEST_TOKEN,
  baseURL,
  engineCall,
  expect,
  expectSynced,
  skipWithoutServer,
  syncCall,
  test,
  uniqueBrainId,
} from './sync-fixtures.ts';

skipWithoutServer();

const harnessDir = fileURLToPath(new URL('../e2e-storage/dist/harness/', import.meta.url));

const V1_DDL = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE user_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
  item TEXT NOT NULL, time INTEGER NOT NULL, client TEXT NOT NULL, target TEXT);
CREATE TABLE changes (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, time INTEGER NOT NULL,
  client TEXT NOT NULL, message TEXT, op TEXT);
CREATE TABLE change_paths (change_seq INTEGER NOT NULL REFERENCES changes (seq),
  path TEXT NOT NULL, PRIMARY KEY (change_seq, path)) WITHOUT ROWID;
CREATE TABLE content (path TEXT PRIMARY KEY, text TEXT NOT NULL, size INTEGER NOT NULL,
  mtime INTEGER NOT NULL, hash TEXT NOT NULL) WITHOUT ROWID;
INSERT INTO meta (key, value) VALUES ('schema_version', '1');
`;

/** What the server has: the notes as another device left them. */
const SERVER_NOTES: Record<string, string> = {
  'memos/Quinces.md': '# Quinces\n\nPoached slowly, see [[Medlars]].\n',
  'memos/Medlars.md': '# Medlars\n\nLeft to blet on a shelf.\n',
  'memos/Sloes.md': '# Sloes\n\nPicked after the first frost.\n',
};

/** What the device has: an older copy of two of them. */
const DEVICE_NOTES: Record<string, string> = {
  'memos/Quinces.md': '# Quinces\n\nPoached slowly.\n',
  'memos/Medlars.md': '# Medlars\n\nLeft to blet.\n',
};

async function api(method: string, path: string, body?: unknown): Promise<unknown> {
  const r = await fetch(`${baseURL()}/api${path}`, {
    method,
    headers: {
      ...API_HEADERS,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

/** A brain on the server with SERVER_NOTES. */
async function serverBrain(brainId: string): Promise<void> {
  await api('POST', '/brains', { id: brainId });
  for (const [path, text] of Object.entries(SERVER_NOTES)) {
    await api('PUT', `/brains/${brainId}/notes/${path}`, { text, baseHash: null });
  }
}

/**
 * A version 1 `events.sqlite` connected to `brainId` and synced with it:
 * every note's base is its text, everything pushed. With `unsent`, one
 * note was edited after the last sync.
 */
async function v1Database(brainId: string, unsent: boolean): Promise<Uint8Array> {
  const file = join(mkdtempSync(join(tmpdir(), 'somememos-v1-sync-')), 'events.sqlite');
  const db = new DatabaseSync(file);
  db.exec(V1_DDL);
  const t = Math.floor(Date.now() / 1000) - 86_400;
  const bases: Record<string, string> = {};
  let n = 0;
  for (const [path, text] of Object.entries(DEVICE_NOTES)) {
    const stored = unsent && n === 0 ? `${text}\nAn edit the server never saw.\n` : text;
    db.prepare(`INSERT INTO content (path, text, size, mtime, hash) VALUES (?, ?, ?, ?, 'x')`).run(
      path,
      stored,
      Buffer.byteLength(stored),
      t,
    );
    db.prepare(
      `INSERT INTO events (id, kind, item, time, client, target) VALUES (?, 'edit', ?, ?, 'old', NULL)`,
    ).run(`v1-${n++}`, path, t);
    bases[path] = await storage.contentHash(text);
  }
  const meta = db.prepare(`INSERT INTO user_meta (key, value) VALUES (?, ?)`);
  meta.run('web.config', storage.serializeBrainConfig(storage.defaultBrainConfig('old-device')));
  meta.run('web.sync.connection', JSON.stringify({ brainId, token: TEST_TOKEN, connectedAt: t }));
  meta.run('web.sync.brain', JSON.stringify({ brainId, origin: baseURL() }));
  meta.run(
    'sync.state',
    JSON.stringify({ version: 1, since: 2, pushedEventSeq: n, pushedChangeSeq: 0, bases }),
  );
  db.close();
  return new Uint8Array(readFileSync(file));
}

const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
};

/** Puts the file into the app's storage from a page on the app's origin, before the app opens. */
async function seed(page: Page, bytes: Uint8Array): Promise<void> {
  await page.route('**/__harness/**', async (route) => {
    const rel = new URL(route.request().url()).pathname.replace(/^\/__harness\//, '');
    const body = readFileSync(join(harnessDir, rel || 'index.html'));
    await route.fulfill({ body, contentType: TYPES[extname(rel)] ?? 'application/octet-stream' });
  });
  await page.goto('/__harness/index.html');
  await expect(page.locator('#status')).toHaveText('ready');
  await page.evaluate(
    async (list) => {
      const h = (
        globalThis as unknown as {
          harness: {
            probe(): number;
            probeCall(i: number, r: unknown): Promise<unknown>;
            stopProbe(i: number): void;
          };
        }
      ).harness;
      const i = h.probe();
      await h.probeCall(i, { cmd: 'seed', files: list });
      h.stopProbe(i);
    },
    [{ name: '/brain/events.sqlite', bytes: Array.from(bytes) }],
  );
  await page.unroute('**/__harness/**');
}

const paths = (page: Page) =>
  engineCall<{ path: string }[]>(page, 'noteTitles').then((t) => t.map((n) => n.path).sort());
const read = (page: Page, path: string) =>
  engineCall<{ text: string }>(page, 'readNote', path, { record: false });

test.beforeEach(({ browserName: _b }, info) => {
  test.skip(info.project.name !== 'desktop', 'one viewport is enough');
  test.skip(
    !existsSync(join(harnessDir, 'index.html')),
    'needs the storage harness: run the storage suite (npm run e2e:storage) first',
  );
});

test('an upgraded device with nothing waiting starts again from the server by itself', async ({
  page,
}, info) => {
  const brainId = uniqueBrainId(info, 'upgrade');
  await serverBrain(brainId);
  await seed(page, await v1Database(brainId, false));

  // The conversion's notice goes with the copy it described, which is
  // replaced at once; the sync notice says what happened instead.
  await page.goto('/');
  await page.waitForFunction(() => 'somememos' in globalThis);
  await expectSynced(page);
  expect(await paths(page)).toEqual(Object.keys(SERVER_NOTES).sort());
  expect((await read(page, 'memos/Quinces.md')).text).toBe(SERVER_NOTES['memos/Quinces.md']);
  const view = await syncCall(page, 'status');
  expect(view.brainId).toBe(brainId);
  expect(view.problem).toBeNull();
  expect(view.notices.map((n) => n.kind)).toContain('restarted');
  // Links work by id after the download.
  expect((await read(page, 'memos/Quinces.md')).text).toContain('[[Medlars]]');
});

test('an upgraded device with unsent changes stops, and starts again only when told', async ({
  page,
}, info) => {
  const brainId = uniqueBrainId(info, 'upgradeunsent');
  await serverBrain(brainId);
  await seed(page, await v1Database(brainId, true));

  await page.goto('/more#sync');
  await page.waitForFunction(() => 'somememos' in globalThis);
  await expect(page.getByTestId('sync-indicator')).toHaveAttribute('data-state', 'attention', {
    timeout: 30_000,
  });
  const view = await syncCall(page, 'status');
  expect(view.problem?.kind).toBe('upgrade');
  expect(view.problem?.message).toContain('Export everything first');
  // Nothing was replaced: the device still has its own notes, edit included.
  // In every list: the converted notes were indexed when the copy opened.
  expect(await paths(page)).toEqual(Object.keys(DEVICE_NOTES).sort());
  expect((await read(page, 'memos/Medlars.md')).text).toBe(DEVICE_NOTES['memos/Medlars.md']);

  const section = page.locator('#sync');
  await expect(section.getByTestId('sync-upgrade')).toBeVisible();
  await section.getByRole('button', { name: 'Start again from the server…' }).click();
  await page.getByTestId('sync-restart').click();
  await expectSynced(page);
  expect(await paths(page)).toEqual(Object.keys(SERVER_NOTES).sort());
  expect((await syncCall(page, 'status')).problem).toBeNull();
});
