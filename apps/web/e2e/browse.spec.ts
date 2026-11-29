// Browse (PLAN.md section 6, "Browse"): the whole second brain as an outline
// at phone and desktop sizes. Opening and closing folders, the keyboard
// (the WAI-ARIA tree pattern), renaming, moving and deleting notes and
// folders, the filter, the offer of places for agents' guidance, and the
// old Folders address. Invented notes only.

import { expect, test, type Page } from '@playwright/test';
import {
  activityTab,
  clientGo,
  engineCall,
  expectNoHorizontalScroll,
  nav,
  screenshotPath,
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
    ['memos/garden/Tomatoes.md', '# Heirloom tomatoes\n\nStaked beside the [[Basil]].\n'],
    ['memos/garden/Basil.md', '# Basil\n\nGrows best near [[Tomatoes]].\n'],
    ['memos/kitchen/Sauce.md', '# Sauce\n\nNeeds [[Tomatoes]] and [[Basil]].\n'],
    ['memos/Reading list.md', '# Reading list\n\nBooks about soil.\n'],
    ['diary/2026/11/2026-11-20.md', '# 2026-11-20\n\nPlanted garlic.\n'],
    ['sources/Seed catalogue.md', '# Seed catalogue\n\nVarieties and prices.\n'],
  ];
  for (const [path, text] of notes) await engineCall(page, 'saveNote', path, text);
  await engineCall(page, 'createLink', 'memos/garden/Basil.md', 'memos/kitchen/Sweet basil.md');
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

/** Opens a row's actions with its "…" button. */
async function actions(page: Page, name: string | RegExp) {
  await item(page, name)
    .getByRole('button', { name: /^Actions for/ })
    .click();
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByTestId('row-actions')).toBeVisible();
  return sheet;
}

test('folders open and close, and stay as they were on this device', async ({ page }, info) => {
  await seed(page);
  await openBrowse(page);
  // The top level is open by default: its folders show what they hold.
  const memos = item(page, /^memos Memos/);
  await expect(memos).toHaveAttribute('aria-expanded', 'true');
  await expect(memos).toContainText('4 notes');
  await expect(item(page, /^diary Diary/)).toContainText('1 note');
  await expect(item(page, /^Reading list/)).toBeVisible();
  // A folder inside is closed, and its notes are not in the page at all.
  const garden = item(page, /^garden/);
  await expect(garden).toHaveAttribute('aria-expanded', 'false');
  await expect(item(page, /^Basil/)).toHaveCount(0);

  await garden.click();
  await expect(garden).toHaveAttribute('aria-expanded', 'true');
  // A note shows its title, with its file name when that differs.
  await expect(item(page, /^Heirloom tomatoes/)).toContainText('Tomatoes.md');
  await expect(item(page, /^Basil/)).not.toContainText('Basil.md');
  // A second name is marked as one, and says what it names.
  await item(page, /^kitchen/).click();
  await expect(item(page, /^Sweet basil/)).toContainText('Other name for Basil');

  await memos.locator('.twisty').click();
  await expect(memos).toHaveAttribute('aria-expanded', 'false');
  await expect(item(page, /^garden/)).toHaveCount(0);

  // Remembered after a reload.
  await page.reload();
  await expect(tree(page)).toBeVisible();
  await expect(item(page, /^memos Memos/)).toHaveAttribute('aria-expanded', 'false');
  await item(page, /^memos Memos/).click();
  await expect(item(page, /^garden/)).toHaveAttribute('aria-expanded', 'true');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: screenshotPath('browse', info.project.name), fullPage: true });
});

test('the outline works from the keyboard', async ({ page }) => {
  await seed(page);
  await openBrowse(page);
  await page.getByLabel('Filter by name or title').focus();
  await page.keyboard.press('ArrowDown');
  const diary = item(page, /^diary Diary/);
  await expect(diary).toBeFocused();
  // One row in the tab order.
  await expect(tree(page).locator('[role=treeitem][tabindex="0"]')).toHaveCount(1);
  await page.keyboard.press('ArrowLeft');
  await expect(diary).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('ArrowRight');
  await expect(diary).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('ArrowRight');
  await expect(item(page, /^2026/)).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(diary).toBeFocused();
  await page.keyboard.press('End');
  await expect(item(page, /^Seed catalogue/)).toBeFocused();
  await page.keyboard.press('Home');
  await expect(diary).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const memos = item(page, /^memos Memos/);
  await expect(memos).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(memos).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  const garden = item(page, /^garden/);
  await expect(garden).toHaveAttribute('aria-expanded', 'true');

  // The row's actions: Shift+F10, and focus comes back after Escape.
  await page.keyboard.press('Shift+F10');
  const sheet = page.getByRole('dialog', { name: 'garden' });
  await expect(sheet.getByRole('button', { name: 'New note here' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(garden).toBeFocused();
  // F2 renames.
  await page.keyboard.press('F2');
  await expect(page.getByRole('dialog', { name: 'Rename this folder' })).toBeVisible();
  await page.keyboard.press('Escape');

  // Enter on a note opens it.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(item(page, /^Heirloom tomatoes/)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('h1.page-title')).toHaveText('Heirloom tomatoes');
});

test('rename and move a note from Browse', async ({ page }) => {
  await seed(page);
  const sauce = await read(page, 'memos/kitchen/Sauce.md');
  await openBrowse(page);
  await item(page, /^garden/).click();

  let sheet = await actions(page, /^Heirloom tomatoes/);
  await sheet.getByRole('button', { name: 'Rename…' }).click();
  const rename = page.getByRole('dialog', { name: 'Rename' });
  await expect(rename.getByLabel(/New name for/)).toHaveValue('Tomatoes');
  await rename.getByLabel(/New name for/).fill('Basil');
  await expect(rename.getByRole('alert')).toContainText('already has that name');
  await expect(rename.getByRole('button', { name: 'Rename' })).toBeDisabled();
  await rename.getByLabel(/New name for/).fill('Tomato plants');
  await expect(rename).toContainText('It becomes memos/garden/Tomato plants.md');
  await rename.getByRole('button', { name: 'Rename' }).click();
  await expect(page.getByTestId('browse-info')).toHaveText(
    'Renamed memos/garden/Tomatoes to memos/garden/Tomato plants.',
  );
  await expect(item(page, /^Heirloom tomatoes/)).toContainText('Tomato plants.md');
  await expect(item(page, /^Heirloom tomatoes/)).toBeFocused();

  sheet = await actions(page, /^Heirloom tomatoes/);
  await sheet.getByRole('button', { name: 'Move…' }).click();
  const move = page.getByRole('dialog', { name: 'Move to another folder' });
  const picker = move.getByTestId('folder-picker');
  await expect(picker.getByRole('radio', { name: /garden/ })).toBeDisabled();
  await expect(picker.getByRole('radio', { name: /garden/ })).toBeChecked();
  // A note can't go where no note of that name would be kept.
  await expect(picker.getByRole('radio', { name: /^2026/ })).toBeDisabled();
  await picker.getByRole('radio', { name: /kitchen/ }).check();
  await expect(move.getByTestId('move-preview')).toContainText(
    'It becomes memos/kitchen/Tomato plants.md',
  );
  await move.getByRole('button', { name: 'Move here' }).click();
  await expect(page.getByTestId('browse-info')).toHaveText(
    'Moved memos/garden/Tomato plants to memos/kitchen/Tomato plants.',
  );
  // The note keeps its id; the note linking to it is unchanged.
  const moved = await read(page, 'memos/kitchen/Tomato plants.md');
  expect(moved.text).toContain('Heirloom tomatoes');
  expect((await read(page, 'memos/kitchen/Sauce.md')).hash).toBe(sauce.hash);
});

test('rename and move a folder from Browse', async ({ page }, info) => {
  await seed(page);
  const sauce = await read(page, 'memos/kitchen/Sauce.md');
  await openBrowse(page);

  let sheet = await actions(page, /^garden/);
  await sheet.getByRole('button', { name: 'Rename…' }).click();
  const rename = page.getByRole('dialog', { name: 'Rename this folder' });
  await rename.getByLabel(/New name for/).fill('vegetable patch');
  const preview = rename.getByTestId('folder-preview');
  await expect(preview).toContainText('This renames memos/garden to memos/vegetable patch');
  await expect(preview).toContainText('2 notes inside it');
  await rename.getByRole('button', { name: 'Rename' }).click();
  await expect(page.getByTestId('browse-info')).toHaveText(
    'Renamed memos/garden to memos/vegetable patch.',
  );
  expect((await read(page, 'memos/vegetable patch/Basil.md')).text).toContain('[[Tomatoes]]');

  // Move it into a new folder made in the picker.
  sheet = await actions(page, /^vegetable patch/);
  await sheet.getByRole('button', { name: 'Move…' }).click();
  const move = page.getByRole('dialog', { name: 'Move to another folder' });
  const picker = move.getByTestId('folder-picker');
  await expect(picker.getByRole('radio', { name: /vegetable patch/ })).toBeDisabled();
  await picker.getByRole('radio', { name: /^kitchen/ }).check();
  await move.getByRole('button', { name: 'New folder in memos/kitchen' }).click();
  await move.getByLabel('New folder in memos/kitchen').fill('outdoors');
  await move.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(picker.getByRole('radio', { name: /outdoors/ })).toBeChecked();
  await expect(move.getByTestId('move-preview')).toContainText(
    'This moves memos/vegetable patch to memos/kitchen/outdoors/vegetable patch',
  );
  await page.screenshot({ path: screenshotPath('browse-move', info.project.name) });
  await move.getByRole('button', { name: 'Move here' }).click();
  await expect(page.getByTestId('browse-info')).toHaveText(
    'Moved memos/vegetable patch to memos/kitchen/outdoors/vegetable patch.',
  );
  await expect(item(page, /^vegetable patch/)).toBeFocused();
  expect((await read(page, 'memos/kitchen/outdoors/vegetable patch/Basil.md')).text).toContain(
    'Basil',
  );
  expect((await read(page, 'memos/kitchen/Sauce.md')).hash).toBe(sauce.hash);

  // A folder named by a role pattern takes the pattern along.
  sheet = await actions(page, /^memos Memos/);
  await sheet.getByRole('button', { name: 'Rename…' }).click();
  const top = page.getByRole('dialog', { name: 'Rename this folder' });
  await top.getByLabel(/New name for/).fill('notes');
  await expect(top.getByTestId('folder-preview')).toContainText('memos/ becomes notes/ (Memos)');
  await top.getByRole('button', { name: 'Rename' }).click();
  await expect(page.getByText(/Folder roles now say notes\//)).toBeVisible();
  expect((await read(page, 'notes/kitchen/Sauce.md')).hash).toBe(sauce.hash);
});

test('delete with a confirmation that says what goes', async ({ page }) => {
  await seed(page);
  await openBrowse(page);
  await item(page, /^kitchen/).click();

  // A second name: the note it names stays.
  let sheet = await actions(page, /^Sweet basil/);
  await sheet.getByRole('button', { name: 'Remove this name…' }).click();
  let confirm = page.getByRole('dialog', { name: 'Remove this name?' });
  await expect(confirm).toContainText('The note it names, Basil, stays as it is.');
  await confirm.getByRole('button', { name: 'Remove name' }).click();
  await expect(item(page, /^Sweet basil/)).toHaveCount(0);
  expect((await read(page, 'memos/garden/Basil.md')).text).toContain('Basil');

  // A folder that holds something can't be deleted, and says why.
  sheet = await actions(page, /^kitchen/);
  await expect(sheet.getByRole('button', { name: 'Delete…' })).toBeDisabled();
  await expect(sheet).toContainText('Only an empty folder can be deleted. This one holds 1 note');
  await page.keyboard.press('Escape');

  // A note.
  sheet = await actions(page, /^Sauce/);
  await sheet.getByRole('button', { name: 'Delete…' }).click();
  confirm = page.getByRole('dialog', { name: 'Delete this note?' });
  await expect(confirm).toContainText('Sauce (memos/kitchen/Sauce.md) will be removed');
  await confirm.getByRole('button', { name: 'Delete note' }).click();
  await expect(item(page, /^Sauce/)).toHaveCount(0);
  await expect(item(page, /^kitchen/)).toContainText('Empty');

  // Now the empty folder.
  sheet = await actions(page, /^kitchen/);
  await sheet.getByRole('button', { name: 'Delete…' }).click();
  confirm = page.getByRole('dialog', { name: 'Delete this folder?' });
  await expect(confirm).toContainText('The empty folder memos/kitchen will be removed.');
  await confirm.getByRole('button', { name: 'Delete folder' }).click();
  await expect(item(page, /^kitchen/)).toHaveCount(0);
  const folders = await engineCall<{ path: string }[]>(page, 'folders');
  expect(folders.map((f) => f.path)).not.toContain('memos/kitchen');
});

test('the filter narrows the outline and opens what holds a match', async ({ page }) => {
  await seed(page);
  await openBrowse(page);
  await item(page, /^memos Memos/).click(); // closed, to show the filter opens it
  await page.getByLabel('Filter by name or title').fill('tomat');
  await expect(page.getByTestId('browse-summary')).toHaveText('1 match');
  await expect(tree(page).getByRole('treeitem')).toHaveCount(3);
  await expect(item(page, /^memos Memos/)).toHaveAttribute('aria-expanded', 'true');
  await expect(item(page, /^Heirloom tomatoes/).locator('mark')).toHaveText('tomat');
  // A file name matches too.
  await page.getByLabel('Filter by name or title').fill('Tomatoes.md');
  await expect(item(page, /^Heirloom tomatoes/)).toBeVisible();
  await page.getByLabel('Filter by name or title').fill('nothing like this');
  await expect(page.getByTestId('browse-summary')).toHaveText('Nothing matches.');
  await page.getByLabel('Filter by name or title').fill('');
  await expect(item(page, /^memos Memos/)).toHaveAttribute('aria-expanded', 'false');
});

test('the offer of places for agents makes them only when accepted', async ({ page }) => {
  await seed(page);
  await openBrowse(page);
  const offer = page.getByTestId('guidance-offer');
  await expect(offer).toContainText(
    'Add a place for instructions, preferences and skills that your agents share',
  );
  // Nothing is made by looking.
  expect((await engineCall<{ complete: boolean }>(page, 'guidance')).complete).toBe(false);
  await offer.getByRole('button', { name: 'Add them' }).click();
  await expect(page.getByTestId('browse-info')).toContainText(
    'Added AGENTS.md, preferences, skills.',
  );
  await expect(offer).toBeHidden();
  await expect(item(page, /^preferences Guidance for agents/)).toContainText('Empty');
  await expect(item(page, /^skills Guidance for agents/)).toBeVisible();
  await expect(item(page, /^Instructions for agents/)).toContainText('Guidance for agents');
  expect((await engineCall<{ complete: boolean }>(page, 'guidance')).complete).toBe(true);
});

test('the old Folders address leads to Browse', async ({ page }) => {
  await seed(page);
  await clientGo(page, '/folders');
  await expect(page).toHaveURL(/\/browse$/);
  await expect(tree(page)).toBeVisible();
  // From a note's page: the folder's rename dialog, as before.
  await clientGo(page, '/note/memos/garden/Basil.md');
  await page.getByRole('link', { name: 'Rename folder' }).click();
  await expect(page.getByRole('dialog', { name: 'Rename this folder' })).toBeVisible();
  await expect(page.getByLabel(/New name for/)).toHaveValue('garden');
  await page.goto('/folders?folder=memos/kitchen');
  await expect(page.getByLabel(/New name for/)).toHaveValue('kitchen');
});

test('Browse stays fast with 5,000 notes', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'once is enough');
  test.setTimeout(240_000);
  await page.goto('/');
  await page.waitForFunction(() => 'somememos' in globalThis);
  // 5,000 invented notes in 50 folders, imported in one go.
  await page.evaluate(async () => {
    const w = globalThis as unknown as {
      somememos: { host: { importFiles(files: unknown[]): Promise<unknown> } };
    };
    const files = [];
    for (let f = 0; f < 50; f++) {
      for (let n = 0; n < 100; n++) {
        files.push({
          path: `memos/topic ${f}/note ${n}.md`,
          text: `# Note ${f}.${n}\n\nWords.\n`,
          mtime: 1_700_000_000,
        });
      }
    }
    await w.somememos.host.importFiles(files);
  });
  await page.reload();
  await page.waitForFunction(() => 'somememos' in globalThis);
  const tree5000 = await page.evaluate(async () => {
    const w = globalThis as unknown as {
      somememos: { host: { engine: { tree(): Promise<unknown> } } };
    };
    const t0 = performance.now();
    await w.somememos.host.engine.tree();
    return performance.now() - t0;
  });
  const t0 = Date.now();
  await clientGo(page, '/browse');
  await expect(item(page, /^memos Memos/)).toContainText('5,000 notes');
  const first = Date.now() - t0;
  // Open every folder: 5,000 rows, 50 folders.
  const t1 = Date.now();
  await item(page, /^memos Memos/).focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('*');
  await expect(tree(page).getByRole('treeitem')).toHaveCount(5051, { timeout: 30_000 });
  const all = Date.now() - t1;
  const t2 = Date.now();
  await page.getByLabel('Filter by name or title').fill('Note 7.42');
  await expect(page.getByTestId('browse-summary')).toHaveText('1 match');
  const filtered = Date.now() - t2;
  console.log(
    `5,000 notes: tree() ${Math.round(tree5000)} ms, Browse shown ${first} ms, ` +
      `all 50 folders opened ${all} ms, filter ${filtered} ms`,
  );
  expect(first).toBeLessThan(5_000);
});

test('"New note here" creates the note in that subfolder', async ({ page }, info) => {
  await seed(page);
  await openBrowse(page);
  const sheet = await actions(page, /^garden/);
  await sheet.getByRole('button', { name: 'New note here' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'New note' })).toBeVisible();
  const picker = page.getByTestId('folder-picker');
  await expect(picker.getByRole('radio', { name: /^garden/ })).toBeChecked();
  await expect(page.getByTestId('folder-gives')).toHaveText('A memo, named from its title.');
  // No kinds to choose from: what a note is comes from its folder.
  await expect(page.getByRole('radio', { name: /Blog post|Memo$/ })).toHaveCount(0);
  await page.getByLabel('Title').fill('Sweet peppers');
  await expect(page.getByTestId('new-path')).toHaveText('It will be memos/garden/sweet-peppers.md');
  await page.screenshot({ path: screenshotPath('new', info.project.name), fullPage: true });
  await page.getByRole('button', { name: 'Start writing' }).click();
  await expect(page.getByRole('heading', { name: /New note/ })).toContainText(
    'memos/garden/sweet-peppers.md',
  );
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByText('Created.')).toBeVisible();
  expect((await read(page, 'memos/garden/sweet-peppers.md')).text).toBe('# Sweet peppers\n\n');

  // A source says it can't be changed once saved.
  await clientGo(page, '/new');
  await expect(picker.getByRole('radio', { name: /^memos/ })).toBeChecked();
  await picker.getByRole('radio', { name: /^sources/ }).check();
  await expect(page.getByTestId('folder-gives')).toContainText('can’t be changed once it is saved');

  // "New folder here": the folder is made with its first note.
  await openBrowse(page);
  const kitchen = await actions(page, /^kitchen/);
  await kitchen.getByRole('button', { name: 'New folder here' }).click();
  const dialog = page.getByRole('dialog', { name: 'New folder' });
  await dialog.getByLabel(/Name of the new folder/).fill('preserves');
  await dialog.getByRole('button', { name: 'Next: its first note' }).click();
  await expect(picker.getByRole('radio', { name: /^preserves/ })).toBeChecked();
  await page.getByLabel('Title').fill('Plum jam');
  await expect(page.getByTestId('new-path')).toContainText(
    'memos/kitchen/preserves/plum-jam.md (its new folder is made with it)',
  );
  await page.getByRole('button', { name: 'Start writing' }).click();
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByText('Created.')).toBeVisible();
  expect((await read(page, 'memos/kitchen/preserves/plum-jam.md')).text).toBe('# Plum jam\n\n');
});

test('a dated folder gives today’s entry, one per day', async ({ page }) => {
  await seed(page);
  await clientGo(page, '/new?folder=diary');
  await expect(page.getByTestId('folder-gives')).toHaveText(
    'Today’s entry, named by its date: one entry per day.',
  );
  // No title is asked for.
  await expect(page.getByLabel('Title')).toHaveCount(0);
  const today = await engineCall<{ path: string }>(page, 'diaryPath');
  await expect(page.getByTestId('new-path')).toHaveText(`It will be ${today.path}`);
  await page.getByRole('button', { name: 'Start today’s entry' }).click();
  await expect(page.getByRole('heading', { name: /Editing/ })).toContainText(today.path);

  // It exists now: the same choice opens it.
  await clientGo(page, '/new?folder=diary/2026');
  await expect(page.getByTestId('folder-gives')).toContainText('already started');
  await page.getByRole('button', { name: 'Open today’s entry' }).click();
  await expect(page.getByRole('heading', { name: /Editing/ })).toContainText(today.path);
  const titles = await engineCall<{ path: string }[]>(page, 'noteTitles');
  expect(titles.filter((t) => t.path === today.path)).toHaveLength(1);
});

test('the bar has five entries, and the old list addresses pick a tab', async ({ page }, info) => {
  await seed(page);
  const bar = page.getByRole('navigation', { name: 'Main' });
  const entries = ['Search', 'Browse', 'Hot', 'New', 'More'];
  if (info.project.name === 'phone') {
    await expect(bar.getByRole('link').filter({ visible: true })).toHaveText(entries);
  } else {
    // The sidebar also lists Not written yet.
    await expect(bar.getByRole('link')).toHaveText([
      ...entries.slice(0, 3),
      'Not written yet',
      'New',
      'More',
    ]);
  }
  await nav(page, 'Browse');
  await expect(tree(page)).toBeVisible();
  await nav(page, 'Hot');
  const tabs = page.getByRole('navigation', { name: 'Activity lists' });
  await expect(tabs.getByRole('link')).toHaveText(['Hot', 'Trending', 'Neglected']);
  await expect(tabs.getByRole('link', { name: 'Hot' })).toHaveAttribute('aria-current', 'page');
  await activityTab(page, 'Trending');
  await expect(page).toHaveURL(/\/trending$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Trending' })).toBeVisible();
  await page.screenshot({ path: screenshotPath('hot-tabs', info.project.name) });
  for (const name of ['Neglected', 'Trending', 'Hot']) {
    await page.goto(`/${name.toLowerCase()}`);
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
    await expect(tabs.getByRole('link', { name })).toHaveAttribute('aria-current', 'page');
    await expect(bar.getByRole('link', { name: 'Hot' })).toHaveAttribute('aria-current', 'page');
  }
});
