// Keeping the editor's text byte for byte. CodeMirror splits a document into
// lines on any of \r\n, \r and \n and joins them back with one separator, which
// would silently rewrite line endings. Choosing the separator from the text
// avoids that: a note that uses CRLF throughout keeps CRLF (and new lines get
// CRLF too); anything else uses \n, and a stray \r stays in the text as an
// ordinary character instead of being turned into a line break.

import { EditorState, type Extension } from '@codemirror/state';

/** The line separator that reproduces `text` exactly. */
export function lineSeparatorFor(text: string): '\n' | '\r\n' {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  if (crlf === 0) return '\n';
  const lf = (text.match(/\n/g) ?? []).length;
  const cr = (text.match(/\r/g) ?? []).length;
  return crlf === lf && crlf === cr ? '\r\n' : '\n';
}

/** The CodeMirror facet that keeps `text`'s line endings. */
export function lineSeparatorExtension(text: string): Extension {
  return EditorState.lineSeparator.of(lineSeparatorFor(text));
}

/** An editor state for `text` whose `stateText` is `text` exactly. */
export function exactState(text: string, extensions: Extension[] = []): EditorState {
  return EditorState.create({
    doc: text,
    extensions: [lineSeparatorExtension(text), ...extensions],
  });
}

/** The editor's text exactly, joined with the state's own line separator (`doc.toString()` always uses \n). */
export function stateText(state: EditorState): string {
  return state.sliceDoc();
}

/** One replacement in the editor's text: `[from, to)` becomes `insert`. */
export interface TextChange {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

const WIKI_LINK = /!?\[\[([^[\]\n]*)\]\]/g;

/**
 * The smallest changes that turn `before` into `after`, for text that came
 * back from a save with its links respelled (a link typed `[[topic]]` reads
 * back as the note's current name, `[[Topic]]`; PLAN.md section 4). When the
 * two differ only inside `[[…]]` links, each changed link is its own change,
 * so the cursor and the selection keep their place everywhere else, and in a
 * link that did not change. Otherwise one change covers everything between
 * the common start and end. Empty when they are equal.
 */
export function respellChanges(before: string, after: string): TextChange[] {
  if (before === after) return [];
  const spans = (text: string) => [...text.matchAll(WIKI_LINK)];
  const a = spans(before);
  const b = spans(after);
  if (a.length === b.length && a.length > 0) {
    const changes: TextChange[] = [];
    let ok = true;
    let lastA = 0;
    let lastB = 0;
    for (let i = 0; i < a.length && ok; i++) {
      const x = a[i] as RegExpMatchArray;
      const y = b[i] as RegExpMatchArray;
      const xs = x.index ?? 0;
      const ys = y.index ?? 0;
      // The text between links must be the same.
      if (before.slice(lastA, xs) !== after.slice(lastB, ys)) ok = false;
      else if (x[0] !== y[0]) changes.push({ from: xs, to: xs + x[0].length, insert: y[0] });
      lastA = xs + x[0].length;
      lastB = ys + y[0].length;
    }
    if (ok && before.slice(lastA) === after.slice(lastB)) return changes;
  }
  let start = 0;
  const max = Math.min(before.length, after.length);
  while (start < max && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  let end = 0;
  while (
    end < max - start &&
    before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)
  ) {
    end++;
  }
  return [{ from: start, to: before.length - end, insert: after.slice(start, after.length - end) }];
}
