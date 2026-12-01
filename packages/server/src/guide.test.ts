// `GET /api/brains/{b}/guide`: guidance for agents over HTTP (`somememos
// guide` in remote mode). The instructions as a reader sees them, the
// preferences and skills with one line each, an excluded guidance folder
// never named, and in accounts mode another account's brain answering as a
// brain nobody has. Every note here is invented.

import type { engine } from '@somememos/core';
import { expect, it } from 'vitest';
import { ADA, GRACE, accountsServer } from './accounts-env.testing.js';
import { TEST_ROLES, describePg, testServer } from './test-env.testing.js';

const GUIDE = ['AGENTS.md', 'preferences/', 'skills/'];
const HIDDEN = 'preferences/private-gq';
const ROLES_BEFORE = { ...TEST_ROLES, guide: GUIDE };
const ROLES_AFTER = {
  ...TEST_ROLES,
  guide: GUIDE,
  excluded: [...TEST_ROLES.excluded, `${HIDDEN}/`],
};

describePg('guidance for agents over HTTP', () => {
  it('returns the instructions and the lists, logs one read, and never names an excluded folder', async () => {
    const server = await testServer();
    const base = '/api/brains/guided';
    const created = await server.request('POST', '/api/brains', {
      id: 'guided',
      config: { roles: ROLES_BEFORE },
    });
    expect(created.status).toBe(201);

    // No guidance yet: a normal answer, not an error.
    const none = await server.request('GET', `${base}/guide`);
    expect(none.status).toBe(200);
    expect(none.body).toMatchObject({
      instructions: null,
      preferences: [],
      skills: [],
      looseSkillFiles: [],
    });

    const put = async (path: string, text: string) => {
      const r = await server.request('PUT', `${base}/notes/${path}`, { text, baseHash: null });
      expect(r.status, path).toBe(200);
      return r.body as { id: string; hash: string };
    };
    await put('memos/kiln.md', '# Kiln\n\nGlaze notes.\n');
    const agents = await put('AGENTS.md', '# Instructions\n\nRead [[memos/kiln]] first.\n');
    await put(
      'preferences/commit-messages.md',
      '---\ndescription: Short subject, then why.\n---\n\nNever listed.\n',
    );
    await put(`${HIDDEN}/badger-note.md`, '# Badger\n\nThe wombat-words stay here.\n');
    await put('skills/release/SKILL.md', '# Release\n\nCut a release. Then tag it.\n');
    await put('skills/release/checklist.md', '# Checklist\n');
    const config = await server.request('GET', `${base}/config`);
    const changed = await server.request('PUT', `${base}/config`, {
      baseRevision: config.body.revision,
      config: { ...config.body.config, roles: ROLES_AFTER },
    });
    expect(changed.status).toBe(200);

    const quiet = await server.request('GET', `${base}/guide?record=false`);
    expect(quiet.status).toBe(200);
    const mutation = Number(quiet.headers.get('x-somememos-mutation'));
    const view = quiet.body as engine.GuideView;
    expect(view.namesRevision).toBe(mutation);
    expect(view.instructions).toEqual({
      id: agents.id,
      path: 'AGENTS.md',
      title: 'Instructions',
      text: '# Instructions\n\nRead [[kiln]] first.\n',
      absent: false,
      hash: agents.hash,
      recorded: false,
    });
    expect(view.preferences.map((p) => [p.path, p.description])).toEqual([
      ['preferences/commit-messages.md', 'Short subject, then why.'],
    ]);
    expect(view.skills).toMatchObject([
      {
        name: 'release',
        folder: 'skills/release',
        path: 'skills/release/SKILL.md',
        description: 'Cut a release.',
        files: ['skills/release/checklist.md'],
      },
    ]);
    expect(view.status.complete).toBe(true);
    // `-gq`, not `gq`: a random id can contain the letters, never a hyphen.
    expect(JSON.stringify(view)).not.toMatch(/private|-gq|badger|wombat/i);

    // Recording: the same lists, and the read is logged.
    const read = await server.request('GET', `${base}/guide`);
    expect(read.status).toBe(200);
    expect(read.body.instructions).toMatchObject({ path: 'AGENTS.md', recorded: true });
    expect(read.body.preferences).toEqual(view.preferences);
    expect(JSON.stringify(read.body)).not.toMatch(/private|-gq|badger|wombat/i);

    for (const query of ['record=maybe', 'record=2']) {
      expect((await server.request('GET', `${base}/guide?${query}`)).status, query).toBe(400);
    }
    expect((await server.request('POST', `${base}/guide`, {})).status).toBe(405);
    expect((await server.request('GET', `${base}/guide/more`)).status).toBe(404);
  });

  it('answers another account’s brain as a brain nobody has', async () => {
    const s = await accountsServer();
    const grace = await s.signIn(GRACE);
    const ada = await s.signIn(ADA);
    const g = { session: grace };
    const a = { session: ada };
    expect(
      (
        await s.api('POST', '/api/brains', g, {
          id: 'grace-only',
          config: { roles: ROLES_BEFORE },
        })
      ).status,
    ).toBe(201);
    const put = await s.api('PUT', '/api/brains/grace-only/notes/AGENTS.md', g, {
      text: '# Wombat rules\n',
      baseHash: null,
    });
    expect(put.status).toBe(200);
    const own = await s.api('GET', '/api/brains/grace-only/guide', g);
    expect(own.status).toBe(200);
    expect(JSON.stringify(own.body)).toContain('Wombat');

    for (const query of ['', '?record=false']) {
      const theirs = await s.api('GET', `/api/brains/grace-only/guide${query}`, a);
      const nobody = await s.api('GET', `/api/brains/nowhere-zz/guide${query}`, a);
      expect(theirs.status).toBe(nobody.status);
      expect(theirs.status).toBeGreaterThanOrEqual(400);
      expect(theirs.text.replaceAll('grace-only', 'nowhere-zz')).toBe(nobody.text);
    }
    // Ada's own `main` has none of Grace's guidance.
    const mine = await s.api('GET', '/api/brains/main/guide', a);
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.body)).not.toMatch(/wombat/i);
    expect((await s.api('GET', '/api/brains/main/guide', null)).status).toBe(401);
  });
});
