/**
 * markdown-parser.ts turns raw AI answers into structured sections, masked text, inline UI tokens, and file citations.
 *
 * How the pipeline works:
 * 1. `segment(markdown)` splits the answer into high-level stages (from headings) and blocks (paragraphs, lists, tables, code fences).
 * 2. `mask(text)` swaps inline code (`...`) and links (`[label](target)`) for indexed placeholders (\u0001n\u0001, \u0002n\u0002)
 *    so sentence/clause splitting won't break on dots or colons inside code or file paths.
 * 3. `inlines(fragment, masked, resolve)` restores a masked fragment into typed `Inline[]` tokens (`text`, `bold`, `code`, `link`) for rendering.
 * 4. `parseTarget(target, cwd)` converts a link target (e.g. `src/run.ts:3` or `file://...#L4`) into a clean `{ path, line }` location.
 */
import type { Inline, Loc } from '../flow-types.ts';

export interface Block {
  /** Index of the section this block belongs to. */
  stage: number;
  kind: 'para' | 'ordered' | 'unordered';
  text: string;
  code: string[];
  /** The list or table follows a paragraph ending in a colon. */
  introColon: boolean;
}

/** Splits masked prose on a Unicode arrow or a spaced ASCII arrow such as `A -> B`. */
export function splitFlowArrows(text: string) {
  return text.split(/→|(?<=\s)->(?=\s)/);
}

// Markdown heading, such as "## Introduction". Captures the # marks and the title separately.
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
// Standalone bold line, such as "**1. Bootstrap**" or "**Message plane**".
const BOLD_HEADING = /^ {0,3}(?:\*\*|__)([^\n*_]+?)(?:\*\*|__):?[ \t]*$/;
// Numbered heading title, such as "1. Analysis", "1) Analysis", or "Step 2".
const NUMBERED = /^(?:\d+[.)](?:\s|$)|step\s+\d+\b)/i;
// List item, such as "- Item" or "1. Item". Captures the marker and the item text.
const ITEM = /^\s*([-*+]|\d+[.)])\s+(.*)$/;
// Opening code fence, such as "```typescript" or "~~~".
const FENCE = /^\s*(`{3,}(?=[^`]*$)|~{3,})/;
// Closing code fence, such as "```" on its own line.
const CLOSING_FENCE = /^\s*(`{3,}|~{3,})\s*$/;
// Table separator below the header, such as "| --- | --- |".
const TABLE_SEPARATOR = /^\s*\|\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;
// Blockquote prefix, such as the "> " in "> Some text".
const QUOTE = /^\s*>[ \t]?/;

/** Finds a closing fence that uses the same marker and is at least as long as the opener. */
function fenceEnd(lines: string[], start: number, opener: string): number {
  const quoted = QUOTE.test(lines[start]);
  let end = start + 1;
  for (; end < lines.length; end++) {
    const line = quoted ? lines[end].replace(QUOTE, '') : lines[end];
    if (line.match(CLOSING_FENCE)?.[1].startsWith(opener)) break;
  }
  return end;
}

/**
 * Finds the heading level that starts a new stage.
 * Uses the shallowest heading level that divides the answer into two or more sections
 * (treating `#` and `##` as top-level), or the shallowest heading present when none repeats.
 */
function stageHeadingLevel(lines: string[]): number {
  const counts = [0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(QUOTE, '');
    const fence = line.match(FENCE);
    if (fence) {
      // A code example can contain headings that look like real sections.
      i = fenceEnd(lines, i, fence[1]);
      continue;
    }
    const heading = line.match(HEADING);
    if (heading) counts[Math.max(2, heading[1].length)]++;
  }
  const repeated = counts.findIndex((count) => count >= 2);
  if (repeated !== -1) return repeated;
  const first = counts.findIndex((count) => count > 0);
  return first !== -1 ? first : 6;
}

/**
 * Breaks a raw Markdown answer into ordered stages (sections) and content blocks.
 * Stage zero holds the introduction before the first stage heading; deeper subheadings stay within their parent stage as bold leads.
 */
export function segment(markdown: string) {
  const lines = markdown.split(/\r\n?|\n/);
  const stageLevel = stageHeadingLevel(lines);
  let hasAtxHeading = false;
  let boldHeadingCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(QUOTE, '');
    const fence = line.match(FENCE);
    if (fence) {
      i = fenceEnd(lines, i, fence[1]);
      continue;
    }
    if (HEADING.test(line)) hasAtxHeading = true;
    else if (BOLD_HEADING.test(line) && !LINK.test(line)) boldHeadingCount++;
    LINK.lastIndex = 0;
  }
  const promoteBoldHeadings = !hasAtxHeading && boldHeadingCount >= 2;

  const stages = [{ title: '', numbered: false }];
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let introColon = false;
  let inTable = false;

  function push(kind: Block['kind'], text: string) {
    blocks.push({ stage: stages.length - 1, kind, text, code: [], introColon: kind !== 'para' && introColon });
  }

  function flushParagraph() {
    if (!paragraph.length) return;
    const text = paragraph.join(' ');
    push('para', text);
    introColon = text.endsWith(':') || BOLD_HEADING.test(text);
    paragraph = [];
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(QUOTE, '');
    const fence = line.match(FENCE);
    if (fence) {
      flushParagraph();
      const end = fenceEnd(lines, i, fence[1]);
      const previous = blocks.at(-1);
      // Keep a code sample with the text it follows in the same section.
      if (previous?.stage === stages.length - 1) {
        const body = lines.slice(i + 1, end);
        if (QUOTE.test(lines[i])) {
          for (let j = 0; j < body.length; j++) body[j] = body[j].replace(QUOTE, '');
        }
        // Remove shared indentation while preserving indentation inside the sample.
        let indent = Infinity;
        for (const codeLine of body) {
          if (codeLine.trim()) indent = Math.min(indent, codeLine.length - codeLine.trimStart().length);
        }
        previous.code.push(body.map((codeLine) => codeLine.slice(indent)).join('\n'));
      }
      i = end;
      inTable = false;
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) {
      flushParagraph();
      const [, hashes, title] = heading;
      // Deeper headings stay inside the current section as bold leads.
      if (hashes.length > stageLevel) push('para', `**${title}**`);
      else stages.push({ title, numbered: NUMBERED.test(title) });
      introColon = false;
      inTable = false;
      continue;
    }

    const boldHeading = promoteBoldHeadings ? line.match(BOLD_HEADING) : null;
    LINK.lastIndex = 0;
    if (boldHeading && !LINK.test(line)) {
      flushParagraph();
      const title = boldHeading[1].trim();
      stages.push({ title, numbered: NUMBERED.test(title) });
      introColon = false;
      inTable = false;
      continue;
    }
    LINK.lastIndex = 0;

    if (!line.trim()) {
      flushParagraph();
      inTable = false;
      continue;
    }
    if (line.trimStart().startsWith('|')) {
      flushParagraph();
      // Start emitting rows after the separator so the header stays out of the flow.
      if (TABLE_SEPARATOR.test(line)) inTable = true;
      else if (inTable) {
        const cells = line.trim().slice(1).split(/(?<!\\)\|/).map((cell) => cell.trim());
        push(/^\d+[.)]?$/.test(cells[0]) ? 'ordered' : 'unordered', cells.filter(Boolean).join(' — '));
      }
      continue;
    }

    inTable = false;
    const item = line.match(ITEM);
    if (item) {
      flushParagraph();
      let text = item[2].trim();
      // Join wrapped lines to this item until another Markdown block starts.
      while (i + 1 < lines.length) {
        const next = lines[i + 1].replace(QUOTE, '');
        if (!/^\s+\S/.test(next) || ITEM.test(next) || FENCE.test(next) || HEADING.test(next)
          || next.trimStart().startsWith('|')) break;
        text += ` ${next.trim()}`;
        i++;
      }
      push(/^\d/.test(item[1]) ? 'ordered' : 'unordered', text);
    } else {
      paragraph.push(line.trim());
    }
  }
  flushParagraph();
  return { stages, blocks };
}

export interface Masked {
  /** Text with code spans as \u0001n\u0001 and links as \u0002n\u0002. */
  text: string;
  codes: string[];
  links: { label: string; target: string }[];
}

// Inline code surrounded by matching runs of backticks, such as "`run()`".
const CODE_SPAN = /(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g;
// Inline link, such as "[run](src/run.ts:3)". Captures the label and target separately.
const LINK = /(?<![\\!])\[([^\[\]\n]+)\]\(\s*(<[^>\n]+>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\s*\)/g;

/**
 * Replaces inline code and Markdown links with indexed placeholders (`\u0001n\u0001` and `\u0002n\u0002`).
 * Why: downstream splitters look for punctuation like `.` or `:`, which would otherwise break inside code snippets or `file.ts:12` links.
 */
export function mask(text: string): Masked {
  const codes: string[] = [];
  const rawCodes: string[] = [];
  const links: Masked['links'] = [];
  // Mask code first so link-like text inside it stays code.
  let masked = text.replace(CODE_SPAN, (span, _ticks: string, code: string) => {
    rawCodes.push(span);
    return `\u0001${codes.push(code.trim()) - 1}\u0001`;
  }).replace(LINK, (_, label: string, target: string) => {
    // Show the code text in labels and preserve literal backticks in file paths.
    const index = links.push({
      label: label.replace(/\u0001(\d+)\u0001/g, (token, n) => codes[Number(n)] ?? token),
      target: target.replace(/\u0001(\d+)\u0001/g, (token, n) => rawCodes[Number(n)] ?? token),
    }) - 1;
    return `\u0002${index}\u0002`;
  });

  // When a sentence links a directory (`[controllers/](src/controllers/)`) and names a file inside it in backticks (`\`appController.jsx\``),
  // pair the backticked filename with the directory so downstream symbol lookup and card resolution can link it.
  const dirTargets = links.map(({ target }) => target.trim()).filter((t) => t.endsWith('/') && !/^[a-z][a-z\d+.-]*:/i.test(t));
  if (dirTargets.length === 1) {
    const dirPrefix = dirTargets[0];
    masked = masked.replace(/\u0001(\d+)\u0001/g, (token, n) => {
      const code = codes[Number(n)] ?? '';
      if (/^[\w.-]+\.[A-Za-z\d]+$/.test(code)) {
        const idx = links.push({ label: code, target: `${dirPrefix}${code}` }) - 1;
        return `\u0002${idx}\u0002`;
      }
      return token;
    });
  }

  return { text: masked, codes, links };
}

/**
 * Restores a masked text fragment into an array of `Inline` tokens (`text`, `bold`, `code`, `link`) for UI rendering.
 * Splits on placeholder markers and bold delimiters (`**`, `__`), looking up saved code/link data from `masked`
 * and resolving link targets to `{ path, line }` via `resolve(index)`.
 */
export function inlines(fragment: string, masked: Masked, resolve: (index: number) => Loc | undefined): Inline[] {
  const tokens: Inline[] = [];
  let bold = false;
  // Keep the delimiters in the split result so we can process placeholders and bold toggles in reading order.
  for (const part of fragment.split(/(\u0001\d+\u0001|\u0002\d+\u0002|\*\*|__)/)) {
    if (!part) continue;
    const index = Number(part.slice(1, -1));
    const code = part.startsWith('\u0001') ? masked.codes[index] : undefined;
    const link = part.startsWith('\u0002') ? masked.links[index] : undefined;
    if (part === '**' || part === '__') bold = !bold;
    else if (code !== undefined) tokens.push({ kind: 'code', text: code });
    else if (link) tokens.push({ kind: 'link', text: link.label, loc: resolve(index) });
    else {
      // Merge adjacent text/bold chunks so the UI doesn't get fragmented spans.
      const kind = bold ? 'bold' : 'text';
      const previous = tokens.at(-1);
      if (previous?.kind === kind) previous.text += part;
      else tokens.push({ kind, text: part });
    }
  }
  return tokens;
}

/** Canonicalizes slashes, trailing separators, and Windows drive letters for cross-platform path matching. */
export function normalizeFsPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/(?<=[^/:])\/+$/, '').replace(/^[a-z]:/i, (drive) => drive.toUpperCase());
}

/**
 * Parses a link target string (like `src/a.ts:12:3`, `file.ts#L7-L9`, or `file:///...`) into a local `{ path, line }` citation.
 * Returns `undefined` for anchors (`#section`), external URLs (`https://...`), or invalid paths without touching the filesystem.
 */
export function parseTarget(target: string, cwd: string): Loc | undefined {
  return parseCitation(target, cwd)?.loc;
}

/** Preserves whether the citation explicitly supplied a line, including line 1. */
export function parseCitation(target: string, cwd: string): { loc: Loc; hasLine: boolean } | undefined {
  let path = target.trim();
  if (path.startsWith('<') && path.endsWith('>')) path = path.slice(1, -1);
  if (path.startsWith('#')) return undefined;
  // Read the first line from a citation like "file.ts:12:3" or "file.ts#L12-L15".
  const suffix = path.match(/#L(\d+)(?:-L?\d+)?$/i) ?? path.match(/:(\d+)(?::\d+)?(?:-\d+)?$/);
  const line = suffix ? Number(suffix[1]) : 1;
  if (suffix) path = path.slice(0, suffix.index);
  if (!Number.isSafeInteger(line) || line < 1) return undefined;

  path = path.replace(/\\/g, '/');
  const fileScheme = path.match(/^(?:file:\/\/|(?:vscode|vscode-insiders|cursor):\/\/file(?=\/))/i);
  const isFileUrl = fileScheme !== null;
  if (fileScheme) {
    path = path.slice(fileScheme[0].length).replace(/^localhost(?=\/)/i, '');
  } else if (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:\//i.test(path)) {
    return undefined;
  }
  try {
    path = decodeURIComponent(path);
  } catch {
    // An unescaped percent sign can be part of a literal filename.
  }
  path = path.replace(/\\/g, '/');
  if (isFileUrl) {
    // Convert file URLs to paths after decoding (e.g. VS Code's `file:///c%3A/...`), keeping drive and UNC roots.
    path = path.replace(/^\/(?=[a-z]:\/)/i, '');
    if (path && !path.startsWith('/') && !/^[a-z]:\//i.test(path)) path = `//${path}`;
  }
  if (!path || path.includes('\0')) return undefined;
  if (!path.startsWith('/') && !/^[a-z]:\//i.test(path)) {
    const root = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!root && !cwd.startsWith('/')) return undefined;
    path = `${root}/${path.replace(/^\.\//, '')}`;
  }
  // Normalize before callers check trusted roots, so `..` cannot bypass a prefix check.
  const rawRoot = path.match(/^(?:[a-z]:\/|\/\/[^/]+\/[^/]+|\/)/i)?.[0];
  if (!rawRoot) return undefined;
  const root = rawRoot.replace(/^[a-z]:/i, (drive) => drive.toUpperCase());
  const parts: string[] = [];
  for (const part of path.slice(rawRoot.length).split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  const normalized = parts.length && !root.endsWith('/') ? `${root}/` : root;
  return { loc: { path: normalized + parts.join('/'), line }, hasLine: suffix !== null };
}

/** Nests an answer under a session question and preserves the original cwd of rewritten citations. */
export function nestSessionAnswer(markdown: string, sourceCwd?: string): string {
  const lines = markdown.split(/\r\n?|\n/);
  const sections: string[] = [];
  let start = 0;

  /** Demotes headings and converts local citations to absolute paths when the session cwd changes. */
  const prose = (end: number) => {
    const nested = lines.slice(start, end).map((line) => {
      const quote = line.match(QUOTE)?.[0] ?? '';
      const body = line.slice(quote.length).replace(HEADING, (_, hashes: string, title: string) =>
        `${'#'.repeat(Math.min(6, hashes.length + 2))} ${title}`);
      return quote + body;
    }).join('\n');
    if (!sourceCwd) return nested;

    const codes: string[] = [];
    /** Restores untouched inline code in link labels, paths and the surrounding text. */
    const restore = (fragment: string) => fragment.replace(/\u0001(\d+)\u0001/g, (token, index) => codes[Number(index)] ?? token);
    const rewritten = nested.replace(CODE_SPAN, (code) => `\u0001${codes.push(code) - 1}\u0001`)
      .replace(LINK, (link, label: string, target: string) => {
        const citation = parseCitation(restore(target), sourceCwd);
        if (!citation) return link;
        const { loc, hasLine } = citation;
        const absolute = encodeURI(loc.path).replace(/[?#]/g, (char) => encodeURIComponent(char));
        const offset = link.indexOf(target, label.length + 3);
        return `${link.slice(0, offset)}<${absolute}${hasLine ? `#L${loc.line}` : ''}>${link.slice(offset + target.length)}`;
      });
    return restore(rewritten);
  };

  for (let i = 0; i < lines.length; i++) {
    const opener = lines[i].replace(QUOTE, '').match(FENCE)?.[1];
    if (!opener) continue;
    const end = fenceEnd(lines, i, opener);
    if (i > start) sections.push(prose(i));
    sections.push(lines.slice(i, end + 1).join('\n'));
    // An incomplete sample can otherwise swallow the next question's heading.
    if (end === lines.length) sections.push(`${QUOTE.test(lines[i]) ? '> ' : ''}${opener}`);
    i = end;
    start = end + 1;
  }
  if (start < lines.length) sections.push(prose(lines.length));
  return sections.join('\n');
}
