// Unit tests for buildWalkthrough: verifies question/chapter labeling,
// incoming-edge selection priority, and empty-input edge cases.
import { describe, expect, it } from 'vitest';
import { buildCards } from '../graph/cards/build-anchor-cards.ts';
import type { FlowEdge } from '../graph/flow-types.ts';
import { buildWalkthrough } from './walkthrough-model.ts';

describe('walkthrough labels', () => {
  const question = 'How does applet communicate with nest providers.';
  const headings = [
    '1. One registry per app',
    '2. Applets get the manager in `initialize()`',
    '3. Typed keys',
    '4. The lookup methods',
    '5. From React views',
  ];

  /** Builds a multi-section FlowModel with one intro card plus one card per heading. */
  function cards(prompt = question) {
    return buildCards({
      prompt, cwd: '/repo',
      answer: [
        'Applets use [ProviderManager](src/ProviderManager.ts:30).',
        ...headings.map((heading, i) => `## ${heading}\n\n[Symbol${i}](src/section${i}.ts:10) explains this section.`),
      ].join('\n\n'),
    }, {
      exists: () => true,
      repoOf: (path) => ({ repo: 'repo', rel: path.slice(6) }),
    });
  }

  it('uses the actual question for the introduction and every Answering label, not answer-section numbers', () => {
    const model = cards();
    const walkthrough = buildWalkthrough(model);
    expect(walkthrough.steps).toHaveLength(6);
    expect(walkthrough.steps.map((step) => step.question)).toEqual(Array(6).fill(question));
    expect(walkthrough.nodeChapterMap.get(model.nodes[0].id)?.title).toBe(question);
    expect(model.nodes.map((node) => walkthrough.nodeChapterMap.get(node.id)?.title)).toEqual([question, ...headings]);
  });

  it('keeps the exact source node for a backwards cross-section transition and prefers a verified call over a gap', () => {
    const model = cards();
    const target = model.nodes[0];
    const source = model.nodes[2];
    const call: FlowEdge = { id: 'call', from: source.id, to: target.id, kind: 'call', label: 'calls' };
    model.edges = [
      { id: 'gap', from: model.nodes[1].id, to: target.id, kind: 'gap' },
      call,
    ];
    const walkthrough = buildWalkthrough(model);
    expect(walkthrough.steps[0]).toMatchObject({
      question, edge: call, fromNode: source, isCrossSection: true,
    });
    expect(walkthrough.bridgeEdgeMap.get(call.id)).toEqual({
      fromTitle: headings[1], toTitle: question,
    });
    expect(walkthrough.edgeStepMap.get(call.id)).toBe(1);
  });

  it('does not invent a title when neither a question nor a section heading exists', () => {
    const model = cards('');
    const walkthrough = buildWalkthrough(model);
    expect(walkthrough.steps[0].question).toBe('');
    expect(walkthrough.nodeChapterMap.get(model.nodes[0].id)?.title).toBe('');
    expect(buildWalkthrough(undefined).steps).toEqual([]);
  });
});
