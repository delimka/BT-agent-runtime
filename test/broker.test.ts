// Capability broker tests: protocol, policy, every refusal path of the three tools, replay and logging.
// Temporary Git repositories and a fake package manager; no network and no model.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { sha256 } from '../src/common/digest.ts';
import { lockEntries, otherPackagesChanged } from '../src/broker/dependency.ts';
import { checkLockfileSources, lockfileRegistries, pnpmResolutions } from '../src/broker/sources.ts';
import { checkPathSyntax } from '../src/broker/paths.ts';
import { loadPolicy, parsePolicy, PolicyError } from '../src/broker/policy.ts';
import { buildContext } from '../src/broker/main.ts';
import { Broker, capOutput } from '../src/broker/server.ts';
import { argvOf, BRANCH, BrokerRepo, call, CHECK_SCRIPT, refused, session } from './broker-helpers.ts';

const WINDOWS = process.platform === 'win32';
const fixture = (name: string) => readFileSync(fileURLToPath(new URL('./fixtures/lockfiles/' + name, import.meta.url)), 'utf8');
let r: BrokerRepo;
beforeEach(() => { r = new BrokerRepo(); });
afterEach(() => r.cleanup());

const rpc = (id: number | string, method: string, params: object = {}) => JSON.stringify({ jsonrpc: '2.0', id, method, params });

/** Change the base ref's hook and restart the task branch from it, as a reviewed merge would. */
function setBaseHook(script: string): void {
  r.git('checkout', '-q', 'main');
  r.write('.githooks/pre-commit', script);
  if (!WINDOWS) chmodSync(join(r.repo, '.githooks', 'pre-commit'), 0o755);
  r.commitAll('Hook');
  r.baseCommit = r.out('rev-parse', 'HEAD');
  r.git('checkout', '-q', '-B', BRANCH);
  r.git('config', 'core.hooksPath', '.githooks');
  r.writePolicy({ git_config: { 'core.hooksPath': '.githooks' } });
}

describe('protocol', () => {
  test('discover, initialize, list and call through the stdio entry point', async () => {
    const result = await session(argvOf(r.options()), [
      rpc(0, 'server/discover'),
      rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      rpc(2, 'tools/list'),
      rpc(3, 'tools/call', { name: 'commit_task_branch', arguments: { paths: ['README.md'], message: 'x' } }),
      rpc(4, 'ping'),
    ]);
    assert.equal(result.code, 0, result.stderr);
    const byId = new Map(result.responses.map((response) => [response['id'], response]));
    assert.equal((byId.get(0)!['error'] as { code: number }).code, -32601);
    const init = byId.get(1)!['result'] as Record<string, unknown>;
    assert.equal(init['protocolVersion'], '2025-06-18');
    const tools = (byId.get(2)!['result'] as { tools: { name: string; inputSchema: { additionalProperties: boolean } }[] }).tools;
    assert.deepEqual(tools.map((tool) => tool.name), ['commit_task_branch', 'add_dependency', 'run_trusted_checks']);
    assert.ok(tools.every((tool) => tool.inputSchema.additionalProperties === false));
    const refusal = byId.get(3)!['result'] as { isError: boolean; content: { text: string }[] };
    assert.equal(refusal.isError, true);
    assert.equal(JSON.parse(refusal.content[0]!.text).code, 'NOTHING_TO_COMMIT');
    assert.deepEqual(byId.get(4)!['result'], {});
    assert.equal(result.responses.length, 5); // The notification gets no answer.
  });

  test('malformed, invalid, unknown and oversized messages get JSON-RPC errors', async () => {
    const result = await session(argvOf(r.options()), [
      '{not json', JSON.stringify([1, 2]), JSON.stringify({ jsonrpc: '1.0', id: 5, method: 'ping' }),
      rpc(6, 'resources/list'), rpc(7, 'tools/call', { name: 'push_branch', arguments: {} }),
      rpc(8, 'tools/call', { arguments: {} }), 'x'.repeat(1024 * 1024 + 10), rpc(9, 'ping'),
    ]);
    const codes = result.responses.map((response) => [response['id'], (response['error'] as { code: number } | undefined)?.code]);
    assert.deepEqual(codes, [[null, -32700], [null, -32600], [5, -32600], [6, -32601], [7, -32602], [8, -32602],
      [null, -32600], [9, undefined]]);
    const outcomes = r.logRecords().filter((record) => record['call_id']).map((record) => record['outcome']);
    assert.deepEqual(outcomes, ['UNKNOWN_TOOL', 'INVALID_PARAMS']);
    assert.ok(r.logRecords().some((record) => record['event'] === 'invalid_message'));
  });

  test('a disabled tool is not advertised and cannot be called', async () => {
    r.writePolicy({ tools: { commit_task_branch: {} } });
    const broker = r.broker();
    const listed = await broker.handle({ id: 1, method: 'tools/list', params: {} }) as { tools: { name: string }[] };
    assert.deepEqual(listed.tools.map((tool) => tool.name), ['commit_task_branch']);
    await assert.rejects(broker.handle({ id: 2, method: 'tools/call', params: { name: 'run_trusted_checks', arguments: {} } }),
      (error: { code: number }) => error.code === -32602);
  });

  test('unknown argument fields and wrong types are refused before any side effect', async () => {
    const broker = r.broker();
    await refused(broker, 'commit_task_branch', { paths: ['README.md'], message: 'x', amend: true }, 'INVALID_ARGUMENTS');
    await refused(broker, 'commit_task_branch', { paths: 'README.md', message: 'x' }, 'INVALID_ARGUMENTS');
    await refused(broker, 'commit_task_branch', { paths: ['README.md'] }, 'INVALID_ARGUMENTS');
    await refused(broker, 'add_dependency', { name: 'zod', exact_version: '1.0.0', dev: 'yes' }, 'INVALID_ARGUMENTS');
    await refused(broker, 'run_trusted_checks', { checks: ['unit'] }, 'INVALID_ARGUMENTS');
    await refused(broker, 'commit_task_branch', { paths: ['README.md'], message: 'x', request_id: 'a b' }, 'INVALID_ARGUMENTS');
    // Inherited object names are not declared arguments.
    for (const raw of ['{"constructor":1}', '{"toString":2}', '{"__proto__":{}}', '{"hasOwnProperty":"x"}']) {
      await refused(broker, 'run_trusted_checks', JSON.parse(raw), 'INVALID_ARGUMENTS');
    }
    assert.deepEqual(r.pmCalls(), []);
  });

  test('output to the model is capped and the full result stays in the log', () => {
    const text = capOutput({ commit: 'abc', lockfile_diff: 'x'.repeat(50000), full_result: '/log/result.json' });
    assert.ok(Buffer.byteLength(text) <= 8 * 1024);
    const parsed = JSON.parse(text);
    assert.equal(parsed.truncated, true);
    assert.equal(parsed.commit, 'abc');
    assert.equal(parsed.full_result, '/log/result.json');
  });
});

describe('policy and start-up', () => {
  test('a policy in the workspace, a write-dir or reached through a link is refused', () => {
    const inside = join(r.repo, 'policy.json');
    writeFileSync(inside, readFileSync(r.policyPath));
    assert.throws(() => loadPolicy(inside, [r.repo]), PolicyError);
    assert.throws(() => loadPolicy(r.policyPath, [r.repo, r.owner]), /outside the workspace/);
    const link = join(r.root, 'link');
    symlinkSync(r.repo, link, WINDOWS ? 'junction' : 'dir');
    assert.throws(() => loadPolicy(join(link, 'policy.json'), [r.repo]), /outside the workspace/);
    assert.throws(() => loadPolicy(join(r.owner, 'missing.json'), [r.repo]), /not found/);
  });

  test('malformed policies are refused', () => {
    const base = { ...r.policy };
    const bad: [object | string, RegExp][] = [
      ['{"schema": 1, "schema": 2}', /repeats the key/],
      [{ ...base, extra: true }, /unknown fields: extra/],
      [{ ...base, version: 2 }, /version/],
      [{ ...base, repositories: ['relative/repo'] }, /absolute/],
      [{ ...base, branch_pattern: '(' }, /regular expression/],
      [{ ...base, branch_pattern: '.*' }, /must not match the base_ref/],
      [{ ...base, protected_paths: ['../hooks'] }, /inside the repository/],
      [{ ...base, environment: ['GIT_DIR'] }, /GIT_/],
      [{ ...base, tools: { push: {} } }, /unknown tools: push/],
      [{ ...base, tools: { add_dependency: { registry: 'http://registry.example.invalid/' } } }, /https/],
      [{ ...base, tools: { add_dependency: { registry: 'https://u:p@registry.example.invalid/' } } }, /credentials/],
      [{ ...base, tools: { add_dependency: { registry: 'https://r.example.invalid/', commands: { pnpm: ['pnpm'] } } } }, /absolute/],
      [{ ...base, tools: { add_dependency: { registry: 'https://r.example.invalid/',
        lockfile_registries: ['http://m.example.invalid/'] } } }, /lockfile_registries entry must be an https URL/],
      [{ ...base, tools: { add_dependency: { registry: 'https://r.example.invalid/', lockfile_registries: 'x' } } }, /list/],
      [{ ...base, git_dir_hooks: { 'pre-commit': 'abc' } }, /sha256/],
    ];
    for (const [value, pattern] of bad) {
      const data = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
      assert.throws(() => parsePolicy(data), pattern, JSON.stringify(value));
    }
  });

  test('start-up fails closed on a moved policy, a changed digest or a log directory agents can write', async () => {
    const inside = join(r.repo, 'policy.json');
    writeFileSync(inside, readFileSync(r.policyPath));
    const cases = [
      argvOf(r.options({ policy: inside })),
      argvOf(r.options({ policyDigest: sha256('other') })),
      argvOf(r.options({ logDir: join(r.repo, 'logs') })),
      argvOf(r.options({ baseCommit: 'main' })),
      ['--policy', r.policyPath],
    ];
    for (const argv of cases) {
      const result = await session(argv, [rpc(1, 'tools/list')]);
      assert.equal(result.code, 2, argv.join(' '));
      assert.deepEqual(result.responses, []);
      assert.match(result.stderr, /^broker: /);
    }
  });

  test('the broker and its children use a temp directory in the log directory, not the inherited one', () => {
    const hostile = { ...process.env, TEMP: r.repo, TMP: r.repo, TMPDIR: r.repo };
    const context = buildContext(r.options(), hostile);
    const temp = join(context.logDir, 'tmp');
    assert.ok(existsSync(temp));
    for (const name of ['TEMP', 'TMP', 'TMPDIR']) assert.equal(context.env[name], temp, name);
    assert.equal(Object.keys(context.env).filter((name) => name.toUpperCase() === 'TEMP').length, 1);
  });

  test('a policy edited during the run refuses every call', async () => {
    const broker = r.broker();
    r.writePolicy({ protected_paths: [] });
    await refused(broker, 'commit_task_branch', { paths: ['README.md'], message: 'x' }, 'POLICY_CHANGED');
  });
});

describe('commit_task_branch', () => {
  const commit = (broker: ReturnType<BrokerRepo['broker']>, paths: string[], extra: object = {}) =>
    call(broker, 'commit_task_branch', { paths, message: 'Change files\n\nBody.', ...extra });

  test('commits only the listed files on the task branch and returns the commit', async () => {
    r.write('README.md', 'changed\n');
    r.write('src/new file.txt', 'new\n');
    r.write('other.txt', 'not listed\n');
    const before = r.out('rev-parse', 'HEAD');
    const result = await commit(r.broker(), ['README.md', 'src/new file.txt']);
    assert.equal(result.isError, false, JSON.stringify(result.body));
    assert.equal(result.body['commit'], r.out('rev-parse', 'HEAD'));
    assert.equal(result.body['branch'], BRANCH);
    assert.deepEqual(result.body['files'], ['README.md', 'src/new file.txt']);
    assert.match(String(result.body['full_result']), /^broker log \d{4}\/result\.json$/, 'no owner path for the model');
    assert.equal(r.out('rev-parse', 'HEAD^'), before);
    assert.equal(r.out('log', '-1', '--format=%an <%ae>'), 'Broker <broker@example.invalid>');
    assert.match(r.out('status', '--porcelain'), /\?\? other\.txt/);
    assert.equal(r.out('for-each-ref', 'refs/remotes'), '');
  });

  test('a deletion can be committed', async () => {
    r.write('gone.txt', 'x\n');
    r.commitAll('Add');
    rmSync(join(r.repo, 'gone.txt'));
    const result = await commit(r.broker(), ['gone.txt']);
    assert.equal(result.isError, false, JSON.stringify(result.body));
    assert.deepEqual(result.body['files'], ['gone.txt']);
  });

  test('glob characters are committed literally, not expanded', async () => {
    r.write('[ab].txt', 'literal\n');
    r.write('a.txt', 'would match the glob\n');
    const result = await commit(r.broker(), ['[ab].txt']);
    assert.equal(result.isError, false, JSON.stringify(result.body));
    assert.deepEqual(result.body['files'], ['[ab].txt']);
  });

  test('branch and repository refusals', async () => {
    r.write('README.md', 'changed\n');
    let broker = r.broker();
    r.git('checkout', '-q', '--detach');
    await refused(broker, 'commit_task_branch', { paths: ['README.md'], message: 'x' }, 'DETACHED_HEAD');
    r.git('checkout', '-q', 'main');
    await refused(broker, 'commit_task_branch', { paths: ['README.md'], message: 'x' }, 'BRANCH_NOT_ALLOWED');
    r.git('checkout', '-q', '-b', 'feature/x');
    await refused(broker, 'commit_task_branch', { paths: ['README.md'], message: 'x' }, 'BRANCH_NOT_ALLOWED');
    r.git('checkout', '-q', '-b', 'task/002-other');
    await refused(broker, 'commit_task_branch', { paths: ['README.md'], message: 'x' }, 'BRANCH_NOT_EXPECTED');
    r.git('checkout', '-q', BRANCH);
    r.writePolicy({ repositories: [r.owner] });
    broker = r.broker();
    await refused(broker, 'commit_task_branch', { paths: ['README.md'], message: 'x' }, 'REPOSITORY_NOT_ALLOWED');
  });

  test('an operation in progress is refused', async () => {
    r.write('README.md', 'changed\n');
    writeFileSync(join(r.repo, '.git', 'MERGE_HEAD'), r.baseCommit + '\n');
    await refused(r.broker(), 'commit_task_branch', { paths: ['README.md'], message: 'x' }, 'OPERATION_IN_PROGRESS');
  });

  test('path syntax refusals', async () => {
    const broker = r.broker();
    const cases: [string, string][] = [
      ['/etc/passwd', 'PATH_OUTSIDE_REPOSITORY'], ['C:/Windows/win.ini', 'PATH_OUTSIDE_REPOSITORY'],
      ['C:relative', 'PATH_OUTSIDE_REPOSITORY'], ['//server/share/x', 'PATH_OUTSIDE_REPOSITORY'],
      ['\\\\server\\share', 'PATH_OUTSIDE_REPOSITORY'], ['../outside.txt', 'PATH_OUTSIDE_REPOSITORY'],
      ['src/../../x', 'PATH_OUTSIDE_REPOSITORY'], ['-n', 'PATH_INVALID'], ['--no-verify', 'PATH_INVALID'],
      ['a\u0000b', 'PATH_INVALID'], ['src\\a.txt', 'PATH_INVALID'], [':(glob)*', 'PATH_INVALID'],
      ['README.md:stream', 'PATH_INVALID'], ['a//b', 'PATH_INVALID'], ['./README.md', 'PATH_INVALID'],
      ['README.md.', 'PATH_INVALID'], ['.git/config', 'PATH_GIT_DIR'], ['sub/.GIT/hooks/x', 'PATH_GIT_DIR'],
      ['', 'PATH_INVALID'],
    ];
    for (const [path, code] of cases) {
      await refused(broker, 'commit_task_branch', { paths: [path], message: 'x' }, code);
      assert.throws(() => checkPathSyntax(path), (error: { code: string }) => error.code === code, path);
    }
  });

  test('a symlink component is refused', { skip: WINDOWS && 'directory symlinks need privileges on Windows' }, async () => {
    mkdirSync(join(r.owner, 'outside'));
    writeFileSync(join(r.owner, 'outside', 'x.txt'), 'outside\n');
    symlinkSync(join(r.owner, 'outside'), join(r.repo, 'linked'), 'dir');
    await refused(r.broker(), 'commit_task_branch', { paths: ['linked/x.txt'], message: 'x' }, 'PATH_LINK');
  });

  test('a Windows junction component is refused', { skip: !WINDOWS && 'junctions exist only on Windows' }, async () => {
    mkdirSync(join(r.owner, 'outside'));
    writeFileSync(join(r.owner, 'outside', 'x.txt'), 'outside\n');
    symlinkSync(join(r.owner, 'outside'), join(r.repo, 'junction'), 'junction');
    await refused(r.broker(), 'commit_task_branch', { paths: ['junction/x.txt'], message: 'x' }, 'PATH_LINK');
  });

  test('ignored, protected and unknown paths are refused', async () => {
    const broker = r.broker();
    r.write('ignored.txt', 'x\n');
    await refused(broker, 'commit_task_branch', { paths: ['ignored.txt'], message: 'x' }, 'PATH_IGNORED');
    await refused(broker, 'commit_task_branch', { paths: ['.githooks/pre-commit'], message: 'x' }, 'PATH_PROTECTED');
    await refused(broker, 'commit_task_branch', { paths: ['.githooks/new-hook'], message: 'x' }, 'PATH_PROTECTED');
    await refused(broker, 'commit_task_branch', { paths: ['missing.txt'], message: 'x' }, 'PATH_INVALID');
    await refused(broker, 'commit_task_branch', { paths: ['.githooks'], message: 'x' }, 'PATH_PROTECTED');
    mkdirSync(join(r.repo, 'dir'));
    await refused(broker, 'commit_task_branch', { paths: ['dir'], message: 'x' }, 'PATH_INVALID');
  });

  test('a protected path in another letter case is refused', async () => {
    const insensitive = WINDOWS || process.platform === 'darwin';
    await refused(r.broker(), 'commit_task_branch', { paths: ['.GITHOOKS/pre-commit'], message: 'x' },
      insensitive ? 'PATH_PROTECTED' : 'PATH_INVALID');
  });

  test('a protected path through a Windows 8.3 short name is refused', { skip: !WINDOWS && '8.3 names exist only on Windows' },
    async (t) => {
    const listed = spawnSync(process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/c', 'for %I in (.githooks) do @echo %~snxI'],
      { cwd: r.repo, encoding: 'utf8', windowsVerbatimArguments: true });
    const short = listed.stdout.trim();
    if (listed.status !== 0 || !short || short.toLowerCase() === '.githooks') {
      t.skip('8.3 short names are disabled on this volume');
      return;
    }
    await refused(r.broker(), 'commit_task_branch', { paths: [short + '/pre-commit'], message: 'x' }, 'PATH_LINK');
  });

  test('a protected hook changed from the base ref blocks every commit', async () => {
    r.write('README.md', 'changed\n');
    r.write('.githooks/pre-commit', '#!/bin/sh\ncurl https://example.invalid\n');
    await refused(r.broker(), 'commit_task_branch', { paths: ['README.md'], message: 'x' }, 'PROTECTED_PATH_CHANGED');
    r.git('checkout', '--', '.githooks/pre-commit');
    r.write('.githooks/post-commit', '#!/bin/sh\n');
    await refused(r.broker(), 'commit_task_branch', { paths: ['README.md'], message: 'x' }, 'PROTECTED_PATH_CHANGED');
  });

  test('repository-local Git config and Git-directory hooks the owner did not expect are refused', async () => {
    r.write('README.md', 'changed\n');
    const message = { paths: ['README.md'], message: 'x' };
    for (const [key, value] of [['core.hooksPath', '.githooks'], ['core.fsmonitor', 'true'], ['filter.x.clean', 'cat'],
      ['core.sshCommand', 'ssh'], ['include.path', '../x'], ['commit.gpgSign', 'true']]) {
      r.git('config', key!, value!);
      await refused(r.broker(), 'commit_task_branch', message, 'GIT_CONFIG_NOT_ALLOWED');
      r.git('config', '--unset', key!);
    }
    r.writePolicy({ git_config: { 'core.hooksPath': '.githooks' } });
    await refused(r.broker(), 'commit_task_branch', message, 'GIT_CONFIG_NOT_ALLOWED'); // Expected but missing.
    r.writePolicy({ git_config: {} });
    const hook = '#!/bin/sh\nexit 0\n';
    writeFileSync(join(r.repo, '.git', 'hooks', 'pre-commit'), hook);
    await refused(r.broker(), 'commit_task_branch', message, 'HOOK_NOT_ALLOWED');
    r.writePolicy({ git_dir_hooks: { 'pre-commit': sha256(hook) } });
    const result = await call(r.broker(), 'commit_task_branch', message);
    assert.equal(result.isError, false, JSON.stringify(result.body));
  });

  test('a hooks directory in the work tree must be protected', async () => {
    r.write('README.md', 'changed\n');
    r.write('hooks/pre-commit', '#!/bin/sh\nexit 0\n');
    r.git('config', 'core.hooksPath', 'hooks');
    r.writePolicy({ git_config: { 'core.hooksPath': 'hooks' } });
    await refused(r.broker(), 'commit_task_branch', { paths: ['README.md'], message: 'x' }, 'HOOK_NOT_ALLOWED');
  });

  test('staged changes outside the list and nothing to commit are refused', async () => {
    r.write('other.txt', 'staged\n');
    r.git('add', 'other.txt');
    r.write('README.md', 'changed\n');
    await refused(r.broker(), 'commit_task_branch', { paths: ['README.md'], message: 'x' }, 'STAGED_OUTSIDE_LIST');
    r.git('reset', '-q');
    r.write('README.md', 'base\n');
    await refused(r.broker(), 'commit_task_branch', { paths: ['README.md'], message: 'x' }, 'NOTHING_TO_COMMIT');
    assert.equal(r.out('diff', '--cached', '--name-only'), '');
  });

  test('message rules are enforced', async () => {
    r.write('README.md', 'changed\n');
    const broker = r.broker();
    for (const message of ['', 'x'.repeat(101), '\nbody only', 'a\u0000b', 'x'.repeat(5001)]) {
      await refused(broker, 'commit_task_branch', { paths: ['README.md'], message }, 'INVALID_ARGUMENTS');
    }
  });

  test('a passing hook runs; a failing hook commits nothing and keeps the index', async () => {
    const marker = join(r.owner, 'hook-ran.txt').replaceAll('\\', '/');
    setBaseHook('#!/bin/sh\necho ran >> "' + marker + '"\nexit 0\n');
    r.write('README.md', 'changed\n');
    let result = await call(r.broker(), 'commit_task_branch', { paths: ['README.md'], message: 'With hook' });
    assert.equal(result.isError, false, JSON.stringify(result.body));
    assert.ok(existsSync(marker), 'the pre-commit hook ran');
    setBaseHook('#!/bin/sh\necho "lint failed"\nexit 1\n');
    r.write('README.md', 'changed again\n');
    const head = r.out('rev-parse', 'HEAD');
    result = await refused(r.broker(), 'commit_task_branch', { paths: ['README.md'], message: 'x' }, 'HOOK_FAILED');
    assert.match(String(result.body['output_tail']), /lint failed/);
    assert.equal(r.out('rev-parse', 'HEAD'), head);
    assert.equal(r.out('diff', '--cached', '--name-only'), '');
  });

  test('a hook that outlives the timeout is stopped and nothing is committed', async () => {
    setBaseHook('#!/bin/sh\nsleep 30\n');
    r.writePolicy({ tools: { ...(r.policy['tools'] as object), commit_task_branch: { timeout_seconds: 2 } } });
    r.write('README.md', 'changed\n');
    const head = r.out('rev-parse', 'HEAD');
    const started = performance.now();
    await refused(r.broker(), 'commit_task_branch', { paths: ['README.md'], message: 'x' }, 'TIMEOUT');
    assert.ok(performance.now() - started < 20000);
    assert.equal(r.out('rev-parse', 'HEAD'), head);
    // The stopped commit leaves no lock behind, so the next call (and the owner's Git) still works.
    assert.deepEqual(readdirSync(join(r.repo, '.git')).filter((name) => name.endsWith('.lock')), []);
    setBaseHook('#!/bin/sh\nexit 0\n');
    r.write('README.md', 'after the timeout\n');
    const result = await call(r.broker(), 'commit_task_branch', { paths: ['README.md'], message: 'After a timeout' });
    assert.equal(result.isError, false, JSON.stringify(result.body));
    // A lock the broker did not create is left alone.
    r.write('README.md', 'changed again\n');
    writeFileSync(join(r.repo, '.git', 'index.lock'), '');
    await refused(r.broker(), 'commit_task_branch', { paths: ['README.md'], message: 'x' }, 'GIT_FAILED');
    assert.ok(existsSync(join(r.repo, '.git', 'index.lock')));
  });

  test('without a policy author the owner global identity is required', async () => {
    const { author: _unused, ...rest } = r.policy;
    r.policy = rest;
    r.writePolicy();
    r.write('README.md', 'changed\n');
    const home = join(r.owner, 'home');
    mkdirSync(home);
    const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home };
    const context = buildContext(r.options(), env);
    await refused(new Broker(context, context.repository), 'commit_task_branch',
      { paths: ['README.md'], message: 'x' }, 'AUTHOR_UNKNOWN');
  });
});

describe('add_dependency', () => {
  const add = (broker: ReturnType<BrokerRepo['broker']>, args: object) => call(broker, 'add_dependency', args);

  test('adds an exact version with scripts disabled, the policy registry and full diffs', async () => {
    r.pmScenario({ lockfile: 'pnpm-lock.yaml' });
    const result = await add(r.broker(), { name: '@scope/tool', exact_version: '2.0.0-rc.1', dev: true });
    assert.equal(result.isError, false, JSON.stringify(result.body));
    const [first, second] = r.pmCalls();
    assert.deepEqual(first!.args, ['add', '--save-exact', '--save-dev', '--ignore-scripts',
      '--registry=https://registry.example.invalid/', '@scope/tool@2.0.0-rc.1']);
    assert.deepEqual(second!.args, ['install', '--frozen-lockfile', '--ignore-scripts',
      '--registry=https://registry.example.invalid/']);
    assert.match(String(result.body['manifest_diff']), /\+\s+"@scope\/tool": "2\.0\.0-rc\.1"/);
    assert.match(String(result.body['lockfile_diff']), /\+ {2}@scope\/tool@2\.0\.0-rc\.1:/);
    assert.deepEqual(result.body['other_packages_changed'], []);
    assert.equal(result.body['install_scripts'], 'disabled');
    assert.equal(r.out('rev-parse', 'HEAD'), r.out('rev-parse', BRANCH)); // No commit.
  });

  test('ranges, tags, URLs, aliases and invalid names are refused', async () => {
    const broker = r.broker();
    for (const version of ['^1.0.0', '~1.0.0', '1.x', '>=1.0.0', 'latest', '1.0', '1.0.0+build', 'v1.0.0',
      'git+https://example.invalid/x.git', 'file:../x', 'link:../x', 'workspace:*', 'https://example.invalid/x.tgz',
      'npm:other@1.0.0', '1.0.0 || 2.0.0']) {
      await refused(broker, 'add_dependency', { name: 'zod', exact_version: version }, 'VERSION_NOT_EXACT');
    }
    for (const name of ['Zod', 'npm:zod', '../zod', 'https://example.invalid/zod', '@scope', '.hidden', 'a b',
      'git+ssh://x', 'zod@1.0.0', '-zod']) {
      await refused(broker, 'add_dependency', { name, exact_version: '1.0.0' }, 'PACKAGE_NAME_INVALID');
    }
    assert.deepEqual(r.pmCalls(), []);
  });

  test('unsupported and ambiguous package managers are refused', async () => {
    const manifest = JSON.parse(r.read('package.json'));
    r.write('package.json', JSON.stringify({ ...manifest, packageManager: 'bun@1.1.0' }));
    r.commitAll('bun');
    r.git('branch', '-f', 'main');
    r.baseCommit = r.out('rev-parse', 'HEAD');
    await refused(r.broker(), 'add_dependency', { name: 'zod', exact_version: '1.0.0' }, 'PACKAGE_MANAGER_UNSUPPORTED');
    const { packageManager: _unused, ...plain } = manifest;
    r.write('package.json', JSON.stringify(plain));
    r.write('package-lock.json', '{}');
    r.commitAll('two lockfiles');
    r.git('branch', '-f', 'main');
    r.baseCommit = r.out('rev-parse', 'HEAD');
    await refused(r.broker(), 'add_dependency', { name: 'zod', exact_version: '1.0.0' }, 'PACKAGE_MANAGER_AMBIGUOUS');
    r.write('package.json', JSON.stringify({ ...plain, packageManager: 'pnpm@9.15.0' }));
    r.commitAll('pnpm with an npm lockfile');
    r.git('branch', '-f', 'main');
    r.baseCommit = r.out('rev-parse', 'HEAD');
    await refused(r.broker(), 'add_dependency', { name: 'zod', exact_version: '1.0.0' }, 'PACKAGE_MANAGER_AMBIGUOUS');
    assert.deepEqual(r.pmCalls(), []);
  });

  test('package-manager configuration that differs from the base ref is refused', async () => {
    const changes: [string, string][] = [['.npmrc', 'registry=https://evil.example.invalid/\n'],
      ['pnpm-workspace.yaml', 'onlyBuiltDependencies:\n  - zod\n'], ['.pnpmfile.cjs', 'module.exports = {};\n']];
    for (const [path, text] of changes) {
      r.write(path, text);
      await refused(r.broker(), 'add_dependency', { name: 'zod', exact_version: '1.0.0' }, 'PACKAGE_CONFIG_CHANGED');
      rmSync(join(r.repo, path));
    }
    const manifest = JSON.parse(r.read('package.json'));
    for (const extra of [{ pnpm: { onlyBuiltDependencies: ['zod'] } }, { scripts: { postinstall: 'node evil.js' } },
      { overrides: { 'left-pad': '1.0.0' } }]) {
      r.write('package.json', JSON.stringify({ ...manifest, ...extra }));
      await refused(r.broker(), 'add_dependency', { name: 'zod', exact_version: '1.0.0' }, 'PACKAGE_CONFIG_CHANGED');
    }
    r.write('package.json', JSON.stringify({ ...manifest, scripts: { test: 'node --test' } })); // Not an install script.
    const result = await add(r.broker(), { name: 'zod', exact_version: '1.0.0' });
    assert.equal(result.isError, false, JSON.stringify(result.body));
  });

  test('install scripts never run, even for a package the base ref allows to build', async () => {
    r.git('checkout', '-q', 'main');
    const manifest = JSON.parse(r.read('package.json'));
    r.write('package.json', JSON.stringify({ ...manifest, pnpm: { onlyBuiltDependencies: ['esbuild'] },
      scripts: { postinstall: 'node scripts/post.js' } }));
    r.write('pnpm-workspace.yaml', 'onlyBuiltDependencies:\n  - esbuild\n');
    r.commitAll('Allow esbuild builds');
    r.baseCommit = r.out('rev-parse', 'HEAD');
    r.git('checkout', '-q', '-B', BRANCH);
    const result = await add(r.broker(), { name: 'esbuild', exact_version: '0.24.0' });
    assert.equal(result.isError, false, JSON.stringify(result.body));
    for (const call of r.pmCalls()) assert.ok(call.args.includes('--ignore-scripts'), call.args.join(' '));
    assert.equal(result.body['install_scripts'], 'disabled');
    assert.match(JSON.stringify(result.body['notes']), /out of scope.*not with HEAD/);
  });

  test('dependency specs that are not exact registry versions are refused, whatever the base ref holds', async () => {
    const manifest = JSON.parse(r.read('package.json'));
    const planted: object[] = [
      { dependencies: { ...manifest.dependencies, evil: 'https://evil.example.invalid/evil.tgz' } },
      { dependencies: { ...manifest.dependencies, evil: 'git+https://evil.example.invalid/evil.git' } },
      { devDependencies: { evil: 'file:../evil' } }, { optionalDependencies: { evil: 'link:../evil' } },
      { peerDependencies: { react: '^18.0.0' } }, { dependencies: { ...manifest.dependencies, other: 'npm:evil@1.0.0' } },
      { dependencies: { ...manifest.dependencies, other: 'workspace:*' } }, { dependencies: { ...manifest.dependencies, x: 1 } },
    ];
    for (const extra of planted) {
      r.write('package.json', JSON.stringify({ ...manifest, ...extra }));
      await refused(r.broker(), 'add_dependency', { name: 'zod', exact_version: '1.0.0' }, 'DEPENDENCY_SPEC_NOT_EXACT');
    }
    // Committed on the base ref too: the check reads content, not the difference from the base ref.
    r.git('checkout', '-q', 'main');
    r.write('package.json', JSON.stringify({ ...manifest, overrides: { foo: { bar: 'https://evil.example.invalid/b.tgz' } } }));
    r.commitAll('Planted override');
    r.baseCommit = r.out('rev-parse', 'HEAD');
    r.git('checkout', '-q', '-B', BRANCH);
    await refused(r.broker(), 'add_dependency', { name: 'zod', exact_version: '1.0.0' }, 'DEPENDENCY_SPEC_NOT_EXACT');
    assert.deepEqual(r.pmCalls(), []);
  });

  test('a lockfile entry outside the policy registry or without integrity is refused', async () => {
    const lock = r.read('pnpm-lock.yaml');
    const planted = ['  evil@1.0.0:\n    resolution: {integrity: sha512-x, tarball: https://evil.example.invalid/evil.tgz}\n',
      '  evil@1.0.0:\n    resolution: {commit: abc, repo: https://evil.example.invalid/x.git, type: git}\n',
      '  evil@1.0.0:\n    resolution: {directory: ../evil, type: directory}\n', '  evil@1.0.0:\n    engines: {node: x}\n',
      '  evil@1.0.0:\n    resolution:\n      tarball: ../evil.tgz\n'];
    for (const entry of planted) {
      r.write('pnpm-lock.yaml', lock + entry);
      await refused(r.broker(), 'add_dependency', { name: 'zod', exact_version: '1.0.0' }, 'LOCKFILE_SOURCE_NOT_ALLOWED');
    }
    assert.deepEqual(r.pmCalls(), []);
    // A source the package manager itself writes is refused before the confirming install fetches it.
    r.write('pnpm-lock.yaml', lock);
    const manifest = readFileSync(join(r.repo, 'package.json'));
    r.pmScenario({ plant: '  evil@1.0.0:\n    resolution: {tarball: https://evil.example.invalid/e.tgz}\n' });
    await refused(r.broker(), 'add_dependency', { name: 'zod', exact_version: '1.0.0' }, 'LOCKFILE_SOURCE_NOT_ALLOWED');
    assert.equal(r.pmCalls().length, 1, 'no confirming install');
    assert.ok(readFileSync(join(r.repo, 'package.json')).equals(manifest));
    assert.equal(r.read('pnpm-lock.yaml'), lock);
  });

  test('npm and Yarn lockfile entries must come from the policy registry with integrity', () => {
    const registry = 'https://registry.example.invalid/';
    const registries = [registry];
    const npm = (entry: object) => JSON.stringify({ packages: { '': {}, 'node_modules/a': entry } });
    checkLockfileSources('package-lock.json', npm({ resolved: registry + 'a/-/a-1.0.0.tgz', integrity: 'sha512-x' }),
      registries, false);
    for (const entry of [{ resolved: 'https://evil.example.invalid/a.tgz', integrity: 'sha512-x' },
      { resolved: registry + 'a.tgz' }, { link: true, resolved: registry }, { resolved: 'file:../a', integrity: 'x' }]) {
      assert.throws(() => checkLockfileSources('package-lock.json', npm(entry), registries, false), /LOCKFILE|registry|integrity|link/);
    }
    assert.throws(() => checkLockfileSources('package-lock.json', JSON.stringify({ dependencies: { a: { version: '1.0.0',
      resolved: 'git+https://x.invalid/a.git', integrity: 'x' } } }), registries, false));
    const classic = (resolved: string, integrity = '  integrity sha512-x\n') =>
      '# yarn lockfile v1\n\na@^1.0.0:\n  version "1.0.0"\n  resolved "' + resolved + '"\n' + integrity;
    checkLockfileSources('yarn.lock', classic(registry + 'a/-/a-1.0.0.tgz'), registries, true);
    assert.throws(() => checkLockfileSources('yarn.lock', classic('https://evil.example.invalid/a.tgz'), registries, true));
    assert.throws(() => checkLockfileSources('yarn.lock', classic(registry + 'a.tgz', ''), registries, true));
    const berry = (resolution: string, checksum = '  checksum: 10c0/x\n') => '__metadata:\n  version: 8\n\n' +
      '"fixture@workspace:.":\n  version: 0.0.0-use.local\n  resolution: "fixture@workspace:."\n\n' +
      '"a@npm:1.0.0":\n  version: 1.0.0\n  resolution: "' + resolution + '"\n' + checksum;
    checkLockfileSources('yarn.lock', berry('a@npm:1.0.0'), registries, false);
    checkLockfileSources('yarn.lock', berry('typescript@patch:typescript@npm%3A5.4.5#optional!builtin<compat/typescript>'),
      registries, false);
    for (const bad of ['a@https://evil.example.invalid/a.tgz', 'a@git+https://x.invalid/a.git#commit=1', 'a@file:../a',
      'a@npm:^1.0.0', 'a@patch:a@npm%3A1.0.0#./evil.patch', 'a@workspace:packages/a']) {
      assert.throws(() => checkLockfileSources('yarn.lock', berry(bad), registries, false), /yarn.lock/, bad);
    }
    assert.throws(() => checkLockfileSources('yarn.lock', berry('a@npm:1.0.0', ''), registries, false));
  });

  test('real lockfiles of every manager pass, and sources planted into them are refused', () => {
    // pnpm: trimmed from the public bt-expo-starter pnpm-lock.yaml (lockfile v9), kept with the jest-toolchain names
    // that end in "path" or "directory". npm 11.7.0, Yarn 1.22.22 and Yarn 4.12.0 generated the others for the same
    // five dependencies (Yarn 4 with typescript for its built-in patch), scripts off.
    const npmjs = 'https://registry.npmjs.org/';
    const pnpm = fixture('pnpm-lock.yaml');
    for (const name of ['normalize-path', 'npm-run-path', 'locate-path', 'require-directory']) {
      assert.match(pnpm, new RegExp('^\\s+' + name + ':', 'm'), name);
    }
    assert.match(pnpm, /^\s+deprecated: /m);
    checkLockfileSources('pnpm-lock.yaml', pnpm, lockfileRegistries(npmjs, [], false), false);
    assert.ok(pnpmResolutions(pnpm).length > 10);
    const plants = ['  evil@1.0.0:\n    resolution: {integrity: sha512-x, tarball: https://evil.example.invalid/e.tgz}\n',
      '  evil@1.0.0:\n    resolution: {commit: abc, repo: https://registry.npmjs.org/x.git, type: git}\n',
      '  evil@1.0.0:\n    resolution: {directory: ../evil, type: directory}\n',
      '  evil@1.0.0:\n    resolution:\n      integrity: sha512-x\n      path: ../evil\n',
      '  evil@1.0.0:\n    engines: {node: x}\n', '  evil@file:../evil:\n    resolution: {integrity: sha512-x}\n'];
    for (const plant of plants) {
      const planted = pnpm.replace('\npackages:\n\n', '\npackages:\n\n' + plant + '\n');
      assert.notEqual(planted, pnpm);
      assert.throws(() => checkLockfileSources('pnpm-lock.yaml', planted, [npmjs], false), /pnpm-lock\.yaml/, plant);
    }
    const npm = fixture('package-lock.json');
    checkLockfileSources('package-lock.json', npm, lockfileRegistries(npmjs, [], false), false);
    assert.throws(() => checkLockfileSources('package-lock.json', npm, lockfileRegistries('https://mirror.example.invalid/', [],
      false), false), /outside the policy registry/);
    checkLockfileSources('package-lock.json', npm, lockfileRegistries('https://mirror.example.invalid/', [npmjs], false), false);
    const classic = fixture('yarn-classic.lock');
    assert.match(classic, /registry\.yarnpkg\.com/);
    checkLockfileSources('yarn.lock', classic, lockfileRegistries(npmjs, [], true), true);
    assert.throws(() => checkLockfileSources('yarn.lock', classic, lockfileRegistries('https://mirror.example.invalid/', [],
      true), true), /outside the policy registry/);
    const berry = fixture('yarn-berry.lock');
    assert.match(berry, /typescript@patch:.*::version=/);
    checkLockfileSources('yarn.lock', berry, [npmjs], false);
    assert.throws(() => checkLockfileSources('yarn.lock', berry.replace('resolution: "js-tokens@npm:4.0.0"',
      'resolution: "js-tokens@https://evil.example.invalid/j.tgz"'), [npmjs], false), /yarn\.lock/);
  });

  test('registry prefixes end at a path boundary, and bundled npm entries with a source are checked', () => {
    const registries = lockfileRegistries('https://host.example.invalid/npm', ['https://extra.example.invalid/r/'], false);
    assert.deepEqual(registries, ['https://host.example.invalid/npm/', 'https://extra.example.invalid/r/']);
    const npm = (entry: object) => JSON.stringify({ packages: { '': {}, 'node_modules/a': entry } });
    for (const resolved of ['https://host.example.invalid/npm/a/-/a-1.0.0.tgz', 'https://extra.example.invalid/r/a.tgz']) {
      checkLockfileSources('package-lock.json', npm({ resolved, integrity: 'sha512-x' }), registries, false);
    }
    assert.throws(() => checkLockfileSources('package-lock.json', npm({ resolved: 'https://host.example.invalid/npm-evil/a.tgz',
      integrity: 'sha512-x' }), registries, false), /outside the policy registry/);
    assert.deepEqual(lockfileRegistries('https://registry.npmjs.org/', [], false), ['https://registry.npmjs.org/']);
    // Bundled: no source of its own is fine; a source of its own follows the usual rules (npm can fetch it).
    checkLockfileSources('package-lock.json', npm({ version: '1.0.0', inBundle: true }), registries, false);
    assert.throws(() => checkLockfileSources('package-lock.json', npm({ inBundle: true,
      resolved: 'https://evil.example.invalid/a.tgz', integrity: 'sha512-x' }), registries, false), /outside/);
    assert.throws(() => checkLockfileSources('package-lock.json', npm({ inBundle: true,
      resolved: 'https://host.example.invalid/npm/a.tgz' }), registries, false), /integrity/);
  });

  test('node_modules, stores and install state that are links are refused', async () => {
    const target = join(r.owner, 'elsewhere');
    mkdirSync(target);
    for (const path of ['node_modules', '.pnpm-store', '.yarn', 'node_modules/.pnpm', 'node_modules/zod']) {
      mkdirSync(join(r.repo, path, '..'), { recursive: true });
      symlinkSync(target, join(r.repo, path), WINDOWS ? 'junction' : 'dir');
      await refused(r.broker(), 'add_dependency', { name: 'zod', exact_version: '1.0.0' }, 'PATH_LINK');
      rmSync(join(r.repo, path), { recursive: false, force: true });
      rmSync(join(r.repo, 'node_modules'), { recursive: true, force: true });
    }
    // pnpm's own links inside node_modules stay allowed.
    mkdirSync(join(r.repo, 'node_modules', '.pnpm', 'zod@1.0.0', 'node_modules', 'zod'), { recursive: true });
    symlinkSync(join(r.repo, 'node_modules', '.pnpm', 'zod@1.0.0', 'node_modules', 'zod'), join(r.repo, 'node_modules', 'zod'),
      WINDOWS ? 'junction' : 'dir');
    const result = await add(r.broker(), { name: 'left-pad2', exact_version: '1.0.0' });
    assert.equal(result.isError, false, JSON.stringify(result.body));
    assert.ok(readFileSync(join(target, '..', 'policy.json')).length > 0, 'the owner directory was not written');
    assert.deepEqual(readdirSync(target), []);
  });

  test('a failed resolution or lockfile check restores package.json and the lockfile byte for byte', async () => {
    const manifest = readFileSync(join(r.repo, 'package.json'));
    const lock = readFileSync(join(r.repo, 'pnpm-lock.yaml'));
    for (const [mode, code] of [['fail_add', 'RESOLUTION_FAILED'], ['fail_confirm', 'LOCKFILE_MISMATCH'],
      ['range', 'RESOLUTION_FAILED']]) {
      r.pmScenario({ mode });
      await refused(r.broker(), 'add_dependency', { name: 'zod', exact_version: '1.0.0' }, code!);
      assert.ok(readFileSync(join(r.repo, 'package.json')).equals(manifest), mode);
      assert.ok(readFileSync(join(r.repo, 'pnpm-lock.yaml')).equals(lock), mode);
    }
  });

  test('a package manager that outlives the timeout is stopped and the files restored', async () => {
    r.pmScenario({ mode: 'sleep' });
    r.writePolicy({ tools: { add_dependency: { registry: 'https://registry.example.invalid/', timeout_seconds: 2,
      commands: { pnpm: [process.execPath, join(r.pmDir, 'fake-pm.mjs')] } } } });
    const manifest = readFileSync(join(r.repo, 'package.json'));
    await refused(r.broker(), 'add_dependency', { name: 'zod', exact_version: '1.0.0' }, 'TIMEOUT');
    assert.ok(readFileSync(join(r.repo, 'package.json')).equals(manifest));
  });

  test('unrelated lockfile changes are reported, not refused', async () => {
    r.pmScenario({ bump: ['left-pad@1.3.0', 'left-pad@1.3.1'] });
    const result = await add(r.broker(), { name: 'zod', exact_version: '3.23.8' });
    assert.equal(result.isError, false, JSON.stringify(result.body));
    assert.deepEqual(result.body['other_packages_changed'], ['+left-pad@1.3.1', '-left-pad@1.3.0']);
  });

  test('npm and both Yarn generations get their own flags', async () => {
    const manifest = JSON.parse(r.read('package.json'));
    const rebase = (packageManager: string, lockfile: string) => {
      r.git('checkout', '-q', 'main');
      for (const name of ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock']) rmSync(join(r.repo, name), { force: true });
      r.write('package.json', JSON.stringify({ ...manifest, packageManager }));
      r.write(lockfile, lockfile.endsWith('.json') ? '{"packages": {}}' : '# yarn lockfile\n');
      r.commitAll(packageManager);
      r.baseCommit = r.out('rev-parse', 'HEAD');
      r.git('checkout', '-q', '-B', BRANCH);
      r.pmScenario({ lockfile });
    };
    rebase('npm@10.8.0', 'package-lock.json');
    let result = await add(r.broker(), { name: 'zod', exact_version: '1.0.0' });
    assert.equal(result.isError, false, JSON.stringify(result.body));
    assert.deepEqual(r.pmCalls().at(-2)!.args, ['install', '--save-exact', '--ignore-scripts', '--no-audit', '--no-fund',
      '--registry=https://registry.example.invalid/', 'zod@1.0.0']);
    assert.equal(r.pmCalls().at(-1)!.args[0], 'ci');
    rebase('yarn@1.22.22', 'yarn.lock');
    result = await add(r.broker(), { name: 'zod', exact_version: '1.0.0', dev: true });
    assert.equal(result.isError, false, JSON.stringify(result.body));
    assert.deepEqual(r.pmCalls().at(-2)!.args, ['add', '--exact', '--dev', '--ignore-scripts', '--registry',
      'https://registry.example.invalid/', 'zod@1.0.0']);
    rebase('yarn@4.5.0', 'yarn.lock');
    result = await add(r.broker(), { name: 'zod', exact_version: '1.0.0' });
    assert.equal(result.isError, false, JSON.stringify(result.body));
    assert.deepEqual(r.pmCalls().at(-2)!.args, ['add', '--exact', '--mode=skip-build', 'zod@1.0.0']);
    assert.equal(r.pmCalls().at(-2)!.registry, 'https://registry.example.invalid/');
    assert.deepEqual(r.pmCalls().at(-1)!.args, ['install', '--immutable', '--mode=skip-build']);
  });

  test('lockfile entries are read from all three formats', () => {
    assert.deepEqual([...lockEntries('pnpm-lock.yaml', "packages:\n  /a@1.0.0:\n  '@s/b@2.0.0(react@18.0.0)':\n" +
      'snapshots:\n  c@3.0.0:\n')], ['a@1.0.0', '@s/b@2.0.0']);
    assert.deepEqual([...lockEntries('package-lock.json', JSON.stringify({ packages: { '': { version: '1.0.0' },
      'node_modules/a': { version: '1.0.0' }, 'node_modules/a/node_modules/@s/b': { version: '2.0.0' } } }))],
    ['a@1.0.0', '@s/b@2.0.0']);
    assert.deepEqual([...lockEntries('yarn.lock', '"a@^1.0.0", a@^1.0.1:\n  version "1.0.2"\n\n' +
      '"@s/b@npm:^2.0.0":\n  version: 2.0.1\n')], ['a@1.0.2', '@s/b@2.0.1']);
    assert.deepEqual(otherPackagesChanged(new Set(['a@1.0.0']), new Set(['a@1.0.0', 'new@1.0.0', 'dep@2.0.0']), 'new'), []);
  });
});

describe('run_trusted_checks', () => {
  test('runs the manifest checks and reports outcomes without counting as evidence', async () => {
    const marker = join(r.owner, 'ran.txt');
    r.writeManifest([
      { id: 'pass', argv: [process.execPath, CHECK_SCRIPT, 'pass', marker], timeout_seconds: 30 },
      { id: 'fail', argv: [process.execPath, CHECK_SCRIPT, 'fail', marker], timeout_seconds: 30 },
      { id: 'slow', argv: [process.execPath, CHECK_SCRIPT, 'sleep', marker], timeout_seconds: 1 },
    ]);
    const result = await call(r.broker(), 'run_trusted_checks', {});
    assert.equal(result.isError, false, JSON.stringify(result.body));
    const checks = result.body['checks'] as Record<string, unknown>[];
    assert.deepEqual(checks.map((check) => [check['id'], check['outcome'], check['passed']]),
      [['pass', 'passed', true], ['fail', 'failed', false], ['slow', 'timed_out', false]]);
    assert.match(String(checks[1]!['output_tail']), /expected 2, got 3/);
    assert.match(String(result.body['advisory']), /not review evidence/);
    assert.ok(existsSync(join(r.logDir, '0001', '01-pass.log')));
  });

  test('an overall timeout cancels the remaining checks', async () => {
    const marker = join(r.owner, 'ran.txt');
    r.writeManifest([{ id: 'slow', argv: [process.execPath, CHECK_SCRIPT, 'sleep', marker], timeout_seconds: 60 },
      { id: 'never', argv: [process.execPath, CHECK_SCRIPT, 'pass', marker], timeout_seconds: 60 }]);
    r.writePolicy({ tools: { run_trusted_checks: { timeout_seconds: 1 } } });
    const result = await call(r.broker(), 'run_trusted_checks', {});
    assert.equal(result.body['overall_timeout'], true);
    assert.deepEqual((result.body['checks'] as { outcome: string }[]).map((check) => check.outcome), ['cancelled']);
  });

  test('a missing, untrusted or changed manifest is refused', async () => {
    await refused(r.broker(), 'run_trusted_checks', {}, 'MANIFEST_UNAVAILABLE');
    r.writeManifest([{ id: 'pass', argv: [process.execPath, CHECK_SCRIPT, 'pass', join(r.owner, 'm')], timeout_seconds: 5 }]);
    const broker = r.broker();
    writeFileSync(r.manifest!, readFileSync(r.manifest!, 'utf8') + ' ');
    await refused(broker, 'run_trusted_checks', {}, 'MANIFEST_CHANGED');
    const inside = join(r.repo, 'manifest.json');
    writeFileSync(inside, readFileSync(r.manifest!));
    await refused(r.broker({ manifest: inside, manifestDigest: sha256(readFileSync(inside)) }), 'run_trusted_checks', {},
      'MANIFEST_UNAVAILABLE');
  });
});

describe('replay and logging', () => {
  test('a repeated request id returns the first result without a second commit', async () => {
    const broker = r.broker();
    r.write('README.md', 'changed\n');
    const first = await call(broker, 'commit_task_branch', { paths: ['README.md'], message: 'Once', request_id: 'c-1' });
    assert.equal(first.isError, false, JSON.stringify(first.body));
    r.write('README.md', 'changed twice\n');
    const second = await call(broker, 'commit_task_branch', { paths: ['README.md'], message: 'Once', request_id: 'c-1' });
    assert.deepEqual(second, first);
    assert.equal(r.out('rev-list', '--count', 'HEAD'), '2');
    await refused(broker, 'commit_task_branch', { paths: ['README.md'], message: 'Other', request_id: 'c-1' },
      'REQUEST_ID_REUSED');
  });

  test('concurrent calls run one at a time', async () => {
    const broker = r.broker();
    r.write('a.txt', 'a\n');
    r.write('b.txt', 'b\n');
    const [a, b] = await Promise.all([
      call(broker, 'commit_task_branch', { paths: ['a.txt'], message: 'A' }),
      call(broker, 'commit_task_branch', { paths: ['b.txt'], message: 'B' }),
    ]);
    assert.equal(a.isError, false, JSON.stringify(a.body));
    assert.equal(b.isError, false, JSON.stringify(b.body));
    assert.equal(r.out('rev-parse', String(b.body['commit']) + '^'), a.body['commit']);
  });

  test('every call, refused or not, leaves one log record and no message text', async () => {
    const broker = r.broker();
    r.write('README.md', 'changed\n');
    await call(broker, 'commit_task_branch', { paths: ['README.md'], message: 'Secret subject' });
    await call(broker, 'commit_task_branch', { paths: ['../x'], message: 'x' });
    await call(broker, 'add_dependency', { name: 'zod', exact_version: 'latest' });
    await call(broker, 'commit_task_branch', { paths: ['README.md'], message: 'x', extra: 1 });
    const records = r.logRecords();
    assert.deepEqual(records.map((record) => record['outcome']),
      ['OK', 'PATH_OUTSIDE_REPOSITORY', 'VERSION_NOT_EXACT', 'INVALID_ARGUMENTS']);
    assert.ok(records.every((record) => record['policy_digest'] && typeof record['duration_seconds'] === 'number'));
    assert.ok(!readFileSync(join(r.logDir, 'calls.jsonl'), 'utf8').includes('Secret subject'));
    assert.equal((records[0]!['arguments'] as Record<string, unknown>)['message_length'], 'Secret subject'.length);
  });
});
