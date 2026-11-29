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

describe('madeBy', () => {
  it('names this browser, known clients by copy or client id, and says when a name is unknown', () => {
    expect(madeBy(labels, 'copy-here')).toMatchObject({ name: 'This browser', self: true });
    expect(madeBy(labels, 'copy-cli')).toMatchObject({ name: 'Hermes', known: true });
    expect(madeBy(labels, 'copy-cli').key).toBe(madeBy(labels, 'c_hermes0000000000000000000').key);
    const unknown = madeBy(labels, 'copy-from-before-sign-in');
    expect(unknown).toMatchObject({ known: false });
    expect(unknown.name).toMatch(/^Unknown client \(…/);
    expect(madeBy(null, 'x')).toMatchObject({ known: false });
  });

  it('lists each client once, this browser first, unknown last', () => {
    const list = clientsOf(labels, [
      'copy-zz-unknown',
      'copy-cli',
      'c_hermes0000000000000000000',
      'copy-here',
    ]);
    expect(list.map((c) => c.name)).toEqual(['This browser', 'Hermes', 'Unknown client (…nknown)']);
  });
});
