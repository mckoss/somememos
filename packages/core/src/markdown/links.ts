// Finds `[[wiki-links]]` and `![[embeds]]` outside code.

import { scanBlocks, type BlockScan } from './blocks.js';
import { sectionsFromScan, type Section } from './chunker.js';
import { maskCodeSpans, splitWikiLink, wikiLinkTargetRange, type WikiLinkParts } from './inline.js';

export interface WikiLink {
  /** The link target as written, trimmed (`folder/Note`, `Note.md`, `../x`). */
  target: string;
  /** The part after `#`, if any (a heading, or `^block` id). */
  heading?: string;
  /** The part after `|`, if any. */
  alias?: string;
  /** True for `![[...]]`. */
  embed: boolean;
  /** 1-based line the link starts on. */
  line: number;
  /** Index into the note's sections of the section holding the link. */
  section: number;
}

/** A wiki-link with the place of its target in the source text. */
export interface WikiLinkSpan {
  /** The link target as written, trimmed. */
  target: string;
  /** The part after `#`, if any. */
  heading?: string;
  /** The part after `|`, if any. */
  alias?: string;
  /** True for `![[...]]`. */
  embed: boolean;
  /** 1-based line the link is on. */
  line: number;
  /**
   * Offsets (UTF-16 code units) into the text given to `wikiLinkSpans` of the
   * trimmed target: `text.slice(targetStart, targetEnd) === target`.
   */
  targetStart: number;
  targetEnd: number;
}

const LINK = /(!?)\[\[([^[\]\n]*)\]\]/g;

interface RawLink {
  parts: WikiLinkParts;
  embed: boolean;
  /** 0-based index into the scan's lines. */
  lineIndex: number;
  /** Offset of the inside of `[[...]]` within its line. */
  innerColumn: number;
  inner: string;
}

/** Every link outside code, in document order. */
function* rawLinks(scan: BlockScan): Generator<RawLink> {
  const { lines } = scan;
  // Code spans may span the lines of one paragraph, so mask each run of text
  // lines together. A heading is a block of its own.
  let i = scan.bodyStart;
  while (i < lines.length) {
    const kind = lines[i]?.kind;
    if (kind !== 'text' && kind !== 'heading') {
      i++;
      continue;
    }
    let end = i + 1;
    if (kind === 'text') while (end < lines.length && lines[end]?.kind === 'text') end++;
    const block = lines
      .slice(i, end)
      .map((l) => l.text)
      .join('\n');
    const masked = maskCodeSpans(block);

    let lineIndex = i;
    let lineStart = 0;
    let lastOffset = 0;
    for (const m of masked.matchAll(LINK)) {
      let offset = m.index;
      let embed = m[1] === '!';
      // A backslash before `[[` (or before `!`) escapes the link (or the embed).
      if (embed && isEscaped(masked, offset)) {
        embed = false;
        offset += 1;
      } else if (!embed && isEscaped(masked, offset)) {
        continue;
      }
      // A match that overlaps a code span is not a link.
      if (block.slice(m.index, m.index + m[0].length) !== m[0]) continue;
      const inner = m[2] as string;
      const parts = splitWikiLink(inner);
      if (parts.target === '') continue;
      for (let k = lastOffset; k < offset; k++) {
        if (masked[k] === '\n') {
          lineIndex++;
          lineStart = k + 1;
        }
      }
      lastOffset = offset;
      const innerOffset = m.index + (m[1] as string).length + 2;
      yield { parts, embed, lineIndex, innerColumn: innerOffset - lineStart, inner };
    }
    i = end;
  }
}

/** Links from an existing block scan and its sections. */
export function linksFromScan(scan: BlockScan, sections: readonly Section[]): WikiLink[] {
  const links: WikiLink[] = [];
  let sectionIdx = 0;
  for (const raw of rawLinks(scan)) {
    const line = raw.lineIndex + 1;
    while (
      sectionIdx + 1 < sections.length &&
      (sections[sectionIdx + 1] as Section).startLine <= line
    ) {
      sectionIdx++;
    }
    const { parts } = raw;
    const link: WikiLink = { target: parts.target, embed: raw.embed, line, section: sectionIdx };
    if (parts.heading !== undefined) link.heading = parts.heading;
    if (parts.alias !== undefined) link.alias = parts.alias;
    links.push(link);
  }
  return links;
}

function isEscaped(text: string, i: number): boolean {
  let n = 0;
  for (let j = i - 1; j >= 0 && text[j] === '\\'; j--) n++;
  return n % 2 === 1;
}

/** Finds every wiki-link and embed in a note, in document order. */
export function parseLinks(text: string): WikiLink[] {
  const scan = scanBlocks(text);
  return linksFromScan(scan, sectionsFromScan(scan));
}

/**
 * Offsets into `text` of the start of each line, matching `splitLines`: line
 * endings are `\r\n`, `\r` or `\n`, and a leading byte order mark is skipped.
 */
function lineStarts(text: string): number[] {
  const first = text.startsWith('\uFEFF') ? 1 : 0;
  const starts = [first];
  for (let i = first; i < text.length; i++) {
    const c = text[i];
    if (c === '\r') {
      if (text[i + 1] === '\n') i++;
      starts.push(i + 1);
    } else if (c === '\n') starts.push(i + 1);
  }
  return starts;
}

/**
 * The links `parseLinks` finds, in the same order, with the offsets of each
 * target in `text`, so that a caller can rewrite targets and leave every other
 * character as it was.
 */
export function wikiLinkSpans(text: string): WikiLinkSpan[] {
  const scan = scanBlocks(text);
  const starts = lineStarts(text);
  const spans: WikiLinkSpan[] = [];
  for (const raw of rawLinks(scan)) {
    const [from, to] = wikiLinkTargetRange(raw.inner);
    const base = (starts[raw.lineIndex] as number) + raw.innerColumn;
    const span: WikiLinkSpan = {
      target: raw.parts.target,
      embed: raw.embed,
      line: raw.lineIndex + 1,
      targetStart: base + from,
      targetEnd: base + to,
    };
    if (raw.parts.heading !== undefined) span.heading = raw.parts.heading;
    if (raw.parts.alias !== undefined) span.alias = raw.parts.alias;
    spans.push(span);
  }
  return spans;
}
