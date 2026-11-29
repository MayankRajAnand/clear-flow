// Tracks repositories and local storage directories touched by Clear Flow so `vscode:uninstall`
// can remove every hook entry, exclude line, log directory, and the manifest itself on uninstall.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface InstallManifest {
  repos: string[];
  storageDirs: string[];
}

/** Resolves the user-local manifest directory (`~/.clear-flow`) shared with `dist/uninstall.cjs`. */
export function defaultManifestDir(): string {
  return join(homedir(), '.clear-flow');
}

function manifestFile(manifestDir: string): string {
  return join(manifestDir, 'manifest.json');
}

/** Reads the recorded repo roots and storage directories, returning empty lists if absent. */
export function readManifest(manifestDir = defaultManifestDir()): InstallManifest {
  try {
    const raw = JSON.parse(readFileSync(manifestFile(manifestDir), 'utf8')) as Partial<InstallManifest>;
    const repos = Array.isArray(raw.repos) ? raw.repos.filter((p): p is string => typeof p === 'string' && isAbsolute(p)) : [];
    const storageDirs = Array.isArray(raw.storageDirs)
      ? raw.storageDirs.filter((p): p is string => typeof p === 'string' && isAbsolute(p))
      : [];
    return { repos: [...new Set(repos)], storageDirs: [...new Set(storageDirs)] };
  } catch {
    return { repos: [], storageDirs: [] };
  }
}

function writeManifest(manifest: InstallManifest, manifestDir: string): void {
  mkdirSync(manifestDir, { recursive: true, mode: 0o700 });
  const target = manifestFile(manifestDir);
  const temp = join(manifestDir, `.manifest-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Records a repository root and/or Clear Flow storage directory for cleanup on extension uninstall. */
export function recordInstallation(
  repoRoot?: string,
  storageDir?: string,
  manifestDir = defaultManifestDir(),
): void {
  try {
    const current = readManifest(manifestDir);
    const normRepo = repoRoot && isAbsolute(repoRoot) ? resolve(repoRoot) : undefined;
    const normStorage = storageDir && isAbsolute(storageDir) ? resolve(storageDir) : undefined;
    const nextRepos = normRepo && !current.repos.includes(normRepo)
      ? [...current.repos, normRepo]
      : current.repos;
    const nextStorage = normStorage && !current.storageDirs.includes(normStorage)
      ? [...current.storageDirs, normStorage]
      : current.storageDirs;
    if (nextRepos === current.repos && nextStorage === current.storageDirs) return;
    writeManifest({ repos: nextRepos, storageDirs: nextStorage }, manifestDir);
  } catch {
    // Non-fatal: manifest recording should never block normal extension operation.
  }
}

/** Removes a cleaned-up repository root from the manifest. */
export function forgetRepo(repoRoot: string, manifestDir = defaultManifestDir()): void {
  try {
    const normRepo = resolve(repoRoot);
    const current = readManifest(manifestDir);
    const nextRepos = current.repos.filter((r) => resolve(r) !== normRepo);
    if (nextRepos.length === current.repos.length) return;
    if (!nextRepos.length && !current.storageDirs.length) {
      rmSync(manifestDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      return;
    }
    writeManifest({ repos: nextRepos, storageDirs: current.storageDirs }, manifestDir);
  } catch {
    // Non-fatal.
  }
}

/** Deletes the entire manifest directory (`~/.clear-flow`) after uninstall cleanup completes. */
export function wipeManifest(manifestDir = defaultManifestDir()): void {
  try {
    rmSync(manifestDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // Ignore cleanup errors.
  }
}

/** Returns the parent Clear Flow storage directory (`<workspaceStorage>/<id>/clear-flow`) from a `logsDir`. */
export function clearFlowStorageRoot(logsDir: string): string {
  return dirname(logsDir);
}
