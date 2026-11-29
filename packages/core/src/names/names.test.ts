import { describe, expect, it } from 'vitest';
import { wikiLinkSpans } from '../markdown/index.js';
import {
  NameTable,
  ROOT_FOLDER_ID,
  createFolderRecord,
  createLinkRecord,
  createNoteRecord,
  deleteRecord,
  derivedId,
  ensureFolders,
  generateId,
  idGenerator,
  idKind,
  isFolderId,
  isLinkId,
  isNoteId,
  linkSpelling,
  linkedIds,
  mergeRecord,
  moveRecord,
  nameRecordProblem,
  readBack,
  render,
  renameRecord,
  respell,
  retargetRecord,
  seededRandom,
  sha256HexSync,
  validateDanglingName,
  validateName,
  type NameRecord,
} from './index.js';

const R = ROOT_FOLDER_ID;
/**
 * Readable fixed ids for tests: `n('a')` is `n_a000000000000000`. Letters
 * outside the id alphabet are swapped for ones inside it.
 */
const SWAP: Record<string, string> = { i: 'j', l: 'k', o: 'p', u: 'v' };
const id = (prefix: string) => (k: string) =>
  `${prefix}_${k.replace(/[ilou]/g, (c) => SWAP[c] as string).padEnd(16, '0')}`;
const n = id('n');
const f = id('f');
const l = id('l');

function table(...records: NameRecord[]): NameTable {
  return NameTable.fromRecords(records);
}

// An invented brain:
//   index.md, Alpha.md (root)
//   memos/  Alpha.md, Beta.md, deep/Gamma.md
//   archive/  Beta.md
//   CLAUDE.md -> link to Agents.md
function sample(): NameTable {
  return table(
    createNoteRecord(n('index'), R, 'index'),
    createNoteRecord(n('a1'), R, 'Alpha'),
    createFolderRecord(f('memos'), R, 'memos'),
    createNoteRecord(n('a2'), f('memos'), 'Alpha'),
    createNoteRecord(n('b1'), f('memos'), 'Beta'),
    createFolderRecord(f('deep'), f('memos'), 'deep'),
    createNoteRecord(n('g'), f('deep'), 'Gamma'),
    createFolderRecord(f('arch'), R, 'archive'),
    createNoteRecord(n('b2'), f('arch'), 'Beta'),
    createNoteRecord(n('agents'), R, 'Agents'),
    createLinkRecord(l('claude'), R, 'CLAUDE', n('agents')),
  );
}

describe('ids', () => {
  it('makes prefixed base-32 ids of 16 characters with Web Crypto', () => {
    for (const kind of ['note', 'folder', 'link'] as const) {
      const made = generateId(kind);
      expect(made).toMatch(/^[nfl]_[0-9a-hjkmnp-tv-z]{16}$/);
      expect(idKind(made)).toBe(kind);
    }
    expect(generateId('note')).not.toBe(generateId('note'));
  });

  it('takes an injectable random source', () => {
    const a = idGenerator(seededRandom(7));
    const b = idGenerator(seededRandom(7));
    expect([a('note'), a('folder')]).toEqual([b('note'), b('folder')]);
    expect(generateId('note', (bytes) => bytes.fill(0))).toBe('n_0000000000000000');
    expect(generateId('link', (bytes) => bytes.fill(255))).toBe('l_zzzzzzzzzzzzzzzz');
  });

  it('validates ids', () => {
    expect(isFolderId(R)).toBe(true);
    expect(isNoteId(n('x'))).toBe(true);
    expect(isLinkId(l('x'))).toBe(true);
    expect(isNoteId('n_000000000000000')).toBe(false); // 15 characters
    expect(isNoteId('n_000000000000000i')).toBe(false); // not in the alphabet
    expect(isNoteId('N_0000000000000000')).toBe(false);
    expect(idKind('x_0000000000000000')).toBe(null);
    expect(isNoteId(R)).toBe(false);
  });
});

describe('names', () => {
  it('validates placed names', () => {
    expect(validateName('Idea')).toBe(null);
    expect(validateName('Café')).toBe(null);
    expect(validateName('a|b#c[d]')).toBe(null);
    expect(validateName('')).toBe('empty');
    expect(validateName('a/b')).toBe('slash');
    expect(validateName('a:b')).toBe('colon');
    expect(validateName('.')).toBe('dot');
    expect(validateName('..')).toBe('dot');
    expect(validateName('Cafe\u0301')).toBe('not-nfc');
    expect(validateName('a\nb')).toBe('control');
    expect(validateName(' a')).toBe('whitespace');
  });

  it('lets an unplaced note keep a folder-qualified name', () => {
    expect(validateDanglingName('projects/New idea')).toBe(null);
    expect(validateDanglingName('a:b')).toBe(null);
    expect(validateDanglingName('')).toBe('empty');
    expect(validateDanglingName('x ')).toBe('whitespace');
  });
});

describe('the name table', () => {
  it('maps ids to paths and paths to ids', () => {
    const t = sample();
    expect(t.revision).toBe(11);
    expect(t.path(n('g'))).toBe('memos/deep/Gamma.md');
    expect(t.path(f('deep'))).toBe('memos/deep');
    expect(t.path(R)).toBe('');
    expect(t.path(l('claude'))).toBe('CLAUDE.md');
    expect(t.lookup('memos/deep/Gamma.md')).toBe(n('g'));
    expect(t.lookup('MEMOS/Deep/gamma.MD')).toBe(n('g'));
    expect(t.lookup('memos/deep')).toBe(f('deep'));
    expect(t.lookup('')).toBe(R);
    expect(t.lookup('memos/nothing.md')).toBe(undefined);
    expect(t.lookup('index.md/x')).toBe(undefined);
    expect(t.lookup('CLAUDE.md')).toBe(l('claude'));
    expect(t.lookupNote('CLAUDE.md')).toBe(n('agents'));
    expect(t.lookupNote('memos')).toBe(undefined);
    expect(t.children(f('memos')).map((e) => e.name)).toEqual(['Alpha', 'Beta', 'deep']);
    expect(t.notes()).toHaveLength(7);
    expect(t.folders()).toHaveLength(3);
    expect(t.links().map((e) => e.id)).toEqual([l('claude')]);
    expect(t.linksTo(n('agents')).map((e) => e.id)).toEqual([l('claude')]);
    expect(t.linksTo(n('a1'))).toEqual([]);
  });

  it('follows renames, moves and deletes', () => {
    const t = sample();
    const ok = (r: NameRecord) => expect(t.apply(r, t.revision + 1)).toMatchObject({ ok: true });
    ok(renameRecord(t.get(f('memos'))!, 'Memos'));
    expect(t.path(n('g'))).toBe('Memos/deep/Gamma.md');
    ok(moveRecord(t.get(f('deep'))!, R));
    expect(t.path(n('g'))).toBe('deep/Gamma.md');
    ok(renameRecord(t.get(n('g'))!, 'gamma')); // a change of case only
    expect(t.path(n('g'))).toBe('deep/gamma.md');
    ok(deleteRecord(t.get(n('g'))!));
    expect(t.get(n('g'))).toMatchObject({ parent: null, name: 'gamma' });
    expect(t.path(n('g'))).toBe(null);
    expect(t.danglingByKey('gamma')).toEqual([n('g')]);
    ok(deleteRecord(t.get(f('deep'))!));
    expect(t.get(f('deep'))).toMatchObject({ parent: null, name: null });
    // A deleted note comes back in a folder with the same id.
    ok(createNoteRecord(n('g'), f('memos'), 'Gamma'));
    expect(t.path(n('g'))).toBe('Memos/Gamma.md');
    expect(t.danglingByKey('gamma')).toEqual([]);
  });

  it('keeps a link broken while its target is not placed, and retargets it', () => {
    const t = sample();
    t.apply(deleteRecord(t.get(n('agents'))!), 12);
    expect(t.links()).toHaveLength(1);
    expect(t.noteFor(l('claude'))).toBe(undefined);
    expect(t.lookupNote('CLAUDE.md')).toBe(undefined);
    expect(t.apply(retargetRecord(t.get(l('claude'))!, n('index')), 13)).toMatchObject({
      ok: true,
    });
    expect(t.lookupNote('claude.md')).toBe(n('index'));
    // A link to a note the table has never seen is allowed, and broken.
    t.apply(createLinkRecord(l('later'), R, 'Later', n('unseen')), 14);
    expect(t.noteFor(l('later'))).toBe(undefined);
  });

  describe('rejections, each leaving the table unchanged', () => {
    const cases: [string, (t: NameTable) => NameRecord, object, number?][] = [
      ['out-of-order', () => createNoteRecord(n('new'), R, 'New'), { reason: 'out-of-order' }, 11],
      [
        'fractional seq',
        () => createNoteRecord(n('new'), R, 'New'),
        { reason: 'out-of-order' },
        12.5,
      ],
      [
        'bad id',
        () => createNoteRecord('n_nope', R, 'New'),
        { reason: 'invalid-record', detail: 'malformed id' },
      ],
      ['kind mismatch', () => createNoteRecord(f('x'), R, 'New'), { reason: 'invalid-record' }],
      ['root', () => createFolderRecord(R, R, 'Root'), { reason: 'invalid-record' }],
      [
        'nameless note',
        () => ({ op: 'delete', id: n('a1'), object: 'note', parent: null, name: null }),
        { reason: 'invalid-record' },
      ],
      [
        'named deleted folder',
        () => ({ op: 'delete', id: f('deep'), object: 'folder', parent: null, name: 'deep' }),
        { reason: 'invalid-record' },
      ],
      [
        'rename that moves',
        (t) => ({ ...renameRecord(t.get(n('g'))!, 'G'), parent: R }),
        { reason: 'invalid-record' },
      ],
      [
        'move that retargets',
        (t) => ({ ...moveRecord(t.get(l('claude'))!, f('memos')), target: n('a1') }),
        { reason: 'invalid-record' },
      ],
      [
        'retarget that renames',
        (t) => ({ ...retargetRecord(t.get(l('claude'))!, n('a1')), name: 'Other' }),
        { reason: 'invalid-record' },
      ],
      [
        'target on a note',
        () => ({ ...createNoteRecord(n('new'), R, 'New'), target: n('a1') }),
        { reason: 'invalid-record' },
      ],
      [
        'link without target',
        () => ({ op: 'create', id: l('x'), object: 'link', parent: R, name: 'X' }),
        { reason: 'invalid-record' },
      ],
      [
        'invalid name',
        () => createNoteRecord(n('new'), R, 'a:b'),
        { reason: 'invalid-name', problem: 'colon' },
      ],
      [
        'invalid dangling name',
        () => createNoteRecord(n('new'), null, ' x'),
        { reason: 'invalid-name', problem: 'whitespace' },
      ],
      [
        'rename of an unknown id',
        () => renameRecord({ id: n('zz'), object: 'note', parent: R, name: 'x' }, 'y'),
        { reason: 'unknown-id' },
      ],
      [
        'move of an unplaced note',
        () => moveRecord({ id: n('zz'), object: 'note', parent: null, name: 'x' }, R),
        { reason: 'unknown-id' },
      ],
      [
        'delete of a deleted folder',
        () => ({ op: 'delete', id: f('zz'), object: 'folder', parent: null, name: null }),
        { reason: 'unknown-id' },
      ],
      [
        'create of an existing id',
        () => createNoteRecord(n('a1'), R, 'Again'),
        { reason: 'id-exists' },
      ],
      [
        'create of an existing folder',
        () => createFolderRecord(f('deep'), R, 'Again'),
        { reason: 'id-exists' },
      ],
      [
        'missing parent',
        () => createNoteRecord(n('new'), f('nowhere'), 'New'),
        { reason: 'missing-parent', parent: f('nowhere') },
      ],
      [
        'parent that is a note',
        () => createNoteRecord(n('new'), n('a1'), 'New'),
        { reason: 'missing-parent' },
      ],
      [
        'name taken, ignoring case',
        () => createNoteRecord(n('new'), f('memos'), 'alpha'),
        { reason: 'name-taken', existing: n('a2'), object: 'note' },
      ],
      [
        'name taken, ignoring Unicode case',
        (t) => {
          t.apply(createNoteRecord(n('cafe'), R, 'café'), 12);
          return createNoteRecord(n('new'), R, 'CAFÉ');
        },
        { reason: 'name-taken', existing: n('cafe') },
      ],
      [
        'folder name clashes with a note file',
        () => createFolderRecord(f('new'), f('memos'), 'beta.md'),
        { reason: 'name-taken', existing: n('b1') },
      ],
      [
        'link name clashes with a note',
        () => createLinkRecord(l('new'), R, 'index', n('a1')),
        { reason: 'name-taken', existing: n('index') },
      ],
      [
        'note name clashes with a link',
        () => createNoteRecord(n('new'), R, 'claude'),
        { reason: 'name-taken', existing: l('claude'), object: 'link' },
      ],
      [
        'folder clash, for a merge',
        () => createFolderRecord(f('new'), R, 'Memos'),
        { reason: 'name-taken', existing: f('memos'), object: 'folder' },
      ],
      [
        'folder into itself',
        (t) => moveRecord(t.get(f('memos'))!, f('memos')),
        { reason: 'cycle' },
      ],
      [
        'folder into its own subfolder',
        (t) => moveRecord(t.get(f('memos'))!, f('deep')),
        { reason: 'cycle' },
      ],
      [
        'delete of a folder with notes',
        (t) => deleteRecord(t.get(f('deep'))!),
        { reason: 'folder-not-empty' },
      ],
      [
        'link to a folder',
        () => createLinkRecord(l('new'), R, 'New', f('memos')),
        { reason: 'invalid-target' },
      ],
      [
        'link to a link',
        () => createLinkRecord(l('new'), R, 'New', l('claude')),
        { reason: 'invalid-target' },
      ],
      [
        'retarget to a link',
        (t) => retargetRecord(t.get(l('claude'))!, l('claude')),
        { reason: 'invalid-target' },
      ],
    ];
    for (const [title, make, expected, seq] of cases) {
      it(title, () => {
        const t = sample();
        const record = make(t);
        const before = t.entries();
        const revision = t.revision;
        expect(t.check(record, seq ?? revision + 1)).toMatchObject({ ok: false, ...expected });
        expect(t.apply(record, seq ?? revision + 1)).toMatchObject({ ok: false, ...expected });
        expect(t.revision).toBe(revision);
        expect(t.entries()).toEqual(before);
      });
    }
  });

  it('reads as of an earlier revision, unchanged by later records', () => {
    const t = new NameTable();
    t.apply(createNoteRecord(n('a'), R, 'One'), 10);
    t.apply(createFolderRecord(f('x'), R, 'x'), 20);
    const at20 = t.snapshot();
    t.apply(moveRecord(t.get(n('a'))!, f('x'), 'Two'), 30);
    expect(t.path(n('a'))).toBe('x/Two.md');
    expect(at20.path(n('a'))).toBe('One.md');
    expect(t.asOf(25).path(n('a'))).toBe('One.md');
    expect(t.asOf(25).revision).toBe(20);
    expect(t.asOf(9).get(n('a'))).toBe(undefined);
    expect(t.asOf(9).revision).toBe(0);
    expect(t.asOf(10).lookup('one.md')).toBe(n('a'));
    expect(t.asOf(100)).toBe(t.snapshot());
  });

  it('ensures the folders on a path', () => {
    const t = sample();
    const gen = idGenerator(seededRandom(1));
    expect(ensureFolders(t, 'Memos/deep', gen)).toEqual({
      ok: true,
      folder: f('deep'),
      records: [],
    });
    expect(ensureFolders(t, '', gen)).toMatchObject({ ok: true, folder: R });
    const made = ensureFolders(t, 'memos/new/newer', gen);
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.records.map((r) => [r.parent, r.name])).toEqual([
      [f('memos'), 'new'],
      [made.records[0]!.id, 'newer'],
    ]);
    for (const r of made.records) expect(t.apply(r, t.revision + 1).ok).toBe(true);
    expect(t.lookup('memos/new/newer')).toBe(made.folder);
    expect(ensureFolders(t, 'memos/Beta.md/x', gen)).toMatchObject({
      ok: false,
      at: 'memos/Beta.md',
      rejection: { reason: 'name-taken', existing: n('b1') },
    });
    expect(ensureFolders(t, 'a/../b', gen)).toMatchObject({
      ok: false,
      rejection: { reason: 'invalid-name', problem: 'dot' },
    });
  });
});

describe('reading back and rendering', () => {
  const gen = () => idGenerator(seededRandom(42));

  it('turns each target into an id by the resolution rules', () => {
    const t = sample();
    const text = [
      'See [[memos/deep/Gamma]] and [[deep/Gamma#Part|g]] and [[gamma]].',
      'Shared: [[Beta]] from here; [[Alpha]] is exact at the root.',
      'Same note: [[#Heading]]. Embed: ![[Gamma#Intro]]. Escaped: \\[[Gamma]].',
      'Code: `[[Gamma]]` and the agents note through its link: [[CLAUDE]].',
    ].join('\n');
    const { text: stored, records } = readBack(text, t, n('b1'), { newId: gen() });
    expect(records).toEqual([]);
    expect(stored).toBe(
      [
        `See [[id:${n('g')}]] and [[id:${n('g')}#Part|g]] and [[id:${n('g')}]].`,
        `Shared: [[id:${n('b1')}]] from here; [[id:${n('a1')}]] is exact at the root.`,
        `Same note: [[#Heading]]. Embed: ![[id:${n('g')}#Intro]]. Escaped: \\[[Gamma]].`,
        `Code: \`[[Gamma]]\` and the agents note through its link: [[id:${n('agents')}]].`,
      ].join('\n'),
    );
    // From another folder, the shortest path wins the tie.
    expect(readBack('[[beta]]', t, 'index.md').text).toBe(`[[id:${n('b1')}]]`);
    expect(readBack('[[beta]]', t, 'archive/x.md').text).toBe(`[[id:${n('b2')}]]`);
  });

  it('keeps headings, labels and spacing byte for byte', () => {
    const t = sample();
    const text = '[[ Gamma #  Odd  heading | a  label ]] and [[Gamma\\|in a table]]';
    expect(readBack(text, t, 'index.md').text).toBe(
      `[[ id:${n('g')} #  Odd  heading | a  label ]] and [[id:${n('g')}\\|in a table]]`,
    );
  });

  it('keeps offsets right with CRLF line endings, a byte order mark and front matter', () => {
    const t = sample();
    const text = '\uFEFF---\r\ntitle: x\r\n---\r\nA [[Gamma]]\r\nB [[Beta]]\rC [[index]]';
    expect(readBack(text, t, 'memos/x.md').text).toBe(
      `\uFEFF---\r\ntitle: x\r\n---\r\nA [[id:${n('g')}]]\r\nB [[id:${n('b1')}]]\rC [[id:${n('index')}]]`,
    );
    expect(wikiLinkSpans('x\n```\n[[a]]\n```\n[[b]]').map((s) => s.targetStart)).toEqual([18]);
  });

  it('binds an unresolved target to a dangling note, or creates one', () => {
    const t = sample();
    t.apply(createNoteRecord(n('d'), null, 'Someday'), 12);
    const { text, records } = readBack(
      '[[someday]] [[New idea.md]] [[new  IDEA]] [[photo.png]] [[id:n_0000000000000000]]',
      t,
      'index.md',
      { newId: gen() },
    );
    expect(records).toHaveLength(1);
    const made = records[0]!;
    expect(made).toMatchObject({ op: 'create', object: 'note', parent: null, name: 'New idea' });
    expect(text).toBe(
      `[[id:${n('d')}]] [[id:${made.id}]] [[id:${made.id}]] [[photo.png]] [[id:n_0000000000000000]]`,
    );
  });

  it('renders a unique name bare, a shared one as a full path, and a dangling one by name', () => {
    const t = sample();
    t.apply(createNoteRecord(n('d'), null, 'Someday'), 12);
    const stored = [n('g'), n('a1'), n('a2'), n('b1'), n('d'), n('agents')]
      .map((x) => `[[id:${x}]]`)
      .join(' ');
    expect(render(stored, t)).toBe(
      '[[Gamma]] [[Alpha]] [[memos/Alpha]] [[memos/Beta]] [[Someday]] [[Agents]]',
    );
    // Unknown ids, links and other targets stay as they are.
    expect(render(`[[id:${n('zz')}]] [[id:${l('claude')}]] [[x.png]]`, t)).toBe(
      `[[id:${n('zz')}]] [[id:${l('claude')}]] [[x.png]]`,
    );
  });

  it("counts a link's name as a name in use, and never renders one", () => {
    const t = sample();
    t.apply(createNoteRecord(n('c2'), f('memos'), 'claude'), 12);
    expect(render(`[[id:${n('c2')}]] [[id:${n('agents')}]]`, t)).toBe(
      '[[memos/claude]] [[Agents]]',
    );
    // A broken link's name resolves as though the link were not there.
    t.apply(deleteRecord(t.get(n('agents'))!), 13);
    expect(readBack('[[CLAUDE]]', t, 'index.md').text).toBe(`[[id:${n('c2')}]]`);
    expect(render(`[[id:${n('c2')}]]`, t)).toBe('[[claude]]');
  });

  it('renders a name that cannot be written as a link target as id:', () => {
    const t = table(
      createNoteRecord(n('p'), R, 'a|b'),
      createNoteRecord(n('h'), R, 'C# notes'),
      createNoteRecord(n('k'), R, '[draft]'),
      createNoteRecord(n('t'), R, 'tick`s'),
      createNoteRecord(n('s'), R, 'back\\'),
      createNoteRecord(n('m'), R, 'notes.md'),
      createNoteRecord(n('ok'), R, 'fine (really)!'),
    );
    for (const x of ['p', 'h', 'k', 't', 's']) {
      expect(linkSpelling(t, n(x))).toBe(`id:${n(x)}`);
    }
    expect(linkSpelling(t, n('ok'))).toBe('fine (really)!');
    const stored = Object.keys({ p: 0, h: 0, k: 0, t: 0, s: 0, m: 0, ok: 0 })
      .map((x) => `[[id:${n(x)}|${x}]]`)
      .join(' ');
    expect(readBack(render(stored, t), t, 'index.md').text).toBe(stored);
  });

  it('renders a dangling name that a placed note now takes as id:', () => {
    const t = sample();
    t.apply(createNoteRecord(n('d'), null, 'Gamma'), 12);
    t.apply(createNoteRecord(n('d2'), null, 'later'), 13);
    t.apply(createNoteRecord(n('d3'), null, 'Later'), 14);
    expect(linkSpelling(t, n('d'))).toBe(`id:${n('d')}`);
    expect(linkSpelling(t, n('d2'))).toBe('later');
    expect(linkSpelling(t, n('d3'))).toBe(`id:${n('d3')}`);
  });

  it('lists linked ids once each, outside code', () => {
    expect(
      linkedIds(
        `[[id:${n('a')}]] \`[[id:${n('b')}]]\` ![[id:${n('c')}#x]] [[id:${n('a')}]] [[id:f_root]]`,
      ),
    ).toEqual([n('a'), n('c')]);
    expect(linkedIds('no links')).toEqual([]);
  });
});

describe('respelling a working file', () => {
  it('rewrites only the targets that would now point elsewhere', () => {
    const t = sample();
    const before = t.snapshot();
    const text = '[[Gamma]] [[memos/Alpha|a]] [[Beta]] [[deep/Gamma#h]] [[Nowhere]] [[CLAUDE]]';
    t.apply(renameRecord(t.get(f('memos'))!, 'notes'), 12);
    t.apply(renameRecord(t.get(n('g'))!, 'Gamma ray'), 13);
    const { text: out, changed } = respell(text, before, t, n('b1'));
    expect(changed).toBe(true);
    // [[Beta]] from memos/Beta still finds it (the source moved with its folder).
    expect(out).toBe(
      '[[Gamma ray]] [[notes/Alpha|a]] [[Beta]] [[Gamma ray#h]] [[Nowhere]] [[CLAUDE]]',
    );
  });

  it('changes nothing when nothing needs it', () => {
    const t = sample();
    const before = t.snapshot();
    const text = '[[Gamma]] and [[memos/Alpha]]';
    expect(respell(text, before, t, 'index.md')).toEqual({ text, changed: false });
    t.apply(createNoteRecord(n('new'), R, 'Unrelated'), 12);
    expect(respell(text, before, t, 'index.md')).toEqual({ text, changed: false });
  });

  it('follows a renamed link to its note', () => {
    const t = sample();
    const before = t.snapshot();
    t.apply(renameRecord(t.get(l('claude'))!, 'CLAUDE-old'), 12);
    expect(respell('[[CLAUDE]]', before, t, 'index.md').text).toBe('[[Agents]]');
  });
});

describe('merged ids (aliases)', () => {
  // Two replicas each made a folder `memos2` and a dangling target `Someday`.
  function merged(): NameTable {
    const t = sample();
    t.apply(createFolderRecord(f('m2a'), R, 'memos2'), 12);
    t.apply(createNoteRecord(n('s1'), null, 'Someday'), 13);
    t.apply(createNoteRecord(n('s2'), null, 'someday'), 14);
    t.apply(createNoteRecord(n('s3'), null, 'Later'), 15);
    // The later folder, under another name after the clash, and emptied first.
    t.apply(createFolderRecord(f('m2b'), R, 'memos2 (2)'), 16);
    expect(t.apply(mergeRecord(t.get(f('m2b'))!, f('m2a')), 17).ok).toBe(true);
    expect(t.apply(mergeRecord(t.get(n('s2'))!, n('s1')), 18).ok).toBe(true);
    return t;
  }

  it('resolves an alias to its survivor in every read', () => {
    const t = merged();
    expect(t.resolveAlias(n('s2'))).toBe(n('s1'));
    expect(t.resolveAlias(n('s1'))).toBe(n('s1'));
    expect(t.resolveAlias(n('unknown'))).toBe(n('unknown'));
    expect(t.isAlias(n('s2'))).toBe(true);
    expect(t.isAlias(n('s1'))).toBe(false);
    expect(t.get(n('s2'))).toEqual(t.get(n('s1')));
    expect(t.get(n('s2'))?.id).toBe(n('s1'));
    expect(t.path(f('m2b'))).toBe('memos2');
    expect(t.noteFor(n('s2'))).toBeUndefined(); // the survivor is unplaced
    expect(t.lookup('memos2 (2)')).toBeUndefined();
    expect(t.aliases().map((e) => [e.id, e.into])).toEqual([
      [n('s2'), n('s1')],
      [f('m2b'), f('m2a')],
    ]);
    expect(t.entries().some((e) => e.id === n('s2'))).toBe(false);
    expect(t.unplacedNotes().map((e) => e.id)).toEqual([n('s1'), n('s3')]);
    expect(t.danglingByKey('someday')).toEqual([n('s1')]);
    // Once the survivor is placed, the alias finds it too.
    t.apply(createNoteRecord(n('s1'), f('memos'), 'Someday'), 19);
    expect(t.noteFor(n('s2'))).toBe(n('s1'));
    expect(t.path(n('s2'))).toBe('memos/Someday.md');
  });

  it('follows aliases of aliases, and an earlier revision knows nothing of a later merge', () => {
    const t = merged();
    t.apply(mergeRecord(t.get(n('s1'))!, n('s3')), 19);
    expect(t.resolveAlias(n('s2'))).toBe(n('s3'));
    expect(t.get(n('s2'))?.name).toBe('Later');
    expect(t.asOf(18).resolveAlias(n('s2'))).toBe(n('s1'));
    expect(t.asOf(17).resolveAlias(n('s2'))).toBe(n('s2'));
    expect(t.asOf(17).get(n('s2'))?.name).toBe('someday');
  });

  it('merges an id it has never seen: it is an alias at once', () => {
    const t = merged();
    expect(
      t.apply(
        mergeRecord({ id: f('fresh'), object: 'folder', parent: null, name: null }, f('m2a')),
        19,
      ).ok,
    ).toBe(true);
    expect(
      t.apply(mergeRecord({ id: n('nope'), object: 'note', parent: null, name: 'x' }, n('s1')), 20)
        .ok,
    ).toBe(true);
    expect(t.resolveAlias(f('fresh'))).toBe(f('m2a'));
    expect(t.apply(createNoteRecord(n('kid'), f('fresh'), 'Kid'), 21).ok).toBe(true);
    expect(t.path(n('kid'))).toBe('memos2/Kid.md');
    expect(t.resolveAlias(n('nope'))).toBe(n('s1'));
  });

  it('puts a record made for a merged folder in its survivor', () => {
    const t = merged();
    expect(t.apply(createNoteRecord(n('late'), f('m2b'), 'Queued'), 19).ok).toBe(true);
    expect(t.get(n('late'))?.parent).toBe(f('m2a'));
    expect(t.path(n('late'))).toBe('memos2/Queued.md');
    expect(t.apply(createNoteRecord(n('dup'), f('m2b'), 'queued'), 20)).toMatchObject({
      ok: false,
      reason: 'name-taken',
      existing: n('late'),
    });
  });

  it('renders a link to an alias as its survivor, and never reads one back', () => {
    const t = merged();
    t.apply(createNoteRecord(n('s1'), f('memos'), 'Someday'), 19);
    const stored = `[[id:${n('s2')}#Plan|soon]] and [[id:${n('s1')}]]`;
    const visible = render(stored, t);
    expect(visible).toBe('[[Someday#Plan|soon]] and [[Someday]]');
    const back = readBack(visible, t, n('index'));
    expect(back).toEqual({
      text: `[[id:${n('s1')}#Plan|soon]] and [[id:${n('s1')}]]`,
      records: [],
    });
    // Stored text naming an alias reads back as its survivor.
    expect(readBack(stored, t, n('index')).text).toBe(back.text);
    expect(linkedIds(stored)).toEqual([n('s2'), n('s1')]);
    expect(linkedIds(stored, t)).toEqual([n('s1')]);
    expect(linkedIds(stored, t.asOf(17))).toEqual([n('s2'), n('s1')]);
    // A link object to an alias leads to the survivor.
    t.apply(createLinkRecord(l('soon'), R, 'Soon', n('s2')), 20);
    expect(t.noteFor(l('soon'))).toBe(n('s1'));
    expect(t.linksTo(n('s1')).map((e) => e.id)).toEqual([l('soon')]);
    expect(readBack('[[Soon]]', t, n('index')).text).toBe(`[[id:${n('s1')}]]`);
  });

  describe('refusals, each leaving the table unchanged', () => {
    const cases: [string, (t: NameTable) => NameRecord, object][] = [
      ['a placed note', (t) => mergeRecord(t.get(n('a1'))!, n('s1')), { reason: 'invalid-merge' }],
      [
        'a link',
        () => ({
          op: 'merge',
          id: l('claude'),
          object: 'link',
          parent: null,
          name: null,
          into: l('x'),
        }),
        { reason: 'invalid-record' },
      ],
      ['into itself', (t) => mergeRecord(t.get(n('s3'))!, n('s3')), { reason: 'invalid-merge' }],
      ['into an alias', (t) => mergeRecord(t.get(n('s3'))!, n('s2')), { reason: 'invalid-merge' }],
      [
        'into the unknown',
        (t) => mergeRecord(t.get(n('s3'))!, n('zzz')),
        { reason: 'invalid-merge' },
      ],
      [
        'into another kind',
        (t) => ({ ...mergeRecord(t.get(n('s3'))!, n('s1')), into: f('memos') }),
        { reason: 'invalid-record' },
      ],
      [
        'into a deleted folder',
        (t) => {
          t.apply(createFolderRecord(f('gone'), R, 'gone'), t.revision + 1);
          t.apply(deleteRecord(t.get(f('gone'))!), t.revision + 1);
          return mergeRecord(t.get(f('m2a'))!, f('gone'));
        },
        { reason: 'invalid-merge' },
      ],
      [
        'a folder with children',
        (t) => mergeRecord(t.get(f('arch'))!, f('memos')),
        { reason: 'folder-not-empty' },
      ],
      [
        'an alias, again',
        () => mergeRecord({ id: n('s2'), object: 'note', parent: null, name: null }, n('s3')),
        { reason: 'merged', into: n('s1') },
      ],
      [
        'any other record for an alias',
        () => createNoteRecord(n('s2'), R, 'Revived'),
        { reason: 'merged', into: n('s1') },
      ],
      [
        'a stray `into`',
        () => ({ ...createNoteRecord(n('new'), R, 'New'), into: n('s1') }),
        { reason: 'invalid-record' },
      ],
    ];
    for (const [title, make, expected] of cases) {
      it(title, () => {
        const t = merged();
        const record = make(t);
        const before = [t.entries(), t.aliases()];
        const revision = t.revision;
        expect(t.apply(record, revision + 1)).toMatchObject({ ok: false, ...expected });
        expect(nameRecordProblem(record) === null).toBe(
          (expected as { reason: string }).reason !== 'invalid-record',
        );
        expect(t.revision).toBe(revision);
        expect([t.entries(), t.aliases()]).toEqual(before);
      });
    }
  });
});

describe('reading back for a conversion or with excluded targets', () => {
  it('takes dangling ids from danglingId, and keeps what keepTarget keeps', () => {
    const t = sample();
    const seen: [string, string][] = [];
    const out = readBack('[[Some Day]] [[some day]] [[private/Diary]] [[Gamma]]', t, n('a2'), {
      danglingId: (key, name) => {
        seen.push([key, name]);
        return derivedId('note', `test\0${key}`);
      },
      keepTarget: (target, source) => {
        expect(source).toBe('memos/Alpha.md');
        return target.startsWith('private/');
      },
    });
    const dangling = derivedId('note', 'test\0some day');
    expect(seen).toEqual([['some day', 'Some Day']]);
    expect(out.text).toBe(
      `[[id:${dangling}]] [[id:${dangling}]] [[private/Diary]] [[id:${n('g')}]]`,
    );
    expect(out.records).toEqual([createNoteRecord(dangling, null, 'Some Day')]);
  });

  it('derives the same id from the same seed, and a different one from another', () => {
    const a = derivedId('note', 'somememos-v1\0memos/a.md');
    expect(a).toMatch(/^n_[0-9a-hjkmnp-tv-z]{16}$/);
    expect(derivedId('note', 'somememos-v1\0memos/a.md')).toBe(a);
    expect(derivedId('note', 'somememos-v1\0memos/b.md')).not.toBe(a);
    expect(derivedId('folder', 'x')).toMatch(/^f_/);
  });

  it('hashes like Web Crypto', async () => {
    const texts = ['', 'abc', 'é🌱'.repeat(40), 'x'.repeat(55), 'y'.repeat(64), 'z'.repeat(119)];
    for (const text of texts) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
      expect(sha256HexSync(text)).toBe(hex);
    }
  });
});
