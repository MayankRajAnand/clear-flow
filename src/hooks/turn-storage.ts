// Disk storage for hook turns: manages temporary .pending/ tickets, finished TurnLog files, and cleanup.
// Caps completed logs, pending tickets, and eviction receipts at MAX_LOGS (100) via atomic temp-file renames.
// Leaves .evicted bookmarks when pruning old logs so multi-turn chats can recover history from transcripts.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentProvider, TurnEntry, TurnLog } from '../graph/flow-types.ts';
import { originalPrompt, type TranscriptTurn } from './read-transcript-turns.ts';

// Keep at most the newest 100 files per bucket (completed logs, pending tickets, and eviction receipts).
const MAX_LOGS = 100;
const LOG_NAME = /^\d{16}-[a-f\d]{32}\.json$/;
const PENDING_NAME = /^\d{16}-[a-f\d]{32}-[a-f\d]{32}\.json$/;
const RECEIPT_NAME = /^\d{16}-[a-f\d]{32}-[a-f\d]{32}\.evicted$/;

export interface PendingTurn {
  prompt: string;
  cwd: string;
  timestamp: number;
  turnId?: string;
  provider?: AgentProvider;
}

/** Hashes provider data to 128 bits before using it in any file name (stays under Windows MAX_PATH). */
function digest(...values: (string | number)[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32);
}

/** Gives filenames chronological order, including times within the same second. */
function stamp(timestamp: number): string {
  return String(timestamp).padStart(16, '0');
}

/** Keeps provider sessions separate even if they use the same session ID. */
export function sessionKey(provider: AgentProvider, sessionId: string): string {
  return digest(provider, sessionId);
}

/** Identifies previously captured content without keeping another copy of the conversation. */
export function turnFingerprint(prompt: string, answer: string): string {
  return digest(originalPrompt(prompt), answer.trim());
}

/** Lists only regular files owned by the hook. */
function matchingFiles(directory: string, pattern: RegExp): string[] {
  try {
    return readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isFile() && pattern.test(entry.name))
      .map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}

/** Creates private storage and publishes a complete file in one rename. */
function writeAtomic(directory: string, target: string, content: string) {
  const pending = join(directory, '.pending');
  mkdirSync(pending, { recursive: true, mode: 0o700 });
  const temporary = join(pending, `${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Records each submitted turn independently so a slow Stop cannot remove a newer prompt. */
export function savePrompt(directory: string, scope: string, turn: PendingTurn) {
  const pending = join(directory, '.pending');
  const id = digest(turn.turnId ?? '', turn.prompt);
  const name = `${stamp(turn.timestamp)}-${scope}-${id}.json`;
  writeAtomic(directory, join(pending, name), JSON.stringify(turn));
  const names = matchingFiles(pending, PENDING_NAME);
  // Providers without a turn ID have one active prompt. A newer submit supersedes an aborted turn across sessions.
  const stale = turn.turnId === undefined
    ? names.filter((existing) => {
        if (existing === name) return false;
        const [existingStamp, existingScope] = existing.split('-');
        if (Number(existingStamp) > turn.timestamp) return false;
        if (existingScope === scope) return true;
        if (!turn.provider) return false;
        try {
          const parsed = JSON.parse(readFileSync(join(pending, existing), 'utf8')) as PendingTurn;
          return parsed.provider === turn.provider && parsed.turnId === undefined;
        } catch {
          return false;
        }
      })
    : [];
  for (const old of new Set([...stale, ...names.slice(0, -MAX_LOGS)])) {
    rmSync(join(pending, old), { force: true });
  }
}

/** Finds the most recent eligible prompt, matching a provider's turn ID when it is available. */
export function findPrompt(directory: string, scope: string, stopAt: number, turnId?: string) {
  const pending = join(directory, '.pending');
  for (const name of matchingFiles(pending, PENDING_NAME).reverse()) {
    const [stamp, session] = name.split('-');
    const timestamp = Number(stamp);
    if (session !== scope || timestamp > stopAt) continue;
    const path = join(pending, name);
    try {
      const turn = JSON.parse(readFileSync(path, 'utf8')) as PendingTurn;
      if (typeof turn.prompt !== 'string' || typeof turn.cwd !== 'string' || turn.timestamp !== timestamp) continue;
      if (turn.turnId !== turnId) continue;
      return { turn, path };
    } catch {
      // An overlapping Stop can remove this prompt between the directory listing and read.
    }
  }
}

/** Reads eviction receipts so history can retain the original capture directory and time. */
export function evictedTurns(directory: string, scope: string) {
  const state = join(directory, '.pending');
  const receipts = new Map<string, { cwd: string; timestamp: number }>();
  for (const name of matchingFiles(state, RECEIPT_NAME).reverse()) {
    const [timestamp, session, digest] = name.split('-');
    if (session !== scope) continue;
    const key = digest.slice(0, -8);
    if (receipts.has(key)) continue;
    try {
      const cwd = JSON.parse(readFileSync(join(state, name), 'utf8'));
      if (typeof cwd === 'string') receipts.set(key, { cwd, timestamp: Number(timestamp) });
    } catch {
      // Another Stop may expire a receipt while we read it.
    }
  }
  return receipts;
}

/** Commits a completed turn atomically and records which old turns the retention window evicted. */
export function saveTurn(directory: string, scope: string, pending: PendingTurn, log: TurnLog) {
  const name = `${stamp(pending.timestamp)}-${digest(scope, pending.turnId ?? '', pending.prompt)}.json`;
  writeAtomic(directory, join(directory, name), JSON.stringify(log));
  const state = join(directory, '.pending');
  for (const old of matchingFiles(directory, LOG_NAME).slice(0, -MAX_LOGS)) {
    const path = join(directory, old);
    let saved: TurnLog;
    try {
      saved = JSON.parse(readFileSync(path, 'utf8')) as TurnLog;
    } catch {
      rmSync(path, { force: true });
      continue;
    }
    if (saved?.provider && saved.sessionId && typeof saved.prompt === 'string' && typeof saved.answer === 'string' && typeof saved.cwd === 'string') {
      const receipt = `${old.slice(0, 16)}-${sessionKey(saved.provider, saved.sessionId)}-${turnFingerprint(saved.prompt, saved.answer)}.evicted`;
      writeAtomic(directory, join(state, receipt), JSON.stringify(saved.cwd));
    }
    rmSync(path, { force: true });
  }
  for (const receipt of matchingFiles(state, RECEIPT_NAME).slice(0, -MAX_LOGS)) {
    rmSync(join(state, receipt), { force: true });
  }
  if (log.provider && pending.turnId === undefined) {
    for (const orphan of matchingFiles(state, PENDING_NAME)) {
      const [stamp] = orphan.split('-');
      if (Number(stamp) > pending.timestamp) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(state, orphan), 'utf8')) as PendingTurn;
        if (parsed.provider === log.provider && parsed.turnId === undefined) {
          rmSync(join(state, orphan), { force: true });
        }
      } catch {
        // Ignore concurrently removed pending files.
      }
    }
  }
}

/** Recovers older turns only when an eviction receipt confirms that they were captured. */
export function recoverHistory(
  evicted: ReturnType<typeof evictedTurns>, before: number, turns: TranscriptTurn[],
): TurnEntry[] {
  const recovered: TurnEntry[] = [];
  for (const { prompt, answer, finishedAt } of turns) {
    if (!prompt || finishedAt === undefined || finishedAt >= before) continue;
    const key = turnFingerprint(prompt, answer);
    const receipt = evicted.get(key);
    if (receipt && receipt.timestamp < before) {
      recovered.push({ prompt, answer, ...receipt });
      evicted.delete(key);
    }
  }
  return recovered.sort((a, b) => a.timestamp! - b.timestamp!);
}
