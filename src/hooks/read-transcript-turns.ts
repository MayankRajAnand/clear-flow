// Reads and normalizes each AI provider's .jsonl chat log (transcript) into uniform { prompt, answer } turns.
// Used when a Stop hook omits the final answer or when pruned turns need to be recovered into log.history.
// Also defines LINK_INSTRUCTION so the AI formats code references as [identifier](path) for graph building.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { AgentProvider } from '../graph/flow-types.ts';

const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;

export const LINK_INSTRUCTION = 'For every function, class, or file from this repository that you mention, you must link it to its workspace-relative file path (e.g. `[AppController](src/app/AppController.ts)`), never plain backticks or a bare name.';

export interface TranscriptTurn {
  prompt?: string;
  answer: string;
  startedAt?: number;
  finishedAt?: number;
  turnId?: string;
}

interface Message {
  role: 'user' | 'assistant' | 'reset' | 'discard';
  text?: string;
  timestamp?: number;
  turnId?: string;
}

/** Accepts only objects before accessing fields from a JSON record. */
export function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Returns nonblank text without changing its Markdown formatting. */
export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** Normalizes the providers' millisecond and ISO timestamps. */
export function time(value: unknown): number | undefined {
  const timestamp = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isSafeInteger(timestamp) && timestamp >= 0 && timestamp <= 8.64e15 ? timestamp : undefined;
}

/**
 * Matches the editor context block an IDE extension prepends: a "# Context from my IDE setup:" header at the very
 * start, then a "## My request for <product>:" heading, then the user's real request (captured).
 * Anchored to the start and tolerant of product name, spacing and CRLF; anything that doesn't match is left untouched.
 */
const IDE_WRAPPER = /^# Context from my IDE setup:[\s\S]*?\n## My request for [^\n:]+:[ \t]*(?:\r?\n|$)([\s\S]*)$/;

/** Removes the suffix our Copilot prompt transformer appends and the editor context an IDE extension prepends. */
export function originalPrompt(prompt: string): string {
  let clean = prompt.trim();
  const suffix = `\n\n${LINK_INSTRUCTION}`;
  if (clean.endsWith(suffix)) clean = clean.slice(0, -suffix.length).trimEnd();
  const request = IDE_WRAPPER.exec(clean)?.[1]?.trim();
  return request || clean;
}

/** Joins supported text blocks, ignoring metadata and rejecting tool-result prompts upstream. */
function blockText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return text(value);
  const blocks = value.map(asObject);
  return text(blocks.filter(({ type }) => type === 'text' || type === 'Text' || type === 'input_text' || type === 'output_text')
    .map((block) => text(block.text) ?? '').join('\n'));
}

/** Extracts top-level prompt and answer records from Copilot's event stream. */
function copilotMessage(record: Record<string, unknown>): Message | undefined {
  const data = asObject(record.data);
  if (data.parentToolCallId) return;
  const timestamp = time(record.timestamp);
  if (record.type === 'user.message' || record.type === 'user_message') {
    return { role: 'user', text: text(data.content), timestamp };
  }
  if (record.type === 'assistant.message' && data.phase === 'final_answer') {
    return { role: 'assistant', text: text(data.content), timestamp };
  }
}

/** Reads Claude conversation messages while excluding sidechains, tool results and progress. */
function claudeMessage(record: Record<string, unknown>): Message | undefined {
  if (record.isSidechain || record.isMeta || record.isCompactSummary) return;
  const message = asObject(record.message);
  const blocks: unknown[] = Array.isArray(message.content) ? message.content : [];
  const timestamp = time(record.timestamp);
  if (record.type === 'user' && !record.toolUseResult && !blocks.some((block) => asObject(block).type === 'tool_result')) {
    const userText = blockText(message.content);
    if (record.rowSource === 'harness' || userText?.startsWith('[Request interrupted by user')) {
      return { role: 'discard' };
    }
    return { role: 'user', text: userText, timestamp };
  }
  if (record.type === 'assistant') {
    const usingTool = message.stop_reason === 'tool_use' || blocks.some((block) => asObject(block).type === 'tool_use');
    // A tool call invalidates any earlier progress text from this response.
    return { role: 'assistant', text: usingTool ? undefined : blockText(message.content), timestamp };
  }
}

/** Uses Codex user events and explicit final answers or the completed-turn payload. */
function codexMessage(record: Record<string, unknown>): Message | undefined {
  const payload = asObject(record.payload);
  const timestamp = time(record.timestamp);
  const turnId = text(payload.turn_id);
  if (record.type === 'event_msg') {
    if (payload.type === 'task_started' || payload.type === 'turn_started') {
      return { role: 'reset', timestamp, turnId };
    }
    if (payload.type === 'turn_aborted') return { role: 'discard' };
    if (payload.type === 'user_message') return { role: 'user', text: text(payload.message), timestamp };
    if (payload.type === 'item_completed') {
      const item = asObject(payload.item);
      if (item.type === 'UserMessage') return { role: 'user', text: blockText(item.content), timestamp, turnId };
      if (item.type === 'AgentMessage' && item.phase === 'final_answer' && !item.delivery) {
        return { role: 'assistant', text: blockText(item.content), timestamp, turnId };
      }
    }
    if (payload.type === 'task_complete' || payload.type === 'turn_complete') {
      if (payload.error) return { role: 'discard' };
      const answer = text(payload.last_agent_message);
      if (answer) return { role: 'assistant', text: answer, timestamp, turnId };
    }
  }
  if (record.type === 'response_item' && payload.type === 'message'
      && payload.role === 'assistant' && payload.phase === 'final_answer') {
    return { role: 'assistant', text: blockText(payload.content), timestamp };
  }
}

/** Pairs each prompt with its last answer and tolerates malformed or partially written lines. */
function parseTurns(source: string, provider: AgentProvider): TranscriptTurn[] {
  const parse = { copilot: copilotMessage, claude: claudeMessage, codex: codexMessage }[provider];
  const turns: TranscriptTurn[] = [];
  let prompt: Message | undefined;
  let answer: Message | undefined;
  let turnId: string | undefined;

  /** Saves the preceding pair before resetting the transcript cursor. */
  const finish = () => {
    if (answer?.text) turns.push({
      prompt: prompt?.text && originalPrompt(prompt.text),
      answer: answer.text,
      startedAt: prompt?.timestamp,
      finishedAt: answer.timestamp,
      turnId: answer.turnId ?? turnId,
    });
    answer = undefined;
  };
  for (const line of source.replace(/^\uFEFF/, '').split('\n')) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const message = parse(asObject(record));
    if (!message) continue;
    if (message.role === 'assistant') {
      answer = message;
    } else {
      if (message.role === 'discard') answer = undefined;
      finish();
      prompt = message.role === 'user' ? message : undefined;
      if (message.role !== 'user' || message.turnId) turnId = message.turnId;
    }
  }
  finish();
  return turns;
}

/** Reads a bounded tail of a regular file so large sessions and special files stay off the hook's hot path. */
export async function readTranscript(path: string, provider: AgentProvider): Promise<TranscriptTurn[]> {
  try {
    const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size === 0) return [];
      const length = Math.min(stat.size, MAX_TRANSCRIPT_BYTES);
      const offset = stat.size - length;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, offset);
      const source = buffer.toString('utf8', 0, bytesRead);
      const firstBreak = source.indexOf('\n');
      if (offset && firstBreak < 0) return [];
      return parseTurns(offset ? source.slice(firstBreak + 1) : source, provider);
    } finally {
      await file.close();
    }
  } catch {
    return [];
  }
}
