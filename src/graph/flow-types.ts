// flow-types.ts defines data contracts shared across the hook adapter, graph builder, layout engine, extension host, and webview.
// Zero VS Code or Node runtime dependencies.
// Defines the shape of captured AI turns (`TurnLog`), parsed inline UI tokens (`Inline`), graph nodes/edges (`FlowModel`), and language-server symbols (`Decl`, `CodeIntel`).

export type AgentProvider = 'copilot' | 'claude' | 'codex';

/** A single captured question-and-answer turn from an AI coding agent. */
export interface TurnEntry {
  prompt: string;
  cwd: string;
  answer: string;
  timestamp?: number;
}

export interface TurnLog extends TurnEntry {
  /** AI coding agent that produced this turn (`copilot`, `claude`, or `codex`). */
  provider?: AgentProvider;
  /** Canonical session identifier shared across follow-up turns in the same chat session. */
  sessionId?: string;
  /** Earlier turns recovered from the session's `.jsonl` transcript when local log files were pruned past `MAX_LOGS`. */
  history?: TurnEntry[];
}

/** Absolute, forward-slash file path and 1-based line number (1 when a citation targets a file without an explicit line). */
export interface Loc {
  path: string;
  line: number;
}

/** Semantic kind of a graph node: a code declaration or a connected non-code data/doc/config file (`data`). */
export type NodeSymbolKind = 'interface' | 'class' | 'function' | 'method' | 'variable' | 'data';

/** A declaration returned by the language server's document symbol provider. */
export interface Decl {
  name: string;
  start: number;
  end?: number;
  /** True when the declaration is an interface or pure type contract rather than executable runtime code. */
  isType?: boolean;
  /** Semantic kind of the declaration (`interface`, `class`, `function`, `method`, `variable`). */
  symbolKind?: NodeSymbolKind;
}

export type Inline =
  | { kind: 'text' | 'code' | 'bold'; text: string }
  | { kind: 'link'; text: string; loc?: Loc };

export interface Bullet {
  text: Inline[];
  code?: string[];
  /** Citation inside the enclosing declaration's body, with a display label that includes the line prefix. */
  site?: { label: string; loc: Loc };
}

export interface FlowNode {
  id: string;
  title: string;
  loc: Loc;
  /** End line of the declaration when known from document symbols. */
  endLine?: number;
  /** Semantic index into `FlowModel.lanes` (architectural layer / module group). Spatial coordinates live in `LayoutResult`. */
  lane: number;
  /** Semantic index into `FlowModel.stages` (answer section / sub-question). Spatial coordinates live in `LayoutResult`. */
  stage: number;
  /**
   * `resolved`: declaration or connected data/doc file verified in workspace.
   * `site`: cited line outside any known enclosing function.
   * `unresolved`: file or declaration does not exist in source.
   */
  status: 'resolved' | 'site' | 'unresolved';
  /** Semantic kind of the node (`interface`, `class`, `function`, `method`, `variable`, or `data` for connected non-code files). */
  symbolKind?: NodeSymbolKind;
  /** True for a declaration that only exists at type-check time. */
  isType?: boolean;
  step?: string;
  bullets: Bullet[];
  /** Single-caller helpers folded into this card (`A → B → A`). */
  calls: { title: string; loc: Loc; bullets: Bullet[] }[];
}

export type EdgeKind = 'call' | 'path' | 'implements' | 'reference' | 'gap';

export interface FlowEdge {
  id: string;
  from: string;
  to: string;
  /**
   * `call`: direct invocation confirmed by Call Hierarchy (`"calls"`).
   * `path`: indirect invocation through 1–4 uncited workspace helpers (`"calls via ..."`).
   * `implements`: interface or abstract contract resolved to concrete implementation (`"implements"`).
   * `reference`: runtime value or data-file reference inside caller's span (`"instantiates"`, `"uses"`, `"reads"`, `"writes"`, `"registers callback"`).
   * `gap`: unverified consecutive flow step across an unresolvable boundary (unlabeled dotted arrow).
   */
  kind: EdgeKind;
  label?: string;
  /** Source location backing this edge (call site, reference site, or implementation). */
  site?: Loc;
  /** Ordered intermediate helper declarations (`1..4`) when `kind === 'path'`. */
  hops?: CallableDecl[];
}

export interface FlowModel {
  question: string;
  caption: Inline[][];
  lanes: string[];
  stages: { title: string; notes: Inline[][] }[];
  nodes: FlowNode[];
  edges: FlowEdge[];
  callouts: { lead: string; text: Inline[] }[];
  /** Cited non-code files (configs, docs, data, assets) that do not connect to any code node in the flow. */
  notCode: { label: string; loc: Loc }[];
  /** Unlinked code files or symbols mentioned in backticks (e.g. `Starter.ts`, `AppController`) without a `[Symbol](path)` link. */
  unlinkedMentions?: string[];
}

/** A callable or referenceable declaration returned by the language server. */
export interface CallableDecl {
  id: string;
  name: string;
  loc: Loc;
}

/** One outgoing call from a declaration. */
export interface OutgoingCall {
  to: CallableDecl;
  site: Loc;
}

/** A verified source reference location with an optional classified relationship label (e.g. `'instantiates'`, `'uses'`, `'registers callback'`). */
export interface RefSite extends Loc {
  label?: string;
}

/**
 * Pre-fetched language-server code intelligence snapshot consumed synchronously by `resolveEdges`.
 * The extension host gathers LSP facts asynchronously in parallel first so the graph builder stays 100% pure and deterministic.
 */
export interface CodeIntel {
  /** Outgoing calls from declaration `id` (`path#line`). */
  outgoingCalls?(id: string): OutgoingCall[];
  /** Concrete implementations of an interface or abstract declaration `id` (`path#line`). */
  implementations?(id: string): CallableDecl[];
  /** Verified runtime reference locations for declaration `id` (`path#line`). */
  references?(id: string): RefSite[];
}

/** Workspace facts injected into the pure graph builder (live VS Code providers in production; fakes in unit tests). */
export interface Env {
  /** Repository name and repo-relative path, or `undefined` when the path is outside all trusted roots. */
  repoOf(path: string): { repo: string; rel: string } | undefined;
  exists(path: string): boolean;
  /** Document symbols with exact start/end line ranges when provided by an active language server. */
  symbols?(path: string): Decl[] | undefined;
  /** Optional custom architectural layer names by repo and path prefix, e.g. `{ 'my-repo': { 'src/native/': 'Native' } }`. */
  layers?: Record<string, Record<string, string>>;
}
