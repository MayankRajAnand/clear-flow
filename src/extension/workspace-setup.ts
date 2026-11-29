// Installs and verifies Clear Flow's local agent hooks inside a trusted Git workspace.
// Validates paths (no symlinks, logDir outside repo), hides configs in .git/info/exclude,
// and atomically writes merged configs from agent-hook-config.ts (plus run-hook.cmd on Windows).
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import type { AgentProvider } from '../graph/flow-types.ts';
import { configObject, mergeHookConfig, removeHookConfig, WINDOWS_WRAPPER } from './agent-hook-config.ts';

const run = promisify(execFile);
const CONFIG_PATHS: Record<AgentProvider, string> = {
  copilot: '.github/hooks/clear-flow.json',
  claude: '.claude/settings.local.json',
  codex: '.codex/hooks.json',
};

export interface HookSetup {
  repoRoot: string;
  /** Directory inside VS Code workspace storage, outside the repository. */
  logDir: string;
  scriptPath: string;
  providers: readonly AgentProvider[];
  execPath?: string;
  platform?: NodeJS.Platform;
}

interface FileSnapshot {
  content: string;
  mode: number;
}

/** Runs Git without a shell or repository-selection overrides inherited from a parent process. */
async function git(repoRoot: string, args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  return run('git', ['-C', repoRoot, '-c', 'core.fsmonitor=false', ...args], {
    env, timeout: 3_000, windowsHide: true,
  });
}

/** Resolves metadata through Git so linked worktrees use the common info/exclude file. */
async function gitPaths(repoRoot: string) {
  const { stdout } = await git(repoRoot, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-path', 'info/exclude']);
  const [top, gitDir, exclude] = stdout.trimEnd().split(/\r?\n/);
  if (!top || !gitDir || !exclude || relative(realpathSync(repoRoot), realpathSync(top))) {
    throw new Error('Hook setup requires the root of a Git worktree.');
  }
  return { gitDir: resolve(repoRoot, gitDir), exclude: resolve(repoRoot, exclude) };
}

/** Returns the per-worktree Git directory, including worktrees and submodules with a .git pointer file. */
export async function resolveGitDir(repoRoot: string): Promise<string | undefined> {
  try {
    return (await gitPaths(repoRoot)).gitDir;
  } catch {
    return undefined;
  }
}

/** Reads a regular local config file, distinguishing a missing file from a read failure. */
function readFile(path: string): FileSnapshot | undefined {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) throw new Error(`Expected a regular file at ${path}.`);
    return { content: readFileSync(path, 'utf8'), mode: stat.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Refuses symlinked workspace config directories so installation cannot edit a shared target. */
function repoConfigPath(root: string, entry: string): string {
  let current = root;
  const parts = entry.split('/');
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    try {
      if (!lstatSync(current).isDirectory()) throw new Error(`Expected a real directory at ${current}.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return join(current, parts.at(-1)!);
}

/** Publishes complete files and detects user edits made while setup was being prepared. */
function writeIfChanged(path: string, previous: FileSnapshot | undefined, content: string) {
  if (!isDeepStrictEqual(readFile(path), previous)) throw new Error(`File changed during hook setup: ${path}`);
  if (content === previous?.content) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), `.clear-flow-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: previous?.mode ?? 0o600 });
    if (previous) chmodSync(temp, previous.mode);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Excludes only known local hook paths and refuses tracked files or overriding ignore rules. */
export async function ensureGitExclude(repoRoot: string, providers: readonly AgentProvider[]): Promise<void> {
  const entries = [...new Set(providers.map((provider) => CONFIG_PATHS[provider]))];
  if (!entries.length) return;
  const { exclude } = await gitPaths(repoRoot);
  const { stdout: tracked } = await git(repoRoot, ['ls-files', '--cached', '-z', '--', ...entries]);
  if (tracked) throw new Error(`Hook setup would modify tracked files: ${tracked.split('\0').filter(Boolean).join(', ')}`);

  // Git resolves the shared metadata directory. Refuse an exclude file redirected by a symlink.
  const excludePath = repoConfigPath(dirname(dirname(exclude)), 'info/exclude');
  const previous = readFile(excludePath);
  const content = previous?.content ?? '';
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = new Set(content.split(/\r?\n/));
  const missing = entries.map((entry) => `/${entry}`).filter((entry) => !lines.has(entry));
  if (missing.length) {
    const separator = content && !content.endsWith('\n') ? newline : '';
    writeIfChanged(excludePath, previous, content + separator + ['# Clear Flow local hooks', ...missing, ''].join(newline));
  }

  try {
    const { stdout } = await git(repoRoot, ['check-ignore', '--no-index', '--', ...entries]);
    const ignored = new Set(stdout.trimEnd().split(/\r?\n/));
    if (entries.every((entry) => ignored.has(entry))) return;
  } catch (error) {
    if ((error as { code?: unknown }).code !== 1) throw error;
  }
  throw new Error('A Git ignore rule overrides the local hook exclusions.');
}

/** Resolves the nearest existing ancestor so an as-yet-uncreated log directory cannot hide a symlink. */
function storagePath(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error;
    // A dangling link would let the capture hook open an unexpected destination later.
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw error;
    return join(storagePath(parent), relative(parent, path));
  }
}

/** Validates paths and prepares all selected configs before writing any one of them. */
function prepareSetup(options: HookSetup) {
  const { repoRoot, logDir, scriptPath, providers, execPath = process.execPath, platform = process.platform } = options;
  if ([repoRoot, logDir, scriptPath, execPath].some((path) => !isAbsolute(path) || /[\0\r\n]/.test(path))) {
    throw new Error('Hook setup requires absolute, single-line paths.');
  }
  const root = realpathSync(repoRoot);
  for (const path of [logDir, storagePath(logDir), storagePath(dirname(logDir))]) {
    const fromRoot = relative(root, path);
    if (!isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`)) {
      throw new Error('Hook logs must be stored outside the repository.');
    }
  }
  const wrapper = platform === 'win32' && providers.some((provider) => provider !== 'copilot')
    ? join(dirname(logDir), 'run-hook.cmd')
    : undefined;
  const configs = [...new Set(providers)].map((provider) => {
    const path = repoConfigPath(root, CONFIG_PATHS[provider]);
    const previous = readFile(path);
    const original = previous ? configObject(JSON.parse(previous.content.replace(/^\uFEFF/, '')), path) : {};
    const updated = mergeHookConfig(provider, original, { execPath, scriptPath, logDir, wrapper });
    const content = isDeepStrictEqual(original, updated) ? previous!.content : JSON.stringify(updated, null, 2) + '\n';
    return { entry: CONFIG_PATHS[provider], previous, content };
  });
  return { root, configs, wrapper };
}

/** Checks the generated commands, runtime paths, and Windows wrapper without altering the workspace. */
export function isHookInstalled(options: HookSetup): boolean {
  try {
    const { configs, wrapper } = prepareSetup(options);
    return configs.every(({ previous, content }) => previous?.content === content)
      && (!wrapper || readFile(wrapper)?.content === WINDOWS_WRAPPER);
  } catch {
    return false;
  }
}

/** Installs selected hooks after the VS Code host has obtained consent and confirmed workspace trust. */
export async function installRepoHooks(options: HookSetup & { trusted: boolean }): Promise<void> {
  if (!options.trusted) throw new Error('Hook installation requires a trusted workspace.');
  if (!options.providers.length) return;
  // 1. Validate paths and build merged config contents in memory before touching disk.
  const { root, configs, wrapper } = prepareSetup(options);
  const previousWrapper = wrapper ? readFile(wrapper) : undefined;
  // 2. Hide generated config paths in .git/info/exclude before writing them.
  await ensureGitExclude(root, options.providers);

  // 3. Atomically write the Windows wrapper (if needed) and each provider's hook config.
  if (wrapper) writeIfChanged(wrapper, previousWrapper, WINDOWS_WRAPPER);
  for (const { entry, previous, content } of configs) {
    writeIfChanged(repoConfigPath(root, entry), previous, content);
  }
}

const ALL_PROVIDERS: readonly AgentProvider[] = ['copilot', 'claude', 'codex'];

/** Whether any Clear Flow hook entry is still present, so a refresh never re-adds hooks the user or an uninstall removed. */
export function hasManagedHooks(repoRoot: string): boolean {
  return ALL_PROVIDERS.some((provider) => {
    try {
      const path = repoConfigPath(realpathSync(repoRoot), CONFIG_PATHS[provider]);
      const previous = readFile(path);
      if (!previous) return false;
      const config = configObject(JSON.parse(previous.content.replace(/^\uFEFF/, '')), path);
      return !isDeepStrictEqual(removeHookConfig(provider, config), config);
    } catch {
      return false;
    }
  });
}

/** Removes empty parent directories created for hook configs without touching non-empty user directories. */
function pruneEmptyParents(filePath: string, stopAt: string): void {
  let current = dirname(filePath);
  while (true) {
    const rel = relative(stopAt, current);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) break;
    try {
      rmdirSync(current);
      const next = dirname(current);
      if (next === current) break;
      current = next;
    } catch {
      break;
    }
  }
}

/** Removes Clear Flow's exclusion entries (and header if empty) from `.git/info/exclude`. */
export async function removeGitExclude(repoRoot: string, providers: readonly AgentProvider[] = ALL_PROVIDERS): Promise<void> {
  const targets = new Set(providers.map((provider) => `/${CONFIG_PATHS[provider]}`));
  const allManaged = new Set(ALL_PROVIDERS.map((provider) => `/${CONFIG_PATHS[provider]}`));
  if (!targets.size) return;
  let exclude: string;
  try {
    ({ exclude } = await gitPaths(repoRoot));
  } catch {
    return;
  }
  const excludePath = repoConfigPath(dirname(dirname(exclude)), 'info/exclude');
  const previous = readFile(excludePath);
  if (!previous) return;

  const newline = previous.content.includes('\r\n') ? '\r\n' : '\n';
  const lines = previous.content.split(/\r?\n/);
  const filtered: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (targets.has(line)) continue;
    // Drop the Clear Flow comment header only when no remaining managed entries follow it in this block.
    if (line === '# Clear Flow local hooks') {
      let hasRemainingManaged = false;
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j].trim();
        if (!next || next.startsWith('#')) break;
        if (allManaged.has(next) && !targets.has(next)) {
          hasRemainingManaged = true;
          break;
        }
      }
      if (!hasRemainingManaged) continue;
    }
    filtered.push(line);
  }
  const updated = filtered.join(newline).replace(/(?:\r?\n){3,}/g, `${newline}${newline}`);
  if (updated !== previous.content) {
    writeIfChanged(excludePath, previous, updated);
  }
}

/**
 * Cleanly removes Clear Flow's managed hooks from a repository (deleting config files that only
 * belonged to Clear Flow while preserving user-defined hooks/settings) and cleans `.git/info/exclude`.
 */
export async function removeRepoHooks(options: {
  repoRoot: string;
  providers?: readonly AgentProvider[];
}): Promise<void> {
  const providers = [...new Set(options.providers ?? ALL_PROVIDERS)];
  let root: string | undefined;
  try {
    root = realpathSync(options.repoRoot);
  } catch {
    return;
  }

  for (const provider of providers) {
    try {
      const filePath = repoConfigPath(root, CONFIG_PATHS[provider]);
      const previous = readFile(filePath);
      if (!previous) continue;
      const parsed = configObject(JSON.parse(previous.content.replace(/^\uFEFF/, '')), filePath);
      const remaining = removeHookConfig(provider, parsed);
      if (remaining === undefined) {
        rmSync(filePath, { force: true, maxRetries: 3, retryDelay: 100 });
        pruneEmptyParents(filePath, root);
      } else {
        const nextContent = JSON.stringify(remaining, null, 2) + '\n';
        if (nextContent !== previous.content) writeIfChanged(filePath, previous, nextContent);
      }
    } catch {
      // Keep cleanup resilient if a single config file is unreadable or already removed.
    }
  }
  try {
    await removeGitExclude(root, providers);
  } catch {
    // Non-fatal if the repository's Git metadata is no longer accessible.
  }
}
