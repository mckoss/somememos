// `somememos export` and `somememos import-log`: the event log and change
// records as JSON lines (PLAN.md section 4, "Export format"; IMPLEMENTATION.md
// task 1.17). The markdown plus this file rebuilds the whole sidecar.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { engine } from '@somememos/core';
import {
  CommandError,
  GLOBAL_OPTIONS_HELP,
  brainOptions,
  emit,
  parseCommandArgs,
  plural,
  withBrain,
} from '../brain/index.js';
import { EXIT_OK, UsageError } from '../context.js';
import { refuseSourceCheckout } from './privacy.js';
import type { Command } from './types.js';

const exportUsage = `Usage: somememos export [--output <file>]

Write the event log as JSON lines (format 2): a header line, the name
records (every create, rename, move and delete of a note, folder or link,
in the order they apply), then the read, edit and mention events and the
change records in time order. That is the brain's original data, from which
the name table, scores and the index can always be rebuilt. Events and
change records name notes by their permanent ids; the name records say
which path each id had when. Load it into another brain with 'somememos
import-log'.

The export is private: it holds note names and change messages. It is
written to standard output unless --output is given, and export refuses to
write a file inside a somememos source checkout.

Options:
  -o, --output <file>  Write to this file (relative to the working directory)
                       instead of standard output

${GLOBAL_OPTIONS_HELP}

Output: the JSON lines: first {"type":"format","version":2,"namesRevision"},
then {"type":"name","id","record","time","client","mutation"},
{"type":"log","id","kind","item","time","client"} and {"type":"change","id",
"time","client","message","op","notes","conflictOf"}. With --output, one
line saying what was written; with --output and --json, {output, records,
names, log, changes}. (--json without --output changes nothing:
the export is JSON already.)

Examples:
  somememos export > ~/backup/events.jsonl
  somememos export --output ~/backup/events.jsonl
`;

const importUsage = `Usage: somememos import-log <file>

Load an export (from 'somememos export') into this brain's event log: each
name record, event and change record whose id the log already has is
skipped, so importing the same file twice adds nothing. Then fold the new
events into scores. Nothing here is a new event: the records keep their
original ids, times and clients.

Both formats are accepted. A version 1 export (from somememos 0.6 or
earlier, keyed by path, with rename records) is converted first: every path
gets an id, following its renames, and an item that ends at a path this
brain already has joins that note.

${GLOBAL_OPTIONS_HELP}

Output: one line of counts. With --json: {log: {appended, duplicates},
names: {appended, duplicates}, changes: {appended, duplicates}, folded:
{events}, converted: null | {notes, placed, unplaced, folders, renames, ...}}.

Examples:
  somememos import-log ~/backup/events.jsonl
  somememos import-log events.jsonl --brain ~/new-brain --json
`;

export interface ExportRecordSummary {
  output: string;
  records: number;
  names: number;
  log: number;
  changes: number;
}

export const exportCommand: Command = {
  name: 'export',
  summary: 'Write the event log and change records as JSON lines',
  usage: exportUsage,
  async run(args, ctx) {
    const { values, globals } = parseCommandArgs(args, {
      output: { type: 'string', short: 'o' },
    });
    if (globals.help) {
      ctx.stdout(exportUsage);
      return EXIT_OK;
    }
    const output = values.output === undefined ? undefined : resolve(ctx.cwd, values.output);
    if (output !== undefined) refuseSourceCheckout(output, 'an event log export');
    return withBrain(ctx, brainOptions(globals, { remind: false }), async (brain) => {
      const text = await brain.engine.exportLog();
      if (output === undefined) {
        ctx.stdout(text);
        return EXIT_OK;
      }
      writeFileSync(output, text, 'utf8');
      const lines = text === '' ? [] : text.trimEnd().split('\n');
      const changes = lines.filter((l) => l.startsWith('{"type":"change"')).length;
      const names = lines.filter((l) => l.startsWith('{"type":"name"')).length;
      const header = lines.filter((l) => l.startsWith('{"type":"format"')).length;
      const summary: ExportRecordSummary = {
        output,
        records: lines.length,
        names,
        log: lines.length - changes - names - header,
        changes,
      };
      emit(ctx, globals.json, summary, (s) => [
        `wrote ${plural(s.records, 'record')} (${plural(s.names, 'name record')}, ${plural(s.log, 'event')}, ${plural(s.changes, 'change record')}) to ${s.output}`,
      ]);
      return EXIT_OK;
    });
  },
};

export const importLogCommand: Command = {
  name: 'import-log',
  summary: 'Load an export into the event log (skips ids already present)',
  usage: importUsage,
  async run(args, ctx) {
    const { positionals, globals } = parseCommandArgs(args, {}, { allowPositionals: true });
    if (globals.help) {
      ctx.stdout(importUsage);
      return EXIT_OK;
    }
    if (positionals.length !== 1) throw new UsageError('give exactly one export file');
    const file = resolve(ctx.cwd, positionals[0] as string);
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      throw new CommandError(
        `cannot read ${file}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
      );
    }
    return withBrain(ctx, brainOptions(globals), async (brain) => {
      const result: engine.ImportResult = await brain.engine.importLog(text);
      emit(ctx, globals.json, result, (r) => [
        ...(r.converted
          ? [
              `converted a version 1 export: ${plural(r.converted.notes, 'note')}, ${plural(r.converted.folders, 'folder')}, ${plural(r.converted.renames.applied, 'rename')} replayed`,
            ]
          : []),
        `imported ${plural(r.names.appended, 'name record')}, ${plural(r.log.appended, 'event')} and ${plural(r.changes.appended, 'change record')}; skipped ${r.names.duplicates + r.log.duplicates + r.changes.duplicates} already present; folded ${plural(r.folded.events, 'event')}`,
      ]);
      return EXIT_OK;
    });
  },
};
