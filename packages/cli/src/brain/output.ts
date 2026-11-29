// Printing: plain text by default, one JSON record with `--json`, warnings and
// errors on stderr. Commands never write to process.stdout directly.

import type { Context } from '../context.js';

/**
 * A runtime failure the user can act on. `run` prints its message as one line
 * on stderr and exits 1, with no stack trace.
 */
export class CommandError extends Error {
  override name = 'CommandError';
}

/**
 * Characters a terminal could act on, or that change how a line reads
 * (client security review, finding 4): C0 controls, DEL, C1 controls, line
 * and paragraph separators, and format characters (`\p{Cf}`: bidi overrides
 * and isolates, zero-width characters, the byte-order mark). Newline and tab
 * are left alone where a multi-line text is printed (`terminalSafe`) and
 * escaped in a single field (`terminalField`).
 */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu;
// eslint-disable-next-line no-control-regex -- as above
const UNSAFE_FIELD = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;

function escapeUnsafe(text: string, pattern: RegExp): string {
  return text.replace(pattern, (ch, offset: number, whole: string) => {
    // A zero-width joiner inside an emoji sequence (woman, ZWJ, laptop) is part of the picture.
    if (ch === '\u200d') {
      const prev = whole.slice(0, offset).match(/(\p{Extended_Pictographic})\ufe0f?$/u);
      const next = whole.codePointAt(offset + 1);
      if (prev && next !== undefined && PICTOGRAPH.test(String.fromCodePoint(next))) return ch;
    }
    // Nothing else in \p{Cf} is shown as it is.
    return `\\u{${(ch.codePointAt(0) as number).toString(16)}}`;
  });
}

/**
 * Text for people's terminals: every control and format character shown
 * visibly (`\u{1b}`, `\u{202e}`), newlines and tabs kept. Applied to every
 * line printed for people (`printLines`, `warn`, errors), so text from a
 * server or from note metadata cannot move the cursor, recolour the screen,
 * or reorder what a line says. `--json` output and a note's own text
 * (`read`, `export`) are printed as they are.
 */
export function terminalSafe(text: string): string {
  return escapeUnsafe(text, UNSAFE);
}

/** `terminalSafe` for one field of a line: newlines and tabs are escaped too. */
export function terminalField(text: string): string {
  return escapeUnsafe(text, UNSAFE_FIELD);
}

/** Writes lines of plain text to stdout, each ending in a newline (made terminal-safe). */
export function printLines(ctx: Context, lines: string | readonly string[]): void {
  const list = typeof lines === 'string' ? [lines] : lines;
  if (list.length > 0) ctx.stdout(`${terminalSafe(list.join('\n'))}\n`);
}

/** Writes one line to stderr, terminal-safe: `somememos: <text>` unless `prefix` says otherwise. */
export function printError(ctx: Context, text: string, prefix = 'somememos'): void {
  ctx.stderr(`${prefix}: ${terminalField(text)}\n`);
}

/** Writes one JSON record to stdout (two-space indent, trailing newline). */
export function printJson(ctx: Context, value: unknown): void {
  ctx.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Prints `record` as JSON when `json` is set, else the plain text `text`
 * returns. The usual last step of a command:
 *
 * ```ts
 * emit(ctx, globals.json, record, () => [`${record.count} notes`]);
 * ```
 */
export function emit<T>(
  ctx: Context,
  json: boolean,
  record: T,
  text: (record: T) => string | readonly string[],
): void {
  if (json) printJson(ctx, record);
  else printLines(ctx, text(record));
}

/** Writes `somememos: warning: <message>` to stderr. */
export function warn(ctx: Context, message: string): void {
  ctx.stderr(`somememos: warning: ${terminalField(oneLine(message))}\n`);
}

/** Collapses a message to one line (multi-line errors such as ConfigError). */
export function oneLine(message: string): string {
  return message
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join(' ');
}

/** `1 note`, `2 notes`. */
export function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}
