// A note's summary line, derived on read and never stored: a simple
// `description:` (or `summary:`) in its front matter, else the plain text of
// its first paragraph. A public blog post's summary (the server's blog) and
// a guide note's one-line description (`Engine.guide`) both come from here.
// Never anything inside an HTML comment. Isomorphic.

import type { ScannedLine } from './blocks.js';
import { scanBlocks } from './blocks.js';
import { stripHtmlComments, stripInlineMarkdown } from './inline.js';

const SIMPLE_KEY = (key: string) => new RegExp(`^${key}[ \\t]*:[ \\t]*(.*)$`);

/**
 * A simple one-line scalar from front matter (`description: …`): the first
 * of `keys` present with a plain or quoted one-line value, or null. Not a
 * YAML parser: a block scalar, a list or a map is no value here.
 */
export function frontMatterScalar(raw: string, keys: readonly string[]): string | null {
  for (const key of keys) {
    const re = SIMPLE_KEY(key);
    for (const line of raw.split('\n')) {
      const m = re.exec(line);
      if (!m) continue;
      let v = (m[1] ?? '').trim();
      const quoted = /^(["'])(.*)\1$/.exec(v);
      if (quoted) v = quoted[2] as string;
      else v = v.replace(/(^|[ \t])#.*$/, '').trim();
      if (v !== '' && !/^[|>[{&*!%@`]/.test(v)) return v;
    }
  }
  return null;
}

/**
 * The plain text of the first paragraph at or after line `from` of a block
 * scan (HTML comments, and list items, quotes, tables and images before it,
 * left out), or null when there is none. Not shortened.
 */
export function firstParagraph(lines: readonly ScannedLine[], from: number): string | null {
  const para: string[] = [];
  // HTML comments are private remarks: never part of a summary.
  let open = false;
  for (let i = from; i < lines.length; i++) {
    const line = lines[i] as ScannedLine;
    if (open || line.kind === 'text') {
      const stripped = stripHtmlComments(line.text, open);
      open = stripped.open;
      if (line.kind !== 'text') continue;
      const text = stripped.text.trim();
      if (text === '') {
        if (para.length > 0 && !open) break;
        continue;
      }
      if (/^\s*(?:[-*+>]|\d+[.)]|\||!\[)/.test(text) && para.length === 0) continue;
      para.push(text);
    } else if (para.length > 0) break;
  }
  const text = stripInlineMarkdown(para.join(' '));
  return text === '' ? null : text;
}

/** `text` cut to at most `max` characters on a word boundary, ending in `…` when cut. */
export function cutAtWord(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : text;
}

/**
 * The first sentence of plain text: up to the first `.`, `!` or `?` (with
 * any closing quotes or brackets) that is followed by a space and a capital
 * letter, a digit or an opening quote or bracket; else all of it.
 */
export function firstSentence(text: string): string {
  const m = /[.!?…][)\]"'’”]*(?=\s+[\p{Lu}\p{N}("'‘“[])/u.exec(text);
  return m ? text.slice(0, m.index + m[0].length) : text;
}

/** The longest description `noteDescription` returns, in characters. */
export const DESCRIPTION_MAX = 200;

/**
 * A note's one-line description: its front matter's `description` (or
 * `summary`), else its first paragraph's first sentence; whitespace
 * collapsed and cut to `DESCRIPTION_MAX` on a word boundary. Null when the
 * note has neither.
 */
export function noteDescription(text: string): string | null {
  const scan = scanBlocks(text);
  const declared = scan.frontMatter
    ? frontMatterScalar(scan.frontMatter.raw, ['description', 'summary'])
    : null;
  const paragraph = declared === null ? firstParagraph(scan.lines, scan.bodyStart) : null;
  const line = (declared ?? (paragraph === null ? '' : firstSentence(paragraph)))
    .replace(/\s+/g, ' ')
    .trim();
  return line === '' ? null : cutAtWord(line, DESCRIPTION_MAX);
}
