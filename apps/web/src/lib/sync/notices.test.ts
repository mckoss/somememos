import { describe, expect, it } from 'vitest';
import { noticeFor, restartedNotice } from './notices.ts';

const N = 'n_0000000000000001';
const C = 'n_0000000000000002';
const F = 'f_0000000000000003';

const paths: Record<string, string> = {
  [N]: 'memos/Plums.md',
  [C]: 'memos/Plums.conflict-phone-2026-11-28.md',
  [F]: 'garden',
};
const pathNow = (id: string) => paths[id] ?? null;

describe('sync notices', () => {
  it('says what was kept for an edit made on two devices', () => {
    const n = noticeFor(
      {
        id: N,
        path: 'memos/Plums.md',
        status: 'conflict',
        reason: null,
        conflictId: C,
        conflictPath: null,
      },
      pathNow,
    );
    expect(n.kind).toBe('conflict');
    expect(n.copyPath).toBe(paths[C]);
    expect(n.message).toContain('“memos/Plums.md” was changed on another device too');
    expect(n.message).toContain(paths[C]);
    expect(n.message).toContain('nothing is lost');
  });

  it('explains a delete that lost to an edit', () => {
    const n = noticeFor(
      { id: N, path: null, status: 'conflict', reason: null, conflictId: null, conflictPath: null },
      pathNow,
    );
    expect(n.kind).toBe('deleted');
    expect(n.message).toMatch(/deleted on this device but changed on another/);
  });

  it('explains refused renames with the name the server kept', () => {
    const taken = noticeFor(
      {
        id: N,
        path: 'memos/Stone fruit.md',
        status: 'rejected',
        reason: 'name-taken',
        conflictId: null,
        conflictPath: null,
      },
      pathNow,
    );
    expect(taken).toMatchObject({ kind: 'rejected', reason: 'name-taken', path: 'memos/Plums.md' });
    expect(taken.message).toContain('“memos/Stone fruit.md”');
    expect(taken.message).toContain('“memos/Plums.md”');
    const cycle = noticeFor(
      {
        id: F,
        path: 'garden',
        status: 'rejected',
        reason: 'cycle',
        conflictId: null,
        conflictPath: null,
      },
      pathNow,
    );
    expect(cycle.message).toMatch(/inside itself/);
    const unknown = noticeFor(
      {
        id: N,
        path: null,
        status: 'rejected',
        reason: 'brand-new',
        conflictId: null,
        conflictPath: null,
      },
      pathNow,
    );
    expect(unknown.message).toContain('(brand-new)');
  });

  it('has a notice for starting again from the server', () => {
    expect(restartedNotice().kind).toBe('restarted');
  });
});
