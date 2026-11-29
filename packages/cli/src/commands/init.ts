// `somememos init [dir]`: make a directory a brain.

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { engine, markdown, storage } from '@somememos/core';
import {
  CommandError,
  GLOBAL_OPTIONS_HELP,
  emit,
  isBrainRoot,
  parseCommandArgs,
  withBrain,
} from '../brain/index.js';
import { EXIT_OK, UsageError } from '../context.js';
import { type IndexSummary, walkMarkdown } from '../indexer/index.js';
import { CONFIG_FILE, SIDECAR_DIR } from '../store/index.js';
import { formatIndexSummary } from './format.js';
import type { Command } from './types.js';

/** The `.gitignore` line that keeps the sidecar databases out of git. */
export const GITIGNORE_LINE = `${SIDECAR_DIR}/*.sqlite*`;

/** Folders a new, empty brain starts with (PLAN.md section 4, "Folder roles", "Guidance for agents"). */
export const DEFAULT_FOLDERS = [
  'memos',
  'diary',
  'sources',
  'blog',
  'preferences',
  'skills',
] as const;

/** The note a new, empty brain starts with: the owner's instructions for agents. */
export const AGENTS_FILE = 'AGENTS.md';

const ROLES_HINT =
  'No folder roles are declared, so every note is a memo. Before the first index, declare roles in ' +
  `${SIDECAR_DIR}/${CONFIG_FILE} if some folders hold diaries, sources or private notes, for example ` +
  '"roles": {"memo": ["memos/"], "dated": ["diary/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md"], ' +
  '"source": ["sources/"], "blog": ["blog/{YYYY}/{YYYY}-{MM}-{DD}-*.md", "blog/"], ' +
  '"excluded": ["private/"]}. Then run \'somememos index\'.';

const usage = `Usage: somememos init [dir]
       somememos init --guidance [--dry-run]

Make <dir> (default: --brain, else the working directory) a second brain:
write ${SIDECAR_DIR}/${CONFIG_FILE} with the default settings and a new client
id.

- In a directory with no markdown files, also create the folders memos/,
  diary/, sources/ and blog/, and the guidance for agents: ${AGENTS_FILE} (a
  short starter text to replace with your instructions), preferences/ and
  skills/. Declare them as the memo, dated, source, blog and guide roles,
  and take the baseline index (so every note written from now on is
  logged). Blog posts are scored like memos; a post named like
  blog/2026/2026-11-27-title.md takes its date from the path, and one is
  published only when its front matter says 'published: true'. Guide notes
  are searchable and their reads are logged, but they never appear in hot,
  trending or neglected.
- In a directory that already holds markdown files, create no folders and
  declare no roles (every note is a memo), and do not index yet: declare
  roles first, especially "excluded" for private folders, then run
  'somememos index'.
- If the directory is inside a git repository, add '${GITIGNORE_LINE}' to its
  .gitignore (the databases are local; the config can be committed).

Refuses (exit 1) if the directory is already a second brain, unless
--guidance is given.

Options:
  --guidance  In an existing second brain (local mode or a clone): add what
              it lacks of the guidance for agents: the guide role's patterns
              (${markdown.DEFAULT_GUIDE_PATTERNS.join(', ')}), ${AGENTS_FILE} and the folders preferences/
              and skills/. Nothing else changes; places that are excluded or
              claimed by another role are left alone and reported. In a second
              brain that declares no roles, "**" is declared as the memo
              pattern too, so every other note stays a memo.
  --dry-run   With --guidance: report what is missing, change nothing
  -m, --message <text>  With --guidance: the reason, for the change log

${GLOBAL_OPTIONS_HELP}

Examples:
  somememos init
  somememos init ~/brain
  somememos init --guidance --dry-run
  somememos init --guidance -m "add guidance for agents"
  somememos init --json
`;

/** True when `dir` or a folder above it holds `.git`. */
export function insideGitRepository(dir: string): boolean {
  let current = resolve(dir);
  for (;;) {
    if (existsSync(join(current, '.git'))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Ensures `<dir>/.gitignore` has `line`, creating or appending. Returns true
 * when it wrote the line, false when it was already there.
 */
export function ensureGitignoreLine(dir: string, line: string): boolean {
  const path = join(dir, '.gitignore');
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (text.split(/\r?\n/).some((l) => l.trim() === line)) return false;
  const sep = text === '' || text.endsWith('\n') ? '' : '\n';
  writeFileSync(path, `${text}${sep}${line}\n`, 'utf8');
  return true;
}

export interface InitRecord {
  root: string;
  config: string;
  clientId: string;
  roles: markdown.FolderRolesConfig;
  createdFolders: string[];
  /** Files written: \`AGENTS.md\` in a new, empty brain. */
  createdFiles: string[];
  gitignore: { path: string; added: boolean } | null;
  index: IndexSummary | null;
  hint: string | null;
}

function formatInit(r: InitRecord): string[] {
  const lines = [`initialized a brain in ${r.root}`, `  config: ${r.config}`];
  if (r.createdFolders.length > 0) {
    lines.push(`  created folders: ${r.createdFolders.map((f) => `${f}/`).join(', ')}`);
  }
  if (r.createdFiles.length > 0) lines.push(`  created: ${r.createdFiles.join(', ')}`);
  const declared = Object.entries(r.roles);
  lines.push(
    declared.length === 0
      ? '  roles: none declared (every note is a memo)'
      : `  roles: ${declared.map(([role, patterns]) => `${role} ${(patterns ?? []).join(' ')}`).join('; ')}`,
  );
  if (r.gitignore) {
    lines.push(
      r.gitignore.added
        ? `  added '${GITIGNORE_LINE}' to ${r.gitignore.path}`
        : `  ${r.gitignore.path} already ignores '${GITIGNORE_LINE}'`,
    );
  }
  if (r.index) lines.push(`  ${formatIndexSummary(r.index)}`);
  if (r.hint) lines.push(`hint: ${r.hint}`);
  return lines;
}

export const initCommand: Command = {
  name: 'init',
  summary: 'Make a directory a brain (writes .somememos/config.json)',
  usage,
  async run(args, ctx) {
    const { values, positionals, globals } = parseCommandArgs(
      args,
      {
        guidance: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        message: { type: 'string', short: 'm', multiple: true },
      },
      { allowPositionals: true },
    );
    if (globals.help) {
      ctx.stdout(usage);
      return EXIT_OK;
    }
    if (positionals.length > 1) throw new UsageError('expected at most one directory');
    if (values.guidance) {
      const message = (values.message ?? []).join('\n\n').trim() || null;
      return addGuidance(ctx, positionals[0] ?? globals.brain, globals, {
        dryRun: values['dry-run'] === true,
        message,
      });
    }
    if (values['dry-run'] || values.message) {
      throw new UsageError('--dry-run and --message go with --guidance');
    }
    const root = resolve(ctx.cwd, positionals[0] ?? globals.brain ?? '.');
    if (isBrainRoot(root)) {
      throw new CommandError(
        `${root} is already a brain (${SIDECAR_DIR}/${CONFIG_FILE} exists); nothing changed`,
      );
    }
    mkdirSync(root, { recursive: true });

    const hasMarkdown = walkMarkdown(root).length > 0;
    const clientId = randomUUID();
    const config = hasMarkdown
      ? storage.parseBrainConfig({ clientId })
      : storage.defaultBrainConfig(clientId);

    mkdirSync(join(root, SIDECAR_DIR), { recursive: true });
    const configFile = join(root, SIDECAR_DIR, CONFIG_FILE);
    try {
      writeFileSync(configFile, storage.serializeBrainConfig(config), { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new CommandError(`${root} is already a brain; nothing changed`);
      }
      throw error;
    }

    const createdFolders: string[] = [];
    const createdFiles: string[] = [];
    if (!hasMarkdown) {
      for (const folder of DEFAULT_FOLDERS) {
        if (!existsSync(join(root, folder))) {
          mkdirSync(join(root, folder));
          createdFolders.push(folder);
        }
      }
      // Taken into the baseline below: part of the layout, not an edit.
      writeFileSync(join(root, AGENTS_FILE), engine.AGENTS_STARTER_TEXT, { flag: 'wx' });
      createdFiles.push(AGENTS_FILE);
    }

    let gitignore: InitRecord['gitignore'] = null;
    if (insideGitRepository(root)) {
      gitignore = {
        path: join(root, '.gitignore'),
        added: ensureGitignoreLine(root, GITIGNORE_LINE),
      };
    }

    let index: IndexSummary | null = null;
    if (!hasMarkdown && !globals.noIndex) {
      index = await withBrain(ctx, { brain: root, remind: false }, async (brain) => {
        // The guidance folders as objects too (AGENTS.md is already a note), so
        // the second brain reports nothing missing.
        await brain.engine.createGuidance();
        return brain.index;
      });
    }

    const record: InitRecord = {
      root,
      config: configFile,
      clientId,
      roles: config.roles,
      createdFolders,
      createdFiles,
      gitignore,
      index,
      hint: hasMarkdown ? ROLES_HINT : null,
    };
    emit(ctx, globals.json, record, formatInit);
    return EXIT_OK;
  },
};

export interface GuidanceRecord {
  root: string;
  dryRun: boolean;
  status: engine.GuidanceStatus;
  addedPatterns: readonly string[];
  addedMemoPattern: string | null;
  created: readonly string[];
  change: engine.GuidanceResult['change'];
  /** Missing places that are already on disk (a file the roles give no role yet): taken in, not created. */
  onDisk: string[];
}

function formatGuidance(r: GuidanceRecord): string[] {
  const lines: string[] = [];
  const place = (p: engine.GuidancePlace) => (p.object === 'folder' ? `${p.path}/` : p.path);
  if (r.dryRun) {
    if (r.status.complete) lines.push('nothing missing: the guidance for agents is in place');
    if (r.status.missingPatterns.length > 0) {
      lines.push(`would add guide patterns: ${r.status.missingPatterns.join(' ')}`);
    }
    const missing = r.status.places.filter((p) => p.state === 'missing');
    const create = missing.filter((p) => !r.onDisk.includes(p.path)).map(place);
    const takeIn = missing.filter((p) => r.onDisk.includes(p.path)).map(place);
    if (create.length > 0) lines.push(`would create: ${create.join(', ')}`);
    if (takeIn.length > 0) lines.push(`would take in what is already there: ${takeIn.join(', ')}`);
  } else {
    if (r.addedPatterns.length === 0 && r.created.length === 0) {
      lines.push('nothing missing: the guidance for agents is in place');
    }
    if (r.addedPatterns.length > 0) {
      lines.push(
        `added guide patterns to ${SIDECAR_DIR}/${CONFIG_FILE}: ${r.addedPatterns.join(' ')}`,
      );
    }
    if (r.addedMemoPattern !== null) {
      lines.push(`  and the memo pattern ${r.addedMemoPattern}, so every other note stays a memo`);
    }
    if (r.created.length > 0) {
      const byPath = new Map(r.status.places.map((p) => [p.path, p]));
      lines.push(
        `created: ${r.created.map((c) => (byPath.get(c) ? place(byPath.get(c) as engine.GuidancePlace) : c)).join(', ')}`,
      );
    }
  }
  for (const p of r.status.places.filter((x) => x.state === 'blocked')) {
    lines.push(
      `left alone: ${place(p)} (${p.role === 'excluded' ? 'excluded' : `its role is ${p.role ?? 'none'}`})`,
    );
  }
  return lines;
}

/** `init --guidance`: what an existing brain lacks of the guidance places, added unless `dryRun`. */
async function addGuidance(
  ctx: Parameters<Command['run']>[1],
  brain: string | undefined,
  globals: { json: boolean; noIndex: boolean },
  options: { dryRun: boolean; message: string | null },
): Promise<number> {
  return withBrain(
    ctx,
    {
      ...(brain !== undefined ? { brain: resolve(ctx.cwd, brain) } : {}),
      noIndex: globals.noIndex,
    },
    async (b) => {
      let record: GuidanceRecord;
      if (options.dryRun) {
        const status = await b.engine.guidance();
        record = {
          root: b.root,
          dryRun: true,
          onDisk: status.places
            .filter((p) => p.state === 'missing' && existsSync(join(b.root, p.path)))
            .map((p) => p.path),
          status,
          addedPatterns: [],
          addedMemoPattern: null,
          created: [],
          change: null,
        };
      } else {
        const made = await b.engine.createGuidance(
          options.message !== null ? { message: options.message } : {},
        );
        // The engine made the folders as objects; make them on disk too.
        for (const path of made.created) {
          const place = made.status.places.find((p) => p.path === path);
          if (place?.object === 'folder') mkdirSync(join(b.root, path), { recursive: true });
        }
        record = {
          root: b.root,
          dryRun: false,
          onDisk: [],
          status: made.status,
          addedPatterns: made.addedPatterns,
          addedMemoPattern: made.addedMemoPattern,
          created: made.created,
          change: made.change,
        };
      }
      emit(ctx, globals.json, record, formatGuidance);
      return EXIT_OK;
    },
  );
}
