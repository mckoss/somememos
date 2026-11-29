// Limits per account (security review of sign-in, 2026-11-29, findings 1 and
// 5): a refused write leaves nothing in the repository, and writes to several
// brains of one account at once cannot pass a limit together. Invented data.

import { randomBytes } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { names } from '@somememos/core';
import { expect, it } from 'vitest';
import { ADA, accountsServer } from './accounts-env.testing.js';
import { ORPHAN_REF_PREFIX, runGit } from './git.js';
import { describePg } from './test-env.testing.js';

/** Bytes of every file under `dir`. */
function sizeOf(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += sizeOf(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

describePg('limits per account', () => {
  it('leaves nothing in the repository when a write is refused at a limit', async () => {
    const s = await accountsServer({ limits: { bytes: 100_000 } });
    const ada = await s.signIn(ADA);
    const { rows } = await s.pool.query<{ brain_id: string }>(
      "SELECT brain_id FROM server_brains WHERE name = 'main'",
    );
    const dir = s.app.service!.repoDir(rows[0]!.brain_id);
    // A note under the limit first, so the repository has history.
    const small = await s.api(
      'PUT',
      '/api/brains/main/notes/memos/small.md',
      { session: ada },
      { text: '# Small\n\nAn invented memo.\n', baseHash: null },
    );
    expect(small.status).toBe(200);
    const before = sizeOf(dir);
    const statuses = new Set<number>();
    for (let i = 0; i < 10; i++) {
      // Random text, so git can neither deduplicate nor compress it much.
      const text = `# Big ${i}\n\n${randomBytes(200_000).toString('base64')}\n`;
      const r = await s.api(
        'PUT',
        `/api/brains/main/notes/memos/big-${i}.md`,
        { session: ada },
        { text, baseHash: null },
      );
      statuses.add(r.status);
      if (r.status === 403) expect(r.body.error.code).toBe('limit-exceeded');
    }
    expect([...statuses]).toEqual([403]);
    const kept = (await runGit(dir, ['for-each-ref', '--format=%(refname)', ORPHAN_REF_PREFIX]))
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(kept).toEqual([]);
    // 10 refused writes of 270 KB each: well under one of them is left.
    expect(sizeOf(dir) - before).toBeLessThan(64 * 1024);
    // The brain still works and holds what it held.
    const titles = await s.api('GET', '/api/brains/main/titles', { session: ada });
    expect(titles.body.notes).toHaveLength(1);
    expect(await runGit(dir, ['status', '--porcelain'])).toBe('');
  }, 120_000);

  it('limits the events an account stores, over all its brains', async () => {
    const s = await accountsServer({ limits: { events: 100 } });
    const ada = await s.signIn(ADA);
    const t = s.now() - 5;
    // Events about a note the server has not seen yet are fine: sync order can deliver them first.
    const unseen = names.generateId('note');
    const sync = (brain: string, from: number, n: number) =>
      s.api(
        'POST',
        `/api/brains/${brain}/sync`,
        { session: ada },
        {
          since: 0,
          client: 'ada-copy',
          events: Array.from({ length: n }, (_, i) => ({
            id: `ev-${brain}-${from + i}`,
            kind: 'read',
            item: unseen,
            time: t,
            client: 'ada-copy',
          })),
        },
      );
    const count = async () =>
      (
        await s.pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM events WHERE kind <> 'name'",
        )
      ).rows[0]!.n;
    expect((await sync('main', 0, 60)).status).toBe(200);
    const over = await sync('main', 60, 50);
    expect(over.status).toBe(403);
    expect(over.body.error.code).toBe('limit-exceeded');
    expect(over.body.error.message).toMatch(/100 stored events/);
    expect(await count()).toBe(60);
    // Sending the same events again stores nothing new, so it is never over a limit.
    expect((await sync('main', 0, 60)).status).toBe(200);
    expect((await s.api('POST', '/api/brains', { session: ada }, { id: 'second' })).status).toBe(
      201,
    );
    expect((await sync('second', 0, 41)).status).toBe(403);
    expect((await sync('second', 0, 40)).status).toBe(200);
    expect(await count()).toBe(100);
    const { rows } = await s.pool.query<{ n: number }>(
      'SELECT sum(usage_events)::int AS n FROM server_brains',
    );
    expect(rows[0]!.n).toBe(100);
  }, 60_000);

  it('holds a limit when several brains of one account are written at once', async () => {
    const s = await accountsServer({ limits: { notes: 1 } });
    const ada = await s.signIn(ADA);
    const brains = Array.from({ length: 10 }, (_, i) => `b${i + 1}`);
    for (const b of brains) {
      expect((await s.api('POST', '/api/brains', { session: ada }, { id: b })).status).toBe(201);
    }
    const results = await Promise.all(
      brains.map((b) =>
        s.api(
          'PUT',
          `/api/brains/${b}/notes/memos/one.md`,
          { session: ada },
          { text: 'x\n', baseHash: null },
        ),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(
      results.filter((r) => r.status === 403 && r.body.error.code === 'limit-exceeded'),
    ).toHaveLength(9);
    const { rows } = await s.pool.query<{ n: number }>(
      'SELECT coalesce(sum(usage_notes), 0)::int AS n FROM server_brains',
    );
    expect(rows[0]!.n).toBe(1);
  }, 60_000);
});
