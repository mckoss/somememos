// Test-only: an in-process stand-in for the somememos server, behind a
// `fetch` function (`setFetchForTests`), while the real server is rewritten
// for protocol 2. Two halves, used by different tests:
//
// - Sync (`POST …/sync`) is core's reference model server
//   (`ModelSyncServer`, `@somememos/core/testing/brain`), which every server
//   must follow.
// - The engine routes and the change set (`GET …/notes/{ref}`,
//   `GET …/names?since=`, `POST …/changes`) run on a server-side engine over
//   memory stores, the shapes the CLI's remote engine assumes
//   (remote/engine.ts). Its "mutation numbers" are the positions of name
//   entries in replay order, which is all a working folder needs from them.
//
// All content is invented by the tests.

import { engine as E, storage, sync } from '@somememos/core';
import { ModelSyncServer } from '@somememos/core/testing/brain';

export interface FakeServerOptions {
  readonly brainId: string;
  readonly roles?: storage.BrainConfig['roles'];
  readonly now: () => number;
}

export interface FakeServer {
  readonly fetch: typeof fetch;
  readonly model: ModelSyncServer;
  /** The server side of the engine routes. */
  readonly engine: E.Engine;
  readonly stores: storage.MemoryStores;
  readonly text: storage.MemoryTextStore;
  /** Every request, as `METHOD path`. */
  readonly requests: string[];
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const errorOf = (error: unknown) => {
  if (E.isEngineError(error)) {
    const e = error as E.EngineError;
    const status = e.code === 'not-found' ? 404 : e.code === 'excluded' ? 403 : 400;
    return json(status, { error: { code: e.code, message: e.message, path: e.path } });
  }
  return json(500, { error: { code: 'internal', message: String(error) } });
};

export function createFakeServer(options: FakeServerOptions): FakeServer {
  const config = storage.parseBrainConfig({ clientId: 'server', roles: options.roles ?? {} });
  const model = new ModelSyncServer({ roles: config.roles, now: options.now });
  const stores = storage.createMemoryStores({ now: options.now });
  const text = storage.createMemoryTextStore({ now: options.now });
  const engine = E.createEngine({ stores, text, config, now: options.now });
  const requests: string[] = [];
  const shared = sync.sharedConfigOf(config);

  /** Name entries in replay order, numbered 1.. as the fake's mutation numbers. */
  const entries = async () => (await engine.names()).entries;
  /** The engine's names revision for a fake mutation number: the revision of the m-th entry. */
  const revisionAt = async (mutation: number): Promise<number> => {
    if (mutation <= 0) return 0;
    const all = await entries();
    const entry = all[Math.min(mutation, all.length) - 1];
    if (!entry) return 0;
    const chain = await stores.names.chain(await stores.names.head());
    return chain.find((r) => r.entry === entry.id)?.revision ?? (await engine.names()).revision;
  };
  const view = async (note: E.NoteView) => ({ ...note, namesRevision: (await entries()).length });
  /** Results that carry a names revision get the fake's mutation number. */
  const numbered = async <T extends object>(r: T): Promise<T> =>
    'namesRevision' in r ? { ...r, namesRevision: (await entries()).length } : r;

  const handle = async (method: string, path: string, url: URL, body: unknown) => {
    const prefix = `brains/${options.brainId}`;
    if (path === 'health') return json(200, { status: 'ok', version: 'fake' });
    if (!path.startsWith(prefix))
      return json(404, { error: { code: 'brain-not-found', message: 'no such brain' } });
    const rest = path.slice(prefix.length).replace(/^\//, '');
    if (rest === '' && method === 'GET') {
      return json(200, {
        id: options.brainId,
        createdAt: 0,
        mutation: model.mutation,
        config: shared,
      });
    }
    if (rest === 'config' && method === 'GET') return json(200, { revision: 1, config: shared });
    if (rest === 'config' && method === 'PUT') {
      return json(200, { status: 'unchanged', revision: 1, config: shared });
    }
    if (rest === 'sync' && method === 'POST') return json(200, await model.handle(body));
    if (rest === 'names' && method === 'GET') {
      const since = Number(url.searchParams.get('since') ?? '0');
      const all = await entries();
      return json(200, {
        protocol: 2,
        mutation: all.length,
        names: all
          .map((e, i) => ({
            mutation: i + 1,
            id: e.id,
            time: e.time,
            client: e.client,
            record: e.record,
          }))
          .filter((n) => n.mutation > since),
      });
    }
    const note = /^notes\/(.+)$/.exec(rest);
    if (note && method === 'GET') {
      const ref = decodeURIComponent(note[1] as string);
      const record = url.searchParams.get('record') !== 'false';
      return json(200, await view(await engine.readNote(ref, { record })));
    }
    if (rest === 'changes' && method === 'POST') return changes(body as sync.BatchRequest);
    const b = (body ?? {}) as Record<string, string>;
    const message = b.message ?? null;
    if (rest === 'links' && method === 'GET') {
      const all = await engine.links();
      return json(200, {
        links: url.searchParams.get('broken') === 'true' ? all.filter((l) => l.broken) : all,
      });
    }
    if (rest === 'links' && method === 'POST') {
      return json(
        200,
        await numbered(await engine.createLink(b.note as string, b.path as string, { message })),
      );
    }
    if (rest === 'links/retarget' && method === 'POST') {
      return json(
        200,
        await numbered(await engine.retargetLink(b.link as string, b.note as string, { message })),
      );
    }
    if (rest === 'links/delete' && method === 'POST') {
      return json(200, await numbered(await engine.deleteLink(b.link as string, { message })));
    }
    if (rest === 'folders' && method === 'GET')
      return json(200, { folders: await engine.folders() });
    if (rest === 'folders/delete' && method === 'POST') {
      return json(200, await engine.deleteFolder(b.folder as string, { message }));
    }
    if (rest === 'status' && method === 'GET') return json(200, await engine.status());
    return json(404, { error: { code: 'not-found', message: `no route ${method} ${rest}` } });
  };

  /** The change set: every base checked first, then all of it applied (one change record), or none. */
  const changes = async (request: sync.BatchRequest) => {
    const conflicts: sync.BatchConflict[] = [];
    for (const [index, op] of request.ops.entries()) {
      if (op.op === 'move') continue;
      const ref = op.op === 'write' ? (op.id ?? op.path) : op.id;
      let current: { hash: string; text: string; id: string } | null;
      try {
        const v = await engine.readNote(ref as string, { record: false });
        current = { hash: v.hash, text: v.text, id: v.id };
      } catch {
        current = null;
      }
      const base = op.baseHash;
      if ((current?.hash ?? null) !== base) {
        conflicts.push({
          index,
          id: current?.id ?? null,
          path: op.op === 'write' ? (op.path ?? null) : null,
          status: 'stale',
          reason: null,
          currentHash: current?.hash ?? null,
          currentText: current?.text ?? null,
        });
      }
    }
    if (conflicts.length > 0) return json(409, { status: 'conflict', conflicts });
    const asOf = await revisionAt(request.asOf);
    const results: sync.BatchOpResult[] = [];
    const touched: string[] = [];
    try {
      for (const op of request.ops) {
        if (op.op === 'write') {
          const ref = (op.id ?? op.path) as string;
          const r = await engine.saveNote(ref, op.text, {
            baseHash: op.baseHash,
            asOf,
            message: request.message ?? null,
          });
          if (r.status === 'conflict') throw new Error('stale after the check');
          results.push({
            op: 'write',
            id: r.id,
            path: r.path,
            status: r.status === 'unchanged' ? 'unchanged' : 'applied',
            hash: r.hash,
          });
          if (r.status === 'saved') touched.push(r.id);
        } else if (op.op === 'delete') {
          const r = await engine.deleteNote(op.id, { message: request.message ?? null });
          results.push({ op: 'delete', id: r.id, path: null, status: 'applied', hash: null });
          touched.push(r.id);
        } else {
          const r = await engine.move(op.id, op.to, { asOf, message: request.message ?? null });
          results.push({ op: 'move', id: r.id, path: r.to, status: 'applied', hash: null });
          touched.push(...r.change.notes);
        }
      }
    } catch (error) {
      return errorOf(error);
    }
    // One change record for the set (the engine wrote one per op; the fake reports the last).
    const log = await engine.log({ limit: 1, all: true });
    const change = touched.length > 0 ? (log[0] ?? null) : null;
    return json(200, { status: 'saved', change, results, mutation: (await entries()).length });
  };

  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname.replace(/^\/api\//, '');
    requests.push(`${method} ${path}`);
    const headers = new Headers(init?.headers);
    if (
      path.startsWith('brains') &&
      headers.get(sync.PROTOCOL_HEADER) !== String(sync.SYNC_PROTOCOL_VERSION)
    ) {
      return json(426, { error: { code: sync.PROTOCOL_MISMATCH, message: 'update somememos' } });
    }
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    try {
      return await handle(method, decodeURI(path), url, body);
    } catch (error) {
      return errorOf(error);
    }
  }) as typeof fetch;

  return { fetch: fetchFn, model, engine, stores, text, requests };
}
