// Making notes and folders from Browse (PLAN.md section 6, "Revised
// 2026-11-29"): a plus sign on every folder opens the editor for a new note
// there, with a name field that makes a name by the rule as it is typed.
// Today's entry from a diary folder, the date before a blog post's name, a
// source's warning, an empty folder made at once, `/new` and the N key, and
// renames held to the rule while names from before it keep working.
// Invented notes only.

import { expect, test, type Page } from '@playwright/test';
import {
  clientGo,
  engineCall,
  expectNoHorizontalScroll,
  screenshotPath,
  typeAtEnd,
} from './fixtures.ts';

interface Note {
  id: string;
  path: string;
  notePath: string;
  text: string;
  hash: string;
}

const read = (page: Page, ref: string) =>
  engineCall<Note>(page, 'readNote', ref, { record: false });

/** A small invented second brain, saved through the engine. */
async function seed(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForFunction(() => 'somememos' in globalThis);
  const notes: [string, string][] = [
    ['memos/garden/tomatoes.md', '# Heirloom tomatoes\n\nStaked beside the [[basil]].\n'],
    ['memos/garden/basil.md', '# Basil\n\nGrows best near [[tomatoes]].\n'],
    ['memos/kitchen/sauce.md', '# Sauce\n\nNeeds [[tomatoes]] and [[Fresh Oregano]].\n'],
    // A name from before the rule, as an import or another device would bring it.
    ['memos/Reading list.md', '# Reading list\n\nBooks about soil.\n'],
    ['diary/2026/11/2026-11-20.md', '# 2026-11-20\n\nPlanted garlic.\n'],
    ['sources/seed-catalogue.md', '# Seed catalogue\n\nVarieties and prices.\n'],
    ['blog/2026/2026-11-20-first-frost.md', '# First frost\n\nThe beds went quiet.\n'],
  ];
  for (const [path, text] of notes) await engineCall(page, 'saveNote', path, text);
  await page.reload();
  await page.waitForFunction(() => 'somememos' in globalThis);
}

const tree = (page: Page) => page.getByRole('tree', { name: 'Your second brain' });
const item = (page: Page, name: string | RegExp) =>
  tree(page).getByRole('treeitem', { name, exact: typeof name === 'string' ? false : undefined });

async function openBrowse(page: Page) {
  await clientGo(page, '/browse');
  await expect(tree(page)).toBeVisible();
}

const nameField = (page: Page) => page.getByLabel('Name', { exact: true });

test('the plus sign opens the editor in that folder, and the name becomes a name as it is typed', async ({
  page,
}, info) => {
  await seed(page);
  await openBrowse(page);
  await item(page, /^garden/).click();
  const plus = item(page, /^garden/).getByRole('button', { name: 'New note in memos/garden' });
  const box = await plus.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(44);
  expect(box!.height).toBeGreaterThanOrEqual(44);
  // Opening and closing the folder still works beside it.
  await item(page, /^garden/).click();
  await expect(item(page, /^garden/)).toHaveAttribute('aria-expanded', 'false');
  await item(page, /^garden/).click();
  await expect(item(page, /^garden/)).toHaveAttribute('aria-expanded', 'true');
  await page.screenshot({ path: screenshotPath('browse-plus', info.project.name) });

  await plus.click();
  await expect(page).toHaveURL(/\/new\?folder=memos%2Fgarden$/);
  await expect(page.getByRole('heading', { level: 1, name: 'New note' })).toBeVisible();
  await expect(page.getByTestId('new-folder')).toHaveText('memos/garden');
  // The cursor starts in the name field; the text starts empty.
  await expect(nameField(page)).toBeFocused();
  await expect(nameField(page)).toHaveAttribute('autocapitalize', 'none');
  await expect(nameField(page)).toHaveAttribute('autocorrect', 'off');
  await expect(nameField(page)).toHaveAttribute('spellcheck', 'false');
  await expect(page.locator('.cm-content')).toHaveText('');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: screenshotPath('new-note-empty', info.project.name) });

  // Typed key by key: a space is a hyphen at once, capitals lower case, other punctuation dropped.
  await page.keyboard.type('Sweet ');
  await expect(nameField(page)).toHaveValue('sweet-');
  await page.keyboard.type('Basil!');
  await expect(nameField(page)).toHaveValue('sweet-basil');
  await expect(page.getByTestId('new-path')).toHaveText('It will be memos/garden/sweet-basil.md');
  await page.screenshot({ path: screenshotPath('new-note-named', info.project.name) });
  // Enter goes on to the text.
  await page.keyboard.press('Enter');
  await expect(page.locator('.cm-content')).toBeFocused();
  await page.keyboard.type('Pinch the flowers off.');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByText('Created.')).toBeVisible();
  // The name never touched the text.
  expect((await read(page, 'memos/garden/sweet-basil.md')).text).toBe('Pinch the flowers off.');
  await expect(page).toHaveURL(/\/edit\/memos\/garden\/sweet-basil\.md$/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    'Editing memos/garden/sweet-basil.md',
  );
  // Editing goes on as for any note.
  await typeAtEnd(page, ' Water at dawn.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved.')).toBeVisible();
  expect((await read(page, 'memos/garden/sweet-basil.md')).text).toBe(
    'Pinch the flowers off. Water at dawn.',
  );
});

test('a name already used in the folder, or no name, is refused beside the field', async ({
  page,
}, info) => {
  await seed(page);
  await clientGo(page, '/new?folder=memos/garden');
  await nameField(page).fill('Basil');
  await expect(nameField(page)).toHaveValue('basil');
  const alert = page.locator('.name-field').getByRole('alert');
  await expect(alert).toHaveText(
    'memos/garden already has something called basil. Choose another name.',
  );
  await expect(nameField(page)).toHaveAttribute('aria-invalid', 'true');
  await page.screenshot({ path: screenshotPath('new-note-clash', info.project.name) });
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(alert).toBeVisible();
  // The same name elsewhere is fine.
  await page.getByRole('button', { name: /^Change folder/ }).click();
  const picker = page.getByRole('dialog', { name: 'Where the note goes' });
  await picker.getByRole('radio', { name: /^kitchen/ }).check();
  await picker.getByRole('button', { name: 'Use this folder' }).click();
  await expect(page.getByTestId('new-folder')).toHaveText('memos/kitchen');
  await expect(alert).toHaveCount(0);
  await expect(page.getByTestId('new-path')).toHaveText('It will be memos/kitchen/basil.md');

  // No name: nothing is made.
  await nameField(page).fill('');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(alert).toHaveText('Give the note a name.');
  const titles = await engineCall<{ path: string }[]>(page, 'noteTitles');
  expect(titles.map((t) => t.path)).not.toContain('memos/kitchen/basil.md');
});

test('in a diary folder the plus sign opens today’s entry, and asks no name', async ({ page }) => {
  await seed(page);
  await openBrowse(page);
  const today = await engineCall<{ path: string }>(page, 'diaryPath');
  await item(page, /^diary/)
    .getByRole('button', { name: 'Today’s entry in diary' })
    .click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText(`Editing ${today.path}`);
  await expect(nameField(page)).toHaveCount(0);
  // Again: the same entry, one per day.
  await openBrowse(page);
  await item(page, /^diary/)
    .getByRole('button', { name: 'Today’s entry in diary' })
    .click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText(`Editing ${today.path}`);
  const titles = await engineCall<{ path: string }[]>(page, 'noteTitles');
  expect(titles.filter((t) => t.path === today.path)).toHaveLength(1);
});

test('a blog post gets the date before its name; a source says it can’t be changed', async ({
  page,
}) => {
  await seed(page);
  await openBrowse(page);
  await item(page, /^blog/).getByRole('button', { name: 'New note in blog' }).click();
  await nameField(page).fill('Garlic in November');
  const today = await engineCall<{ date: string }>(page, 'diaryPath');
  const year = today.date.slice(0, 4);
  await expect(page.getByTestId('new-path')).toHaveText(
    `It will be blog/${year}/${today.date}-garlic-in-november.md`,
  );
  await expect(page.locator('.name-field')).toContainText('today’s date goes before the name');
  await nameField(page).press('Tab');
  await expect(page.locator('.cm-content')).toBeFocused();
  await page.keyboard.type('Cloves in before the ground freezes.');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByText('Created.')).toBeVisible();
  expect((await read(page, `blog/${year}/${today.date}-garlic-in-november.md`)).text).toBe(
    'Cloves in before the ground freezes.',
  );

  await openBrowse(page);
  await item(page, /^sources/)
    .getByRole('button', { name: 'New note in sources' })
    .click();
  await expect(page.getByTestId('new-note-role')).toHaveText(
    'This is a sources folder: a source can’t be changed after it is saved.',
  );
});

test('"New folder here" makes an empty folder at once, by the rule for names', async ({ page }) => {
  await seed(page);
  await openBrowse(page);
  await item(page, /^kitchen/)
    .getByRole('button', { name: /^Actions for/ })
    .click();
  await page.getByRole('dialog').getByRole('button', { name: 'New folder here…' }).click();
  const dialog = page.getByRole('dialog', { name: 'New folder' });
  const field = dialog.getByLabel(/Name of the new folder/);
  await expect(field).toBeFocused();
  await page.keyboard.type('Jams and Jellies');
  await expect(field).toHaveValue('jams-and-jellies');
  await expect(dialog).toContainText('It will be memos/kitchen/jams-and-jellies, empty');
  await dialog.getByRole('button', { name: 'Make folder' }).click();
  await expect(page.getByTestId('browse-info')).toHaveText(
    'Made the empty folder memos/kitchen/jams-and-jellies.',
  );
  const made = item(page, /^jams-and-jellies/);
  await expect(made).toBeVisible();
  await expect(made).toBeFocused();
  await expect(made).toContainText('Empty');
  const folders = await engineCall<{ path: string; notes: number }[]>(page, 'folders');
  expect(folders.find((f) => f.path === 'memos/kitchen/jams-and-jellies')).toMatchObject({
    notes: 0,
  });
  // A name taken is refused before anything is made.
  await item(page, /^kitchen/)
    .getByRole('button', { name: /^Actions for/ })
    .click();
  await page.getByRole('dialog').getByRole('button', { name: 'New folder here…' }).click();
  await dialog.getByLabel(/Name of the new folder/).fill('Jams and jellies');
  await expect(dialog.getByRole('alert')).toContainText('already has that name');
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // The N key on the new folder starts a note in it.
  await made.focus();
  await page.keyboard.press('n');
  await expect(page.getByTestId('new-folder')).toHaveText('memos/kitchen/jams-and-jellies');
});

test('`/new` and the N key open the editor for a new memo', async ({ page }) => {
  await seed(page);
  await clientGo(page, '/hot');
  await expect(page.getByRole('heading', { level: 1, name: 'Hot' })).toBeVisible();
  await page.keyboard.press('n');
  await expect(page).toHaveURL(/\/new$/);
  await expect(page.getByTestId('new-folder')).toHaveText('memos');
  await expect(nameField(page)).toBeFocused();
  await page.keyboard.type('quick thought');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Mulch keeps the frost off.');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByText('Created.')).toBeVisible();
  expect((await read(page, 'memos/quick-thought.md')).text).toBe('Mulch keeps the frost off.');

  await page.goto('/new?folder=memos/garden');
  await expect(page.getByTestId('new-folder')).toHaveText('memos/garden');
});

test('"Write it" from Not written yet proposes the name by the rule, and the links find it', async ({
  page,
}) => {
  await seed(page);
  await clientGo(page, '/dangling');
  const row = page.getByRole('listitem').filter({ hasText: 'Fresh Oregano' });
  await row.getByRole('link', { name: 'Write it' }).click();
  await expect(nameField(page)).toHaveValue('fresh-oregano');
  await expect(page.getByTestId('new-path')).toHaveText('It will be memos/fresh-oregano.md');
  await expect(page.locator('.cm-content')).toBeFocused();
  await page.keyboard.type('Dries well.');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByText('Created.')).toBeVisible();
  const made = await read(page, 'memos/fresh-oregano.md');
  // The sauce's link now leads to it.
  const sauce = await engineCall<{ links: { id: string; dangling: boolean }[] }>(
    page,
    'readNote',
    'memos/kitchen/sauce.md',
    { record: false },
  );
  expect(sauce.links).toContainEqual(expect.objectContaining({ id: made.id, dangling: false }));
  const dangling = await engineCall<{ name: string }[]>(page, 'danglingLinks');
  expect(dangling.map((d) => d.name)).not.toContain('Fresh Oregano');
});

test('renaming holds to the rule; a name from before it opens, saves and can be renamed', async ({
  page,
}) => {
  await seed(page);
  // The old-style note opens and saves exactly as before.
  const old = await read(page, 'memos/Reading list.md');
  await clientGo(page, '/edit/memos/Reading list.md');
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    'Editing memos/Reading list.md',
  );
  await expect(nameField(page)).toHaveCount(0);
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('\nAnd compost.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved.')).toBeVisible();
  const saved = await read(page, 'memos/Reading list.md');
  expect(saved.id).toBe(old.id);
  expect(saved.text).toBe('# Reading list\n\nBooks about soil.\n\nAnd compost.');

  // Renamed from Browse: the hint says why, and a space becomes a hyphen.
  await openBrowse(page);
  await item(page, /^Reading list/)
    .getByRole('button', { name: /^Actions for/ })
    .click();
  await page.getByRole('dialog').getByRole('button', { name: 'Rename…' }).click();
  const rename = page.getByRole('dialog', { name: 'Rename' });
  const field = rename.getByLabel(/New name for/);
  await expect(field).toHaveValue('Reading list');
  await expect(rename.getByTestId('old-name-hint')).toContainText(
    'is a name from before names were lower-case words joined by hyphens',
  );
  await field.fill('Books To Read');
  await expect(field).toHaveValue('books-to-read');
  await expect(rename).toContainText('It becomes memos/books-to-read.md');
  await rename.getByRole('button', { name: 'Rename' }).click();
  await expect(page.getByTestId('browse-info')).toHaveText(
    'Renamed memos/Reading list to memos/books-to-read.',
  );
  expect((await read(page, 'memos/books-to-read.md')).id).toBe(old.id);

  // On the note's page too.
  await clientGo(page, '/note/memos/garden/basil.md');
  await page.getByRole('button', { name: 'Rename' }).click();
  const dialog = page.getByRole('dialog', { name: 'Rename or move this note' });
  const name = dialog.getByLabel('Name', { exact: true });
  await expect(name).toHaveValue('basil');
  await expect(dialog.getByTestId('old-name-hint')).toHaveCount(0);
  await name.fill('Sweet Basil');
  await expect(name).toHaveValue('sweet-basil');
  await expect(dialog.getByTestId('rename-path')).toHaveText('memos/garden/sweet-basil.md');
  await name.fill('tomatoes');
  await expect(dialog.getByRole('alert')).toContainText('already has that name');
  await expect(dialog.getByRole('button', { name: 'Rename' })).toBeDisabled();
  await name.fill('genovese basil');
  await dialog.getByRole('button', { name: 'Move to another folder' }).click();
  await dialog
    .getByTestId('folder-picker')
    .getByRole('radio', { name: /^kitchen/ })
    .check();
  await expect(dialog.getByTestId('rename-path')).toHaveText('memos/kitchen/genovese-basil.md');
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await expect(page).toHaveURL(/\/note\/memos\/kitchen\/genovese-basil\.md$/);
});
