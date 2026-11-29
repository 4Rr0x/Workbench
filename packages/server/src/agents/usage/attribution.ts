/**
 * Shared profile attribution and quota window normalization helpers
 * for usage collectors across Codex, Antigravity CLI, and Claude Code.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PLAN_WINDOW_MINUTES,
  type PlanLimitWindow,
  type WindowUtilization,
} from '@anvilary/workbench-shared';
import type { DiscoveredProfile } from './discovery.js';

/** Default age beyond which a cached or statusline observation is flagged stale (6 hours). */
export const TELEMETRY_STALE_AFTER_MS = 6 * 60 * 60 * 1000;

/** Computes a short salted-free SHA-256 hex prefix of a resolved/canonical directory without leaking paths. */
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

/**
 * Prevents cross-account contamination after an account switch within the same profile directory.
 * Assumes `entries` are sorted newest-first by `recordAt`. When the active account carries an
 * `accountHash`, historical records from a different `accountHash` (or records predating any
 * account-switch boundary) are excluded cleanly.
 */
export function filterActiveAccountRecords<T extends AttributedRecordEntry>(
  entries: readonly T[],
): T[] {
  if (entries.length === 0) return [];
  let activeAccountHash: string | null = null;
  for (const entry of entries) {
    const h = entry.record['accountHash'];
    if (typeof h === 'string' && h.length > 0) {
      activeAccountHash = h;
      break;
    }
  }
  if (activeAccountHash === null) return [...entries];

  const kept: T[] = [];
  for (const entry of entries) {
    const h = entry.record['accountHash'];
    if (typeof h === 'string' && h.length > 0) {
      if (h !== activeAccountHash) {
        // Reached records from an earlier signed-in account; stop before contaminating windows.
        break;
      }
      kept.push(entry);
    } else {
      kept.push(entry);
    }
  }
  return kept;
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
