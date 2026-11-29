// Groups related turns from the same AI chat session so follow-up questions build one combined graph.
// Restores pruned history, splits unrelated topics or "new graph" requests, and merges related Q&As
// using nestSessionAnswer() so each question becomes a numbered section for the graph builder.
import type { TurnEntry, TurnLog } from '../graph/flow-types.ts';
import { isCodeFile } from '../graph/is-code-file.ts';
import { mask, nestSessionAnswer, normalizeFsPath, parseTarget, segment } from '../graph/markdown/markdown-parser.ts';

const NEW_GRAPH = /\b(?:new|fresh|separate|reset)\s+(?:code\s+)?(?:graph|diagram|flow)\b/i;
const SYMBOL = /^[A-Za-z_$~][\w$~]*(?:(?:::|\.)[A-Za-z_$~][\w$~]*)*$/;

/** Uses citations from rendered Markdown and ignores link-like text inside code examples. */
function citedCode(turn: TurnEntry) {
  const files = new Set<string>();
  const directories = new Set<string>();
  const symbols = new Set<string>();
  const cwd = normalizeFsPath(turn.cwd);
  const { stages, blocks } = segment(turn.answer);
  for (const prose of [...stages.map(({ title }) => title), ...blocks.map(({ text }) => text)]) {
    for (const { label, target } of mask(prose).links) {
      const loc = parseTarget(target, turn.cwd);
      if (!loc || !isCodeFile(loc.path)) continue;
      const path = normalizeFsPath(loc.path);
      files.add(path);

      const parent = path.slice(0, path.lastIndexOf('/'));
      if (parent && parent !== cwd && `${parent}/` !== cwd) directories.add(parent);
      const name = label.trim().replace(/\([^()]*\)$/, '').replace(/<[^<>]*>$/, '');
      const file = path.slice(path.lastIndexOf('/') + 1);
      const symbol = name.split(/::|\./).at(-1)!;
      if (symbol.length >= 3 && name !== file && SYMBOL.test(name)) symbols.add(symbol);
    }
  }
  return { files, directories, symbols };
}

/** Keeps provider session IDs from colliding and treats anonymous turns as standalone graphs. */
function sameSession(a: TurnLog, b: TurnLog): boolean {
  return Boolean(a.sessionId) && a.sessionId === b.sessionId && a.provider === b.provider;
}

/** Shares a graph when the new turn cites related code from the same session and asks for no reset. */
export function areTurnsRelated(previous: readonly TurnLog[], next: TurnLog): boolean {
  if (previous.length === 0) return true;
  if (NEW_GRAPH.test(next.prompt)) return false;
  const upcoming = citedCode(next);
  if (!upcoming.files.size) return false;
  return previous.some((turn) => {
    if (!sameSession(turn, next)) return false;
    const existing = citedCode(turn);
    for (const path of upcoming.files) if (existing.files.has(path)) return true;
    for (const directory of upcoming.directories) if (existing.directories.has(directory)) return true;
    if (normalizeFsPath(turn.cwd) === normalizeFsPath(next.cwd)) {
      for (const symbol of upcoming.symbols) if (existing.symbols.has(symbol)) return true;
    }
    return false;
  });
}

/** Splits chronological turns into contiguous graphs, using the first turn as each graph's anchor. */
export function groupSessionTurns(turns: readonly TurnLog[]): TurnLog[][] {
  const groups: TurnLog[][] = [];
  for (const turn of turns) {
    const group = groups.at(-1);
    if (group && areTurnsRelated(group, turn)) group.push(turn);
    else groups.push([turn]);
  }
  return groups;
}

/** Restores prior turns only from the target session and avoids repeating retained copies. */
function withHistory(turns: readonly TurnLog[], target: TurnLog): TurnLog[] {
  if (!target.sessionId) return [target];
  const retained = turns.filter((turn) => sameSession(turn, target));
  /** Includes time and normalized cwd because users can submit the same prompt more than once. */
  const key = (turn: TurnEntry) => JSON.stringify([turn.timestamp, normalizeFsPath(turn.cwd), turn.prompt.trim(), turn.answer.trim()]);
  const seen = new Set(retained.map(key));
  const recovered: TurnLog[] = [];
  for (const { history } of retained) {
    for (const turn of history ?? []) {
      const id = key(turn);
      if (seen.has(id)) continue;
      seen.add(id);
      recovered.push({ ...turn, provider: target.provider, sessionId: target.sessionId });
    }
  }
  const all = [...recovered, ...retained];
  return all.every(({ timestamp }) => timestamp !== undefined)
    ? all.sort((a, b) => a.timestamp! - b.timestamp!)
    : all;
}

/** Builds the latest graph in the selected session with one Markdown section per related question. */
export function combineSessionTurns(turns: readonly TurnLog[]): TurnLog | undefined {
  const target = turns.at(-1);
  if (!target) return undefined;
  // 1. Unpack any recovered history and split the session into contiguous related groups.
  const active = groupSessionTurns(withHistory(turns, target)).at(-1)!;
  if (active.length === 1) return active[0];

  // 2. Merge multiple related turns into "Q1: ... · Q2: ..." with nested ## sections.
  const targetCwd = normalizeFsPath(target.cwd);
  const questions = active.map(({ prompt }) => prompt.replace(/\s+/g, ' ').trim());
  const answer = active.map((turn, index) => {
    const cwd = normalizeFsPath(turn.cwd) === targetCwd ? undefined : turn.cwd;
    return `## ${index + 1}. ${questions[index]}\n\n${nestSessionAnswer(turn.answer, cwd)}`;
  }).join('\n\n---\n\n');
  return {
    ...target,
    prompt: questions.map((question, index) => `Q${index + 1}: ${question}`).join(' · '),
    answer,
  };
}
