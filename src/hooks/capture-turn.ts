// Entry point for AI agent hooks (runs once on prompt submit, and again when the agent finishes).
// On submit: injects LINK_INSTRUCTION and saves a pending prompt ticket via turn-storage.ts.
// On stop: pairs the ticket with the final answer (direct or from read-transcript-turns.ts) and saves a TurnLog.
import { rmSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import type { AgentProvider, TurnLog } from '../graph/flow-types.ts';
import { asObject, LINK_INSTRUCTION, originalPrompt, readTranscript, text, time, type TranscriptTurn } from './read-transcript-turns.ts';
import { evictedTurns, findPrompt, recoverHistory, savePrompt, saveTurn, sessionKey, type PendingTurn } from './turn-storage.ts';

const POLL_MS = 2_500;
const MAX_INPUT_BYTES = 10 * 1024 * 1024;

/** Reads one bounded JSON payload and releases stdin if the caller leaves it open. */
async function readPayload(): Promise<Record<string, unknown>> {
  if (process.stdin.isTTY) return {};
  const timeout = setTimeout(() => process.stdin.destroy(), POLL_MS);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > MAX_INPUT_BYTES) return {};
      chunks.push(chunk);
    }
    return asObject(JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')));
  } finally {
    clearTimeout(timeout);
  }
}

/** Sees whether a transcript answer belongs to the submitted turn. */
function matchesTurn(candidate: TranscriptTurn, pending: PendingTurn, stopAt: number, provider: AgentProvider): boolean {
  const { prompt, startedAt, finishedAt, turnId } = candidate;
  if (finishedAt === undefined || finishedAt < pending.timestamp || finishedAt > stopAt + POLL_MS) return false;
  if (pending.turnId && turnId) return pending.turnId === turnId;
  const samePrompt = prompt === originalPrompt(pending.prompt);
  if (startedAt !== undefined && startedAt > stopAt) return false;
  // A Copilot final event can be present before the matching user record is available.
  return samePrompt || (provider === 'copilot' && prompt === undefined && finishedAt <= stopAt);
}

/** Polls briefly for a delayed final answer and keeps earlier transcript turns available for recovery. */
async function findAnswer(
  transcript: string | undefined, provider: AgentProvider, pending: PendingTurn, stopAt: number,
): Promise<{ answer?: string; turns: TranscriptTurn[] }> {
  if (!transcript || !isAbsolute(transcript)) return { turns: [] };
  const deadline = performance.now() + POLL_MS;
  do {
    const turns = await readTranscript(transcript, provider);
    for (let i = turns.length - 1; i >= 0; i--) {
      if (matchesTurn(turns[i], pending, stopAt, provider)) return { answer: turns[i].answer, turns };
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await delay(Math.min(100, remaining));
  } while (performance.now() < deadline);
  return { turns: [] };
}

/** Translates the provider event and keeps prompt injection independent of local storage. */
async function handleHook(
  provider: AgentProvider, event: string | undefined, payload: Record<string, unknown>, directory?: string,
): Promise<object> {
  // Copilot runs a separate transform hook before submit to append LINK_INSTRUCTION to the prompt.
  if (provider === 'copilot' && event === 'userPromptTransformed') {
    const prompt = text(payload.transformedPrompt);
    if (!prompt || prompt.endsWith(`\n\n${LINK_INSTRUCTION}`)) return {};
    return { modifiedTransformedPrompt: `${prompt}\n\n${LINK_INSTRUCTION}` };
  }

  const submitted = event === 'UserPromptSubmit' || (provider === 'copilot' && event === 'userPromptSubmitted');
  const stopped = event === 'Stop' || (provider === 'copilot' && event === 'agentStop');
  if (!submitted && !stopped) return {};

  // VS Code Copilot Chat also executes .claude/settings.local.json with camelCase sessionId/transcriptPath.
  // Require snake_case session_id for Claude Code and Codex so Copilot turns never create false Claude tickets.
  const transcript = text(payload.transcript_path) ?? (provider === 'copilot' ? text(payload.transcriptPath) : undefined);
  if (provider !== 'copilot' && (payload.session_id === undefined || payload.transcriptPath !== undefined || transcript?.includes('/.copilot/'))) {
    return {};
  }

  const sessionId = provider === 'copilot'
    ? (text(payload.sessionId) ?? text(payload.session_id))
    : text(payload.session_id);
  const turnId = text(payload.turn_id);
  const timestamp = time(payload.timestamp) ?? Date.now();
  // Phase 1 (Start of turn): save the prompt in .pending/ so the later Stop run can pair it with the answer.
  if (submitted) {
    const prompt = text(payload.prompt);
    const cwd = text(payload.cwd) ?? process.cwd();
    if (directory && sessionId && prompt) {
      try {
        savePrompt(directory, sessionKey(provider, sessionId), { prompt, cwd, timestamp, turnId, provider });
      } catch {
        // A storage failure should still let the provider receive its link instruction.
      }
    }
    // Copilot's camelCase event discards command output. Its legacy Local hook consumes this context.
    return prompt && event === 'UserPromptSubmit'
      ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: LINK_INSTRUCTION } }
      : {};
  }

  // Phase 2 (End of turn): match the pending ticket, get the final answer, and write the completed TurnLog.
  if (!directory || !sessionId) return {};
  const scope = sessionKey(provider, sessionId);
  const pending = findPrompt(directory, scope, timestamp, turnId);
  if (!pending) return {};
  const evicted = evictedTurns(directory, scope);
  const direct = text(payload.last_assistant_message);
  // Use the direct answer if provided; otherwise poll the provider's .jsonl transcript file.
  const result = direct
    ? { answer: direct, turns: evicted.size && transcript && isAbsolute(transcript) ? await readTranscript(transcript, provider) : [] }
    : await findAnswer(transcript, provider, pending.turn, timestamp);

  if (result.answer) {
    const { prompt, cwd, timestamp: startedAt } = pending.turn;
    const history = recoverHistory(evicted, startedAt, result.turns);
    const log: TurnLog = { prompt, answer: result.answer, cwd, timestamp: startedAt, provider, sessionId };
    if (history.length) log.history = history;
    saveTurn(directory, scope, pending.turn, log);
  }
  rmSync(pending.path, { force: true });
  return {};
}

/** Parses explicit provider and storage settings while keeping every failure nonblocking. */
async function main() {
  let output: object = {};
  try {
    const { values } = parseArgs({ options: {
      provider: { type: 'string' },
      event: { type: 'string' },
      'log-dir': { type: 'string' },
    } });
    const provider = values.provider;
    if (provider === 'copilot' || provider === 'claude' || provider === 'codex') {
      const payload = await readPayload();
      const event = text(payload.hook_event_name) ?? values.event;
      const directory = values['log-dir'] ?? process.env.CLEAR_FLOW_LOG_DIR;
      output = await handleHook(provider, event, payload, directory && isAbsolute(directory) ? directory : undefined);
    }
  } catch {
    // Hooks fail open and never print prompts, transcript paths, or diagnostics to the agent.
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

void main();
