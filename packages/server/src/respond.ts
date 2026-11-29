// JSON responses and request bodies, shared by the API's routes (./http.ts)
// and the sign-in and clients routes (./auth-routes.ts).

import { sync } from '@somememos/core';
import type * as v from 'valibot';
import { HttpError } from './errors.js';
import { fieldCodes, parseRequest } from './requests.js';

export const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  [sync.PROTOCOL_HEADER.toLowerCase()]: String(sync.SYNC_PROTOCOL_VERSION),
};

export function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  extra: object = {},
  headers = {},
) {
  return json(status, { error: { code, message, ...extra } }, headers);
}

/** The request body as JSON, refusing a body over `limit` bytes or not declared as JSON. */
export async function readJson(request: Request, limit: number): Promise<unknown> {
  const type = request.headers.get('content-type') ?? '';
  if (!/^application\/json\b/i.test(type)) {
    throw new HttpError(
      415,
      'unsupported-media-type',
      'send a JSON body (Content-Type: application/json)',
    );
  }
  const bytes = await readBody(request, limit);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid-json', 'the request body is not valid UTF-8 JSON');
  }
}

/** The request body's bytes, refusing more than `limit`. */
export async function readBody(request: Request, limit: number): Promise<Buffer> {
  const declared = Number(request.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > limit) {
    throw new HttpError(413, 'too-large', `the request body is larger than ${limit} bytes`);
  }
  if (!request.body) throw new HttpError(400, 'invalid-request', 'the request has no body');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new HttpError(413, 'too-large', `the request body is larger than ${limit} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Small bodies (everything but sync and change sets). */
export const SMALL_BODY = sync.SYNC_LIMITS.maxNoteBytes * 2 + 64 * 1024;

/** A request body checked by `schema`, with the usual codes (./requests.ts). */
export const body = async <S extends v.GenericSchema>(
  request: Request,
  schema: S,
  limit = SMALL_BODY,
): Promise<v.InferOutput<S>> => parseRequest(schema, await readJson(request, limit), fieldCodes());
