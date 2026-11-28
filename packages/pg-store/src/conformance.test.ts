// The shared storage conformance suite against Postgres, each test in a
// fresh brain. The "beside another brain" run keeps a second brain in the
// same tables, filled with overlapping ids, notes and terms, and checks after
// every test that it is unchanged: any query that forgot its brain id would
// change the suite's exact expectations, or the other brain.
//
// The engine conformance suite ran here too in format 1. It is not run while
// core's engine moves to note ids (milestone I.2); add it back with a
// `createPgTextStore` host once `describeEngineConformance` takes a
// `NoteTextStore`.

import type { storage } from '@somememos/core';
import { describeStorageConformance } from '@somememos/core/testing/storage';
import { expect } from 'vitest';
import { createPgStores, type PgStores } from './stores.js';
import {
  TEST_DATABASE_URL,
  deleteBrain,
  describePg,
  newBrainId,
  populateNoiseBrain,
  snapshotBrain,
  testPool,
  warnIfSkipped,
} from './test-db.testing.js';

warnIfSkipped();

function storageHarness(withNeighbour: boolean) {
  return async () => {
    const pool = await testPool();
    const brains: string[] = [];
    let neighbour: { id: string; snapshot: string } | undefined;
    if (withNeighbour) {
      const id = newBrainId('neighbour');
      brains.push(id);
      neighbour = { id, snapshot: await populateNoiseBrain(pool, id) };
    }
    return {
      async open(options?: storage.StoresOptions) {
        const brainId = newBrainId();
        brains.push(brainId);
        return createPgStores({ ...options, pool, brainId });
      },
      reopen(stores: storage.Stores, options?: storage.StoresOptions) {
        return createPgStores({ ...options, pool, brainId: (stores as PgStores).brainId });
      },
      async dispose() {
        try {
          if (neighbour) {
            expect(await snapshotBrain(pool, neighbour.id)).toBe(neighbour.snapshot);
          }
        } finally {
          for (const id of brains.splice(0)) await deleteBrain(pool, id);
        }
      },
    };
  };
}

if (TEST_DATABASE_URL) {
  describeStorageConformance('postgres', storageHarness(false), { numRuns: 25 });
  describeStorageConformance('postgres, beside another brain', storageHarness(true), {
    numRuns: 10,
  });
} else {
  describePg('storage conformance: postgres', () => {});
}
