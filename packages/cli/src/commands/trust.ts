// `somememos trust [folder]`, `--list`, `--remove [folder]`: the folders
// whose remote settings this user approved on this machine (client security
// review, findings 1 and 2; ../remote/trust.ts). A working folder or an
// offline copy names a server, a brain and maybe a token file; somememos
// uses them only for a folder on this list. `connect`, `clone` and
// `sync --server` add the folder they set up; `trust` adds one set up
// elsewhere (an earlier somememos, another tool), after showing what it
// asks for.

import { resolve } from 'node:path';
import {
  CommandError,
  GLOBAL_OPTIONS_HELP,
  emit,
  locateBrain,
  parseCommandArgs,
  printJson,
  printLines,
} from '../brain/index.js';
import type { Context } from '../context.js';
import { EXIT_OK, UsageError, clockOf } from '../context.js';
import { cloneAsk, readCloneRemote, workingFolderOrigin } from '../remote/config.js';
import {
  type FolderAsk,
  type TrustEntry,
  addTrust,
  folderKey,
  removeTrust,
  trustDifferences,
  trustEntry,
  trustPath,
  trustedFolders,
} from '../remote/trust.js';
import type { Command } from './types.js';

const usage = `Usage: somememos trust [folder]
       somememos trust --list
       somememos trust --remove [folder]

A working folder (somememos connect) or an offline copy (somememos clone)
names a server, a brain and maybe a token file in its .somememos folder.
Anyone can prepare such a folder (a cloned repository, an unpacked archive)
naming their own server, so somememos uses a folder's server only for a
folder this user set up or approved on this machine: connect, clone and
sync --server remember the folder they set up, and every other command that
would contact a server or read a token refuses in a folder that is not on
the list, or whose server, brain or token file changed, and says so.

'somememos trust' shows what the folder (default: the one you are in) asks
for and adds it to the list, so its commands work. Run it once for each
folder set up with somememos 0.8.0 or earlier, or by another tool; only for a folder
whose server you know: from then on this machine's token for that server
(SOMEMEMOS_TOKEN, the folder's token file or 'somememos login') is sent to
it. On a server with sign-in the folder is also pinned to the account of
its first token: a token of another account is refused for it.

Options:
  --list    List the trusted folders
  --remove  Forget a folder (default: the one you are in); its commands then
            refuse until it is trusted again

The list is trusted-folders.json in this user's configuration folder
($SOMEMEMOS_CONFIG_DIR, else $XDG_CONFIG_HOME/somememos, else
~/.config/somememos), readable by this user only.

${GLOBAL_OPTIONS_HELP}

Output: what the folder asks for and that it is trusted. With --json:
{folder, kind, server, brainId, tokenFile, account, already}; --list:
{folders: [...]} (the same fields, and addedAt and by); --remove: {folder,
removed}.

Examples:
  somememos trust
  somememos trust ~/garden
  somememos trust --list
`;

/** What the folder at or above `dir` (or exactly `explicit`) asks for. */
function folderAsk(ctx: Context, explicit: string | undefined): { root: string; ask: FolderAsk } {
  let location;
  try {
    location = locateBrain(ctx, explicit);
  } catch (error) {
    throw new CommandError(
      `there is no working folder or offline copy ${explicit === undefined ? `at or above ${resolve(ctx.cwd)}` : `at ${resolve(ctx.cwd, explicit)}`} to trust (${(error as Error).message})`,
    );
  }
  if (location.mode === 'remote') {
    if (!location.connected) {
      throw new CommandError(
        `no folder here names a server: remote mode is set by SOMEMEMOS_SERVER and SOMEMEMOS_BRAIN_ID in the environment, which needs no trust`,
      );
    }
    const origin = workingFolderOrigin(location.root, location.target);
    if (origin.kind !== 'folder') throw new Error('unreachable');
    return { root: location.root, ask: origin.ask };
  }
  const remote = readCloneRemote(location.root);
  if (!remote) {
    throw new CommandError(
      `${location.root} is a local brain with no server, so there is nothing to trust; local commands work there as they are`,
    );
  }
  return { root: location.root, ask: cloneAsk(remote) };
}

const KIND = { working: 'working folder', clone: 'offline copy' } as const;

function entryLines(e: TrustEntry): string[] {
  return [
    `${e.folder}`,
    `  ${KIND[e.kind]} of brain ${e.brainId} on ${e.server}${e.tokenFile ? `, token file ${e.tokenFile}` : ''}${e.account ? `, account ${e.account.email}` : ''}`,
  ];
}

const record = (e: TrustEntry) => ({
  folder: e.folder,
  kind: e.kind,
  server: e.server,
  brainId: e.brainId,
  tokenFile: e.tokenFile,
  account: e.account,
  addedAt: e.addedAt,
  by: e.by,
});

export const trustCommand: Command = {
  name: 'trust',
  summary: 'Approve the server a working folder or offline copy names (or --list, --remove)',
  usage,
  async run(args, ctx) {
    const { values, positionals, globals } = parseCommandArgs(
      args,
      { list: { type: 'boolean' }, remove: { type: 'boolean' } },
      { allowPositionals: true },
    );
    if (globals.help) {
      ctx.stdout(usage);
      return EXIT_OK;
    }
    if (positionals.length > 1) throw new UsageError('give at most one folder');
    if (values.list && values.remove) throw new UsageError('give --list or --remove, not both');
    const explicit = positionals[0] ?? globals.brain;

    if (values.list) {
      if (positionals.length > 0) throw new UsageError('--list takes no folder');
      const folders = Object.values(trustedFolders(ctx.env)).sort((a, b) =>
        a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0,
      );
      if (globals.json) printJson(ctx, { folders: folders.map(record) });
      else if (folders.length === 0) printLines(ctx, `no trusted folders (${trustPath(ctx.env)})`);
      else printLines(ctx, folders.flatMap(entryLines));
      return EXIT_OK;
    }

    if (values.remove) {
      // A folder that is gone can still be forgotten by its path.
      let dir: string;
      if (explicit !== undefined) dir = resolve(ctx.cwd, explicit);
      else {
        try {
          dir = folderAsk(ctx, undefined).root;
        } catch {
          dir = resolve(ctx.cwd);
        }
      }
      const removed = removeTrust(ctx.env, dir);
      emit(ctx, globals.json, { folder: folderKey(dir), removed: removed !== null }, (r) =>
        r.removed
          ? `forgot ${r.folder}: commands there refuse to contact its server until you run somememos trust again`
          : `${r.folder} was not on the list; nothing changed`,
      );
      return EXIT_OK;
    }

    const { root, ask } = folderAsk(ctx, explicit);
    const before = trustEntry(ctx.env, root);
    const already = before !== null && trustDifferences(before, ask).length === 0;
    const entry = already ? before : addTrust(ctx.env, root, ask, 'trust', clockOf(ctx)());
    emit(ctx, globals.json, { ...record(entry), already }, () => [
      `${root} is a${ask.kind === 'clone' ? 'n' : ''} ${KIND[ask.kind]} that asks for:`,
      `  server:     ${ask.server}`,
      `  brain:      ${ask.brainId}`,
      `  token file: ${ask.tokenFile ?? 'none (SOMEMEMOS_TOKEN, or the token somememos login stored for that server)'}`,
      ...(entry.account ? [`  account:    ${entry.account.email} (pinned)`] : []),
      already
        ? 'it was already trusted on this machine; nothing changed'
        : before
          ? `trusted with these new settings (before: ${trustDifferences(before, ask).join('; ')}); commands here now send this machine's token for ${ask.server} to it`
          : `trusted: commands here now send this machine's token for ${ask.server} to it; 'somememos trust --remove' undoes this`,
    ]);
    return EXIT_OK;
  },
};
