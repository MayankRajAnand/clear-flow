/**
 * build-anchor-cards.ts turns an AI answer into source-linked cards and explanation bullets.
 * It uses ../markdown/markdown-parser.ts to split the answer into stages, mask and restore
 * inline Markdown, and parse file and line citations.
 * It resolves Markdown citations against trusted workspace files and document symbols,
 * promotes connected data files, and keeps prose without a card in the caption or stage notes.
 * The result is a card preview that the edge resolver can connect later.
 */
import type { CodeIntel, Decl, Env, FlowModel, FlowNode, Inline, Loc, TurnEntry } from '../flow-types.ts';
import { isCodeFile } from '../is-code-file.ts';
import { inlines, mask, parseCitation, segment, type Block } from '../markdown/markdown-parser.ts';

// Match qualified symbol names and extract possible names from prose labels.
const IDENTIFIER = /^[A-Za-z_$~][\w$~]*(?:(?:::|\.)[A-Za-z_$~][\w$~]*)*$/;
const IDENT_WORDS = /[A-Za-z_$~][\w$~]{2,}/g;
// The Markdown parser replaces each link with a token containing its citation index.
const LINK_TOKEN = /\u0002(\d+)\u0002/g;
const LEADING_LINK = /^(?:\*\*|__)?\u0002(\d+)\u0002/;

/** Gets the unqualified symbol name from a name such as `App.render` or `App::render`. */
function shortName(name: string) {
  return name.split(/::|\./).at(-1) ?? name;
}

/** Removes a trailing argument list so `render(options)` can match `render`. */
function withoutArguments(label: string) {
  return label.trim().replace(/\([^()]*\)$/, '');
}

/** Recognizes filename labels such as `src/App.ts:15`, which are resolved by their target line. */
function namesFile(name: string, path: string) {
  const fileLabel = name.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?(?:-\d+)?)$/i, '').split(/[\\/]/).at(-1);
  return path.split('/').at(-1) === fileLabel;
}

/** Resolves a symbol name or phrase, using an explicit line to break ties or find the enclosing declaration. */
function resolveDeclaration(name: string, loc: Loc, hasLine: boolean, fileLabel: boolean, symbols: Decl[]): Decl | undefined {
  const containing = hasLine ? symbols.filter((decl) => decl.start <= loc.line && loc.line <= (decl.end ?? decl.start)) : [];

  if (!fileLabel) {
    const exact = symbols.filter((decl) => decl.name === name && shortName(name) !== name);
    const words = IDENTIFIER.test(name) ? [shortName(name)] : name.match(IDENT_WORDS) ?? [];
    const matches = exact.length ? exact : symbols.filter((decl) => words.includes(shortName(decl.name)));
    if (matches.length === 1) return matches[0];
    if (matches.length) {
      const atLine = matches.filter((decl) => containing.includes(decl));
      return atLine.length === 1 ? atLine[0] : undefined;
    }
  }

  // Prefer the innermost declaration and leave equally specific ranges ambiguous.
  const width = (decl: Decl) => (decl.end ?? decl.start) - decl.start;
  const [inner, next] = containing.sort((a, b) => width(a) - width(b));
  return inner && (!next || width(inner) < width(next)) ? inner : undefined;
}

/** Holds the facts for one cited link, including its card and any specific line inside that card. */
interface Citation {
  loc: Loc;
  node?: FlowNode;
  site?: { label: string; loc: Loc };
  data?: DataFile;
  exists: boolean;
}

/** Tracks all cited lines in a data file so references can promote it to a single card. */
interface DataFile {
  label: string;
  loc: Loc;
  lines: Set<number>;
  promoted: boolean;
  node?: FlowNode;
}

/** Creates an empty card at the declaration start or, when only the citation is known, at the cited line. */
function nodeFor(label: string, loc: Loc, stage: number, status: FlowNode['status'], decl?: Decl): FlowNode {
  const line = decl?.start ?? loc.line;
  const id = `${loc.path}#${line}`;
  return {
    id: status === 'resolved' ? id : `${id}:${status}`,
    title: decl?.name ?? label,
    loc: { path: loc.path, line },
    endLine: decl?.end,
    symbolKind: decl?.symbolKind,
    lane: 0,
    stage,
    status,
    bullets: [],
    calls: [],
  };
}

/** Removes a repeated card link from the start of a bullet while preserving the remaining formatting. */
function stripLeadingLink(text: Inline[]) {
  if (text[0]?.kind !== 'link') return text;
  const rest = text.slice(1);
  const first = rest[0];
  if (first?.kind === 'text' || first?.kind === 'bold') {
    first.text = first.text.replace(/^\s*(?:[:;,—–]\s*)?/, '');
    if (!first.text) rest.shift();
  }
  return rest;
}

/** Builds the card preview from Markdown and workspace facts. Verified references can also promote a cited data file. */
export function buildCards(turn: TurnEntry, env: Env, intel?: Pick<CodeIntel, 'references'>): FlowModel {
  const { stages, blocks } = segment(turn.answer);
  const model: FlowModel = {
    question: turn.prompt,
    caption: [],
    lanes: [],
    stages: stages.map(({ title }) => ({ title, notes: [] })),
    nodes: [],
    edges: [],
    callouts: [],
    notCode: [],
  };
  // Cache workspace lookups by path and share cards across repeated citations.
  const files = new Map<string, { exists: boolean; symbols?: Decl[]; code: boolean } | undefined>();
  const nodes = new Map<string, FlowNode>();
  const dataFiles = new Map<string, DataFile>();
  let introOwner: FlowNode | undefined;

  /** Checks the trusted root before reading file facts, then finds a code card or records a data citation. */
  function cite(label: string, target: string, stage: number): Citation | undefined {
    const parsed = parseCitation(target, turn.cwd);
    if (!parsed) return undefined;
    const { loc, hasLine } = parsed;
    if (!files.has(loc.path)) {
      if (env.repoOf(loc.path)) {
        const exists = env.exists(loc.path);
        const code = isCodeFile(loc.path);
        const symbols = exists && code ? env.symbols?.(loc.path) : undefined;
        files.set(loc.path, { exists, symbols, code });
      } else files.set(loc.path, undefined);
    }
    const file = files.get(loc.path);
    if (!file) return undefined;
    if (!file.code) {
      if (!file.exists) return undefined;
      let data = dataFiles.get(loc.path);
      if (!data) {
        data = { label, loc, lines: new Set(), promoted: false };
        dataFiles.set(loc.path, data);
      }
      data.lines.add(loc.line);
      return { loc, exists: true, data };
    }

    const name = withoutArguments(label);
    const fileLabel = namesFile(name, loc.path);
    const decl = resolveDeclaration(name, loc, hasLine, fileLabel, file.symbols ?? []);
    const missingSymbol = file.symbols && !hasLine && !fileLabel && IDENTIFIER.test(name);
    const status = decl ? 'resolved' : !file.exists || missingSymbol ? 'unresolved' : 'site';
    const candidate = nodeFor(label, loc, stage, status, decl);
    // Symbols declared on one line share navigation coordinates but need separate cards.
    if (decl && file.symbols?.some((other) => other.start === decl.start && other.name !== decl.name)) {
      candidate.id += `:${decl.name}`;
    } else if (missingSymbol && !decl) {
      candidate.id += `:${name}`;
    }
    const node = nodes.get(candidate.id) ?? candidate;
    nodes.set(node.id, node);
    const site = decl && hasLine && decl.start < loc.line && loc.line <= (decl.end ?? decl.start)
      ? { label: `line ${loc.line} · ${label}`, loc }
      : undefined;
    return { loc, node, site, exists: file.exists };
  }

  /** Finds the resolved citation records used in one masked sentence or arrow endpoint. */
  function refsIn(fragment: string, citations: (Citation | undefined)[]) {
    return [...fragment.matchAll(LINK_TOKEN)].flatMap((match) => citations[Number(match[1])] ?? []);
  }

  /** Resolves a block's links, splits its sentences, and carries a colon-led paragraph's owner into its list. */
  function prepareBlock(block: Block) {
    const masked = mask(block.text);
    const citations = masked.links.map(({ label, target }) => cite(label, target, block.stage));
    if (block.kind === 'para') {
      const owners = new Set(citations.flatMap((ref) => ref?.node && ref.node.status !== 'unresolved' ? [ref.node] : []));
      introOwner = block.text.endsWith(':') && owners.size === 1 ? [...owners][0] : undefined;
    }
    const owner = block.introColon ? introOwner : undefined;
    const sentences = masked.text.split(/(?<=[.!?])\s+(?=[A-Z\u0001\u0002*]|__)/);
    return sentences.map((fragment, index) => {
      const refs = refsIn(fragment, citations);
      if (owner || refs.some((ref) => ref.node && ref.node.status !== 'unresolved')) {
        for (const { data } of refs) {
          if (data) data.promoted = true;
        }
      }
      const code = index === sentences.length - 1 && block.code.length ? block.code : undefined;
      return { fragment, masked, citations, owner, stage: block.stage, refs, code };
    });
  }

  // Process each section in reading order, including citations in the heading itself.
  const byStage = stages.map((): Block[] => []);
  for (const block of blocks) byStage[block.stage].push(block);
  const fragments = byStage.flatMap((section, stage) => {
    introOwner = undefined;
    const title = stages[stage].title;
    if (title && mask(title).links.length) {
      section.unshift({ stage, kind: 'para', text: title, code: [], introColon: false });
    }
    return section.flatMap(prepareBlock);
  });

  // An arrow can connect a data citation to a bare symbol whose declaration was cited elsewhere.
  const declarations = [...nodes.values()].filter((node) => node.status === 'resolved');
  for (const { fragment, masked, citations, refs } of fragments) {
    if (!fragment.includes('→') || !refs.some(({ data }) => data && !data.promoted)) continue;
    const endpoints = fragment.split('→');
    for (const [index, endpoint] of endpoints.entries()) {
      const tokens = inlines(endpoint, masked, () => undefined);
      if (tokens.some(({ kind }) => kind === 'link')) continue;
      const text = tokens.map((token) => token.text).join('').trim();
      const name = withoutArguments(text.replace(/[.!?]$/, ''));
      if (!IDENTIFIER.test(name)) continue;
      const matches = declarations.filter(({ title }) => title === name || shortName(title) === name);
      if (matches.length !== 1) continue;
      for (const neighbor of [endpoints[index - 1], endpoints[index + 1]]) {
        if (!neighbor) continue;
        for (const { data } of refsIn(neighbor, citations)) {
          if (data) data.promoted = true;
        }
      }
    }
  }

  // Verified references inside a cited declaration can also connect a data file to the flow.
  const references = intel?.references?.bind(intel);
  if (references) {
    for (const data of dataFiles.values()) {
      if (data.promoted) continue;
      data.promoted = [...data.lines].some((line) => references(`${data.loc.path}#${line}`).some((site) =>
        declarations.some((node) => node.loc.path === site.path && node.loc.line <= site.line
          && site.line <= (node.endLine ?? node.loc.line))));
    }
  }

  // Now that data promotion is settled, attach bullets and emit cards in first-citation order.
  const orderedCards = new Set<FlowNode>();
  for (const { fragment, masked, citations, refs, owner, stage, code } of fragments) {
    const cards = new Map<FlowNode, NonNullable<Citation['site']>[]>();
    for (const ref of refs) {
      let node = ref.node;
      const data = ref.data;
      if (data?.promoted) {
        data.node ??= { ...nodeFor(data.label, data.loc, stage, 'resolved'), symbolKind: 'data' };
        node = data.node;
      }
      if (!node) continue;
      orderedCards.add(node);
      const sites = cards.get(node) ?? [];
      if (ref.site) sites.push(ref.site);
      cards.set(node, sites);
    }
    if (!cards.size && owner) cards.set(owner, []);

    const leading = fragment.match(LEADING_LINK);
    const ref = leading && citations[Number(leading[1])];
    const self = ref && (ref.node ?? ref.data?.node);
    let text = inlines(fragment, masked, (i) => {
      const ref = citations[i];
      return ref?.exists ? ref.loc : undefined;
    });
    if (self && cards.size === 1 && cards.has(self)) text = stripLeadingLink(text);
    const plain = text.map((token) => token.text).join('').trim();
    if (!cards.size) {
      if (plain) (stage === 0 ? model.caption : model.stages[stage].notes).push(text);
      continue;
    }

    // Drop short dangling lead-ins while keeping any attached code sample or clickable source line.
    const keepText = /[^\s.!?:;,—–]/.test(plain) && (!plain.endsWith(':') || plain.split(/\s+/).length > 10);
    for (const [card, sites] of cards) {
      if (keepText || code || sites.length) card.bullets.push({ text: keepText || code ? text : [], code, site: sites[0] });
      for (const site of sites.slice(1)) card.bullets.push({ text: [], site });
    }
  }

  model.nodes = [...orderedCards];
  if (model.nodes.length) model.lanes = [''];
  model.notCode = [...dataFiles.values()].filter((data) => !data.promoted).map(({ label, loc }) => ({ label, loc }));
  return model;
}
