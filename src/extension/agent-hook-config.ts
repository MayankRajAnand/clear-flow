// Pure JSON/command builder for Clear Flow's agent hooks (Copilot, Claude Code, and Codex).
// Formats provider-specific commands pointing to VS Code's Node runtime + dist/hook-capture.cjs.
// Merges Clear Flow's marked entries non-destructively so existing user hooks and settings stay intact.
import type { AgentProvider } from '../graph/flow-types.ts';

const COPILOT_EVENTS = ['userPromptSubmitted', 'userPromptTransformed', 'agentStop'];
const CLAUDE_CODEX_EVENTS = ['UserPromptSubmit', 'Stop'];
const TIMEOUT_SECONDS = 10;
const CLAUDE_CODEX_STATUS = 'Clear Flow: capture turn';
const COPILOT_MARKER_ENV = 'CLEAR_FLOW_MANAGED_HOOK';

// Keep the batch file ASCII and pass paths through the environment, including Unicode paths.
export const WINDOWS_WRAPPER = [
  '@echo off',
  'setlocal DisableDelayedExpansion',
  'set "ELECTRON_RUN_AS_NODE=1"',
  '"%CLEAR_FLOW_EXEC%" "%CLEAR_FLOW_SCRIPT%" --log-dir "%CLEAR_FLOW_LOG_DIR%" %* 2>nul',
  '',
].join('\r\n');

type JsonObject = Record<string, unknown>;

interface HookPaths {
  execPath: string;
  scriptPath: string;
  logDir: string;
  wrapper?: string;
}

/** Quotes literal paths for a POSIX shell, including embedded apostrophes. */
function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/** Quotes a PowerShell argument as a literal. */
function powerShellQuote(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}

/** Requires a JSON object before merging settings into it. */
export function configObject(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Expected an object at ${label}.`);
  return value as JsonObject;
}

/** Reads an optional event list and refuses to replace an unexpected shape. */
function eventList(value: unknown, event: string): JsonObject[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`Expected a hook list for ${event}.`);
  return value.map((entry) => configObject(entry, event));
}

/** Invokes the Windows wrapper with the current runtime and workspace storage paths. */
function windowsCommand(paths: HookPaths & { wrapper: string }, provider: AgentProvider): string {
  const { execPath, scriptPath, logDir, wrapper } = paths;
  return [
    `$env:CLEAR_FLOW_EXEC = ${powerShellQuote(execPath)}`,
    `$env:CLEAR_FLOW_SCRIPT = ${powerShellQuote(scriptPath)}`,
    `$env:CLEAR_FLOW_LOG_DIR = ${powerShellQuote(logDir)}`,
    `& ${powerShellQuote(wrapper)} --provider ${provider}`,
    'exit 0',
  ].join('; ');
}

/** Produces the two command shapes supported by the provider configuration files. */
function handler(provider: AgentProvider, event: string, paths: HookPaths): JsonObject {
  const { execPath, scriptPath, logDir, wrapper } = paths;
  const bash = `${shellQuote(execPath)} ${shellQuote(scriptPath)} --log-dir ${shellQuote(logDir)} --provider ${provider}`;
  if (provider === 'copilot') {
    return {
      type: 'command',
      bash: `${bash} --event ${event} 2>/dev/null || true`,
      // Fail open and guard against PowerShell 5.1 turning redirected native stderr into a NativeCommandError.
      powershell: `$ErrorActionPreference = 'Continue'; & ${powerShellQuote(execPath)} ${powerShellQuote(scriptPath)} --log-dir ${powerShellQuote(logDir)} --provider copilot --event ${event} 2>$null; exit 0`,
      env: { ELECTRON_RUN_AS_NODE: '1', [COPILOT_MARKER_ENV]: '1' },
      timeoutSec: TIMEOUT_SECONDS,
    };
  }

  const entry = { type: 'command', timeout: TIMEOUT_SECONDS, statusMessage: CLAUDE_CODEX_STATUS };
  if (wrapper) {
    // Claude Code (Git Bash / PowerShell) and Codex (cmd.exe / PowerShell) both accept an encoded command
    // with -NoProfile so user PowerShell profiles cannot print banners ahead of the hook's JSON stdout.
    const command = windowsCommand({ ...paths, wrapper }, provider);
    const encoded = Buffer.from(command, 'utf16le').toString('base64');
    return { ...entry, command: `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encoded}` };
  }
  return { ...entry, command: `ELECTRON_RUN_AS_NODE=1 ${bash} 2>/dev/null || true` };
}

/** Recognizes only entries carrying Clear Flow's ownership marker. */
function isManaged(entry: JsonObject, provider: AgentProvider): boolean {
  if (entry.type !== 'command') return false;
  if (provider !== 'copilot') return entry.statusMessage === CLAUDE_CODEX_STATUS;
  const env = entry.env as JsonObject | undefined;
  return env?.[COPILOT_MARKER_ENV] === '1';
}

/** Merges Clear Flow entries while preserving user hooks, their ordering, and unrelated settings. */
export function mergeHookConfig(provider: AgentProvider, config: JsonObject, paths: HookPaths): JsonObject {
  const hooks = config.hooks === undefined ? {} : { ...configObject(config.hooks, 'hooks') };
  const events = provider === 'copilot' ? COPILOT_EVENTS : CLAUDE_CODEX_EVENTS;
  for (const event of events) {
    const expected = handler(provider, event, paths);
    const entries = eventList(hooks[event], event);
    let installed = false;

    /** Replaces the first managed handler and drops any duplicate managed handlers. */
    const replaceManaged = (entry: JsonObject): JsonObject[] => {
      if (!isManaged(entry, provider)) return [entry];
      if (installed) return [];
      installed = true;
      return [expected];
    };

    // Copilot stores a flat array per event; Claude and Codex wrap handlers in matcher groups.
    if (provider === 'copilot') {
      hooks[event] = entries.flatMap(replaceManaged);
      if (!installed) (hooks[event] as JsonObject[]).push(expected);
    } else {
      const groups = entries.flatMap((group) => {
        if (group.hooks === undefined) return [group];
        const existing = eventList(group.hooks, event);
        const handlers = existing.flatMap(replaceManaged);
        return handlers.length || existing.length === 0 ? [{ ...group, hooks: handlers }] : [];
      });
      if (!installed) groups.push({ hooks: [expected] });
      hooks[event] = groups;
    }
  }
  if (provider === 'copilot') {
    if (config.version !== undefined && config.version !== 1) throw new Error('Unsupported Copilot hook config version.');
    return { ...config, version: 1, hooks };
  }
  return { ...config, hooks };
}

/** Strips only Clear Flow's managed hook entries, returning `undefined` when no user config remains. */
export function removeHookConfig(provider: AgentProvider, config: JsonObject): JsonObject | undefined {
  if (config.hooks === undefined) return config;
  const hooks = { ...configObject(config.hooks, 'hooks') };
  const events = provider === 'copilot' ? COPILOT_EVENTS : CLAUDE_CODEX_EVENTS;
  for (const event of events) {
    if (hooks[event] === undefined) continue;
    const entries = eventList(hooks[event], event);
    const remaining = provider === 'copilot'
      ? entries.filter((entry) => !isManaged(entry, provider))
      : entries.flatMap((group) => {
          if (group.hooks === undefined) return [group];
          const existing = eventList(group.hooks, event);
          const kept = existing.filter((entry) => !isManaged(entry, provider));
          return kept.length ? [{ ...group, hooks: kept }] : [];
        });
    if (remaining.length) hooks[event] = remaining;
    else delete hooks[event];
  }

  const next: JsonObject = { ...config };
  if (Object.keys(hooks).length) next.hooks = hooks;
  else delete next.hooks;

  const remainingKeys = Object.keys(next);
  if (remainingKeys.length === 0) return undefined;
  if (provider === 'copilot' && remainingKeys.length === 1 && remainingKeys[0] === 'version') return undefined;
  return next;
}
