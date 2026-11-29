// Scores under merged ids (PLAN.md section 4: the server merges two
// replicas' dangling targets for one name). Events logged against an alias
// keep its id; folding with the names counts them for the survivor, as one
// item (one burst rule over both ids), whatever order the events and the
// merge arrived in. Invented ids and times only.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createNoteRecord, mergeRecord } from '../names/records.js';
import { NameTable } from '../names/table.js';
import { combine, eventScore } from '../timescore/timescore.js';
import { expectScoresClose, testId } from './conformance.testing.js';
import { foldPending, foldWithNames } from './fold.js';
import { createMemoryStores } from './memory.js';
import type { EventInput } from './types.js';

const NOW = 1_800_000_000;
const S = testId('n', 'survivor');
const A = testId('n', 'aliasone');
const B = testId('n', 'aliastwo');
const X = testId('n', 'other');
const ITEMS = [S, A, B, X];
const KINDS = ['read', 'edit', 'mention'] as const;
const HALF_LIVES = { day: 86_400, week: 604_800 };

const eventArb = fc.record({
  item: fc.nat(ITEMS.length - 1),
  kind: fc.nat(KINDS.length - 1),
  // Close together, so the burst rule has bursts to collapse across ids.
  time: fc.integer({ min: NOW - 20_000, max: NOW - 1 }),
});

/** The names: three dangling targets for one name, then the merges, as a server makes them. */
function namesWith(merges: readonly string[]): NameTable {
  const t = new NameTable();
  let seq = 0;
  for (const id of [S, A, B, X]) {
    t.apply(createNoteRecord(id, null, id === X ? 'other' : 'topic'), ++seq);
  }
  for (const id of merges) {
    t.apply(mergeRecord({ id, object: 'note', parent: null, name: null }, S), ++seq);
  }
  return t;
}

const toEvent = (e: { item: number; kind: number; time: number }, i: number): EventInput => ({
  id: `e${i}`,
  kind: KINDS[e.kind] as (typeof KINDS)[number],
  item: ITEMS[e.item] as string,
  time: e.time,
  client: 'c',
});

/** The canonical fold of `events`, each counted for the note it resolves to in `names`. */
async function expected(events: readonly EventInput[], names: NameTable, window: number) {
  const s = createMemoryStores({ now: () => NOW });
  const sorted = [...events].sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : 1));
  if (sorted.length > 0) await s.events.append(sorted);
  await foldPending(s.events, s.scores, {
    halfLives: HALF_LIVES,
    burstWindow: window,
    canonical: true,
    resolve: (id) => names.resolveAlias(id),
  });
  return s.scores.getAll();
}

describe('scores under merged ids', () => {
  it('are the same whatever order the events and the merges arrive in (property)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(eventArb, { maxLength: 40 }),
        fc.subarray([A, B]),
        fc.array(fc.nat(), { minLength: 4, maxLength: 4 }),
        fc.constantFrom(0, 3600),
        fc.array(fc.boolean(), { minLength: 50, maxLength: 50 }),
        async (drafts, merges, at, window, folds) => {
          const events = drafts.map(toEvent);
          const final = namesWith(merges);
          const want = await expected(events, final, window);
          // Arrival: the events in the order drawn, the merges at drawn points,
          // folding after some of the steps.
          const s = createMemoryStores({ now: () => NOW });
          const arrived: string[] = [];
          let step = 0;
          const fold = () =>
            foldWithNames(s.events, s.scores, s.indexMeta, namesWith(arrived), {
              halfLives: HALF_LIVES,
              burstWindow: window,
            });
          for (let i = 0; i <= events.length; i++) {
            for (const [k, id] of merges.entries()) {
              if ((at[k] as number) % (events.length + 1) === i && !arrived.includes(id)) {
                arrived.push(id);
              }
            }
            if (folds[step++ % folds.length]) await fold();
            if (i < events.length) await s.events.append([events[i] as EventInput]);
          }
          for (const id of merges) if (!arrived.includes(id)) arrived.push(id);
          await fold();
          expectScoresClose(await s.scores.getAll(), want);
          // An alias keeps no scores of its own.
          for (const id of merges) expect(await s.scores.getItem(id)).toBeUndefined();
        },
      ),
      { numRuns: 300 },
    );
  });

  it('changes no other note’s scores, and combines the two histories with logsumexp', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(eventArb, { maxLength: 30 }), async (drafts) => {
        const events = drafts.map(toEvent);
        const unmerged = await expected(events, namesWith([]), 0);
        const merged = await expected(events, namesWith([A]), 0);
        // Every note but the two merged ones is untouched.
        for (const id of [B, X]) expect(merged.get(id)).toEqual(unmerged.get(id));
        expect(merged.has(A)).toBe(false);
        // The survivor's score is the combine of both histories', per kind and half-life.
        const s = unmerged.get(S);
        const a = unmerged.get(A);
        const m = merged.get(S);
        for (const hl of Object.keys(HALF_LIVES)) {
          for (const kind of KINDS) {
            const want = combine(s?.[hl]?.[kind] ?? -Infinity, a?.[hl]?.[kind] ?? -Infinity);
            const got = m?.[hl]?.[kind] ?? -Infinity;
            if (want === -Infinity) expect(got).toBe(-Infinity);
            else expect(Math.abs(got - want)).toBeLessThan(1e-9 * Math.max(1, Math.abs(want)));
          }
        }
      }),
      { numRuns: 200 },
    );
  });

  it('applies one burst rule across the alias and the survivor', async () => {
    const events: EventInput[] = [
      { id: 'x1', kind: 'edit', item: S, time: NOW - 3000, client: 'c' },
      { id: 'x2', kind: 'edit', item: A, time: NOW - 2000, client: 'c' },
    ];
    const merged = await expected(events, namesWith([A]), 3600);
    const once = eventScore(1, NOW - 3000, HALF_LIVES.day);
    expect(merged.get(S)?.day?.edit).toBeCloseTo(once, 9);
    const apart = await expected(events, namesWith([]), 3600);
    expect(apart.get(A)?.day?.edit).toBeDefined();
  });
});
