/**
 * Shared profile attribution, account-switch isolation, directory scan caching,
 * and quota window normalization helpers for usage collectors and PlanLimitsRecordDir.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  asRecord,
  PLAN_WINDOW_MINUTES,
  type PlanLimitWindow,
  type WindowUtilization,
} from '@anvilary/workbench-shared';
import type { DiscoveredProfile } from './discovery.js';

/** Default age beyond which a cached or statusline observation is flagged stale (6 hours). */
export const TELEMETRY_STALE_AFTER_MS = 6 * 60 * 60 * 1000;

const DEFAULT_MAX_STATUS_FILES = 200;
const STATUS_MAX_BYTES = 64 * 1024;
const STATUS_MAX_AGE_MS = 8 * 24 * 60 * 60 * 1000;
const MAX_CLAUDE_PROJECT_DIRS = 128;

/** Computes a short unkeyed SHA-256 hex prefix of a resolved/canonical directory without leaking paths. */
export function canonicalHomeHash(dir: string | undefined | null): string | null {
  if (typeof dir !== 'string' || dir.trim().length === 0) return null;
  let target = path.resolve(dir);
  try {
    target = fs.realpathSync(target);
  } catch {
    // Directory might not exist; fall back to normalized path.
  }
  return createHash('sha256').update(target).digest('hex').slice(0, 16);
}

/** Collects valid attribution hashes for a discovered profile directory and canonical directory. */
export function profileHomeHashes(profile: Pick<DiscoveredProfile, 'profileDir' | 'canonicalDir'>): Set<string> {
  const hashes = new Set<string>();
  const hProfile = canonicalHomeHash(profile.profileDir);
  if (hProfile) hashes.add(hProfile);
  const hCanonical = canonicalHomeHash(profile.canonicalDir);
  if (hCanonical) hashes.add(hCanonical);
  return hashes;
}

export type AttributionDecision = 'matched' | 'mismatched' | 'legacy-untagged';

/**
 * Evaluates whether a statusline record belongs to a target profile.
 * - Rejects any record whose `homeHash` disagrees with the profile directory.
 * - Rejects any record whose `profileId` disagrees with the profile (unless explicitly shared sibling).
 * - Rejects when environment-provided `profileId` disagrees with canonical `homeHash`.
 */
export function matchStatusRecordAttribution(
  record: Record<string, unknown>,
  profile: Pick<DiscoveredProfile, 'profileId' | 'profileDir' | 'canonicalDir'>,
  profileHashes: ReadonlySet<string>,
  siblingProfileIds?: ReadonlySet<string>,
): AttributionDecision {
  const rawHomeHash = typeof record['homeHash'] === 'string' && record['homeHash'].length > 0 ? record['homeHash'] : null;
  const rawProfileId = typeof record['profileId'] === 'string' && record['profileId'].length > 0 ? record['profileId'] : null;

  const profileIdMatches = (pid: string): boolean =>
    pid === profile.profileId || Boolean(siblingProfileIds?.has(pid));

  if (rawHomeHash !== null) {
    if (!profileHashes.has(rawHomeHash)) return 'mismatched';
    if (rawProfileId !== null && !profileIdMatches(rawProfileId)) return 'mismatched';
    return 'matched';
  }
  if (rawProfileId !== null) {
    return profileIdMatches(rawProfileId) ? 'matched' : 'mismatched';
  }
  return 'legacy-untagged';
}

export interface AttributedRecordEntry {
  readonly record: Record<string, unknown>;
  readonly recordAt: number;
}

function accountHashOfRecord(record: Record<string, unknown>): string | null {
  const raw = record['accountHash'];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

/**
 * Conservatively isolates active-account telemetry when an account switches within the same
 * configuration directory (`entries` sorted newest-first by `recordAt`):
 * - If no entry carries an `accountHash`, historical untagged compatibility applies cleanly.
 * - If any entry carries an `accountHash`, untagged records are NEVER merged into or assigned to
 *   the established account identity. In particular, if the newest entry itself is untagged while
 *   tagged account history exists, returns `[]` rather than attributing unverified telemetry.
 * - Otherwise keeps contiguous newest entries matching `activeAccountHash` until a different
 *   `accountHash` boundary is reached.
 */
export function filterActiveAccountRecords<T extends AttributedRecordEntry>(
  entries: readonly T[],
): T[] {
  if (entries.length === 0) return [];
  const anyTagged = entries.some((entry) => accountHashOfRecord(entry.record) !== null);
  if (!anyTagged) {
    return [...entries];
  }

  const activeAccountHash = accountHashOfRecord(entries[0]!.record);
  if (activeAccountHash === null) {
    return [];
  }

  const kept: T[] = [];
  for (const entry of entries) {
    const h = accountHashOfRecord(entry.record);
    if (h === null) {
      // Never merge untagged records when verified account ownership is active.
      continue;
    }
    if (h !== activeAccountHash) {
      // Stop before crossing an account switch boundary into a prior account.
      break;
    }
    kept.push(entry);
  }
  return kept;
}

/** Checks whether an AGY conversation exists inside `<profileDir>/.gemini/antigravity-cli` or `<profileDir>`. */
export function hasAgyConversationInProfile(profileDir: string, conversationId: string): boolean {
  const idLower = conversationId.toLowerCase();
  const baseDirs = [
    path.join(profileDir, '.gemini', 'antigravity-cli'),
    profileDir,
  ];
  for (const base of baseDirs) {
    if (fs.existsSync(path.join(base, 'brain', idLower))) return true;
    if (fs.existsSync(path.join(base, 'conversations', `${idLower}.pb`))) return true;
    if (fs.existsSync(path.join(base, 'conversations', idLower))) return true;
  }
  return false;
}

/** Checks whether a Claude session JSONL exists under `<profileDir>/projects`. */
export function hasClaudeSessionInProfile(profileDir: string, sessionId: string): boolean {
  const projectsDir = path.join(profileDir, 'projects');
  if (!fs.existsSync(projectsDir)) return false;
  const filename = `${sessionId.toLowerCase()}.jsonl`;
  try {
    for (const folder of fs.readdirSync(projectsDir).slice(0, MAX_CLAUDE_PROJECT_DIRS)) {
      if (fs.existsSync(path.join(projectsDir, folder, filename))) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export interface PreloadedStatusRecord {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly record: Record<string, unknown>;
}

export interface StatusDirectoryScanStats {
  readonly dirEnumerations: number;
  readonly filesStatd: number;
  readonly recordsRead: number;
  readonly bytesRead: number;
}

export interface PreloadedStatusDirectory {
  readonly records: readonly PreloadedStatusRecord[];
  readonly stats: StatusDirectoryScanStats;
}

/**
 * Enumerates and parses `.json` statusline records in `dir` once per collection cycle so
 * multiple profiles share one directory scan instead of repeating O(P * F) synchronous reads.
 */
export function loadStatusRecordCache(
  dir: string,
  readableVersions: readonly number[],
  nowMs: number,
  maxFiles: number = DEFAULT_MAX_STATUS_FILES,
): PreloadedStatusDirectory {
  if (!fs.existsSync(dir)) {
    return {
      records: [],
      stats: { dirEnumerations: 0, filesStatd: 0, recordsRead: 0, bytesRead: 0 },
    };
  }

  let filesStatd = 0;
  let recordsRead = 0;
  let bytesRead = 0;
  const records: PreloadedStatusRecord[] = [];

  try {
    const entries = fs.readdirSync(dir)
      .filter((name) => name.endsWith('.json') && !name.endsWith('.tmp'));
    const dated: { filePath: string; mtimeMs: number; size: number }[] = [];
    for (const name of entries) {
      const filePath = path.join(dir, name);
      try {
        filesStatd++;
        const st = fs.statSync(filePath);
        if (!st.isFile() || st.size === 0 || st.size > STATUS_MAX_BYTES) continue;
        if (nowMs - st.mtimeMs > STATUS_MAX_AGE_MS) continue;
        dated.push({ filePath, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // Ignore transient or unreadable files.
      }
    }
    dated.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const bounded = dated.slice(0, maxFiles);

    for (const entry of bounded) {
      try {
        recordsRead++;
        const rawText = fs.readFileSync(entry.filePath, 'utf8');
        bytesRead += Buffer.byteLength(rawText, 'utf8');
        const parsed = asRecord(JSON.parse(rawText));
        if (parsed === null) continue;
        if (typeof parsed['v'] !== 'number' || !readableVersions.includes(parsed['v'])) continue;
        records.push({ filePath: entry.filePath, mtimeMs: entry.mtimeMs, record: parsed });
      } catch {
        // Ignore corrupted or partial statusline JSON.
      }
    }
  } catch {
    return {
      records: [],
      stats: { dirEnumerations: 1, filesStatd, recordsRead, bytesRead },
    };
  }

  return {
    records,
    stats: { dirEnumerations: 1, filesStatd, recordsRead, bytesRead },
  };
}

export function isFiveHourWindow(win: Pick<PlanLimitWindow, 'id' | 'minutes'>): boolean {
  if (win.minutes === PLAN_WINDOW_MINUTES.fiveHours) return true;
  const idLower = win.id.toLowerCase();
  return idLower === 'five_hour' || idLower === '5h' || idLower.includes('five_hour') || /(^|[^0-9])5h/.test(idLower);
}

export function isWeeklyWindow(win: Pick<PlanLimitWindow, 'id' | 'minutes'>): boolean {
  if (win.minutes === PLAN_WINDOW_MINUTES.week) return true;
  const idLower = win.id.toLowerCase();
  return idLower === 'seven_day' || idLower === 'weekly' || idLower.includes('week') || idLower.includes('7d');
}

/** Converts a PlanLimitWindow into normalized UI WindowUtilization with explicit expiry and staleness flags. */
export function toWindowUtilization(
  win: PlanLimitWindow,
  nowMs: number,
  staleAfterMs: number = TELEMETRY_STALE_AFTER_MS,
): WindowUtilization {
  const resetsAt = win.resetsAt !== null && Number.isFinite(win.resetsAt) ? win.resetsAt : undefined;
  const isExpired = resetsAt !== undefined && resetsAt <= nowMs;
  const isStale = isExpired || nowMs - win.observedAt > staleAfterMs;
  const resetsInSeconds =
    resetsAt !== undefined ? Math.max(0, Math.floor((resetsAt - nowMs) / 1000)) : undefined;

  return {
    status: win.usedPercent === 0 ? 'zero' : 'available',
    windowId: win.id,
    label: win.id,
    usedPercent: win.usedPercent,
    windowMinutes: typeof win.minutes === 'number' && Number.isFinite(win.minutes) && win.minutes > 0 ? win.minutes : undefined,
    resetsAt,
    resetsInSeconds,
    observedAt: win.observedAt,
    isStale,
    isExpired,
  };
}

/** Extracts primary 5h and weekly windows plus an ordered list of all reported quota windows. */
export function partitionQuotaWindows(
  windows: readonly PlanLimitWindow[],
  nowMs: number,
): {
  fiveHour: WindowUtilization;
  weekly: WindowUtilization;
  allWindows: WindowUtilization[];
  hasExtraOrCustomWindows: boolean;
} {
  let fiveHour: WindowUtilization = { status: 'unavailable', windowMinutes: PLAN_WINDOW_MINUTES.fiveHours };
  let weekly: WindowUtilization = { status: 'unavailable', windowMinutes: PLAN_WINDOW_MINUTES.week };
  const allWindows: WindowUtilization[] = [];
  let hasExtraOrCustomWindows = false;

  for (const win of windows) {
    const util = toWindowUtilization(win, nowMs);
    allWindows.push(util);
    if (isFiveHourWindow(win) && fiveHour.status === 'unavailable') {
      fiveHour = util;
      if (win.id !== 'five_hour' && win.id !== '5h') hasExtraOrCustomWindows = true;
    } else if (isWeeklyWindow(win) && weekly.status === 'unavailable') {
      weekly = util;
      if (win.id !== 'seven_day' && win.id !== 'weekly') hasExtraOrCustomWindows = true;
    } else {
      hasExtraOrCustomWindows = true;
    }
  }

  return { fiveHour, weekly, allWindows, hasExtraOrCustomWindows };
}
