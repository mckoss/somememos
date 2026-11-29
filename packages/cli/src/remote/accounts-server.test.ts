// The CLI against the real server in accounts mode (sign-in with a stub
// OpenID Connect issuer, client tokens from the device flow): login, the
// token on every request, status, attribution in log and history (remote
// mode and an offline copy), the expiry warning, a revoked token, a copy id
// of another client, and a copy pinned to its account. The server's handler
// is reached in process through `setFetchForTests`. Skipped without
// SOMEMEMOS_TEST_DATABASE_URL. Every person, machine and note is invented.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  ADA,
  type AccountsServer,
  GRACE,
  ORIGIN,
  accountsServer,
} from '../../../server/src/accounts-env.testing.js';
import { clock } from '../../../server/src/test-env.testing.js';
import { fakeContext, tempDir, writeNote } from '../brain/testing.js';
import { EXIT_FAILURE, EXIT_OK, run } from '../index.js';
import { describePg } from '../testing/server.js';
import { setFetchForTests } from './client.js';
import { readCloneRemote } from './config.js';
import { storedLogin } from './credentials.js';
import { trustEntry } from './trust.js';

const DAY = 86_400;
const T0 = Math.floor(Date.now() / 1000) - 3600;

describePg(
  'the CLI against a server with sign-in',
  () => {
    let s: AccountsServer;
    let tmp: ReturnType<typeof tempDir>;
    const tokens: string[] = [];
    const outputs: string[] = [];

    beforeAll(async () => {
      s = await accountsServer({ now: clock(T0) });
    });
    afterAll(() => {
      for (const t of outputs) for (const token of tokens) expect(t).not.toContain(token);
    });
    beforeEach(() => {
      tmp = tempDir('somememos-accounts-');
      setFetchForTests(async (input, init) =>
        s.app.handle(new Request(String(input), init), { clientAddress: '127.0.0.1' }),
      );
    });
    afterEach(() => {
      setFetchForTests(null);
      tmp.remove();
    });

    /** One machine: its own credentials folder. */
    const machine = (name: string, extra: Record<string, string> = {}) => ({
      HOME: tmp.dir,
      SOMEMEMOS_CONFIG_DIR: join(tmp.dir, `config-${name}`),
      ...extra,
    });

    async function cli(
      cwd: string,
      args: string[],
      env: Record<string, string>,
      sleep?: (stdout: () => string) => Promise<void>,
    ) {
      const io = fakeContext({ cwd, env, now: () => s.now() });
      const ctx = {
        ...io.ctx,
        sleep: async () => {
          await sleep?.(io.stdout);
        },
      };
      const code = await run(args, ctx);
      const r = { code, stdout: io.stdout(), stderr: io.stderr() };
      outputs.push(r.stdout, r.stderr);
      return r;
    }
    async function ok(cwd: string, args: string[], env: Record<string, string>) {
      const r = await cli(cwd, args, env);
      expect(r.code, `${args.join(' ')}: ${r.stderr}`).toBe(EXIT_OK);
      return r;
    }

    /** `somememos login`, approved by the owner signed in as `session` while it waits. */
    async function login(env: Record<string, string>, session: string, name: string, days = 30) {
      let approved = false;
      const r = await cli(tmp.dir, ['login', ORIGIN, '--json'], env, async (stdout) => {
        if (approved) return;
        approved = true;
        const waiting = JSON.parse(stdout().split('\n')[0] as string) as { userCode: string };
        const page = await s.fetch('GET', `/auth/device?code=${waiting.userCode}`, {
          as: { session },
        });
        expect(page.status).toBe(200);
        const decided = await s.fetch('POST', '/auth/device', {
          as: { session },
          form: { code: waiting.userCode, decision: 'approve', name, days: String(days) },
        });
        expect(decided.status).toBe(200);
      });
      expect(r.code, r.stderr).toBe(EXIT_OK);
      const stored = storedLogin(env, ORIGIN);
      expect(stored).not.toBeNull();
      tokens.push(stored?.token as string);
      expect(r.stdout).not.toContain(stored?.token as string);
      return JSON.parse(r.stdout.trim().split('\n').at(-1) as string) as {
        client: { id: string; name: string; expiresAt: number };
        account: { email: string };
      };
    }

    it('logs in, works in remote mode, shows who changed what, warns, and stops when revoked', async () => {
      s.now.set(T0);
      const session = await s.signIn(ADA);
      const a = machine('mac-mini', {
        SOMEMEMOS_SERVER: ORIGIN,
        SOMEMEMOS_BRAIN_ID: 'main',
        SOMEMEMOS_CLIENT_ID: 'hermes-agent',
        SOMEMEMOS_WORKDIR: join(tmp.dir, 'work'),
      });
      const approved = await login(a, session, 'Hermes on the Mac mini', 30);
      expect(approved).toMatchObject({
        account: { email: 'ada@example.com' },
        client: { name: 'Hermes on the Mac mini', expiresAt: T0 + 30 * DAY },
      });

      const status = JSON.parse((await ok(tmp.dir, ['status', '--json'], a)).stdout) as {
        auth: { mode: string; account: { email: string }; client: { name: string } };
      };
      expect(status.auth).toMatchObject({
        mode: 'accounts',
        account: { email: 'ada@example.com' },
        client: { name: 'Hermes on the Mac mini', expiresAt: T0 + 30 * DAY },
      });
      expect((await ok(tmp.dir, ['status'], a)).stdout).toContain(
        'account: ada@example.com; this client: "Hermes on the Mac mini", its token expires on',
      );

      // A change from the CLI, then one from the owner's browser.
      writeNote(join(tmp.dir, 'work'), 'memos/kettle.md', '# Kettle\n\nDescale monthly.\n');
      await ok(tmp.dir, ['commit', '-m', 'ingest the kettle'], a);
      const put = await s.api(
        'PUT',
        '/api/brains/main/notes/memos/teapot.md',
        { session },
        { text: '# Teapot\n\nWarm it first.\n', message: 'ingest the teapot' },
      );
      expect(put.status).toBe(200);

      const log = await ok(tmp.dir, ['log'], a);
      expect(log.stdout).toContain('kettle  (by Hermes on the Mac mini)');
      const all = JSON.parse((await ok(tmp.dir, ['log', '--json'], a)).stdout) as {
        changes: { message: string; client: string; by: { id: string; name: string } | null }[];
      };
      const byName = Object.fromEntries(all.changes.map((c) => [c.message, c.by]));
      expect(byName['ingest the kettle']).toEqual({
        id: approved.client.id,
        name: 'Hermes on the Mac mini',
      });
      expect(byName['ingest the teapot']?.name).not.toBe('Hermes on the Mac mini');
      for (const pick of ['hermes on the mac mini', approved.client.id, 'copy:hermes-agent']) {
        const only = JSON.parse(
          (await ok(tmp.dir, ['log', '--client', pick, '--json'], a)).stdout,
        ) as { changes: { message: string }[] };
        expect(only.changes.map((c) => c.message)).toEqual(['ingest the kettle']);
      }

      const history = await ok(tmp.dir, ['history', 'memos/kettle.md'], a);
      expect(history.stdout).toContain('Hermes on the Mac mini');
      const none = await ok(tmp.dir, ['history', 'memos/kettle.md', '--client', 'Nobody'], a);
      expect(none.stdout).toBe('');

      // Another machine claiming the same copy id while the first is active.
      const b = { ...a, SOMEMEMOS_CONFIG_DIR: join(tmp.dir, 'config-build-box') };
      await login(b, session, 'Build box', 90);
      const mismatch = await cli(tmp.dir, ['log'], b);
      expect(mismatch.code).toBe(EXIT_FAILURE);
      expect(mismatch.stderr).toContain("refused this copy's client id hermes-agent");

      // Five days left: one warning per command, on stderr only.
      s.now.set(T0 + 25 * DAY);
      const near = await ok(tmp.dir, ['log', '--json'], a);
      expect(near.stderr.split('\n').filter((l) => l.includes('expires on'))).toHaveLength(1);
      expect(near.stderr).toContain('in 5 days');
      expect(() => JSON.parse(near.stdout)).not.toThrow();

      // Revoked by the owner: one plain line saying to log in again.
      const revoked = await s.api('POST', `/api/clients/${approved.client.id}/revoke`, {
        session,
      });
      expect(revoked.status).toBe(200);
      const refused = await cli(tmp.dir, ['log'], a);
      expect(refused.code).toBe(EXIT_FAILURE);
      expect(refused.stderr.trim().split('\n')).toHaveLength(1);
      expect(refused.stderr).toContain("no longer accepts this machine's token");
      expect(refused.stderr).toContain(`somememos login ${ORIGIN}`);

      // logout forgets it here.
      expect((await ok(tmp.dir, ['logout', ORIGIN], a)).stdout).toContain('Clients page');
      expect(storedLogin(a, ORIGIN)).toBeNull();
    });

    it('an offline copy keeps client names for log, and is pinned to its account', async () => {
      s.now.set(T0 + 26 * DAY);
      const session = await s.signIn(ADA);
      const a = machine('laptop');
      await login(a, session, 'Hermes on the laptop', 90);
      const copy = join(tmp.dir, 'copy');
      await ok(tmp.dir, ['clone', ORIGIN, 'main', copy, '--name', 'laptop-copy'], a);
      expect(readCloneRemote(copy)?.account?.email).toBe('ada@example.com');

      writeNote(copy, 'memos/mulch.md', '# Mulch\n\nTwo inches deep.\n', s.now() - 10);
      await ok(copy, ['commit', '-m', 'ingest mulch'], a);
      await ok(copy, ['sync'], a);
      const put = await s.api(
        'PUT',
        '/api/brains/main/notes/memos/compost.md',
        { session },
        { text: '# Compost\n\nTurn weekly.\n', message: 'ingest compost' },
      );
      expect(put.status).toBe(200);
      await ok(copy, ['sync'], a);

      // Offline: the names come from the copy's own file.
      setFetchForTests(async () => {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      });
      const log = await ok(copy, ['log'], a);
      expect(log.stdout).toContain('mulch  (by Hermes on the laptop)');
      const mine = JSON.parse(
        (await ok(copy, ['log', '--client', 'Hermes on the laptop', '--json'], a)).stdout,
      ) as { changes: { message: string }[] };
      expect(mine.changes.map((c) => c.message)).toEqual(['ingest mulch']);
      const clients = readFileSync(join(copy, '.somememos', 'clients.json'), 'utf8');
      for (const token of tokens) expect(clients).not.toContain(token);
      setFetchForTests(async (input, init) =>
        s.app.handle(new Request(String(input), init), { clientAddress: '127.0.0.1' }),
      );

      // Another account's token never syncs this copy.
      const grace = await s.signIn(GRACE);
      const g = machine('grace');
      await login(g, grace, 'Grace laptop', 30);
      // On Grace's machine the copy was never set up: nothing is sent at all.
      const elsewhere = await cli(copy, ['sync'], g);
      expect(elsewhere.code).toBe(EXIT_FAILURE);
      expect(elsewhere.stderr).toContain('was not set up on this machine');
      // On Ada's machine, with Grace's token: the pinned account refuses it.
      const graceToken = { ...a, SOMEMEMOS_TOKEN: storedLogin(g, ORIGIN)?.token as string };
      const refused = await cli(copy, ['sync'], graceToken);
      expect(refused.code).toBe(EXIT_FAILURE);
      expect(refused.stderr).toContain('this copy belongs to the account ada@example.com');
      const pull = await cli(copy, ['config', 'pull'], graceToken);
      expect(pull.code).toBe(EXIT_FAILURE);
      expect(pull.stderr).toContain('belongs to the account ada@example.com');
      await ok(copy, ['sync'], a);
    });

    it('a working folder is pinned to its account through the trusted list, and the server checks it', async () => {
      s.now.set(T0 + 26 * DAY);
      const ada = await s.signIn(ADA);
      const a = machine('laptop');
      await login(a, ada, 'Hermes on the laptop', 90);
      const work = join(tmp.dir, 'work');
      await ok(tmp.dir, ['connect', ORIGIN, 'main', work, '--name', 'laptop-work'], a);
      expect(trustEntry(a, work)?.account?.email).toBe('ada@example.com');
      await ok(work, ['hot'], a);

      // Grace's token on Ada's machine, in Ada's folder: the server refuses it.
      const grace = await s.signIn(GRACE);
      const g = machine('grace');
      await login(g, grace, 'Grace laptop', 30);
      const graceToken = { ...a, SOMEMEMOS_TOKEN: storedLogin(g, ORIGIN)?.token as string };
      const refused = await cli(work, ['hot'], graceToken);
      expect(refused.code).toBe(EXIT_FAILURE);
      expect(refused.stderr).toContain('belongs to another account');
      await ok(work, ['hot'], a);
    });
  },
  { timeout: 120_000 },
);
