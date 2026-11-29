// `POST /api/brains/{brain}/changes` (core `sync.BatchRequest`): several
// writes, deletes and moves from a remote client as one change set, in
// visible text read back at the request's `asOf` (a mutation number: the
// names revision the client's files were rendered at). Runs inside
// `BrainService.withBrain`:
//
// 0. An op naming anything in excluded territory (by id, by path, or through
//    a link to an excluded note) refuses the whole set with 403 `excluded`,
//    before anything about that note is read: no id, path, hash or text.
// 1. Every write and delete is checked against the notes as they are. A
//    stale base on any of them refuses the whole set (409, each stale note
//    with the server's version as visible text, rendered at the names of the
//    response's `mutation`); nothing is written. A write whose text the
//    server already has (a retried request: the note's stored form renders
//    to exactly this text at `asOf`) is `unchanged`, as is the delete of a
//    note already gone.
// 2. The rest run in order through the server's engine (`saveNote`,
//    `deleteNote`, `move`), which reads the text back at `asOf`, logs the
//    edit and mention events, and writes the names. A move the names refuse
//    (a taken name, a folder into itself) or a write to a source refuses the
//    whole set the same way (409, `rejected` with a reason), and the
//    transaction rolls back.
// 3. The change records the engine wrote, one per op, are replaced by one
//    with the request's message and every note touched, so the set is one
//    change record. `withBrain` then makes one git commit (texts and
//    `names.json`), whose names and note versions take one range of
//    mutation numbers.

import { engine as coreEngine, markdown, names, storage, sync } from '@somememos/core';
import type { BrainContext } from './brains.js';
import { HttpError } from './errors.js';
import { batchCodes, parseRequest } from './requests.js';
import { isExcludedRef, subtreePathProblem } from './server-names.js';

/** A change set some op of which the names refused: the request rolls back, and the route answers 409. */
export class BatchRejected extends Error {
  override name = 'BatchRejected';
  readonly result: sync.BatchResult;
  constructor(result: sync.BatchResult) {
    super('the change set was refused');
    this.result = result;
  }
}

/**
 * Validates a batch body: its shape, paths and sizes (`sync.BatchRequestSchema`),
 * then that no note is named by two ops (by id, or by path for new notes).
 * Roles are checked when it runs.
 */
export function parseBatch(body: unknown): sync.BatchRequest {
  const batch = parseRequest(sync.BatchRequestSchema, body, batchCodes);
  const used = new Set<string>();
  batch.ops.forEach((op, i) => {
    const key = op.op === 'write' && op.id === undefined ? `path:${op.path}` : `id:${op.id}`;
    if (used.has(key)) {
      throw new HttpError(400, 'invalid-request', `op ${i + 1}: a note may appear in only one op`);
    }
    used.add(key);
  });
  return batch;
}

const REASONS: Partial<Record<coreEngine.EngineErrorCode, storage.RejectReason>> = {
  exists: 'name-taken',
  cycle: 'cycle',
  'source-immutable': 'source-immutable',
  'not-empty': 'invalid',
};

/** Applies a validated batch to a held brain (see the top of this file). `mutation` is filled in by the route. */
export async function applyBatch(
  ctx: BrainContext,
  batch: sync.BatchRequest,
): Promise<sync.BatchResult> {
  const revision = await ctx.revisionAt(batch.asOf);
  const { table } = await ctx.names();
  const then = table.asOf(batch.asOf);
  const current = async (id: string | null) => {
    const stored = id === null ? undefined : await ctx.text.read(id);
    return stored === undefined
      ? { stored: null, hash: null }
      : { stored, hash: await storage.contentHash(stored) };
  };
  const visible = (stored: string | null) => (stored === null ? null : names.render(stored, table));

  // --- 0. Nothing in excluded territory, by any name (see the top of this file).
  const classifier = markdown.createRoleClassifier(ctx.config.roles);
  const excludedPath = (path: string) => classifier.classify(path)?.role === 'excluded';
  const refused = () =>
    new HttpError(403, 'excluded', 'a change in the set names something excluded from somememos');
  for (const op of batch.ops) {
    const id =
      op.op === 'write' && op.id === undefined
        ? (then.lookupNote(op.path as string) ?? table.lookupNote(op.path as string))
        : op.id;
    if (
      id !== undefined &&
      (isExcludedRef(classifier, table, id) || isExcludedRef(classifier, then, id))
    ) {
      throw refused();
    }
    if (op.op === 'write' && op.path !== undefined && excludedPath(op.path)) throw refused();
    if (op.op === 'move') {
      const to = op.to;
      if (excludedPath(markdown.isMarkdownPath(to) ? to : `${to}/x.md`)) throw refused();
      // A folder moved takes everything inside it along: each path must still fit.
      const object = table.get(table.resolveAlias(op.id));
      if (object?.object === 'folder') {
        const problem = subtreePathProblem(table, object.id, to.replace(/\/+$/, ''));
        if (problem !== null) throw new HttpError(400, 'invalid-path', `to: ${problem}`);
      }
    }
  }

  // --- 1. Judge every write and delete against the notes as they are.
  const conflicts: sync.BatchConflict[] = [];
  const results: (sync.BatchOpResult | null)[] = [];
  /** The note each write names: by id, or the note its path named at `asOf`, or now. */
  const targets: (string | null)[] = [];
  for (const [index, op] of batch.ops.entries()) {
    if (op.op === 'move') {
      results.push(null);
      targets.push(op.id);
      continue;
    }
    const id =
      op.op === 'delete' || op.id !== undefined
        ? (op.id as string)
        : (then.lookupNote(op.path as string) ?? table.lookupNote(op.path as string) ?? null);
    targets.push(id);
    const here = await current(id);
    const path = id === null ? (op.op === 'write' ? (op.path ?? null) : null) : table.path(id);
    if (op.op === 'write') {
      if (here.stored !== null && names.render(here.stored, then) === op.text) {
        results.push({ op: 'write', id: id as string, path, status: 'unchanged', hash: here.hash });
        continue;
      }
      if (here.hash !== op.baseHash) {
        conflicts.push({
          index,
          id,
          path,
          status: 'stale',
          reason: null,
          currentHash: here.hash,
          currentText: visible(here.stored),
        });
      }
      results.push(null);
    } else {
      if (here.hash === null) {
        results.push({ op: 'delete', id: op.id, path: null, status: 'unchanged', hash: null });
      } else if (here.hash !== op.baseHash) {
        conflicts.push({
          index,
          id: op.id,
          path,
          status: 'stale',
          reason: null,
          currentHash: here.hash,
          currentText: visible(here.stored),
        });
        results.push(null);
      } else {
        results.push(null);
      }
    }
  }
  if (conflicts.length > 0) return { status: 'conflict', conflicts };

  // --- 2. Apply the rest in order through the engine.
  const changes: storage.ChangeRecord[] = [];
  const touched = new Set<string>();
  for (const [index, op] of batch.ops.entries()) {
    if (results[index] !== null) continue;
    const target = targets[index] ?? null;
    try {
      if (op.op === 'write') {
        const ref = target ?? (op.path as string);
        const saved = await ctx.engine.saveNote(ref, op.text, {
          baseHash: op.baseHash,
          asOf: revision,
          message: batch.message ?? null,
        });
        if (saved.status === 'conflict') {
          const here = await current(saved.id);
          throw new BatchRejected({
            status: 'conflict',
            conflicts: [
              {
                index,
                id: saved.id,
                path: saved.path,
                status: 'stale',
                reason: null,
                currentHash: here.hash,
                currentText: visible(here.stored),
              },
            ],
          });
        }
        if (saved.status === 'saved') {
          changes.push(saved.change);
          touched.add(saved.id);
        }
        results[index] = {
          op: 'write',
          id: saved.id,
          path: saved.path,
          status: saved.status === 'saved' ? 'applied' : 'unchanged',
          hash: saved.hash,
        };
      } else if (op.op === 'delete') {
        const deleted = await ctx.engine.deleteNote(op.id, { message: batch.message ?? null });
        changes.push(deleted.change);
        touched.add(deleted.id);
        results[index] = { op: 'delete', id: op.id, path: null, status: 'applied', hash: null };
      } else {
        const moved = await ctx.engine.move(op.id, op.to, {
          asOf: revision,
          message: batch.message ?? null,
        });
        changes.push(moved.change);
        for (const n of moved.change.notes) touched.add(n);
        results[index] = {
          op: 'move',
          id: moved.id,
          path: moved.to,
          status: 'applied',
          hash: null,
        };
      }
    } catch (error) {
      if (error instanceof coreEngine.EngineError && REASONS[error.code] !== undefined) {
        const id = op.op === 'write' ? target : op.id;
        throw new BatchRejected({
          status: 'conflict',
          conflicts: [
            {
              index,
              id,
              path: id === null ? (op.op === 'write' ? (op.path ?? null) : null) : table.path(id),
              status: 'rejected',
              reason: REASONS[error.code] as storage.RejectReason,
              currentHash: null,
              currentText: null,
            },
          ],
        });
      }
      throw error;
    }
  }
  const done = results as sync.BatchOpResult[];
  if (changes.length === 0) return { status: 'saved', change: null, results: done, mutation: 0 };

  // --- 3. One change record for the set.
  const seqs = changes.map((c) => c.seq).filter((s) => s > 0);
  if (seqs.length > 0) {
    await ctx.query(
      'DELETE FROM change_notes WHERE brain_id = $1 AND change_seq = ANY($2::int8[])',
      [ctx.brainId, seqs],
    );
    await ctx.query('DELETE FROM changes WHERE brain_id = $1 AND seq = ANY($2::int8[])', [
      ctx.brainId,
      seqs,
    ]);
  }
  const message = batch.message?.trim() ? batch.message.trim() : null;
  const input: storage.ChangeInput = {
    id: storage.newId(),
    time: ctx.now,
    client: ctx.config.clientId,
    message,
    op: storage.changeOp(message, ctx.config.changeOps),
    notes: storage.normalizeChangeNotes([...touched]),
    conflictOf: null,
  };
  await ctx.stores.events.appendChanges([input]);
  const stored = (await ctx.stores.events.changes({ since: input.time, limit: 50 })).find(
    (c) => c.id === input.id,
  );
  return {
    status: 'saved',
    change: stored ?? { ...input, conflictOf: null, seq: 0 },
    results: done,
    mutation: 0,
  };
}
