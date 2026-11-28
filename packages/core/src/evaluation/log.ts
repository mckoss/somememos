// The event log as the evaluation harness reads it, time-ordered, and the
// fold-time rules an experiment can switch on (PLAN.md section 4: rules such
// as counting a burst of saves as one edit are applied when the log is folded,
// so they stay tunable). Items are note ids (PLAN.md section 4, "Identity"): a
// rename never moves a score, so replay has nothing to follow.

import { assertValidBurstWindow, burstKey, countBursts } from '../storage/burst.js';
import type { EventKind } from '../timescore/kinds.js';

/** An event. `storage.StoredEvent` and `storage.EventInput` fit. */
export interface ReplayEvent {
  readonly kind: EventKind;
  readonly item: string;
  readonly time: number;
  readonly seq?: number;
}

/**
 * A name entry (`storage.StoredName` fits): replay skips it, since names
 * never touch scores. Accepted so a host can pass the log as it reads it.
 */
export interface ReplayName {
  readonly kind: 'name';
  readonly time: number;
  readonly seq?: number;
}

export type ReplayEntry = ReplayEvent | ReplayName;

/** True for an event (not a name entry). */
export function isEvent(entry: ReplayEntry): entry is ReplayEvent {
  return entry.kind !== 'name';
}

/**
 * The events in replay order: by time, then by `seq` when given, then in
 * input order. Name entries are left out.
 */
export function timeOrdered(entries: readonly ReplayEntry[]): ReplayEvent[] {
  return entries
    .filter(isEvent)
    .map((entry, i) => ({ entry, i }))
    .sort(
      (a, b) => a.entry.time - b.entry.time || (a.entry.seq ?? 0) - (b.entry.seq ?? 0) || a.i - b.i,
    )
    .map(({ entry }) => entry);
}

/** The burst rule. `window = 0` turns it off. */
export interface BurstOptions {
  /**
   * Seconds. Of one item's events of one kind, an event less than this after
   * the last counted one is dropped (`storage.countBursts`).
   */
  readonly window: number;
  /** Kinds the rule applies to. Default: every kind (as the live fold does). */
  readonly kinds?: readonly EventKind[];
}

/**
 * Collapses bursts with the same rule, and the same code, as the live fold
 * (`storage.countBursts`, `BrainConfig.burstWindow`): of the events of one
 * kind on one item, keep an event when it is at least `window` seconds after
 * the last kept one; drop it otherwise. So a burst is counted once, at its
 * first event, and a long session of saves counts once per `window`. Accepts
 * entries in any order and returns the kept events in input order (name
 * entries left out).
 */
export function collapseBursts(
  entries: readonly ReplayEntry[],
  options: BurstOptions,
): ReplayEvent[] {
  const { window } = options;
  assertValidBurstWindow(window);
  const events = entries.filter(isEvent);
  if (window === 0) return events;
  const kinds = options.kinds ? new Set<string>(options.kinds) : null;
  const subject: number[] = [];
  events.forEach((e, i) => {
    if (!kinds || kinds.has(e.kind)) subject.push(i);
  });
  const { counted } = countBursts(
    subject.map((i) => {
      const e = events[i] as ReplayEvent;
      return { key: burstKey(e.kind, e.item), time: e.time };
    }),
    window,
  );
  const dropped = new Set<number>();
  subject.forEach((i, j) => {
    if (!counted[j]) dropped.add(i);
  });
  return events.filter((_, i) => !dropped.has(i));
}
