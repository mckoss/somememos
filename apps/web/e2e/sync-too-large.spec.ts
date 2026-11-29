// A note too large to sync (over 2 MB), between two devices through the real
// server (playwright.sync.config.ts): the device that has it says so, and
// the other knows it by name only, never as an empty note it could edit.
// Invented content only; the large note is generated filler.

import { expect, test } from '@playwright/test';
import {
  clientGo,
  engineCall,
  expectSynced,
  skipWithoutServer,
  syncCall,
  twoDevices,
} from './sync-fixtures.ts';

skipWithoutServer();

const BIG = `# Enormous\n\nbasalt ${'z '.repeat(1_050_000)}\n`;

test('a note too large to sync stays on its device, and the other device never edits it', async ({
  browser,
  page,
}, info) => {
  const { a, b } = await twoDevices(browser, page, info, 'too-large');
  await engineCall(a, 'saveNote', 'memos/enormous.md', BIG, { message: 'ingest a big note' });
  await syncCall(a, 'syncNow');

  // The device that has it: something to look at, not an error; sync goes on.
  const indicator = a.getByTestId('sync-indicator');
  await expect(indicator).toHaveAttribute('data-state', 'notice');
  await expect(indicator).toHaveAttribute('title', /too large to sync/);
  await clientGo(a, '/more#sync');
  const tooLarge = a.getByTestId('sync-too-large');
  await expect(tooLarge).toContainText('too large to sync');
  await expect(tooLarge).toContainText('memos/enormous.md');
  await expect(tooLarge).toContainText('2.1 MB');
  const view = await syncCall<{ pending: { notes: number }; problem: unknown }>(a, 'status');
  expect(view.pending.notes).toBe(0);
  expect(view.problem).toBeNull();

  // The other device: the name only, said plainly.
  await syncCall(b.page, 'syncNow');
  await expectSynced(b.page);
  await clientGo(b.page, '/note/memos/enormous.md');
  const absent = b.page.getByTestId('note-absent');
  await expect(absent).toContainText('isn’t on this device');
  await expect(absent).toContainText('over 2 MB');
  await expect(b.page.getByText('This note is empty.')).toHaveCount(0);
  await expect(b.page.getByText('No note here yet')).toHaveCount(0);
  await expect(b.page.getByRole('link', { name: 'Edit' })).toHaveCount(0);
  await expect(b.page.getByRole('link', { name: 'Write it' })).toHaveCount(0);

  // The editor does not offer to edit it, and the engine refuses a save.
  await clientGo(b.page, '/edit/memos/enormous.md');
  await expect(b.page.getByRole('alert')).toContainText('isn’t on this device');
  await expect(b.page.getByText('Editing memos/enormous.md')).toHaveCount(0);
  const refused = await b.page.evaluate(async () => {
    const w = globalThis as unknown as {
      somememos: { host: { engine: { saveNote(p: string, t: string): Promise<unknown> } } };
    };
    try {
      await w.somememos.host.engine.saveNote('memos/enormous.md', '# Enormous\n\nmine\n');
      return null;
    } catch (error) {
      return (error as { code?: string }).code ?? String(error);
    }
  });
  expect(refused).toBe('text-absent');

  // Browse marks it.
  await clientGo(b.page, '/browse?folder=memos');
  await expect(b.page.getByTestId('absent-tag')).toContainText('Not on this device');
  await b.context.close();
});
