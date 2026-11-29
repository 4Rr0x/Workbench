/**
 * Claude Code telemetry collector for Agents Usage.
 *
 * Collects profile-specific telemetry for each Claude Code profile directory:
 *   1. Profile settings: <profileDir>/settings.json statusLine state (active, missing, other-command, disabled, unreadable).
 *   2. Profile-attributed Workbench statusline records (<agent-status/claude-code/*.json>) via homeHash / profileId / session JSONL ownership.
 *   3. Lifetime account summary from <profileDir>/stats-cache.json plus bounded recent post-cache JSONL session deltas under <profileDir>/projects/.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  asRecord,
  mergePlanLimitWindows,
  type AgentProfileUsage,
  type CollectionStatus,
  type CostMetrics,
  type PlanLimitWindow,
  type StatusLineState,
  type TelemetryOrigin,
  type TokenUsageMetrics,
  type UsageStatusReason,
  type WindowUtilization,
} from '@anvilary/workbench-shared';
import { agentStatusDir, integrationsDir } from '../../shared/app-paths.js';
import { planWindowsOfRecord } from '../plan-limits.js';
import { claudeStatusLineStateOf } from '../claude-code/statusline-settings.js';
import {
  CLAUDE_STATUS_LINE_READABLE_VERSIONS,
  claudeStatusLineFragment,
  claudeStatusLineScriptPath,
} from '../claude-code/statusline-script.js';
import {
  matchStatusRecordAttribution,
  partitionQuotaWindows,
  profileHomeHashes,
} from './attribution.js';
import type { DiscoveredProfile } from './discovery.js';

const MAX_STATUS_FILES = 200;
const STATUS_MAX_BYTES = 64 * 1024;
const STATUS_MAX_AGE_MS = 8 * 24 * 60 * 60 * 1000;
const MAX_PROJECT_DIRS = 128;
const MAX_EXACT_DELTA_FILES = 16;
const MAX_EXACT_DELTA_FILE_BYTES = 512 * 1024;
const MAX_RECENT_JSONL_SESSIONS = 4;
const JSONL_TAIL_MAX_BYTES = 64 * 1024;
const CACHE_STALE_GAP_MS = 12 * 60 * 60 * 1000;

export interface ClaudeCollectionOptions {
  readonly statusDir?: string;
  readonly integrationsPath?: string;
  readonly siblingProfileIds?: ReadonlySet<string>;
  readonly nowMs?: number;
}

const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

interface StatsModelEntry {
  inputTokens?: unknown;
  outputTokens?: unknown;
  cacheReadInputTokens?: unknown;
  cacheCreationInputTokens?: unknown;
  costUSD?: unknown;
}

/** Reads `<profileDir>/settings.json` statusLine state cleanly without throwing. */
export function readClaudeProfileStatusLineState(profileDir: string): StatusLineState {
  const filePath = path.join(profileDir, 'settings.json');
  try {
    if (!fs.existsSync(filePath)) return 'missing';
    const info = fs.statSync(filePath);
    if (!info.isFile() || info.size > 1024 * 1024) return 'unreadable';
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = asRecord(JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw));
    if (parsed === null) return 'unreadable';
    return claudeStatusLineStateOf(parsed['statusLine']);
  } catch {
    return 'unreadable';
  }
}

/** Parses `<profileDir>/stats-cache.json` cleanly, preserving explicit-zero vs missing cost semantics. */
export function parseClaudeStatsCache(filePath: string): {
  tokens: TokenUsageMetrics;
  cost: CostMetrics;
  lastModel: string | null;
  observedAt: number | null;
  cacheCutoffMs: number | null;
  error?: string;
} {
  if (!fs.existsSync(filePath)) {
    return {
      tokens: { status: 'unavailable' },
      cost: { status: 'unavailable' },
      lastModel: null,
      observedAt: null,
      cacheCutoffMs: null,
    };
  }

  try {
    const stat = fs.statSync(filePath);
    const raw = fs.readFileSync(filePath, 'utf8');
    const json = JSON.parse(raw) as {
      lastComputedDate?: string;
      modelUsage?: Record<string, StatsModelEntry>;
    };

    const modelUsage = json.modelUsage;
    if (!modelUsage || typeof modelUsage !== 'object') {
      return {
        tokens: { status: 'unavailable' },
        cost: { status: 'unavailable' },
        lastModel: null,
        observedAt: stat.mtimeMs,
        cacheCutoffMs: stat.mtimeMs,
        error: 'stats-cache.json contains no modelUsage dictionary',
      };
    }

    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let totalCacheCreation = 0;
    let totalCostUSD = 0;
    let hasExplicitCost = false;
    let bestModel: string | null = null;
    let maxModelTokens = -1;

    for (const [modelName, usage] of Object.entries(modelUsage)) {
      if (!usage || typeof usage !== 'object') continue;
      const inTok = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0;
      const outTok = typeof usage.outputTokens === 'number' ? usage.outputTokens : 0;
      const cRead = typeof usage.cacheReadInputTokens === 'number' ? usage.cacheReadInputTokens : 0;
      const cCreate = typeof usage.cacheCreationInputTokens === 'number' ? usage.cacheCreationInputTokens : 0;

      totalInput += inTok;
      totalOutput += outTok;
      totalCacheRead += cRead;
      totalCacheCreation += cCreate;

      if (typeof usage.costUSD === 'number' && Number.isFinite(usage.costUSD)) {
        totalCostUSD += usage.costUSD;
        hasExplicitCost = true;
      }

      const modelSum = inTok + outTok + cRead + cCreate;
      if (modelSum > maxModelTokens) {
        maxModelTokens = modelSum;
        bestModel = modelName;
      }
    }

    const totalCached = totalCacheRead + totalCacheCreation;
    const totalTokens = totalInput + totalOutput + totalCached;

    let observedAt: number | null = stat.mtimeMs;
    let cacheCutoffMs: number = stat.mtimeMs;
    if (json.lastComputedDate) {
      const parsedDate = Date.parse(json.lastComputedDate);
      if (Number.isFinite(parsedDate)) {
        observedAt = parsedDate;
      }
      const endOfDay = Date.parse(`${json.lastComputedDate}T23:59:59.999Z`);
      if (Number.isFinite(endOfDay)) {
        cacheCutoffMs = endOfDay;
      }
    }

    const cost: CostMetrics = hasExplicitCost
      ? {
          status: totalCostUSD === 0 ? 'zero' : 'available',
          currency: 'USD',
          amount: totalCostUSD,
        }
      : {
          status: 'unavailable',
          currency: 'USD',
        };

    return {
      tokens: {
        status: totalTokens === 0 ? 'zero' : 'available',
        inputTokens: totalInput,
        outputTokens: totalOutput,
        cachedInputTokens: totalCached,
        totalTokens,
        scope: 'account-cache',
        observedAt: observedAt ?? undefined,
      },
      cost,
      lastModel: bestModel,
      observedAt,
      cacheCutoffMs,
    };
  } catch (error) {
    return {
      tokens: { status: 'error' },
      cost: { status: 'error' },
      lastModel: null,
      observedAt: null,
      cacheCutoffMs: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

interface SessionJsonlMeta {
  sessionId: string;
  filePath: string;
  mtimeMs: number;
  size: number;
}

/** Enumerates `.jsonl` session files under `<profileDir>/projects` sorted newest-first without deep unbounded recursion. */
function listClaudeProjectSessions(profileDir: string): {
  sessions: SessionJsonlMeta[];
  sessionIds: Set<string>;
} {
  const projectsDir = path.join(profileDir, 'projects');
  const sessions: SessionJsonlMeta[] = [];
  const sessionIds = new Set<string>();
  if (!fs.existsSync(projectsDir)) return { sessions, sessionIds };

  try {
    const projectFolders = fs.readdirSync(projectsDir).slice(0, MAX_PROJECT_DIRS);
    for (const folder of projectFolders) {
      const folderPath = path.join(projectsDir, folder);
      try {
        if (!fs.statSync(folderPath).isDirectory()) continue;
        for (const file of fs.readdirSync(folderPath)) {
          if (!file.endsWith('.jsonl')) continue;
          const sessionId = file.slice(0, -'.jsonl'.length).toLowerCase();
          sessionIds.add(sessionId);
          const filePath = path.join(folderPath, file);
          try {
            const st = fs.statSync(filePath);
            if (st.isFile() && st.size > 0) {
              sessions.push({ sessionId, filePath, mtimeMs: st.mtimeMs, size: st.size });
            }
          } catch {
            // Skip unreadable session file.
          }
        }
      } catch {
        // Skip unreadable project folder.
      }
    }
  } catch {
    return { sessions, sessionIds };
  }

  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { sessions, sessionIds };
}

/**
 * Reads deduplicated assistant message token counts from a Claude session JSONL.
 * When `afterTimestampMs` is supplied, reads the file cleanly and filters individual
 * messages strictly by `parsed.timestamp > afterTimestampMs` so pre-cache turns in
 * multi-day sessions are never double-counted.
 */
function readSessionJsonlTokens(
  filePath: string,
  options: { fullRead?: boolean; afterTimestampMs?: number | null } = {},
): {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  model: string | null;
  truncatedTail: boolean;
} {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let model: string | null = null;
  let truncatedTail = false;

  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) {
      return { inputTokens, outputTokens, cachedTokens, model, truncatedTail };
    }
    const readSize = options.fullRead ? st.size : Math.min(st.size, JSONL_TAIL_MAX_BYTES);
    truncatedTail = !options.fullRead && st.size > readSize;
    const fd = fs.openSync(filePath, 'r');
    let chunk = '';
    try {
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, Math.max(0, st.size - readSize));
      chunk = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }

    const lines = chunk.split('\n');
    const startIdx = truncatedTail ? 1 : 0;
    const perMessage = new Map<string, { inT: number; outT: number; cacheT: number }>();

    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i]?.trim();
      if (!line) continue;
      let parsed: Record<string, unknown> | null;
      try {
        parsed = asRecord(JSON.parse(line));
      } catch {
        continue;
      }
      if (!parsed || parsed['isSidechain'] === true) continue;

      if (typeof options.afterTimestampMs === 'number' && Number.isFinite(options.afterTimestampMs)) {
        const rawTs = parsed['timestamp'];
        const entryTs = typeof rawTs === 'string' ? Date.parse(rawTs) : Number.NaN;
        if (!Number.isFinite(entryTs) || entryTs <= options.afterTimestampMs) {
          continue;
        }
      }

      const msg = asRecord(parsed['message']);
      if (!msg) continue;
      if (typeof msg['model'] === 'string' && msg['model'].trim()) {
        model = msg['model'].trim();
      }
      const usage = asRecord(msg['usage']);
      if (!usage) continue;

      const inT = num(usage['input_tokens']) ?? 0;
      const outT = num(usage['output_tokens']) ?? 0;
      const cacheT =
        (num(usage['cache_read_input_tokens']) ?? 0) +
        (num(usage['cache_creation_input_tokens']) ?? 0);
      if (inT + outT + cacheT === 0) continue;

      const msgKey =
        (typeof msg['id'] === 'string' && msg['id']) ||
        (typeof parsed['requestId'] === 'string' && parsed['requestId']) ||
        (typeof parsed['uuid'] === 'string' && parsed['uuid']) ||
        `line-${i}`;

      const prev = perMessage.get(msgKey);
      if (!prev || inT + outT + cacheT >= prev.inT + prev.outT + prev.cacheT) {
        perMessage.set(msgKey, { inT, outT, cacheT });
      }
    }

    for (const u of perMessage.values()) {
      inputTokens += u.inT;
      outputTokens += u.outT;
      cachedTokens += u.cacheT;
    }
  } catch {
    // Ignore session read error.
  }

  return { inputTokens, outputTokens, cachedTokens, model, truncatedTail };
}

/** Reads Claude Code plan limits from statusline files attributed strictly to this profile. */
export function readClaudeStatusLineLimits(
  profile?: Pick<DiscoveredProfile, 'profileId' | 'profileDir' | 'canonicalDir'>,
  sessionIds?: ReadonlySet<string>,
  options: ClaudeCollectionOptions = {},
): {
  fiveHour: WindowUtilization;
  weekly: WindowUtilization;
  quotaWindows: WindowUtilization[];
  observedAt: number | null;
  hasAnyRecord: boolean;
} {
  const empty = {
    fiveHour: { status: 'unavailable', windowMinutes: 300 } as WindowUtilization,
    weekly: { status: 'unavailable', windowMinutes: 10080 } as WindowUtilization,
    quotaWindows: [] as WindowUtilization[],
    observedAt: null,
    hasAnyRecord: false,
  };

  const dir = options.statusDir ?? agentStatusDir('claude-code');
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
        // Ignore transient stat failure.
      }
    }
    dated.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const bounded = dated.slice(0, MAX_STATUS_FILES);

    const profileHashes = profile ? profileHomeHashes(profile) : null;
    let mergedWindows: PlanLimitWindow[] = [];
    let latestObserved = 0;
    let hasAnyRecord = false;

    for (const entry of bounded) {
      try {
        const parsed = asRecord(JSON.parse(fs.readFileSync(entry.filePath, 'utf8')));
        if (parsed === null) continue;
        if (
          typeof parsed['v'] !== 'number' ||
          !CLAUDE_STATUS_LINE_READABLE_VERSIONS.includes(parsed['v'])
        ) {
          continue;
        }

        if (profile && profileHashes) {
          const decision = matchStatusRecordAttribution(parsed, profile, profileHashes, options.siblingProfileIds);
          if (decision === 'mismatched') continue;
          if (decision === 'legacy-untagged') {
            const sid = typeof parsed['sessionId'] === 'string' ? parsed['sessionId'].toLowerCase() : '';
            if (!sid || !sessionIds?.has(sid)) continue;
          }
        }

        hasAnyRecord = true;
        const recordAt = num(parsed['at']) ?? entry.mtimeMs;
        latestObserved = Math.max(latestObserved, recordAt);
        const windows = planWindowsOfRecord(parsed);
        if (windows && windows.length > 0) {
          mergedWindows = mergePlanLimitWindows(mergedWindows, windows);
        }
      } catch {
        // Ignore corrupted JSON record.
      }
    }

    if (!hasAnyRecord) return empty;

    const partitioned = partitionQuotaWindows(mergedWindows, nowMs);
    const latestWindowObs = mergedWindows.reduce((max, w) => Math.max(max, w.observedAt), 0);
    return {
      fiveHour: partitioned.fiveHour,
      weekly: partitioned.weekly,
      quotaWindows: partitioned.allWindows,
      observedAt: Math.max(latestObserved, latestWindowObs) || null,
      hasAnyRecord: true,
    };
  } catch {
    return empty;
  }
}

function resolveClaudeStatusReason(
  hasQuota: boolean,
  allExpired: boolean,
  anyStale: boolean,
  tokensStale: boolean,
  statusLineState: StatusLineState,
): UsageStatusReason | undefined {
  if (allExpired) return 'quota_expired';
  if (hasQuota) return anyStale || tokensStale ? 'telemetry_stale' : undefined;
  switch (statusLineState) {
    case 'missing':
      return 'statusline_missing';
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

/** Collects full read-only usage telemetry for a Claude Code profile. */
export function collectClaudeUsage(
  profile: DiscoveredProfile,
  options: ClaudeCollectionOptions = {},
): AgentProfileUsage {
  const provider = profile.defaultProvider || profile.provider || 'Anthropic';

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
      cost: { status: 'unavailable' },
    };
  }

  const statusLineState = readClaudeProfileStatusLineState(profile.profileDir);
  const scriptPath = claudeStatusLineScriptPath(options.integrationsPath ?? integrationsDir());
  const statusLineSetup = {
    state: statusLineState,
    settingsPath: path.join(profile.profileDir, 'settings.json'),
    scriptPath,
    fragment: claudeStatusLineFragment(scriptPath, process.platform),
  };
  const { sessions, sessionIds } = listClaudeProjectSessions(profile.profileDir);
  const limits = readClaudeStatusLineLimits(profile, sessionIds, options);
  const stats = parseClaudeStatsCache(path.join(profile.profileDir, 'stats-cache.json'));

  const cutoffMs = stats.cacheCutoffMs;
  const postCacheSessions =
    cutoffMs !== null
      ? sessions.filter((s) => s.mtimeMs > cutoffMs + CACHE_STALE_GAP_MS)
      : sessions;
  const cacheIsStale = cutoffMs !== null && postCacheSessions.length > 0;

  let tokens = stats.tokens;
  let lastModel = stats.lastModel;
  let tokensObservedAt = stats.observedAt;
  let telemetryOrigin: TelemetryOrigin = 'none';

  if (stats.tokens.status === 'available' || stats.tokens.status === 'zero') {
    if (cacheIsStale) {
      const canComputeExactDelta =
        postCacheSessions.length <= MAX_EXACT_DELTA_FILES &&
        postCacheSessions.every((s) => s.size <= MAX_EXACT_DELTA_FILE_BYTES);

      if (canComputeExactDelta) {
        let deltaIn = 0;
        let deltaOut = 0;
        let deltaCache = 0;
        for (const s of postCacheSessions) {
          const parsed = readSessionJsonlTokens(s.filePath, {
            fullRead: true,
            afterTimestampMs: cutoffMs,
          });
          deltaIn += parsed.inputTokens;
          deltaOut += parsed.outputTokens;
          deltaCache += parsed.cachedTokens;
          if (!lastModel && parsed.model) lastModel = parsed.model;
        }
        const latestPostMtime = Math.floor(postCacheSessions[0]!.mtimeMs);
        tokens = {
          ...stats.tokens,
          inputTokens: (stats.tokens.inputTokens ?? 0) + deltaIn,
          outputTokens: (stats.tokens.outputTokens ?? 0) + deltaOut,
          cachedInputTokens: (stats.tokens.cachedInputTokens ?? 0) + deltaCache,
          totalTokens: (stats.tokens.totalTokens ?? 0) + deltaIn + deltaOut + deltaCache,
          scope: 'account-cache',
          sessionsSampled: postCacheSessions.length,
          totalPostCacheSessions: postCacheSessions.length,
          observedAt: latestPostMtime,
        };
        tokensObservedAt = latestPostMtime;
      } else {
        // Large backlog (>16 files or >512KB files): preserve exact cache total and mark stale/partial instead of folding an incomplete tail.
        tokens = {
          ...stats.tokens,
          scope: 'account-cache',
          totalPostCacheSessions: postCacheSessions.length,
          isPartial: true,
          isStale: true,
        };
      }
      telemetryOrigin = limits.hasAnyRecord ? 'statusline-and-stats-cache' : 'stats-cache-and-jsonl';
    } else {
      telemetryOrigin = limits.hasAnyRecord ? 'statusline-and-stats-cache' : 'stats-cache';
    }
  } else if (sessions.length > 0) {
    const sample = sessions.slice(0, MAX_RECENT_JSONL_SESSIONS);
    let inT = 0;
    let outT = 0;
    let cacheT = 0;
    let anyTruncated = false;
    for (const s of sample) {
      const parsed = readSessionJsonlTokens(s.filePath, { fullRead: s.size <= JSONL_TAIL_MAX_BYTES });
      inT += parsed.inputTokens;
      outT += parsed.outputTokens;
      cacheT += parsed.cachedTokens;
      if (parsed.truncatedTail) anyTruncated = true;
      if (!lastModel && parsed.model) lastModel = parsed.model;
    }
    const total = inT + outT + cacheT;
    const newestMtime = Math.floor(sessions[0]!.mtimeMs);
    const partialSample = sessions.length > MAX_RECENT_JSONL_SESSIONS || anyTruncated;
    tokens = {
      status: total === 0 ? 'zero' : 'available',
      inputTokens: inT,
      outputTokens: outT,
      cachedInputTokens: cacheT > 0 ? cacheT : undefined,
      totalTokens: total,
      scope: 'recent-sessions',
      sessionsSampled: sample.length,
      totalPostCacheSessions: sessions.length,
      isPartial: partialSample || undefined,
      observedAt: newestMtime,
      isStale: partialSample || undefined,
    };
    tokensObservedAt = newestMtime;
    telemetryOrigin = limits.hasAnyRecord ? 'statusline' : 'stats-cache-and-jsonl';
  } else if (limits.hasAnyRecord) {
    telemetryOrigin = 'statusline';
  }

  const has5h = limits.fiveHour.status === 'available' || limits.fiveHour.status === 'zero';
  const hasWeekly = limits.weekly.status === 'available' || limits.weekly.status === 'zero';
  const hasAnyQuota = limits.quotaWindows.length > 0 || has5h || hasWeekly;

  const allExpired =
    hasAnyQuota &&
    (limits.quotaWindows.length > 0
      ? limits.quotaWindows.every((w) => w.isExpired === true)
      : [limits.fiveHour, limits.weekly]
          .filter((w) => w.status === 'available' || w.status === 'zero')
          .every((w) => w.isExpired === true));
  const anyQuotaStale =
    allExpired ||
    limits.quotaWindows.some((w) => w.isStale === true) ||
    limits.fiveHour.isStale === true ||
    limits.weekly.isStale === true;
  const tokensStale = tokens.isStale === true || (cacheIsStale && !hasAnyQuota);

  const statusReason = resolveClaudeStatusReason(
    hasAnyQuota,
    allExpired,
    anyQuotaStale,
    tokensStale,
    statusLineState,
  );

  let collectionStatus: CollectionStatus = 'unavailable';
  if (stats.error && !hasAnyQuota && tokens.status === 'error') {
    collectionStatus = 'error';
  } else if (hasAnyQuota && !allExpired) {
    collectionStatus = has5h && hasWeekly ? 'healthy' : 'partial';
  } else if (tokens.status === 'available' || tokens.status === 'zero') {
    collectionStatus = 'partial';
  }

  const observedAt =
    Math.max(limits.observedAt ?? 0, tokensObservedAt ?? 0) || undefined;
  const isStale = (anyQuotaStale || tokensStale) || undefined;
  const quotaWindows = limits.quotaWindows.some((w) => w.windowId !== 'five_hour' && w.windowId !== 'seven_day')
    ? limits.quotaWindows
    : undefined;

  return {
    profileId: profile.profileId,
    label: profile.label,
    provider,
    model: lastModel,
    profileDir: profile.profileDir,
    canonicalDir: profile.canonicalDir,
    isSharedStorage: profile.isSharedStorage,
    sharedWithProfileId: profile.sharedWithProfileId,
    availability: profile.availability,
    availabilityMessage: profile.availabilityMessage,
    collectionStatus,
    collectionError: stats.error,
    observedAt,
    isStale,
    telemetryOrigin,
    statusLineState,
    statusLineSetup,
    statusReason,
    fiveHourUtilization: limits.fiveHour,
    weeklyUtilization: limits.weekly,
    quotaWindows,
    tokens,
    cost: stats.cost,
  };
}
