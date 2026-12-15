// Append-only run events: one JSON object per line in the run directory, for consoles and other readers.
// The schema is a contract; add fields compatibly and change RUN_EVENTS_SCHEMA for anything else.
// Docs: references/runner.md (Run events).

import { appendFileSync } from 'node:fs';
import { now } from '../common/files.ts';
import type { Provider } from './providers.ts';

export const RUN_EVENTS_FILE = 'events.jsonl';
export const RUN_EVENTS_SCHEMA = 'bt-run-events/1';

export interface RunPermissions {
  approval: string | null;
  claude_mode: string;
  codex_mode: string;
  network: string;
  write_dirs: string[];
}

export interface Commit {
  repository: string;
  sha: string;
  subject: string;
}

export type SwitchReason = 'quota' | 'quota_threshold';

export type RunEvent =
  | { type: 'run.started'; task: string; workspace: string; run_directory: string;
      profile: { name: string; path: string; digest: string } | null; providers: Provider[]; order: string;
      permissions: RunPermissions }
  | { type: 'attempt.skipped'; provider: Provider; reason: string }
  | { type: 'attempt.started'; provider: Provider; attempt: number }
  | { type: 'progress'; provider: Provider; attempt: number; kind: 'message' | 'tool'; text: string }
  | { type: 'quota'; provider: Provider; window: string; used: number; resets_at: number | null }
  | { type: 'provider.switched'; from: Provider; to: Provider; reason: SwitchReason; detail: string }
  | { type: 'attempt.finished'; provider: Provider; attempt: number; outcome: string }
  | { type: 'run.finished'; exit_code: number; status: string; provider: string; final_message: string | null;
      output_file: string | null; commits: Commit[] }
  | { type: 'run.failed'; exit_code: number; error: string };

/** Writes events in order. Each line is appended in one call, so a reader never sees half a line it can parse. */
export class RunEvents {
  readonly path: string;
  private sequence = 0;

  constructor(path: string) {
    this.path = path;
  }

  emit(event: RunEvent): void {
    this.sequence += 1;
    const record = { schema: RUN_EVENTS_SCHEMA, seq: this.sequence, time: now(), ...event };
    appendFileSync(this.path, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
  }
}

/** One line, at most `limit` characters: progress text stays readable in a console and a list. */
export function oneLine(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? flat.slice(0, limit - 1) + '…' : flat;
}
