import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createEngine } from '../engine/index.js';
import { createFolderRecord, createNoteRecord } from '../names/records.js';
import { parseBrainConfig } from '../storage/config.js';
import { createMemoryTextStore } from '../storage/content.js';
import { createMemoryStores } from '../storage/memory.js';
import { SYNC_LIMITS, protocolProblem, syncPathProblem } from './protocol.js';
import {
  BatchRequestSchema,
  CHECKS,
  NamesResponseSchema,
  SyncRequestSchema,
  SyncResponseSchema,
  fitsUtf8,
  issueMessage,
  parseWith,
} from './schema.js';

const A = 'n_a000000000000000';
const B = 'n_b000000000000000';
const F = 'f_mem0s00000000000';
const HASH = 'a'.repeat(64);

const write = { seq: 2, op: 'write', id: A, baseHash: null, text: 'secret text' };
const name = {
  seq: 1,
  op: 'name',
  id: 'entry-1',
  time: 1_800_000_000,
  record: createNoteRecord(A, 'f_root', 'Alpha'),
};
const refused = (input: unknown) => {
  const r = parseWith(SyncRequestSchema, input);
  if (r.ok) throw new Error('accepted');
  return r.issue;
};

describe('the protocol marker', () => {
  it('serves version 2 only, and says plainly what to do otherwise', () => {
    expect(protocolProblem('2')).toBeNull();
    expect(protocolProblem(' 2 ')).toBeNull();
    for (const old of [null, undefined, '', '1', '3']) {
      expect(protocolProblem(old)).toMatch(/protocol 2.*update somememos/);
    }
  });
});

describe('the sync request schema', () => {
  it('accepts a minimal request and fills in the lists', () => {
    expect(parseWith(SyncRequestSchema, { since: 0 })).toEqual({
      ok: true,
      value: { since: 0, ops: [], events: [], changes: [] },
    });
  });

  it('accepts a queue of name, write and delete ops in seq order', () => {
    const r = parseWith(SyncRequestSchema, {
      since: 4,
      client: 'phone',
      ops: [name, write, { seq: 3, op: 'delete', id: B, baseHash: HASH }],
      events: [{ id: 'e', kind: 'read', item: A, time: 1, client: 'phone' }],
      changes: [
        { id: 'c', time: 1, client: 'phone', message: null, op: null, notes: [A], conflictOf: B },
      ],
    });
    expect(r.ok).toBe(true);
  });

  it('refuses a version 1 request plainly', () => {
    const old = {
      since: 0,
      edits: [{ id: 'e1', op: 'write', path: 'memos/a.md', baseHash: null, text: '' }],
    };
    expect(issueMessage(refused(old))).toBe('the request: unknown field "edits"');
    const oldEvent = {
      since: 0,
      events: [{ id: 'e', kind: 'read', item: 'memos/a.md', time: 1, client: 'c' }],
    };
    expect(issueMessage(refused(oldEvent))).toMatch(/event 1, item: must be a note id/);
    const rename = {
      since: 0,
      events: [{ id: 'r', kind: 'rename', item: A, to: B, time: 1, client: 'c' }],
    };
    expect(refused(rename).path?.map((p) => p.key)).toEqual(['events', 0, 'kind']);
  });

  it('refuses ops out of seq order, merges, and malformed records', () => {
    expect(refused({ since: 0, ops: [write, name] }).expected).toBe(CHECKS.order);
    expect(refused({ since: 0, ops: [{ ...name, seq: 0 }] }).path?.map((p) => p.key)).toEqual([
      'ops',
      0,
      'seq',
    ]);
    const merge = { op: 'merge', id: A, object: 'note', parent: null, name: null, into: B };
    expect(refused({ since: 0, ops: [{ ...name, record: merge }] }).expected).toBe(CHECKS.entry);
    for (const record of [
      { ...name.record, name: 'a/b' },
      { ...name.record, id: F },
      { ...name.record, parent: A },
      { ...createFolderRecord(F, 'f_root', 'memos'), target: A },
      { ...name.record, extra: true },
    ]) {
      expect(refused({ since: 0, ops: [{ ...name, record }] }).path?.[0]?.key).toBe('ops');
    }
    expect(
      refused({ since: 0, ops: [{ ...write, id: 'memos/a.md' }] }).path?.map((p) => p.key),
    ).toEqual(['ops', 0, 'id']);
  });

  it('takes only JSON objects: never an array, never a prototype key', () => {
    expect(refused([]).path).toBeUndefined();
    expect(refused({ since: 0, ops: [[]] }).path?.map((p) => p.key)).toEqual(['ops', 0]);
    expect(refused({ since: 0, changes: [[]] }).path?.map((p) => p.key)).toEqual(['changes', 0]);
    for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      const issue = refused(JSON.parse(`{"since":0,"${key}":{}}`));
      expect(issueMessage(issue)).toBe(`the request: unknown field "${key}"`);
    }
  });

  it('counts a list before looking at its entries', () => {
    const issue = refused({ since: 0, events: Array(SYNC_LIMITS.maxEvents + 1).fill('junk') });
    expect(issue.expected).toBe(CHECKS.count);
    expect(refused({ since: 0, ops: Array(SYNC_LIMITS.maxOps + 1).fill('junk') }).expected).toBe(
      CHECKS.count,
    );
  });

  it('tags the note size check', () => {
    const big = 'é'.repeat(SYNC_LIMITS.maxNoteBytes / 2 + 1);
    expect(refused({ since: 0, ops: [{ ...write, text: big }] }).expected).toBe(CHECKS.noteSize);
  });

  it('never repeats a refused value in its message', () => {
    for (const bad of [
      { since: 0, client: 'secret token' },
      { since: 0, ops: [{ ...write, baseHash: 'secret token' }] },
      { since: 0, ops: [{ ...write, id: 'secret token' }] },
      { since: 0, ops: [{ ...write, op: 'secret token' }] },
      { since: 0, ops: [{ ...name, record: { ...name.record, name: 'secret/token' } }] },
      { since: 0, events: [{ id: 'x', kind: 'secret token', item: A, time: 1, client: 'c' }] },
      { since: 'secret token' },
    ]) {
      expect(issueMessage(refused(bad))).not.toContain('secret');
    }
  });

  it('refuses a path with a lone surrogate (it has no UTF-8 form)', () => {
    expect(syncPathProblem('memos/\ud800.md')).toMatch(/Unicode/);
    expect(syncPathProblem('memos/\udc00x.md')).toMatch(/Unicode/);
    expect(syncPathProblem('memos/🌱.md')).toBeNull();
  });
});

describe('the change-set schema', () => {
  const parse = (input: unknown) => parseWith(BatchRequestSchema, input);
  it('takes visible text with the revision it was rendered at, by id or by path', () => {
    expect(
      parse({
        asOf: 9,
        message: 'update',
        ops: [
          { op: 'write', id: A, baseHash: HASH, text: '[[Beta]]' },
          { op: 'write', path: 'memos/New.md', baseHash: null, text: 'new' },
          { op: 'delete', id: B, baseHash: HASH },
          { op: 'move', id: A, to: 'archive/Alpha.md' },
          { op: 'move', id: F, to: 'notes/memos' },
        ],
      }).ok,
    ).toBe(true);
  });

  it('refuses a write naming both or neither, a bad move target, and a missing asOf', () => {
    const op = { op: 'write', baseHash: null, text: '' };
    expect(parse({ asOf: 1, ops: [{ ...op, id: A, path: 'memos/a.md' }] }).ok).toBe(false);
    expect(parse({ asOf: 1, ops: [op] }).ok).toBe(false);
    expect(parse({ ops: [{ ...op, id: A }] }).ok).toBe(false);
    const badMoves = [
      { op: 'move', id: A, to: 'archive/Alpha' }, // a note's path ends in .md
      { op: 'move', id: A, to: '../Alpha.md' },
      { op: 'move', id: F, to: '' },
      { op: 'move', id: F, to: '.git' },
    ];
    for (const move of badMoves) {
      const r = parse({ asOf: 1, ops: [move] });
      expect(r.ok, JSON.stringify(move)).toBe(false);
    }
  });
});

describe('fitsUtf8', () => {
  it('agrees with encoding the text', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 40 }), fc.nat(120), (text, max) => {
        expect(fitsUtf8(text, max)).toBe(new TextEncoder().encode(text).length <= max);
      }),
    );
  });
});

describe('the sync response schema', () => {
  it('ignores fields a newer server adds, and fills in what an older one leaves out', () => {
    const parsed = parseWith(SyncResponseSchema, { mutation: 3, extra: true, results: [] });
    expect(parsed).toEqual({
      ok: true,
      value: {
        mutation: 3,
        more: false,
        results: [],
        names: [],
        notes: [],
        events: [],
        changes: [],
      },
    });
  });

  it('reads names, notes by id, and results with reasons it may not know', () => {
    const parsed = parseWith(SyncResponseSchema, {
      protocol: 2,
      mutation: 7,
      results: [
        { seq: 1, status: 'applied', mutation: 6, name: 'Alpha.conflict-phone-2027-01-15' },
        { seq: 2, status: 'rejected', reason: 'some-future-reason' },
        { seq: 3, status: 'conflict', currentHash: HASH, currentText: 'theirs' },
      ],
      names: [
        {
          mutation: 6,
          id: 'entry-1',
          time: 1,
          client: 'phone',
          record: {
            op: 'merge',
            id: F,
            object: 'folder',
            parent: null,
            name: null,
            into: 'f_root',
          },
        },
      ],
      notes: [
        { id: A, hash: HASH, text: `[[id:${B}]]` },
        { id: B, deleted: true },
      ],
    });
    expect(parsed.ok).toBe(true);
    const bad = parseWith(SyncResponseSchema, {
      mutation: 1,
      notes: [{ path: 'memos/a.md', hash: HASH, text: '' }],
    });
    expect(bad.ok).toBe(false);
  });

  it('reads the names route', () => {
    expect(parseWith(NamesResponseSchema, { mutation: 0 })).toEqual({
      ok: true,
      value: { mutation: 0, names: [] },
    });
  });

  it('makes applySync refuse a malformed response without repeating its text', async () => {
    const now = () => 1_800_000_000;
    const engine = createEngine({
      stores: createMemoryStores({ now }),
      text: createMemoryTextStore({ now }),
      config: parseBrainConfig({ clientId: 'phone' }),
      now,
    });
    await engine.index();
    const prepared = await engine.prepareSync();
    const bad = {
      more: false,
      results: [],
      notes: [{ id: A, hash: 'nope', text: 'secret text' }],
      events: [],
      changes: [],
    };
    const error = await engine.applySync(prepared, bad as never).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ code: 'invalid-argument' });
    expect((error as Error).message).toMatch(/malformed \(/);
    expect((error as Error).message).not.toContain('secret');
  });
});
