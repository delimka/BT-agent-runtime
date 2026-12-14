// Minimal MCP stdio transport: newline-delimited JSON-RPC 2.0, one message per line, no network listener.
// Docs: docs/plans/mcp-capability-broker.md, section 5.

import type { Readable, Writable } from 'node:stream';

export const MAX_MESSAGE_BYTES = 1024 * 1024;
export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

export type Id = string | number | null;

export class RpcError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export interface Request {
  id: Id | undefined; // undefined for a notification.
  method: string;
  params: unknown;
}

/** Handles one request; returns the result, or throws RpcError. Notifications ignore the result. */
export type Handler = (request: Request) => Promise<unknown>;

/** Read requests from `input` and write responses to `output` until the input ends. */
export function serve(input: Readable, output: Writable, handler: Handler, onInvalid?: (error: RpcError) => void): Promise<void> {
  const send = (message: object) => output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const fail = (id: Id, code: number, message: string) => {
    onInvalid?.(new RpcError(code, message));
    send({ id, error: { code, message } });
  };
  const pending = new Set<Promise<void>>();
  const handle = (line: string) => {
    if (!line.trim()) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      fail(null, PARSE_ERROR, 'Parse error');
      return;
    }
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      fail(null, INVALID_REQUEST, 'Invalid request: send one JSON-RPC object per line');
      return;
    }
    const record = message as Record<string, unknown>;
    const id = record['id'];
    const validId = id === undefined || id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
    if (record['jsonrpc'] !== '2.0' || typeof record['method'] !== 'string' || !validId) {
      // A response from the client (no method) needs no answer.
      if (record['jsonrpc'] === '2.0' && record['method'] === undefined && ('result' in record || 'error' in record)) return;
      fail(validId ? (id as Id) ?? null : null, INVALID_REQUEST, 'Invalid request');
      return;
    }
    const request: Request = { id: id as Id | undefined, method: record['method'], params: record['params'] };
    const work = handler(request).then((result) => {
      if (request.id !== undefined) send({ id: request.id, result });
    }, (error: unknown) => {
      if (request.id === undefined) return;
      if (error instanceof RpcError) send({ id: request.id, error: { code: error.code, message: error.message } });
      else send({ id: request.id, error: { code: INTERNAL_ERROR, message: 'Internal error' } });
    });
    pending.add(work);
    void work.finally(() => pending.delete(work));
  };
  return new Promise((resolve) => {
    let buffer = Buffer.alloc(0);
    let discarding = false;
    input.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const end = buffer.indexOf(0x0a);
        if (end === -1) {
          if (buffer.length > MAX_MESSAGE_BYTES) {
            if (!discarding) fail(null, INVALID_REQUEST, 'Message larger than ' + MAX_MESSAGE_BYTES + ' bytes');
            discarding = true;
            buffer = Buffer.alloc(0);
          }
          break;
        }
        const line = buffer.subarray(0, end);
        buffer = buffer.subarray(end + 1);
        if (discarding) {
          discarding = false;
          continue;
        }
        if (line.length > MAX_MESSAGE_BYTES) {
          fail(null, INVALID_REQUEST, 'Message larger than ' + MAX_MESSAGE_BYTES + ' bytes');
          continue;
        }
        handle(line.toString('utf8'));
      }
    });
    input.on('end', () => {
      if (buffer.length && !discarding) handle(buffer.toString('utf8'));
      void Promise.allSettled([...pending]).then(() => resolve());
    });
  });
}
