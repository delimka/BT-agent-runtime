// add_dependency: add one exact package version with the project's package manager and return the diffs.
// Docs: docs/plans/mcp-capability-broker.md, section 3.2.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonical } from '../common/digest.ts';
import { isRecord } from '../common/files.ts';
import {
  type Context, Refusal, checkBranch, checkNoOperation, checkRepository, checkUnchangedFromBase, git, quote,
} from './git.ts';
import { checkPathLinks } from './paths.ts';
import type { DependencyPolicy, PackageManager } from './policy.ts';
import { runChild, tailOf } from './process.ts';
import { checkInstallPaths, checkLockfileSources, checkManifestSpecs, EXACT_VERSION, lockfileRegistries } from './sources.ts';

const NAME = /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/;
export const LOCKFILES: Record<string, PackageManager> = {
  'pnpm-lock.yaml': 'pnpm', 'package-lock.json': 'npm', 'yarn.lock': 'yarn',
};
// Lockfiles of managers this slice does not drive; their presence makes the choice ambiguous.
const OTHER_LOCKFILES = ['npm-shrinkwrap.json', 'bun.lockb', 'bun.lock'];
// Package-manager configuration that changes what runs or where packages come from; must equal the base ref.
export const CONFIG_PATHS = ['.npmrc', '.pnpmfile.cjs', 'pnpm-workspace.yaml', '.yarnrc', '.yarnrc.yml', '.yarn/plugins',
  '.yarn/releases', '.yarn/patches'];
// package.json fields that configure installs or run code during them; must equal the base ref.
// devEngines: pnpm 10 can download the runtime it names.
export const MANIFEST_FIELDS = ['packageManager', 'pnpm', 'overrides', 'resolutions', 'workspaces', 'dependenciesMeta',
  'trustedDependencies', 'bundleDependencies', 'bundledDependencies', 'devEngines'];
const LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall', 'preprepare', 'prepare', 'postprepare', 'prepublish',
  'dependencies'];
export const NOTES = ['Install scripts never run (--ignore-scripts or skip-build); packages that need install or build ' +
  'scripts are out of scope for this tool.', 'The diffs compare with the working tree before this call, not with HEAD.'];
const OUTPUT_TAIL_BYTES = 4096;

export interface DependencyArguments {
  name: string;
  exact_version: string;
  dev?: boolean;
}

export interface Detected {
  manager: PackageManager;
  major: number | null; // From the packageManager field when present.
  lockfile: string;
}

function readJson(text: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Refusal('PACKAGE_JSON_INVALID', what + ' is not valid JSON.');
  }
  if (!isRecord(value)) throw new Refusal('PACKAGE_JSON_INVALID', what + ' must be a JSON object.');
  return value;
}

/** The project's package manager from the packageManager field and the lockfiles; refuse anything unclear. */
export function detectManager(packageJson: Record<string, unknown>, present: string[]): Detected {
  const others = present.filter((name) => OTHER_LOCKFILES.includes(name));
  if (others.length) {
    throw new Refusal('PACKAGE_MANAGER_UNSUPPORTED', 'Lockfile of an unsupported package manager: ' + quote(others[0]) + '.');
  }
  const locks = present.filter((name) => name in LOCKFILES);
  const field = packageJson['packageManager'];
  if (field !== undefined) {
    const match = typeof field === 'string' ? /^(pnpm|npm|yarn)@(\d+)\.\d+\.\d+/.exec(field) : null;
    if (match === null) {
      throw new Refusal('PACKAGE_MANAGER_UNSUPPORTED', 'packageManager is not pnpm, npm or yarn: ' + quote(field) + '.');
    }
    const manager = match[1] as PackageManager;
    const lockfile = Object.keys(LOCKFILES).find((name) => LOCKFILES[name] === manager)!;
    if (locks.some((name) => name !== lockfile)) {
      throw new Refusal('PACKAGE_MANAGER_AMBIGUOUS', 'packageManager names ' + manager + ' but the repository has ' +
        locks.join(', ') + '.');
    }
    return { manager, major: Number(match[2]), lockfile };
  }
  if (locks.length !== 1) {
    throw new Refusal('PACKAGE_MANAGER_AMBIGUOUS', 'Set packageManager in package.json or keep exactly one lockfile; found ' +
      (locks.length ? locks.join(', ') : 'none') + '.');
  }
  const manager = LOCKFILES[locks[0]!]!;
  if (manager === 'yarn') {
    throw new Refusal('PACKAGE_MANAGER_AMBIGUOUS', 'Yarn projects must set packageManager so the Yarn version is known.');
  }
  return { manager, major: null, lockfile: locks[0]! };
}

/** The commands for one manager: add the package, then confirm the lockfile without changing it. Scripts never run. */
export function commands(detected: Detected, prefix: string[], spec: string, dev: boolean,
  registry: string): { add: string[]; confirm: string[]; env: Record<string, string> } {
  const save = dev ? ['--save-dev'] : [];
  switch (detected.manager) {
    case 'pnpm':
      return {
        add: [...prefix, 'add', '--save-exact', ...save, '--ignore-scripts', '--registry=' + registry, spec],
        confirm: [...prefix, 'install', '--frozen-lockfile', '--ignore-scripts', '--registry=' + registry], env: {},
      };
    case 'npm':
      return {
        add: [...prefix, 'install', '--save-exact', ...save, '--ignore-scripts', '--no-audit', '--no-fund',
          '--registry=' + registry, spec],
        confirm: [...prefix, 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=' + registry], env: {},
      };
    case 'yarn':
      if (detected.major === 1) {
        return {
          add: [...prefix, 'add', '--exact', ...(dev ? ['--dev'] : []), '--ignore-scripts', '--registry', registry, spec],
          confirm: [...prefix, 'install', '--frozen-lockfile', '--ignore-scripts', '--registry', registry], env: {},
        };
      }
      return {
        add: [...prefix, 'add', '--exact', ...(dev ? ['--dev'] : []), '--mode=skip-build', spec],
        confirm: [...prefix, 'install', '--immutable', '--mode=skip-build'],
        env: { YARN_NPM_REGISTRY_SERVER: registry, YARN_ENABLE_SCRIPTS: 'false' },
      };
  }
}

/** name@version entries of a lockfile, for spotting unrelated re-resolution. */
export function lockEntries(lockfile: string, text: string | null): Set<string> {
  const entries = new Set<string>();
  if (text === null) return entries;
  const split = (key: string): [string, string] | null => {
    const at = key.indexOf('@', 1);
    return at > 0 ? [key.slice(0, at), key.slice(at + 1)] : null;
  };
  if (lockfile === 'package-lock.json') {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return entries;
    }
    const packages = isRecord(data) && isRecord(data['packages']) ? data['packages'] : {};
    for (const [key, value] of Object.entries(packages)) {
      if (!key || !isRecord(value) || typeof value['version'] !== 'string') continue;
      entries.add(key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length) + '@' + value['version']);
    }
    return entries;
  }
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lockfile === 'pnpm-lock.yaml') {
    let inPackages = false;
    for (const line of lines) {
      if (/^\S/.test(line)) inPackages = line.startsWith('packages:');
      const match = inPackages ? /^ {2}(\S.*):\s*$/.exec(line) : null;
      if (!match) continue;
      const key = match[1]!.replace(/^['"]|['"]$/g, '').replace(/^\//, '').replace(/\(.*$/, '');
      const parts = split(key) ?? (key.lastIndexOf('/') > 0 ? [key.slice(0, key.lastIndexOf('/')), key.slice(key.lastIndexOf('/') + 1)] : null);
      if (parts) entries.add(parts[0] + '@' + parts[1]);
    }
    return entries;
  }
  let name: string | null = null;
  for (const line of lines) {
    if (/^[^\s#]/.test(line) && line.endsWith(':')) {
      const first = line.slice(0, -1).split(',')[0]!.trim().replace(/^"|"$/g, '');
      name = first.startsWith('__metadata') ? null : split(first)?.[0] ?? null;
      continue;
    }
    const version = /^ {2}version:? "?([^"\s]+)"?\s*$/.exec(line);
    if (version && name !== null) {
      entries.add(name + '@' + version[1]);
      name = null;
    }
  }
  return entries;
}

/** Entries removed, or whose package moved to another version, other than the package being added. */
export function otherPackagesChanged(before: Set<string>, after: Set<string>, added: string): string[] {
  const nameOf = (entry: string) => entry.slice(0, entry.indexOf('@', 1));
  const namesBefore = new Set([...before].map(nameOf));
  const changed = new Set<string>();
  for (const entry of before) if (!after.has(entry) && nameOf(entry) !== added) changed.add('-' + entry);
  for (const entry of after) {
    if (!before.has(entry) && nameOf(entry) !== added && namesBefore.has(nameOf(entry))) changed.add('+' + entry);
  }
  return [...changed].sort().slice(0, 200);
}

function show(context: Context, path: string): string | null {
  const result = git(context, ['show', context.baseCommit + ':' + path]);
  return result.status === 0 ? result.stdout : null;
}

function diff(context: Context, callDir: string, name: string, before: Buffer | null, after: Buffer | null): string {
  const left = join(callDir, name + '.before');
  const right = join(callDir, name + '.after');
  writeFileSync(left, before ?? '');
  writeFileSync(right, after ?? '');
  // Run outside the repository so its config cannot add an external diff program.
  const result = spawnSync(context.gitProgram, ['diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv',
    '--', name + '.before', name + '.after'], { cwd: callDir, env: context.env, encoding: 'utf8', windowsHide: true,
    timeout: 60_000, maxBuffer: 256 * 1024 * 1024 });
  const text = result.stdout ?? '';
  writeFileSync(join(callDir, name + '.diff'), text);
  return text;
}

const readOrNull = (path: string) => (existsSync(path) ? readFileSync(path) : null);

export async function addDependency(context: Context, policy: DependencyPolicy, args: DependencyArguments,
  callDir: string): Promise<Record<string, unknown>> {
  if (args.name.length > 214 || !NAME.test(args.name)) {
    throw new Refusal('PACKAGE_NAME_INVALID', 'name must be an npm package name (lower case, optional @scope/): ' +
      quote(args.name) + '.');
  }
  if (!EXACT_VERSION.test(args.exact_version)) {
    throw new Refusal('VERSION_NOT_EXACT', 'exact_version must be a full version such as 1.2.3, not a range, tag, ' +
      'URL or alias: ' + quote(args.exact_version) + '.');
  }
  checkRepository(context);
  checkBranch(context);
  checkNoOperation(context);
  checkUnchangedFromBase(context, context.policy.protectedPaths, 'PROTECTED_PATH_CHANGED');
  // The package manager runs outside the sandbox: nothing it reads or writes may be a link out of the repository.
  const managed = ['package.json', ...Object.keys(LOCKFILES), ...OTHER_LOCKFILES];
  for (const path of [...managed, ...CONFIG_PATHS]) checkPathLinks(context.repository, path);
  checkInstallPaths(context.repository);
  const manifestPath = join(context.repository, 'package.json');
  if (!existsSync(manifestPath)) throw new Refusal('PACKAGE_JSON_INVALID', 'The repository has no package.json.');
  const manifestBefore = readFileSync(manifestPath);
  const packageJson = readJson(manifestBefore.toString('utf8'), 'package.json');
  const present = [...Object.keys(LOCKFILES), ...OTHER_LOCKFILES].filter((name) => existsSync(join(context.repository, name)));
  const detected = detectManager(packageJson, present);
  checkUnchangedFromBase(context, CONFIG_PATHS, 'PACKAGE_CONFIG_CHANGED');
  const baseText = show(context, 'package.json');
  if (baseText === null) throw new Refusal('PACKAGE_CONFIG_CHANGED', 'package.json is not in the base ref.');
  const base = readJson(baseText, 'package.json in the base ref');
  const scripts = (value: Record<string, unknown>) => {
    const all = isRecord(value['scripts']) ? value['scripts'] : {};
    return Object.fromEntries(LIFECYCLE_SCRIPTS.filter((key) => Object.hasOwn(all, key)).map((key) => [key, all[key]]));
  };
  for (const field of [...MANIFEST_FIELDS, 'scripts']) {
    const current = field === 'scripts' ? scripts(packageJson) : packageJson[field] ?? null;
    const expected = field === 'scripts' ? scripts(base) : base[field] ?? null;
    if (!canonical(current).equals(canonical(expected))) {
      throw new Refusal('PACKAGE_CONFIG_CHANGED', 'package.json ' + (field === 'scripts' ? 'install scripts differ' :
        quote(field) + ' differs') + ' from the base ref ' + quote(context.policy.baseRef) + '.');
    }
  }
  // Content checks, whatever the base ref holds: the package manager fetches what these files name.
  checkManifestSpecs(packageJson);
  const lockPath = join(context.repository, detected.lockfile);
  const lockBefore = readOrNull(lockPath);
  const yarnClassic = detected.major === 1;
  const registries = lockfileRegistries(policy.registry, policy.lockfileRegistries, yarnClassic);
  if (lockBefore !== null) checkLockfileSources(detected.lockfile, lockBefore.toString('utf8'), registries, yarnClassic);
  const restore = () => {
    // A link planted while the package manager ran must not redirect the owner-side write.
    checkPathLinks(context.repository, 'package.json');
    checkPathLinks(context.repository, detected.lockfile);
    writeFileSync(manifestPath, manifestBefore);
    if (lockBefore === null) rmSync(lockPath, { force: true });
    else writeFileSync(lockPath, lockBefore);
  };
  const guarded = (check: () => void) => {
    try {
      check();
    } catch (error) {
      restore();
      throw error;
    }
  };
  const spec = args.name + '@' + args.exact_version;
  const plan = commands(detected, policy.commands[detected.manager] ?? [detected.manager], spec, args.dev === true,
    policy.registry);
  const env = { ...context.env, ...plan.env };
  const deadline = performance.now() + policy.timeoutSeconds * 1000;
  const step = async (argv: string[], log: string, failure: string) => {
    const output = join(callDir, log);
    const seconds = Math.max(1, (deadline - performance.now()) / 1000);
    const result = await runChild(argv, { cwd: context.repository, env, timeoutSeconds: seconds, outputFile: output });
    if (result.timedOut || result.exitCode !== 0) {
      restore();
      const tail = tailOf(output, OUTPUT_TAIL_BYTES);
      if (result.timedOut) {
        throw new Refusal('TIMEOUT', detected.manager + ' did not finish within ' + policy.timeoutSeconds +
          ' seconds; package.json and the lockfile were restored.', { output_tail: tail });
      }
      throw new Refusal(failure, detected.manager + ' failed' + (result.startError ? ' (' + result.startError + ')' : '') +
        '; package.json and the lockfile were restored.', { exit_code: result.exitCode, output_tail: tail });
    }
  };
  copyFileSync(manifestPath, join(callDir, 'package.json.original'));
  await step(plan.add, 'add.log', 'RESOLUTION_FAILED');
  let saved: Record<string, unknown> = {};
  guarded(() => {
    checkPathLinks(context.repository, 'package.json');
    checkPathLinks(context.repository, detected.lockfile);
    saved = readJson(readFileSync(manifestPath, 'utf8'), 'package.json after the install');
    const section = saved[args.dev ? 'devDependencies' : 'dependencies'];
    if (!isRecord(section) || section[args.name] !== args.exact_version) {
      throw new Refusal('RESOLUTION_FAILED', 'package.json does not list ' + quote(spec) + ' exactly after the install; ' +
        'package.json and the lockfile were restored.');
    }
    checkManifestSpecs(saved);
    const lockAdded = readOrNull(lockPath);
    if (lockAdded === null) {
      throw new Refusal('LOCKFILE_MISMATCH', 'The install left no ' + detected.lockfile + '; package.json was restored.');
    }
    // Checked before the confirming install, which fetches whatever the lockfile names.
    checkLockfileSources(detected.lockfile, lockAdded.toString('utf8'), registries, yarnClassic);
  });
  await step(plan.confirm, 'confirm.log', 'LOCKFILE_MISMATCH');
  const manifestAfter = readFileSync(manifestPath);
  const lockAfter = readOrNull(lockPath);
  if (lockAfter === null) {
    restore();
    throw new Refusal('LOCKFILE_MISMATCH', 'The install left no ' + detected.lockfile + '; package.json was restored.');
  }
  return {
    package: args.name, version: args.exact_version, dev: args.dev === true, package_manager: detected.manager,
    install_scripts: 'disabled', notes: NOTES,
    manifest_diff: diff(context, callDir, 'package.json', manifestBefore, manifestAfter),
    lockfile_diff: diff(context, callDir, detected.lockfile, lockBefore, lockAfter),
    other_packages_changed: otherPackagesChanged(lockEntries(detected.lockfile, lockBefore?.toString('utf8') ?? null),
      lockEntries(detected.lockfile, lockAfter.toString('utf8')), args.name),
  };
}
