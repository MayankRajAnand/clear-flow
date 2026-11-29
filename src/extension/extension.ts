/**
 * extension.ts is the VS Code extension host entry point for Clear Flow.
 *
 * It connects the pure graph builder (`../graph/flow-graph-builder.ts` and `../graph/cards/build-anchor-cards.ts`),
 * multi-agent hook installer (`./workspace-setup.ts`), and session turn grouper (`./group-session-turns.ts`)
 * to VS Code's live language servers and multi-tab React Flow webview panels:
 * 1. Configures and auto-refreshes local turn-capture hooks for GitHub Copilot, Claude Code, and OpenAI Codex.
 * 2. Streams an instant ~50ms structural card preview (`buildCardDraft` + `completeGraph`) while parallel
 *    language-server workers verify call hierarchy, implementations, and local references in <1s.
 * 3. Caches verified `FlowModel` graphs to disk (bounded to 100 entries) and routes related follow-up questions
 *    into the same VS Code tab (`Q1 · Q2`) while opening unrelated topics in separate tabs.
 * 4. Serves 1-click Verified Mermaid export and 1-hop context-curated "Explain with AI" prompts.
 */
import * as vscode from 'vscode';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { buildCardDraft, isTypeNode, referenceHolder, type CardDraft } from '../graph/cards/build-anchor-cards.ts';
import { completeGraph } from '../graph/flow-graph-builder.ts';
import type {
  AgentProvider, Bullet, CallableDecl, CodeIntel, Decl, Env, FlowModel, FlowNode, Inline, Loc,
  NodeSymbolKind, OutgoingCall, RefSite, TurnEntry, TurnLog,
} from '../graph/flow-types.ts';
import { isCodeFile } from '../graph/is-code-file.ts';
import { mask, normalizeFsPath, parseTarget, segment } from '../graph/markdown/markdown-parser.ts';
import type { EmptyStateInfo, ExplainTarget, HostMessage, LoadingStatus, WebviewMessage } from '../webview/messages.ts';
import { originalPrompt } from '../hooks/read-transcript-turns.ts';
import { combineSessionTurns, groupSessionTurns } from './group-session-turns.ts';
import { clearFlowStorageRoot, forgetRepo, recordInstallation } from './install-registry.ts';
import { ensureGitExclude, hasManagedHooks, installRepoHooks, isHookInstalled, removeRepoHooks, resolveGitDir, type HookSetup } from './workspace-setup.ts';

const ACTION_LABEL = 'Visualize Code Flow';
const APPROVED_KEY = 'clearFlow.hooksApproved:';
const DECLINED_KEY = 'clearFlow.hooksDeclined:';
const CACHE_VERSION = 11;
const MAX_CACHE_FILES = 100;
const PENDING_TTL_MS = 3 * 60_000;

// Bounded live LSP helper-crawl limits so large monorepos finish in <1s while preserving verified helper paths.
const LIVE_MAX_HELPER_DEPTH = 2;
const LIVE_MAX_TOTAL_HELPERS = 36;
const LIVE_HELPER_BUDGET_MS = 1_800;
const LSP_CONCURRENCY = 8;
const HUB_THRESHOLD = 10;

const PENDING_FILE = /^\d{16}-[a-f\d]{32}-[a-f\d]{32}\.json$/;
const SCRIPT_COMMENT_EXT = /\.(?:py|pyi|pyw|rb|sh|bash|zsh|ps1|psm1|r|jl|tf|tfvars)$/i;

const PROVIDER_LABELS: Record<AgentProvider, string> = {
  copilot: 'Copilot',
  claude: 'Claude Code',
  codex: 'Codex',
};

export interface TurnSummary {
  file: string;
  label: string;
  question: string;
}

/** Pairs a language-server symbol kind with the exact identifier token position for accurate Call Hierarchy queries. */
export interface SymbolMeta {
  kind: vscode.SymbolKind;
  selectionPos: vscode.Position;
}

interface DeclWithMeta extends Decl {
  meta: SymbolMeta;
}

interface PanelTab {
  tabKey: string;
  panel: vscode.WebviewPanel;
  current?: FlowModel;
  isPreview?: boolean;
  activeLogFile?: string;
  provider?: AgentProvider;
  loading?: LoadingStatus;
  /** Why the tab has no diagram yet, shown until a model arrives. */
  empty?: EmptyStateInfo;
}

const IDLE_LOADING: LoadingStatus = { active: false, step: 0, totalSteps: 4, title: '', detail: '' };

const panels = new Map<string, PanelTab>();
let activeTabKey: string | undefined;
let loadingStatus: LoadingStatus = IDLE_LOADING;

/** Returns the focused Clear Flow tab or falls back to the most recently opened tab. */
const getActiveTab = (): PanelTab | undefined =>
  (activeTabKey ? panels.get(activeTabKey) : undefined) ?? [...panels.values()].at(-1);

const modelCache = new Map<string, FlowModel>();
const inFlightBuilds = new Map<string, Promise<FlowModel | undefined>>();

/** Registers Clear Flow commands, multi-agent hook setup, and live turn watchers on extension startup. */
export function activate(ctx: vscode.ExtensionContext) {
  const logsDir = resolveLogsDir(ctx);
  const pendingDir = join(logsDir, '.pending');
  const cacheDir = join(logsDir, '.cache');
  mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  recordInstallation(undefined, clearFlowStorageRoot(logsDir));

  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.text = '$(type-hierarchy-sub) Clear Flow';
  statusBarItem.tooltip = 'Visualize latest captured code flow (Copilot, Claude Code, Codex)';
  statusBarItem.command = 'clearFlow.openFlow';
  statusBarItem.show();

  /** Updates the diagram-less Clear Flow window with what the user needs to do next. */
  const refreshEmpty = async (tab = panels.get('pending')) => {
    if (!tab || tab.current) return;
    tab.empty = await emptyState(ctx, logsDir, tab.provider);
    postToTab(tab, { type: 'empty', state: tab.empty });
  };

  /** Opens the Clear Flow window explaining why there is no diagram yet and how to get one. */
  const showEmpty = async (provider?: AgentProvider) => {
    const tab = show('pending', ctx);
    tab.provider = provider;
    setTabLoading(tab, IDLE_LOADING);
    await refreshEmpty(tab);
  };

  const openTurnPicker = async (placeHolder: string) => {
    const summaries = readTurnSummaries(ctx, logsDir);
    if (!summaries.length) {
      await showEmpty();
      return;
    }
    const openFiles = new Set([...panels.values()].map((t) => t.activeLogFile));
    const picked = await vscode.window.showQuickPick(
      summaries.map((s) => ({
        label: s.question.slice(0, 90) || basename(s.file),
        description: s.label,
        detail: openFiles.has(s.file) ? 'Open in tab' : undefined,
        file: s.file,
      })),
      { placeHolder },
    );
    if (picked) {
      const { tabKey } = resolveSessionGroup(picked.file);
      await render(picked.file, tabKey, cacheDir, ctx);
    }
  };

  const openProviderFlow = async (provider: AgentProvider) => {
    const pendingQuestion = readActivePendingPrompt(pendingDir, Date.now(), provider, logsDir);
    if (pendingQuestion !== undefined) {
      const tab = show('pending', ctx);
      tab.provider = provider;
      setTabLoading(tab, {
        active: true,
        step: 1,
        totalSteps: 4,
        title: `Waiting for ${PROVIDER_LABELS[provider]} to finish answering…`,
        detail: 'Clear Flow will verify symbols and build the flow diagram as soon as the response completes.',
        question: pendingQuestion,
      });
      return;
    }
    const target = pickDefaultLog(ctx, logsDir, provider);
    if (target && existsSync(target)) {
      const { tabKey } = resolveSessionGroup(target);
      await render(target, tabKey, cacheDir, ctx);
      return;
    }
    await showEmpty(provider);
  };

  ctx.subscriptions.push(
    statusBarItem,
    vscode.commands.registerCommand('clearFlow.openFlow', async () => {
      const target = pickDefaultLog(ctx, logsDir) ?? getActiveTab()?.activeLogFile;
      if (target && existsSync(target)) {
        const { tabKey } = resolveSessionGroup(target);
        await render(target, tabKey, cacheDir, ctx);
      } else {
        await showEmpty();
        await ensureWorkspaceHooks(ctx, logsDir, false);
        await refreshEmpty();
      }
    }),
    vscode.commands.registerCommand('clearFlow.openCopilotFlow', () => openProviderFlow('copilot')),
    vscode.commands.registerCommand('clearFlow.openClaudeFlow', () => openProviderFlow('claude')),
    vscode.commands.registerCommand('clearFlow.openCodexFlow', () => openProviderFlow('codex')),
    vscode.commands.registerCommand('clearFlow.selectTurn', () =>
      openTurnPicker('Select a captured code flow to open in a tab'),
    ),
    vscode.commands.registerCommand('clearFlow.setupHooks', async () => {
      await ensureWorkspaceHooks(ctx, logsDir, true);
      await refreshEmpty();
    }),
    vscode.commands.registerCommand('clearFlow.cleanupHooks', async () => {
      const folders = vscode.workspace.workspaceFolders ?? [];
      for (const folder of folders) {
        const root = folder.uri.fsPath;
        await removeRepoHooks({ repoRoot: root });
        forgetRepo(root);
        await ctx.workspaceState.update(APPROVED_KEY + root, undefined);
        await ctx.workspaceState.update(DECLINED_KEY + root, undefined);
      }
      // Clear captured files in place so active fs.watch handles stay valid on Windows.
      for (const dir of [logsDir, pendingDir, cacheDir]) {
        try {
          for (const entry of readdirSync(dir)) {
            if (entry === '.pending' || entry === '.cache') continue;
            rmSync(join(dir, entry), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
          }
        } catch {
          // Ignore missing or busy directories.
        }
      }
      for (const file of ['run-hook.cmd', HOOK_SCRIPT]) {
        try {
          rmSync(join(clearFlowStorageRoot(logsDir), file), { force: true, maxRetries: 3, retryDelay: 100 });
        } catch {
          // A running hook may hold the file on Windows; it is replaced on the next setup.
        }
      }
      for (const tab of [...panels.values()]) tab.panel.dispose();
      modelCache.clear();
      void vscode.window.showInformationMessage('Clear Flow: Removed local AI agent hooks and captured flow data for this workspace.');
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void ensureWorkspaceHooks(ctx, logsDir, false);
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(async () => {
      void refreshEmpty();
      await ensureWorkspaceHooks(ctx, logsDir, false);
      await refreshEmpty();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('clearFlow.layers')) {
        modelCache.clear();
      }
      if (e.affectsConfiguration('clearFlow.agents')) {
        void ensureWorkspaceHooks(ctx, logsDir, false);
      }
    }),
    watchLogsAndPending(ctx, logsDir, pendingDir, cacheDir),
  );

  void ensureWorkspaceHooks(ctx, logsDir, false);
}

// ---------------------------------------------------------------- hook setup & background pre-build pipeline

/** Resolves the per-workspace log storage directory outside all repository folders. */
function resolveLogsDir(ctx: vscode.ExtensionContext): string {
  const base = ctx.storageUri ?? vscode.Uri.joinPath(ctx.globalStorageUri, 'default-workspace');
  return join(base.fsPath, 'clear-flow', 'logs');
}

const HOOK_SCRIPT = 'hook-capture.cjs';

/**
 * The turn-capture script that hook commands run, kept at a fixed path in Clear Flow's storage.
 * Codex trusts a hook by a hash of its command, so a command naming the versioned extension folder
 * would need re-approval after every Clear Flow update.
 */
function hookScriptPath(logsDir: string): string {
  return join(clearFlowStorageRoot(logsDir), HOOK_SCRIPT);
}

/** Refreshes the stable copy of the bundled `dist/hook-capture.cjs`, replacing it atomically for running hooks. */
function stageHookScript(ctx: vscode.ExtensionContext, logsDir: string): string {
  const target = hookScriptPath(logsDir);
  const source = ctx.asAbsolutePath(join('dist', HOOK_SCRIPT));
  if (existsSync(target) && readFileSync(target).equals(readFileSync(source))) return target;
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    copyFileSync(source, temp);
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
  return target;
}

/** Reads the user's configured list of AI agents to install local hooks for. */
function configuredProviders(folderUri?: vscode.Uri): AgentProvider[] {
  const raw = vscode.workspace.getConfiguration('clearFlow', folderUri).get<unknown>('agents');
  const valid = Array.isArray(raw)
    ? raw.filter((p): p is AgentProvider => p === 'copilot' || p === 'claude' || p === 'codex')
    : [];
  return valid.length ? [...new Set(valid)] : ['copilot', 'claude', 'codex'];
}

/** Enables VS Code's `chat.useHooks` setting so GitHub Copilot Chat executes `.github/hooks/clear-flow.json`. */
async function enableChatHooksSetting(folderUri?: vscode.Uri): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('chat', folderUri);
  if (cfg.get<boolean>('useHooks') === true) return;
  try {
    await cfg.update('useHooks', true, vscode.ConfigurationTarget.Workspace);
  } catch {
    try {
      await cfg.update('useHooks', true, vscode.ConfigurationTarget.Global);
    } catch {
      // Host version does not expose `chat.useHooks`.
    }
  }
}

/** Installs or refreshes local hooks for Copilot, Claude Code, and Codex across trusted Git workspace folders. */
async function ensureWorkspaceHooks(ctx: vscode.ExtensionContext, logsDir: string, explicit: boolean): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (!folders.length) {
    if (explicit) void vscode.window.showWarningMessage('Clear Flow: Open a repository folder first to configure AI agent hooks.');
    return;
  }
  if (!vscode.workspace.isTrusted) {
    if (explicit) void vscode.window.showWarningMessage('Clear Flow: Trust this workspace first to enable local AI agent hooks.');
    return;
  }

  let scriptPath: string;
  try {
    scriptPath = stageHookScript(ctx, logsDir);
  } catch (err) {
    if (explicit) void vscode.window.showErrorMessage(`Clear Flow: Could not prepare the hook script: ${(err as Error).message}`);
    return;
  }
  let gitFolders = 0;

  for (const folder of folders) {
    const root = folder.uri.fsPath;
    if (!(await resolveGitDir(root))) continue;
    gitFolders++;

    const providers = configuredProviders(folder.uri);
    const setup: HookSetup = { repoRoot: root, logDir: logsDir, scriptPath, providers };

    if (isHookInstalled(setup)) {
      try {
        await ensureGitExclude(root, providers);
        recordInstallation(root, clearFlowStorageRoot(logsDir));
        if (providers.includes('copilot')) await enableChatHooksSetting(folder.uri);
        if (explicit) void vscode.window.showInformationMessage(`Clear Flow hooks are active in "${folder.name}".`);
      } catch (err) {
        if (explicit) void vscode.window.showErrorMessage(`Clear Flow: ${(err as Error).message}`);
      }
      continue;
    }

    const approved = ctx.workspaceState.get<boolean>(APPROVED_KEY + root, false);
    const declined = ctx.workspaceState.get<boolean>(DECLINED_KEY + root, false);

    // Refresh only hooks that are still there; if they were removed (by the user or an uninstall), ask again.
    if (approved && !explicit && hasManagedHooks(root)) {
      try {
        await installRepoHooks({ ...setup, trusted: vscode.workspace.isTrusted });
        recordInstallation(root, clearFlowStorageRoot(logsDir));
        if (providers.includes('copilot')) await enableChatHooksSetting(folder.uri);
      } catch (err) {
        void vscode.window.showErrorMessage(`Clear Flow: Could not refresh hooks in "${folder.name}": ${(err as Error).message}`);
      }
      continue;
    }

    if (declined && !explicit) continue;

    const agentList = providers.map((p) => PROVIDER_LABELS[p]).join(', ');
    const choice = await vscode.window.showInformationMessage(
      `Enable Clear Flow in "${folder.name}"? This configures local turn-capture hooks for ${agentList}`,
      'Enable',
      'Not in this repo',
    );

    if (choice === 'Enable') {
      try {
        await installRepoHooks({ ...setup, trusted: vscode.workspace.isTrusted });
        recordInstallation(root, clearFlowStorageRoot(logsDir));
        if (providers.includes('copilot')) await enableChatHooksSetting(folder.uri);
        await ctx.workspaceState.update(APPROVED_KEY + root, true);
        await ctx.workspaceState.update(DECLINED_KEY + root, false);
        void showEnabledMessage(folder.name, providers);
      } catch (err) {
        void vscode.window.showErrorMessage(`Clear Flow: Failed to write hooks in "${folder.name}": ${(err as Error).message}`);
      }
    } else if (choice === 'Not in this repo') {
      await ctx.workspaceState.update(DECLINED_KEY + root, true);
    }
  }

  if (explicit && gitFolders === 0) {
    void vscode.window.showWarningMessage('Clear Flow: Hook setup requires a workspace folder at the root of a Git repository.');
  }
}

/** Formats the confirmation message telling the user how to start capturing with each enabled agent. */
export function formatEnabledMessage(folderName: string, providers: readonly AgentProvider[]): string {
  const notes = [
    providers.includes('copilot') ? 'Copilot is ready in Agent mode.' : '',
    providers.includes('claude') ? 'Start a new Claude Code chat so it loads the hooks.' : '',
    providers.includes('codex') ? 'Codex needs a one-time hook approval.' : '',
  ].filter(Boolean).join(' ');
  return `Clear Flow is enabled in "${folderName}". ${notes || 'Ask your agent a code question.'}`;
}

/** Confirms setup and tells the user how to start capturing with each enabled agent. */
async function showEnabledMessage(folderName: string, providers: readonly AgentProvider[]) {
  const action = providers.includes('codex') ? 'Codex Setup Steps' : undefined;
  const choice = await vscode.window.showInformationMessage(
    formatEnabledMessage(folderName, providers),
    ...(action ? [action] : []),
  );
  if (choice === action) await vscode.commands.executeCommand('clearFlow.openCodexFlow');
}

/** What the user does next for each agent once hooks are installed. Codex is the only one needing an extra approval. */
function setupSteps(provider: AgentProvider | undefined, providers: readonly AgentProvider[]): string[] {
  // Codex runs a project's hooks only after the user approves them in the Codex CLI, once per repository.
  const codex = [
    'Install the Codex CLI if `codex --version` fails: `npm install -g @openai/codex` or `brew install --cask codex`.',
    'Open a terminal at this repository\'s root and run `codex`. Sign in and trust the folder if asked.',
    'Type `/hooks`, then approve the two hooks labeled “Clear Flow: capture turn” (UserPromptSubmit and Stop). Exit with Ctrl+C.',
    'Start a new Codex chat in VS Code and ask your question.',
  ];
  if (provider === 'codex') return codex;
  if (provider === 'claude') return ['Start a new Claude Code chat so it loads the hooks, then ask your question.'];
  if (provider === 'copilot') return ['Ask GitHub Copilot Chat (Agent mode) a question about your code.'];
  const summary: Record<AgentProvider, string> = {
    copilot: 'Copilot: ask in Copilot Chat (Agent mode).',
    claude: 'Claude Code: start a new chat so it loads the hooks.',
    codex: 'Codex: approve the hooks once with the Codex CLI. Click the Clear Flow icon in the Codex panel for the steps.',
  };
  return providers.map((p) => summary[p]);
}

/** Explains why the Clear Flow window has no diagram yet and what to do about it. */
async function emptyState(ctx: vscode.ExtensionContext, logsDir: string, provider?: AgentProvider): Promise<EmptyStateInfo> {
  const base = { agent: provider && PROVIDER_LABELS[provider], otherFlows: readTurnSummaries(ctx, logsDir).length };
  if (!vscode.workspace.isTrusted) return { ...base, reason: 'untrusted', steps: [] };
  let repos = 0;
  const enabled = new Set<AgentProvider>();
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const repoRoot = folder.uri.fsPath;
    if (!(await resolveGitDir(repoRoot))) continue;
    repos++;
    const providers = provider ? [provider] : configuredProviders(folder.uri);
    for (const p of providers) enabled.add(p);
    if (!isHookInstalled({ repoRoot, logDir: logsDir, scriptPath: hookScriptPath(logsDir), providers })) {
      return { ...base, reason: 'hooks-off', steps: [] };
    }
  }
  if (!repos) return { ...base, reason: 'no-repo', steps: [] };
  return { ...base, reason: 'idle', steps: setupSteps(provider, [...enabled]) };
}

/** Reuses an open diagram-less Clear Flow window for `tabKey`, so opening a flow does not leave an empty tab behind. */
function adoptPendingTab(tabKey: string) {
  const pendingTab = panels.get('pending');
  if (!pendingTab || tabKey === 'pending') return;
  const groupTab = panels.get(tabKey);
  if (groupTab) {
    if (pendingTab.panel.visible) groupTab.panel.reveal(pendingTab.panel.viewColumn, true);
    pendingTab.panel.dispose();
  } else {
    panels.delete('pending');
    pendingTab.tabKey = tabKey;
    panels.set(tabKey, pendingTab);
  }
}

/** Updates the loading progress state for a single tab and notifies its webview. */
function setTabLoading(tab: PanelTab, next: LoadingStatus) {
  tab.loading = next;
  postToTab(tab, { type: 'loading', status: next });
}

/** Updates the build progress state only on tabs that have no finished graph or belong to the active build. */
function setLoading(next: LoadingStatus, targetTab?: PanelTab) {
  loadingStatus = next;
  if (targetTab) {
    setTabLoading(targetTab, next);
    return;
  }
  for (const tab of panels.values()) {
    if (!tab.current || tab.isPreview) {
      setTabLoading(tab, next);
    } else if (tab.loading?.active) {
      setTabLoading(tab, IDLE_LOADING);
    }
  }
}

/** Checks whether `path` is an existing regular file on disk (excluding directories). */
function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Lists completed turn log files in `dir` ordered newest-first. */
export function listTurnLogs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith('.') && e.name.endsWith('.json') && !e.name.endsWith('.tmp'))
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a))
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/** Counts distinct existing code files inside `roots` cited by a turn's rendered Markdown answer. */
export function countCitedCodeFiles(turn: TurnEntry, roots: readonly string[]): number {
  const files = new Set<string>();
  const { stages, blocks } = segment(turn.answer);
  for (const prose of [...stages.map(({ title }) => title), ...blocks.map(({ text }) => text)]) {
    for (const { target } of mask(prose).links) {
      const loc = parseTarget(target, turn.cwd);
      if (loc && isCodeFile(loc.path) && isRegularFile(loc.path) && roots.some((r) => isInside(loc.path, r))) {
        files.add(normalizeFsPath(loc.path));
      }
    }
  }
  return files.size;
}

/** Finds the latest completed turn timestamp for `provider` (or across all providers when omitted). */
function latestCompletedTurnTimestamp(logsDir: string | undefined, provider?: AgentProvider): number | undefined {
  if (!logsDir) return undefined;
  for (const file of listTurnLogs(logsDir)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<TurnLog>;
      if (provider && parsed.provider !== provider) continue;
      if (typeof parsed.timestamp === 'number' && Number.isFinite(parsed.timestamp)) {
        return parsed.timestamp;
      }
    } catch {
      // Ignore unreadable log files.
    }
  }
  return undefined;
}

/** Reads the newest active pending prompt ticket if it was submitted within `PENDING_TTL_MS`, optionally filtered by provider. */
export function readActivePendingPrompt(
  pendingDir: string,
  now = Date.now(),
  provider?: AgentProvider,
  logsDir?: string,
): string | undefined {
  if (!existsSync(pendingDir)) return undefined;
  try {
    const latestCompleted = latestCompletedTurnTimestamp(logsDir, provider);
    const files = readdirSync(pendingDir)
      .filter((f) => PENDING_FILE.test(f))
      .sort();
    for (let i = files.length - 1; i >= 0; i--) {
      const fullPath = join(pendingDir, files[i]);
      const raw = JSON.parse(readFileSync(fullPath, 'utf8')) as {
        prompt?: unknown;
        timestamp?: unknown;
        provider?: unknown;
      };
      if (typeof raw.timestamp === 'number' && now - raw.timestamp > PENDING_TTL_MS) {
        rmSync(fullPath, { force: true });
        continue;
      }
      if (provider && raw.provider !== provider) continue;
      const ticketProvider = raw.provider === 'copilot' || raw.provider === 'claude' || raw.provider === 'codex'
        ? raw.provider
        : undefined;
      const providerCompleted = provider ? latestCompleted : latestCompletedTurnTimestamp(logsDir, ticketProvider);
      if (providerCompleted !== undefined && typeof raw.timestamp === 'number' && raw.timestamp <= providerCompleted) {
        rmSync(fullPath, { force: true });
        continue;
      }
      if (typeof raw.prompt === 'string') return cleanQuestion(originalPrompt(raw.prompt));
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Watches `logsDir` and `pendingDir` so new agent answers build and stream into the matching tab automatically. */
function watchLogsAndPending(
  ctx: vscode.ExtensionContext,
  logsDir: string,
  pendingDir: string,
  cacheDir: string,
): vscode.Disposable {
  const seen = new Set<string>(listTurnLogs(logsDir));
  let logWatcher: FSWatcher | undefined;
  let pendingWatcher: FSWatcher | undefined;
  let logTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;

  const checkPending = () => {
    if (inFlightBuilds.size > 0) return;
    const pendingTab = panels.get('pending');
    const pendingQuestion = readActivePendingPrompt(pendingDir, Date.now(), pendingTab?.provider, logsDir);
    if (pendingQuestion !== undefined && pendingTab && !pendingTab.current) {
      const label = pendingTab.provider ? PROVIDER_LABELS[pendingTab.provider] : 'AI agent';
      setTabLoading(pendingTab, {
        active: true,
        step: 1,
        totalSteps: 4,
        title: `Waiting for ${label} to finish answering…`,
        detail: 'Clear Flow will verify symbols and build the flow diagram as soon as the response completes.',
        question: pendingQuestion,
      });
    } else {
      setLoading(IDLE_LOADING);
    }
  };

  const scanNewLogs = async () => {
    const files = listTurnLogs(logsDir);
    const unseen = files.filter((f) => !seen.has(f));
    for (const f of unseen) seen.add(f);
    const newest = unseen[0];
    if (!newest) {
      checkPending();
      return;
    }

    try {
      const log = JSON.parse(readFileSync(newest, 'utf8')) as TurnLog;
      const roots = allSearchRoots(log);
      if (countCitedCodeFiles(log, roots) === 0) {
        setLoading({ active: false, step: 0, totalSteps: 4, title: '', detail: '' });
        return;
      }

      const built = await ensureModelBuilt(newest, cacheDir, true);
      if (!built || built.nodes.length === 0) return;

      const { tabKey, combinedLog } = resolveSessionGroup(newest);
      // A Clear Flow window waiting for the latest answer becomes that answer's tab.
      adoptPendingTab(tabKey);

      const existingGroupTab = panels.get(tabKey);
      if (existingGroupTab) {
        // Related follow-up question in the same session (or active pending tab): update that tab in place.
        activeTabKey = tabKey;
        existingGroupTab.activeLogFile = newest;
        existingGroupTab.current = built;
        existingGroupTab.provider = combinedLog.provider;
        existingGroupTab.panel.title = formatTabTitle(built.question);
        existingGroupTab.isPreview = false;
        setTabLoading(existingGroupTab, IDLE_LOADING);
        postCurrentModel(existingGroupTab);
      }

      const symbolWord = built.nodes.length === 1 ? 'symbol' : 'symbols';
      const edgeWord = built.edges.length === 1 ? 'connection' : 'connections';
      void vscode.window.showInformationMessage(
        `Clear Flow ready (${built.nodes.length} ${symbolWord}, ${built.edges.length} ${edgeWord}).`,
        ACTION_LABEL,
      ).then((choice) => {
        if (choice === ACTION_LABEL) {
          void render(newest, tabKey, cacheDir, ctx);
        }
      });
    } catch {
      setLoading({ active: false, step: 0, totalSteps: 4, title: '', detail: '' });
    }
  };

  try {
    logWatcher = watch(logsDir, (_event, filename) => {
      if (!filename || !filename.endsWith('.json') || filename.startsWith('.')) return;
      if (logTimer) clearTimeout(logTimer);
      logTimer = setTimeout(() => void scanNewLogs(), 60);
    });
  } catch {
    // Directory watch unavailable.
  }

  try {
    pendingWatcher = watch(pendingDir, () => {
      if (pendingTimer) clearTimeout(pendingTimer);
      pendingTimer = setTimeout(checkPending, 50);
    });
  } catch {
    // Pending watch unavailable.
  }

  return {
    dispose: () => {
      if (logTimer) clearTimeout(logTimer);
      if (pendingTimer) clearTimeout(pendingTimer);
      logWatcher?.close();
      pendingWatcher?.close();
    },
  };
}

// ---------------------------------------------------------------- disk & memory model cache

/** Computes the versioned disk cache path for a captured turn log file. */
function cacheFilePath(file: string, cacheDir: string): string {
  return join(cacheDir, `${basename(file, '.json')}.v${CACHE_VERSION}.json`);
}

/** Reads a cached `FlowModel` from memory or disk if it is newer than the source turn log. */
export function readCachedModel(file: string, cacheDir: string): FlowModel | undefined {
  const mem = modelCache.get(file);
  if (mem) return mem;
  const diskPath = cacheFilePath(file, cacheDir);
  if (!existsSync(diskPath) || !existsSync(file)) return undefined;
  try {
    if (statSync(diskPath).mtimeMs < statSync(file).mtimeMs) return undefined;
    const parsed = JSON.parse(readFileSync(diskPath, 'utf8')) as { v?: number; model?: FlowModel };
    if (parsed.v === CACHE_VERSION && parsed.model) {
      modelCache.set(file, parsed.model);
      return parsed.model;
    }
  } catch {
    // Rebuild on corrupt cache.
  }
  return undefined;
}

/** Saves a verified `FlowModel` to memory and disk, pruning `.cache/` to at most `MAX_CACHE_FILES` entries. */
export function writeCachedModel(file: string, cacheDir: string, model: FlowModel): void {
  modelCache.set(file, model);
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    writeFileSync(cacheFilePath(file, cacheDir), JSON.stringify({ v: CACHE_VERSION, model }), { encoding: 'utf8', mode: 0o600 });
    const entries = readdirSync(cacheDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith(`.v${CACHE_VERSION}.json`))
      .map((e) => e.name)
      .sort();
    for (const stale of entries.slice(0, -MAX_CACHE_FILES)) {
      rmSync(join(cacheDir, stale), { force: true });
    }
  } catch {
    // Ignore disk cache write errors.
  }
}

/** Picks the newest completed turn log from workspace storage (optionally filtered by AI provider). */
export function pickDefaultLog(
  ctx: vscode.ExtensionContext,
  logsDir: string,
  provider?: AgentProvider,
): string | undefined {
  const match = (files: string[]) => {
    if (!provider) return files[0];
    for (const file of files) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<TurnLog>;
        if (parsed.provider === provider) return file;
      } catch {
        // Ignore unreadable log files while scanning for a provider match.
      }
    }
    return undefined;
  };
  const workspaceHit = match(listTurnLogs(logsDir));
  if (workspaceHit) return workspaceHit;
  if (ctx.extensionMode === vscode.ExtensionMode.Development) {
    const devHit = match(listTurnLogs(join(ctx.extensionPath, 'logs')));
    if (devHit) return devHit;
  }
  return undefined;
}

/** Collapses internal newlines and repeated spaces in a question string for UI titles. */
function cleanQuestion(q: string): string {
  return q.replace(/\s+/g, ' ').trim();
}

/** Formats a turn's provider name and timestamp for the QuickPick selector (`Copilot · 2026-11-29 10:51`). */
export function formatTurnStamp(file: string, log?: Partial<TurnLog>): string {
  const providerTag = log?.provider && PROVIDER_LABELS[log.provider] ? `${PROVIDER_LABELS[log.provider]} · ` : '';
  const prefixMatch = basename(file).match(/^(\d{16})-/);
  const ts = typeof log?.timestamp === 'number'
    ? log.timestamp
    : prefixMatch
      ? Number(prefixMatch[1])
      : undefined;
  if (ts && Number.isFinite(ts) && ts > 0) {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${providerTag}${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  const legacy = basename(file).match(/^(\d{4}-\d{2}-\d{2})-(\d{2})-(\d{2})(?:-(\d{2}))?/);
  if (legacy) return `${providerTag}${legacy[1]} ${legacy[2]}:${legacy[3]}${legacy[4] ? ':' + legacy[4] : ''}`;
  return `${providerTag}${basename(file, '.json')}`;
}

/** Reads recent turn summaries for the `Select Captured Flow...` QuickPick menu. */
function readTurnSummaries(ctx: vscode.ExtensionContext, logsDir: string): TurnSummary[] {
  let files = listTurnLogs(logsDir);
  if (!files.length && ctx.extensionMode === vscode.ExtensionMode.Development) {
    files = listTurnLogs(join(ctx.extensionPath, 'logs'));
  }
  return files.slice(0, 25).map((file) => {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as TurnLog;
      const rawPrompt = typeof parsed.prompt === 'string' ? originalPrompt(parsed.prompt) : basename(file);
      return {
        file,
        label: formatTurnStamp(file, parsed),
        question: cleanQuestion(rawPrompt) || basename(file),
      };
    } catch {
      return { file, label: formatTurnStamp(file), question: basename(file) };
    }
  });
}

/** Formats a concise VS Code editor tab title (`Graph: <question>`). */
export function formatTabTitle(question: string): string {
  const clean = cleanQuestion(question).replace(/^Q\d+:\s*/i, '');
  if (!clean) return 'Clear Flow';
  return `Graph: ${clean.slice(0, 28)}${clean.length > 28 ? '…' : ''}`;
}

/** Parses and normalizes a TurnLog file from disk, stripping any appended hook link instruction from prompts. */
function readTurnLog(file: string): TurnLog | undefined {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as TurnLog;
    if (!raw || typeof raw.prompt !== 'string' || typeof raw.answer !== 'string' || typeof raw.cwd !== 'string') {
      return undefined;
    }
    const history = Array.isArray(raw.history)
      ? raw.history
          .filter((h): h is TurnEntry => Boolean(h && typeof h.prompt === 'string' && typeof h.answer === 'string' && typeof h.cwd === 'string'))
          .map((h) => ({ ...h, prompt: originalPrompt(h.prompt) }))
      : undefined;
    return {
      ...raw,
      prompt: originalPrompt(raw.prompt),
      ...(history?.length ? { history } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Resolves the related turn group and deterministic `tabKey` for `file`.
 * - Related follow-up turns in the same agent session share the `tabKey` of the first turn in that related chain,
 *   so they evolve inside the same VS Code tab (`Q1 -> Q2`), even if the earliest log file is later evicted past 100 logs.
 * - An unrelated question in the same session (or an explicit `"new graph"` request, or a different session/provider)
 *   starts a new chain with its own `tabKey`, opening in a separate VS Code tab.
 */
export function resolveSessionGroup(file: string): { tabKey: string; combinedLog: TurnLog } {
  const normFile = normalizeFsPath(file);
  const target = readTurnLog(file) ?? { prompt: basename(file, '.json'), answer: '', cwd: dirname(file) };
  if (!target.sessionId) return { tabKey: normFile, combinedLog: target };

  const dir = dirname(file);
  const allChronological = listTurnLogs(dir).reverse();
  const targetIdx = allChronological.findIndex((f) => normalizeFsPath(f) === normFile);
  const upToTargetFiles = targetIdx >= 0 ? allChronological.slice(0, targetIdx + 1) : [file];

  const turns: TurnLog[] = [];
  for (const f of upToTargetFiles) {
    const parsed = normalizeFsPath(f) === normFile ? target : readTurnLog(f);
    if (parsed) turns.push(parsed);
  }

  if (!turns.length) return { tabKey: normFile, combinedLog: target };

  // Reconstruct the session's active group identically to `combineSessionTurns` so `tabKey` is stable across evictions.
  const retained = turns.filter((t) => Boolean(t.sessionId) && t.sessionId === target.sessionId && t.provider === target.provider);
  const key = (t: TurnEntry) => JSON.stringify([t.timestamp, normalizeFsPath(t.cwd), t.prompt.trim(), t.answer.trim()]);
  const seen = new Set(retained.map(key));
  const recovered: TurnLog[] = [];
  for (const { history } of retained) {
    for (const h of history ?? []) {
      const id = key(h);
      if (seen.has(id)) continue;
      seen.add(id);
      recovered.push({ ...h, provider: target.provider, sessionId: target.sessionId });
    }
  }
  const allSession = [...recovered, ...retained];
  const ordered = allSession.every(({ timestamp }) => timestamp !== undefined)
    ? allSession.sort((a, b) => a.timestamp! - b.timestamp!)
    : allSession;
  const activeGroup = groupSessionTurns(ordered).at(-1) ?? [target];
  const first = activeGroup[0];
  const tabKey = `session:${target.provider ?? ''}:${target.sessionId}:${first.timestamp ?? ''}:${cleanQuestion(first.prompt)}`;
  const combinedLog = combineSessionTurns(turns) ?? target;

  return { tabKey, combinedLog };
}

/** Builds or returns the cached `FlowModel` for `file`, streaming the ~50ms card preview via `onDraftReady`. */
async function ensureModelBuilt(
  file: string,
  cacheDir: string,
  reportGlobalLoading: boolean,
  onDraftReady?: (draftModel: FlowModel) => void,
): Promise<FlowModel | undefined> {
  const cached = readCachedModel(file, cacheDir);
  if (cached) return cached;

  const existing = inFlightBuilds.get(file);
  if (existing) return existing;

  const job = (async () => {
    try {
      const { combinedLog: log } = resolveSessionGroup(file);
      const question = cleanQuestion(originalPrompt(log.prompt));

      if (reportGlobalLoading) {
        setLoading({
          active: true,
          step: 2,
          totalSteps: 4,
          title: 'Resolving repository symbols…',
          detail: 'Reading symbol declarations for cited files',
          question,
        });
      }

      const { env, symbolMeta } = await workspaceEnv(log, question, reportGlobalLoading);
      const draft = buildCardDraft(log, env);

      // Stream an instant structural preview (~50ms) so the user sees cards right away while LSP verifies links.
      if (onDraftReady && draft.model.nodes.length > 0) {
        onDraftReady(completeGraph(draft, env));
      }

      if (reportGlobalLoading) {
        setLoading({
          active: true,
          step: 3,
          totalSteps: 4,
          title: 'Verifying code connections…',
          detail: `Checking call hierarchy & references across ${draft.model.nodes.length} symbols`,
          question,
        });
      }

      const intel = await gatherCodeIntel(draft, env, symbolMeta);
      const built = completeGraph(draft, env, intel);
      writeCachedModel(file, cacheDir, built);
      return built;
    } catch (err) {
      void vscode.window.showErrorMessage(`Clear Flow: could not build ${basename(file)}: ${(err as Error).message}`);
      return undefined;
    } finally {
      inFlightBuilds.delete(file);
      if (reportGlobalLoading && inFlightBuilds.size === 0) {
        setLoading({ active: false, step: 0, totalSteps: 4, title: '', detail: '' });
      }
    }
  })();

  inFlightBuilds.set(file, job);
  return job;
}

/** Renders `file` into its resolved webview tab, serving from cache or streaming preview -> verified model. */
async function render(file: string, tabKey: string, cacheDir: string, ctx: vscode.ExtensionContext) {
  adoptPendingTab(tabKey);
  const tab = show(tabKey, ctx);
  const { combinedLog } = resolveSessionGroup(file);
  tab.provider = combinedLog.provider;

  const cached = readCachedModel(file, cacheDir);
  if (cached) {
    tab.activeLogFile = file;
    tab.current = cached;
    tab.panel.title = formatTabTitle(cached.question);
    tab.isPreview = false;
    setTabLoading(tab, IDLE_LOADING);
    postCurrentModel(tab);
    return;
  }

  const built = await ensureModelBuilt(file, cacheDir, true, (previewModel) => {
    // Render cards immediately (~50ms) while call-hierarchy arrows finish verifying in <1s.
    tab.activeLogFile = file;
    tab.current = previewModel;
    tab.panel.title = formatTabTitle(previewModel.question);
    tab.isPreview = true;
    postCurrentModel(tab);
  });

  if (!built) {
    setTabLoading(tab, IDLE_LOADING);
    return;
  }
  tab.activeLogFile = file;
  tab.current = built;
  tab.panel.title = formatTabTitle(built.question);
  tab.isPreview = false;
  setTabLoading(tab, IDLE_LOADING);
  postCurrentModel(tab);
}

// ---------------------------------------------------------------- workspace facts (fast parallel symbol lookup)

/** Returns normalized roots allowed for file lookup and editor opening (includes `extraRoots` only when trusted). */
export function trustedRoots(): string[] {
  const workspaceRoots = (vscode.workspace.workspaceFolders ?? []).map((f) => normalizeFsPath(f.uri.fsPath));
  if (!vscode.workspace.isTrusted) return workspaceRoots;
  const extra = vscode.workspace.getConfiguration('clearFlow').get<string[]>('extraRoots', []);
  const resolvedExtra = Array.isArray(extra)
    ? extra.filter((p): p is string => typeof p === 'string' && isAbsolute(p)).map((p) => normalizeFsPath(resolve(p)))
    : [];
  return [...new Set([...workspaceRoots, ...resolvedExtra])];
}

/** Combines workspace trusted roots with the turn's repository root when the workspace is trusted. */
function allSearchRoots(log: TurnEntry): string[] {
  const roots = new Set(trustedRoots());
  if (vscode.workspace.isTrusted && log.cwd && isAbsolute(log.cwd)) {
    const normCwd = normalizeFsPath(resolve(log.cwd));
    const g = gitRoot(join(normCwd, '_'));
    roots.add(g ?? normCwd);
  }
  return [...roots];
}

/** Checks whether `childPath` lies inside `rootPath` using canonical forward-slash paths. */
export function isInside(childPath: string, rootPath: string): boolean {
  const child = normalizeFsPath(childPath);
  const root = normalizeFsPath(rootPath);
  if (child === root) return true;
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return child.startsWith(prefix);
}

const SKIP_DIRS = /(?:^|\/)(?:node_modules|\.git|dist|build|out|target|vendor)\//;

/** Excludes third-party/build directories and files outside all trusted roots from LSP helper traversal. */
function isWorkspaceSource(path: string, roots: readonly string[], env: Env): boolean {
  const norm = normalizeFsPath(path);
  if (SKIP_DIRS.test(norm)) return false;
  return roots.some((r) => isInside(norm, r)) && Boolean(env.repoOf(norm));
}

/** Walks up from `filePath` to find the enclosing Git worktree root (normalized with forward slashes). */
function gitRoot(filePath: string): string | undefined {
  for (let dir = dirname(filePath); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return normalizeFsPath(dir);
    if (dir === dirname(dir)) return undefined;
  }
}

/** Resolves a path's repository name and relative path only when the path is inside `roots`. */
export function resolveRepoOf(path: string, roots: readonly string[]): { repo: string; rel: string } | undefined {
  const norm = normalizeFsPath(path);
  const matchedRoot = roots.find((r) => isInside(norm, r));
  if (!matchedRoot) return undefined;
  const gRoot = gitRoot(norm);
  const baseRoot = gRoot && (isInside(gRoot, matchedRoot) || isInside(matchedRoot, gRoot)) ? gRoot : matchedRoot;
  const prefix = baseRoot.endsWith('/') ? baseRoot : `${baseRoot}/`;
  const rel = norm.startsWith(prefix) ? norm.slice(prefix.length) : relative(baseRoot, norm).replace(/\\/g, '/');
  return { repo: basename(baseRoot), rel };
}

/** Formats an absolute path relative to its workspace folder or Git root for copy/explain prompts. */
function displayPath(absPath: string): string {
  const norm = normalizeFsPath(absPath);
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const root = normalizeFsPath(folder.uri.fsPath);
    if (isInside(norm, root)) {
      const prefix = root.endsWith('/') ? root : `${root}/`;
      return norm.startsWith(prefix) ? norm.slice(prefix.length) : norm;
    }
  }
  const root = gitRoot(norm);
  if (root && isInside(norm, root)) {
    const prefix = root.endsWith('/') ? root : `${root}/`;
    return norm.startsWith(prefix) ? norm.slice(prefix.length) : norm;
  }
  return norm;
}

/** Gets the short identifier from a qualified or parameterized symbol name (`App::init(int)` -> `init`). */
export function shortName(name: string): string {
  const plain = name.replace(/(?<=.)\s*\(.*$/, '').trim();
  return (plain.split(/::|\.|#/).at(-1) ?? plain).replace(/<.*$/, '');
}

/**
 * Queries document symbols across all cited code files in parallel.
 * Barrel/re-export files (`index.ts`) legitimately return `[]` even when the language server is ready,
 * so as soon as ANY cited file returns symbols, we proceed immediately without waiting on empty files.
 */
export async function workspaceEnv(
  log: TurnEntry,
  question: string,
  reportLoading: boolean,
): Promise<{ env: Env; symbolMeta: Map<string, SymbolMeta> }> {
  const roots = allSearchRoots(log);
  const fileSet = new Set<string>();
  const { stages, blocks } = segment(log.answer);
  for (const prose of [...stages.map(({ title }) => title), ...blocks.map(({ text }) => text)]) {
    for (const l of mask(prose).links) {
      const loc = parseTarget(l.target, log.cwd);
      if (loc && isCodeFile(loc.path) && roots.some((r) => isInside(loc.path, r)) && isRegularFile(loc.path)) {
        fileSet.add(normalizeFsPath(loc.path));
      }
    }
  }

  const files = [...fileSet];
  const symbols = new Map<string, Decl[]>();
  const symbolMeta = new Map<string, SymbolMeta>();

  if (files.length > 0) {
    const queryAll = () => Promise.all(files.map((f) =>
      vscode.commands.executeCommand<(vscode.DocumentSymbol | vscode.SymbolInformation)[] | undefined>(
        'vscode.executeDocumentSymbolProvider',
        vscode.Uri.file(f),
      ).then((s) => ({ file: f, syms: s }), () => ({ file: f, syms: undefined })),
    ));

    let results = await queryAll();
    const deadline = Date.now() + 3_500;
    // Retry briefly ONLY if zero files in the entire batch returned symbols (cold language server startup).
    while (reportLoading && results.every((r) => !r.syms?.length) && Date.now() < deadline) {
      setLoading({
        active: true,
        step: 2,
        totalSteps: 4,
        title: 'VS Code language server is warming up…',
        detail: 'Waiting briefly for initial symbol index',
        question,
      });
      await new Promise((r) => setTimeout(r, 400));
      results = await queryAll();
    }

    for (const { file, syms } of results) {
      const flat = syms?.length ? flattenSymbols(syms) : extractFallbackSymbols(file);
      if (!flat.length) continue;
      symbols.set(file, flat);
      for (const d of flat) {
        symbolMeta.set(`${file}#${d.start}`, d.meta);
        symbolMeta.set(`${file}#${d.start}:${d.name}`, d.meta);
      }
    }
  }

  return {
    env: {
      exists: (p) => isRegularFile(p),
      repoOf: (p) => resolveRepoOf(p, roots),
      symbols: (p) => symbols.get(normalizeFsPath(p)),
      layers: vscode.workspace.getConfiguration('clearFlow').get('layers', {}),
    },
    symbolMeta,
  };
}

const DECLARED = new Set([
  vscode.SymbolKind.Function,
  vscode.SymbolKind.Method,
  vscode.SymbolKind.Constructor,
  vscode.SymbolKind.Class,
  vscode.SymbolKind.Interface,
  vscode.SymbolKind.Enum,
  vscode.SymbolKind.Struct,
  vscode.SymbolKind.Namespace,
  vscode.SymbolKind.Module,
  vscode.SymbolKind.Variable,
  vscode.SymbolKind.Constant,
  vscode.SymbolKind.Property,
  vscode.SymbolKind.Field,
  vscode.SymbolKind.TypeParameter,
]);

/** Maps a VS Code `SymbolKind` to Clear Flow's semantic badge category. */
export function mapSymbolKind(k: vscode.SymbolKind): NodeSymbolKind | undefined {
  switch (k) {
    case vscode.SymbolKind.Interface:
    case vscode.SymbolKind.TypeParameter:
      return 'interface';
    case vscode.SymbolKind.Class:
    case vscode.SymbolKind.Struct:
      return 'class';
    case vscode.SymbolKind.Function:
      return 'function';
    case vscode.SymbolKind.Method:
    case vscode.SymbolKind.Constructor:
      return 'method';
    case vscode.SymbolKind.Variable:
    case vscode.SymbolKind.Constant:
    case vscode.SymbolKind.Property:
    case vscode.SymbolKind.Field:
    case vscode.SymbolKind.Enum:
      return 'variable';
    default:
      return undefined;
  }
}

const FALLBACK_DECL = /^\s*(?:@[A-Za-z_$][\w$]*(?:\([^)]*\))?\s*)*(?:export\s+(?:default\s+)?)?(?:(?:public|private|protected|internal|abstract|final|static|async|inline|virtual|constexpr)\s+)*(class|struct|interface|function|def|fn|const|let)\s+([A-Za-z_$~][\w$~]*)(?:\s*=\s*(?:async\s*)?(?:\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>|\{)|\b)/;

/** Extracts top-level declarations directly from source text when no language server is active for a file (e.g. C++ headers). */
export function extractFallbackSymbols(filePath: string): DeclWithMeta[] {
  if (!isRegularFile(filePath)) return [];
  try {
    const lines = readFileSync(filePath, 'utf8').split(/\r\n?|\n/);
    const decls: DeclWithMeta[] = [];
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(FALLBACK_DECL);
      if (!m) continue;
      const [, kw, name] = m;
      if ((kw === 'const' || kw === 'let') && !/=\s*(?:async\s*)?(?:\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>|\{)/.test(lines[i])) continue;
      if (kw !== 'class' && kw !== 'struct' && kw !== 'interface' && lines[i].trimEnd().endsWith(';') && !lines[i].includes('{')) continue;
      const isArrowFn = (kw === 'const' || kw === 'let') && /=>/.test(lines[i]);
      const kind = kw === 'interface'
        ? vscode.SymbolKind.Interface
        : kw === 'class' || kw === 'struct'
          ? vscode.SymbolKind.Class
          : kw === 'const' || kw === 'let'
            ? (isArrowFn ? vscode.SymbolKind.Function : vscode.SymbolKind.Variable)
            : vscode.SymbolKind.Function;
      const col = Math.max(0, lines[i].indexOf(name));
      let endLine = Math.min(lines.length, i + 80);
      let depth = 0;
      let seenBrace = false;
      for (let j = i; j < Math.min(lines.length, i + 1500); j++) {
        for (const ch of lines[j]) {
          if (ch === '{') {
            depth++;
            seenBrace = true;
          } else if (ch === '}') {
            depth--;
          }
        }
        if (seenBrace && depth <= 0) {
          endLine = j + 1;
          break;
        }
      }
      decls.push({
        name,
        start: i + 1,
        end: Math.max(i + 1, endLine),
        isType: kind === vscode.SymbolKind.Interface,
        symbolKind: mapSymbolKind(kind),
        meta: { kind, selectionPos: new vscode.Position(i, col) },
      });
    }
    return decls;
  } catch {
    return [];
  }
}

/**
 * Flattens hierarchical `DocumentSymbol[]` (or flat `SymbolInformation[]`) into `DeclWithMeta[]`,
 * stripping parameter lists (`init(int)` -> `init`), preserving `selectionRange.start`, and qualifying
 * collided member names (`ClassA.init` vs `ClassB.init`) when two declarations in the same file share a short name.
 */
export function flattenSymbols(symbols: (vscode.DocumentSymbol | vscode.SymbolInformation)[]): DeclWithMeta[] {
  const raw: (DeclWithMeta & { parentName?: string })[] = [];

  const visit = (items: (vscode.DocumentSymbol | vscode.SymbolInformation)[], parentName?: string) => {
    for (const s of items) {
      const range = 'range' in s ? s.range : s.location.range;
      const selRange = 'selectionRange' in s ? s.selectionRange : range;
      const cleanName = s.name.replace(/(?<=.)\s*\(.*$/, '').trim() || s.name;
      const container = parentName ?? ('containerName' in s && s.containerName ? s.containerName : undefined);

      if (DECLARED.has(s.kind)) {
        const isType = s.kind === vscode.SymbolKind.Interface || s.kind === vscode.SymbolKind.TypeParameter;
        raw.push({
          name: cleanName,
          parentName: container,
          start: range.start.line + 1,
          end: range.end.line + 1,
          isType,
          symbolKind: mapSymbolKind(s.kind),
          meta: { kind: s.kind, selectionPos: selRange.start },
        });
      }
      if ('children' in s && s.children?.length) {
        visit(s.children, cleanName);
      }
    }
  };

  visit(symbols);

  // Qualify member names only when two declarations in the same file share the same short name under a container.
  const counts = new Map<string, number>();
  for (const d of raw) {
    const short = shortName(d.name);
    counts.set(short, (counts.get(short) ?? 0) + 1);
  }
  return raw.map(({ parentName, ...decl }) => {
    const short = shortName(decl.name);
    if ((counts.get(short) ?? 0) > 1 && parentName && !decl.name.includes('.') && !decl.name.includes('::')) {
      return { ...decl, name: `${parentName}.${decl.name}` };
    }
    return decl;
  });
}

// ---------------------------------------------------------------- fast parallel code intelligence

/** Runs an async worker over `items` with at most `limit` promises in flight at once. */
async function mapPool<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const currentIdx = idx++;
      results[currentIdx] = await worker(items[currentIdx]);
    }
  });
  await Promise.all(runners);
  return results;
}

const MAY_HAVE_IMPLEMENTATIONS = new Set([
  vscode.SymbolKind.Interface,
  vscode.SymbolKind.Class,
  vscode.SymbolKind.Struct,
  vscode.SymbolKind.Method,
]);

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Classifies how a source line uses a referenced symbol (`instantiates`, `implements`, `uses`, `calls`, `registers callback`). */
export function classifyReferenceLine(
  codePart: string,
  name: string,
  matchIdx: number,
  targetKind?: NodeSymbolKind,
): string {
  const before = codePart.slice(0, matchIdx);
  const after = codePart.slice(matchIdx + name.length);
  if (/\bnew\s+$/.test(before)) return 'instantiates';
  if (/\b(?:extends|implements)\s+[A-Za-z0-9_$,\s]*$/.test(before)) return 'implements';
  if (/^\s*\./.test(after) || /^\s*\(/.test(after)) {
    return targetKind === 'class' || targetKind === 'variable' ? 'uses' : 'calls';
  }
  return targetKind === 'class' || targetKind === 'variable' ? 'uses' : 'registers callback';
}

/** Finds the 0-based position of `nameHint` on or near `loc.line` when no `DocumentSymbol.selectionRange` is cached. */
function findSymbolPosition(doc: vscode.TextDocument, loc: Loc, nameHint: string, cached?: vscode.Position): vscode.Position {
  if (cached && cached.line >= 0 && cached.line < doc.lineCount) return cached;
  const target = shortName(nameHint);
  const startLine = Math.max(0, Math.min(doc.lineCount - 1, loc.line - 1));
  const maxLine = Math.min(doc.lineCount - 1, startLine + 4);
  for (let ln = startLine; ln <= maxLine; ln++) {
    const col = doc.lineAt(ln).text.indexOf(target);
    if (col >= 0) return new vscode.Position(ln, col);
  }
  return new vscode.Position(startLine, 0);
}

/**
 * Gathers language-server code intelligence in three bounded parallel phases:
 * - Phase A: Direct outgoing calls and interface/method implementations across all resolved cards (`LSP_CONCURRENCY = 8`).
 * - Phase B: Shared level-by-level BFS helper crawl (`depth <= 2`, `<= 36` helpers, `1.8s` budget, skipping hubs `> 10`).
 * - Phase C: O(1) targeted local reference scan across cited anchor spans + `classifyReferenceLine` + single `executeDefinitionProvider` check.
 */
export async function gatherCodeIntel(
  draft: CardDraft,
  env: Env,
  symbolMeta: Map<string, SymbolMeta>,
): Promise<CodeIntel> {
  const allResolved = draft.model.nodes.filter((n) => (n.status === 'resolved' || n.status === 'site') && isRegularFile(n.loc.path));
  const cards = allResolved.filter((n) => n.symbolKind !== 'data');
  const roots = allSearchRoots(draft.turn);
  const outgoingMap = new Map<string, OutgoingCall[]>();
  const implMap = new Map<string, CallableDecl[]>();
  const refMap = new Map<string, RefSite[]>();
  const itemCache = new Map<string, vscode.CallHierarchyItem | null>();
  const docCache = new Map<string, Promise<vscode.TextDocument>>();

  const getDoc = (path: string) => {
    const norm = normalizeFsPath(path);
    let p = docCache.get(norm);
    if (!p) {
      p = Promise.resolve(vscode.workspace.openTextDocument(vscode.Uri.file(path)));
      docCache.set(norm, p);
    }
    return p;
  };

  const toDecl = (item: vscode.CallHierarchyItem): CallableDecl => {
    const match = cards.find((c) => isCallee(item, c));
    if (match) return { id: match.id, name: match.title, loc: match.loc };
    const path = normalizeFsPath(item.uri.fsPath);
    const line = item.selectionRange.start.line + 1;
    return { id: `${path}#${line}`, name: item.name, loc: { path, line } };
  };

  const prepareItem = async (id: string, loc: Loc, nameHint: string): Promise<vscode.CallHierarchyItem | undefined> => {
    if (itemCache.has(id)) return itemCache.get(id) ?? undefined;
    if (!existsSync(loc.path)) {
      itemCache.set(id, null);
      return undefined;
    }
    try {
      const doc = await getDoc(loc.path);
      const pos = findSymbolPosition(doc, loc, nameHint, symbolMeta.get(id)?.selectionPos);
      const items = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>(
        'vscode.prepareCallHierarchy',
        doc.uri,
        pos,
      ) ?? [];
      const item = items.find((i) => declares(i, loc)) ?? items[0];
      itemCache.set(id, item ?? null);
      return item;
    } catch {
      itemCache.set(id, null);
      return undefined;
    }
  };

  const fetchOutgoingAndImpls = async (decl: CallableDecl, checkImpls: boolean) => {
    if (outgoingMap.has(decl.id)) return;
    outgoingMap.set(decl.id, []);
    implMap.set(decl.id, []);
    if (!existsSync(decl.loc.path) || !isWorkspaceSource(decl.loc.path, roots, env)) return;

    try {
      const doc = await getDoc(decl.loc.path);
      const pos = findSymbolPosition(doc, decl.loc, decl.name, symbolMeta.get(decl.id)?.selectionPos);

      const [rawImpls, item] = await Promise.all([
        checkImpls
          ? vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(
              'vscode.executeImplementationProvider',
              doc.uri,
              pos,
            ).then((r) => r ?? [], () => [])
          : Promise.resolve([]),
        prepareItem(decl.id, decl.loc, decl.name),
      ]);

      if (rawImpls.length) {
        const implDecls: CallableDecl[] = [];
        for (const raw of rawImpls) {
          const uri = 'targetUri' in raw ? raw.targetUri : raw.uri;
          const range = 'targetUri' in raw ? (raw.targetSelectionRange ?? raw.targetRange) : raw.range;
          const path = normalizeFsPath(uri.fsPath);
          const line = range.start.line + 1;
          if (path === decl.loc.path && line === decl.loc.line) continue;
          if (!isWorkspaceSource(path, roots, env)) continue;
          const matchedCard = cards.find((c) => c.loc.path === path && c.loc.line <= line && line <= (c.endLine ?? c.loc.line));
          if (matchedCard && matchedCard.id !== decl.id) {
            implDecls.push({ id: matchedCard.id, name: matchedCard.title, loc: matchedCard.loc });
          } else if (`${path}#${line}` !== decl.id) {
            implDecls.push({ id: `${path}#${line}`, name: shortName(decl.name), loc: { path, line } });
          }
        }
        implMap.set(decl.id, implDecls);
      }

      if (!item) return;
      const calls = await vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[]>(
        'vscode.provideOutgoingCalls',
        item,
      ).then((r) => r ?? [], () => []);
      const out: OutgoingCall[] = [];
      for (const c of calls) {
        const calleePath = normalizeFsPath(c.to.uri.fsPath);
        if (!isWorkspaceSource(calleePath, roots, env)) continue;
        const target = toDecl(c.to);
        if (!itemCache.has(target.id)) itemCache.set(target.id, c.to);
        const lines = c.fromRanges.map((r) => r.start.line + 1);
        const siteLine = lines.length ? Math.min(...lines) : decl.loc.line;
        out.push({ to: target, site: { path: decl.loc.path, line: siteLine } });
      }
      outgoingMap.set(decl.id, out);
    } catch {
      // Provider unavailable for this language.
    }
  };

  // Phase A: Fetch direct outgoing calls & interface implementations for all anchor cards in parallel.
  const anchorIds = new Set(cards.map((c) => c.id));
  await mapPool(cards, LSP_CONCURRENCY, async (card) => {
    const symKind = symbolMeta.get(card.id)?.kind ?? symbolMeta.get(`${card.loc.path}#${card.loc.line}`)?.kind;
    const mayHaveImpls = symKind === undefined || MAY_HAVE_IMPLEMENTATIONS.has(symKind);
    await fetchOutgoingAndImpls({ id: card.id, name: card.title, loc: card.loc }, mayHaveImpls);
  });

  // Phase B: Shared parallel level-by-level helper crawl (bounded by depth, helper count, and 1.8s wall-clock budget).
  const helperDeadline = Date.now() + LIVE_HELPER_BUDGET_MS;
  const seenHelpers = new Set<string>(anchorIds);
  let frontier: CallableDecl[] = [];

  for (const card of cards) {
    for (const c of outgoingMap.get(card.id) ?? []) {
      if (!seenHelpers.has(c.to.id) && seenHelpers.size - anchorIds.size < LIVE_MAX_TOTAL_HELPERS) {
        seenHelpers.add(c.to.id);
        frontier.push(c.to);
      }
    }
  }

  for (let depth = 1; depth <= LIVE_MAX_HELPER_DEPTH && frontier.length > 0 && Date.now() < helperDeadline; depth++) {
    await mapPool(frontier, LSP_CONCURRENCY, async (decl) => {
      if (Date.now() >= helperDeadline) return;
      const cachedItem = itemCache.get(decl.id);
      const isInterfaceLike = cachedItem ? MAY_HAVE_IMPLEMENTATIONS.has(cachedItem.kind) : false;
      await fetchOutgoingAndImpls(decl, isInterfaceLike);
    });

    if (depth >= LIVE_MAX_HELPER_DEPTH || Date.now() >= helperDeadline) break;
    const nextFrontier: CallableDecl[] = [];
    for (const decl of frontier) {
      const nextCalls = outgoingMap.get(decl.id) ?? [];
      const nextImpls = implMap.get(decl.id) ?? [];
      if (nextCalls.length + nextImpls.length > HUB_THRESHOLD) continue;
      for (const c of nextCalls) {
        if (!seenHelpers.has(c.to.id) && seenHelpers.size - anchorIds.size < LIVE_MAX_TOTAL_HELPERS) {
          seenHelpers.add(c.to.id);
          nextFrontier.push(c.to);
        }
      }
    }
    frontier = nextFrontier;
  }

  // Phase C: O(1) targeted local reference verification across ONLY the cited non-type anchor ranges.
  const directConnected = new Set<string>();
  for (const card of cards) {
    for (const c of outgoingMap.get(card.id) ?? []) directConnected.add(`${card.id}->${c.to.id}`);
    for (const impl of implMap.get(card.id) ?? []) directConnected.add(`${card.id}->${impl.id}`);
  }

  interface RefCandidate {
    target: FlowNode;
    targetName: string;
    holder: FlowNode;
    holderPath: string;
    lineIdx: number;
    colIdx: number;
    refLabel: string;
  }
  const candidates: RefCandidate[] = [];

  const runtimeTargets = cards
    .filter((target) => !isTypeNode(target))
    .flatMap((target) => {
      const names = new Set<string>();
      const primary = shortName(target.title);
      if (!primary.includes('/') && !primary.includes('.') && primary.length >= 2 && primary !== 'constructor') {
        names.add(primary);
      }
      if (target.status === 'site') {
        const stem = basename(target.loc.path).replace(/\.[^.]+$/, '');
        if (stem.length >= 3 && stem !== 'main' && stem !== 'index') {
          names.add(stem);
          for (const decl of env.symbols?.(target.loc.path) ?? []) {
            const s = shortName(decl.name);
            if (s.toLowerCase() === stem.toLowerCase()) names.add(s);
          }
        }
      }
      return [...names].map((name) => ({ target, name, regex: new RegExp(`\\b${escapeRegExp(name)}\\b`, 'g') }));
    });

  // Also track cited data files (both promoted data nodes and unpromoted notCode candidates) for literal filename references.
  const dataTargets: { ids: string[]; baseName: string; regex: RegExp }[] = [];
  for (const [nodeId, lines] of draft.dataLines) {
    const dataNode = allResolved.find((n) => n.id === nodeId);
    if (!dataNode) continue;
    const baseName = basename(dataNode.loc.path);
    const ids = [...lines].map((ln) => `${dataNode.loc.path}#${ln}`);
    for (const id of ids) refMap.set(id, []);
    dataTargets.push({ ids, baseName, regex: new RegExp(`['"\`/][^'"\`]*\\b${escapeRegExp(baseName)}['"\`]`) });
  }
  for (const nc of draft.model.notCode) {
    const id = `${nc.loc.path}#${nc.loc.line}`;
    if (!refMap.has(id)) refMap.set(id, []);
    const baseName = basename(nc.loc.path);
    dataTargets.push({ ids: [id], baseName, regex: new RegExp(`['"\`/][^'"\`]*\\b${escapeRegExp(baseName)}['"\`]`) });
  }

  for (const t of cards) refMap.set(t.id, []);

  // Group same-file targets by short name so definition checks disambiguate overloaded/multi-function files.
  const sameNameCountInFile = new Map<string, number>();
  for (const { target, name } of runtimeTargets) {
    const key = `${target.loc.path}::${name}`;
    sameNameCountInFile.set(key, (sameNameCountInFile.get(key) ?? 0) + 1);
  }

  const holderFiles = [...new Set(cards.filter((c) => !isTypeNode(c)).map((c) => c.loc.path))];
  await Promise.all(holderFiles.map(async (holderPath) => {
    let doc: vscode.TextDocument;
    try {
      doc = await getDoc(holderPath);
    } catch {
      return;
    }
    const holdersInFile = cards.filter((c) => c.loc.path === holderPath);
    const isScriptFile = SCRIPT_COMMENT_EXT.test(holderPath);

    // Compute the union of line ranges covered by non-type holders in this file so each line is scanned at most once.
    let minLine = doc.lineCount;
    let maxLine = -1;
    const expandedHolders = holdersInFile.map((h) => ({
      ...h,
      endLine: h.endLine ?? Math.min(doc.lineCount, h.status === 'site' && h.loc.line === 1 ? 400 : h.loc.line + 120),
    }));
    for (const h of expandedHolders) {
      if (isTypeNode(h)) continue;
      minLine = Math.min(minLine, Math.max(0, h.loc.line - 1));
      maxLine = Math.max(maxLine, Math.min(doc.lineCount - 1, h.endLine - 1));
    }
    if (minLine > maxLine) return;

    const pairCandidateCount = new Map<string, number>();
    const seenDataPair = new Set<string>();
    let inImportExportBlock = false;

    for (let ln = minLine; ln <= maxLine; ln++) {
      const text = doc.lineAt(ln).text;
      const trimmed = text.trimStart();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue;
      if (isScriptFile && trimmed.startsWith('#')) continue;

      const slashComment = text.indexOf('//');
      const hashComment = isScriptFile ? text.indexOf('#') : -1;
      const cutIdx = slashComment >= 0 && hashComment >= 0
        ? Math.min(slashComment, hashComment)
        : Math.max(slashComment, hashComment);
      const codePart = cutIdx >= 0 ? text.slice(0, cutIdx) : text;

      // Skip single-line and multi-line import/export statements so top-of-file imports never masquerade as runtime references.
      if (inImportExportBlock) {
        if (/[;}]/.test(codePart) || /\bfrom\s+['"`]/.test(codePart)) inImportExportBlock = false;
        continue;
      }
      if (/^\s*(?:import|export|from\s+\S+\s+import)\b/.test(codePart)) {
        if (/^\s*(?:import|export)\s*\{[^}]*$/.test(codePart)) inImportExportBlock = true;
        continue;
      }

      const holder = referenceHolder(expandedHolders, { path: holderPath, line: ln + 1 });
      if (!holder) continue;

      // Blank out string literal contents while preserving column offsets so quoted strings never match as symbol identifiers.
      const unquotedCode = codePart.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, (str) => ' '.repeat(str.length));

      for (const { target, name, regex } of runtimeTargets) {
        if (target.id === holder.id) continue;
        const pairKey = `${holder.id}->${target.id}`;
        if (directConnected.has(pairKey)) continue;
        const count = pairCandidateCount.get(pairKey) ?? 0;
        if (count >= 2 || !unquotedCode.includes(name)) continue;

        regex.lastIndex = 0;
        const m = regex.exec(unquotedCode);
        if (m) {
          const before = unquotedCode.slice(0, m.index);
          if (holderPath !== target.loc.path && /\b(?:this|super)\s*\.\s*$/.test(before)) continue;
          pairCandidateCount.set(pairKey, count + 1);
          candidates.push({
            target,
            targetName: name,
            holder,
            holderPath,
            lineIdx: ln,
            colIdx: m.index,
            refLabel: classifyReferenceLine(codePart, name, m.index, target.symbolKind),
          });
        }
      }

      for (const dt of dataTargets) {
        if (!codePart.includes(dt.baseName) || !dt.regex.test(codePart)) continue;
        const label = /\b(?:write|save|dump|append)/i.test(codePart) ? 'writes' : 'reads';
        for (const id of dt.ids) {
          const dataKey = `${holder.id}->${id}`;
          if (seenDataPair.has(dataKey)) continue;
          seenDataPair.add(dataKey);
          refMap.get(id)?.push({ path: holderPath, line: ln + 1, label });
        }
      }
    }
  }));

  // Count how many distinct target cards share each identifier name (case-insensitive) for barrel/fallback disambiguation.
  const targetCardsByName = new Map<string, Set<string>>();
  for (const { target, name } of runtimeTargets) {
    const key = name.toLowerCase();
    const set = targetCardsByName.get(key) ?? new Set<string>();
    set.add(target.id);
    targetCardsByName.set(key, set);
  }

  const verifiedPairs = new Set<string>();
  await mapPool(candidates, LSP_CONCURRENCY, async (cand) => {
    const pairKey = `${cand.holder.id}->${cand.target.id}`;
    if (verifiedPairs.has(pairKey)) return;
    try {
      const doc = await getDoc(cand.holderPath);
      const defs = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(
        'vscode.executeDefinitionProvider',
        doc.uri,
        new vscode.Position(cand.lineIdx, cand.colIdx),
      ).then((r) => r ?? [], () => []);
      const uniqueTargetName = cand.targetName.length >= 6
        && !/^(?:initialize|init|render|main|constructor)$/i.test(cand.targetName)
        && (targetCardsByName.get(cand.targetName.toLowerCase())?.size ?? 0) === 1
        && cand.holderPath !== cand.target.loc.path;
      const matchesTarget = defs.some((d) => {
        const uri = 'targetUri' in d ? d.targetUri : d.uri;
        const range = 'targetUri' in d ? (d.targetSelectionRange ?? d.targetRange) : d.range;
        const defPath = normalizeFsPath(uri.fsPath);
        const defLine = range.start.line + 1;
        if (defPath === cand.target.loc.path) {
          if (cand.target.status === 'site' && cand.target.loc.line === 1 && !cand.target.endLine) return true;
          const sameFileNameCount = sameNameCountInFile.get(`${cand.target.loc.path}::${cand.targetName}`) ?? 1;
          if (sameFileNameCount > 1) {
            return cand.target.loc.line <= defLine && defLine <= (cand.target.endLine ?? cand.target.loc.line);
          }
          return true;
        }
        if (uniqueTargetName && /^index\.[^.]+$/i.test(basename(defPath)) && isInside(cand.target.loc.path, dirname(defPath))) {
          return true;
        }
        return basename(defPath).toLowerCase().startsWith(cand.targetName.toLowerCase());
      }) || (defs.length === 0 && uniqueTargetName);
      if (matchesTarget && !verifiedPairs.has(pairKey)) {
        verifiedPairs.add(pairKey);
        refMap.get(cand.target.id)!.push({ path: cand.holderPath, line: cand.lineIdx + 1, label: cand.refLabel });
      }
    } catch {
      // Ignore definition lookup failures.
    }
  });

  return {
    outgoingCalls: (id) => outgoingMap.get(id) ?? [],
    implementations: (id) => implMap.get(id) ?? [],
    references: (id) => refMap.get(id) ?? [],
  };
}

/** Checks whether a `CallHierarchyItem` corresponds to the declaration at `loc`. */
const declares = (item: vscode.CallHierarchyItem, loc: Loc) => {
  if (normalizeFsPath(item.uri.fsPath) !== loc.path) return false;
  const start = item.range.start.line + 1;
  const selEnd = item.selectionRange.end.line + 1;
  return start <= loc.line && loc.line <= selEnd;
};

/** Matches a `CallHierarchyItem` callee against a resolved anchor card across decorators and class constructors. */
const isCallee = (item: vscode.CallHierarchyItem, card: FlowNode) => {
  if (normalizeFsPath(item.uri.fsPath) !== card.loc.path) return false;
  if (declares(item, card.loc)) return true;
  const itemLine = item.selectionRange.start.line + 1;
  const inCardSpan = card.loc.line <= itemLine && itemLine <= (card.endLine ?? card.loc.line);
  if (!inCardSpan) return false;
  return shortName(card.title) === shortName(item.name)
    || (item.kind === vscode.SymbolKind.Class && shortName(card.title) === 'constructor');
};

// ---------------------------------------------------------------- webview, copy & AI chat prefill

/** Flattens inline tokens into plain text/backtick code for Markdown export and AI prompts. */
function inlinePlainText(items: Inline[]): string {
  return items.map((x) => (x.kind === 'code' ? `\`${x.text}\`` : x.text)).join('');
}

/** Formats a card's explanation bullets and attached code blocks as Markdown list items. */
function formatBulletsMarkdown(bullets: Bullet[]): string {
  return bullets.map((b) => {
    const prefix = b.site ? `line ${b.site.loc.line} (${b.site.label})${b.text.length ? ' — ' : ''}` : '';
    const body = inlinePlainText(b.text);
    const code = b.code?.length ? '\n' + b.code.map((c) => '  ```\n  ' + c.replace(/\n/g, '\n  ') + '\n  ```').join('\n') : '';
    return `- ${prefix}${body}${code}`;
  }).join('\n');
}

/** Deterministically serializes an LSP-verified `FlowModel` into a `flowchart LR` Mermaid diagram. */
export function formatMermaidExport(m: FlowModel): string {
  const lines: string[] = ['```mermaid', 'flowchart LR'];
  const idMap = new Map<string, string>();
  m.nodes.forEach((n, idx) => idMap.set(n.id, `N${idx + 1}`));
  const esc = (s: string) => s.replace(/"/g, "'").replace(/[\r\n]+/g, ' ').trim();

  m.nodes.forEach((n, idx) => {
    const nid = idMap.get(n.id)!;
    const rel = `${basename(n.loc.path)}:${n.loc.line}`;
    const kindTag = n.symbolKind ? ` [${n.symbolKind}]` : '';
    lines.push(`  ${nid}["${idx + 1}. ${esc(n.title)}${kindTag} (${esc(rel)})"]`);
  });

  for (const e of m.edges) {
    const u = idMap.get(e.from);
    const v = idMap.get(e.to);
    if (!u || !v) continue;
    if (e.kind === 'gap') {
      lines.push(`  ${u} -.-> ${v}`);
    } else if (e.label) {
      lines.push(`  ${u} -->|"${esc(e.label)}"| ${v}`);
    } else {
      lines.push(`  ${u} --> ${v}`);
    }
  }
  lines.push('```');
  return lines.join('\n');
}

/** Formats clipboard text for card summaries, file paths, symbol references, edges, or Mermaid diagrams. */
export function formatCopyText(msg: Extract<WebviewMessage, { type: 'copy' }>, tabModel?: FlowModel): string {
  if (msg.kind === 'mermaid') {
    const m = tabModel ?? getActiveTab()?.current;
    return m ? formatMermaidExport(m) : '';
  }
  if (msg.kind === 'edge' && msg.from && msg.to) {
    const fromRef = `${msg.from.title} (${displayPath(msg.from.loc.path)}:${msg.from.loc.line})`;
    const toRef = `${msg.to.title} (${displayPath(msg.to.loc.path)}:${msg.to.loc.line})`;
    return `${fromRef} -> ${toRef}${msg.label ? ` [${msg.label}]` : ''}`;
  }
  const n = msg.node;
  if (!n) return '';
  const rel = displayPath(n.loc.path);
  if (msg.kind === 'path') return rel;
  if (msg.kind === 'ref') return `${n.title} (${rel}:${n.loc.line})`;
  const header = `### ${n.title} (\`${rel}:${n.loc.line}\`)`;
  const bullets = formatBulletsMarkdown(n.bullets);
  const calls = n.calls.map((c) => `- Calls \`${c.title}\` (\`${displayPath(c.loc.path)}:${c.loc.line}\`)`).join('\n');
  return [header, bullets, calls].filter(Boolean).join('\n');
}

/** Curates a self-contained 1-hop context prompt for "Explain with AI" on any node, folded helper call, or edge. */
export function formatExplainPrompt(target: ExplainTarget, tabModel?: FlowModel): string {
  const m = tabModel ?? getActiveTab()?.current;
  const nodeById = m ? new Map(m.nodes.map((n) => [n.id, n])) : undefined;

  if (target.kind === 'node') {
    const { node, selectedText } = target;
    const rel = displayPath(node.loc.path);
    const span = node.endLine && node.endLine > node.loc.line ? `lines ${node.loc.line}–${node.endLine}` : `line ${node.loc.line}`;
    const snippet = selectedText?.trim();

    const summaryLines = node.bullets
      .slice(0, 3)
      .map((b) => inlinePlainText(b.text).trim())
      .filter(Boolean)
      .map((s) => `- ${s}`);

    const incoming = m && nodeById
      ? m.edges
          .filter((e) => e.to === node.id && nodeById.has(e.from))
          .map((e) => `${nodeById.get(e.from)!.title}${e.label ? ` (${e.label})` : ''}`)
      : [];
    const outgoing = m && nodeById
      ? m.edges
          .filter((e) => e.from === node.id && nodeById.has(e.to))
          .map((e) => `${nodeById.get(e.to)!.title}${e.label ? ` (${e.label})` : ''}`)
      : [];

    const contextBlock: string[] = [];
    if (m?.question) contextBlock.push(`Original question: "${m.question}"`);
    if (summaryLines.length) contextBlock.push(`Summary:\n${summaryLines.join('\n')}`);
    if (incoming.length) contextBlock.push(`Incoming connections: ${incoming.join(', ')}`);
    if (outgoing.length) contextBlock.push(`Outgoing connections: ${outgoing.join(', ')}`);

    const head = snippet
      ? `In [${node.title}](${rel}) (${span}), explain "${snippet}" and how it works.`
      : `Explain [${node.title}](${rel}) (${span}) in detail.`;

    return contextBlock.length > 0 ? `${head}\n\n${contextBlock.join('\n')}\n` : `${head} `;
  }
  if (target.kind === 'call') {
    const parentRel = displayPath(target.parent.loc.path);
    const callRel = displayPath(target.call.loc.path);
    const bullets = target.call.bullets
      .slice(0, 2)
      .map((b) => inlinePlainText(b.text).trim())
      .filter(Boolean)
      .join(' ');
    return `Explain how [${target.parent.title}](${parentRel}) uses helper [${target.call.title}](${callRel}).${bullets ? `\nContext: ${bullets}` : ''} `;
  }
  const fromRel = displayPath(target.from.loc.path);
  const toRel = displayPath(target.to.loc.path);
  const via = target.label ? ` (${target.label})` : '';
  const siteInfo = target.site ? ` at \`${displayPath(target.site.path)}:${target.site.line}\`` : '';
  return `Explain how [${target.from.title}](${fromRel}) connects to [${target.to.title}](${toRel})${via}${siteInfo} and what data or control flows between them. `;
}

/** Builds a clear, user-readable follow-up prompt asking the AI agent to re-send its answer with Markdown file citations. */
export function formatRepromptLinksPrompt(): string {
  return 'Please rewrite your previous answer with clickable Markdown file citations.';
}

/** Prefills VS Code Chat for Copilot turns or copies the 1-hop prompt to the clipboard for Claude Code and Codex. */
async function prefillAgentChat(query: string, provider?: AgentProvider) {
  await vscode.env.clipboard.writeText(query);
  if (provider === 'claude' || provider === 'codex') {
    void vscode.window.showInformationMessage(`Clear Flow: Prompt copied to clipboard — paste it into ${PROVIDER_LABELS[provider]}.`);
    return;
  }
  try {
    await vscode.commands.executeCommand('workbench.action.chat.open', {
      query,
      isPartialQuery: true,
    });
  } catch {
    void vscode.window.showInformationMessage('Clear Flow: Prompt copied to clipboard — paste it into your AI chat.');
  }
}

/** Posts a typed HostMessage down to a single Clear Flow webview tab. */
function postToTab(tab: PanelTab, message: HostMessage) {
  void tab.panel.webview.postMessage(message);
}

/** Sends the tab's currently loaded FlowModel (preview or verified) to its webview. */
function postCurrentModel(tab: PanelTab) {
  if (tab.current) {
    postToTab(tab, { type: 'model', model: tab.current, activeFile: tab.activeLogFile, isPreview: tab.isPreview });
  }
}

/** Opens or reveals the webview tab for `tabKey` with strict CSP and message handlers. */
function show(tabKey: string, ctx: vscode.ExtensionContext): PanelTab {
  const existing = panels.get(tabKey);
  if (existing) {
    activeTabKey = tabKey;
    existing.panel.reveal(vscode.ViewColumn.Beside, true);
    return existing;
  }

  const dist = vscode.Uri.joinPath(ctx.extensionUri, 'dist', 'webview');
  const webviewPanel = vscode.window.createWebviewPanel(
    'clearFlow',
    'Clear Flow',
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    { enableScripts: true, localResourceRoots: [dist], retainContextWhenHidden: true },
  );
  webviewPanel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'media', 'tab-icon.svg');
  const tab: PanelTab = { tabKey, panel: webviewPanel };
  panels.set(tabKey, tab);
  activeTabKey = tabKey;

  const nonce = randomBytes(16).toString('base64');
  const asset = (f: string) => webviewPanel.webview.asWebviewUri(vscode.Uri.joinPath(dist, f));
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Clear Flow</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webviewPanel.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${asset('flow-canvas.css')}"></head>
<body><div id="root"></div><script nonce="${nonce}" src="${asset('flow-canvas.js')}"></script></body></html>`;

  webviewPanel.onDidChangeViewState((e) => {
    if (e.webviewPanel.active) {
      activeTabKey = tab.tabKey;
    }
  }, undefined, ctx.subscriptions);

  webviewPanel.webview.onDidReceiveMessage(async (msg: WebviewMessage) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      postCurrentModel(tab);
      const status = tab.current && !tab.isPreview ? IDLE_LOADING : (tab.loading ?? IDLE_LOADING);
      postToTab(tab, { type: 'loading', status });
      if (!tab.current && tab.empty) postToTab(tab, { type: 'empty', state: tab.empty });
    } else if (msg.type === 'waitLatest' && (tab.loading?.active || loadingStatus.active)) {
      await vscode.commands.executeCommand('clearFlow.openFlow');
    } else if (msg.type === 'setupHooks' || msg.type === 'selectTurn') {
      await vscode.commands.executeCommand(`clearFlow.${msg.type}`);
    } else if (msg.type === 'trustWorkspace') {
      await vscode.commands.executeCommand('workbench.trust.manage');

    } else if (msg.type === 'open' && typeof msg.loc?.path === 'string' && Number.isInteger(msg.loc.line) && msg.loc.line >= 1) {
      await openLoc(msg.loc);
    } else if (msg.type === 'copy') {
      if (msg.kind === 'mermaid' && (!tab.current || tab.isPreview)) return;
      const text = formatCopyText(msg, tab.current);
      if (text) await vscode.env.clipboard.writeText(text);
    } else if (msg.type === 'explain' && msg.target) {
      await prefillAgentChat(formatExplainPrompt(msg.target, tab.current), tab.provider);
    } else if (msg.type === 'repromptLinks') {
      await prefillAgentChat(formatRepromptLinksPrompt(), tab.provider);
    }
  }, undefined, ctx.subscriptions);

  webviewPanel.onDidDispose(() => {
    panels.delete(tab.tabKey);
    if (activeTabKey === tab.tabKey) {
      activeTabKey = [...panels.keys()].at(-1);
    }
  }, undefined, ctx.subscriptions);

  webviewPanel.webview.html = html;
  return tab;
}

/** Opens a verified source location in editor column 1 after checking workspace trust boundaries. */
export async function openLoc(loc: Loc) {
  if (!trustedRoots().some((r) => isInside(loc.path, r))) {
    return void vscode.window.showWarningMessage(
      `Clear Flow: ${loc.path} is outside the workspace. Add its repository to "clearFlow.extraRoots" (in a trusted workspace) to open it.`,
    );
  }
  if (!isRegularFile(loc.path)) {
    return void vscode.window.showWarningMessage(`Clear Flow: ${loc.path} no longer exists.`);
  }
  const line = Math.max(0, loc.line - 1);
  const range = new vscode.Range(line, 0, line, 0);
  const editor = await vscode.window.showTextDocument(vscode.Uri.file(loc.path), {
    viewColumn: vscode.ViewColumn.One,
    selection: range,
  });
  editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}
