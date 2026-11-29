// `--client <arg>` (client security review, finding 5): a change is matched
// by the client the server says made it (its id or name), or by its copy id
// only when asked for as `copy:<id>`. Every name is invented.

import { describe, expect, it } from 'vitest';
import { clientLabel, madeBy } from './attribution.js';

const HERMES = { id: 'c_hermes0000000000000000000', name: 'Hermes on the Mac mini' };

describe('madeBy', () => {
  it('matches the client id and name from the server, in any case', () => {
    const record = { client: 'copy-1', by: HERMES };
    expect(madeBy(record, HERMES.id)).toBe(true);
    expect(madeBy(record, 'hermes ON the mac mini')).toBe(true);
    expect(madeBy(record, 'Grace laptop')).toBe(false);
  });

  it('never takes a copy id that equals a client name for that client', () => {
    // A copy chose the id "Grace laptop"; Hermes made the change with it.
    const record = { client: 'Grace laptop', by: HERMES };
    expect(madeBy(record, 'Grace laptop')).toBe(false);
    // And a record the server has not attributed matches no client at all.
    expect(madeBy({ client: 'Grace laptop' }, 'Grace laptop')).toBe(false);
    expect(madeBy({ client: 'Grace laptop', by: null }, 'Grace laptop')).toBe(false);
  });

  it('matches a copy id given as copy:<id>', () => {
    expect(madeBy({ client: 'copy-1', by: HERMES }, 'copy:copy-1')).toBe(true);
    expect(madeBy({ client: 'copy-1' }, 'copy:copy-1')).toBe(true);
    expect(madeBy({ client: 'copy-1', by: HERMES }, 'copy:copy-2')).toBe(false);
  });

  it('labels a record by its client, terminal-safe', () => {
    expect(clientLabel({ client: 'copy-1', by: HERMES })).toBe(HERMES.name);
    expect(clientLabel({ client: 'copy\u001b[2J' })).toBe('copy\\u{1b}[2J');
  });
});
