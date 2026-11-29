// `somememos tree` in local mode, through `run`. Remote mode prints the same
// (../remote/remote.test.ts). All content is invented.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeContext, tempDir, writeNote, writeTestConfig } from '../brain/testing.js';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, run } from '../index.js';

const NOW = 1_760_000_000;
const ROLES = {
  memo: ['memos/'],
  dated: ['diary/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md'],
  source: ['sources/'],
  excluded: ['private/'],
};

let tmp: ReturnType<typeof tempDir>;
let dir: string;
beforeEach(() => {
  tmp = tempDir('somememos-tree-');
  dir = tmp.dir;
});
afterEach(() => tmp.remove());

async function cli(args: string[], cwd = dir) {
  const io = fakeContext({ cwd, env: {}, now: NOW });
  const code = await run(args, io.ctx);
  return { code, stdout: io.stdout(), stderr: io.stderr() };
}
async function ok(args: string[], cwd = dir) {
  const r = await cli(args, cwd);
  expect(r.code, `${args.join(' ')}: ${r.stderr}`).toBe(EXIT_OK);
  return r.stdout;
}

describe('tree', () => {
  beforeEach(async () => {
    writeTestConfig(dir, { roles: ROLES });
    writeNote(dir, 'memos/garden/basil.md', '# Sweet basil\n', NOW - 500);
    writeNote(dir, 'memos/garden/beds/raised.md', '# raised\n', NOW - 500);
    writeNote(dir, 'memos/kettle.md', '# Kettle\n', NOW - 500);
    writeNote(dir, 'sources/almanac.md', '# Almanac\n', NOW - 500);
    writeNote(dir, 'diary/2025/10/2025-10-09.md', '# 2025-10-09\n', NOW - 500);
    writeNote(dir, 'private/hidden-otter.md', '# Otter\n', NOW - 500);
    writeNote(dir, 'notes/loose.md', '# Loose\n', NOW - 500);
    await ok(['index']);
    await ok(['ln', 'memos/kettle.md', 'memos/teapot.md']);
  });

  it('prints the outline with roles, counts and second names, never an excluded folder', async () => {
    const out = await ok(['tree']);
    expect(out).toBe(
      [
        'second brain  5 notes',
        '  diary/  dated  1 note',
        '    2025/  dated  1 note',
        '      10/  dated  1 note',
        '        2025-10-09.md',
        '  memos/  memo  3 notes (1 here)',
        '    garden/  memo  2 notes (1 here)',
        '      beds/  memo  1 note',
        '        raised.md',
        '      basil.md  Sweet basil',
        '    kettle.md',
        '    teapot.md -> memos/kettle.md  (second name)',
        '  sources/  source  1 note',
        '    almanac.md',
        '',
      ].join('\n'),
    );
    expect(out).not.toMatch(/private|otter|loose/i);
  });

  it('starts at a folder, limits the depth, shows folders only, and hides empty folders', async () => {
    expect(await ok(['tree', 'memos', '--depth', '1'])).toBe(
      [
        'memos/  memo  3 notes (1 here)',
        '  garden/  memo  2 notes (1 here)',
        '  kettle.md',
        '  teapot.md -> memos/kettle.md  (second name)',
        '',
      ].join('\n'),
    );
    // A folder typed relative to the working directory.
    expect(await ok(['tree', '.', '--folders'], join(dir, 'memos'))).toBe(
      [
        'memos/  memo  3 notes (1 here)',
        '  garden/  memo  2 notes (1 here)',
        '    beds/  memo  1 note',
        '',
      ].join('\n'),
    );
    await ok(['mv', 'memos/garden/beds/raised.md', 'memos/raised.md']);
    expect(await ok(['tree', 'memos/garden'])).not.toContain('beds/');
    expect(await ok(['tree', 'memos/garden', '--empty'])).toContain('  beds/  memo  0 notes');
    const view = JSON.parse(await ok(['tree', 'memos/garden', '--json']));
    expect(view.root.entries.map((e: { path: string }) => e.path)).toEqual([
      'memos/garden/beds',
      'memos/garden/basil.md',
    ]);
    expect(Number.isSafeInteger(view.namesRevision)).toBe(true);
  });

  it('refuses an excluded or unknown folder, and a bad depth', async () => {
    const excluded = await cli(['tree', 'private']);
    expect(excluded.code).toBe(EXIT_FAILURE);
    expect(excluded.stderr).toContain('excluded');
    expect((await cli(['tree', 'memos/nowhere'])).code).toBe(EXIT_FAILURE);
    expect((await cli(['tree', '--depth', '-1'])).code).toBe(EXIT_USAGE);
    expect((await cli(['tree', 'a', 'b'])).code).toBe(EXIT_USAGE);
    mkdirSync(join(dir, 'empty-dir'));
    expect((await cli(['tree', 'empty-dir'])).code).toBe(EXIT_FAILURE);
  });
});
