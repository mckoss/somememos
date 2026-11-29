// Test-only: a real HTTP server on 127.0.0.1 with a handler the test writes,
// recording every request (method, path, headers, body), for running the CLI
// the way a person does against a server it does not control: a stranger's
// server named by a prepared folder, or one that relays to another. Plain
// http is allowed to loopback, so no certificate is needed. All content is
// invented by the tests.

import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

export interface FakeReply {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

export interface HttpFake {
  /** `http://127.0.0.1:<port>` */
  readonly url: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

export type FakeHandler = (request: RecordedRequest) => FakeReply | Promise<FakeReply>;

/** A JSON error the way the somememos server answers. */
export const fail = (status: number, code: string, message = code): FakeReply => ({
  status,
  body: { error: { code, message } },
});

/** Starts a server; `handler` answers every request (404 when it returns nothing useful). */
export async function startHttpFake(handler: FakeHandler): Promise<HttpFake> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const recorded: RecordedRequest = {
        method: req.method ?? 'GET',
        path: (req.url ?? '/').split('?')[0] as string,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      Promise.resolve()
        .then(() => handler(recorded))
        .catch(() => fail(500, 'internal'))
        .then((reply) => {
          res.writeHead(reply.status, {
            'content-type': 'application/json',
            ...(reply.headers ?? {}),
          });
          res.end(reply.body === undefined ? '' : JSON.stringify(reply.body));
        });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
