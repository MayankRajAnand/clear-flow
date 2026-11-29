/**
 * flow-canvas.tsx is the React Flow webview entry point that renders an LSP-verified FlowModel.
 * It uses `../graph/flow-types.ts` for graph data contracts, `../graph/layout/horizontal-layout.ts`
 * to compute collision-free horizontal DAG coordinates and orthogonal edge routes, `./messages.ts`
 * to exchange typed messages with `../extension/extension.ts`, and `./flow-canvas.css` for VS Code theming.
 * It provides semantic symbol cards, hover/walkthrough spotlighting, context menus, Mermaid copy,
 * and a step-by-step guided walkthrough with viewport framing.
 */
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  BaseEdge, Controls, EdgeLabelRenderer, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, useReactFlow,
  type Edge, type EdgeProps, type Node, type NodeChangeset, type NodeProps, type Viewport,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import './flow-canvas.css';
import { CARD_WIDTH, layoutHorizontal, type Route } from '../graph/layout/horizontal-layout.ts';
import type { Bullet, FlowEdge, FlowModel, FlowNode, Inline, Loc } from '../graph/flow-types.ts';

import { walkthroughViewport } from './walkthrough-viewport.ts';
import type { EmptyStateInfo, ExplainTarget, HostMessage, LoadingStatus, WebviewMessage } from './messages.ts';

declare function acquireVsCodeApi(): { postMessage(msg: WebviewMessage): void };
const vscode = acquireVsCodeApi();
const open = (loc: Loc) => vscode.postMessage({ type: 'open', loc });

interface Chapter {
  chapterNum: number;
  title: string;
  notes: Inline[][];
  nodeIds: string[];
  firstStepIdx: number;
}

/** One atomic step in the guided walkthrough: focuses a single target node and its primary incoming edge (when one exists). */
interface WalkthroughStep {
  stepNumber: number;
  node: FlowNode;
  edge?: FlowEdge;
  fromNode?: FlowNode;
  chapterNum?: number;
  chapterTitle?: string;
  fromChapterNum?: number;
  fromChapterTitle?: string;
  isNewChapter: boolean;
  chapterNotes: Inline[][];
}

interface NodeChapterMeta {
  chapterNum: number;
  title: string;
  isFirstInChapter: boolean;
  firstStepIdx: number;
}

interface BridgeEdgeMeta {
  fromChapterNum: number;
  toChapterNum: number;
  toTitle: string;
}

interface MenuState {
  x: number;
  y: number;
  target: ExplainTarget;
  trigger: HTMLElement | null;
}

interface InteractionState {
  openMenu: (e: React.MouseEvent, target: ExplainTarget) => void;
  onHoverNode: (id: string | undefined) => void;
  onHoverEdge: (id: string | undefined) => void;
  onMeasureEdge: (id: string, width: number, height: number) => void;
  onSelectStep: (stepIdx: number) => void;
  isPreview: boolean;
  hasFocus: boolean;
  primaryNodes: Set<string>;
  highlightedNodes: Set<string>;
  highlightedEdges: Set<string>;
  activeEdgeId?: string;
  laneNames: string[];
  orderMap: Map<string, number>;
  edgeStepMap: Map<string, number>;
  nodeChapterMap: Map<string, NodeChapterMeta>;
  bridgeEdgeMap: Map<string, BridgeEdgeMeta>;
  entryNodes: Set<string>;
}

const InteractionCtx = createContext<InteractionState>({
  openMenu: () => {},
  onHoverNode: () => {},
  onHoverEdge: () => {},
  onMeasureEdge: () => {},
  onSelectStep: () => {},
  isPreview: false,
  hasFocus: false,
  primaryNodes: new Set(),
  highlightedNodes: new Set(),
  highlightedEdges: new Set(),
  laneNames: [],
  orderMap: new Map(),
  edgeStepMap: new Map(),
  nodeChapterMap: new Map(),
  bridgeEdgeMap: new Map(),
  entryNodes: new Set(),
});

// ---------------------------------------------------------------- helpers

/** Shortens path-like card titles (`apps/web/src/AHApplets.ts` → `AHApplets.ts`) while keeping qualified symbol names intact. */
function cleanCardTitle(raw: string): string {
  if (raw.includes('/') && !raw.includes('::') && !raw.includes('(')) {
    return raw.split('/').pop() || raw;
  }
  return raw;
}

/** Removes leading step, question, or numbering prefixes (e.g. `1.`, `Step 2:`, `Q1:`) from stage titles. */
function cleanChapterTitle(raw: string, fallbackIndex: number): string {
  const stripped = raw
    .replace(/^(?:(?:step|part|q|ans(?:wer)?)\s*\d+\s*[:.—–-]?\s*|\d+[.)]\s*)/i, '')
    .trim();
  return stripped || `Part ${fallbackIndex + 1}`;
}

/** Formats a compact `file:line` subtitle, keeping parent folders when the title is a path or the filename is generic (`main`/`index`). */
const fileSubtitle = (n: FlowNode) => {
  const pathParts = n.loc.path.split('/');
  const fileName = pathParts.pop() ?? n.loc.path;
  const base = `${fileName}:${n.loc.line}`;
  if (n.title.includes('/')) {
    const parts = n.title.split('/');
    if (parts.length > 1) return `${parts.slice(-3, -1).join('/')}/${base}`;
  }
  if (/^(?:main|index)\./i.test(fileName) && pathParts.length > 0) {
    return `${pathParts.slice(-2).join('/')}/${base}`;
  }
  return base;
};

/** Lets long qualified names wrap at `::` and `.` before breaking inside a word. */
const breakable = (name: string) => name.split(/(?<=::|\.)/).flatMap((part, i) => (i ? [<wbr key={i} />, part] : [part]));

// ---------------------------------------------------------------- text & links

/** Renders parsed inline Markdown tokens (plain text, code spans, bold text, and clickable source links). */
function Text({ items }: { items: Inline[] }) {
  return (
    <>
      {items.map((x, i) => {
        if (x.kind === 'code') return <code key={i}>{x.text}</code>;
        if (x.kind === 'bold') return <strong key={i}>{x.text}</strong>;
        if (x.kind === 'link') return x.loc ? <SourceLink key={i} loc={x.loc}>{x.text}</SourceLink> : <span key={i}>{x.text}</span>;
        return <span key={i}>{x.text}</span>;
      })}
    </>
  );
}

/** Clickable link that asks the extension host to jump directly to a file and line in VS Code. */
function SourceLink({ loc, className, children }: { loc: Loc; className?: string; children: React.ReactNode }) {
  return (
    <a
      href="#"
      className={`nodrag nopan ${className ?? ''}`.trim()}
      title={`Click to open ${loc.path}:${loc.line}`}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        open(loc);
      }}
    >
      {children}
    </a>
  );
}

/** Renders one explanation bullet on a card, including any linked call-site line or code snippet. */
function BulletItem({ b }: { b: Bullet }) {
  return (
    <li className={b.site ? 'site' : undefined}>
      {b.site && <SourceLink loc={b.site.loc} className="site-link">line {b.site.loc.line} · {b.site.label}</SourceLink>}
      {b.site && b.text.length > 0 && ' — '}
      <Text items={b.text} />
      {b.code?.map((c, i) => <pre key={i}>{c}</pre>)}
    </li>
  );
}

/** Small clipboard/checkmark SVG icon used on copy buttons. */
function CopyIcon({ done }: { done: boolean }) {
  if (done) {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
      <path d="M10.5 5.5V3.5C10.5 2.95 10.05 2.5 9.5 2.5H3.5C2.95 2.5 2.5 2.95 2.5 3.5V9.5C2.5 10.05 2.95 10.5 3.5 10.5H5.5" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
}

// ---------------------------------------------------------------- loader

const LOADER_STEPS = [
  'AI response',
  'Symbol resolution',
  'Call & reference trace',
  'Flow layout',
];

/** Full-screen progress view shown while an AI answer is being captured or verified with LSP. */
function GraphLoader({ status }: { status: LoadingStatus }) {
  const pct = Math.min(96, Math.max(15, Math.round((status.step / status.totalSteps) * 100)));
  return (
    <div className="loader-wrap" role="status" aria-live="polite">
      <div className="loader-card">
        <div className="loader-graphic" aria-hidden="true">
          <span className="pulse-node n1" />
          <span className="pulse-line l1" />
          <span className="pulse-node n2" />
          <span className="pulse-line l2" />
          <span className="pulse-node n3" />
        </div>
        <h2 className="loader-title">{status.title || 'Building Code Graph…'}</h2>
        <p className="loader-detail">{status.detail || 'Analyzing repository symbols and call hierarchy…'}</p>
        {status.question && <p className="loader-question">“{status.question}”</p>}
        <div className="loader-bar-track">
          <div className="loader-bar-fill" style={{ width: `${pct}%` }} />
        </div>
        <div className="loader-steps">
          {LOADER_STEPS.map((label, idx) => {
            const stepNum = idx + 1;
            const cls = stepNum < status.step ? 'done' : stepNum === status.step ? 'active' : 'pending';
            return (
              <span key={label} className={`loader-step ${cls}`}>
                <i className="step-dot" />
                {label}
              </span>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- nodes

type CardData = { node: FlowNode };
type AnyNode = Node<CardData, 'card'>;

const VISIBLE_BULLETS = 2;

const KIND_LABELS: Record<NonNullable<FlowNode['symbolKind']>, string> = {
  interface: 'interface',
  class: 'class',
  function: 'fn',
  method: 'method',
  variable: 'const',
  data: 'data',
};

/** Custom React Flow node rendering one source-linked declaration card with badges, bullets, and actions. */
function Card({ data }: NodeProps<Node<CardData, 'card'>>) {
  const { node: n } = data;
  const ctx = useContext(InteractionCtx);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const isPrimary = ctx.primaryNodes.has(n.id);
  const isHighlighted = !ctx.hasFocus || ctx.highlightedNodes.has(n.id);

  // Never change card DOM height on hover/focus (`isPrimary`), as height changes trigger layout recalculation
  // which shifts card Y positions under the stationary cursor and causes an onMouseEnter/onMouseLeave flicker loop!
  const shown = expanded ? n.bullets : n.bullets.slice(0, VISIBLE_BULLETS);
  const hiddenCount = Math.max(0, n.bullets.length - VISIBLE_BULLETS);
  const laneLabel = ctx.laneNames[n.lane] ?? '';
  const seqNum = ctx.orderMap.get(n.id);
  const isEntry = ctx.entryNodes.has(n.id);
  const chapMeta = ctx.nodeChapterMap.get(n.id);
  const kindLabel = n.symbolKind ? KIND_LABELS[n.symbolKind] : undefined;

  const onCopyClick = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    vscode.postMessage({ type: 'copy', kind: 'card', node: n });
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  const onCardContext = (e: React.MouseEvent) => {
    const selectedText = window.getSelection()?.toString().trim() || undefined;
    ctx.openMenu(e, { kind: 'node', node: n, selectedText });
  };

  const focusClass = !isHighlighted ? 'card-dimmed' : isPrimary ? 'card-focused' : '';
  const kindClass = n.symbolKind === 'interface' ? 'card-contract' : '';

  return (
    <div
      className={`card nopan nodrag lane-${n.lane % 6} ${focusClass} ${kindClass} ${chapMeta?.isFirstInChapter ? 'card-chapter-start' : ''}`.trim()}
      style={{ width: CARD_WIDTH }}
      onContextMenu={onCardContext}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      {chapMeta?.isFirstInChapter && (
        <button
          type="button"
          disabled={ctx.isPreview}
          className="card-topic-ribbon nodrag nopan"
          title={`${chapMeta.title} — Click to walk through from Step ${chapMeta.firstStepIdx + 1}`}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            ctx.onSelectStep(chapMeta.firstStepIdx);
          }}
        >
          <span className="topic-title">{chapMeta.title}</span>
        </button>
      )}
      <div className="card-top-actions nodrag nopan">
        <button
          type="button"
          className={`card-icon-btn ${copied ? 'copied' : ''}`}
          title={copied ? 'Copied!' : 'Copy card summary'}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={onCopyClick}
        >
          <CopyIcon done={copied} />
        </button>
        <button
          type="button"
          className="card-icon-btn card-more-btn"
          aria-label="Card actions"
          aria-haspopup="dialog"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const selectedText = window.getSelection()?.toString().trim() || undefined;
            ctx.openMenu(e, { kind: 'node', node: n, selectedText });
          }}
        >
          ⋯
        </button>
      </div>
      <div className="card-badges">
        {seqNum !== undefined && (
          <button
            type="button"
            disabled={ctx.isPreview}
            className={`seq-badge nodrag nopan ${isEntry ? 'entry' : ''}`}
            title={`Step ${seqNum}${isEntry ? ' (Entry point)' : ''} — Click to spotlight this step in Walkthrough`}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              ctx.onSelectStep(seqNum - 1);
            }}
          >
            Step {seqNum}
          </button>
        )}
        {kindLabel && <span className={`kind-pill kind-${n.symbolKind}`}>{kindLabel}</span>}
        {laneLabel && <span className="layer-pill">{laneLabel}</span>}
        {n.step && <span className="tag">{n.step}</span>}
      </div>
      <SourceLink loc={n.loc} className="title">{breakable(cleanCardTitle(n.title))}</SourceLink>
      <SourceLink loc={n.loc} className="file">{fileSubtitle(n)}</SourceLink>
      {n.status === 'unresolved' && <span className="badge error" title="The answer cites this, but the file or function is not in the source.">Unresolved reference</span>}
      {shown.length > 0 && <ul className="card-bullets">{shown.map((b, i) => <BulletItem key={i} b={b} />)}</ul>}
      {n.bullets.length > VISIBLE_BULLETS && (
        <button
          type="button"
          className="more nodrag nopan"
          onMouseDown={(e) => e.stopPropagation()}
          aria-expanded={expanded}
          onClick={(e) => { e.stopPropagation(); setExpanded((value) => !value); }}
        >
          {expanded ? 'Show less ▴' : `+${hiddenCount} more ▾`}
        </button>
      )}
      {n.calls.map((c, i) => (
        <div
          className="calls"
          key={i}
          onContextMenu={(e) => {
            e.stopPropagation();
            ctx.openMenu(e, { kind: 'call', parent: n, call: c });
          }}
        >
          Calls <SourceLink loc={c.loc}>{c.title}</SourceLink>
          {c.bullets.length > 0 && <ul className="card-bullets">{c.bullets.map((b, j) => <BulletItem key={j} b={b} />)}</ul>}
        </div>
      ))}
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

// ---------------------------------------------------------------- edges

type RoutedData = { edge: FlowEdge; route: Route; fromNode?: FlowNode; toNode?: FlowNode };
type RoutedEdge = Edge<RoutedData, 'routed'>;

/** Renders an edge and keeps its label inside the space reserved by the layout. */
function Routed({ id, data, markerEnd }: EdgeProps<RoutedEdge>) {
  const ctx = useContext(InteractionCtx);
  const labelRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const detailId = useId();
  const [detailOpen, setDetailOpen] = useState(false);
  const onMeasureEdge = ctx.onMeasureEdge;
  useLayoutEffect(() => {
    const label = labelRef.current;
    if (!label) return;
    const observer = new ResizeObserver(() => onMeasureEdge(id, label.offsetWidth + 1, label.offsetHeight + 1));
    observer.observe(label);
    return () => observer.disconnect();
  }, [id, onMeasureEdge]);
  const { edge, route, fromNode, toNode } = data!;
  const text = edge.label ?? (edge.kind === 'gap' ? 'Next flow step' : 'Code link');
  const styleClass = edge.kind === 'gap' ? 'edge-gap' : 'edge-verified';

  const edgeStepNum = ctx.edgeStepMap.get(id);
  const displayText = edge.label ?? (edgeStepNum !== undefined ? '' : text);
  const hasLongLabel = displayText.length > 100;
  const bridgeMeta = ctx.bridgeEdgeMap.get(id);
  const isPrimarySpine = edgeStepNum !== undefined;
  const isLongJump = route.columnSpan > 1;
  const isHighlighted = ctx.highlightedEdges.has(id);

  const stateClass = ctx.hasFocus
    ? (isHighlighted ? 'edge-active' : 'edge-dimmed')
    : (isPrimarySpine ? 'edge-spine' : isLongJump ? 'edge-CrossJump' : '');

  return (
    <>
      <g className={`edge-group ${stateClass}`}>
        <BaseEdge id={id} path={route.path} markerEnd={markerEnd} className={`edge-${edge.kind} ${styleClass} ${stateClass} ${ctx.activeEdgeId === id && edge.kind !== 'gap' ? 'edge-current' : ''}`} interactionWidth={18} />
      </g>
      <EdgeLabelRenderer>
        <div
          ref={labelRef}
          className={`edge-label pill-${edge.kind} ${stateClass} ${bridgeMeta ? 'pill-bridge' : ''} nodrag nopan`.trim()}
          title={hasLongLabel ? 'Connection — right-click for actions' : `${fromNode?.title ?? ''} → ${toNode?.title ?? ''} (${text})${bridgeMeta ? ` — Connects Q${bridgeMeta.fromChapterNum} to Q${bridgeMeta.toChapterNum}: ${bridgeMeta.toTitle}` : ''} — Right-click for actions`}
          style={{
            transform: `translate(-50%, -50%) translate(${route.label.x}px, ${route.label.y}px)`,
          }}
          onMouseEnter={() => ctx.onHoverEdge(id)}
          onMouseLeave={() => ctx.onHoverEdge(undefined)}
          onContextMenu={(e) => {
            if (fromNode && toNode) ctx.openMenu(e, { kind: 'edge', from: fromNode, to: toNode, label: edge.label, site: edge.site });
          }}
        >
          {edgeStepNum !== undefined && (
            <span className="edge-step-num" title={`Flow transition to Step ${edgeStepNum}`}>
              Step {edgeStepNum}
            </span>
          )}
          {hasLongLabel ? (
            <button
              type="button"
              className="edge-label-text edge-detail-trigger nodrag nopan"
              aria-haspopup="dialog"
              aria-controls={detailId}
              aria-expanded={detailOpen}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                detailRef.current?.showPopover();
                detailRef.current?.querySelector('button')?.focus();
              }}
            >
              Show connection label
            </button>
          ) : displayText && (edge.site
            ? <SourceLink loc={edge.site} className="edge-label-text">{displayText}</SourceLink>
            : <span className="edge-label-text">{displayText}</span>)}
          {fromNode && toNode && (
            <button
              type="button"
              className="edge-more-btn nodrag nopan"
              aria-label="Connection actions"
              aria-haspopup="dialog"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                ctx.openMenu(e, { kind: 'edge', from: fromNode, to: toNode, label: edge.label, site: edge.site });
              }}
            >
              ⋯
            </button>
          )}
        </div>
        {hasLongLabel && (
          <div
            ref={detailRef}
            id={detailId}
            className="edge-detail nodrag nopan"
            popover="auto"
            role="dialog"
            aria-label="Connection label"
            onToggle={(e) => setDetailOpen(e.currentTarget.matches(':popover-open'))}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="edge-detail-header">
              <strong>Connection label</strong>
              <button type="button" onClick={() => detailRef.current?.hidePopover()}>Close</button>
            </div>
            <p>{edge.site ? <SourceLink loc={edge.site}>{displayText}</SourceLink> : displayText}</p>
          </div>
        )}
      </EdgeLabelRenderer>
    </>
  );
}

const nodeTypes = { card: Card };
const edgeTypes = { routed: Routed };

// ---------------------------------------------------------------- context menu

/** Floating native popover menu for right-click / `⋯` actions on cards, folded helper calls, and edges. */
function ContextMenu({ menu, onClose }: { menu: MenuState; onClose: () => void }) {
  const { target } = menu;
  const popup = useRef<HTMLDivElement>(null);
  // Open as a top-layer popover, clamp within the viewport edges, and sync light-dismiss back to React state.
  useLayoutEffect(() => {
    const element = popup.current;
    if (!element) return;
    element.showPopover();
    const left = Math.max(8, Math.min(menu.x, window.innerWidth - element.offsetWidth - 8));
    const top = Math.max(8, Math.min(menu.y, window.innerHeight - element.offsetHeight - 8));
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
    element.querySelector('button')?.focus();
    const closeOnHide = (event: ToggleEvent) => {
      if (event.newState === 'closed') onClose();
    };
    element.addEventListener('toggle', closeOnHide);
    return () => {
      element.removeEventListener('toggle', closeOnHide);
      if (element.matches(':popover-open')) element.hidePopover();
    };
  }, [menu, onClose]);
  const shortLoc = (loc: Loc) => `${loc.path.split('/').pop()}:${loc.line}`;

  const act = (fn: () => void) => {
    fn();
    onClose();
  };

  if (target.kind === 'node') {
    const { node, selectedText } = target;
    return (
      <div ref={popup} className="ctx-menu" popover="auto" role="dialog" aria-label="Flow actions">
        <button type="button" className="ctx-item primary" onClick={() => act(() => vscode.postMessage({ type: 'explain', target }))}>
          <span className="ctx-icon">✦</span>
          {selectedText ? 'Explain selection with AI' : 'Explain with AI'}
        </button>
        <button type="button" className="ctx-item" onClick={() => act(() => open(node.loc))}>
          Go to Definition ({shortLoc(node.loc)})
        </button>
        <div className="ctx-sep" />
        <button type="button" className="ctx-item" onClick={() => act(() => vscode.postMessage({ type: 'copy', kind: 'ref', node }))}>
          Copy Symbol Reference
        </button>
        <button type="button" className="ctx-item" onClick={() => act(() => vscode.postMessage({ type: 'copy', kind: 'path', node }))}>
          Copy File Path
        </button>
        <button type="button" className="ctx-item" onClick={() => act(() => vscode.postMessage({ type: 'copy', kind: 'card', node }))}>
          Copy Card Summary
        </button>
      </div>
    );
  }

  if (target.kind === 'call') {
    const helperNode: FlowNode = {
      ...target.parent,
      title: target.call.title,
      loc: target.call.loc,
      endLine: undefined,
      bullets: target.call.bullets,
      calls: [],
    };
    return (
      <div ref={popup} className="ctx-menu" popover="auto" role="dialog" aria-label="Flow actions">
        <button type="button" className="ctx-item primary" onClick={() => act(() => vscode.postMessage({ type: 'explain', target }))}>
          <span className="ctx-icon">✦</span>
          Explain helper call with AI
        </button>
        <button type="button" className="ctx-item" onClick={() => act(() => open(target.call.loc))}>
          Go to {target.call.title} ({shortLoc(target.call.loc)})
        </button>
        <div className="ctx-sep" />
        <button type="button" className="ctx-item" onClick={() => act(() => vscode.postMessage({ type: 'copy', kind: 'ref', node: helperNode }))}>
          Copy Symbol Reference
        </button>
      </div>
    );
  }

  return (
    <div ref={popup} className="ctx-menu" popover="auto" role="dialog" aria-label="Flow actions">
      <button type="button" className="ctx-item primary" onClick={() => act(() => vscode.postMessage({ type: 'explain', target }))}>
        <span className="ctx-icon">✦</span>
        Explain connection with AI
      </button>
      {target.site && (
        <button type="button" className="ctx-item" onClick={() => act(() => open(target.site!))}>
          Go to Call Site ({shortLoc(target.site)})
        </button>
      )}
      <div className="ctx-sep" />
      <button
        type="button"
        className="ctx-item"
        onClick={() => act(() => vscode.postMessage({
          type: 'copy', kind: 'edge', from: target.from, to: target.to, label: target.label, site: target.site,
        }))}
      >
        Copy Connection
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- diagram

/** Returns 0ms animation duration when VS Code or the OS requests reduced motion. */
function viewportDuration(duration: number) {
  const reduceMotion = document.body.classList.contains('vscode-reduce-motion')
    || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  return reduceMotion ? 0 : duration;
}

/** Hosts the React Flow canvas, measures real card heights, runs `layoutHorizontal`, and manages hover/walkthrough framing. */
function Diagram({
  model,
  activeStep,
  steps,
  edgeStepMap,
  nodeChapterMap,
  bridgeEdgeMap,
  onSelectStep,
  openMenu,
  onDismissMenu,
  isPreview,
}: {
  model: FlowModel;
  activeStep: number | null;
  steps: WalkthroughStep[];
  edgeStepMap: Map<string, number>;
  nodeChapterMap: Map<string, NodeChapterMeta>;
  bridgeEdgeMap: Map<string, BridgeEdgeMeta>;
  onSelectStep: (stepIdx: number) => void;
  openMenu: (e: React.MouseEvent, target: ExplainTarget) => void;
  onDismissMenu: () => void;
  isPreview: boolean;
}) {
  const [heights, setHeights] = useState<Record<string, number>>({});
  const [edgeSizes, setEdgeSizes] = useState<Record<string, number>>({});
  const [hoveredNodeId, setHoveredNodeId] = useState<string>();
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string>();
  const { getViewport, setViewport } = useReactFlow();
  const [viewportReady, setViewportReady] = useState(false);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!box.current) return;
    const observer = new ResizeObserver(([entry]) => {
      setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);

  const nodeById = useMemo(() => new Map(model.nodes.map((n) => [n.id, n])), [model.nodes]);

  const { orderMap, entryNodes } = useMemo(() => {
    const oMap = new Map<string, number>();
    model.nodes.forEach((n, idx) => oMap.set(n.id, idx + 1));
    const hasIncoming = new Set(model.edges.map((e) => e.to));
    const entries = new Set(model.nodes.filter((n) => !hasIncoming.has(n.id)).map((n) => n.id));
    if (entries.size === 0 && model.nodes[0]) entries.add(model.nodes[0].id);
    return { orderMap: oMap, entryNodes: entries };
  }, [model.nodes, model.edges]);

  const keys = useMemo(() => model.nodes.map((n) => `card:${n.id}`), [model.nodes]);
  const ready = keys.every((k) => heights[k] !== undefined);

  const L = useMemo(() => layoutHorizontal(model, (k) => heights[k] ?? edgeSizes[k]), [model, heights, edgeSizes]);

  // Compute active focus set:
  // 1. Hovered edge -> spotlights that single edge and its 2 endpoints.
  // 2. Hovered card -> spotlights that card and its immediate incoming/outgoing edges.
  // 3. Walkthrough activeStep -> spotlights the single target node, its caller node, and the SINGLE connecting edge!
  const { hasFocus, primaryNodes, highlightedNodes, highlightedEdges } = useMemo(() => {
    const pNodes = new Set<string>();
    const hNodes = new Set<string>();
    const hEdges = new Set<string>();

    if (activeStep === null && hoveredEdgeId) {
      const e = model.edges.find((x) => x.id === hoveredEdgeId);
      if (e) {
        pNodes.add(e.from);
        pNodes.add(e.to);
        hNodes.add(e.from);
        hNodes.add(e.to);
        hEdges.add(e.id);
      }
      return { hasFocus: true, primaryNodes: pNodes, highlightedNodes: hNodes, highlightedEdges: hEdges };
    }

    if (activeStep === null && hoveredNodeId) {
      pNodes.add(hoveredNodeId);
      hNodes.add(hoveredNodeId);
      for (const e of model.edges) {
        if (e.from === hoveredNodeId || e.to === hoveredNodeId) {
          hEdges.add(e.id);
          hNodes.add(e.from);
          hNodes.add(e.to);
        }
      }
      return { hasFocus: true, primaryNodes: pNodes, highlightedNodes: hNodes, highlightedEdges: hEdges };
    }

    if (activeStep !== null && steps[activeStep]) {
      const st = steps[activeStep];
      pNodes.add(st.node.id);
      hNodes.add(st.node.id);
      if (st.edge) {
        hEdges.add(st.edge.id);
        hNodes.add(st.edge.from);
        hNodes.add(st.edge.to);
      }
      return { hasFocus: true, primaryNodes: pNodes, highlightedNodes: hNodes, highlightedEdges: hEdges };
    }

    return { hasFocus: false, primaryNodes: pNodes, highlightedNodes: hNodes, highlightedEdges: hEdges };
  }, [hoveredNodeId, hoveredEdgeId, activeStep, steps, model.edges]);

  const onHoverNode = useCallback((id: string | undefined) => {
    setHoveredNodeId((prev) => (prev === id ? prev : id));
  }, []);

  const onHoverEdge = useCallback((id: string | undefined) => {
    setHoveredEdgeId((prev) => (prev === id ? prev : id));
  }, []);
  const onMeasureEdge = useCallback((id: string, width: number, height: number) => {
    setEdgeSizes((prev) => prev[`edge:${id}`] === width && prev[`edge-height:${id}`] === height
      ? prev : { ...prev, [`edge:${id}`]: width, [`edge-height:${id}`]: height });
  }, []);

  const interactionValue = useMemo<InteractionState>(() => ({
    openMenu,
    onHoverNode,
    onHoverEdge,
    onMeasureEdge,
    onSelectStep,
    isPreview,
    hasFocus,
    primaryNodes,
    highlightedNodes,
    highlightedEdges,
    activeEdgeId: activeStep === null ? undefined : steps[activeStep]?.edge?.id,
    laneNames: model.lanes,
    orderMap,
    edgeStepMap,
    nodeChapterMap,
    bridgeEdgeMap,
    entryNodes,
  }), [openMenu, onHoverNode, onHoverEdge, onMeasureEdge, onSelectStep, isPreview, hasFocus, primaryNodes, highlightedNodes, highlightedEdges, activeStep, steps, model.lanes, orderMap, edgeStepMap, nodeChapterMap, bridgeEdgeMap, entryNodes]);

  const nodes = useMemo<AnyNode[]>(() =>
    model.nodes.map((n) => ({
      id: n.id,
      type: 'card',
      className: 'nopan',
      position: L.cards[n.id] ? { x: L.cards[n.id].x, y: L.cards[n.id].y } : { x: 0, y: 0 },
      style: { pointerEvents: 'all' as const, ...(ready ? {} : { visibility: 'hidden' as const }) },
      data: { node: n },
    })),
  [model.nodes, L.cards, ready]);

  const edges = useMemo<RoutedEdge[]>(() => (ready ? model.edges : []).filter((e) => L.routes[e.id]).map((e) => ({
    id: e.id,
    source: e.from,
    target: e.to,
    type: 'routed',
    focusable: false,
    markerEnd: { type: MarkerType.ArrowClosed, width: 15, height: 15 },
    data: {
      edge: e,
      route: L.routes[e.id],
      fromNode: nodeById.get(e.from),
      toNode: nodeById.get(e.to),
    },
  })), [model.edges, L, ready, nodeById]);

  const onNodesChange = useCallback((changes: NodeChangeset<AnyNode>) => {
    setHeights((prev) => {
      let next = prev;
      for (const c of changes) {
        if (c.type !== 'dimensions' || !c.dimensions) continue;
        const key = `card:${c.id}`;
        const h = Math.round(c.dimensions.height);
        if (prev[key] === undefined || Math.abs(prev[key] - h) > 1) {
          if (next === prev) next = { ...prev };
          next[key] = h;
        }
      }
      return next;
    });
  }, []);

  const onNodeContextMenu = useCallback((e: React.MouseEvent, node: AnyNode) => {
    const selectedText = window.getSelection()?.toString().trim() || undefined;
    openMenu(e, { kind: 'node', node: node.data.node, selectedText });
  }, [openMenu]);

  const onEdgeContextMenu = useCallback((e: React.MouseEvent, edge: RoutedEdge) => {
    const d = edge.data;
    if (d?.fromNode && d?.toNode) {
      openMenu(e, { kind: 'edge', from: d.fromNode, to: d.toNode, label: d.edge.label, site: d.edge.site });
    }
  }, [openMenu]);

  // Frame the start of the flow at a readable zoom.
  const frameReadableStart = useCallback(() => {
    const { width: vw, height: vh } = size;
    if (!viewportReady || !vw || !vh) return;
    const fitAllW = (vw - 36) / Math.max(1, L.width);
    const fitAllH = (vh - 36) / Math.max(1, L.height);
    const fitAll = Math.min(1, fitAllW, fitAllH);
    const zoom = fitAll >= 0.78 ? fitAll : 0.84;
    const x = L.width * zoom <= vw ? (vw - L.width * zoom) / 2 : 18;
    const y = L.height * zoom <= vh ? (vh - L.height * zoom) / 2 : 16;
    void setViewport({ x, y, zoom }, { duration: viewportDuration(220) });
  }, [L.width, L.height, setViewport, size, viewportReady]);

  const fittedPhase = useRef<'preview' | 'verified'>(undefined);
  useEffect(() => {
    const phase = isPreview ? 'preview' : 'verified';
    if (!ready || !viewportReady || !size.width || !size.height || fittedPhase.current === phase) return;
    fittedPhase.current = phase;
    frameReadableStart();
  }, [isPreview, ready, viewportReady, size, frameReadableStart]);

  const fullGraphViewport = useRef<Viewport | undefined>(undefined);
  // Frame the complete active relationship and restore the previous view on exit.
  useEffect(() => {
    if (!ready || !viewportReady || !size.width || !size.height) return;
    if (activeStep === null) {
      if (fullGraphViewport.current) {
        void setViewport(fullGraphViewport.current, { duration: viewportDuration(220) });
        fullGraphViewport.current = undefined;
      }
      return;
    }
    const st = steps[activeStep];
    if (!st) return;

    const nodeBox = L.cards[st.node.id];
    if (!nodeBox) return;

    fullGraphViewport.current ??= getViewport();
    const callerBox = st.fromNode ? L.cards[st.fromNode.id] : undefined;
    const route = st.edge ? L.routes[st.edge.id] : undefined;
    const viewport = walkthroughViewport(size, nodeBox, callerBox, route);
    void setViewport(viewport, { duration: viewportDuration(280) });
  }, [activeStep, steps, ready, viewportReady, size, L.cards, L.routes, getViewport, setViewport]);

  const clearHover = useCallback(() => {
    setHoveredNodeId(undefined);
    setHoveredEdgeId(undefined);
  }, []);

  // Safety net: clear stuck hover state whenever the pointer moves over empty canvas space.
  const onPaneMouseMove = useCallback((e: React.MouseEvent) => {
    const el = e.target as HTMLElement | null;
    if (!el) return;
    if (!el.closest('.react-flow__node-card') && !el.closest('.edge-group') && !el.closest('.edge-label')) {
      setHoveredNodeId((prev) => (prev !== undefined ? undefined : prev));
      setHoveredEdgeId((prev) => (prev !== undefined ? undefined : prev));
    }
  }, []);

  return (
    <InteractionCtx.Provider value={interactionValue}>
      <div className="canvas" ref={box} onMouseLeave={clearHover} onMouseMove={onPaneMouseMove}>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          onInit={() => setViewportReady(true)}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodesChange={onNodesChange}
          onNodeContextMenu={onNodeContextMenu}
          onEdgeContextMenu={onEdgeContextMenu}
          onNodeMouseEnter={(_, node) => {
            setHoveredEdgeId(undefined);
            onHoverNode(node.id);
          }}
          onNodeMouseLeave={(_, node) => setHoveredNodeId((prev) => (prev === node.id ? undefined : prev))}
          onEdgeMouseEnter={(_, edge) => {
            setHoveredNodeId(undefined);
            onHoverEdge(edge.id);
          }}
          onEdgeMouseLeave={(_, edge) => setHoveredEdgeId((prev) => (prev === edge.id ? undefined : prev))}
          onPaneClick={() => {
            clearHover();
            onDismissMenu();
          }}
          onMoveStart={() => {
            clearHover();
            onDismissMenu();
          }}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          panOnScroll
          zoomOnScroll
          zoomOnPinch
          minZoom={0.001}
          maxZoom={2}
          proOptions={{ hideAttribution: true }}
        >
          <Controls showInteractive={false} fitViewOptions={{ minZoom: 0.001 }} />
        </ReactFlow>
      </div>
    </InteractionCtx.Provider>
  );
}

/** Renders a comma-separated list of clickable non-code/config file links. */
function FileLinks({ files }: { files: FlowModel['notCode'] }) {
  return <>{files.map((f, i) => <span key={f.loc.path}>{i > 0 && ', '}<SourceLink loc={f.loc}>{f.label}</SourceLink></span>)}</>;
}

/** Empty-canvas card shown when an AI answer has no linked code symbols (or omitted `[Symbol](path)` links). */
function NoGraph({ notCode, unlinkedMentions }: { notCode: FlowModel['notCode']; unlinkedMentions?: string[] }) {
  if (unlinkedMentions?.length) {
    return (
      <div className="empty-state">
        <div className="empty-card">
          <Brand />
          <h2>Source Files Not Linked in Answer</h2>
          <p>
            The AI mentioned code symbols in plain backticks (e.g.{' '}
            {unlinkedMentions.slice(0, 4).map((m, i) => (
              <span key={m}>
                {i > 0 && ', '}
                <code>{m}</code>
              </span>
            ))}
            ) instead of linking their repository file paths, so Clear Flow could not verify them against your code.
          </p>
          <p className="empty-sub">
            Click below to ask your AI agent to re-send the explanation with clickable file links.
          </p>
          <div className="empty-actions">
            <button
              type="button"
              className="empty-btn primary"
              onClick={() => vscode.postMessage({ type: 'repromptLinks' })}
            >
              ✦ Regenerate with Source Links
            </button>
          </div>
        </div>
      </div>
    );
  }
  if (!notCode.length) {
    return (
      <div className="empty-state">
        <div className="empty-card">
          <Brand />
          <h2>No Code Flow to Draw</h2>
          <p>This answer does not reference any source files in your workspace, so there are no functions or classes to connect.</p>
          <p className="empty-sub">Click below to ask your AI agent to include workspace file links in its explanation.</p>
          <div className="empty-actions">
            <button
              type="button"
              className="empty-btn primary"
              onClick={() => vscode.postMessage({ type: 'repromptLinks' })}
            >
              ✦ Regenerate with Source Links
            </button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="empty-state">
      <div className="empty-card">
        <Brand />
        <h2>No Code Flow to Draw</h2>
        <p>This answer only links config or documentation files, which have no executable functions or calls to connect:</p>
        <p className="files"><FileLinks files={notCode} /></p>
        <p className="empty-sub">Ask about the source code that reads or uses these files to visualize the code flow.</p>
        <div className="empty-actions">
          <button
            type="button"
            className="empty-btn primary"
            onClick={() => vscode.postMessage({ type: 'repromptLinks' })}
          >
            ✦ Regenerate with Source Links
          </button>
        </div>
      </div>
    </div>
  );
}

/** Renders a setup step, showing `backticked` text as inline code. */
function StepText({ text }: { text: string }) {
  return <>{text.split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))}</>;
}

const EMPTY_COPY: Record<Exclude<EmptyStateInfo['reason'], 'idle'>, { title: string; body: string; action?: { type: 'trustWorkspace' | 'setupHooks'; label: string } }> = {
  untrusted: {
    title: 'Trust This Workspace',
    body: 'Clear Flow only runs and reads your code in trusted workspaces.',
    action: { type: 'trustWorkspace', label: 'Manage Workspace Trust' },
  },
  'no-repo': {
    title: 'Open a Git Repository',
    body: 'Clear Flow works in Git repository folders. Open a repository root with File → Open Folder.',
  },
  'hooks-off': {
    title: 'Enable Clear Flow',
    body: 'Enable Clear Flow to capture code explanations from Copilot, Claude Code, and Codex in this workspace.',
    action: { type: 'setupHooks', label: 'Enable Clear Flow' },
  },
};

/** Clear Flow mark, drawn inline because the webview's CSP blocks external images. */
function Brand() {
  return (
    <div className="brand">
      <svg viewBox="0 0 16 16" width="20" height="20" fill="none" aria-hidden="true">
        <path d="M6 8h2.2M8.2 8V4.6a.6.6 0 0 1 .6-.6H10M8.2 8v3.4a.6.6 0 0 0 .6.6H10" stroke="#5BC8F5" strokeWidth="1.2" strokeLinecap="round" />
        <rect x="1" y="5.5" width="5" height="5" rx="1.4" fill="#2FD6A0" />
        <path d="m2.4 8.1 1.1 1.1 2-2.2" stroke="#fff" strokeWidth="1" strokeLinecap="round" strokeLinejoin="round" />
        <rect x="10" y="2" width="5" height="4" rx="1.2" fill="#38BDF8" />
        <rect x="10" y="10" width="5" height="4" rx="1.2" fill="#7C6CF2" />
      </svg>
      <span>Clear Flow</span>
    </div>
  );
}

/** Explains why no diagram is open yet and what the user should do next. */
function EmptyState({ info }: { info?: EmptyStateInfo }) {
  const copy = info && info.reason !== 'idle' ? EMPTY_COPY[info.reason] : undefined;
  const otherFlows = info?.otherFlows ?? 0;
  return (
    <div className="empty-state">
      <div className="empty-card">
        <Brand />
        <h2>{copy?.title ?? (info?.agent ? `No ${info.agent} Flows Yet` : 'Ready to Visualize Code Flow')}</h2>
        <p>{copy?.body ?? `Ask ${info?.agent ?? 'GitHub Copilot, Claude Code, or Codex'} a question about your code.`}</p>
        {!copy && Boolean(info?.steps.length) && (
          <ol className="empty-steps">
            {info!.steps.map((step) => <li key={step}><StepText text={step} /></li>)}
          </ol>
        )}
        {!copy && <p className="empty-sub">While the agent answers you’ll see progress here, then the diagram as soon as it is built.</p>}
        {(copy?.action || otherFlows > 0) && (
          <div className="empty-actions">
            {copy?.action && (
              <button type="button" className="empty-btn primary" onClick={() => vscode.postMessage({ type: copy.action!.type })}>
                {copy.action.label}
              </button>
            )}
            {otherFlows > 0 && (
              <button type="button" className="empty-btn" onClick={() => vscode.postMessage({ type: 'selectTurn' })}>
                Browse Captured Flows ({otherFlows})
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** Top-level webview app: syncs with the extension host, computes walkthrough steps/chapters, and renders header, canvas, and footer. */
function App() {
  const [current, setCurrent] = useState<Extract<HostMessage, { type: 'model' }>>();
  const { model, activeFile, isPreview } = current ?? {};
  const [loading, setLoading] = useState<LoadingStatus>({ active: false, step: 0, totalSteps: 4, title: '', detail: '' });
  const [empty, setEmpty] = useState<EmptyStateInfo>();
  const [menu, setMenu] = useState<MenuState>();
  // Keep the selected card across verified model updates, even if its step number changes.
  const [selection, setSelection] = useState<{ file?: string; nodeId: string }>();
  const selectedIndex = selection && model ? model.nodes.findIndex((node) => node.id === selection.nodeId) : -1;
  const activeStep = selectedIndex >= 0 ? selectedIndex : null;
  /** Translate a step button's index into the card's stable identifier. */
  const setActiveStep = useCallback((index: number | null) => {
    const node = index === null ? undefined : model?.nodes[index];
    setSelection(node ? { file: activeFile, nodeId: node.id } : undefined);
  }, [model, activeFile]);
  const [copiedMermaid, setCopiedMermaid] = useState(false);

  const openMenu = useCallback((e: React.MouseEvent, target: ExplainTarget) => {
    e.preventDefault();
    e.stopPropagation();
    const trigger = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
    const keyboard = e.type === 'click' && e.detail === 0;
    const bounds = keyboard ? trigger?.getBoundingClientRect() : undefined;
    setMenu({ x: bounds?.left ?? e.clientX, y: bounds?.bottom ?? e.clientY, target, trigger });
  }, []);

  const closeMenu = useCallback(() => setMenu(undefined), []);
  const dismissMenu = useCallback(() => {
    closeMenu();
    if (menu?.trigger instanceof HTMLButtonElement) menu.trigger.focus();
  }, [menu, closeMenu]);

  // Build ordered node-by-node walkthrough steps (`1 .. N`), sub-question chapters, and cross-question bridge edge metadata!
  const { steps, chapters, edgeStepMap, nodeChapterMap, bridgeEdgeMap } = useMemo(() => {
    if (!model || !model.nodes.length) {
      return {
        steps: [] as WalkthroughStep[],
        chapters: [] as Chapter[],
        edgeStepMap: new Map<string, number>(),
        nodeChapterMap: new Map<string, NodeChapterMeta>(),
        bridgeEdgeMap: new Map<string, BridgeEdgeMeta>(),
      };
    }

    const nodeById = new Map(model.nodes.map((n) => [n.id, n]));
    const orderIdx = new Map(model.nodes.map((n, i) => [n.id, i]));
    const eStepMap = new Map<string, number>();
    const nChapMap = new Map<string, NodeChapterMeta>();
    const bEdgeMap = new Map<string, BridgeEdgeMeta>();

    const rankEdgeKind = (k: FlowEdge['kind']) =>
      k === 'call' ? 5 : k === 'path' ? 4 : k === 'implements' ? 3 : k === 'reference' ? 2 : 1;

    const incomingByNode = new Map<string, FlowEdge[]>();
    for (const edge of model.edges) {
      const incoming = incomingByNode.get(edge.to);
      if (incoming) incoming.push(edge);
      else incomingByNode.set(edge.to, [edge]);
    }
    // Prefer the strongest verified forward incoming edge so each walkthrough step highlights one clear transition.
    const pickPrimaryIncomingEdge = (nodeId: string, stepIdx: number): FlowEdge | undefined => {
      const incoming = incomingByNode.get(nodeId);
      if (!incoming?.length) return undefined;
      const forward = incoming.filter((e) => (orderIdx.get(e.from) ?? Infinity) < stepIdx);
      const verifiedForward = forward.filter((e) => e.kind !== 'gap');
      const verified = incoming.filter((e) => e.kind !== 'gap');
      const pool = [verifiedForward, verified, forward, incoming].find((edges) => edges.length) ?? incoming;
      return pool.slice().sort((a, b) => {
        const idxA = orderIdx.get(a.from) ?? -1;
        const idxB = orderIdx.get(b.from) ?? -1;
        return (rankEdgeKind(b.kind) - rankEdgeKind(a.kind)) || (idxB - idxA);
      })[0];
    };

    const chapList: Chapter[] = [];
    const stageToChapter = new Map<number, Chapter>();
    model.stages.forEach((s, sIdx) => {
      const members = model.nodes.filter((n) => n.stage === sIdx).map((n) => n.id);
      if (members.length > 0) {
        const firstIdx = Math.min(...members.map((id) => orderIdx.get(id) ?? 0));
        const ch: Chapter = {
          chapterNum: chapList.length + 1,
          title: cleanChapterTitle(s.title, chapList.length),
          notes: s.notes,
          nodeIds: members,
          firstStepIdx: firstIdx,
        };
        chapList.push(ch);
        stageToChapter.set(sIdx, ch);
      }
    });

    if (chapList.length >= 2) {
      for (const ch of chapList) {
        ch.nodeIds.forEach((id, i) => {
          nChapMap.set(id, {
            chapterNum: ch.chapterNum,
            title: ch.title,
            isFirstInChapter: i === 0,
            firstStepIdx: ch.firstStepIdx,
          });
        });
      }

      for (const e of model.edges) {
        const fromCh = nChapMap.get(e.from);
        const toCh = nChapMap.get(e.to);
        if (fromCh && toCh && fromCh.chapterNum !== toCh.chapterNum) {
          bEdgeMap.set(e.id, {
            fromChapterNum: fromCh.chapterNum,
            toChapterNum: toCh.chapterNum,
            toTitle: toCh.title,
          });
        }
      }
    }

    const stepList: WalkthroughStep[] = model.nodes.map((node, idx) => {
      const primaryEdge = pickPrimaryIncomingEdge(node.id, idx);
      if (primaryEdge) {
        eStepMap.set(primaryEdge.id, idx + 1);
      }
      const ch = stageToChapter.get(node.stage);
      const prevNode = idx > 0 ? model.nodes[idx - 1] : undefined;
      const fromNode = primaryEdge ? nodeById.get(primaryEdge.from) : undefined;
      const fromCh = fromNode ? stageToChapter.get(fromNode.stage) : undefined;
      const isNewChapter = chapList.length >= 2 && Boolean(ch && (!prevNode || prevNode.stage !== node.stage));

      return {
        stepNumber: idx + 1,
        node,
        edge: primaryEdge,
        fromNode,
        chapterNum: ch?.chapterNum,
        chapterTitle: ch?.title,
        fromChapterNum: fromCh && ch && fromCh.chapterNum !== ch.chapterNum ? fromCh.chapterNum : undefined,
        fromChapterTitle: fromCh && ch && fromCh.chapterNum !== ch.chapterNum ? fromCh.title : undefined,
        isNewChapter,
        chapterNotes: ch?.notes ?? [],
      };
    });

    return {
      steps: stepList,
      chapters: chapList,
      edgeStepMap: eStepMap,
      nodeChapterMap: nChapMap,
      bridgeEdgeMap: bEdgeMap,
    };
  }, [model]);

  // Listen for `model` and `loading` pushes from the extension host, then signal `ready` so the host replays current state.
  useEffect(() => {
    const onMessage = ({ data }: MessageEvent<HostMessage>) => {
      if (data?.type === 'loading') setLoading(data.status);
      if (data?.type === 'empty') setEmpty(data.state);
      if (data?.type === 'model') {
        setCurrent(data);
        setSelection((step) => step && !data.isPreview && step.file === data.activeFile
          && data.model.nodes.some((node) => node.id === step.nodeId) ? step : undefined);
        setMenu(undefined);
      }
    };
    window.addEventListener('message', onMessage);
    vscode.postMessage({ type: 'ready' });
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Keyboard shortcuts for walkthrough navigation (ArrowLeft/ArrowRight) and exit (Escape).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (menu || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key === 'Escape' && activeStep !== null) {
        setActiveStep(null);
      } else if (!isPreview && steps.length && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
        if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]')) return;
        e.preventDefault();
        if (e.key === 'ArrowRight') setActiveStep(Math.min((activeStep ?? -1) + 1, steps.length - 1));
        if (e.key === 'ArrowLeft' && activeStep !== null) setActiveStep(Math.max(0, activeStep - 1));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeStep, isPreview, menu, setActiveStep, steps.length]);

  if (loading.active && !model) {
    return <GraphLoader status={loading} />;
  }

  if (!model) {
    return <EmptyState info={empty} />;
  }

  const currentStep = activeStep !== null ? steps[activeStep] : undefined;

  return (
    <div className="app">
      <header>
        {loading.active && isPreview && (
          <div className="build-banner" role="status">
            <span>
              <i className="inline-spinner" /> {loading.title}
            </span>
          </div>
        )}
        {!loading.active && model.nodes.length > 0 && Boolean(model.unlinkedMentions?.length) && (
          <div className="build-banner unlinked-banner" role="status">
            <span>
              <strong>Missing file links:</strong> The answer mentioned{' '}
              {model.unlinkedMentions!.slice(0, 4).map((m, i) => (
                <span key={m}>
                  {i > 0 && ', '}
                  <code>{m}</code>
                </span>
              ))}{' '}
              in backticks without file paths, so those steps could not be added to the graph.
            </span>
            <button
              type="button"
              className="banner-btn"
              onClick={() => vscode.postMessage({ type: 'repromptLinks' })}
            >
              ✦ Regenerate with Source Links
            </button>
          </div>
        )}
        <div className="header-top">
          <div className="header-title-wrap">
            <p className="question" title={model.question}>{model.question}</p>
            {model.caption.slice(0, model.nodes.length ? 1 : undefined).map((c, i) => <p key={i} className="caption"><Text items={c} /></p>)}
          </div>
          <div className="toolbar">
            {steps.length > 0 && (
              <button
                type="button"
                className={`walkthrough-cta-btn ${activeStep !== null ? 'active' : ''}`}
                title={activeStep === null ? 'Start guided step-by-step call flow walkthrough (→ key)' : 'Exit walkthrough and show full diagram'}
                disabled={isPreview}
                onClick={() => setActiveStep(activeStep === null ? 0 : null)}
              >
                {activeStep === null ? `▶ Step-by-Step Walkthrough (${steps.length})` : '✕ Exit Walkthrough'}
              </button>
            )}
            {model.nodes.length > 0 && (
              <button
                type="button"
                className={`mermaid-btn ${copiedMermaid ? 'copied' : ''}`}
                disabled={isPreview}
                title="Copy verified code flow as Mermaid diagram for PRs or docs"
                onClick={() => {
                  vscode.postMessage({ type: 'copy', kind: 'mermaid' });
                  setCopiedMermaid(true);
                  setTimeout(() => setCopiedMermaid(false), 1600);
                }}
              >
                <CopyIcon done={copiedMermaid} />
                <span>{copiedMermaid ? 'Copied Mermaid!' : 'Copy Mermaid'}</span>
              </button>
            )}
          </div>
        </div>

        {/* Active Walkthrough Spotlight Card: pinned top-right Prev/Next controls so cursor never has to move! */}
        {currentStep && (
          <div className={`walkthrough-banner ${currentStep.isNewChapter ? 'wt-new-topic' : ''}`}>
            <div className="wt-top-bar">
              <div className="wt-meta-group">
                <span className="wt-step-pill" aria-live="polite">
                  Step {currentStep.stepNumber} of {steps.length}
                </span>
                <strong>{cleanCardTitle(currentStep.node.title)}</strong>
                <SourceLink loc={currentStep.node.loc} className="wt-node-file">{fileSubtitle(currentStep.node)}</SourceLink>
                {chapters.length > 1 && currentStep.chapterTitle && (
                  <span className="wt-chapter-badge">
                    Answering: {currentStep.chapterTitle}
                  </span>
                )}
                {currentStep.fromChapterNum && currentStep.chapterNum && (
                  <span
                    className="wt-handoff-chip"
                    title={`Connecting Q${currentStep.fromChapterNum} (${currentStep.fromChapterTitle}) → Q${currentStep.chapterNum} (${currentStep.chapterTitle})`}
                  >
                    ↳ Connected from Q{currentStep.fromChapterNum}
                  </span>
                )}
              </div>

              <div className="wt-nav-actions">
                <button
                  type="button"
                  className="step-nav-btn prev"
                  title="Previous step (← arrow key)"
                  disabled={activeStep === null || activeStep <= 0}
                  onClick={() => setActiveStep(Math.max(0, (activeStep ?? 0) - 1))}
                >
                  ◀ Prev
                </button>
                <button
                  type="button"
                  className="step-nav-btn next"
                  title="Next step (→ arrow key)"
                  onClick={() => setActiveStep(currentStep.stepNumber < steps.length ? currentStep.stepNumber : null)}
                >
                  {activeStep !== null && activeStep + 1 < steps.length ? 'Next ▶' : 'Finish ✓'}
                </button>
              </div>
            </div>

            <div className="wt-flow-row">
              <div className="wt-transition">
                {currentStep.fromNode && currentStep.edge ? (
                  <>
                    <SourceLink loc={currentStep.fromNode.loc} className="wt-node-from">
                      {cleanCardTitle(currentStep.fromNode.title)}
                    </SourceLink>
                    <span className="wt-arrow-pill">
                      {currentStep.edge.label || 'next step'} →
                    </span>
                    <SourceLink loc={currentStep.node.loc} className="wt-node-to">
                      {cleanCardTitle(currentStep.node.title)}
                    </SourceLink>
                  </>
                ) : (
                  <>
                    <span className="wt-entry-tag">Entry Point</span>
                    <SourceLink loc={currentStep.node.loc} className="wt-node-to">
                      {cleanCardTitle(currentStep.node.title)}
                    </SourceLink>
                  </>
                )}
              </div>
            </div>

            <div className="wt-bottom-bar">
              <button
                type="button"
                className="wt-close"
                title="Exit walkthrough and show full diagram (Esc)"
                onClick={() => setActiveStep(null)}
              >
                ⊡ Show Full Graph
              </button>
              {currentStep.chapterNotes.length > 0 && (
                <details className="wt-mental-model">
                  <summary>Big Picture</summary>
                  {currentStep.chapterNotes.map((note, i) => <p key={i}><Text items={note} /></p>)}
                </details>
              )}
            </div>
          </div>
        )}
      </header>

      {model.nodes.length === 0 ? (
        <NoGraph notCode={model.notCode} unlinkedMentions={model.unlinkedMentions} />
      ) : (
        <ReactFlowProvider key={activeFile}>
          <Diagram
            model={model}
            activeStep={activeStep}
            steps={steps}
            edgeStepMap={edgeStepMap}
            nodeChapterMap={nodeChapterMap}
            bridgeEdgeMap={bridgeEdgeMap}
            onSelectStep={setActiveStep}
            isPreview={isPreview ?? false}
            openMenu={openMenu}
            onDismissMenu={closeMenu}
          />
        </ReactFlowProvider>
      )}
      {menu && <ContextMenu menu={menu} onClose={dismissMenu} />}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
