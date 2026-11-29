// Notes and folders by permanent id (PLAN.md section 4, "Identity"), through
// the UI at phone and desktop sizes: a rename changes no other note and
// links show the new name; a folder renamed as one change; another name for
// a note; a folder import with links that survives a reload; editing
// offline; a link typed in another spelling. Invented notes only.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { clientGo, engineCall, expectNoHorizontalScroll, typeAtEnd } from './fixtures.ts';

interface Note {
  id: string;
  path: string;
  notePath: string;
  text: string;
  hash: string;
  aliases: string[];
  backlinks: { id: string; path: string | null }[];
}

const read = (page: Page, ref: string) =>
  engineCall<Note>(page, 'readNote', ref, { record: false });

/** A small invented brain, saved through the engine. */
async function seed(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForFunction(() => 'somememos' in globalThis);
  const notes: [string, string][] = [
    ['memos/garden/Tomatoes.md', '# Tomatoes\n\nStaked beside the [[Basil]].\n'],
    ['memos/garden/Basil.md', '# Basil\n\nGrows best near [[Tomatoes]].\n'],
    ['memos/kitchen/Sauce.md', '# Sauce\n\nNeeds [[Tomatoes]] and [[Basil]].\n'],
  ];
  for (const [path, text] of notes) await engineCall(page, 'saveNote', path, text);
  // The titles the app caches for links and lists.
  await page.reload();
  await page.waitForFunction(() => 'somememos' in globalThis);
}

test('rename a note: links to it show the new name and no other note changes', async ({ page }) => {
  await seed(page);
  const sauce = await read(page, 'memos/kitchen/Sauce.md');
  const basil = await read(page, 'memos/garden/Basil.md');
  await clientGo(page, '/note/memos/garden/Tomatoes.md');
  await page.getByRole('button', { name: 'Rename' }).click();
  const dialog = page.getByRole('dialog', { name: 'Rename or move this note' });
  await expect(dialog.getByText(/their text doesn’t change/)).toBeVisible();
  await dialog.getByLabel('Name', { exact: true }).fill('Heirloom tomatoes');
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await expect(page.getByTestId('note-path')).toHaveText('memos/garden/heirloom-tomatoes.md');

  // The linking notes show the new name, and their stored text is unchanged.
  await clientGo(page, '/note/memos/kitchen/Sauce.md');
  const link = page.locator('.prose a.wikilink', { hasText: 'heirloom-tomatoes' });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', /heirloom-tomatoes\.md$/);
  expect((await read(page, 'memos/kitchen/Sauce.md')).hash).toBe(sauce.hash);
  expect((await read(page, 'memos/garden/Basil.md')).hash).toBe(basil.hash);
  expect((await read(page, 'memos/kitchen/Sauce.md')).text).toContain('[[heirloom-tomatoes]]');

  // "Linked from" on the renamed note still lists both.
  await link.click();
  await expect(page.getByTestId('backlinks').getByRole('link')).toHaveText(['Basil', 'Sauce']);

  // The old address leads to the note where it is now.
  await clientGo(page, '/note/memos/garden/Tomatoes.md');
  await expect(page.getByTestId('note-path')).toHaveText('memos/garden/heirloom-tomatoes.md');
  await expect(page.getByText(/This note used to be at/)).toBeVisible();
  await expectNoHorizontalScroll(page);
});

test('rename a folder: everything in it moves as one change', async ({ page }) => {
  await seed(page);
  const before = await read(page, 'memos/kitchen/Sauce.md');
  await clientGo(page, '/note/memos/garden/Basil.md');
  await page.getByRole('link', { name: 'Rename folder' }).click();
  const dialog = page.getByRole('dialog', { name: 'Rename this folder' });
  await expect(dialog.getByLabel(/New name for/)).toHaveValue('garden');
  await dialog.getByLabel(/New name for/).fill('vegetable patch');
  await expect(dialog.getByLabel(/New name for/)).toHaveValue('vegetable-patch');
  const preview = dialog.getByTestId('folder-preview');
  await expect(preview).toContainText('This renames memos/garden to memos/vegetable-patch');
  await expect(preview).toContainText('2 notes inside it');
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await expect(page.getByText('Renamed memos/garden to memos/vegetable-patch.')).toBeVisible();
  await expectNoHorizontalScroll(page);

  const moved = await read(page, 'memos/vegetable-patch/Basil.md');
  expect(moved.text).toContain('[[Tomatoes]]');
  const sauce = await read(page, 'memos/kitchen/Sauce.md');
  expect(sauce.hash).toBe(before.hash);
  // One change in the history, listing both notes.
  const log = await engineCall<{ notes: string[] }[]>(page, 'log', { all: true });
  expect(log[0]?.notes).toHaveLength(2);

  // A folder named by a role pattern takes the pattern along.
  await clientGo(page, '/browse?folder=memos&do=rename');
  const top = page.getByRole('dialog', { name: 'Rename this folder' });
  await top.getByLabel(/New name for/).fill('notes');
  await expect(top.getByTestId('folder-preview')).toContainText('memos/ becomes notes/');
  await top.getByRole('button', { name: 'Rename' }).click();
  await expect(page.getByText(/Folder roles now say notes\//)).toBeVisible();
  const config = await page.evaluate(
    () =>
      (globalThis as unknown as { somememos: { host: { engine: { config: { roles: unknown } } } } })
        .somememos.host.engine.config.roles,
  );
  expect((config as { memo: string[] }).memo).toEqual(['notes/']);
  expect((await read(page, 'notes/kitchen/Sauce.md')).hash).toBe(before.hash);
});

test('add another name for a note and open the note by it', async ({ page }) => {
  await seed(page);
  await clientGo(page, '/note/memos/garden/Basil.md');
  await page.getByRole('button', { name: 'Add another name' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add another name' });
  // The name follows the rule as it is typed, in the note's folder to start with.
  const name = dialog.getByLabel('Another name');
  await name.fill('Sweet Basil');
  await expect(name).toHaveValue('sweet-basil');
  await expect(dialog.getByTestId('name-path')).toHaveText('memos/garden/sweet-basil.md');
  await name.fill('basil');
  await expect(dialog.getByRole('alert')).toContainText('already has that name');
  await expect(dialog.getByRole('button', { name: 'Add name' })).toBeDisabled();
  await name.fill('sweet basil');
  // The folder comes from the folder picker.
  await dialog.getByRole('button', { name: /^Choose another folder/ }).click();
  await dialog
    .getByTestId('folder-picker')
    .getByRole('radio', { name: /^kitchen/ })
    .check();
  await expect(dialog.getByTestId('name-path')).toHaveText('memos/kitchen/sweet-basil.md');
  await dialog.getByRole('button', { name: 'Add name' }).click();
  await expect(
    page.getByText('This note can now also be opened as memos/kitchen/sweet-basil.md.'),
  ).toBeVisible();
  await expect(page.getByTestId('other-names')).toContainText('memos/kitchen/sweet-basil.md');

  await page.getByTestId('other-names').getByRole('link').click();
  await expect(page.getByTestId('via-name')).toContainText('memos/kitchen/sweet-basil.md');
  await expect(page.locator('h1.page-title')).toHaveText('Basil');
  const via = await read(page, 'memos/kitchen/sweet-basil.md');
  const own = await read(page, 'memos/garden/Basil.md');
  expect(via.id).toBe(own.id);

  // A link typed with the other name is the same note, shown by its own name once saved.
  await engineCall(
    page,
    'saveNote',
    'memos/kitchen/Pesto.md',
    '# Pesto\n\nMostly [[sweet-basil]].\n',
  );
  expect((await read(page, 'memos/kitchen/Pesto.md')).text).toContain('[[Basil]]');

  // Removing the name leaves the note.
  await clientGo(page, '/note/memos/garden/Basil.md');
  await page.getByRole('button', { name: 'Remove the name memos/kitchen/sweet-basil.md' }).click();
  await expect(page.getByText(/is no longer a name for this note/)).toBeVisible();
  expect((await read(page, 'memos/garden/Basil.md')).aliases).toEqual([]);
  await expectNoHorizontalScroll(page);
});

test('a deleted note’s other name is listed as leading nowhere, and can be removed', async ({
  page,
}) => {
  await seed(page);
  const basil = await read(page, 'memos/garden/Basil.md');
  await engineCall(page, 'createLink', basil.id, 'memos/Herb.md');
  await engineCall(page, 'deleteNote', basil.id);
  await clientGo(page, '/dangling');
  const broken = page.getByTestId('broken-names');
  await expect(broken).toContainText('memos/Herb.md');
  await broken.getByRole('button', { name: 'Remove' }).click();
  await expect(broken).toBeHidden();
});

/** An invented folder of notes on disk, with links between them and a case clash. */
function folderOnDisk(): string {
  const root = mkdtempSync(join(tmpdir(), 'somememos-identity-'));
  const dir = join(root, 'orchard');
  const files: Record<string, string> = {
    'memos/Plums.md': '# Plums\n\nGrafted onto [[pears]] stock, see [[memos/fruit/Cider]].\n',
    'memos/Pears.md': '# Pears\n\nPollinated by [[Plums]].\n',
    'memos/pears.md': '# Other pears\n\nSame name, lower case.\n',
    'memos/fruit/Cider.md': '# Cider\n\nPressed from [[Pears]].\n',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

test('import a folder with links, then reload', async ({ page }) => {
  const dir = folderOnDisk();
  await page.goto('/more');
  await page.waitForFunction(() => 'somememos' in globalThis);
  await page.getByTestId('import-folder').setInputFiles(dir);
  const section = page.locator('#import');
  await expect(page.getByText(/4 files found/)).toBeVisible();
  await section.getByRole('button', { name: /^Import 4 notes/ }).click();
  await expect(section.getByText(/^Imported 4 notes/)).toBeVisible();
  const renamed = section.getByTestId('import-renamed');
  await expect(renamed).toContainText('memos/pears.md is now memos/pears (2).md');
  await expectNoHorizontalScroll(page);

  await page.reload();
  await page.waitForFunction(() => 'somememos' in globalThis);
  await clientGo(page, '/note/memos/Plums.md');
  // Links typed in any spelling show the note's name, and lead to it.
  const pears = page.locator('.prose a.wikilink', { hasText: 'Pears' });
  await expect(pears).not.toHaveClass(/wikilink-missing/);
  await expect(page.locator('.prose a.wikilink', { hasText: 'Cider' })).toBeVisible();
  await pears.click();
  await expect(page.getByTestId('note-path')).toHaveText('memos/Pears.md');
  await expect(page.getByTestId('backlinks').getByRole('link')).toHaveText(['Plums', 'Cider']);
  await clientGo(page, '/note/memos/pears%20(2).md');
  await expect(page.locator('h1.page-title')).toHaveText('Other pears');
});

test('a link typed in another spelling shows the note’s name after saving, without moving the cursor', async ({
  page,
}) => {
  await seed(page);
  await clientGo(page, '/edit/memos/kitchen/Sauce.md');
  await expect(page.locator('.cm-content')).toBeVisible();
  await typeAtEnd(page, '\nAlso [[basil]] leaves.');
  // Save from the keyboard, so the editor keeps the focus and the cursor.
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByText(/Links now show the current names/)).toBeVisible();
  await expect(page.locator('.cm-content')).toContainText('Also [[Basil]] leaves.');
  // The cursor stayed at the end: more typing lands after "leaves."
  await page.keyboard.type(' Fresh.');
  await expect(page.locator('.cm-content')).toContainText('Also [[Basil]] leaves. Fresh.');
  await expect(page.getByText('Unsaved changes')).toBeVisible();
});

test('a rename that arrives while the editor is open does not change what its links mean', async ({
  page,
}) => {
  await seed(page);
  const tomatoes = await read(page, 'memos/garden/Tomatoes.md');
  await clientGo(page, '/edit/memos/kitchen/Sauce.md');
  await expect(page.locator('.cm-content')).toContainText('Needs [[Tomatoes]]');
  // Another tab (or a sync) renames the note, and a new note takes the old name.
  await engineCall(page, 'move', tomatoes.id, 'memos/garden/Plum tomatoes.md');
  await engineCall(page, 'saveNote', 'memos/Tomatoes.md', '# Tomatoes\n\nA different note.\n');
  // The buffer still says [[Tomatoes]], meaning the note it showed then.
  await typeAtEnd(page, '\nMore [[Tomatoes]] in August.');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByText(/^Saved\./)).toBeVisible();
  await expect(page.locator('.cm-content')).toContainText('Needs [[Plum tomatoes]] and [[Basil]].');
  await expect(page.locator('.cm-content')).toContainText('More [[Plum tomatoes]] in August.');
  const backlinks = (await read(page, 'memos/garden/Plum tomatoes.md')).backlinks.map(
    (b) => b.path,
  );
  expect(backlinks).toContain('memos/kitchen/Sauce.md');
  expect((await read(page, 'memos/Tomatoes.md')).backlinks).toEqual([]);
});

test('edit offline: saving works on the device with no network', async ({ page, context }) => {
  await seed(page);
  // The app's code for these screens loads once, online (in use, the service
  // worker keeps it, but the tests run without one).
  await clientGo(page, '/edit/memos/garden/Basil.md');
  await expect(page.locator('.cm-content')).toBeVisible();
  await clientGo(page, '/note/memos/kitchen/Sauce.md');
  await expect(page.locator('.prose')).toBeVisible();
  await context.setOffline(true);
  try {
    await clientGo(page, '/edit/memos/garden/Basil.md');
    await expect(page.locator('.cm-content')).toBeVisible();
    await typeAtEnd(page, '\nPinch the flowers off, see [[Sauce]].');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText(/^Saved\./)).toBeVisible();
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.locator('.prose')).toContainText('Pinch the flowers off');
    await expect(page.locator('.prose a.wikilink', { hasText: 'Sauce' })).not.toHaveClass(
      /wikilink-missing/,
    );
    // And it is the stored note, by id, linking by id.
    const sauce = await read(page, 'memos/kitchen/Sauce.md');
    expect(sauce.backlinks.map((b) => b.path)).toContain('memos/garden/Basil.md');
  } finally {
    await context.setOffline(false);
  }
});
