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
import { inlines, mask, parseCitation, segment, splitFlowArrows, type Block } from '../markdown/markdown-parser.ts';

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

/** Removes a trailing argument list or parenthetical line note so `render(options)` and `App.ts (line 15)` match cleanly. */
function withoutArguments(label: string) {
  return label.trim().replace(/\s*\([^()]*\)$/, '');
}

/** Recognizes filename labels such as `src/App.ts:15`, which are resolved by their target line. */
function namesFile(name: string, path: string) {
  const fileLabel = name.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?(?:-\d+)?)$/i, '').split(/[\\/]/).at(-1);
  return path.split('/').at(-1) === fileLabel;
}

/** Resolves a symbol name or phrase, using an explicit line or same-sentence inline code hints to break ties. */
function resolveDeclaration(
  name: string,
  loc: Loc,
  hasLine: boolean,
  fileLabel: boolean,
  symbols: Decl[],
  codeHints: readonly string[] = [],
): Decl | undefined {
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
  } else if (!hasLine && symbols.length > 0) {
    const stem = (loc.path.split('/').at(-1) ?? '').replace(/\.[^.]+$/, '').toLowerCase();
    if (codeHints.length > 0) {
      const rawHints = codeHints.map((h) => withoutArguments(h)).filter((h) => IDENTIFIER.test(h));
      const exactHinted = symbols.filter((decl) => rawHints.includes(decl.name) && shortName(decl.name) !== decl.name);
      if (exactHinted.length === 1) return exactHinted[0];

      const hintNames = rawHints.map((h) => shortName(h));
      const hintedDecls = symbols.filter((decl) => hintNames.includes(shortName(decl.name)));
      const stemHint = hintedDecls.find((decl) => shortName(decl.name).toLowerCase() === stem);
      if (stemHint) return stemHint;
      if (hintedDecls.length === 1) return hintedDecls[0];
      if (hintedDecls.length > 1) {
        const enclosing = symbols.filter((decl) =>
          decl.symbolKind === 'class' && hintedDecls.every((h) => decl.start <= h.start && h.start <= (decl.end ?? decl.start)));
        if (enclosing.length === 1) return enclosing[0];
      }
      const stemDecl = symbols.filter((decl) => shortName(decl.name).toLowerCase() === stem);
      if (stemDecl.length === 1) return stemDecl[0];
      if (stem === 'main' || stem === 'index') {
        const entryDecl = symbols.filter((decl) => decl.symbolKind === 'function' && /^(?:initialize|main)$/i.test(shortName(decl.name)));
        if (entryDecl.length === 1) return entryDecl[0];
      }
    } else {
      const stemDecl = symbols.filter((decl) => shortName(decl.name).toLowerCase() === stem);
      if (stemDecl.length === 1) {
        const root = stemDecl[0];
        const allInsideRoot = symbols.every((d) =>
          d === root || (root.start <= d.start && (d.end ?? d.start) <= (root.end ?? root.start)));
        if (allInsideRoot) return root;
      }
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
    ...(decl?.isType && { isType: true }),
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

/** Builds the card preview from Markdown and workspace facts. */
export function buildCards(turn: TurnEntry, env: Env, intel?: Pick<CodeIntel, 'references'>): FlowModel {
  return buildCardDraft(turn, env, intel).model;
}

/** A card mention retains the cited line, which can differ from the declaration start. */
interface Mention {
  node: FlowNode;
  line: number;
}

/** Carries Markdown flow candidates and data citations from the card builder to the edge resolver. */
export interface CardDraft {
  turn: TurnEntry;
  model: FlowModel;
  sequences: { from: Mention; to: Mention }[];
  dataLines: Map<string, Set<number>>;
  referenceIntel?: Pick<CodeIntel, 'references'>;
}

/** Determines whether a declaration is excluded from runtime reference evidence. */
export function isTypeNode(node: FlowNode) {
  return node.isType || node.symbolKind === 'interface' || /\.d\.[cm]?ts$/i.test(node.loc.path);
}

/** Attributes a reference to the narrowest known card span, leaving equally specific spans ambiguous. */
export function referenceHolder(nodes: FlowNode[], site: Loc): FlowNode | undefined {
  let holder: FlowNode | undefined;
  let width = Infinity;
  let ambiguous = false;
  for (const node of nodes) {
    const isWholeFileSite = node.status === 'site' && node.loc.line === 1 && !node.endLine;
    const end = node.endLine ?? (isWholeFileSite ? Number.MAX_SAFE_INTEGER : node.loc.line);
    if (node.loc.path !== site.path || site.line < node.loc.line || site.line > end) continue;
    const span = end - node.loc.line;
    if (span === width) ambiguous = true;
    if (span < width) {
      holder = node;
      width = span;
      ambiguous = false;
    }
  }
  return ambiguous || !holder || isTypeNode(holder) ? undefined : holder;
}

/** Builds the preview plus the citation information used to resolve edges. */
export function buildCardDraft(turn: TurnEntry, env: Env, intel?: Pick<CodeIntel, 'references'>): CardDraft {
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
  function cite(label: string, target: string, stage: number, codeHints: readonly string[] = []): Citation | undefined {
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
    const decl = resolveDeclaration(name, loc, hasLine, fileLabel, file.symbols ?? [], codeHints);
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
    const citations = masked.links.map(({ label, target }) => cite(label, target, block.stage, masked.codes));
    if (block.kind === 'para') {
      const owners = new Set(citations.flatMap((ref) => ref?.node && ref.node.status !== 'unresolved' ? [ref.node] : []));
      introOwner = block.text.endsWith(':') && owners.size === 1 ? [...owners][0] : undefined;
    }
    const owner = block.introColon ? introOwner : undefined;
    const sentences = masked.text.split(/(?<=[.!?])\s+(?=[A-Z\u0001\u0002*]|__)/);
    const tail = sentences.at(-1) ?? '';
    const isPointerSentence = (s: string) =>
      s.replace(LINK_TOKEN, '').replace(/[\s,.;:()&+/—–-]|\b(?:and|see|via|in|at|from|also)\b/gi, '') === '';
    // Codex and Copilot often cite a paragraph in one trailing "See [link]." sentence; give the prose to those cards instead.
    const citedAtEnd = sentences.length > 1 && refsIn(tail, citations).length > 0
      && isPointerSentence(tail)
      && sentences.slice(0, -1).every((sentence) => refsIn(sentence, citations).length === 0);
    const parts = citedAtEnd
      ? [{ fragment: sentences.slice(0, -1).join(' '), refs: refsIn(tail, citations), isPointerOnly: false }]
      : sentences.map((fragment) => ({
          fragment,
          refs: refsIn(fragment, citations),
          isPointerOnly: block.kind === 'para' && sentences.length === 1 && refsIn(fragment, citations).length > 0 && isPointerSentence(fragment),
        }));
    // Keep follow-up sentences inside the same bullet item attached to the card cited at the start of that bullet.
    if (block.kind !== 'para' && parts.length > 1) {
      let activeRefs: Citation[] = [];
      let activeCodeRefs: Citation[] = [];
      for (const part of parts) {
        const partCodeRefs = part.refs.filter((r) => r.node && r.node.status !== 'unresolved');
        if (part.refs.length > 0) {
          if (partCodeRefs.length === 0 && activeCodeRefs.length > 0) {
            for (const { data } of part.refs) {
              if (data) data.promoted = true;
            }
          }
          activeRefs = part.refs;
          if (partCodeRefs.length > 0) activeCodeRefs = partCodeRefs;
        } else if (activeRefs.length > 0) {
          part.refs = activeRefs;
        }
      }
    }
    return parts.map(({ fragment, refs, isPointerOnly }, index) => {
      if (owner || refs.some((ref) => ref.node && ref.node.status !== 'unresolved')) {
        for (const { data } of refs) {
          if (data) data.promoted = true;
        }
      }
      const code = index === parts.length - 1 && block.code.length ? block.code : undefined;
      return { fragment, masked, citations, owner, block, refs, code, isPointerOnly };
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
    const stageFragments = section.flatMap(prepareBlock);
    // When a standalone "See [symbol](path:line)." paragraph follows unclaimed prose/bullets in the same section,
    // attach that preceding explanation to the cited card instead of rendering "See symbol." as the only bullet.
    if (stage > 0) {
      let unclaimedStart = 0;
      for (let i = 0; i < stageFragments.length; i++) {
        const cur = stageFragments[i];
        if (cur.isPointerOnly && i > unclaimedStart) {
          let claimedAny = false;
          for (let j = unclaimedStart; j < i; j++) {
            if (!stageFragments[j].refs.length && !stageFragments[j].owner) {
              stageFragments[j].refs = cur.refs;
              claimedAny = true;
            }
          }
          if (claimedAny) cur.fragment = '';
          unclaimedStart = i + 1;
        } else if (cur.refs.length > 0 || cur.owner) {
          unclaimedStart = i + 1;
        }
      }
    }
    return stageFragments;
  });

  // Find linked cards or unambiguous bare symbols at each arrow endpoint.
  const declarations = [...nodes.values()].filter((node) => node.status !== 'unresolved');
  const arrows = fragments.map(({ fragment, masked, citations }) => {
    const endpoints = splitFlowArrows(fragment);
    if (endpoints.length === 1) return [];
    return endpoints.map((endpoint): Citation[] => {
      const refs = refsIn(endpoint, citations);
      if (refs.length) return refs;
      const tokens = inlines(endpoint, masked, () => undefined);
      if (tokens.some(({ kind }) => kind === 'link')) return [];
      const text = tokens.map((token) => token.text).join('').trim();
      const name = withoutArguments(text.replace(/[.!?]$/, ''));
      if (!IDENTIFIER.test(name)) return [];
      const matches = declarations.filter(({ title }) => title === name || shortName(title) === name);
      return matches.length === 1 ? [{ node: matches[0], loc: matches[0].loc, exists: true }] : [];
    });
  });
  // An arrow can connect a data citation to a bare symbol whose declaration was cited elsewhere.
  for (const endpoints of arrows) {
    for (const [index, endpoint] of endpoints.entries()) {
      if (!endpoint.some(({ node }) => node?.status === 'resolved')) continue;
      for (const { data } of [...(endpoints[index - 1] ?? []), ...(endpoints[index + 1] ?? [])]) {
        if (data) data.promoted = true;
      }
    }
  }

  // Verified references inside a cited declaration can also connect a data file to the flow.
  const references = intel?.references?.bind(intel);
  if (references) {
    for (const data of dataFiles.values()) {
      if (data.promoted) continue;
      data.promoted = [...data.lines].some((line) => references(`${data.loc.path}#${line}`).some((site) =>
        referenceHolder(declarations, site)));
    }
  }

  // Now that data promotion is settled, attach bullets and emit cards in first-citation order.
  const orderedCards = new Set<FlowNode>();
  for (const { fragment, masked, citations, refs, owner, block: { stage }, code } of fragments) {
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

  // Detect unlinked source files or symbols written in plain backticks (`Starter.ts`, `AppController`) so the UI can offer a 1-click re-prompt.
  const linkedNames = new Set<string>();
  for (const n of model.nodes) {
    linkedNames.add(n.title.toLowerCase());
    linkedNames.add(shortName(n.title).toLowerCase());
    const base = n.loc.path.split('/').pop();
    if (base) linkedNames.add(base.toLowerCase());
  }
  for (const nc of model.notCode) {
    linkedNames.add(nc.label.toLowerCase());
    const base = nc.loc.path.split('/').pop();
    if (base) linkedNames.add(base.toLowerCase());
  }
  const unlinkedSet = new Set<string>();
  for (const prose of [...stages.map(({ title }) => title), ...blocks.map(({ text }) => text)]) {
    const m = mask(prose);
    for (const raw of m.codes) {
      const clean = withoutArguments(raw).trim();
      if (!clean || /\s/.test(clean) || /^[a-z][a-z\d+.-]*:/i.test(clean)) continue;
      const base = clean.split('/').pop() ?? clean;
      if (linkedNames.has(clean.toLowerCase()) || linkedNames.has(base.toLowerCase())) continue;
      if (isCodeFile(clean) || (/^[A-Z][a-z\d]+[A-Z][A-Za-z\d]*$/.test(clean) && clean.length >= 6)) {
        unlinkedSet.add(clean);
      }
    }
  }
  if (unlinkedSet.size > 0 && (model.nodes.length === 0 || unlinkedSet.size >= Math.max(2, model.nodes.length))) {
    model.unlinkedMentions = [...unlinkedSet].slice(0, 8);
  }

  const sequences: CardDraft['sequences'] = [];
  let previous: { mention: Mention; block: Block } | undefined;
  /** Records a possible transition. The edge resolver decides whether a gap is justified. */
  function link(from: Mention | undefined, to: Mention | undefined) {
    if (from && to && from.node !== to.node) sequences.push({ from, to });
  }

  /** Maps citations to cards after data-file promotion has finished. */
  function mentions(refs: Citation[]): Mention[] {
    return refs.flatMap(({ node, data, loc }) => {
      const card = node ?? data?.node;
      return card ? [{ node: card, line: loc.line }] : [];
    });
  }

  for (const [index, { refs, block, owner }] of fragments.entries()) {
    const endpoints = arrows[index].map(mentions);
    const cited = endpoints.length ? endpoints.flat() : mentions(refs);
    const prior = previous?.block;
    if (!cited.length) {
      if (block.kind === 'para' && prior?.stage === block.stage && prior.kind !== 'para') previous = undefined;
      continue;
    }
    const sequence = prior && (prior.stage === block.stage
      ? (block.kind === 'ordered' && prior.kind === 'ordered')
        || (block.kind === 'unordered' && block.introColon && prior.kind === 'unordered' && prior.introColon)
        || stages[block.stage].numbered
      : block.stage > prior.stage && stages[block.stage].numbered && stages[prior.stage].numbered
        && stages.slice(prior.stage, block.stage + 1).every((s) => s.numbered));
    if (owner && block.kind === 'unordered') {
      for (const mention of endpoints.length ? cited.slice(0, 1) : cited) link({ node: owner, line: owner.loc.line }, mention);
    } else {
      if (sequence) link(previous?.mention, cited[0]);
      if (!endpoints.length && (sequence || block.kind === 'ordered')) {
        for (let i = 1; i < cited.length; i++) link(cited[i - 1], cited[i]);
      }
    }
    for (let i = 1; i < endpoints.length; i++) link(endpoints[i - 1].at(-1), endpoints[i][0]);
    previous = { mention: cited.at(-1)!, block };
  }

  const dataLines = new Map<string, Set<number>>();
  for (const data of dataFiles.values()) {
    if (data.node) dataLines.set(data.node.id, data.lines);
  }
  return { turn, model, sequences, dataLines, referenceIntel: intel };
}
