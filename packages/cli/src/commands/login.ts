// `somememos login [server]` and `somememos logout [server]`: this machine's
// client token for a server with sign-in (PLAN.md section 8, "Sign-in and
// client tokens"; docs/server.md, "The device flow, for `somememos login`").
//
// login asks the server for a code, shows the owner the short code and the
// address to open, and polls until the owner approves or refuses. The device
// code is a secret held in memory only; the token the server hands out is
// written to the user's credentials file (owner-only, ../remote/credentials.ts)
// and never printed. logout forgets it here; only the owner can revoke it.

import { hostname } from 'node:os';
import process from 'node:process';
import {
  CommandError,
  GLOBAL_OPTIONS_HELP,
  locateBrain,
  parseCommandArgs,
  printError,
  printLines,
  terminalField,
  warn,
} from '../brain/index.js';
import { type Context, EXIT_FAILURE, EXIT_OK, UsageError, clockOf, sleepOf } from '../context.js';
import { localDate } from '../remote/auth.js';
import { RemoteError, createRemoteClient } from '../remote/client.js';
import {
  ENV,
  checkServerTransport,
  cloneAsk,
  insecureAllowed,
  normalizeServerUrl,
  readCloneRemote,
  workingFolderOrigin,
} from '../remote/config.js';
import { requireTrusted } from '../remote/trust.js';
import {
  type LoginAccount,
  credentialsPath,
  removeLogin,
  saveLogin,
} from '../remote/credentials.js';
import type { Command } from './types.js';

/** The exit code after Ctrl-C (128 + SIGINT). */
export const EXIT_INTERRUPTED = 130;

const loginUsage = `Usage: somememos login [server-url] [--allow-insecure]

Ask the owner of a somememos server with sign-in for a token for this
machine. login shows a short code and an address; the owner opens the
address in a browser where they are signed in, checks that the code and this
machine's name match, names the client (for example "Hermes on the Mac
mini"), chooses how long the token lasts (30, 90 or 365 days) and approves.
login then stores the token in this user's credentials file, readable by
this user only ($SOMEMEMOS_CONFIG_DIR, else $XDG_CONFIG_HOME/somememos,
else ~/.config/somememos: credentials.json), and every command that talks to
that server sends it. Nothing is pasted, and the token is never printed.

<server-url> defaults to ${ENV.server}, else the server of the working
folder or offline copy you are in, if that folder was set up on this
machine (somememos connect or clone) or approved with 'somememos trust'.
login says which server it asks and where that came from. It refuses an
answer whose approval address is not on that same server. The machine
names itself by its host name; the owner sees that name marked unverified.

A token expires (the owner chose when). In its last 14 days every command
warns once; the owner renews it on the Clients page, since no client can
extend itself. Once it has expired or was revoked, commands say so: run
'somememos login' again, and the owner approves it again.

A server without sign-in (single-user mode) uses one access token instead:
set ${ENV.token} to it (see 'somememos help setup').

Options:
  --allow-insecure     Allow a plain http:// server on another host (trusted
                       networks only: the token travels unencrypted)

${GLOBAL_OPTIONS_HELP}

Output: the code and the address to open, then who approved it and when the
token expires. Ctrl-C stops waiting; nothing is stored. With --json: one JSON
object per line: {status: "waiting", server, userCode, verificationUri,
verificationUriComplete, expiresIn, machine}, then {status: "approved",
server, account: {id, email, name}, client: {id, name, expiresAt},
credentials} or {status: "refused"|"expired"|"invalid"|"cancelled", server}.
The token is never in the output.

Examples:
  somememos login https://brain.example.com
  SOMEMEMOS_SERVER=https://brain.example.com somememos login --json
`;

const logoutUsage = `Usage: somememos logout [server-url]

Forget the token 'somememos login' stored on this machine for a server
(default: ${ENV.server}, else the server of the working folder or offline
copy you are in). The server still accepts the token until it expires: to
stop it now, the brain's owner revokes the client on the Clients page. A
client cannot revoke or extend itself.

${GLOBAL_OPTIONS_HELP}

Output: what was removed. With --json: {server, removed, client: {id, name,
expiresAt} | null, credentials}.

Examples:
  somememos logout https://brain.example.com
`;

/** The server a command is about, and where that came from (for people to check). */
interface ServerChoice {
  readonly server: string;
  readonly from: string;
}

/**
 * The server a command names, or the one this environment or folder uses.
 * A folder's server counts only for a folder on this user's trusted list
 * (client security review, finding 3: a prepared folder could name a server
 * that relays the login to the real one and keeps the token).
 */
function serverArgument(
  ctx: Context,
  positionals: string[],
  brain: string | undefined,
): ServerChoice {
  if (positionals.length > 1) throw new UsageError('give at most one server URL');
  if (positionals[0]) {
    return { server: normalizeServerUrl(positionals[0]), from: 'given on the command line' };
  }
  const fromEnv = ctx.env[ENV.server];
  if (fromEnv) return { server: normalizeServerUrl(fromEnv), from: `from ${ENV.server}` };
  let location: ReturnType<typeof locateBrain> | null = null;
  try {
    location = locateBrain(ctx, brain);
  } catch {
    // no brain here: fall through
  }
  if (location?.mode === 'remote' && location.connected) {
    const origin = workingFolderOrigin(location.root, location.target);
    if (origin.kind === 'folder') requireTrusted(ctx.env, location.root, origin.ask);
    return {
      server: location.target.server,
      from: `the server of the working folder ${location.root}`,
    };
  }
  if (location?.mode === 'local') {
    const remote = readCloneRemote(location.root);
    if (remote) {
      requireTrusted(ctx.env, location.root, cloneAsk(remote));
      return { server: remote.server, from: `the server of the offline copy ${location.root}` };
    }
  }
  throw new UsageError(
    `give the server's URL (somememos login https://brain.example.com), or set ${ENV.server}`,
  );
}

/**
 * Whether an approval address the server gave is on the server asked: the
 * same origin (scheme, host and port), so a server that relays the login to
 * another cannot send the owner to approve it there.
 */
export function onServer(address: string, server: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  return (
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.username === '' &&
    url.password === '' &&
    url.origin === new URL(server).origin
  );
}

/** `DeviceStart` (docs/server.md, "JSON routes"). */
interface DeviceStart {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete: string;
  readonly expiresIn: number;
  readonly interval: number;
}

interface DeviceToken {
  readonly token: string;
  readonly client: { id: string; name: string; expiresAt: number | null };
  readonly account: LoginAccount;
}

function isDeviceStart(v: unknown): v is DeviceStart {
  const o = v as Partial<DeviceStart> | null;
  return (
    !!o &&
    typeof o.deviceCode === 'string' &&
    o.deviceCode !== '' &&
    typeof o.userCode === 'string' &&
    typeof o.verificationUri === 'string' &&
    typeof o.verificationUriComplete === 'string' &&
    typeof o.expiresIn === 'number' &&
    typeof o.interval === 'number'
  );
}

function isDeviceToken(v: unknown): v is DeviceToken {
  const o = v as Partial<DeviceToken> | null;
  return (
    !!o &&
    typeof o.token === 'string' &&
    o.token !== '' &&
    !/\s/.test(o.token) &&
    !!o.client &&
    typeof o.client.id === 'string' &&
    typeof o.client.name === 'string' &&
    (o.client.expiresAt === null || typeof o.client.expiresAt === 'number') &&
    !!o.account &&
    typeof o.account.id === 'string' &&
    typeof o.account.email === 'string'
  );
}

/** What the machine calls itself: its host name, at most 100 characters (the server's limit). */
export function machineName(): string {
  let name: string;
  try {
    name = hostname();
  } catch {
    name = '';
  }
  return (name.trim() || 'unknown machine').slice(0, 100);
}

/** The message for a server that has no sign-in. */
function singleUserMessage(host: string): string {
  return `${host} runs in single-user mode: it has no sign-in, and every client uses its one access token (the server's ${ENV.token}). To use it from this machine, set ${ENV.token} here to that token (in a cloud session, in its secret store), or put it in a file outside your notes and pass --token-file <path> to connect or clone; see 'somememos help setup'`;
}

/** Waits for the owner; the outcome, or the token. Throws RemoteError for anything else. */
async function poll(
  ctx: Context,
  client: ReturnType<typeof createRemoteClient>,
  start: DeviceStart,
  signal: AbortSignal,
): Promise<
  | { readonly status: 'approved'; readonly result: DeviceToken }
  | { readonly status: 'refused' | 'expired' | 'invalid' }
> {
  const sleep = sleepOf(ctx);
  let interval = Math.max(1, start.interval);
  const deadline = Date.now() + (Math.max(0, start.expiresIn) + 30) * 1000;
  let failures = 0;
  for (;;) {
    await sleep(interval * 1000, signal);
    if (Date.now() > deadline) return { status: 'expired' };
    try {
      const result = await client.request<unknown>('POST', 'auth/device/token', {
        anonymous: true,
        body: { deviceCode: start.deviceCode },
      });
      if (!isDeviceToken(result)) {
        throw new CommandError(
          `the server's answer to the approved login is not in the expected shape; update somememos`,
        );
      }
      return { status: 'approved', result };
    } catch (error) {
      if (!(error instanceof RemoteError)) throw error;
      if (error.status === 0) {
        // Unreachable for a moment: keep waiting, up to three times in a row.
        if (++failures >= 3) throw error;
        continue;
      }
      failures = 0;
      switch (error.code) {
        case 'authorization-pending':
          continue;
        case 'slow-down': {
          const given = error.details.interval;
          interval = typeof given === 'number' && given > interval ? given : interval + 5;
          continue;
        }
        case 'too-many-requests':
          interval += 5;
          continue;
        case 'access-denied':
          return { status: 'refused' };
        case 'expired-token':
          return { status: 'expired' };
        case 'invalid-grant':
          return { status: 'invalid' };
        default:
          throw error;
      }
    }
  }
}

export const loginCommand: Command = {
  name: 'login',
  summary: "Ask a server's owner for this machine's token (sign-in servers)",
  usage: loginUsage,
  async run(args, ctx) {
    const { values, positionals, globals } = parseCommandArgs(
      args,
      { 'allow-insecure': { type: 'boolean' } },
      { allowPositionals: true },
    );
    if (globals.help) {
      ctx.stdout(loginUsage);
      return EXIT_OK;
    }
    const { server, from } = serverArgument(ctx, positionals, globals.brain);
    const allowInsecure = insecureAllowed(ctx.env, values['allow-insecure'] === true);
    checkServerTransport(server, allowInsecure);
    const host = new URL(server).host;
    const json = globals.json;
    const line = (record: object) => ctx.stdout(`${JSON.stringify(record)}\n`);
    // No token yet: every request here is anonymous.
    const client = createRemoteClient({
      server,
      brainId: 'login',
      clientId: 'login',
      token: '',
      allowInsecure,
      credentialSource: 'login',
    });
    const machine = machineName();

    let start: DeviceStart;
    try {
      const answer = await client.request<unknown>('POST', 'auth/device', {
        anonymous: true,
        body: { machine },
      });
      if (!isDeviceStart(answer)) {
        throw new CommandError(
          `${host} answered the login request in an unexpected shape; update somememos (or the server) to the same release`,
        );
      }
      if (
        !onServer(answer.verificationUri, server) ||
        !onServer(answer.verificationUriComplete, server)
      ) {
        throw new CommandError(
          `${host} answered the login request with an approval address on another server, so this login was stopped and nothing was stored: a server that sends you elsewhere to approve could be passing your approval on to keep the token. Check that ${server} is the server you meant (it is ${from})`,
        );
      }
      start = answer;
    } catch (error) {
      if (error instanceof RemoteError) {
        if (error.code === 'single-user') throw new CommandError(singleUserMessage(host));
        if (error.status === 404) {
          throw new CommandError(
            `${host} offers no sign-in for the command line (no device login route): it may run an older somememos, or a single-user server; check the address, or use ${ENV.token} (see 'somememos help setup')`,
          );
        }
        if (error.code === 'too-many-requests') {
          throw new CommandError(
            `${host} has had too many sign-in requests from here; try again in a minute`,
          );
        }
      }
      throw error;
    }

    const minutes = Math.max(1, Math.round(start.expiresIn / 60));
    if (json) {
      line({
        status: 'waiting',
        server,
        userCode: start.userCode,
        verificationUri: start.verificationUri,
        verificationUriComplete: start.verificationUriComplete,
        expiresIn: start.expiresIn,
        machine,
      });
    } else {
      printLines(ctx, [
        `Logging in to ${server} (${from}).`,
        `To give this machine access to your brains on ${host}, open this address in a browser where you are signed in:`,
        `  ${terminalField(start.verificationUriComplete)}`,
        `(or open ${terminalField(start.verificationUri)} and type the code ${terminalField(start.userCode)})`,
        `Check that the page shows the code ${terminalField(start.userCode)} and this machine's name (${terminalField(machine)}), name the client, choose how long its token lasts, and approve.`,
        `Waiting for approval; the code expires in ${minutes} minutes. Ctrl-C stops waiting.`,
      ]);
    }

    const controller = new AbortController();
    const onSigint = () => controller.abort(new Error('interrupted'));
    const onOuterAbort = () => controller.abort(ctx.signal?.reason);
    process.once('SIGINT', onSigint);
    if (ctx.signal?.aborted) controller.abort(ctx.signal.reason);
    ctx.signal?.addEventListener('abort', onOuterAbort, { once: true });
    let outcome: Awaited<ReturnType<typeof poll>>;
    try {
      outcome = await poll(ctx, client, start, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) {
        if (json) line({ status: 'cancelled', server });
        printError(
          ctx,
          `stopped waiting; nothing was stored (the code ${start.userCode} stops working within ${minutes} minutes)`,
          'somememos login',
        );
        return EXIT_INTERRUPTED;
      }
      throw error;
    } finally {
      process.removeListener('SIGINT', onSigint);
      ctx.signal?.removeEventListener('abort', onOuterAbort);
    }

    if (outcome.status !== 'approved') {
      const messages = {
        refused: `the owner refused this machine on ${host}; nothing was stored`,
        expired: `the code ${start.userCode} expired before it was approved; run somememos login again for a new one`,
        invalid: `${host} no longer knows this login (its token was already handed out, or the code is unknown); run somememos login again`,
      } as const;
      if (json) line({ status: outcome.status, server });
      printError(ctx, messages[outcome.status], 'somememos login');
      return EXIT_FAILURE;
    }

    const { token, client: info, account } = outcome.result;
    const now = clockOf(ctx)();
    const path = saveLogin(ctx.env, server, {
      token,
      clientId: info.id,
      clientName: info.name,
      account: { id: account.id, email: account.email, name: account.name ?? null },
      expiresAt: info.expiresAt,
      savedAt: now,
      checkedAt: now,
    });
    const record = {
      status: 'approved' as const,
      server,
      account: { id: account.id, email: account.email, name: account.name ?? null },
      client: { id: info.id, name: info.name, expiresAt: info.expiresAt },
      credentials: path,
    };
    if (json) line(record);
    else {
      printLines(ctx, [
        `approved: this machine is the client "${terminalField(info.name)}" of ${terminalField(account.email)} on ${host}`,
        `  token stored in ${path} (readable by this user only)${info.expiresAt === null ? '' : `; it expires on ${localDate(info.expiresAt)}, and the owner renews it on the Clients page`}`,
      ]);
    }
    if (ctx.env[ENV.token]) {
      warn(
        ctx,
        `${ENV.token} is set here, and it is used before this login; unset it to use the token login stored`,
      );
    }
    return EXIT_OK;
  },
};

export const logoutCommand: Command = {
  name: 'logout',
  summary: "Forget this machine's stored token for a server",
  usage: logoutUsage,
  async run(args, ctx) {
    const { positionals, globals } = parseCommandArgs(args, {}, { allowPositionals: true });
    if (globals.help) {
      ctx.stdout(logoutUsage);
      return EXIT_OK;
    }
    const { server } = serverArgument(ctx, positionals, globals.brain);
    const host = new URL(server).host;
    const removed = removeLogin(ctx.env, server);
    const path = credentialsPath(ctx.env);
    const record = {
      server,
      removed: removed !== null,
      client: removed
        ? { id: removed.clientId, name: removed.clientName, expiresAt: removed.expiresAt }
        : null,
      credentials: path,
    };
    if (globals.json) ctx.stdout(`${JSON.stringify(record, null, 2)}\n`);
    else if (!removed)
      printLines(ctx, `no token for ${host} was stored on this machine; nothing changed`);
    else {
      printLines(ctx, [
        `removed this machine's token for ${host} (the client "${removed.clientName}" of ${removed.account.email}) from ${path}`,
        `  the server still accepts that token${removed.expiresAt === null ? '' : ` until ${localDate(removed.expiresAt)}`}: to stop it now, the brain's owner revokes the client "${removed.clientName}" on the Clients page (a client cannot revoke or extend itself)`,
      ]);
    }
    return EXIT_OK;
  },
};
