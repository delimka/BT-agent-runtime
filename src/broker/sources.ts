// Where add_dependency's package manager may fetch from and write to: every dependency spec in package.json is an
// exact registry version, every lockfile entry resolves under the policy registry with an integrity hash, and the
// install folders are not links out of the repository. Checks read content only, never the base ref.
// Docs: docs/plans/mcp-capability-broker.md, section 3.2.

import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord } from '../common/files.ts';
import { inside } from '../common/paths.ts';
import { quote, Refusal } from './git.ts';
import { checkPathLinks } from './paths.ts';

export const EXACT_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
// package.json fields whose values are dependency specs.
const SPEC_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
// Fields whose values may nest (npm overrides) but whose leaves are specs.
const OVERRIDE_FIELDS = ['overrides', 'resolutions'];
// Folders and files the package managers write during an install; a link here would redirect those writes.
export const INSTALL_PATHS = ['node_modules', 'node_modules/.pnpm', 'node_modules/.bin', 'node_modules/.modules.yaml',
  '.pnpm-store', '.yarn', '.yarn/cache', '.yarn/unplugged', '.yarn/install-state.gz', '.pnp.cjs', '.pnp.loader.mjs',
  '.pnp.data.json'];

const refuseSpec = (where: string, value: unknown): never => {
  throw new Refusal('DEPENDENCY_SPEC_NOT_EXACT', 'package.json ' + where + ' must be an exact registry version ' +
    '(no range, tag, URL, Git, file, link, workspace or alias): ' + quote(typeof value === 'string' ? value : typeof value) + '.');
};

/** Every dependency spec and override in a package.json is an exact registry version. */
export function checkManifestSpecs(manifest: Record<string, unknown>): void {
  const leaf = (where: string, value: unknown) => {
    if (typeof value !== 'string' || !EXACT_VERSION.test(value)) refuseSpec(where, value);
  };
  const nested = (where: string, value: unknown): void => {
    if (!isRecord(value)) return leaf(where, value);
    for (const [key, item] of Object.entries(value)) nested(where + '.' + key, item);
  };
  for (const field of SPEC_FIELDS) {
    const section = manifest[field];
    if (section === undefined) continue;
    if (!isRecord(section)) refuseSpec(field, section);
    for (const [name, spec] of Object.entries(section as Record<string, unknown>)) leaf(field + '.' + name, spec);
  }
  for (const field of OVERRIDE_FIELDS) if (manifest[field] !== undefined) nested(field, manifest[field]);
  const pnpm = manifest['pnpm'];
  if (isRecord(pnpm) && pnpm['overrides'] !== undefined) nested('pnpm.overrides', pnpm['overrides']);
}

const refuseLock = (lockfile: string, reason: string): never => {
  throw new Refusal('LOCKFILE_SOURCE_NOT_ALLOWED', lockfile + ' ' + reason + '; only registry packages with an ' +
    'integrity hash are allowed.');
};

/** URL prefixes a lockfile entry may resolve to; each ends with "/", so a sibling path never matches. */
export function lockfileRegistries(registry: string, extra: string[], yarnClassic: boolean): string[] {
  const slash = (url: string) => (url.endsWith('/') ? url : url + '/');
  const result = [registry, ...extra].map(slash);
  // Yarn classic writes its default mirror into yarn.lock; it serves the npm registry's packages.
  if (yarnClassic && result.includes('https://registry.npmjs.org/')) result.push('https://registry.yarnpkg.com/');
  return result;
}

function underRegistry(lockfile: string, url: string, registries: string[]): void {
  if (!registries.some((prefix) => url.startsWith(prefix))) {
    refuseLock(lockfile, 'resolves ' + quote(url) + ' outside the policy registry');
  }
}

/** Blocks of a YAML-like lockfile: a header line at `indent` and the more indented lines under it. */
function blocks(text: string, indent: number): { header: string; body: string[] }[] {
  const result: { header: string; body: string[] }[] = [];
  const pad = ' '.repeat(indent);
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (line.startsWith(pad) && !line.startsWith(pad + ' ')) result.push({ header: line.trim(), body: [] });
    else if (line.startsWith(pad + ' ') && result.length) result.at(-1)!.body.push(line.trim());
  }
  return result;
}

/** Each `packages:` entry of a pnpm lockfile with the fields of its `resolution` (flow or block form), or null. */
export function pnpmResolutions(text: string): { key: string; fields: Record<string, string> | null }[] {
  const entries: { key: string; fields: Record<string, string> | null }[] = [];
  let section = '';
  let block = -1; // Indent of a block-form resolution being read, or -1.
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (/^\S/.test(line)) {
      section = line.replace(/:.*$/, '');
      continue;
    }
    if (section !== 'packages') continue;
    const current = entries.at(-1);
    if (/^ {2}\S/.test(line)) {
      entries.push({ key: line.trim().replace(/:$/, '').replace(/^['"]|['"]$/g, ''), fields: null });
      block = -1;
      continue;
    }
    if (current === undefined) continue;
    const indent = line.length - line.trimStart().length;
    if (block !== -1 && indent > block) {
      const field = /^\s+([A-Za-z]+):\s*(.*?)\s*$/.exec(line);
      if (field) current.fields![field[1]!] = field[2]!.replace(/^['"]|['"]$/g, '');
      continue;
    }
    block = -1;
    const resolution = /^ {4}resolution:\s*(.*?)\s*$/.exec(line);
    if (!resolution) continue;
    current.fields = {};
    if (resolution[1] === '') {
      block = 4;
      continue;
    }
    const flow = /^\{(.*)\}$/.exec(resolution[1]!);
    for (const part of (flow ? flow[1]! : resolution[1]!).split(',')) {
      const field = /^\s*([A-Za-z]+):\s*(.*?)\s*$/.exec(part);
      current.fields[field ? field[1]! : '?'] = field ? field[2]!.replace(/^['"]|['"]$/g, '') : part;
    }
  }
  return entries;
}

function checkPnpm(text: string, registries: string[]): void {
  const lockfile = 'pnpm-lock.yaml';
  // Deprecation notices are free text; every other URL or source protocol names where a package comes from.
  const data = text.replace(/\r\n?/g, '\n').split('\n').filter((line) => !/^\s*deprecated:/.test(line)).join('\n');
  for (const match of data.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s'",}()]+/gi)) underRegistry(lockfile, match[0], registries);
  // A protocol as a value (`version: link:../x`) or after a name in a key (`x@file:../x`); never a bare name.
  const source = /(?::\s+['"]?|@)(link|file|git|git\+[a-z]+|github|gitlab|bitbucket|workspace|portal|patch):/.exec(data);
  if (source) refuseLock(lockfile, 'has a ' + quote(source[1] + ':') + ' source');
  for (const entry of pnpmResolutions(data)) {
    const fields = entry.fields;
    if (fields === null) refuseLock(lockfile, 'entry ' + quote(entry.key) + ' has no resolution');
    const other = Object.keys(fields!).find((name) => name !== 'integrity' && name !== 'tarball');
    if (other !== undefined) {
      refuseLock(lockfile, 'entry ' + quote(entry.key) + ' has a non-registry resolution field ' + quote(other));
    }
    if (!fields!['integrity']) refuseLock(lockfile, 'entry ' + quote(entry.key) + ' has no integrity hash');
    if (fields!['tarball'] !== undefined) underRegistry(lockfile, fields!['tarball'], registries);
  }
}

function checkNpm(text: string, registries: string[]): void {
  const lockfile = 'package-lock.json';
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return refuseLock(lockfile, 'is not valid JSON');
  }
  if (!isRecord(data)) return refuseLock(lockfile, 'is not a JSON object');
  const entry = (key: string, value: unknown) => {
    if (!isRecord(value)) return refuseLock(lockfile, 'entry ' + quote(key) + ' is not an object');
    // npm unpacks a bundled entry from its parent's tarball and fetches it by itself only when the bundle lacks it
    // or the root project is the bundler (arborist reify.js, `inDepBundle` and `#bundleMissing`). Without a source of
    // its own such a fetch goes to the policy registry; with one, the usual rules apply.
    const bundled = value['inBundle'] === true || value['bundled'] === true;
    if (bundled && value['resolved'] === undefined && value['integrity'] === undefined) return;
    if (value['link'] === true) refuseLock(lockfile, 'entry ' + quote(key) + ' is a link');
    if (typeof value['resolved'] !== 'string') refuseLock(lockfile, 'entry ' + quote(key) + ' has no resolved URL');
    underRegistry(lockfile, value['resolved'] as string, registries);
    if (typeof value['integrity'] !== 'string' || !value['integrity']) {
      refuseLock(lockfile, 'entry ' + quote(key) + ' has no integrity hash');
    }
  };
  if (data['packages'] !== undefined) {
    if (!isRecord(data['packages'])) refuseLock(lockfile, 'packages is not an object');
    for (const [key, value] of Object.entries(data['packages'] as Record<string, unknown>)) if (key !== '') entry(key, value);
  }
  const legacy = (dependencies: unknown, path: string): void => {
    if (dependencies === undefined) return;
    if (!isRecord(dependencies)) return refuseLock(lockfile, path + ' is not an object');
    for (const [name, value] of Object.entries(dependencies)) {
      entry(path + '.' + name, value);
      legacy((value as Record<string, unknown>)['dependencies'], path + '.' + name + '.dependencies');
    }
  };
  legacy(data['dependencies'], 'dependencies');
}

function checkYarnClassic(text: string, registries: string[]): void {
  const lockfile = 'yarn.lock';
  for (const entry of blocks(text, 0)) {
    const resolved = entry.body.map((line) => /^resolved\s+"?([^"\s]+)"?$/.exec(line)).find(Boolean);
    if (!resolved) refuseLock(lockfile, 'entry ' + quote(entry.header) + ' has no resolved URL');
    underRegistry(lockfile, resolved![1]!, registries);
    if (!entry.body.some((line) => /^integrity\s+\S/.test(line))) {
      refuseLock(lockfile, 'entry ' + quote(entry.header) + ' has no integrity hash');
    }
  }
}

const VERSION_TEXT = EXACT_VERSION.source.slice(1, -1);
// Yarn's own compatibility patches (typescript, resolve, fsevents), applied to a registry package.
const BUILTIN_PATCH = new RegExp('^(@?[^@]+)@patch:\\1@npm%3A' + VERSION_TEXT + '#optional!builtin<compat/[a-z-]+>' +
  '(?:::version=' + VERSION_TEXT + '&hash=[0-9a-f]+)?$');

function checkYarnBerry(text: string): void {
  const lockfile = 'yarn.lock';
  for (const entry of blocks(text, 0)) {
    if (entry.header.startsWith('__metadata')) continue;
    const resolution = entry.body.map((line) => /^resolution:\s*"?([^"]+)"?$/.exec(line)).find(Boolean)?.[1];
    if (resolution === undefined) refuseLock(lockfile, 'entry ' + quote(entry.header) + ' has no resolution');
    if (/^@?[^@]+@workspace:\.$/.test(resolution!)) continue; // The project itself.
    const registryPackage = /^@?[^@]+@npm:(.+)$/.exec(resolution!);
    if (!(registryPackage && EXACT_VERSION.test(registryPackage[1]!)) && !BUILTIN_PATCH.test(resolution!)) {
      refuseLock(lockfile, 'entry ' + quote(entry.header) + ' resolves to ' + quote(resolution));
    }
    if (!entry.body.some((line) => /^checksum:\s*\S/.test(line))) {
      refuseLock(lockfile, 'entry ' + quote(entry.header) + ' has no checksum');
    }
  }
}

/**
 * Refuse a lockfile with an entry that does not come from an allowed registry with an integrity hash. Yarn Berry
 * lockfiles hold no URLs (`npm:` resolutions use the registry passed on the command line), so `registries` is
 * not used for them.
 */
export function checkLockfileSources(lockfile: string, text: string, registries: string[], yarnClassic: boolean): void {
  if (lockfile === 'pnpm-lock.yaml') checkPnpm(text, registries);
  else if (lockfile === 'package-lock.json') checkNpm(text, registries);
  else if (yarnClassic) checkYarnClassic(text, registries);
  else checkYarnBerry(text);
}

/**
 * The install folders are plain folders in the repository, and every link directly in node_modules (pnpm makes
 * them) stays inside node_modules. Deeper links are not inspected; see the design note, section 2.1.
 */
export function checkInstallPaths(repository: string): void {
  for (const path of INSTALL_PATHS) checkPathLinks(repository, path);
  const modules = join(repository, 'node_modules');
  if (!existsSync(modules)) return;
  const root = realpathSync.native(modules);
  const scan = (directory: string, depth: number) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (lstatSync(path).isSymbolicLink()) {
        let real: string;
        try {
          real = realpathSync.native(path);
        } catch {
          continue; // A dangling link writes nowhere; the package manager replaces it.
        }
        if (!inside(real, root)) {
          throw new Refusal('PATH_LINK', 'node_modules entry links outside node_modules: ' + quote(entry.name) + '.');
        }
      } else if (depth === 0 && entry.isDirectory() && entry.name.startsWith('@')) {
        scan(path, 1);
      }
    }
  };
  scan(modules, 0);
}
