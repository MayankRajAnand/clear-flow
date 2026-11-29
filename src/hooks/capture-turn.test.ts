// Exercises the bundled capture CLI using provider payloads and isolated local storage.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentProvider, TurnLog } from '../graph/flow-types.ts';
import { LINK_INSTRUCTION, originalPrompt, readTranscript } from './read-transcript-turns.ts';
import { saveTurn, sessionKey } from './turn-storage.ts';

let bundle: string;
let storage: string;
let temporary: string;

beforeAll(async () => {
  temporary = mkdtempSync(join(tmpdir(), 'clear-flow-hook-'));
  bundle = join(temporary, 'hook-capture.cjs');
  await build({ entryPoints: ['src/hooks/capture-turn.ts'], bundle: true, platform: 'node', target: 'node20', format: 'cjs', outfile: bundle });
});

beforeEach(() => {
  storage = mkdtempSync(join(temporary, 'storage-'));
});

afterEach(() => {
  rmSync(storage, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(temporary, { recursive: true, force: true });
});

/** Invokes the standalone bundle with the same stdin/stdout contract as a provider. */
function invoke(provider: AgentProvider, input: unknown, event?: string, directory = storage): Promise<unknown> {
  const args = [bundle, '--provider', provider, '--log-dir', directory];
  if (event) args.push('--event', event);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: 'pipe' });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => {
      try {
        expect(code).toBe(0);
        expect(stderr).toBe('');
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

/** Reads only completed logs, matching what the extension host will see. */
function logs(): TurnLog[] {
  return readdirSync(storage).filter((name) => name.endsWith('.json')).sort()
    .map((name) => JSON.parse(readFileSync(join(storage, name), 'utf8')) as TurnLog);
}

/** Writes one JSONL record and allows a transcript to be extended while Stop is polling. */
function eventLine(path: string, record: object) {
  appendFileSync(path, `${JSON.stringify(record)}\n`);
}

/** Produces the PascalCase payload shared by Claude Code, Codex and legacy Copilot. */
function payload(hook_event_name: string, details: object = {}) {
  return { hook_event_name, session_id: '../../session', cwd: '/workspace', ...details };
}

describe('agent capture CLI', () => {
  it('recovers the question from prompts wrapped by the Copilot transformer or the Codex IDE extension', () => {
    expect(originalPrompt(`How does auth work?\n\n${LINK_INSTRUCTION}`)).toBe('How does auth work?');
    expect(originalPrompt('# Context from my IDE setup:\n\n## Active file: src/App.ts\n\n## My request for Codex:\nHow does auth work?\n'))
      .toBe('How does auth work?');
    expect(originalPrompt('# Heading\n## My request for Codex:\nkept')).toBe('# Heading\n## My request for Codex:\nkept');
  });

  it('keeps the prompt intact when the IDE wrapper is renamed, malformed or empty', () => {
    const wrapped = (heading: string, request: string) =>
      `# Context from my IDE setup:\r\n\r\n## Active file: a.ts\r\n\r\n${heading}\r\n${request}`;
    expect(originalPrompt(wrapped('## My request for Codex:', 'Why?'))).toBe('Why?');
    expect(originalPrompt(wrapped('## My request for Claude:', 'Why?'))).toBe('Why?');
    expect(originalPrompt(`${wrapped('## My request for Codex:', 'Why?')}\n\n${LINK_INSTRUCTION}`)).toBe('Why?');
    const noRequest = '# Context from my IDE setup:\n\n## Active file: a.ts';
    expect(originalPrompt(noRequest)).toBe(noRequest);
    const emptyRequest = '# Context from my IDE setup:\n\n## My request for Codex:\n';
    expect(originalPrompt(emptyRequest)).toBe(emptyRequest.trim());
  });

  it('appends instructions to the transformed Copilot prompt only once', async () => {
    const data = { prompt: 'Original', transformedPrompt: 'With context' };
    await expect(invoke('copilot', data, 'userPromptTransformed')).resolves.toEqual({
      modifiedTransformedPrompt: `With context\n\n${LINK_INSTRUCTION}`,
    });
    await expect(invoke('copilot', {
      ...data, transformedPrompt: `With context\n\n${LINK_INSTRUCTION}`,
    }, 'userPromptTransformed')).resolves.toEqual({});
    await expect(invoke('copilot', { prompt: 'Missing transform' }, 'userPromptTransformed')).resolves.toEqual({});
    expect(readdirSync(storage)).toEqual([]);
  });

  it('waits for Copilot finals and excludes old answers, commentary and subagents', async () => {
    const transcript = join(storage, 'copilot.jsonl');
    const timestamp = Date.now() - 200;
    const base = { sessionId: 'test', cwd: '/work' };
    eventLine(transcript, { type: 'assistant.message', timestamp: timestamp - 1, data: { phase: 'final_answer', content: 'old' } });
    eventLine(transcript, { type: 'user.message', timestamp, data: { content: `Show me\n\n${LINK_INSTRUCTION}` } });
    eventLine(transcript, { type: 'assistant.message', timestamp, data: { phase: 'commentary', content: 'working' } });
    eventLine(transcript, { type: 'assistant.message', timestamp, data: { phase: 'final_answer', parentToolCallId: 'child', content: 'subagent' } });
    appendFileSync(transcript, '{unparseable}\n');
    await invoke('copilot', { ...base, timestamp, prompt: 'Show me' }, 'userPromptSubmitted');
    const stop = invoke('copilot', { ...base, transcriptPath: transcript, timestamp: timestamp + 100 }, 'agentStop');
    const timer = setTimeout(() => {
      eventLine(transcript, { type: 'assistant.message', timestamp: timestamp + 100, data: { phase: 'final_answer', content: 'Final answer' } });
    }, 180);
    try {
      await expect(stop).resolves.toEqual({});
    } finally {
      clearTimeout(timer);
    }

    expect(logs()).toEqual([{
      provider: 'copilot', sessionId: 'test', prompt: 'Show me', cwd: '/work', answer: 'Final answer', timestamp,
    }]);
    expect(readdirSync(join(storage, '.pending'))).toEqual([]);
    if (process.platform !== 'win32') {
      const [name] = readdirSync(storage).filter((item) => item.endsWith('.json'));
      expect(statSync(join(storage, name)).mode & 0o777).toBe(0o600);
    }
  });

  it.each(['claude', 'copilot', 'codex'] as const)('captures %s direct answers and keeps the pending prompt directory', async (provider) => {
    const timestamp = new Date().toISOString();
    const parameters = provider === 'codex' ? { turn_id: 'turn-1' } : {};
    const submit = await invoke(provider, payload('UserPromptSubmit', { ...parameters, prompt: 'Question', timestamp }));
    expect(submit).toEqual({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: LINK_INSTRUCTION } });
    await invoke(provider, payload('Stop', { ...parameters, last_assistant_message: 'Answer', cwd: '/other' }));
    await invoke(provider, payload('Stop', { ...parameters, last_assistant_message: 'Duplicate answer' }));
    expect(logs()).toEqual([{
      provider, sessionId: '../../session', prompt: 'Question', cwd: '/workspace', answer: 'Answer', timestamp: Date.parse(timestamp),
    }]);
  });

  it('matches simultaneous Codex turns by ID and scopes pending files by provider', async () => {
    const timestamp = Date.now() - 100;
    await Promise.all([
      invoke('codex', payload('UserPromptSubmit', { turn_id: 'one', prompt: 'First', timestamp })),
      invoke('codex', payload('UserPromptSubmit', { turn_id: 'two', prompt: 'Second', timestamp: timestamp + 1 })),
      invoke('claude', payload('UserPromptSubmit', { prompt: 'Claude', timestamp })),
    ]);
    await invoke('codex', payload('Stop', { turn_id: 'wrong', last_assistant_message: 'Wrong' }));
    expect(logs()).toEqual([]);
    await Promise.all([
      invoke('codex', payload('Stop', { turn_id: 'two', last_assistant_message: 'Second answer' })),
      invoke('codex', payload('Stop', { turn_id: 'one', last_assistant_message: 'First answer' })),
      invoke('claude', payload('Stop', { last_assistant_message: 'Claude answer' })),
    ]);
    expect(logs().map(({ provider, prompt, answer }) => [provider, prompt, answer]).sort()).toEqual([
      ['claude', 'Claude', 'Claude answer'], ['codex', 'First', 'First answer'], ['codex', 'Second', 'Second answer'],
    ]);
    expect(readdirSync(join(storage, '.pending'))).toEqual([]);
  });

  it('supersedes an aborted Claude prompt across sessions and ignores Copilot camelCase payloads on Claude hooks', async () => {
    const timestamp = Date.now() - 100;
    // VS Code Copilot Chat cross-invoking .claude/settings.local.json with camelCase sessionId must be ignored.
    await invoke('claude', { hook_event_name: 'UserPromptSubmit', sessionId: 'copilot-sess', prompt: 'From Copilot', timestamp, cwd: '/workspace' });
    expect(readdirSync(storage)).toEqual([]);

    // Aborted prompt in session A followed by a new prompt in session B must clean up session A's pending ticket.
    await invoke('claude', payload('UserPromptSubmit', { session_id: 'sess-a', prompt: 'Aborted', timestamp }));
    await invoke('claude', payload('UserPromptSubmit', { session_id: 'sess-b', prompt: 'Next', timestamp: timestamp + 1 }));
    expect(readdirSync(join(storage, '.pending'))).toHaveLength(1);
    await invoke('claude', payload('Stop', { session_id: 'sess-b', last_assistant_message: 'Done' }));
    await invoke('claude', payload('Stop', { session_id: 'sess-b', last_assistant_message: 'Duplicate' }));
    expect(logs().map(({ prompt }) => prompt)).toEqual(['Next']);
    expect(readdirSync(join(storage, '.pending'))).toEqual([]);
  });

  it('reads Claude transcript finals without capturing tool results, sidechain text, or interrupted turns', async () => {
    const transcript = join(storage, 'claude.jsonl');
    const timestamp = Date.now() - 100;
    const bytes = (message: object) => ({ ...message, timestamp: new Date(timestamp + 5).toISOString() });
    eventLine(transcript, bytes({ type: 'user', message: { content: 'Interrupted Q' } }));
    eventLine(transcript, bytes({ type: 'assistant', message: { content: [{ type: 'text', text: 'Partial' }] } }));
    eventLine(transcript, bytes({ type: 'user', rowSource: 'harness', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }));
    eventLine(transcript, bytes({ type: 'user', message: { content: 'Question' } }));
    eventLine(transcript, bytes({ type: 'assistant', message: { content: [{ type: 'text', text: 'Progress' }, { type: 'tool_use' }] } }));
    eventLine(transcript, bytes({ type: 'user', message: { content: [{ type: 'tool_result', content: 'Tool data' }] } }));
    eventLine(transcript, bytes({ type: 'assistant', message: { content: [{ type: 'text', text: 'Answer' }] } }));
    eventLine(transcript, bytes({ type: 'assistant', isSidechain: true, message: { content: 'Other' } }));
    await invoke('claude', payload('UserPromptSubmit', { prompt: 'Question', timestamp }));
    await invoke('claude', payload('Stop', { transcript_path: transcript }));
    expect(logs().map(({ prompt, answer }) => [prompt, answer])).toEqual([['Question', 'Answer']]);
  });

  it('recovers a Codex final answer and discards transcript turns that aborted or failed', async () => {
    const transcript = join(storage, 'codex.jsonl');
    const started = Date.now() - 100;
    const record = (type: string, details: object) => eventLine(transcript, {
      timestamp: started + 1, type: 'event_msg', payload: { type, ...details },
    });
    record('task_started', { turn_id: 'cancelled' });
    record('user_message', { message: 'Cancelled' });
    record('item_completed', { turn_id: 'cancelled', item: {
      type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'Text', text: 'Cancel this' }],
    } });
    record('turn_aborted', {});
    record('task_started', { turn_id: 'failed' });
    record('user_message', { message: 'Failed' });
    record('task_complete', { turn_id: 'failed', last_agent_message: 'Not final', error: { message: 'Failed' } });
    record('turn_started', { turn_id: 'current' });
    record('item_completed', { turn_id: 'current', item: {
      type: 'UserMessage', content: [{ type: 'text', text: 'Question' }],
    } });
    record('item_completed', { turn_id: 'current', item: {
      type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'Text', text: 'Recovered answer' }],
    } });
    await invoke('codex', payload('UserPromptSubmit', { turn_id: 'current', prompt: 'Question', timestamp: started }));
    await invoke('codex', payload('Stop', { turn_id: 'current', transcript_path: transcript }));
    expect(logs()).toMatchObject([{ prompt: 'Question', answer: 'Recovered answer' }]);
    expect(await readTranscript(transcript, 'codex')).toMatchObject([
      { turnId: 'current', prompt: 'Question', answer: 'Recovered answer' },
    ]);
  });

  it('keeps the latest 100 logs and recovers only previously captured history for the same session', async () => {
    const sessionId = 'retained-session';
    const transcript = join(storage, 'history.jsonl');
    const provider = 'claude';
    const scope = sessionKey(provider, sessionId);
    const timestamp = Date.now() - 1000;
    const cwd = '/previous/workspace';
    const first = { prompt: 'Old prompt', answer: 'Old answer', cwd, timestamp };
    saveTurn(storage, scope, first, { ...first, provider, sessionId });
    for (let i = 1; i <= 100; i++) {
      const other = { prompt: `Question ${i}`, answer: 'Other answer', cwd, timestamp: timestamp + i };
      saveTurn(storage, sessionKey(provider, 'other'), other, { ...other, provider, sessionId: 'other' });
    }
    for (const [at, prompt, answer] of [
      [timestamp - 10, 'Before capture', 'Private history'], [timestamp, first.prompt, first.answer],
    ] as const) {
      eventLine(transcript, { type: 'user', timestamp: at, message: { content: prompt } });
      eventLine(transcript, { type: 'assistant', timestamp: at + 1, message: { content: answer } });
    }
    writeFileSync(join(storage, 'unrelated.json'), '{}');
    await invoke('claude', payload('UserPromptSubmit', { session_id: sessionId, prompt: 'Current' }));
    await invoke('claude', payload('Stop', { session_id: sessionId, last_assistant_message: 'Final', transcript_path: transcript }));

    expect(logs().filter((log) => log.provider)).toHaveLength(100);
    expect(logs().find((log) => log.sessionId === sessionId)?.history).toEqual([first]);
    expect(readFileSync(join(storage, 'unrelated.json'), 'utf8')).toBe('{}');
    expect(readdirSync(join(storage, '.pending')).every((name) => name.endsWith('.evicted'))).toBe(true);
  });

  it('expires transcript polling without writing a stale answer', async () => {
    const transcript = join(storage, 'stale.jsonl');
    const timestamp = Date.now() - 100;
    const common = { cwd: '/workspace', sessionId: 'copilot' };
    eventLine(transcript, { type: 'assistant.message', timestamp: timestamp - 1, data: { phase: 'final_answer', content: 'Previous' } });
    await invoke('copilot', { ...common, timestamp, prompt: 'Current' }, 'userPromptSubmitted');
    await expect(invoke('copilot', { ...common, transcriptPath: transcript }, 'agentStop')).resolves.toEqual({});
    expect(logs()).toEqual([]);
  });

  it('uses only the recent transcript tail and ignores a truncated line', async () => {
    const transcript = join(storage, 'large.jsonl');
    writeFileSync(transcript, `${'x'.repeat(4 * 1024 * 1024)}\n`);
    eventLine(transcript, { type: 'assistant.message', timestamp: 1000, data: { phase: 'final_answer', content: 'Recent' } });
    appendFileSync(transcript, '{"type":');
    expect(await readTranscript(transcript, 'copilot')).toMatchObject([{ answer: 'Recent', finishedAt: 1000 }]);
  });

  it('outputs neutral JSON on invalid input and preserves prompt context if storage is unavailable', async () => {
    for (const input of ['', '{', 'null', '[]', { hook_event_name: 'Stop' }]) {
      await expect(invoke('claude', input)).resolves.toEqual({});
    }
    const invalid = join(storage, 'file');
    writeFileSync(invalid, 'untouched');
    await expect(invoke('claude', payload('UserPromptSubmit', { prompt: 'Question' }), undefined, invalid))
      .resolves.toMatchObject({ hookSpecificOutput: { additionalContext: LINK_INSTRUCTION } });
    expect(readFileSync(invalid, 'utf8')).toBe('untouched');
    mkdirSync(join(storage, 'directory'));
    await expect(readTranscript(join(storage, 'directory'), 'claude')).resolves.toEqual([]);
  });

  it('strips UTF-8 BOMs from stdin and transcript files and keeps filenames under Windows MAX_PATH', async () => {
    const transcript = join(storage, 'bom.jsonl');
    const timestamp = Date.now() - 100;
    writeFileSync(transcript, `\uFEFF${JSON.stringify({
      type: 'user', timestamp, message: { content: 'BOM question' },
    })}\n${JSON.stringify({
      type: 'assistant', timestamp: timestamp + 5, message: { content: [{ type: 'text', text: 'BOM answer' }] },
    })}\n`);

    const submitInput = `\uFEFF${JSON.stringify(payload('UserPromptSubmit', { prompt: 'BOM question', timestamp }))}`;
    await expect(invoke('claude', submitInput)).resolves.toMatchObject({
      hookSpecificOutput: { additionalContext: LINK_INSTRUCTION },
    });
    const pendingNames = readdirSync(join(storage, '.pending'));
    expect(pendingNames).toHaveLength(1);
    expect(pendingNames[0].length).toBeLessThanOrEqual(90);

    const stopInput = `\uFEFF${JSON.stringify(payload('Stop', { transcript_path: transcript }))}`;
    await expect(invoke('claude', stopInput)).resolves.toEqual({});
    const logNames = readdirSync(storage).filter((name) => name.endsWith('.json'));
    expect(logNames).toHaveLength(1);
    expect(logNames[0].length).toBeLessThanOrEqual(60);
    expect(logs()).toMatchObject([{ prompt: 'BOM question', answer: 'BOM answer' }]);
  });
});
