/**
 * Antigravity CLI (AGY) telemetry collector for Agents Usage.
 *
 * Collects profile-attributed quota windows and model/token observations from:
 *   1. Profile settings: <profileDir>/.gemini/antigravity-cli/settings.json (or <profileDir>/settings.json)
 *   2. Profile-attributed Workbench statusline records (<agent-status/antigravity/*.json>)
 *   3. Brain transcript token observations (<profileDir>/.gemini/antigravity-cli/brain/<uuid>/transcript.jsonl)
 *
 * Preserves CLI quota ownership ('Google') separately from selected model provider (e.g. 'Anthropic').
 * Marks AGY token telemetry honestly as 'latest-turn' scope rather than account lifetime totals.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  asRecord,
  mergePlanLimitWindows,
  type AgentProfileUsage,
  type CollectionStatus,
  type PlanLimitWindow,
  type StatusLineState,
  type TelemetryOrigin,
  type TokenUsageMetrics,
  type UsageStatusReason,
  type WindowUtilization,
} from '@anvilary/workbench-shared';
import { agentStatusDir, integrationsDir } from '../../shared/app-paths.js';
import { planWindowsOfRecord } from '../plan-limits.js';
import { statusLineStateOf } from '../antigravity/settings.js';
import {
  STATUS_LINE_READABLE_VERSIONS,
  statusLineFragment,
  statusLineScriptPath,
} from '../antigravity/statusline-script.js';
import {
  filterActiveAccountRecords,
  matchStatusRecordAttribution,
  partitionQuotaWindows,
  profileHomeHashes,
  type AttributedRecordEntry,
} from './attribution.js';
import type { DiscoveredProfile } from './discovery.js';

const MAX_STATUS_FILES = 200;
const STATUS_MAX_BYTES = 64 * 1024;
const STATUS_MAX_AGE_MS = 8 * 24 * 60 * 60 * 1000;

export interface AntigravityCollectionOptions {
  readonly statusDir?: string;
  readonly integrationsPath?: string;
  readonly siblingProfileIds?: ReadonlySet<string>;
  readonly otherProfileDirs?: readonly string[];
  readonly nowMs?: number;
}

const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/** Infers the underlying model vendor label from a model identifier or display name. */
export function inferModelProvider(model: string | null): string | undefined {
  if (!model) return undefined;
  const lower = model.toLowerCase();
  if (lower.includes('claude')) return 'Anthropic';
  if (lower.includes('gpt-') || lower.includes('o1') || lower.includes('o3') || lower.includes('o4') || lower.includes('codex')) {
    return 'OpenAI';
  }
  if (lower.includes('gemini')) return 'Google';
  return undefined;
}

/** Reads AGY settings (`model` and `statusLine.state`) for a specific profile directory. */
export function readAgySettings(profileDir: string): {
  model: string | null;
  statusLineState: StatusLineState;
  settingsFound: boolean;
} {
  const candidates = [
    path.join(profileDir, '.gemini', 'antigravity-cli', 'settings.json'),
    path.join(profileDir, 'settings.json'),
  ];
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const info = fs.statSync(filePath);
      if (!info.isFile() || info.size > 1024 * 1024) {
        return { model: null, statusLineState: 'unreadable', settingsFound: true };
      }
      const text = fs.readFileSync(filePath, 'utf8');
      const parsed = asRecord(JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text));
      if (parsed === null) {
        return { model: null, statusLineState: 'unreadable', settingsFound: true };
      }
      const model =
        typeof parsed['model'] === 'string' && parsed['model'].trim().length > 0
          ? parsed['model'].trim()
          : null;
      return {
        model,
        statusLineState: statusLineStateOf(parsed['statusLine']),
        settingsFound: true,
      };
    } catch {
      return { model: null, statusLineState: 'unreadable', settingsFound: true };
    }
  }
  return { model: null, statusLineState: 'missing', settingsFound: false };
}

/** Verifies whether an untagged legacy statusline conversationId belongs to this AGY profile on disk. */
function hasAgyConversationInProfile(profileDir: string, conversationId: string): boolean {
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

function extractTokensFromStatusRecord(record: Record<string, unknown>): TokenUsageMetrics | null {
  const ctxWin = asRecord(record['contextWindow']);
  const currentCtx = ctxWin ? asRecord(ctxWin['currentUsage']) : null;
  const legacyCurrent = asRecord(record['current']);

  const inputTokens =
    num(ctxWin?.['totalInputTokens']) ??
    num(currentCtx?.['inputTokens']) ??
    num(record['totalInputTokens']) ??
    num(legacyCurrent?.['inputTokens']);
  const outputTokens =
    num(ctxWin?.['totalOutputTokens']) ??
    num(currentCtx?.['outputTokens']) ??
    num(record['totalOutputTokens']) ??
    num(legacyCurrent?.['outputTokens']);
  const cachedTokens =
    (num(currentCtx?.['cacheReadInputTokens']) ?? num(legacyCurrent?.['cacheReadInputTokens']) ?? 0) +
    (num(currentCtx?.['cacheCreationInputTokens']) ?? num(legacyCurrent?.['cacheCreationInputTokens']) ?? 0);

  if (inputTokens === null && outputTokens === null) return null;

  const inVal = Math.max(0, inputTokens ?? 0);
  const outVal = Math.max(0, outputTokens ?? 0);
  const total = inVal + outVal + Math.max(0, cachedTokens);
  return {
    status: total === 0 ? 'zero' : 'available',
    inputTokens: inVal,
    outputTokens: outVal,
    cachedInputTokens: cachedTokens > 0 ? cachedTokens : undefined,
    totalTokens: total,
    scope: 'latest-turn',
  };
}

interface AttributedAgyStatus {
  model: string | null;
  tokens: TokenUsageMetrics | null;
  fiveHour: WindowUtilization;
  weekly: WindowUtilization;
  quotaWindows: WindowUtilization[];
  observedAt: number | null;
  hasAnyRecord: boolean;
}

/** Reads AGY statusline records attributed strictly to the given profile. */
export function readAgyStatusLineForProfile(
  profile: Pick<DiscoveredProfile, 'profileId' | 'profileDir' | 'canonicalDir'>,
  options: AntigravityCollectionOptions = {},
): AttributedAgyStatus {
  const empty: AttributedAgyStatus = {
    model: null,
    tokens: null,
    fiveHour: { status: 'unavailable', windowMinutes: 300 },
    weekly: { status: 'unavailable', windowMinutes: 10080 },
    quotaWindows: [],
    observedAt: null,
    hasAnyRecord: false,
  };

  const dir = options.statusDir ?? agentStatusDir('antigravity');
  const nowMs = options.nowMs ?? Date.now();
  if (!fs.existsSync(dir)) return empty;

  try {
    const entries = fs.readdirSync(dir)
      .filter((name) => name.endsWith('.json') && !name.endsWith('.tmp'));
    const dated: { filePath: string; mtimeMs: number }[] = [];
    for (const name of entries) {
      const filePath = path.join(dir, name);
      try {
        const st = fs.statSync(filePath);
        if (!st.isFile() || st.size === 0 || st.size > STATUS_MAX_BYTES) continue;
        if (nowMs - st.mtimeMs > STATUS_MAX_AGE_MS) continue;
        dated.push({ filePath, mtimeMs: st.mtimeMs });
      } catch {
        // Ignore transient or unreadable files.
      }
    }
    dated.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const bounded = dated.slice(0, MAX_STATUS_FILES);

    const hashes = profileHomeHashes(profile);
    const candidateEntries: AttributedRecordEntry[] = [];

    for (const entry of bounded) {
      try {
        const parsed = asRecord(JSON.parse(fs.readFileSync(entry.filePath, 'utf8')));
        if (parsed === null) continue;
        if (typeof parsed['v'] !== 'number' || !STATUS_LINE_READABLE_VERSIONS.includes(parsed['v'])) continue;
        const convId = typeof parsed['conversationId'] === 'string' ? parsed['conversationId'] : '';
        if (!convId) continue;

        const decision = matchStatusRecordAttribution(parsed, profile, hashes, options.siblingProfileIds);
        if (decision === 'mismatched') continue;
        if (decision === 'legacy-untagged') {
          if (!hasAgyConversationInProfile(profile.profileDir, convId)) continue;
          const claimedElsewhere = (options.otherProfileDirs ?? []).some((otherDir) =>
            hasAgyConversationInProfile(otherDir, convId),
          );
          if (claimedElsewhere) continue;
        }

        const recordAt = num(parsed['at']) ?? entry.mtimeMs;
        candidateEntries.push({ record: parsed, recordAt });
      } catch {
        // Ignore corrupted or partial statusline JSON.
      }
    }

    candidateEntries.sort((a, b) => b.recordAt - a.recordAt);
    const activeEntries = filterActiveAccountRecords(candidateEntries);
    if (activeEntries.length === 0) return empty;

    const newestRecord = activeEntries[0]!.record;
    const newestAt = activeEntries[0]!.recordAt;
    let mergedWindows: PlanLimitWindow[] = [];
    for (const activeEntry of activeEntries) {
      const windows = planWindowsOfRecord(activeEntry.record);
      if (windows && windows.length > 0) {
        mergedWindows = mergePlanLimitWindows(mergedWindows, windows);
      }
    }

    const modelRec = asRecord(newestRecord['model']);
    const model =
      (typeof modelRec?.['displayName'] === 'string' && modelRec['displayName'].trim()) ||
      (typeof modelRec?.['id'] === 'string' && modelRec['id'].trim()) ||
      null;

    const tokens = extractTokensFromStatusRecord(newestRecord);
    const partitioned = partitionQuotaWindows(mergedWindows, nowMs);
    const latestWindowObs = mergedWindows.reduce((max, w) => Math.max(max, w.observedAt), 0);

    return {
      model,
      tokens: tokens ? { ...tokens, observedAt: newestAt } : null,
      fiveHour: partitioned.fiveHour,
      weekly: partitioned.weekly,
      quotaWindows: partitioned.allWindows,
      observedAt: Math.max(newestAt, latestWindowObs) || null,
      hasAnyRecord: true,
    };
  } catch {
    return empty;
  }
}

/** Parses tokens from `<profileDir>/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript.jsonl` (latest turn/session). */
export function readLatestBrainTranscriptTokens(profileDir: string): {
  tokens: TokenUsageMetrics;
  observedAt: number | null;
} {
  const brainDir = path.join(profileDir, '.gemini', 'antigravity-cli', 'brain');
  if (!fs.existsSync(brainDir)) {
    return { tokens: { status: 'unavailable' }, observedAt: null };
  }

  try {
    const convDirs = fs.readdirSync(brainDir)
      .map((name) => {
        const dirPath = path.join(brainDir, name);
        try {
          const st = fs.statSync(dirPath);
          return st.isDirectory() ? { dirPath, mtimeMs: st.mtimeMs } : null;
        } catch {
          return null;
        }
      })
      .filter((entry): entry is { dirPath: string; mtimeMs: number } => entry !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const conv of convDirs.slice(0, 5)) {
      const candidates = [
        path.join(conv.dirPath, '.system_generated', 'logs', 'transcript.jsonl'),
        path.join(conv.dirPath, 'transcript.jsonl'),
      ];
      for (const candidate of candidates) {
        let stats: fs.Stats;
        try {
          stats = fs.statSync(candidate);
          if (!stats.isFile() || stats.size === 0) continue;
        } catch {
          continue;
        }

        const readSize = Math.min(stats.size, 64 * 1024);
        const fd = fs.openSync(candidate, 'r');
        let chunk = '';
        try {
          const buf = Buffer.alloc(readSize);
          fs.readSync(fd, buf, 0, readSize, Math.max(0, stats.size - readSize));
          chunk = buf.toString('utf8');
        } finally {
          fs.closeSync(fd);
        }

        const lines = chunk.split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
          const line = lines[i]?.trim();
          if (!line || (!line.includes('input_tokens') && !line.includes('prompt_tokens'))) continue;
          try {
            const obj = asRecord(JSON.parse(line));
            if (!obj) continue;
            const usage =
              asRecord(obj['usage']) ??
              asRecord(asRecord(obj['message'])?.['usage']) ??
              obj;
            const input = num(usage['input_tokens']) ?? num(usage['prompt_tokens']);
            const output = num(usage['output_tokens']) ?? num(usage['completion_tokens']);
            const cached = num(usage['cache_read_tokens']) ?? num(usage['cached_tokens']) ?? 0;

            if (input !== null || output !== null) {
              const inVal = Math.max(0, input ?? 0);
              const outVal = Math.max(0, output ?? 0);
              const cachedVal = Math.max(0, cached);
              const total = inVal + outVal + cachedVal;
              let obsMs = Math.floor(stats.mtimeMs);
              if (typeof obj['created_at'] === 'string') {
                const parsedTs = Date.parse(obj['created_at']);
                if (Number.isFinite(parsedTs)) obsMs = parsedTs;
              }
              return {
                tokens: {
                  status: total === 0 ? 'zero' : 'available',
                  inputTokens: inVal,
                  outputTokens: outVal,
                  cachedInputTokens: cachedVal > 0 ? cachedVal : undefined,
                  totalTokens: total,
                  scope: 'latest-turn',
                  observedAt: obsMs,
                },
                observedAt: obsMs,
              };
            }
          } catch {
            // Ignore truncated or non-JSON lines.
          }
        }
      }
    }

    return { tokens: { status: 'unavailable' }, observedAt: null };
  } catch {
    return { tokens: { status: 'unavailable' }, observedAt: null };
  }
}

function resolveStatusReason(
  hasQuota: boolean,
  allExpired: boolean,
  anyStale: boolean,
  statusLineState: StatusLineState,
  executablePath: string | null,
): UsageStatusReason | undefined {
  if (allExpired) return 'quota_expired';
  if (hasQuota) return anyStale ? 'telemetry_stale' : undefined;
  switch (statusLineState) {
    case 'missing':
      return executablePath === null ? 'missing_cli_binary' : 'statusline_missing';
    case 'other-command':
      return 'statusline_other_command';
    case 'disabled':
      return 'statusline_disabled';
    case 'unreadable':
      return 'statusline_unreadable';
    case 'active':
      return 'statusline_awaiting_event';
  }
}

/** Collects full read-only usage telemetry for a single AGY profile. */
export function collectAntigravityUsage(
  profile: DiscoveredProfile,
  options: AntigravityCollectionOptions = {},
): AgentProfileUsage {
  const provider = profile.defaultProvider || profile.provider || 'Google';

  if (profile.availability !== 'available') {
    return {
      profileId: profile.profileId,
      label: profile.label,
      provider,
      model: null,
      profileDir: profile.profileDir,
      canonicalDir: profile.canonicalDir,
      isSharedStorage: profile.isSharedStorage,
      sharedWithProfileId: profile.sharedWithProfileId,
      availability: profile.availability,
      availabilityMessage: profile.availabilityMessage,
      collectionStatus: profile.availability === 'missing' ? 'missing' : 'error',
      telemetryOrigin: 'none',
      statusLineState: 'missing',
      statusReason: profile.availability === 'missing' ? 'missing_profile_dir' : undefined,
      fiveHourUtilization: { status: 'unavailable', windowMinutes: 300 },
      weeklyUtilization: { status: 'unavailable', windowMinutes: 10080 },
      tokens: { status: 'unavailable' },
      cost: { status: 'unsupported' },
    };
  }

  const settings = readAgySettings(profile.profileDir);
  const scriptPath = statusLineScriptPath(options.integrationsPath ?? integrationsDir());
  const statusLineSetup = {
    state: settings.statusLineState,
    settingsPath: path.join(profile.profileDir, '.gemini', 'antigravity-cli', 'settings.json'),
    scriptPath,
    fragment: statusLineFragment(scriptPath, process.platform),
  };
  const statusLine = readAgyStatusLineForProfile(profile, options);
  const model = statusLine.model ?? settings.model;
  const inferredVendor = inferModelProvider(model);
  const modelProvider = inferredVendor && inferredVendor !== provider ? inferredVendor : undefined;

  let tokens = statusLine.tokens;
  let observedAt = statusLine.observedAt;
  let telemetryOrigin: TelemetryOrigin = statusLine.hasAnyRecord ? 'statusline' : 'none';

  if (tokens === null) {
    const brain = readLatestBrainTranscriptTokens(profile.profileDir);
    tokens = brain.tokens;
    observedAt = observedAt ?? brain.observedAt;
    if (brain.tokens.status !== 'unavailable' && telemetryOrigin === 'none') {
      telemetryOrigin = 'brain-transcript';
    }
  }

  const hasLive5h = statusLine.fiveHour.status === 'available' || statusLine.fiveHour.status === 'zero';
  const hasLiveWeekly = statusLine.weekly.status === 'available' || statusLine.weekly.status === 'zero';
  const hasAnyQuota = statusLine.quotaWindows.length > 0 || hasLive5h || hasLiveWeekly;

  const allExpired =
    hasAnyQuota &&
    (statusLine.quotaWindows.length > 0
      ? statusLine.quotaWindows.every((w) => w.isExpired === true)
      : [statusLine.fiveHour, statusLine.weekly]
          .filter((w) => w.status === 'available' || w.status === 'zero')
          .every((w) => w.isExpired === true));
  const anyStale =
    allExpired ||
    statusLine.quotaWindows.some((w) => w.isStale === true) ||
    statusLine.fiveHour.isStale === true ||
    statusLine.weekly.isStale === true;

  const statusReason = resolveStatusReason(
    hasAnyQuota,
    allExpired,
    anyStale,
    settings.statusLineState,
    profile.executablePath,
  );

  let collectionStatus: CollectionStatus = 'unavailable';
  if (hasAnyQuota && !allExpired) {
    collectionStatus = (hasLive5h && hasLiveWeekly) || statusLine.quotaWindows.length > 0 ? 'healthy' : 'partial';
  } else if (hasAnyQuota || tokens.status === 'available' || tokens.status === 'zero' || model !== null) {
    collectionStatus = 'partial';
  }

  return {
    profileId: profile.profileId,
    label: profile.label,
    provider,
    modelProvider,
    model,
    profileDir: profile.profileDir,
    canonicalDir: profile.canonicalDir,
    isSharedStorage: profile.isSharedStorage,
    sharedWithProfileId: profile.sharedWithProfileId,
    availability: profile.availability,
    availabilityMessage: profile.availabilityMessage,
    collectionStatus,
    observedAt: observedAt ?? undefined,
    isStale: anyStale || undefined,
    telemetryOrigin,
    statusLineState: settings.statusLineState,
    statusLineSetup,
    statusReason,
    fiveHourUtilization: statusLine.fiveHour,
    weeklyUtilization: statusLine.weekly,
    quotaWindows: statusLine.quotaWindows.length > 0 ? statusLine.quotaWindows : undefined,
    tokens,
    cost: { status: 'unsupported' },
  };
}
