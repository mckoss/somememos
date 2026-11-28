// The engine benchmarks (core's `testing/bench`) over node:sqlite files, as
// the CLI and (with SQLite WebAssembly) the web app keep a brain. Skipped
// unless SOMEMEMOS_BENCH is set.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  benchSizes,
  benchTable,
  runEngineBench,
  type BenchHost,
  type BenchRow,
} from '@somememos/core/testing/bench';
import { describe, it } from 'vitest';
import { createSqliteStores, createSqliteTextStore } from '../stores.js';
import { open } from './database.js';

describe.skipIf(!process.env.SOMEMEMOS_BENCH)('engine benchmarks: node:sqlite', () => {
  it('runs', { timeout: 1_200_000 }, async () => {
    const rows: BenchRow[] = [];
    for (const n of benchSizes(process.env.SOMEMEMOS_BENCH_SIZES)) {
      const dir = mkdtempSync(join(tmpdir(), 'somememos-bench-'));
      const openHost = (now: () => number): BenchHost => {
        const events = open(join(dir, 'events.sqlite'));
        const stores = createSqliteStores({ events, index: open(join(dir, 'index.sqlite')), now });
        return { stores, text: createSqliteTextStore(events, { now }) };
      };
      try {
        rows.push(
          ...(await runEngineBench(
            {
              create: openHost,
              reopen: async (host, now) => {
                await host.stores.close();
                return openHost(now);
              },
              dispose: (host) => host.stores.close(),
            },
            n,
          )),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    console.log(`\nengine benchmarks, node:sqlite\n${benchTable(rows)}\n`);
  });
});
