// Link objects in a plain folder (PLAN.md section 4, "Links: a second name
// for a note"): each link is a relative symbolic link to its note's file,
// kept correct when either end moves. Where the file system cannot make a
// symbolic link, the link is a copy of the note's file kept in step: an edit
// to the note is copied to it, and an edit made to the copy (while the note
// was unchanged) is copied back to the note, where the index pass finds it.
//
// What this folder holds for each link is recorded in durable meta
// (`cli.linkFiles`), so a link that moved or was deleted has its old file
// removed, and only files somememos made are ever removed. A symbolic link
// named `*.md` that somememos did not make and that points at a note becomes
// a link object, as `import-git` does (a link made by hand with `ln -s`).

import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, posix } from 'node:path';
import { type engine, markdown, type storage } from '@somememos/core';
import { existsAny, insideBrain, walkSymlinks } from '../indexer/index.js';

/** Durable meta key: link id → what this folder holds for it. */
export const META_LINK_FILES = 'cli.linkFiles';

/** What the folder holds at a link's path. */
export interface LinkFile {
  readonly path: string;
  readonly kind: 'symlink' | 'copy';
  /** For a copy: the hash of the text both files had when last in step. */
  readonly hash?: string;
}

export interface LinkFilesReport {
  /** Links whose file was made or remade (moved, retargeted). */
  readonly made: string[];
  /** Old link files removed (the link moved or was deleted). */
  readonly removed: string[];
  /** Links kept as copies because symbolic links could not be made here. */
  readonly copies: string[];
  /** Copies brought in step with their note, either way. */
  readonly copied: string[];
  /** Symbolic links made by hand that became link objects. */
  readonly adopted: string[];
  /** Problems, one line each, for the person. */
  readonly warnings: string[];
}

export interface LinkFilesOptions {
  /** The brain's root directory. */
  readonly root: string;
  /** The engine whose links these are (`links`, and `createLink` to adopt hand-made symbolic links). */
  readonly engine: Pick<engine.Engine, 'links' | 'createLink' | 'noteTitles'>;
  /** Durable meta (`Stores.meta`). */
  readonly meta: storage.MetaStore;
  /** False to make copies instead of symbolic links. Default true. */
  readonly symlinks?: boolean;
  /** Adopt hand-made symbolic links as link objects. Default true. */
  readonly adopt?: boolean;
}

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

async function readRecorded(meta: storage.MetaStore): Promise<Record<string, LinkFile>> {
  const text = await meta.get(META_LINK_FILES);
  if (text === undefined) return {};
  try {
    const value = JSON.parse(text) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out: Record<string, LinkFile> = {};
    for (const [id, v] of Object.entries(value as Record<string, unknown>)) {
      const r = v as Partial<LinkFile>;
      if (typeof r.path === 'string' && (r.kind === 'symlink' || r.kind === 'copy')) {
        out[id] = {
          path: r.path,
          kind: r.kind,
          ...(typeof r.hash === 'string' ? { hash: r.hash } : {}),
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function lstatOf(full: string) {
  try {
    return lstatSync(full);
  } catch {
    return undefined;
  }
}

function readText(full: string): string | undefined {
  try {
    return readFileSync(full, 'utf8');
  } catch {
    return undefined;
  }
}

/** The relative target a symbolic link at `linkPath` needs to reach `notePath` (both brain-relative). */
export function relativeTarget(linkPath: string, notePath: string): string {
  return posix.relative(posix.dirname(linkPath), notePath);
}

/** True when an error means "this file system cannot make a symbolic link here". */
function cannotSymlink(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'EACCES';
}

/**
 * Brings the folder's link files in step with the engine's links (see the
 * top of this file). Never removes a file somememos did not make, and never
 * overwrites an edit: a copy edited while its note also changed is left as
 * it is, with a warning.
 */
export async function reconcileLinkFiles(options: LinkFilesOptions): Promise<LinkFilesReport> {
  const { root, meta } = options;
  const report: LinkFilesReport = {
    made: [],
    removed: [],
    copies: [],
    copied: [],
    adopted: [],
    warnings: [],
  };
  const before = await meta.get(META_LINK_FILES);
  const recorded = await readRecorded(meta);
  let links = await options.engine.links();

  // Hand-made symbolic links to notes become link objects.
  if (options.adopt !== false) {
    const known = new Set(links.map((l) => l.path));
    for (const r of Object.values(recorded)) known.add(r.path);
    const notePaths = new Set((await options.engine.noteTitles()).map((n) => n.path));
    for (const s of walkSymlinks(root)) {
      if (known.has(s.path) || s.target.startsWith('/')) continue;
      const target = markdown.normalizePath(posix.join(posix.dirname(s.path), s.target));
      if (target === null || target === '' || !notePaths.has(target)) continue;
      try {
        const made = await options.engine.createLink(target, s.path, { message: null });
        recorded[made.link.id] = { path: s.path, kind: 'symlink' };
        report.adopted.push(s.path);
      } catch (error) {
        report.warnings.push(
          `the symbolic link ${s.path} could not become a link to ${target}: ${(error as Error).message}`,
        );
      }
    }
    if (report.adopted.length > 0) links = await options.engine.links();
  }

  const byId = new Map(links.map((l) => [l.id, l] as const));

  // Old files: a link that moved, was retargeted (the copy changes) or deleted.
  for (const [id, rec] of Object.entries(recorded)) {
    const link = byId.get(id);
    if (link && link.path === rec.path) continue;
    const full = insideBrain(root, rec.path);
    const st = lstatOf(full);
    if (rec.kind === 'symlink') {
      if (st?.isSymbolicLink()) {
        rmSync(full);
        report.removed.push(rec.path);
      }
    } else if (st?.isFile()) {
      const text = readText(full);
      if (text !== undefined && sha(text) === rec.hash) {
        rmSync(full);
        report.removed.push(rec.path);
      } else {
        report.warnings.push(
          `${rec.path} was a copy kept for a link and has edits of its own; it is left where it is, so merge it into its note by hand`,
        );
      }
    }
    delete recorded[id];
  }

  const useSymlinks = options.symlinks !== false;
  for (const link of links) {
    const rec = recorded[link.id];
    const full = insideBrain(root, link.path);
    if (link.broken || link.targetPath === null) continue; // a symbolic link now dangles; a copy stays
    const targetFull = insideBrain(root, link.targetPath);
    const rel = relativeTarget(link.path, link.targetPath);
    const st = lstatOf(full);

    if (rec?.kind === 'copy' && st?.isFile()) {
      const copy = readText(full) ?? '';
      const note = readText(targetFull);
      if (note === undefined) continue; // the note's file is missing: reported as such
      const copyHash = sha(copy);
      const noteHash = sha(note);
      if (copyHash === noteHash) {
        if (rec.hash !== copyHash) recorded[link.id] = { ...rec, hash: copyHash };
        continue;
      }
      if (copyHash !== rec.hash && noteHash === rec.hash) {
        writeFileSync(targetFull, copy, 'utf8'); // an edit made through the copy
        recorded[link.id] = { ...rec, hash: copyHash };
        report.copied.push(link.path);
      } else if (copyHash === rec.hash) {
        writeFileSync(full, note, 'utf8');
        recorded[link.id] = { ...rec, hash: noteHash };
        report.copied.push(link.path);
      } else {
        report.warnings.push(
          `${link.path} (a copy kept for a link to ${link.targetPath}) and its note were both edited; merge them by hand into ${link.targetPath}`,
        );
      }
      continue;
    }

    if (st?.isSymbolicLink()) {
      let current: string | null = null;
      try {
        current = readlinkSync(full);
      } catch {
        // gone meanwhile
      }
      if (current === rel) {
        if (!rec) recorded[link.id] = { path: link.path, kind: 'symlink' };
        continue;
      }
      if (rec?.kind !== 'symlink' && current !== null) {
        report.warnings.push(
          `${link.path} is a symbolic link somememos did not make; it is left as it is, though the link it names leads to ${link.targetPath}`,
        );
        continue;
      }
      rmSync(full);
    } else if (st) {
      report.warnings.push(
        `a file is in the way of the link ${link.path} (to ${link.targetPath}); move it away so somememos can make the link`,
      );
      continue;
    } else if (existsAny(full)) {
      continue;
    }

    mkdirSync(dirname(full), { recursive: true });
    let made = false;
    if (useSymlinks) {
      try {
        symlinkSync(rel, full);
        made = true;
        recorded[link.id] = { path: link.path, kind: 'symlink' };
      } catch (error) {
        if (!cannotSymlink(error)) throw error;
      }
    }
    if (!made) {
      const note = readText(targetFull);
      if (note === undefined) continue;
      writeFileSync(full, note, 'utf8');
      recorded[link.id] = { path: link.path, kind: 'copy', hash: sha(note) };
      report.copies.push(link.path);
    }
    report.made.push(link.path);
  }

  const after = JSON.stringify(recorded);
  if (Object.keys(recorded).length === 0) {
    if (before !== undefined) await meta.delete(META_LINK_FILES);
  } else if (after !== before) await meta.set(META_LINK_FILES, after);
  return report;
}
