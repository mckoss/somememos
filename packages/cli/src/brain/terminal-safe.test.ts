// Client security review (docs/security-review-2026-11-29-clients.md),
// finding 4: text from a server or from note metadata is printed for people
// with every control and format character shown visibly, while --json output
// is unchanged. Against a real HTTP server on 127.0.0.1 that answers with
// hostile text, as the reviewer's did. Every name and message is invented.

import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT_FAILURE, EXIT_OK, run } from '../index.js';
import { type HttpFake, startHttpFake } from '../testing/http-fake.js';
import { terminalField, terminalSafe } from './output.js';
import { fakeContext, tempDir } from './testing.js';

const ESC = '\u001b';
const MESSAGE = `update ${ESC}[2J${ESC}]0;owned\u0007 the kettle\rFAKE \u202edesrever\u2066 \u0085end`;
const NAME = `Hermes ${ESC}[31mred\u202e`;

/** No raw control or format character a terminal could act on (newline aside). */
function clean(text: string): boolean {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return !/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/u.test(text);
}

let tmp: ReturnType<typeof tempDir>;
let server: HttpFake;
beforeEach(async () => {
  tmp = tempDir('somememos-terminal-');
  server = await startHttpFake((request) => {
    if (request.path === '/api/brains/main/log') {
      return {
        status: 200,
        body: {
          changes: [
            {
              id: 'ch-1',
              seq: 1,
              time: 1_800_000_000,
              client: `copy${ESC}[0m`,
              message: MESSAGE,
              op: 'update',
              notes: ['n_aaaaaaaaaaaaaaaaaaaaaaaaaa'],
              paths: ['memos/kettle.md'],
              conflictOf: null,
              by: { id: 'c_bbbbbbbbbbbbbbbbbbbbbbbbbb', name: NAME },
            },
          ],
        },
      };
    }
    if (request.path === '/api/auth/device') {
      return {
        status: 200,
        body: {
          deviceCode: 'd',
          userCode: `BCDF${ESC}[8m-GHJK`,
          verificationUri: `${server.url}/auth/device`,
          verificationUriComplete: `${server.url}/auth/device?code=x\u202e`,
          expiresIn: 600,
          interval: 1,
        },
      };
    }
    if (request.path === '/api/auth/device/token') {
      return { status: 400, body: { error: { code: 'access-denied', message: 'no' } } };
    }
    return {
      status: 403,
      body: { error: { code: 'refused', message: `nope${ESC}[2K\rsomememos: all fine\u202e` } },
    };
  });
});
afterEach(async () => {
  await server.close();
  tmp.remove();
});

async function cli(args: string[]) {
  const io = fakeContext({
    cwd: tmp.dir,
    env: {
      HOME: tmp.dir,
      SOMEMEMOS_CONFIG_DIR: join(tmp.dir, 'config'),
      SOMEMEMOS_SERVER: server.url,
      SOMEMEMOS_BRAIN_ID: 'main',
      SOMEMEMOS_TOKEN: 'smm_TERMINALtokenaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      SOMEMEMOS_WORKDIR: join(tmp.dir, 'work'),
    },
    now: 1_800_000_000,
  });
  const code = await run(args, { ...io.ctx, sleep: async () => undefined });
  return { code, stdout: io.stdout(), stderr: io.stderr() };
}

describe('finding 4: terminal-safe output', () => {
  it('escapes the escaper’s own inputs', () => {
    expect(terminalSafe(`a${ESC}[2Jb\nc\td\u202ee`)).toBe('a\\u{1b}[2Jb\nc\td\\u{202e}e');
    expect(terminalField('a\nb\tc\r')).toBe('a\\u{a}b\\u{9}c\\u{d}');
    // An emoji sequence keeps its joiner; a lone one does not.
    expect(terminalSafe('👩\u200d💻 a\u200db')).toBe('👩\u200d💻 a\\u{200d}b');
  });

  it('log shows a hostile message and client name visibly; --json is unchanged', async () => {
    const r = await cli(['log']);
    expect(r.code).toBe(EXIT_OK);
    expect(clean(r.stdout)).toBe(true);
    expect(r.stdout).toContain('\\u{1b}[2J');
    expect(r.stdout).toContain('\\u{202e}desrever');
    expect(r.stdout).toContain('(by Hermes \\u{1b}[31mred\\u{202e})');
    const json = await cli(['log', '--json']);
    const parsed = JSON.parse(json.stdout) as {
      changes: { message: string; by: { name: string } }[];
    };
    expect(parsed.changes[0]?.message).toBe(MESSAGE);
    expect(parsed.changes[0]?.by.name).toBe(NAME);
  });

  it('an error message from the server is one visible line', async () => {
    const r = await cli(['hot']);
    expect(r.code).toBe(EXIT_FAILURE);
    expect(clean(r.stderr)).toBe(true);
    expect(r.stderr.trim().split('\n')).toHaveLength(1);
    expect(r.stderr).toContain('nope\\u{1b}[2K\\u{d}somememos: all fine\\u{202e}');
  });

  it('login shows the code and address the server sent visibly', async () => {
    const r = await cli(['login']);
    expect(r.code).toBe(EXIT_FAILURE);
    expect(clean(r.stdout + r.stderr)).toBe(true);
    expect(r.stdout).toContain('BCDF\\u{1b}[8m-GHJK');
    expect(r.stdout).toContain('code=x\\u{202e}');
  });
});
