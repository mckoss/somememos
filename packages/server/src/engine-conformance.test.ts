// Core's engine conformance suite over the server's storage: pg-store's
// stores and its text store by note id (`createPgTextStore`), each test in a
// fresh brain of one Postgres schema. (The server itself keeps note text in
// git, ./git-text.ts; this run checks the Postgres side the engine depends
// on.) Skipped without SOMEMEMOS_TEST_DATABASE_URL.

import { randomUUID } from 'node:crypto';
import { describeEngineConformance } from '@somememos/core/testing/engine';
import { createPgStores, createPgTextStore } from '@somememos/pg-store';
import type pg from 'pg';
import { TEST_DATABASE_URL, describePg, testPool } from './test-env.testing.js';

if (TEST_DATABASE_URL) {
  let pool: Promise<pg.Pool> | undefined;
  describeEngineConformance(
    'postgres (server)',
    async ({ now, analyzer }) => {
      const p = await (pool ??= testPool());
      const brainId = `conformance-${randomUUID().slice(0, 12)}`;
      const stores = await createPgStores({
        pool: p,
        brainId,
        now,
        ...(analyzer ? { analyzer } : {}),
      });
      const text = await createPgTextStore({ pool: p, brainId, now });
      return { stores, text };
    },
    { timeout: 120_000, runs: 6 },
  );
} else {
  describePg('engine conformance: postgres (server)', () => {});
}
