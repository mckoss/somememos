// The engine benchmarks over memory stores (./bench.testing.ts). Skipped
// unless SOMEMEMOS_BENCH is set.

import { describe, it } from 'vitest';
import { createMemoryTextStore } from '../storage/content.js';
import { createMemoryStores } from '../storage/memory.js';
import {
  benchSizes,
  benchTable,
  runAdoptionBench,
  runEngineBench,
  type BenchRow,
} from './bench.testing.js';

// Core is isomorphic and has no Node types; the test runner has a `process`.
const env =
  (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

describe.skipIf(!env.SOMEMEMOS_BENCH)('engine benchmarks: memory', () => {
  it('runs', { timeout: 600_000 }, async () => {
    const rows: BenchRow[] = [];
    for (const n of benchSizes(env.SOMEMEMOS_BENCH_SIZES)) {
      rows.push(
        ...(await runEngineBench(
          {
            create: (now) => ({
              stores: createMemoryStores({ now }),
              text: createMemoryTextStore({ now }),
            }),
          },
          n,
        )),
      );
      rows.push(await runAdoptionBench(n));
    }
    console.log(`\nengine benchmarks, memory stores\n${benchTable(rows)}\n`);
  });
});
