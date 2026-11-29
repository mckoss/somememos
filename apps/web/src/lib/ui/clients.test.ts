import { describe, expect, it } from 'vitest';
import type { ClientLabels } from '#lib/brain/host.ts';
import { clientsOf, expiryOf, madeBy } from './clients.ts';

const DAY = 86400;
const NOW = 1_800_000_000;

const labels: ClientLabels = {
  accounts: true,
  self: 'copy-here',
  selfClient: 'c_browserhere00000000000000',
  labels: {
    'copy-here': {
      clientId: 'c_browserhere00000000000000',
      name: 'Chrome on Linux',
      kind: 'browser',
    },
    'copy-cli': { clientId: 'c_hermes0000000000000000000', name: 'Hermes', kind: 'token' },
    c_hermes0000000000000000000: {
      clientId: 'c_hermes0000000000000000000',
      name: 'Hermes',
      kind: 'token',
    },
  },
  fetchedAt: NOW,
};

describe('expiryOf', () => {
  it('flags tokens in their last 14 days and expired ones; browsers never expire', () => {
    expect(expiryOf({ kind: 'browser', expiresAt: null, status: 'active' }, NOW).flag).toBeNull();
    expect(
      expiryOf({ kind: 'token', expiresAt: NOW + 60 * DAY, status: 'active' }, NOW),
    ).toMatchObject({ flag: null });
    const soon = expiryOf({ kind: 'token', expiresAt: NOW + 9 * DAY, status: 'active' }, NOW);
    expect(soon.flag).toBe('soon');
    expect(soon.text).toMatch(/^Expires in 9 days/);
    expect(expiryOf({ kind: 'token', expiresAt: NOW - 1, status: 'expired' }, NOW)).toMatchObject({
      flag: 'expired',
    });
  });
});

const HERMES = 'c_hermes0000000000000000000';
const REVOKED = 'c_revoked000000000000000000';
/** Change ids the server attributed: ch-1 by Hermes, ch-2 by a revoked agent, ch-3 by nobody. */
const attributed: ClientLabels = {
  ...labels,
  labels: {
    ...labels.labels,
    [REVOKED]: { clientId: REVOKED, name: 'Old agent', kind: 'token' },
  },
  changes: { 'ch-1': HERMES, 'ch-2': REVOKED, 'ch-3': null, 'ch-here': labels.selfClient },
};

describe('madeBy', () => {
  it('names a change by the client the server says made it, never by its copy id', () => {
    expect(madeBy(attributed, { id: 'ch-1', client: 'copy-cli' })).toMatchObject({
      name: 'Hermes',
      known: true,
    });
    // Client security review, finding 5: the copy id copy-cli is Hermes's now,
    // but the revoked agent made ch-2 with it.
    expect(madeBy(attributed, { id: 'ch-2', client: 'copy-cli' })).toMatchObject({
      name: 'Old agent',
      key: REVOKED,
    });
    expect(madeBy(attributed, { id: 'ch-here', client: 'copy-cli' })).toMatchObject({
      name: 'This browser',
      self: true,
    });
    expect(madeBy(attributed, { id: 'ch-3', client: 'copy-cli' })).toMatchObject({
      known: false,
    });
  });

  it('without the server’s word: this browser’s own records, else Unknown client', () => {
    expect(madeBy(labels, { id: 'x1', client: 'copy-here' })).toMatchObject({
      name: 'This browser',
      self: true,
    });
    // Not the copy id's current holder.
    const unknown = madeBy(labels, { id: 'x2', client: 'copy-cli' });
    expect(unknown).toMatchObject({ known: false, key: 'copy:copy-cli' });
    expect(unknown.name).toMatch(/^Unknown client \(/);
    expect(madeBy(labels, { id: 'x3', client: 'server' }).name).toBe('The server');
    expect(madeBy(null, { id: 'x4', client: 'x' })).toMatchObject({ known: false });
  });

  it('lists each client once, this browser first, unknown last', () => {
    const list = clientsOf(attributed, [
      { id: 'zz', client: 'copy-zz-unknown' },
      { id: 'ch-1', client: 'copy-cli' },
      { id: 'ch-1', client: 'copy-other' },
      { id: 'ch-here', client: 'copy-here' },
    ]);
    expect(list.map((c) => c.name)).toEqual(['This browser', 'Hermes', 'Unknown client (…nknown)']);
  });
});
