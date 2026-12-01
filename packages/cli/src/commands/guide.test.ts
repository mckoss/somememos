// `somememos guide` in local mode, through `run`. Remote mode prints the same
// (../remote/remote.test.ts). All content is invented.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeContext, tempDir, writeNote, writeTestConfig } from '../brain/testing.js';
import { EXIT_OK, EXIT_USAGE, run } from '../index.js';

const NOW = 1_760_000_000;
const ROLES = {
  memo: ['memos/'],
  source: ['sources/'],
  guide: ['AGENTS.md', 'preferences/', 'skills/'],
  excluded: ['private/', 'preferences/private/'],
};

let tmp: ReturnType<typeof tempDir>;
let dir: string;
beforeEach(() => {
  tmp = tempDir('somememos-guide-');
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
const reads = async () =>
  JSON.parse(await ok(['status', '--json'])).events as Record<string, number> | number;

describe('guide', () => {
  it('prints the instructions, then the preferences and skills, one line each', async () => {
    writeTestConfig(dir, { roles: ROLES });
    writeNote(dir, 'memos/kiln.md', '# Kiln\n\nGlaze notes.\n', NOW - 500);
    writeNote(
      dir,
      'AGENTS.md',
      '# Instructions\n\nCheck [[memos/kiln]] before firing.\n\x1b[31mred\n',
      NOW - 500,
    );
    writeNote(
      dir,
      'preferences/commit-messages.md',
      '---\ndescription: Short subject, then why.\n---\n\nThe body is never listed.\n',
      NOW - 500,
    );
    writeNote(dir, 'preferences/editor/tabs.md', '# Tabs\n\nTwo spaces. Never tabs.\n', NOW - 500);
    writeNote(dir, 'preferences/private/otter.md', '# Otter\n\nHidden words.\n', NOW - 500);
    writeNote(
      dir,
      'skills/release/SKILL.md',
      '---\nname: release\ndescription: Cut a release and tag it.\n---\n\n# Release\n',
      NOW - 500,
    );
    writeNote(dir, 'skills/release/checklist.md', '# Checklist\n', NOW - 500);
    await ok(['index']);

    const before = await reads();
    const out = await ok(['guide']);
    expect(out).toBe(
      [
        'Instructions: AGENTS.md',
        '-----------------------',
        '',
        '# Instructions',
        '',
        'Check [[kiln]] before firing.',
        // Terminal-safe: a control character is shown, not acted on.
        '\\u{1b}[31mred',
        '',
        'Preferences: 2',
        '--------------',
        '',
        '  commit-messages  Short subject, then why.',
        '  editor/tabs      Two spaces.',
        '',
        'Read one: somememos read preferences/<name>.md',
        '',
        'Skills: 1',
        '---------',
        '',
        '  release  Cut a release and tag it.',
        '      also: skills/release/checklist.md',
        '',
        'Read one: somememos read skills/<name>/SKILL.md',
        '',
      ].join('\n'),
    );
    expect(out).not.toMatch(/otter|hidden|never listed/i);
    // One read logged, for the instructions; --no-record logs none.
    const after = await reads();
    expect(after).not.toEqual(before);
    await ok(['guide', '--no-record']);
    expect(await reads()).toEqual(after);

    const view = JSON.parse(await ok(['guide', '--json', '--no-record']));
    expect(view.instructions).toMatchObject({ path: 'AGENTS.md', recorded: false });
    expect(view.preferences.map((p: { path: string }) => p.path)).toEqual([
      'preferences/commit-messages.md',
      'preferences/editor/tabs.md',
    ]);
    expect(view.skills[0]).toMatchObject({
      name: 'release',
      files: ['skills/release/checklist.md'],
    });
    expect((await cli(['guide', 'extra'])).code).toBe(EXIT_USAGE);
  });

  it('says what is missing and how to add it, and exits 0', async () => {
    writeTestConfig(dir, { roles: { memo: ['memos/'] } });
    writeNote(dir, 'memos/kiln.md', '# Kiln\n', NOW - 500);
    await ok(['index']);
    expect(await ok(['guide'])).toBe(
      [
        'No instructions: there is no AGENTS.md.',
        '',
        'No preferences: there is no preferences/ folder.',
        '',
        'No skills: there is no skills/ folder.',
        '',
        'To add the places for guidance (AGENTS.md, preferences/, skills/), run: somememos init --guidance',
        '',
      ].join('\n'),
    );
    await ok(['init', '--guidance']);
    const out = await ok(['guide']);
    expect(out).toContain('Instructions: AGENTS.md');
    expect(out).toContain('No preferences yet: preferences/ is empty.');
    expect(out).toContain('No skills yet: skills/ is empty.');
    expect(out).not.toContain('init --guidance');
  });
});
