// Unit tests for the VS Code extension host (src/extension/extension.ts):
// verifies parallel symbol resolution, 3-phase LSP code intelligence, cross-platform Windows/POSIX path normalization,
// session tab grouping across history eviction, bounded disk caching, Mermaid export, and 1-hop AI explain prompts.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => {
  enum SymbolKind {
    File = 0,
    Module = 1,
    Namespace = 2,
    Package = 3,
    Class = 4,
    Method = 5,
    Property = 6,
    Field = 7,
    Constructor = 8,
    Enum = 9,
    Interface = 10,
    Function = 11,
    Variable = 12,
    Constant = 13,
    String = 14,
    Number = 15,
    Boolean = 16,
    Array = 17,
    Object = 18,
    Key = 19,
    Null = 20,
    EnumMember = 21,
    Struct = 22,
    Event = 23,
    Operator = 24,
    TypeParameter = 25,
  }

  class Position {
    line: number;
    character: number;
    constructor(line: number, character: number) {
      this.line = line;
      this.character = character;
    }
  }

  class Range {
    start: Position;
    end: Position;
    constructor(startLine: number, startChar: number, endLine: number, endChar: number) {
      this.start = new Position(startLine, startChar);
      this.end = new Position(endLine, endChar);
    }
  }

  return {
    SymbolKind,
    Position,
    Range,
    isTrusted: true,
    workspaceFolders: [] as { name: string; uri: { fsPath: string } }[],
    configValues: new Map<string, unknown>(),
    commandHandler: vi.fn<(command: string, ...args: unknown[]) => Promise<unknown>>(),
    openTextDocumentHandler: vi.fn<(uri: { fsPath: string }) => Promise<unknown>>(),
    fsPathTransform: (p: string) => p,
  };
});

vi.mock('vscode', () => ({
  SymbolKind: mockState.SymbolKind,
  Position: mockState.Position,
  Range: mockState.Range,
  ViewColumn: { One: 1, Beside: 2 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  TextEditorRevealType: { InCenterIfOutsideViewport: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  ExtensionMode: { Production: 1, Development: 2, Test: 3 },
  Uri: {
    file: (p: string) => ({ fsPath: mockState.fsPathTransform(p) }),
    joinPath: (base: { fsPath: string }, ...parts: string[]) => ({ fsPath: join(base.fsPath, ...parts) }),
  },
  workspace: {
    get isTrusted() {
      return mockState.isTrusted;
    },
    get workspaceFolders() {
      return mockState.workspaceFolders;
    },
    getConfiguration: (section: string) => ({
      get: (key: string, defaultValue?: unknown) => {
        const full = `${section}.${key}`;
        return mockState.configValues.has(full) ? mockState.configValues.get(full) : defaultValue;
      },
      update: vi.fn(),
    }),
    openTextDocument: (uri: { fsPath: string }) => mockState.openTextDocumentHandler(uri),
    onDidChangeWorkspaceFolders: vi.fn(),
    onDidGrantWorkspaceTrust: vi.fn(),
    onDidChangeConfiguration: vi.fn(),
  },
  commands: {
    registerCommand: vi.fn(),
    executeCommand: (cmd: string, ...args: unknown[]) => mockState.commandHandler(cmd, ...args),
  },
  window: {
    showInformationMessage: vi.fn().mockResolvedValue(undefined),
    showWarningMessage: vi.fn().mockResolvedValue(undefined),
    showErrorMessage: vi.fn().mockResolvedValue(undefined),
    showQuickPick: vi.fn().mockResolvedValue(undefined),
    showTextDocument: vi.fn(),
    createWebviewPanel: vi.fn(),
    createStatusBarItem: vi.fn(() => ({ text: '', tooltip: '', command: '', show: vi.fn(), dispose: vi.fn() })),
  },
  env: {
    clipboard: { writeText: vi.fn() },
  },
}));

import * as vscode from 'vscode';
import { buildCardDraft } from '../graph/cards/build-anchor-cards.ts';
import { completeGraph } from '../graph/flow-graph-builder.ts';
import type { TurnLog } from '../graph/flow-types.ts';
import { normalizeFsPath } from '../graph/markdown/markdown-parser.ts';
import { LINK_INSTRUCTION } from '../hooks/read-transcript-turns.ts';
import { installRepoHooks } from './workspace-setup.ts';
import {
  activate,
  classifyReferenceLine,
  countCitedCodeFiles,
  flattenSymbols,
  formatCopyText,
  formatEnabledMessage,
  formatExplainPrompt,
  formatMermaidExport,
  formatRepromptLinksPrompt,
  formatTabTitle,
  formatTurnStamp,
  gatherCodeIntel,
  isInside,
  listTurnLogs,
  pickDefaultLog,
  readActivePendingPrompt,
  readCachedModel,
  resolveRepoOf,
  resolveSessionGroup,
  trustedRoots,
  workspaceEnv,
  writeCachedModel,
} from './extension.ts';

let temp: string;

/** Creates a fake VS Code TextDocument from an array of source lines. */
function makeTextDocument(fsPath: string, lines: string[]) {
  return {
    uri: { fsPath },
    lineCount: lines.length,
    lineAt: (idx: number) => ({ text: lines[idx] ?? '' }),
  };
}

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'clear-flow-ext-'));
  mockState.isTrusted = true;
  mockState.workspaceFolders = [{ name: 'repo', uri: { fsPath: temp } }];
  mockState.configValues.clear();
  mockState.commandHandler.mockReset();
  mockState.openTextDocumentHandler.mockReset();
  mockState.fsPathTransform = (p: string) => p;
});

afterEach(() => {
  rmSync(temp, { recursive: true, force: true });
});

describe('webview message contract', () => {
  it('replays the current graph on ready while captured history stays in Quick Pick', async () => {
    mockState.isTrusted = false;
    const logsDir = join(temp, 'clear-flow', 'logs');
    const file = join(logsDir, '2026-11-29-10-15-00.json');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(file, JSON.stringify({ prompt: 'Explain the entry point', answer: 'Starts here.', cwd: temp }));
    const model = {
      question: 'Explain the entry point', caption: [], lanes: [], stages: [],
      nodes: [], edges: [], callouts: [], notCode: [],
    };
    writeCachedModel(file, join(logsDir, '.cache'), model);
    const postMessage = vi.fn().mockResolvedValue(true);
    const onDidReceiveMessage = vi.fn();
    const onDidDispose = vi.fn();
    const panel = {
      webview: { postMessage, onDidReceiveMessage, asWebviewUri: vi.fn(), cspSource: 'webview:' },
      onDidChangeViewState: vi.fn(),
      onDidDispose,
    };
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValueOnce(panel as unknown as vscode.WebviewPanel);
    const context = {
      storageUri: vscode.Uri.file(temp),
      extensionUri: vscode.Uri.file(temp),
      extensionMode: vscode.ExtensionMode.Test,
      subscriptions: [] as vscode.Disposable[],
    };
    vi.mocked(vscode.commands.registerCommand).mockClear();

    try {
      activate(context as vscode.ExtensionContext);
      const commands = vi.mocked(vscode.commands.registerCommand).mock.calls;
      await commands.find(([name]) => name === 'clearFlow.openFlow')?.[1]();
      const receive = onDidReceiveMessage.mock.calls[0][0];
      postMessage.mockClear();

      await receive({ type: 'ready' });
      expect(postMessage.mock.calls.map(([message]) => message.type)).toEqual(['model', 'loading']);
      expect(postMessage.mock.calls[0][0]).toEqual({ type: 'model', model, activeFile: file, isPreview: false });

      postMessage.mockClear();
      await receive({ type: 'loadTurn', file });
      expect(postMessage).not.toHaveBeenCalled();
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1);

      await commands.find(([name]) => name === 'clearFlow.selectTurn')?.[1]();
      expect(vscode.window.showQuickPick).toHaveBeenCalledWith(
        [expect.objectContaining({ file, label: 'Explain the entry point' })],
        expect.any(Object),
      );
    } finally {
      onDidDispose.mock.calls[0]?.[0]();
      for (const subscription of context.subscriptions) subscription?.dispose();
    }
  });
});

describe('session grouping, tab keys & pending prompts', () => {
  it('shares tabKey across related follow-ups, splits unrelated topics, and preserves tabKey after 100-log eviction', () => {
    const logsDir = join(temp, 'logs');
    mkdirSync(logsDir, { recursive: true });

    const q1: TurnLog = {
      provider: 'copilot',
      sessionId: 'sess-1',
      timestamp: 1000,
      cwd: temp,
      prompt: `How does login work?\n\n${LINK_INSTRUCTION}`,
      answer: 'Starts in [login](src/auth/login.ts).',
    };
    const q2: TurnLog = {
      provider: 'copilot',
      sessionId: 'sess-1',
      timestamp: 2000,
      cwd: temp,
      prompt: 'How is the token checked?',
      answer: 'Calls [verifyToken](src/auth/verify.ts) from [login](src/auth/login.ts).',
    };
    const q3Unrelated: TurnLog = {
      provider: 'copilot',
      sessionId: 'sess-1',
      timestamp: 3000,
      cwd: temp,
      prompt: 'How does PDF billing work?',
      answer: 'Renders in [exportPdf](src/billing/pdf.ts).',
    };

    const f1 = join(logsDir, '0000000000001000-00000000000000000000000000000001.json');
    const f2 = join(logsDir, '0000000000002000-00000000000000000000000000000002.json');
    const f3 = join(logsDir, '0000000000003000-00000000000000000000000000000003.json');
    writeFileSync(f1, JSON.stringify(q1));
    writeFileSync(f2, JSON.stringify(q2));
    writeFileSync(f3, JSON.stringify(q3Unrelated));

    const g1 = resolveSessionGroup(f1);
    const g2 = resolveSessionGroup(f2);
    const g3 = resolveSessionGroup(f3);

    expect(g1.combinedLog.prompt).toBe('How does login work?');
    expect(g1.tabKey).toBe(g2.tabKey);
    expect(g2.combinedLog.prompt).toBe('How does login work? · How is the token checked?');
    expect(g3.tabKey).not.toBe(g2.tabKey);
    expect(g3.combinedLog.prompt).toBe('How does PDF billing work?');

    // Simulate f1 being evicted past 100 logs while recovered in q2.history: tabKey must stay identical!
    rmSync(f1);
    writeFileSync(f2, JSON.stringify({ ...q2, history: [{ prompt: q1.prompt, answer: q1.answer, cwd: q1.cwd, timestamp: q1.timestamp }] }));
    const g2AfterEviction = resolveSessionGroup(f2);
    expect(g2AfterEviction.tabKey).toBe(g1.tabKey);
    expect(g2AfterEviction.combinedLog.prompt).toBe('How does login work? · How is the token checked?');
  });

  it('reads active pending prompts within TTL and ignores stale or evicted files', () => {
    const pendingDir = join(temp, '.pending');
    mkdirSync(pendingDir, { recursive: true });
    const now = 1_700_000_000_000;

    const staleFile = join(pendingDir, '0001699999000000-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.json');
    const activeFile = join(pendingDir, '0001699999950000-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-cccccccccccccccccccccccccccccccc.json');
    const receiptFile = join(pendingDir, '0001699999990000-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-dddddddddddddddddddddddddddddddd.evicted');

    writeFileSync(staleFile, JSON.stringify({ prompt: 'Old abandoned question', cwd: temp, timestamp: now - 10 * 60_000 }));
    writeFileSync(receiptFile, JSON.stringify(temp));
    expect(readActivePendingPrompt(pendingDir, now)).toBeUndefined();

    writeFileSync(activeFile, JSON.stringify({
      prompt: `Explain auth flow\n\n${LINK_INSTRUCTION}`,
      cwd: temp,
      timestamp: now - 10_000,
    }));
    expect(readActivePendingPrompt(pendingDir, now)).toBe('Explain auth flow');
  });

  it('prunes disk model cache to 100 files and validates mtime', () => {
    const logsDir = join(temp, 'logs');
    const cacheDir = join(logsDir, '.cache');
    mkdirSync(logsDir, { recursive: true });

    const dummyModel = {
      question: 'Q',
      caption: [],
      lanes: [''],
      stages: [{ title: '', notes: [] }],
      nodes: [],
      edges: [],
      callouts: [],
      notCode: [],
    };

    let lastLog = '';
    for (let i = 1; i <= 105; i++) {
      const stamp = String(i).padStart(16, '0');
      const logFile = join(logsDir, `${stamp}-00000000000000000000000000000000.json`);
      writeFileSync(logFile, '{}');
      writeCachedModel(logFile, cacheDir, { ...dummyModel, question: `Q${i}` });
      lastLog = logFile;
    }

    const cachedFiles = readdirSync(cacheDir);
    expect(cachedFiles).toHaveLength(100);
    expect(readCachedModel(lastLog, cacheDir)?.question).toBe('Q105');
    expect(listTurnLogs(logsDir)).toHaveLength(105);
  });
});

describe('workspace trust, symbol flattening & parallel workspaceEnv', () => {
  it('enforces trustedRoots and ignores extraRoots when the workspace is untrusted', () => {
    const extraDir = join(temp, '..', 'extra-repo');
    mockState.configValues.set('clearFlow.extraRoots', [extraDir]);

    mockState.isTrusted = true;
    expect(trustedRoots()).toContain(normalizeFsPath(extraDir));
    expect(resolveRepoOf(join(extraDir, 'src/a.ts'), trustedRoots())).toEqual({
      repo: 'extra-repo',
      rel: 'src/a.ts',
    });

    mockState.isTrusted = false;
    expect(trustedRoots()).toEqual([normalizeFsPath(temp)]);
    expect(resolveRepoOf(join(extraDir, 'src/a.ts'), trustedRoots())).toBeUndefined();
    expect(isInside(join(temp, 'src/a.ts'), temp)).toBe(true);
  });

  it('strips parameter signatures, disambiguates collided member names, and supports SymbolInformation', () => {
    const { SymbolKind, Range } = mockState;
    const docSymbols = [
      {
        name: 'Alpha',
        kind: SymbolKind.Class,
        range: new Range(0, 0, 15, 1),
        selectionRange: new Range(0, 6, 0, 11),
        children: [
          {
            name: 'init(const Config&)',
            kind: SymbolKind.Method,
            range: new Range(2, 2, 6, 3),
            selectionRange: new Range(3, 7, 3, 11),
            children: [],
          },
          {
            name: 'uniqueHelper()',
            kind: SymbolKind.Method,
            range: new Range(8, 2, 12, 3),
            selectionRange: new Range(8, 7, 8, 19),
            children: [],
          },
        ],
      },
      {
        name: 'Beta',
        kind: SymbolKind.Class,
        range: new Range(17, 0, 28, 1),
        selectionRange: new Range(17, 6, 17, 10),
        children: [
          {
            name: 'init(int)',
            kind: SymbolKind.Method,
            range: new Range(19, 2, 24, 3),
            selectionRange: new Range(19, 7, 19, 11),
            children: [],
          },
        ],
      },
      {
        name: 'IContract',
        kind: SymbolKind.Interface,
        range: new Range(30, 0, 35, 1),
        selectionRange: new Range(30, 10, 30, 19),
        children: [],
      },
      {
        name: 'flatSymbol',
        kind: SymbolKind.Function,
        location: { uri: { fsPath: '/repo/a.ts' }, range: new Range(40, 0, 45, 1) },
      },
    ];

    const flat = flattenSymbols(docSymbols as never);
    expect(flat.map((d) => [d.name, d.start, d.symbolKind, Boolean(d.isType)])).toEqual([
      ['Alpha', 1, 'class', false],
      ['Alpha.init', 3, 'method', false],
      ['uniqueHelper', 9, 'method', false],
      ['Beta', 18, 'class', false],
      ['Beta.init', 20, 'method', false],
      ['IContract', 31, 'interface', true],
      ['flatSymbol', 41, 'function', false],
    ]);
    // Verify selectionPos uses selectionRange (line 3, char 7) rather than decorator/header start line (line 2).
    expect(flat[1].meta.selectionPos).toEqual(new mockState.Position(3, 7));
  });

  it('does not block on empty barrel files when another cited file returns symbols', async () => {
    const srcDir = join(temp, 'src');
    mkdirSync(srcDir, { recursive: true });
    const barrelFile = join(srcDir, 'index.ts');
    const appFile = join(srcDir, 'app.ts');
    writeFileSync(barrelFile, 'export * from "./app";\n');
    writeFileSync(appFile, 'export function runApp() {}\n');

    let calls = 0;
    mockState.commandHandler.mockImplementation(async (cmd, uri) => {
      if (cmd === 'vscode.executeDocumentSymbolProvider') {
        calls++;
        const path = normalizeFsPath((uri as { fsPath: string }).fsPath);
        if (path.endsWith('/index.ts')) return [];
        return [{
          name: 'runApp',
          kind: mockState.SymbolKind.Function,
          range: new mockState.Range(0, 0, 0, 27),
          selectionRange: new mockState.Range(0, 16, 0, 22),
          children: [],
        }];
      }
      return [];
    });

    const log: TurnLog = {
      cwd: temp,
      prompt: 'How does startup work?',
      answer: 'Re-exported in [index.ts](src/index.ts) and implemented by [runApp](src/app.ts).\n\n```md\n[ignored](src/ignored.ts)\n```',
    };
    expect(countCitedCodeFiles(log, [temp])).toBe(2);

    const { env, symbolMeta } = await workspaceEnv(log, log.prompt, false);
    // Queried each file exactly once without waiting 3.5s on the empty barrel file.
    expect(calls).toBe(2);
    expect(env.symbols?.(normalizeFsPath(appFile))).toMatchObject([{ name: 'runApp', start: 1 }]);
    expect(symbolMeta.get(`${normalizeFsPath(appFile)}#1`)?.selectionPos).toEqual(new mockState.Position(0, 16));
  });
});

describe('3-phase parallel gatherCodeIntel & Windows path normalization', () => {
  it('resolves direct calls, helper paths, implementations, classified references, and data reads across Windows fsPaths', async () => {
    const srcDir = join(temp, 'src');
    mkdirSync(srcDir, { recursive: true });
    const appPath = join(srcDir, 'app.ts');
    const servicePath = join(srcDir, 'service.ts');
    const cfgPath = join(temp, 'config.json');

    const appLines = [
      '@Decorator()',
      'export function startApp() {',
      '  const svc = new AuthService();',
      '  const raw = readFileSync("./config.json", "utf8");',
      '  return bridgeHelper(svc, onReady);',
      '}',
      'export function onReady() {',
      '  return true;',
      '}',
      'function bridgeHelper(s: AuthService, cb: () => boolean) {',
      '  return verifyToken();',
      '}',
    ];
    const serviceLines = [
      'export interface IAuth {',
      '  check(): boolean;',
      '}',
      'export class AuthService implements IAuth {',
      '  check() { return true; }',
      '}',
      'export function verifyToken() {',
      '  return true;',
      '}',
    ];

    writeFileSync(appPath, appLines.join('\n'));
    writeFileSync(servicePath, serviceLines.join('\n'));
    writeFileSync(cfgPath, '{"port": 8080}');

    // Simulate Windows-style backslash fsPaths returned by VS Code's Uri.fsPath.
    mockState.fsPathTransform = (p: string) => p.replace(/\//g, '\\');

    const normApp = normalizeFsPath(appPath);
    const normSvc = normalizeFsPath(servicePath);

    mockState.openTextDocumentHandler.mockImplementation(async (uri) => {
      const p = normalizeFsPath(uri.fsPath);
      if (p === normApp) return makeTextDocument(uri.fsPath, appLines);
      if (p === normSvc) return makeTextDocument(uri.fsPath, serviceLines);
      throw new Error(`Unexpected document: ${p}`);
    });

    mockState.commandHandler.mockImplementation(async (cmd, arg1, arg2) => {
      const { SymbolKind, Range } = mockState;
      if (cmd === 'vscode.executeDocumentSymbolProvider') {
        const p = normalizeFsPath((arg1 as { fsPath: string }).fsPath);
        if (p === normApp) {
          return [
            {
              // Decorator starts on line 0, identifier is on line 1!
              name: 'startApp',
              kind: SymbolKind.Function,
              range: new Range(0, 0, 5, 1),
              selectionRange: new Range(1, 16, 1, 24),
              children: [],
            },
            {
              name: 'onReady',
              kind: SymbolKind.Function,
              range: new Range(6, 0, 8, 1),
              selectionRange: new Range(6, 16, 6, 23),
              children: [],
            },
            {
              name: 'bridgeHelper',
              kind: SymbolKind.Function,
              range: new Range(9, 0, 11, 1),
              selectionRange: new Range(9, 9, 9, 21),
              children: [],
            },
          ];
        }
        if (p === normSvc) {
          return [
            {
              name: 'IAuth',
              kind: SymbolKind.Interface,
              range: new Range(0, 0, 2, 1),
              selectionRange: new Range(0, 17, 0, 22),
              children: [],
            },
            {
              name: 'AuthService',
              kind: SymbolKind.Class,
              range: new Range(3, 0, 5, 1),
              selectionRange: new Range(3, 13, 3, 24),
              children: [],
            },
            {
              name: 'verifyToken',
              kind: SymbolKind.Function,
              range: new Range(6, 0, 8, 1),
              selectionRange: new Range(6, 16, 6, 27),
              children: [],
            },
          ];
        }
      }

      if (cmd === 'vscode.prepareCallHierarchy') {
        const p = normalizeFsPath((arg1 as { fsPath: string }).fsPath);
        const pos = arg2 as { line: number; character: number };
        // startApp's selectionRange is on line 1 (0-based), even though range.start.line is 0!
        if (p === normApp && pos.line === 1) {
          return [{
            name: 'startApp',
            kind: SymbolKind.Function,
            uri: { fsPath: mockState.fsPathTransform(appPath) },
            range: new Range(0, 0, 5, 1),
            selectionRange: new Range(1, 16, 1, 24),
          }];
        }
        if (p === normApp && pos.line === 9) {
          return [{
            name: 'bridgeHelper',
            kind: SymbolKind.Function,
            uri: { fsPath: mockState.fsPathTransform(appPath) },
            range: new Range(9, 0, 11, 1),
            selectionRange: new Range(9, 9, 9, 21),
          }];
        }
        return [];
      }

      if (cmd === 'vscode.provideOutgoingCalls') {
        const item = arg1 as { name: string };
        if (item.name === 'startApp') {
          return [{
            to: {
              name: 'bridgeHelper',
              kind: SymbolKind.Function,
              uri: { fsPath: mockState.fsPathTransform(appPath) },
              range: new Range(9, 0, 11, 1),
              selectionRange: new Range(9, 9, 9, 21),
            },
            fromRanges: [new Range(4, 9, 4, 21)],
          }];
        }
        if (item.name === 'bridgeHelper') {
          return [{
            to: {
              name: 'verifyToken',
              kind: SymbolKind.Function,
              uri: { fsPath: mockState.fsPathTransform(servicePath) },
              range: new Range(6, 0, 8, 1),
              selectionRange: new Range(6, 16, 6, 27),
            },
            fromRanges: [new Range(10, 9, 10, 20)],
          }];
        }
        return [];
      }

      if (cmd === 'vscode.executeImplementationProvider') {
        const p = normalizeFsPath((arg1 as { fsPath: string }).fsPath);
        const pos = arg2 as { line: number };
        if (p === normSvc && pos.line === 0) {
          return [{
            uri: { fsPath: mockState.fsPathTransform(servicePath) },
            range: new Range(3, 13, 3, 24),
          }];
        }
        return [];
      }

      if (cmd === 'vscode.executeDefinitionProvider') {
        const p = normalizeFsPath((arg1 as { fsPath: string }).fsPath);
        const pos = arg2 as { line: number };
        // Line 2 in app.ts: `new AuthService()`
        if (p === normApp && pos.line === 2) {
          return [{
            uri: { fsPath: mockState.fsPathTransform(servicePath) },
            range: new Range(3, 13, 3, 24),
          }];
        }
        // Line 4 in app.ts: `return bridgeHelper(svc, onReady);`
        if (p === normApp && pos.line === 4) {
          return [{
            uri: { fsPath: mockState.fsPathTransform(appPath) },
            range: new Range(6, 16, 6, 23),
          }];
        }
        return [];
      }

      return [];
    });

    const log: TurnLog = {
      cwd: temp,
      prompt: 'How does startApp authenticate?',
      answer: [
        '- [startApp](src/app.ts) initializes the flow.',
        '- [IAuth](src/service.ts) defines the contract.',
        '- [AuthService](src/service.ts) provides auth.',
        '- [verifyToken](src/service.ts) checks the token.',
        '- [onReady](src/app.ts) is registered.',
        '',
        'Also cites [config.json](config.json).',
      ].join('\n'),
    };

    const { env, symbolMeta } = await workspaceEnv(log, log.prompt, false);
    const draft = buildCardDraft(log, env);
    // Before gatherCodeIntel, config.json is not connected in prose so it sits in notCode.
    expect(draft.model.notCode).toHaveLength(1);

    const intel = await gatherCodeIntel(draft, env, symbolMeta);
    const model = completeGraph(draft, env, intel);

    // config.json was promoted because startApp's body reads "./config.json"!
    expect(model.notCode).toEqual([]);
    expect(model.nodes.find((n) => n.symbolKind === 'data')?.title).toBe('config.json');

    const edgeSummary = model.edges.map((e) => ({
      from: model.nodes.find((n) => n.id === e.from)?.title,
      to: model.nodes.find((n) => n.id === e.to)?.title,
      kind: e.kind,
      label: e.label,
    }));

    expect(edgeSummary).toEqual(expect.arrayContaining([
      { from: 'startApp', to: 'verifyToken', kind: 'path', label: 'calls via bridgeHelper()' },
      { from: 'IAuth', to: 'AuthService', kind: 'implements', label: 'implements' },
      { from: 'startApp', to: 'AuthService', kind: 'reference', label: 'instantiates' },
      { from: 'startApp', to: 'onReady', kind: 'reference', label: 'registers callback' },
      { from: 'startApp', to: 'config.json', kind: 'reference', label: 'reads' },
    ]));
  });

  it('classifies reference lines accurately', () => {
    expect(classifyReferenceLine('const a = new AuthService()', 'AuthService', 14, 'class')).toBe('instantiates');
    expect(classifyReferenceLine('class B implements IApplet {', 'IApplet', 19, 'interface')).toBe('implements');
    expect(classifyReferenceLine('AuthService.create()', 'AuthService', 0, 'class')).toBe('uses');
    expect(classifyReferenceLine('helper(x)', 'helper', 0, 'function')).toBe('calls');
    expect(classifyReferenceLine('register(onReady)', 'onReady', 9, 'function')).toBe('registers callback');
    expect(classifyReferenceLine('return DEFAULT_CONFIG;', 'DEFAULT_CONFIG', 7, 'variable')).toBe('uses');
  });

  it('builds a connected graph for Claude-style bold sections, file links, directory + inline filename links, and C++ fallback symbols', async () => {
    const webDir = join(temp, 'src/web');
    const ctrlDir = join(temp, 'src/web/controllers');
    const nativeDir = join(temp, 'src/native');
    mkdirSync(ctrlDir, { recursive: true });
    mkdirSync(nativeDir, { recursive: true });

    const mainPath = join(webDir, 'main.jsx');
    const appletPath = join(webDir, 'appsUIApplet.js');
    const ctrlPath = join(ctrlDir, 'appsLoadController.jsx');
    const headerPath = join(nativeDir, 'ProductsAppBLManager.h');

    const mainLines = [
      'export function initialize() {',
      '  AppsUIApplet.init();',
      '  AppsLoadController.init();',
      '}',
    ];
    const appletLines = [
      'export class AppsUIApplet {',
      '  static init() {',
      '    AppsLoadController.start();',
      '  }',
      '  addMessageListener() {}',
      '}',
    ];
    const ctrlLines = [
      'export class AppsLoadController {',
      '  static init() {}',
      '  static start() {}',
      '}',
    ];
    const headerLines = [
      '#pragma once',
      'class ProductsAppBLManager : public ProcessMessageManager {',
      '  void initialize();',
      '};',
    ];

    writeFileSync(mainPath, mainLines.join('\n'));
    writeFileSync(appletPath, appletLines.join('\n'));
    writeFileSync(ctrlPath, ctrlLines.join('\n'));
    writeFileSync(headerPath, headerLines.join('\n'));

    mockState.openTextDocumentHandler.mockImplementation(async (uri) => {
      const p = normalizeFsPath(uri.fsPath);
      if (p === normalizeFsPath(mainPath)) return makeTextDocument(uri.fsPath, mainLines);
      if (p === normalizeFsPath(appletPath)) return makeTextDocument(uri.fsPath, appletLines);
      if (p === normalizeFsPath(ctrlPath)) return makeTextDocument(uri.fsPath, ctrlLines);
      if (p === normalizeFsPath(headerPath)) return makeTextDocument(uri.fsPath, headerLines);
      throw new Error(`Unexpected doc: ${p}`);
    });
    // Simulate no language server active so fallback symbol extraction & unique-name reference verification run.
    mockState.commandHandler.mockResolvedValue([]);

    const log: TurnLog = {
      cwd: temp,
      provider: 'claude',
      prompt: 'explain how does apps workflow work in ccd-app',
      answer: [
        '**1. Bootstrap**',
        '- [src/web/main.jsx](src/web/main.jsx) is the entry point.',
        '',
        '**2. Message plane**',
        '- [appsUIApplet.js](src/web/appsUIApplet.js) is an `AppsUIApplet` that receives native messages via `addMessageListener`.',
        '',
        '**3. Web workflow logic**',
        '- [controllers/](src/web/controllers/) owns the workflows. `appsLoadController.jsx` is the lifecycle hub.',
        '',
        '**4. Native business logic**',
        '- [ProductsAppBLManager](src/native/ProductsAppBLManager.h) is the singleton hub.',
      ].join('\n'),
    };

    const { env, symbolMeta } = await workspaceEnv(log, log.prompt, false);
    const draft = buildCardDraft(log, env);
    const intel = await gatherCodeIntel(draft, env, symbolMeta);
    const model = completeGraph(draft, env, intel);

    expect(model.nodes.map((n) => [n.title, n.status, n.loc.line])).toEqual([
      ['src/web/main.jsx', 'site', 1],
      ['AppsUIApplet', 'resolved', 1],
      ['AppsLoadController', 'resolved', 1],
      ['ProductsAppBLManager', 'resolved', 2],
    ]);
    // Directories (controllers/) are never placed in notCode.
    expect(model.notCode).toEqual([]);
    // Both verified code links and narrative stage transitions are present!
    expect(model.edges.length).toBeGreaterThanOrEqual(3);
    expect(model.edges.some((e) => e.kind === 'reference')).toBe(true);
  });

  it('detects unlinked backticked code files/symbols, bridges empty intermediate numbered stages, and formats a targeted reprompt', async () => {
    const homeDir = join(temp, 'apps/adobe-home-web');
    const homeScripts = join(temp, 'apps/adobe-home-web/scripts');
    const docsDir = join(temp, 'docs');

    for (const d of [homeDir, homeScripts, docsDir]) {
      mkdirSync(d, { recursive: true });
    }

    const appletCfgPath = join(homeDir, 'appletConfig.json');
    const jenkinsPath = join(homeDir, 'pr-check-pipeline.Jenkinsfile');
    const genMetaPath = join(homeScripts, 'generate-build-metadata.sh');
    const codeFlowDoc = join(docsDir, 'code-flow.md');

    const jenkinsLines = ["pipeline { stages { stage('PR') {} } }"];
    const genMetaLines = ['#!/bin/sh', 'echo "{}" > build.json'];

    writeFileSync(appletCfgPath, '{}');
    writeFileSync(jenkinsPath, jenkinsLines.join('\n'));
    writeFileSync(genMetaPath, genMetaLines.join('\n'));
    writeFileSync(codeFlowDoc, '# Code flow');

    const docMap = new Map<string, string[]>([
      [normalizeFsPath(jenkinsPath), jenkinsLines],
      [normalizeFsPath(genMetaPath), genMetaLines],
    ]);

    mockState.openTextDocumentHandler.mockImplementation(async (uri) => {
      const p = normalizeFsPath(uri.fsPath);
      const lines = docMap.get(p);
      if (lines) return makeTextDocument(uri.fsPath, lines);
      throw new Error(`Unexpected doc: ${p}`);
    });
    mockState.commandHandler.mockResolvedValue([]);

    const log: TurnLog = {
      cwd: temp,
      provider: 'claude',
      prompt: 'how apps workflow work here. Please focus on apps and not apps-v2 as its not yet in prod,',
      answer: [
        '`apps/` has three web apps: `adobe-home-web`, `post-purchase-web` and `product-workflow-web`.',
        '',
        '**1. Local development**',
        '- Install with `pnpm install`, then run `pnpm run dev:web` from the root.',
        '',
        '**2. Code structure inside an app**',
        "- Each app is an entry point. [apps/adobe-home-web/src](apps/adobe-home-web/src) and the `Starter.ts` files in each app's `src/` build the provider list and hand it to `AppController`.",
        '- `ProductWorkflowWebApplets.ts` and `PostPurchaseApplets.ts` export the applets each app loads. The applets live in `applets/`, and `adobe-home-web` loads them from [apps/adobe-home-web/appletConfig.json](apps/adobe-home-web/appletConfig.json).',
        '- The boot order is in [docs/code-flow.md](docs/code-flow.md): the app provides applets and core providers, `AppController` creates the `ProviderManager` and initializes providers, then applets, then `AppUIContainer` renders the routed UI.',
        '',
        '**3. CI on every PR (CircleCI, `.circleci/config.yml`)**',
        '- There is also a Jenkins PR-check pipeline in [apps/adobe-home-web/pr-check-pipeline.Jenkinsfile](apps/adobe-home-web/pr-check-pipeline.Jenkinsfile).',
        '',
        '**4. CI on `main`**',
        '- `ci-main` re-runs lint, ts-check, tests and Sonar.',
        '',
        '**5. Build**',
        '- [apps/adobe-home-web/scripts/generate-build-metadata.sh](apps/adobe-home-web/scripts/generate-build-metadata.sh) writes `build.json` for deployment tracking.',
      ].join('\n'),
    };

    const { env, symbolMeta } = await workspaceEnv(log, log.prompt, false);
    const draft = buildCardDraft(log, env);
    const intel = await gatherCodeIntel(draft, env, symbolMeta);
    const model = completeGraph(draft, env, intel);

    // Bridges Stage 3 -> Stage 5 across empty Stage 4
    expect(model.edges.some((e) => e.from.includes('pr-check-pipeline.Jenkinsfile') && e.to.includes('generate-build-metadata.sh'))).toBe(true);

    // Flags unlinked code files and PascalCase classes mentioned in backticks without guessing files
    expect(model.unlinkedMentions).toEqual(expect.arrayContaining([
      'Starter.ts',
      'AppController',
      'ProductWorkflowWebApplets.ts',
      'PostPurchaseApplets.ts',
      'ProviderManager',
      'AppUIContainer',
    ]));

    const reprompt = formatRepromptLinksPrompt();
    expect(reprompt).toBe(
      'Please rewrite your previous answer with clickable Markdown file citations.',
    );
  });
});

describe('Mermaid export, copy text & 1-hop context-curated AI explain prompt', () => {
  it('formats Mermaid flowcharts, copy summaries, tab titles, stamps, and 1-hop explain prompts', () => {
    const nodeA = {
      id: `${normalizeFsPath(temp)}/src/a.ts#10`,
      title: 'startApp',
      loc: { path: `${normalizeFsPath(temp)}/src/a.ts`, line: 10 },
      endLine: 25,
      lane: 0,
      stage: 0,
      status: 'resolved' as const,
      symbolKind: 'function' as const,
      step: '1',
      bullets: [{
        text: [{ kind: 'text' as const, text: 'Bootstraps ' }, { kind: 'code' as const, text: 'AuthService' }],
        site: { label: 'line 14 · a.ts:14–16', loc: { path: `${normalizeFsPath(temp)}/src/a.ts`, line: 14 } },
      }],
      calls: [{ title: 'initHelper', loc: { path: `${normalizeFsPath(temp)}/src/a.ts`, line: 30 }, bullets: [] }],
    };
    const nodeB = {
      id: `${normalizeFsPath(temp)}/src/b.ts#5`,
      title: 'AuthService',
      loc: { path: `${normalizeFsPath(temp)}/src/b.ts`, line: 5 },
      endLine: 40,
      lane: 0,
      stage: 0,
      status: 'resolved' as const,
      symbolKind: 'class' as const,
      step: '2',
      bullets: [],
      calls: [],
    };
    const model = {
      question: 'How does startup work?',
      caption: [],
      lanes: ['JS/TS'],
      stages: [{ title: '', notes: [] }],
      nodes: [nodeA, nodeB],
      edges: [
        {
          id: `${nodeA.id}->${nodeB.id}`,
          from: nodeA.id,
          to: nodeB.id,
          kind: 'reference' as const,
          label: 'instantiates',
          site: { path: nodeA.loc.path, line: 14 },
        },
      ],
      callouts: [],
      notCode: [],
    };

    const mermaid = formatMermaidExport(model);
    expect(mermaid).toContain('flowchart LR');
    expect(mermaid).toContain('N1["1. startApp [function] (a.ts:10)"]');
    expect(mermaid).toContain('N2["2. AuthService [class] (b.ts:5)"]');
    expect(mermaid).toContain('N1 -->|"instantiates"| N2');

    const explainNode = formatExplainPrompt({ kind: 'node', node: nodeA }, model);
    expect(explainNode).toContain('Explain [startApp](src/a.ts) (lines 10–25) in detail.');
    expect(explainNode).toContain('Original question: "How does startup work?"');
    expect(explainNode).toContain('- Bootstraps `AuthService`');
    expect(explainNode).toContain('Outgoing connections: AuthService (instantiates)');

    const explainEdge = formatExplainPrompt({
      kind: 'edge',
      from: nodeA,
      to: nodeB,
      label: 'instantiates',
      site: { path: nodeA.loc.path, line: 14 },
    }, model);
    expect(explainEdge).toContain('Explain how [startApp](src/a.ts) connects to [AuthService](src/b.ts) (instantiates) at `src/a.ts:14`');

    const copiedCard = formatCopyText({ type: 'copy', kind: 'card', node: nodeA }, model);
    expect(copiedCard).toContain('### startApp (`src/a.ts:10`)');
    expect(copiedCard.split('\n')).toContain('- line 14 · a.ts:14–16 — Bootstraps `AuthService`');
    expect(copiedCard).toContain('- Calls `initHelper` (`src/a.ts:30`)');

    expect(formatTabTitle('Q1: How does applet initialization work in detail?')).toBe('Graph: How does applet initializati…');
    expect(formatTurnStamp('/logs/0001764393600000-abcdef.json', { provider: 'claude', timestamp: 1764393600000 }))
      .toMatch(/^Claude Code · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it('isolates completed logs and pending prompts per provider while keeping common lookup global', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-provider-'));
    const pendingDir = join(dir, '.pending');
    mkdirSync(pendingDir, { recursive: true });
    try {
      const copilotLog = join(dir, '0001764393600001-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json');
      const codexLog = join(dir, '0001764393600002-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.json');
      writeFileSync(copilotLog, JSON.stringify({ prompt: 'Copilot Q', answer: 'A', provider: 'copilot' }));
      writeFileSync(codexLog, JSON.stringify({ prompt: 'Codex Q', answer: 'B', provider: 'codex' }));

      const ctx = { extensionMode: vscode.ExtensionMode.Production, extensionPath: dir } as unknown as vscode.ExtensionContext;
      expect(pickDefaultLog(ctx, dir)).toBe(codexLog);
      expect(pickDefaultLog(ctx, dir, 'copilot')).toBe(copilotLog);
      expect(pickDefaultLog(ctx, dir, 'codex')).toBe(codexLog);
      expect(pickDefaultLog(ctx, dir, 'claude')).toBeUndefined();

      const now = 1_764_393_600_000;
      const pendingFile = join(
        pendingDir,
        '0001764393600000-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.json',
      );
      writeFileSync(pendingFile, JSON.stringify({ prompt: 'In progress in Copilot', timestamp: now - 1000, provider: 'copilot' }));

      expect(readActivePendingPrompt(pendingDir, now)).toBe('In progress in Copilot');
      expect(readActivePendingPrompt(pendingDir, now, 'copilot')).toBe('In progress in Copilot');
      expect(readActivePendingPrompt(pendingDir, now, 'claude')).toBeUndefined();
      expect(readActivePendingPrompt(pendingDir, now, 'codex')).toBeUndefined();

      // Once a newer turn for the same provider completes in logsDir, the older pending ticket is cleaned up.
      writeFileSync(copilotLog, JSON.stringify({ prompt: 'Copilot Q', answer: 'A', provider: 'copilot', timestamp: now }));
      expect(readActivePendingPrompt(pendingDir, now, 'copilot', dir)).toBeUndefined();
      expect(readdirSync(pendingDir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('opens the Clear Flow window with the next step for an agent instead of an empty QuickPick', async () => {
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['-C', temp, 'init', '--quiet']);
    const storage = mkdtempSync(join(tmpdir(), 'clear-flow-storage-'));
    const logsDir = join(storage, 'clear-flow', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, '0001764393600000-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json'),
      JSON.stringify({ prompt: 'Copilot Q', answer: 'Answer', cwd: temp, provider: 'copilot' }),
    );

    const postMessage = vi.fn().mockResolvedValue(true);
    const onDidDispose = vi.fn();
    const panel = {
      reveal: vi.fn(),
      dispose: vi.fn(),
      webview: { postMessage, onDidReceiveMessage: vi.fn(), asWebviewUri: vi.fn(), cspSource: 'webview:' },
      onDidChangeViewState: vi.fn(),
      onDidDispose,
    };
    vi.mocked(vscode.window.createWebviewPanel).mockReturnValue(panel as unknown as vscode.WebviewPanel);
    vi.mocked(vscode.window.showQuickPick).mockClear();
    const context = {
      storageUri: vscode.Uri.file(storage),
      extensionUri: vscode.Uri.file(temp),
      extensionMode: vscode.ExtensionMode.Test,
      asAbsolutePath: (rel: string) => join(temp, rel),
      workspaceState: { get: vi.fn(), update: vi.fn() },
      subscriptions: [] as vscode.Disposable[],
    };
    vi.mocked(vscode.commands.registerCommand).mockClear();
    mkdirSync(join(temp, 'dist'), { recursive: true });
    writeFileSync(join(temp, 'dist', 'hook-capture.cjs'), '// hook v2');

    try {
      activate(context as unknown as vscode.ExtensionContext);
      // Hooks run a stable copy of the script, so updating Clear Flow never changes a hook command Codex approved.
      expect(readFileSync(join(storage, 'clear-flow', 'hook-capture.cjs'), 'utf8')).toBe('// hook v2');
      const openCodex = vi.mocked(vscode.commands.registerCommand).mock.calls
        .find(([name]) => name === 'clearFlow.openCodexFlow')?.[1];

      await openCodex!();
      expect(vscode.window.showQuickPick).not.toHaveBeenCalled();
      expect(postMessage).toHaveBeenLastCalledWith({
        type: 'empty', state: { reason: 'hooks-off', agent: 'Codex', steps: [], otherFlows: 1 },
      });

      // With hooks installed, the window walks the user through Codex's one-time hook approval.
      await installRepoHooks({
        repoRoot: temp, logDir: logsDir, scriptPath: join(storage, 'clear-flow', 'hook-capture.cjs'), providers: ['codex'], trusted: true,
      });
      await openCodex!();
      const { state } = postMessage.mock.calls.at(-1)![0];
      expect(state).toMatchObject({ reason: 'idle', agent: 'Codex', otherFlows: 1 });
      expect(state.steps.join(' ')).toContain('`/hooks`');
    } finally {
      onDidDispose.mock.calls[0]?.[0]();
      for (const subscription of context.subscriptions) subscription?.dispose();
      rmSync(storage, { recursive: true, force: true });
    }
  });
});

describe('formatEnabledMessage', () => {
  it('includes guidance for Copilot, Claude Code, and Codex when all are enabled', () => {
    expect(formatEnabledMessage('nest', ['copilot', 'claude', 'codex'])).toBe(
      'Clear Flow is enabled in "nest". Copilot is ready in Agent mode. Start a new Claude Code chat so it loads the hooks. Codex needs a one-time hook approval.',
    );
  });

  it('includes only the enabled agents and falls back when none are listed', () => {
    expect(formatEnabledMessage('nest', ['copilot'])).toBe(
      'Clear Flow is enabled in "nest". Copilot is ready in Agent mode.',
    );
    expect(formatEnabledMessage('nest', ['claude', 'codex'])).toBe(
      'Clear Flow is enabled in "nest". Start a new Claude Code chat so it loads the hooks. Codex needs a one-time hook approval.',
    );
    expect(formatEnabledMessage('nest', [])).toBe(
      'Clear Flow is enabled in "nest". Ask your agent a code question.',
    );
  });
});
