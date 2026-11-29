/**
 * messages.ts defines the shared message contract between the VS Code extension host
 * (`../extension/extension.ts`) and the React Flow webview (`./flow-canvas.tsx`).
 * It uses core graph types from `../graph/flow-types.ts` so both sides stay type-safe
 * when sending models, loading progress, navigation requests, clipboard copies, and AI prompts.
 */
import type { FlowModel, FlowNode, Loc } from '../graph/flow-types.ts';

/** Progress payload shown in the full-screen loader or top build banner while a graph is building. */
export interface LoadingStatus {
  active: boolean;
  step: number;
  totalSteps: number;
  title: string;
  detail: string;
  question?: string;
}

/** Target item the user right-clicked or selected for a 1-hop "Explain with AI" prompt. */
export type ExplainTarget =
  | { kind: 'node'; node: FlowNode; selectedText?: string }
  | { kind: 'call'; parent: FlowNode; call: FlowNode['calls'][number] }
  | { kind: 'edge'; from: FlowNode; to: FlowNode; label?: string; site?: Loc };

/** Messages sent from the React Flow webview up to the VS Code extension host. */
export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'open'; loc: Loc }
  | { type: 'waitLatest' }
  | {
      type: 'copy';
      kind: 'ref' | 'path' | 'card' | 'edge' | 'mermaid';
      node?: FlowNode;
      from?: FlowNode;
      to?: FlowNode;
      label?: string;
      site?: Loc;
    }
  | { type: 'explain'; target: ExplainTarget };

/** Messages pushed from the VS Code extension host down to the React Flow webview. */
export type HostMessage =
  | { type: 'model'; model: FlowModel; activeFile?: string; isPreview?: boolean }
  | { type: 'loading'; status: LoadingStatus };
