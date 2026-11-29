// The engine benchmarks (core's `testing/bench`) over Postgres, as the server
// keeps a brain (with note text in pg-store's text store rather than git).
// Skipped unless SOMEMEMOS_BENCH and SOMEMEMOS_TEST_DATABASE_URL are set.

import {
  benchSizes,
  benchTable,
  runEngineBench,
  type BenchHost,
  type BenchRow,
} from '@somememos/core/testing/bench';
import { describe, it } from 'vitest';
import { createPgStores, createPgTextStore } from './stores.js';
import { TEST_DATABASE_URL, deleteBrain, newBrainId, testPool } from './test-db.testing.js';

describe.skipIf(!process.env.SOMEMEMOS_BENCH || !TEST_DATABASE_URL)(
  'engine benchmarks: postgres',
  () => {
    it('runs', { timeout: 1_800_000 }, async () => {
      const pool = await testPool();
      const rows: BenchRow[] = [];
      for (const n of benchSizes(process.env.SOMEMEMOS_BENCH_SIZES)) {
        const brainId = newBrainId('bench');
        const openHost = async (now: () => number): Promise<BenchHost> => ({
          stores: await createPgStores({ pool, brainId, now }),
          text: await createPgTextStore({ pool, brainId, now }),
        });
        try {
          rows.push(
            ...(await runEngineBench({ create: openHost, reopen: (_, now) => openHost(now) }, n)),
          );
        } finally {
          await deleteBrain(pool, brainId);
        }
      }
      console.log(`\nengine benchmarks, postgres\n${benchTable(rows)}\n`);
    });
  },
);
