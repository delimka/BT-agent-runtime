// Read a provider's JSONL output while it runs and turn its steps into short progress items.
// Docs: references/runner.md (Run events).

import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { isRecord } from '../common/files.ts';
import { oneLine } from './run-events.ts';

export const PROGRESS_TEXT_LIMIT = 300;
export const FINAL_MESSAGE_LIMIT = 4000;

export interface ProgressItem {
  kind: 'message' | 'tool';
  text: string;
}

/** New complete lines of a file that another process appends to. A partial last line waits for the next read. */
export class JsonlTail {
  readonly path: string;
  private offset = 0;
  private pending: Buffer = Buffer.alloc(0);

  constructor(path: string) {
    this.path = path;
  }

  read(): unknown[] {
    let descriptor: number;
    try {
      descriptor = openSync(this.path, 'r');
    } catch {
      return []; // Not created yet.
    }
    const chunks: Buffer[] = [this.pending];
    try {
      const size = fstatSync(descriptor).size;
      while (this.offset < size) {
        const buffer = Buffer.alloc(Math.min(size - this.offset, 1 << 20));
        const count = readSync(descriptor, buffer, 0, buffer.length, this.offset);
        if (count === 0) break;
        chunks.push(buffer.subarray(0, count));
        this.offset += count;
      }
    } finally {
      closeSync(descriptor);
    }
    const data = Buffer.concat(chunks);
    const end = data.lastIndexOf(0x0a);
    this.pending = end === -1 ? data : data.subarray(end + 1);
    if (end === -1) return [];
    const events: unknown[] = [];
    for (const line of data.subarray(0, end).toString('utf8').split('\n')) {
      try {
        events.push(JSON.parse(line));
      } catch {
        // Not an event line.
      }
    }
    return events;
  }
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The argument that says most about a tool call: a command, a path, a pattern, a URL or a query. */
function toolDetail(input: unknown): string {
  if (!isRecord(input)) return '';
  for (const key of ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description']) {
    if (typeof input[key] === 'string' && input[key]) return input[key];
  }
  return '';
}

const tool = (name: string, detail: string): ProgressItem =>
  ({ kind: 'tool', text: oneLine(detail ? name + ': ' + detail : name, PROGRESS_TEXT_LIMIT) });

/**
 * Progress items in one provider event: Claude `assistant` messages (text and tool_use blocks) and Codex
 * `item.*` events (agent messages, commands, file changes, MCP tool calls and web searches). Message items
 * keep their full text; callers shorten them.
 */
export function progressFromEvent(event: unknown): ProgressItem[] {
  if (!isRecord(event)) return [];
  const kind = event['type'];
  if (kind === 'assistant' && isRecord(event['message']) && Array.isArray(event['message']['content'])) {
    const items: ProgressItem[] = [];
    for (const block of event['message']['content']) {
      if (!isRecord(block)) continue;
      if (block['type'] === 'text' && text(block['text']).trim()) items.push({ kind: 'message', text: text(block['text']) });
      if (block['type'] === 'tool_use') items.push(tool(text(block['name']) || 'tool', toolDetail(block['input'])));
    }
    return items;
  }
  if ((kind !== 'item.started' && kind !== 'item.completed') || !isRecord(event['item'])) return [];
  const item = event['item'];
  const type = item['type'];
  if (kind === 'item.completed' && type === 'agent_message' && text(item['text']).trim()) {
    return [{ kind: 'message', text: text(item['text']) }];
  }
  if (kind === 'item.started' && type === 'command_execution') return [tool('shell', text(item['command']))];
  if (kind === 'item.started' && type === 'mcp_tool_call') {
    return [tool([text(item['server']), text(item['tool'])].filter(Boolean).join('.') || 'mcp', '')];
  }
  if (kind === 'item.started' && type === 'web_search') return [tool('web_search', text(item['query']))];
  if (kind === 'item.completed' && type === 'file_change' && Array.isArray(item['changes'])) {
    const paths = item['changes'].flatMap((change) => (isRecord(change) && text(change['path']) ? [text(change['path'])] : []));
    return [tool('edit', paths.join(', '))];
  }
  return [];
}
