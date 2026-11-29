// Verifies local hook installation in disposable Git repositories and checks the generated commands.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hasManagedHooks, installRepoHooks, isHookInstalled, removeRepoHooks, resolveGitDir, type HookSetup } from './workspace-setup.ts';

const COPILOT = '.github/hooks/clear-flow.json';
const CLAUDE = '.claude/settings.local.json';
const CODEX = '.codex/hooks.json';
const ALL = ['copilot', 'claude', 'codex'] as const;
let temp: string;
let setup: HookSetup & { trusted: boolean };

/** Runs Git against the disposable fixture. */
function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

/** Writes an existing config or fixture without changing other repository files. */
function fixture(relative: string, content: string | object): string {
  const path = join(setup.repoRoot, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return path;
}

/** Reads a fixture config so the test can inspect its actual provider format. */
function config(relative: string) {
  return JSON.parse(readFileSync(join(setup.repoRoot, relative), 'utf8'));
}

/** Creates a stand-in that reports the arguments, environment and stdin received from the shell. */
function captureProbe(scriptPath: string) {
  mkdirSync(dirname(scriptPath));
  writeFileSync(scriptPath, `
    const fs = require('node:fs');
    process.stderr.write('ignored runtime diagnostic');
    process.stdout.write(JSON.stringify({
      argv: process.argv.slice(2), flag: process.env.ELECTRON_RUN_AS_NODE, input: JSON.parse(fs.readFileSync(0, 'utf8'))
    }));
  `);
}

beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), 'clear-flow-setup-')));
  const repoRoot = join(temp, 'repo');
  mkdirSync(repoRoot);
  git(repoRoot, 'init', '--quiet');
  setup = {
    repoRoot, trusted: true, providers: ALL, platform: 'linux',
    logDir: join(temp, 'Workspace Storage', 'logs'),
    scriptPath: join(temp, 'extension', 'hook-capture.cjs'),
    execPath: process.execPath,
  };
});

afterEach(() => {
  rmSync(temp, { recursive: true, force: true });
});

describe('local agent hook installation', () => {
  it('installs each provider, excludes the files from Git status, and is idempotent', async () => {
    expect(isHookInstalled(setup)).toBe(false);
    await installRepoHooks(setup);
    expect(isHookInstalled(setup)).toBe(true);
    expect(git(setup.repoRoot, 'status', '--porcelain', '--untracked-files=all')).toBe('');

    const exclude = join(setup.repoRoot, '.git', 'info', 'exclude');
    const paths = [COPILOT, CLAUDE, CODEX].map((path) => join(setup.repoRoot, path)).concat(exclude);
    const before = paths.map((path) => readFileSync(path, 'utf8'));
    expect(before.at(-1)).toContain(`/${COPILOT}\n/${CLAUDE}\n/${CODEX}\n`);
    await installRepoHooks(setup);
    expect(paths.map((path) => readFileSync(path, 'utf8'))).toEqual(before);
    expect(Object.keys(config(COPILOT).hooks)).toEqual(['userPromptSubmitted', 'userPromptTransformed', 'agentStop']);
    expect(Object.keys(config(CLAUDE).hooks)).toEqual(['UserPromptSubmit', 'Stop']);
    expect(Object.keys(config(CODEX).hooks)).toEqual(['UserPromptSubmit', 'Stop']);
  });

  it('reports managed hooks only while Clear Flow entries remain, ignoring user hooks', async () => {
    fixture(CODEX, { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'user-hook' }] }] } });
    expect(hasManagedHooks(setup.repoRoot)).toBe(false);
    await installRepoHooks(setup);
    expect(hasManagedHooks(setup.repoRoot)).toBe(true);
    await removeRepoHooks({ repoRoot: setup.repoRoot });
    expect(hasManagedHooks(setup.repoRoot)).toBe(false);
    expect(config(CODEX).hooks.Stop[0].hooks[0].command).toBe('user-hook');
  });

  it('preserves user hooks and settings during install and refresh', async () => {
    const userHook = { type: 'command', command: 'existing-hook', timeout: 20 };
    const matchedGroup = { matcher: 'custom', hooks: [userHook] };
    const copilotHook = { type: 'command', bash: 'another-hook', env: { USER_VAR: '1' } };
    fixture(CLAUDE, { permissions: { deny: ['Read(.env)'] }, hooks: { UserPromptSubmit: [matchedGroup], PreToolUse: [matchedGroup] } });
    fixture(CODEX, { description: 'Team hooks', hooks: { Stop: [matchedGroup] } });
    fixture(COPILOT, { version: 1, hooks: { agentStop: [copilotHook] } });

    await installRepoHooks(setup);
    const changed = { ...setup, execPath: join(temp, 'new runtime'), scriptPath: join(temp, 'new version', 'hook-capture.cjs') };
    expect(isHookInstalled(changed)).toBe(false);
    await installRepoHooks(changed);
    expect(isHookInstalled(changed)).toBe(true);

    const claude = config(CLAUDE);
    expect(claude.permissions).toEqual({ deny: ['Read(.env)'] });
    expect(claude.hooks.PreToolUse).toEqual([matchedGroup]);
    expect(claude.hooks.UserPromptSubmit).toHaveLength(2);
    expect(claude.hooks.UserPromptSubmit[0]).toEqual(matchedGroup);
    expect(claude.hooks.UserPromptSubmit[1].hooks[0].command).toContain(changed.execPath);
    const codex = config(CODEX);
    expect(codex.description).toBe('Team hooks');
    expect(codex.hooks.Stop[0]).toEqual(matchedGroup);
    expect(codex.hooks.Stop).toHaveLength(2);
    expect(codex.hooks.Stop[1].hooks[0].command).toContain(changed.scriptPath);
    expect(config(COPILOT).hooks.agentStop[0]).toEqual(copilotHook);
    expect(config(COPILOT).hooks.agentStop).toHaveLength(2);
  });

  it('refreshes only the selected provider and rejects disabled workspace trust before writing', async () => {
    await expect(installRepoHooks({ ...setup, trusted: false })).rejects.toThrow(/trusted workspace/);
    expect(existsSync(join(setup.repoRoot, COPILOT))).toBe(false);
    const onlyClaude = { ...setup, providers: ['claude'] as const };
    await installRepoHooks(onlyClaude);
    expect(isHookInstalled(onlyClaude)).toBe(true);
    expect(isHookInstalled(setup)).toBe(false);
    expect(existsSync(join(setup.repoRoot, CODEX))).toBe(false);
  });

  it('checks all selected files before writing and preserves malformed and tracked configs', async () => {
    const malformed = fixture(CLAUDE, '{ "hooks": [] }');
    await expect(installRepoHooks(setup)).rejects.toThrow(/Expected an object at hooks/);
    expect(readFileSync(malformed, 'utf8')).toBe('{ "hooks": [] }');
    expect(existsSync(join(setup.repoRoot, COPILOT))).toBe(false);

    fixture(CLAUDE, '{}');
    git(setup.repoRoot, 'add', '--force', '--', CLAUDE);
    await expect(installRepoHooks(setup)).rejects.toThrow(/tracked files/);
    expect(readFileSync(malformed, 'utf8')).toBe('{}');
    expect(existsSync(join(setup.repoRoot, COPILOT))).toBe(false);
  });

  it('rejects local ignores that would leave generated files visible in Git status', async () => {
    fixture('.gitignore', `!/${CODEX}\n`);
    await expect(installRepoHooks(setup)).rejects.toThrow(/overrides/);
    expect(existsSync(join(setup.repoRoot, CODEX))).toBe(false);
    expect(existsSync(join(setup.repoRoot, COPILOT))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('rejects symlinked configs and storage that resolves inside the repository', async () => {
    const outside = join(temp, 'shared config');
    mkdirSync(outside);
    writeFileSync(join(outside, 'settings.local.json'), '{}');
    symlinkSync(outside, join(setup.repoRoot, '.claude'), 'dir');
    await expect(installRepoHooks(setup)).rejects.toThrow(/real directory/);
    expect(readFileSync(join(outside, 'settings.local.json'), 'utf8')).toBe('{}');

    const storageLink = join(temp, 'storage link');
    symlinkSync(setup.repoRoot, storageLink, 'dir');
    await expect(installRepoHooks({ ...setup, logDir: join(storageLink, 'logs') })).rejects.toThrow(/outside the repository/);
    expect(existsSync(join(setup.repoRoot, 'logs'))).toBe(false);
  });

  it('writes the shared exclude file for linked worktrees', async () => {
    git(setup.repoRoot, '-c', 'user.name=Clear Flow Tests', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-m', 'Initial commit');
    const worktree = join(temp, 'linked');
    git(setup.repoRoot, 'worktree', 'add', '--quiet', '--detach', worktree);
    const linked = { ...setup, repoRoot: worktree };
    const metadata = await resolveGitDir(worktree);
    expect(metadata).toContain(join('.git', 'worktrees'));
    await installRepoHooks(linked);
    expect(readFileSync(join(setup.repoRoot, '.git', 'info', 'exclude'), 'utf8')).toContain(`/${CODEX}`);
    expect(existsSync(join(metadata!, 'info', 'exclude'))).toBe(false);
    expect(git(worktree, 'status', '--porcelain', '--untracked-files=all')).toBe('');
  });

  it('resolves standalone Git pointer files as used by submodules', async () => {
    const repoRoot = join(temp, 'separate checkout');
    const metadata = join(temp, 'separate metadata');
    git(temp, 'init', '--quiet', '--separate-git-dir', metadata, repoRoot);
    expect(await resolveGitDir(repoRoot)).toBe(metadata);
    await installRepoHooks({ ...setup, repoRoot });
    expect(readFileSync(join(metadata, 'info', 'exclude'), 'utf8')).toContain(`/${COPILOT}`);
    expect(git(repoRoot, 'status', '--porcelain', '--untracked-files=all')).toBe('');
  });

  it.skipIf(process.platform === 'win32')('passes complex Unix paths and JSON stdin through the actual hook commands', async () => {
    const scriptPath = join(temp, "path 'with $ signs'", 'hook-capture.cjs');
    captureProbe(scriptPath);
    const logDir = join(temp, "Storage 'with $ signs'", 'logs');
    await installRepoHooks({ ...setup, scriptPath, logDir });

    const copilot = config(COPILOT).hooks.userPromptSubmitted[0];
    const input = '{ "prompt": "question" }';
    for (const [provider, command, env] of [
      ['claude', config(CLAUDE).hooks.UserPromptSubmit[0].hooks[0].command, undefined],
      ['codex', config(CODEX).hooks.Stop[0].hooks[0].command, undefined],
      ['copilot', copilot.bash, copilot.env],
    ] as const) {
      const response = execFileSync('/bin/sh', ['-c', command], {
        env: { ...process.env, ...env }, input, encoding: 'utf8', timeout: 5000,
      });
      const expected = ['--log-dir', logDir, '--provider', provider];
      if (provider === 'copilot') expected.push('--event', 'userPromptSubmitted');
      expect(JSON.parse(response)).toEqual({ argv: expected, flag: '1', input: { prompt: 'question' } });
    }
  });

  it('generates and refreshes the Windows wrapper and provider commands', async () => {
    const windows = { ...setup, platform: 'win32' as const, scriptPath: join(temp, "Ordinary user's 日本語 path", 'hook-capture.cjs') };
    await installRepoHooks(windows);
    const wrapper = join(dirname(windows.logDir), 'run-hook.cmd');
    const batch = readFileSync(wrapper, 'utf8');
    expect(batch).toContain('setlocal DisableDelayedExpansion\r\n');
    expect(batch).toContain('"%CLEAR_FLOW_EXEC%" "%CLEAR_FLOW_SCRIPT%" --log-dir "%CLEAR_FLOW_LOG_DIR%" %* 2>nul\r\n');
    const copilotPs = config(COPILOT).hooks.agentStop[0].powershell as string;
    expect(copilotPs).toContain("$ErrorActionPreference = 'Continue'; & ");
    expect(copilotPs).toContain("Ordinary user''s 日本語 path");
    expect(copilotPs.endsWith('2>$null; exit 0')).toBe(true);
    for (const [provider, file] of [['claude', CLAUDE], ['codex', CODEX]] as const) {
      const entry = config(file).hooks.Stop[0].hooks[0];
      expect(entry.shell).toBeUndefined();
      expect(entry.command).toMatch(/^powershell\.exe -NoProfile -NonInteractive -EncodedCommand [\w+/=]+$/);
      const decoded = Buffer.from((entry.command as string).split(' ').at(-1)!, 'base64').toString('utf16le');
      expect(decoded).toContain("Ordinary user''s 日本語 path");
      expect(decoded).toContain(`& '${wrapper}' --provider ${provider}; exit 0`);
    }
    expect(isHookInstalled(windows)).toBe(true);
    rmSync(wrapper);
    expect(isHookInstalled(windows)).toBe(false);
    await installRepoHooks(windows);
    expect(isHookInstalled(windows)).toBe(true);
  });

  it.skipIf(process.platform !== 'win32')('passes JSON stdin through native Windows hook commands', async () => {
    const scriptPath = join(temp, "Japanese 日本語 and user's space", 'hook-capture.cjs');
    captureProbe(scriptPath);
    const logDir = join(temp, 'Workspace Storage', 'logs');
    await installRepoHooks({ ...setup, platform: 'win32', scriptPath, logDir });

    const copilot = config(COPILOT).hooks.userPromptSubmitted[0];
    const input = '{"prompt":"question"}';
    // Exercise cmd.exe launch (Codex), PowerShell launch (Claude), and strict $ErrorActionPreference = 'Stop' (Copilot).
    const codexResponse = execFileSync('cmd.exe', ['/d', '/s', '/c', config(CODEX).hooks.Stop[0].hooks[0].command], {
      input, encoding: 'utf8', timeout: 10_000, windowsHide: true,
    });
    expect(JSON.parse(codexResponse)).toEqual({
      argv: ['--log-dir', logDir, '--provider', 'codex'], flag: '1', input: { prompt: 'question' },
    });

    for (const [provider, command, env] of [
      ['claude', config(CLAUDE).hooks.Stop[0].hooks[0].command as string, undefined],
      ['copilot', `$ErrorActionPreference = 'Stop'; ${copilot.powershell as string}`, copilot.env],
    ] as const) {
      const encoded = Buffer.from(command, 'utf16le').toString('base64');
      const response = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        env: { ...process.env, ...env }, input, encoding: 'utf8', timeout: 10_000, windowsHide: true,
      });
      const expected = ['--log-dir', logDir, '--provider', provider];
      if (provider === 'copilot') expected.push('--event', 'userPromptSubmitted');
      expect(JSON.parse(response)).toEqual({ argv: expected, flag: '1', input: { prompt: 'question' } });
    }
  }, 25_000);
});
