// Standalone cleanup script executed by VS Code's `vscode:uninstall` lifecycle hook.
// Removes Clear Flow's managed hook entries, `.git/info/exclude` lines, workspace log/cache storage,
// and `~/.clear-flow` manifest while preserving all unrelated user hooks and settings.
import { rmSync } from 'node:fs';
import { readManifest, wipeManifest } from '../extension/install-registry.ts';
import { removeRepoHooks } from '../extension/workspace-setup.ts';

export async function runUninstallCleanup(manifestDir?: string): Promise<void> {
  const { repos, storageDirs } = readManifest(manifestDir);
  for (const repoRoot of repos) {
    try {
      await removeRepoHooks({ repoRoot });
    } catch {
      // Keep uninstall fail-open so one missing/locked repo never blocks cleaning the rest.
    }
  }
  for (const storageDir of storageDirs) {
    try {
      rmSync(storageDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // Ignore storage cleanup errors.
    }
  }
  wipeManifest(manifestDir);
}

declare const require: { main?: unknown } | undefined;
declare const module: unknown;

if (typeof require !== 'undefined' && require?.main === module) {
  void runUninstallCleanup().catch(() => {
    // Never fail VS Code's uninstall lifecycle hook.
  });
}
