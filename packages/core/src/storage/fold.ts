// Folding the event log into scores (PLAN.md section 4, "The event log";
// IMPLEMENTATION.md task 1.3). Pure logic over the storage interfaces.
//
// Each event adds value 1 to the log score of its (item, kind, half-life),
// unweighted, where the item is the event's note id. Name entries carry no
// score: a rename changes a name, never an id, so nothing ever moves a score
// (PLAN.md section 4, "Identity"). They advance the cursor and are otherwise
// skipped. Entries are folded in seq order, batch by batch; each batch is
// written together with the new cursor in one atomic `applyFold`, so a crash
// never counts an entry twice and the next fold resumes where the last one
// committed.
//
// The burst rule (`burstWindow`, ./burst.ts). Of one item's events of one
// kind, an event counts only if it is at least the window after the last
// counted one. The canonical fold decides this over the whole log at once
// (`countBursts`). An incremental fold decides each event from the last
// counted time of its (item, kind), which the score store keeps beside the
// scores (`'last'` ops, `ScoreStore.burstState`). That is exact as long as
// each group's events arrive in time order, which they do for events logged
// locally. An event dated before its group's last counted one (a late event
// from sync or an import) breaks it, and makes the fold replace the scores
// with a canonical refold of the whole log, in one atomic batch checked
// against the cursor. So the result is a function of the set of events, never
// of their arrival order. With a window of 0 none of this runs.
//
// Merged ids (PLAN.md section 4: the server merges two replicas' dangling
// targets for one name, the later an alias of the first). Events logged
// against the alias keep its id: the log is append-only. With `resolve`, each
// event counts for the note its item resolves to, so the survivor's scores
// hold both histories, folded as one item: one burst rule over both ids (two
// edits within the window, one under each id, count once), combined per kind
// and half-life with logsumexp, unweighted. A merge is a change of `resolve`,
// so it refolds the whole log (`foldWithNames`), as the burst rule needs:
// the result is a function of the events and the merges, never of the order
// they arrived in. An alias keeps no scores of its own.
//
// Within a batch, contributions to the same score are summed with
// `timescore.combineAll` before they are combined into the stored score with
// `timescore.combine`. So incremental folding and a full rebuild agree to
// rounding (a few ulps of the log score), not bit for bit.

import { HALF_LIVES } from '../timescore/halfLives.js';
import { EVENT_KINDS, type EventKind } from '../timescore/kinds.js';
import { combineAll, eventScore } from '../timescore/timescore.js';
import type { NameView } from '../names/table.js';
import { assertValidBurstWindow, burstDecision, burstKey, countBursts } from './burst.js';
import {
  BurstWindowMismatchError,
  FoldConflictError,
  HalfLifeMismatchError,
  type EventLog,
  type HalfLives,
  type LogEntry,
  type MetaStore,
  type NoteId,
  type ScoreOp,
  type ScoreStore,
  type StoredEvent,
} from './types.js';
import { assertValidHalfLives, foldBurstWindow, sameHalfLives } from './validate.js';

export interface FoldPendingOptions {
  /** Half-lives in seconds, by name. Default `timescore.HALF_LIVES`. */
  readonly halfLives?: HalfLives;
  /** Log entries per atomic batch. Default 5000. */
  readonly batchSize?: number;
  /**
   * The burst rule's window in seconds (./burst.ts): of one item's events of
   * one kind, an event counts only if it is at least this long after the
   * last counted one. Default 0: off, every event counts. A brain's config
   * sets it (`BrainConfig.burstWindow`, default `DEFAULT_BURST_WINDOW`); pass
   * `foldOptions(config)`. It is recorded with the scores like the
   * half-lives, and a different value rebuilds them.
   */
  readonly burstWindow?: number;
  /**
   * When the stored scores were folded with other half-lives or another
   * burst window: `'rebuild'` (default) replaces them with a refold of the whole
   * log; `'throw'` throws `HalfLifeMismatchError` or `BurstWindowMismatchError`.
   */
  readonly onHalfLifeMismatch?: 'rebuild' | 'throw';
  /**
   * How many times to retry after another folder committed first
   * (`FoldConflictError`). Default 1000.
   */
  readonly maxConflictRetries?: number;
  /**
   * Start by replacing the stored scores with the canonical fold of the
   * whole log, in one atomic batch. `rebuildScores` folds this way. Entries
   * appended meanwhile then fold incrementally. `batchSize` does not apply to
   * the canonical batch (its ops are per item, not per event).
   */
  readonly canonical?: boolean;
  /**
   * The note an event's item counts for (an alias's survivor; see the top of
   * this file). Default: the item itself. Folding with a different `resolve`
   * than the stored scores were folded with needs a canonical refold
   * (`foldWithNames` does that).
   */
  readonly resolve?: (item: NoteId) => NoteId;
}

export interface FoldResult {
  /** Events folded by this call. */
  readonly events: number;
  /** The stored cursor afterwards: the seq of the last entry folded. */
  readonly cursor: number;
  /** Batches this call committed. */
  readonly batches: number;
  /** True when stored scores were refolded because the half-lives or the burst window changed. */
  readonly rebuilt: boolean;
  /**
   * True when (with the burst rule) a late event made this call replace the
   * scores with the whole log folded canonically (see the top of this file).
   */
  readonly refolded?: boolean;
  /** How many batches were discarded because another folder got there first. */
  readonly conflicts: number;
  /**
   * Of `events`, how many the burst rule dropped (counted nothing). Present
   * only when folding with a burst window > 0.
   */
  readonly collapsed?: number;
}

export const DEFAULT_FOLD_BATCH_SIZE = 5000;

/** One batch's ops, ready for `applyFold`, and what it counted. */
interface BatchPlan {
  readonly ops: ScoreOp[];
  readonly toCursor: number;
  readonly events: number;
  /** Events the burst rule dropped. */
  readonly collapsed: number;
}

/** Collects `add` contributions per (item, kind, half-life) until flushed. */
class Contributions {
  private readonly halfLives: HalfLives;
  private readonly names: readonly string[];
  // item -> "kind\0halfLife" -> contributions
  private pending = new Map<NoteId, Map<string, number[]>>();

  constructor(halfLives: HalfLives, names: readonly string[]) {
    this.halfLives = halfLives;
    this.names = names;
  }

  add(item: NoteId, kind: EventKind, time: number): void {
    let byKey = this.pending.get(item);
    if (!byKey) this.pending.set(item, (byKey = new Map()));
    for (const name of this.names) {
      const key = `${kind}\0${name}`;
      let list = byKey.get(key);
      if (!list) byKey.set(key, (list = []));
      list.push(eventScore(1, time, this.halfLives[name] as number));
    }
  }

  flush(ops: ScoreOp[]): void {
    for (const [item, byKey] of this.pending) {
      for (const [key, list] of byKey) {
        const [kind, halfLife] = key.split('\0') as [EventKind, string];
        ops.push({ type: 'add', item, kind, halfLife, logScore: combineAll(list) });
      }
    }
    this.pending = new Map();
  }
}

const isEvent = (e: LogEntry): e is StoredEvent => e.kind !== 'name';

/** A batch without the burst rule: every event counts. */
function plainBatch(
  entries: readonly LogEntry[],
  halfLives: HalfLives,
  names: readonly string[],
  resolve: (item: NoteId) => NoteId,
): BatchPlan {
  const ops: ScoreOp[] = [];
  const pending = new Contributions(halfLives, names);
  let events = 0;
  for (const entry of entries) {
    if (!isEvent(entry)) continue;
    pending.add(resolve(entry.item), entry.kind, entry.time);
    events++;
  }
  pending.flush(ops);
  const toCursor = (entries[entries.length - 1] as LogEntry).seq;
  return { ops, toCursor, events, collapsed: 0 };
}

/**
 * The canonical fold of the whole log as one batch (`reset`): every event,
 * and, with a burst window, only the events `countBursts` counts, with each
 * group's last counted time. Applied atomically in place of the stored
 * scores, so no other folder ever sees, or builds on, a partial refold. The
 * ops are one per (item, kind, half-life), however long the log.
 */
async function canonicalBatch(
  log: EventLog,
  window: number,
  halfLives: HalfLives,
  names: readonly string[],
  resolve: (item: NoteId) => NoteId,
): Promise<BatchPlan> {
  const all = await log.readAfter(0);
  const events = all.filter(isEvent).map((e) => ({ ...e, item: resolve(e.item) }));
  const counted =
    window > 0
      ? countBursts(
          events.map((e) => ({ key: burstKey(e.kind, e.item), time: e.time })),
          window,
        ).counted
      : null;
  const ops: ScoreOp[] = [];
  const pending = new Contributions(halfLives, names);
  const last = new Map<string, { item: NoteId; kind: EventKind; time: number }>();
  let collapsed = 0;
  events.forEach((e, i) => {
    if (counted && !counted[i]) {
      collapsed++;
      return;
    }
    pending.add(e.item, e.kind, e.time);
    if (counted) {
      const key = burstKey(e.kind, e.item);
      const was = last.get(key);
      if (!was || was.time < e.time) last.set(key, { item: e.item, kind: e.kind, time: e.time });
    }
  });
  pending.flush(ops);
  for (const { item, kind, time } of last.values()) ops.push({ type: 'last', item, kind, time });
  return { ops, toCursor: all.at(-1)?.seq ?? 0, events: events.length, collapsed };
}

/**
 * An incremental batch with the burst rule, deciding each event from the
 * stored last counted time of its (item, kind) (`burstDecision`). Returns
 * `'refold'` when that cannot be exact: an event dated before its group's
 * last counted event (it arrived late, through sync or an import).
 */
async function incrementalBurstBatch(
  raw: readonly LogEntry[],
  scores: ScoreStore,
  window: number,
  halfLives: HalfLives,
  names: readonly string[],
  resolve: (item: NoteId) => NoteId,
): Promise<BatchPlan | 'refold'> {
  const entries = raw.map((e) => (isEvent(e) ? { ...e, item: resolve(e.item) } : e));
  const state = new Map<string, number>(); // burstKey -> last counted time
  const items = [...new Set(entries.filter(isEvent).map((e) => e.item))];
  if (items.length > 0) {
    for (const [item, kinds] of await scores.burstState(items)) {
      for (const kind of EVENT_KINDS) {
        const t = kinds[kind];
        if (t !== undefined) state.set(burstKey(kind, item), t);
      }
    }
  }
  const ops: ScoreOp[] = [];
  const pending = new Contributions(halfLives, names);
  const dirty = new Map<string, { item: NoteId; kind: EventKind }>();
  let events = 0;
  let collapsed = 0;
  for (const entry of entries) {
    if (!isEvent(entry)) continue;
    const key = burstKey(entry.kind, entry.item);
    const decision = burstDecision(state.get(key), entry.time, window);
    if (decision === 'late') return 'refold';
    events++;
    if (decision === 'drop') {
      collapsed++;
      continue;
    }
    state.set(key, entry.time);
    dirty.set(key, { item: entry.item, kind: entry.kind });
    pending.add(entry.item, entry.kind, entry.time);
  }
  pending.flush(ops);
  for (const [key, { item, kind }] of dirty) {
    ops.push({ type: 'last', item, kind, time: state.get(key) as number });
  }
  const toCursor = (entries[entries.length - 1] as LogEntry).seq;
  return { ops, toCursor, events, collapsed };
}

/**
 * Folds every log entry after the stored cursor into the score store, in
 * batches, each committed atomically with the cursor. Safe to run from
 * several processes at once: a batch computed from a cursor that another
 * folder has since advanced is discarded and recomputed.
 *
 * The invariant every committed state keeps: the stored scores at cursor `c`
 * are the canonical fold of the log's entries through seq `c`. An
 * incremental batch keeps it whenever its events can be decided from the
 * burst state; otherwise, and when the half-lives or burst window changed,
 * the fold replaces the scores with the canonical fold of the whole log in
 * one atomic batch (`canonicalBatch`), checked against the cursor like any
 * other. A refold is never split into batches, and never follows a separate
 * `clear()`, so a concurrent folder's batch cannot land between its steps.
 */
export async function foldPending(
  log: EventLog,
  scores: ScoreStore,
  options: FoldPendingOptions = {},
): Promise<FoldResult> {
  const halfLives: HalfLives = options.halfLives ?? HALF_LIVES;
  assertValidHalfLives(halfLives);
  const window = options.burstWindow ?? 0;
  assertValidBurstWindow(window);
  const batchSize = options.batchSize ?? DEFAULT_FOLD_BATCH_SIZE;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new RangeError(`batchSize must be a positive integer, not ${batchSize}`);
  }
  const maxRetries = options.maxConflictRetries ?? 1000;
  const names = Object.keys(halfLives);
  const resolve = options.resolve ?? ((item: NoteId) => item);

  let events = 0;
  let batches = 0;
  let conflicts = 0;
  let collapsed = 0;
  let rebuilt = false;
  let refolded = false;
  /** The next batch must be the canonical fold of the whole log. */
  let canonical = options.canonical ?? false;

  for (;;) {
    const state = await scores.foldState();
    if (state.halfLives && !sameHalfLives(state.halfLives, halfLives)) {
      if (options.onHalfLifeMismatch === 'throw') {
        throw new HalfLifeMismatchError(state.halfLives, halfLives);
      }
      canonical = true;
      rebuilt = true;
    } else if (state.halfLives && foldBurstWindow(state) !== window) {
      if (options.onHalfLifeMismatch === 'throw') {
        throw new BurstWindowMismatchError(foldBurstWindow(state), window);
      }
      canonical = true;
      rebuilt = true;
    }

    let batch: BatchPlan | 'refold';
    let reset = false;
    if (canonical) {
      batch = await canonicalBatch(log, window, halfLives, names, resolve);
      reset = true;
    } else {
      const entries = await log.readAfter(state.cursor, { limit: batchSize });
      if (entries.length === 0) {
        return {
          events,
          cursor: state.cursor,
          batches,
          rebuilt,
          ...(refolded ? { refolded } : {}),
          conflicts,
          ...(window > 0 ? { collapsed } : {}),
        };
      }
      batch =
        window > 0
          ? await incrementalBurstBatch(entries, scores, window, halfLives, names, resolve)
          : plainBatch(entries, halfLives, names, resolve);
    }
    if (batch === 'refold') {
      canonical = true;
      refolded = true;
      continue;
    }

    try {
      await scores.applyFold({
        fromCursor: state.cursor,
        toCursor: batch.toCursor,
        halfLives,
        ...(window > 0 ? { burstWindow: window } : {}),
        ...(reset ? { reset: true } : {}),
        ops: batch.ops,
      });
    } catch (error) {
      if (error instanceof FoldConflictError) {
        if (++conflicts > maxRetries) throw error;
        continue;
      }
      throw error;
    }
    if (reset) {
      // The canonical fold replaced everything: it counts the whole log.
      events = batch.events;
      collapsed = batch.collapsed;
      canonical = false;
    } else {
      events += batch.events;
      collapsed += batch.collapsed;
    }
    batches++;
  }
}

/**
 * Replaces the stored scores with the whole log folded again, canonically
 * and atomically, so every copy with the same events gets the same scores.
 * Entries appended meanwhile are folded after it.
 */
export async function rebuildScores(
  log: EventLog,
  scores: ScoreStore,
  options: FoldPendingOptions = {},
): Promise<FoldResult> {
  const result = await foldPending(log, scores, { ...options, canonical: true });
  return { ...result, rebuilt: true };
}

/** Derived meta: the merges the stored scores were folded with (`foldWithNames`). */
export const META_FOLD_ALIASES = 'fold.aliases';

/** The note merges a view holds, as one string: alias:survivor, sorted. */
function mergesOf(view: NameView): string {
  return view
    .aliases()
    .filter((a) => a.object === 'note')
    .map((a) => `${a.id}:${view.resolveAlias(a.id)}`)
    .sort()
    .join(',');
}

/**
 * Folds the log with each event counting for the note its item resolves to
 * in `view` (see the top of this file), recording in `indexMeta` (derived
 * meta, cleared with the scores) which merges the scores hold. When the
 * merges changed since, the whole log is refolded canonically. `canonical`
 * in `options` refolds in any case.
 */
export async function foldWithNames(
  log: EventLog,
  scores: ScoreStore,
  indexMeta: MetaStore,
  view: NameView,
  options: FoldPendingOptions = {},
): Promise<FoldResult> {
  const merges = mergesOf(view);
  const stored = (await indexMeta.get(META_FOLD_ALIASES)) ?? '';
  const state = await scores.foldState();
  // Scores with nothing folded yet hold no merges, whatever was recorded.
  const changed = merges !== stored && state.cursor > 0;
  const resolve = (item: NoteId) => view.resolveAlias(item);
  const result = await foldPending(log, scores, {
    ...options,
    resolve,
    ...(changed ? { canonical: true } : {}),
  });
  if (merges !== stored) await indexMeta.set(META_FOLD_ALIASES, merges);
  return changed ? { ...result, rebuilt: true } : result;
}
