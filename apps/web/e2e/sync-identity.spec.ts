// Identity across devices (PLAN.md section 4, "Identity: permanent ids and
// names"; section 7, "Sync protocol, version 2"): two browser contexts as two
// devices against the real server with a real Postgres
// (playwright.sync.config.ts). A rename on one device while the other works
// offline in the old place, the same new name on both, a second name, and a
// rename under an open editor. Invented notes only.

import type { Page } from '@playwright/test';
import { typeAtEnd } from './fixtures.ts';
import {
  clientGo,
  connectViaUi,
  engineCall,
  expect,
  expectSynced,
  newDevice,
  skipWithoutServer,
  syncCall,
  test,
  uniqueBrainId,
  type Device,
} from './sync-fixtures.ts';

skipWithoutServer();

interface NoteView {
  id: string;
  path: string;
  notePath: string;
  text: string;
  hash: string;
  aliases: string[];
  backlinks: { id: string; path: string | null }[];
}

const read = (page: Page, ref: string) =>
  engineCall<NoteView>(page, 'readNote', ref, { record: false });
const titles = (page: Page) =>
  engineCall<{ id: string; path: string }[]>(page, 'noteTitles').then((t) =>
    t.map((n) => ({ id: n.id, path: n.path })),
  );
const paths = async (page: Page) => (await titles(page)).map((t) => t.path).sort();

/** The note pages' link to `title`. */
const wikilink = (page: Page, title: string) =>
  page.locator('.prose a.wikilink', { hasText: title }).first();

const SEED: [string, string][] = [
  ['memos/garden/Tomatoes.md', '# Tomatoes\n\nStaked beside the [[Basil]].\n'],
  ['memos/garden/Basil.md', '# Basil\n\nGrows best near [[Tomatoes]].\n'],
  ['memos/kitchen/Sauce.md', '# Sauce\n\nNeeds [[Tomatoes]] and [[Basil]].\n'],
];

/**
 * Device A with a small invented brain uploaded to a new brain on the server,
 * and device B that downloaded it. Both synced.
 */
async function twoSmallDevices(
  browser: Parameters<typeof newDevice>[0],
  page: Page,
  info: Parameters<typeof newDevice>[1],
  label: string,
): Promise<{ a: Page; b: Device; brainId: string }> {
  const brainId = uniqueBrainId(info, label);
  await page.goto('/more');
  await page.waitForFunction(() => 'somememos' in globalThis);
  for (const [path, text] of SEED) await engineCall(page, 'saveNote', path, text, {});
  await connectViaUi(page, { brain: { create: brainId }, kind: 'create-upload' });
  await expectSynced(page);
  const b = await newDevice(browser, info);
  await connectViaUi(b.page, { brain: { existing: brainId }, kind: 'download' });
  await expectSynced(b.page);
  expect(await paths(b.page)).toEqual(await paths(page));
  return { a: page, b, brainId };
}

/** Syncs `page` now and checks the run left nothing waiting and no problem. */
async function syncNow(page: Page): Promise<void> {
  const view = await syncCall(page, 'syncNow');
  expect(view.problem, JSON.stringify(view.problem)).toBeNull();
}

test('a folder renamed on one device while the other, offline, adds and edits notes in it', async ({
  browser,
  page,
}, info) => {
  const { a, b } = await twoSmallDevices(browser, page, info, 'folder');
  const basilId = (await read(a, 'memos/garden/Basil.md')).id;

  // B goes offline; A renames the folder and syncs.
  await b.context.setOffline(true);
  await engineCall(a, 'move', 'memos/garden', 'memos/vegetable patch', {
    message: 'renamed the folder on device one',
  });
  await syncNow(a);

  // Offline, B still sees the old folder: it adds a note there and edits one in it.
  await engineCall(
    b.page,
    'saveNote',
    'memos/garden/Peppers.md',
    '# Peppers\n\nPlanted next to the [[Tomatoes]].\n',
    {},
  );
  const basilOnB = await read(b.page, 'memos/garden/Basil.md');
  expect(basilOnB.id).toBe(basilId);
  await engineCall(b.page, 'saveNote', basilOnB.id, `${basilOnB.text}\nPinch the flowers off.\n`, {
    baseHash: basilOnB.hash,
  });

  await b.context.setOffline(false);
  await syncNow(b.page);
  await syncNow(a);

  // The same tree on both, with B's new note inside the renamed folder.
  const expected = [
    'memos/kitchen/Sauce.md',
    'memos/vegetable patch/Basil.md',
    'memos/vegetable patch/Peppers.md',
    'memos/vegetable patch/Tomatoes.md',
  ];
  for (const p of [a, b.page]) {
    expect(await paths(p)).toEqual(expected);
    // One note per id: nothing was duplicated.
    const ids = (await titles(p)).map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    // B's edit is on Basil, under its new name.
    const basil = await read(p, 'memos/vegetable patch/Basil.md');
    expect(basil.id).toBe(basilId);
    expect(basil.text).toContain('Pinch the flowers off.');
    expect((await syncCall<unknown[]>(p, 'conflicts')).length).toBe(0);
  }
  const peppersA = await read(a, 'memos/vegetable patch/Peppers.md');
  const peppersB = await read(b.page, 'memos/vegetable patch/Peppers.md');
  expect(peppersA.id).toBe(peppersB.id);
  expect(peppersA.text).toBe(peppersB.text);

  // Links show the new names on both devices.
  for (const p of [a, b.page]) {
    await clientGo(p, '/note/memos/kitchen/Sauce.md');
    await expect(wikilink(p, 'Tomatoes')).toHaveAttribute(
      'href',
      /vegetable%20patch\/Tomatoes\.md$/,
    );
    await expect(wikilink(p, 'Basil')).toHaveAttribute('href', /vegetable%20patch\/Basil\.md$/);
    await clientGo(p, '/note/memos/vegetable%20patch/Peppers.md');
    await expect(p.getByTestId('note-path')).toHaveText('memos/vegetable patch/Peppers.md');
    await expect(wikilink(p, 'Tomatoes')).toHaveAttribute(
      'href',
      /vegetable%20patch\/Tomatoes\.md$/,
    );
    await expect(wikilink(p, 'Tomatoes')).not.toHaveClass(/wikilink-missing/);
  }
  await b.context.close();
});

test('the same new name on two offline devices: the later one gets a conflict name, both see both', async ({
  browser,
  page,
}, info) => {
  test.skip(info.project.name !== 'desktop', 'one viewport is enough');
  const { a, b } = await twoSmallDevices(browser, page, info, 'samename');
  await a.context().setOffline(true);
  await b.context.setOffline(true);
  await engineCall(a, 'saveNote', 'memos/kitchen/Soup.md', '# Soup\n\nFrom device one.\n', {});
  await engineCall(b.page, 'saveNote', 'memos/kitchen/Soup.md', '# Soup\n\nFrom device two.\n', {});
  await a.context().setOffline(false);
  await syncNow(a);
  await b.context.setOffline(false);
  await syncNow(b.page);
  await syncNow(a);

  for (const p of [a, b.page]) {
    const all = await paths(p);
    const soups = all.filter((x) => x.startsWith('memos/kitchen/Soup'));
    expect(soups).toHaveLength(2);
    expect(soups).toContain('memos/kitchen/Soup.md');
    const copy = soups.find((x) => x !== 'memos/kitchen/Soup.md') as string;
    expect(copy).toMatch(/^memos\/kitchen\/Soup\.conflict-[^/]+\.md$/);
    // The first to reach the server keeps the name.
    expect((await read(p, 'memos/kitchen/Soup.md')).text).toContain('From device one.');
    expect((await read(p, copy)).text).toContain('From device two.');
  }
  // The two devices agree on which note is which.
  expect(await titles(b.page)).toEqual(await titles(a));
  // The device whose note was renamed is told so, in words.
  const notices = (await syncCall(b.page, 'status')).notices;
  expect(notices.map((n) => n.kind)).toEqual(['renamed']);
  expect(notices[0]?.message).toContain('“Soup.md” first');
  expect((await syncCall(a, 'status')).notices).toEqual([]);
  await b.context.close();
});

test('a second name added on one device opens the note on the other', async ({
  browser,
  page,
}, info) => {
  test.skip(info.project.name !== 'phone', 'one viewport is enough');
  const { a, b } = await twoSmallDevices(browser, page, info, 'alias');
  const basil = await read(a, 'memos/garden/Basil.md');
  await engineCall(a, 'createLink', basil.id, 'memos/kitchen/Sweet basil.md', {});
  await syncNow(a);
  await syncNow(b.page);

  const via = await read(b.page, 'memos/kitchen/Sweet basil.md');
  expect(via.id).toBe(basil.id);
  await clientGo(b.page, '/note/memos/kitchen/Sweet%20basil.md');
  await expect(b.page.getByTestId('via-name')).toContainText('memos/kitchen/Sweet basil.md');
  await expect(b.page.getByTestId('note-path')).toHaveText('memos/garden/Basil.md');
  await expect(b.page.getByTestId('other-names')).toContainText('memos/kitchen/Sweet basil.md');
  // No note was made for the name.
  expect(await paths(b.page)).toEqual(await paths(a));
  await b.context.close();
});

test('an empty folder made in Browse on one device appears on the other', async ({
  browser,
  page,
}, info) => {
  test.skip(info.project.name !== 'phone', 'one viewport is enough');
  const { a, b } = await twoSmallDevices(browser, page, info, 'empty-folder');
  await clientGo(a, '/browse');
  const tree = (p: Page) => p.getByRole('tree', { name: 'Your second brain' });
  await tree(a)
    .getByRole('treeitem', { name: /^kitchen/ })
    .getByRole('button', { name: /^Actions for/ })
    .click();
  await a.getByRole('dialog').getByRole('button', { name: 'New folder here…' }).click();
  const dialog = a.getByRole('dialog', { name: 'New folder' });
  await dialog.getByLabel(/Name of the new folder/).fill('Spice Rack');
  await dialog.getByRole('button', { name: 'Make folder' }).click();
  await expect(tree(a).getByRole('treeitem', { name: /^spice-rack/ })).toContainText('Empty');
  await syncNow(a);
  await syncNow(b.page);

  const folders = await engineCall<{ path: string; notes: number }[]>(b.page, 'folders');
  expect(folders.find((f) => f.path === 'memos/kitchen/spice-rack')).toMatchObject({ notes: 0 });
  await clientGo(b.page, '/browse');
  await tree(b.page)
    .getByRole('treeitem', { name: /^kitchen/ })
    .click();
  await expect(tree(b.page).getByRole('treeitem', { name: /^spice-rack/ })).toContainText('Empty');
  await b.context.close();
});

test('a rename on one device while the other has the note open with unsaved changes', async ({
  browser,
  page,
}, info) => {
  test.skip(info.project.name !== 'desktop', 'one viewport is enough');
  const { a, b } = await twoSmallDevices(browser, page, info, 'editor');
  const sauce = await read(a, 'memos/kitchen/Sauce.md');
  const tomatoes = await read(a, 'memos/garden/Tomatoes.md');

  // B opens Sauce in the editor and types, without saving.
  await clientGo(b.page, '/edit/memos/kitchen/Sauce.md');
  await expect(b.page.locator('.cm-content')).toContainText('Needs [[Tomatoes]]');
  await typeAtEnd(b.page, '\nMore [[Tomatoes]] in August.');
  await expect(b.page.getByText('Unsaved changes')).toBeVisible();

  // A renames the note being edited and the note it links to; a new note takes the old name.
  await engineCall(a, 'move', sauce.id, 'memos/kitchen/Tomato sauce.md', {});
  await engineCall(a, 'move', tomatoes.id, 'memos/garden/Plum tomatoes.md', {});
  await engineCall(a, 'saveNote', 'memos/garden/Tomatoes.md', '# Tomatoes\n\nA new note.\n', {});
  await syncNow(a);
  await syncNow(b.page);
  expect((await read(b.page, sauce.id)).notePath).toBe('memos/kitchen/Tomato sauce.md');

  // B saves: the text lands on the same note, and its links mean what they meant.
  await b.page.keyboard.press('ControlOrMeta+s');
  await expect(b.page.getByText(/^Saved\./)).toBeVisible();
  await expect(b.page.locator('.cm-content')).toContainText(
    'Needs [[Plum tomatoes]] and [[Basil]].',
  );
  await expect(b.page.locator('.cm-content')).toContainText('More [[Plum tomatoes]] in August.');
  await syncNow(b.page);
  await syncNow(a);

  for (const p of [a, b.page]) {
    const saved = await read(p, sauce.id);
    expect(saved.notePath).toBe('memos/kitchen/Tomato sauce.md');
    expect(saved.text).toContain('More [[Plum tomatoes]] in August.');
    expect(saved.text).toContain('Needs [[Plum tomatoes]] and [[Basil]].');
    expect(await paths(p)).toEqual([
      'memos/garden/Basil.md',
      'memos/garden/Plum tomatoes.md',
      'memos/garden/Tomatoes.md',
      'memos/kitchen/Tomato sauce.md',
    ]);
    expect((await read(p, tomatoes.id)).backlinks.map((x) => x.id)).toContain(sauce.id);
    expect((await read(p, 'memos/garden/Tomatoes.md')).backlinks).toEqual([]);
    expect((await syncCall<unknown[]>(p, 'conflicts')).length).toBe(0);
  }
  await b.context.close();
});
