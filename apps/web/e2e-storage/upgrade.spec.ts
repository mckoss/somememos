// A second brain an older version of the app left on the device (event log
// format 1, notes by path) is converted in place on first open, in the
// production build on OPFS: every note and link kept, a plain notice of what
// happened and what was renamed, and nothing converted twice. The version 1
// database is written in Node and put into the app's own SAH pool by the
// storage harness, served on the app's origin for that. Invented notes only.

import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { storage } from '../../../packages/core/src/index.ts';
import { openHost } from './fixtures.ts';

const harnessDir = fileURLToPath(new URL('./dist/harness/', import.meta.url));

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

const NOTES: Record<string, string> = {
  'memos/Figs.md': '# Figs\n\nNext to the [[walnuts]], and see [[Idea]].\n',
  'memos/Walnuts.md': '# Walnuts\n\nShade for [[Figs]]. Renamed from [[Old walnuts]].\n',
  'memos/Idea.md': '# Idea\n\nA cold frame.\n',
  'memos/idea.md': '# Another idea\n\nThe same name in lower case.\n',
};

/** A version 1 `events.sqlite`, as the app before permanent ids wrote it. */
function v1Database(): Uint8Array {
  const file = join(mkdtempSync(join(tmpdir(), 'somememos-v1-')), 'events.sqlite');
  const db = new DatabaseSync(file);
  db.exec(V1_DDL);
  const t = 1_790_000_000;
  let n = 0;
  const event = db.prepare(
    `INSERT INTO events (id, kind, item, time, client, target) VALUES (?, ?, ?, ?, 'old', ?)`,
  );
  event.run(`e${n++}`, 'edit', 'memos/Old walnuts.md', t - 100, null);
  event.run(`e${n++}`, 'rename', 'memos/Old walnuts.md', t - 50, 'memos/Walnuts.md');
  for (const [path, text] of Object.entries(NOTES)) {
    db.prepare(
      `INSERT INTO content (path, text, size, mtime, hash) VALUES (?, ?, ?, ?, 'unused')`,
    ).run(path, text, Buffer.byteLength(text), t);
    event.run(`e${n++}`, 'edit', path, t, null);
  }
  db.prepare(`INSERT INTO user_meta (key, value) VALUES ('web.config', ?)`).run(
    storage.serializeBrainConfig(storage.defaultBrainConfig('old-device')),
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

/** Puts the files into the app's pool from a page on the app's origin, before the app opens. */
async function seed(page: Page, files: { name: string; bytes: Uint8Array }[]): Promise<string[]> {
  await page.route('**/__harness/**', async (route) => {
    const rel = new URL(route.request().url()).pathname.replace(/^\/__harness\//, '');
    const body = readFileSync(join(harnessDir, rel || 'index.html'));
    await route.fulfill({ body, contentType: TYPES[extname(rel)] ?? 'application/octet-stream' });
  });
  await page.goto('/__harness/index.html');
  await expect(page.locator('#status')).toHaveText('ready');
  const names = await page.evaluate(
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
      const out = await h.probeCall(i, { cmd: 'seed', files: list });
      // Ending the worker lets go of the pool's files.
      h.stopProbe(i);
      return out as string[];
    },
    files.map((f) => ({ name: f.name, bytes: Array.from(f.bytes) })),
  );
  await page.unroute('**/__harness/**');
  return names;
}

test('converts a version 1 second brain in place on first open, once @phone', async ({ page }) => {
  const names = await seed(page, [{ name: '/brain/events.sqlite', bytes: v1Database() }]);
  expect(names).toContain('/brain/events.sqlite');

  await page.goto('/');
  const notice = page.getByTestId('upgrade-notice');
  await expect(notice).toBeVisible({ timeout: 30_000 });
  await expect(notice).toContainText('This second brain was upgraded');
  await expect(notice).toContainText('4 notes');
  await expect(notice).toContainText('memos/idea.md is now');
  await expect(notice).toContainText('another note in that folder has the same name');

  // Every note and link is there, by name.
  await openHost(page);
  const read = (path: string) =>
    page.evaluate(
      async (p) =>
        (
          globalThis as unknown as {
            __host: {
              engine: { readNote(p: string, o: unknown): Promise<{ id: string; text: string }> };
            };
          }
        ).__host.engine.readNote(p, { record: false }),
      path,
    );
  const figs = await read('memos/Figs.md');
  expect(figs.text).toBe('# Figs\n\nNext to the [[Walnuts]], and see [[Idea]].\n');
  // A link that named nothing still names nothing (a dangling target).
  expect((await read('memos/Walnuts.md')).text).toBe(NOTES['memos/Walnuts.md']);
  // Indexed when it opened: every note is in the lists and the search.
  const titles = await page.evaluate(() =>
    (
      globalThis as unknown as {
        __host: { engine: { noteTitles(): Promise<{ path: string }[]> } };
      }
    ).__host.engine.noteTitles(),
  );
  expect(titles).toHaveLength(4);

  // A reload opens the converted file as it is; the notice stays until read.
  await page.reload();
  await expect(notice).toBeVisible({ timeout: 30_000 });
  await openHost(page);
  expect((await read('memos/Figs.md')).id).toBe(figs.id);
  await notice.getByRole('button', { name: 'Got it' }).click();
  await expect(notice).toBeHidden();
  await page.reload();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await openHost(page);
  expect((await read('memos/Figs.md')).id).toBe(figs.id);
  await expect(notice).toBeHidden();
});
