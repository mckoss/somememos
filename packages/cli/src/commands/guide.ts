// `somememos guide`: what an agent reads at the start of a session (PLAN.md
// section 4, "Guidance for agents"): the owner's instructions in full, then
// the preferences and skills, one line each. One engine call
// (`Engine.guide`) in local and remote mode. Reading the instructions logs a
// read, as `somememos read` does; the lists log nothing.

import type { engine } from '@somememos/core';
import {
  GLOBAL_OPTIONS_HELP,
  brainOptions,
  emit,
  parseCommandArgs,
  withSession,
} from '../brain/index.js';
import { EXIT_OK } from '../context.js';
import type { Command } from './types.js';

const usage = `Usage: somememos guide [--no-record]

Print the guidance for agents this second brain holds. Run it at the start
of every session, before anything else:

- the instructions (AGENTS.md at the root): the owner's standing
  instructions, printed in full;
- the preferences (preferences/, one note per tool or topic) and the skills
  (skills/, one folder each with a SKILL.md), each as a name and one line,
  with the command that reads one ('somememos read <path>').

A note's line is its front matter's description (or summary), else the first
sentence of its first paragraph. Read a preference or skill in full when its
line says it applies to the work at hand.

Reading the instructions logs a read event for that note, as 'somememos
read' does; listing the preferences and skills logs nothing. Guide notes
never appear in hot, trending or neglected. Excluded notes are never shown.
A second brain with no guidance is a normal state: guide says so and exits
0; 'somememos init --guidance' adds the places (AGENTS.md, preferences/,
skills/).

Options:
  --no-record  Print the guidance without logging a read

${GLOBAL_OPTIONS_HELP}

Output: the instructions under a heading, then a table of preferences and
one of skills (name, one line), each followed by the command to read one;
a place that is missing or empty is one line saying so. "text not on this
device": its name came through sync but its text did not (a note over 2 MB
stays on the device that has it). With --json: {namesRevision,
instructions: {id, path, title, text, absent, hash, recorded} | null,
preferences: [{id, path, title, description, absent?}], skills: [{id, path,
title, description, absent?, name, folder, files}], looseSkillFiles,
status}, where status is {patterns, missingPatterns, places: [{path, object,
state, id, role}], complete} (see 'somememos init --guidance --dry-run').

Examples:
  somememos guide
  somememos guide --no-record
  somememos guide --json
`;

const NAME_WIDTH = 32;

/** Rows of `name  line`, the names padded to one column. */
function table(rows: readonly (readonly [string, string])[]): string[] {
  const width = Math.min(NAME_WIDTH, Math.max(...rows.map(([n]) => n.length)));
  return rows.map(([name, line]) => `  ${name.padEnd(width)}  ${line}`.trimEnd());
}

/** A heading line with a rule under it. */
function heading(text: string): string[] {
  return [text, '-'.repeat(text.length)];
}

const lineOf = (e: engine.GuideEntry): string =>
  e.absent ? '(text not on this device)' : (e.description ?? '(no description)');

/** One line for a place with nothing to list: missing, blocked, or empty. */
function emptyPlace(status: engine.GuidanceStatus, path: string, what: string): string {
  const place = status.places.find((p) => p.path === path);
  if (place?.state === 'missing') return `No ${what}: there is no ${path}/ folder.`;
  if (place?.state === 'blocked') {
    return `No ${what}: ${path}/ cannot hold guidance here (it is excluded, or another role claims it).`;
  }
  if (status.missingPatterns.includes(`${path}/`)) {
    return `No ${what}: ${path}/ is not in the guide role.`;
  }
  return `No ${what} yet: ${path}/ is empty.`;
}

/** The guide as lines for people (and agents) to read. */
export function formatGuide(view: engine.GuideView, remote: boolean): string[] {
  const lines: string[] = [];
  const status = view.status;
  const agents = status.places.find((p) => p.object === 'note')?.path ?? 'AGENTS.md';

  const ins = view.instructions;
  if (ins === null) {
    const place = status.places.find((p) => p.object === 'note');
    lines.push(
      place?.state === 'blocked'
        ? `No instructions: ${agents} cannot hold guidance here (it is excluded, or another role claims it).`
        : place?.state === 'present'
          ? `No instructions: ${agents} is not in the guide role.`
          : `No instructions: there is no ${agents}.`,
    );
  } else if (ins.absent || ins.text === null) {
    lines.push(
      ...heading(`Instructions: ${ins.path}`),
      `The text of ${ins.path} is not on this device: its name came through sync but its text has not (a note over 2 MB stays on the device that has it, or the text has not arrived yet: sync again).`,
    );
  } else {
    lines.push(...heading(`Instructions: ${ins.path}`), '', ins.text.replace(/\s+$/, ''));
  }
  lines.push('');

  if (view.preferences.length === 0) {
    lines.push(emptyPlace(status, 'preferences', 'preferences'));
  } else {
    lines.push(...heading(`Preferences: ${view.preferences.length}`), '');
    lines.push(
      ...table(
        view.preferences.map((p) => [
          p.path.replace(/^preferences\//, '').replace(/\.md$/i, ''),
          lineOf(p),
        ]),
      ),
    );
    lines.push('', 'Read one: somememos read preferences/<name>.md');
  }
  lines.push('');

  if (view.skills.length === 0) {
    lines.push(emptyPlace(status, 'skills', 'skills'));
  } else {
    lines.push(...heading(`Skills: ${view.skills.length}`), '');
    const rows = table(view.skills.map((s) => [s.name, lineOf(s)]));
    view.skills.forEach((s, i) => {
      lines.push(rows[i] as string);
      for (const f of s.files) lines.push(`      also: ${f}`);
    });
    lines.push('', 'Read one: somememos read skills/<name>/SKILL.md');
  }
  if (view.looseSkillFiles.length > 0) {
    lines.push(
      '',
      `Not part of a skill (a skill is a folder in skills/ with a SKILL.md): ${view.looseSkillFiles.join(', ')}`,
    );
  }

  if (!status.complete) {
    lines.push(
      '',
      remote
        ? 'To add the places for guidance (AGENTS.md, preferences/, skills/), run somememos init --guidance in an offline copy (somememos clone), or add them in the web app.'
        : 'To add the places for guidance (AGENTS.md, preferences/, skills/), run: somememos init --guidance',
    );
  }
  return lines;
}

export const guideCommand: Command = {
  name: 'guide',
  summary: 'Print the guidance for agents: instructions, preferences, skills (run it first)',
  usage,
  async run(args, ctx) {
    const { values, globals } = parseCommandArgs(args, {
      'no-record': { type: 'boolean' },
    });
    if (globals.help) {
      ctx.stdout(usage);
      return EXIT_OK;
    }
    const record = !(values['no-record'] ?? false);
    return withSession(ctx, brainOptions(globals), async (session) => {
      const view = await session.engine.guide({ record });
      emit(ctx, globals.json, view, (v) => formatGuide(v, session.mode === 'remote'));
      return EXIT_OK;
    });
  },
};
