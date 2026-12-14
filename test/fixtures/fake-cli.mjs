// A fake Claude or Codex CLI for runner tests; copied into the workspace as claude.mjs and codex.mjs.
// The file name picks the provider; scenario.json in the working directory picks the behavior.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const provider = basename(self, extname(self));
const scenario = JSON.parse(readFileSync('scenario.json', 'utf8'));
const testCase = scenario[provider];
const args = process.argv.slice(2);
const print = (text) => writeSync(1, text + '\n'); // Synchronous, so nothing is lost on exit.
const emit = (event) => print(JSON.stringify(event));
const sleep = (seconds) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);
const setStatus = (status) => {
  const text = readFileSync('task.md', 'utf8');
  writeFileSync('task.md', text.replace('status: in_progress', 'status: ' + status));
};
const stopRequested = () => {
  try {
    const marker = /check whether ("(?:[^"\\]|\\.)*") exists/.exec(prompt);
    return marker !== null && existsSync(JSON.parse(marker[1]));
  } catch {
    return false;
  }
};

if (args[0] === '--help') {
  const modes = testCase.modes ?? ['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan'];
  print('Options:\n  --permission-mode <mode>   Permission mode to use for the session\n' +
    '                             (choices: ' + modes.map((mode) => '"' + mode + '"').join(', ') + ')');
  process.exit(0);
}
if (args[0] === 'exec' && args[1] === '--help') {
  print(testCase.exec_help ?? ('Options:\n' + (testCase.approve_for_me === false ? '' : '  --approve-for-me  Automatically review approvals')));
  process.exit(testCase.help_exit ?? 0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  print(JSON.stringify({ loggedIn: true, authMethod: testCase.auth ?? 'claude.ai' }));
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  print('Logged in using ' + (testCase.auth ?? 'ChatGPT'));
  process.exit(0);
}
if (provider === 'codex' && args.includes('--approve-for-me') && args.includes('--sandbox')) {
  writeSync(2, "error: --sandbox cannot be used with --approve-for-me\n");
  process.exit(2);
}

if (provider === 'codex' && args.includes('--trust')) {
  writeSync(2, 'fake codex: --trust writes persistent user state and must never be passed\n');
  process.exit(2);
}

// codex exec reads the prompt from stdin when no prompt argument is given. A bare '-' is refused here because
// Windows PowerShell -File rejects it when Codex is installed as an npm .ps1 shim.
if (provider === 'codex' && args[0] === 'exec' && args.includes('-')) {
  writeSync(2, "fake codex: no '-' prompt argument; the prompt comes from stdin\n");
  process.exit(2);
}

const prompt = readFileSync(0, 'utf8');
writeFileSync(provider + '.env.json', JSON.stringify({ TEMP: process.env.TEMP ?? null, TMP: process.env.TMP ?? null,
  TMPDIR: process.env.TMPDIR ?? null }));
if (provider === 'codex' && testCase.broker) {
  // Start the broker the way Codex does: from the -c overrides, with their env added, speaking stdio JSON-RPC.
  const value = (key) => args.find((arg) => arg.startsWith('mcp_servers.broker.' + key + '='))?.slice(key.length + 20);
  const literals = (text) => [...text.matchAll(/'([^']*)'/g)].map((match) => match[1]);
  const env = { ...process.env };
  for (const arg of args.filter((item) => item.startsWith('mcp_servers.broker.env.'))) {
    const [name, text] = arg.slice('mcp_servers.broker.env.'.length).split(/=(.*)/s);
    env[name] = literals(text)[0];
  }
  const lines = [{ id: 0, method: 'server/discover' }, { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { id: 2, method: 'tools/list' }, ...(testCase.broker_calls ?? []).map((params, index) => ({ id: 10 + index,
      method: 'tools/call', params }))];
  const result = spawnSync(literals(value('command'))[0], literals(value('args')), { env, encoding: 'utf8', timeout: 60000,
    input: lines.map((line) => JSON.stringify({ jsonrpc: '2.0', ...line }) + '\n').join('') });
  writeFileSync('codex.broker.json', JSON.stringify({ status: result.status, stderr: result.stderr,
    responses: result.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line)) }));
}
appendFileSync('calls.txt', provider + '\n');
writeFileSync(provider + '.received.txt', prompt);
writeFileSync(provider + '.argv.json', JSON.stringify(args));
const mode = testCase.mode ?? 'success';
for (const event of testCase.usage ?? []) emit(event);
if (testCase.rollout) {
  const day = join(process.env.CODEX_HOME, 'sessions', '2026', '12', '10');
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, 'rollout-run.jsonl'), testCase.rollout.map((event) => JSON.stringify(event) + '\n').join(''));
}
if (testCase.check_stop_on_start && stopRequested()) {
  setStatus('waiting_for_quota');
  emit(provider === 'claude' ? { type: 'result', is_error: false, subtype: 'success' } : { type: 'turn.completed' });
  process.exit(0);
}
if (testCase.await_stop) {
  // Behave like an agent: finish the step, checkpoint, set waiting_for_quota and end the session.
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && !stopRequested()) sleep(0.05);
  // A configured failure still fails after acknowledging the stop request.
  if (stopRequested() && mode !== 'failure') {
    setStatus('waiting_for_quota');
    emit(provider === 'claude' ? { type: 'result', is_error: false, subtype: 'success' } : { type: 'turn.completed' });
    process.exit(0);
  }
}
for (const [name, text] of Object.entries(testCase.write_files ?? {})) writeFileSync(name, text); // Edits it should not make.
if ('set_status' in testCase) setStatus(testCase.set_status);
if (testCase.remove_lock) unlinkSync('docs/.agent-runs/runner.lock');
if (mode === 'custom') {
  for (const event of testCase.stdout ?? []) emit(event);
  writeSync(2, testCase.stderr ?? '');
  process.exit(testCase.exit ?? 1);
}
if (mode === 'timeout') sleep(20);
if (mode === 'approval' || mode === 'approval_timeout') setStatus('waiting_for_approval');
if (mode === 'approval_timeout') sleep(20);
if (mode === 'quota' || mode === 'approval') {
  if (provider === 'claude') {
    emit({ type: 'assistant', error: 'rate_limit' });
    emit({ type: 'result', is_error: true, subtype: 'error_during_execution', result: "You've hit your 5-hour limit" });
  } else {
    emit({ type: 'turn.failed', error: { code: 'usage_limit_reached' } });
  }
  process.exit(1);
}
if (mode === 'failure') {
  emit({ type: 'error', message: 'permission denied' });
  process.exit(1);
}
if (mode === 'retry') emit({ type: 'system', subtype: 'api_retry', error: 'rate_limit' });
emit({ type: 'item.completed', item: { type: 'agent_message', text: 'A test includes usage limit reached text.' } });
setStatus('review');
emit(provider === 'claude' ? { type: 'result', is_error: false, subtype: 'success' } : { type: 'turn.completed' });
