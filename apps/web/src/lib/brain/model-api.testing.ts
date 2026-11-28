// Test-only: the server's brain API, as the web app's sync controller calls
// it, over core's model sync server (`ModelSyncServer`, the reference for the
// protocol 2 rules), as a `fetch`. The real server is `packages/server`; this
// keeps the controller's tests independent of it. Invented data only.

import { storage, sync as coreSync } from '@somememos/core';
import { ModelSyncServer } from '@somememos/core/testing/brain';

interface Brain {
  readonly id: string;
  readonly createdAt: number;
  model: ModelSyncServer;
  config: coreSync.SharedConfig;
  revision: number;
}

export interface ModelApi {
  /** A `fetch` that answers `/api/...` from the model. */
  readonly fetch: typeof fetch;
  readonly brains: Map<string, Brain>;
  /** Creates a brain directly (as another device would have). */
  create(id: string, config?: Partial<coreSync.SharedConfig>): Brain;
  /** The token every request must carry. */
  readonly token: string;
  /** Requests answered, by method and path, for tests that check what was sent. */
  readonly calls: { method: string; path: string; body: unknown }[];
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const fail = (status: number, code: string, message: string, extra: object = {}): Response =>
  json(status, { error: { code, message, ...extra } });

export function createModelApi(options: { token?: string; now?: () => number } = {}): ModelApi {
  const token = options.token ?? 'test-token-1234';
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const brains = new Map<string, Brain>();
  const calls: ModelApi['calls'] = [];

  const create = (id: string, config: Partial<coreSync.SharedConfig> = {}): Brain => {
    const shared = coreSync.sharedConfigOf({
      ...storage.defaultBrainConfig('server'),
      ...config,
    } as storage.BrainConfig);
    const brain: Brain = {
      id,
      createdAt: now(),
      model: new ModelSyncServer({ roles: shared.roles, now }),
      config: shared,
      revision: 1,
    };
    brains.set(id, brain);
    return brain;
  };

  const answer = async (method: string, path: string, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers);
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, path, body });
    if (path === '/api/health') return json(200, { status: 'ok', version: 'model' });
    const problem = coreSync.protocolProblem(headers.get(coreSync.PROTOCOL_HEADER));
    if (problem) return fail(426, coreSync.PROTOCOL_MISMATCH, problem);
    if (headers.get('authorization') !== `Bearer ${token}`) {
      return fail(401, 'unauthorized', 'a valid access token is required');
    }
    if (path === '/api/brains' && method === 'GET') {
      return json(200, {
        brains: [...brains.values()].map((b) => ({
          id: b.id,
          createdAt: b.createdAt,
          mutation: b.model.mutation,
        })),
      });
    }
    if (path === '/api/brains' && method === 'POST') {
      const { id, config } = body as { id: string; config: Partial<coreSync.SharedConfig> };
      if (brains.has(id)) return fail(409, 'brain-exists', 'that brain exists');
      create(id, config);
      return json(201, { id });
    }
    const m = /^\/api\/brains\/([^/]+)(\/.*)?$/.exec(path);
    const brain = m ? brains.get(decodeURIComponent(m[1] as string)) : undefined;
    if (!m || !brain) return fail(404, 'brain-not-found', 'no such brain');
    const rest = m[2] ?? '';
    if (rest === '' && method === 'GET') {
      return json(200, {
        id: brain.id,
        mutation: brain.model.mutation,
        config: brain.config,
        configRevision: brain.revision,
      });
    }
    if (rest === '/config' && method === 'GET') {
      return json(200, { revision: brain.revision, config: brain.config });
    }
    if (rest === '/config' && method === 'PUT') {
      const put = body as coreSync.ConfigPutRequest;
      const same = coreSync.sharedConfigKey(put.config) === coreSync.sharedConfigKey(brain.config);
      if (same)
        return json(200, { status: 'unchanged', revision: brain.revision, config: brain.config });
      if (put.baseRevision !== brain.revision) {
        return fail(409, 'config-conflict', 'the config changed', {
          revision: brain.revision,
          config: brain.config,
        });
      }
      brain.config = coreSync.sharedConfigOf(put.config);
      brain.revision++;
      return json(200, { status: 'saved', revision: brain.revision, config: brain.config });
    }
    if (rest === '/sync' && method === 'POST') {
      try {
        return json(200, await brain.model.handle(body));
      } catch (error) {
        return fail(400, 'invalid-request', (error as Error).message);
      }
    }
    return fail(404, 'not-found', `no route ${method} ${path}`);
  };

  const fetchFn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    return answer((init.method ?? 'GET').toUpperCase(), url.pathname, init);
  }) as typeof fetch;

  return { fetch: fetchFn, brains, create, token, calls };
}
