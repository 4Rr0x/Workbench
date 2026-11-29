/**
 * Pure formatting and calculation helpers for the Agents Usage interface.
 *
 * Strictly distinguishes valid numeric percentages from missing, unavailable,
 * unsupported, errored, or out-of-range telemetry. Never invents usage values
 * or reset dates.
 */

import type {
  AgentProfileUsage,
  TokenScope,
  TokenScopeBreakdown,
  TokenUsageMetrics,
  WindowUtilization,
} from '@anvilary/workbench-shared';
import { t } from '../../i18n/index.js';

export const QUOTA_ELEVATED_THRESHOLD = 70;
export const QUOTA_CRITICAL_THRESHOLD = 90;

export type QuotaSeverity = 'normal' | 'elevated' | 'critical';

export interface ValidQuotaDisplay {
  readonly hasBar: true;
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly severity: QuotaSeverity;
}

export interface UnavailableQuotaDisplay {
  readonly hasBar: false;
  readonly reason: 'unavailable' | 'unsupported' | 'error';
}

export type QuotaDisplay = ValidQuotaDisplay | UnavailableQuotaDisplay;

export type TranslateFn = (key: string, vars?: Record<string, string | number>) => string;

const PLACEHOLDER = '\u2014';

export function formatTokens(n: number | undefined | null): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return PLACEHOLDER;
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString();
}

export function formatExactNumber(n: number | undefined | null): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return PLACEHOLDER;
  return n.toLocaleString();
}

export function formatPath(p: string): string {
  const parts = p.split('/');
  if (parts[1] === 'home' && parts[2]) {
    const home = '/home/' + parts[2];
    if (p === home || p.startsWith(home + '/')) {
      return '~' + p.slice(home.length);
    }
  }
  return p;
}

export function getProfileFamily(profile: Pick<AgentProfileUsage, 'provider' | 'profileId'>): 'Codex' | 'AGY' | 'Claude' | 'Other' {
  const prov = (profile.provider || '').toLowerCase();
  const id = (profile.profileId || '').toLowerCase();
  if (prov === 'openai' || id.startsWith('codex')) return 'Codex';
  if (prov === 'google' || id.startsWith('agy') || id.startsWith('antigravity')) return 'AGY';
  if (prov === 'anthropic' || id.startsWith('claude')) return 'Claude';
  return 'Other';
}

export function filterProfiles(
  profiles: readonly AgentProfileUsage[],
  providerFilter: string,
  searchQuery: string,
): AgentProfileUsage[] {
  let list = profiles as AgentProfileUsage[];
  if (providerFilter !== 'all') {
    const target = providerFilter.toLowerCase();
    list = list.filter((p) => p.provider.toLowerCase() === target);
  }
  const q = searchQuery.trim().toLowerCase();
  if (q) {
    list = list.filter(
      (p) =>
        p.profileId.toLowerCase().includes(q) ||
        p.label.toLowerCase().includes(q) ||
        (p.model && p.model.toLowerCase().includes(q)) ||
        (p.modelProvider && p.modelProvider.toLowerCase().includes(q)) ||
        (p.planType && p.planType.toLowerCase().includes(q)) ||
        p.provider.toLowerCase().includes(q),
    );
  }
  return list;
}

export interface ProfileQuotaBarItem {
  readonly key: string;
  readonly label: string;
  readonly customTag?: string;
  readonly window: WindowUtilization;
}

function callTranslate(
  customT: TranslateFn | undefined,
  key: Parameters<typeof t>[0],
  vars?: Record<string, string | number>,
): string {
  return customT ? customT(key, vars) : t(key, vars);
}

/** Formats duration or fallback title for an arbitrary quota window beyond 5h/weekly. */
export function formatCustomWindowTitle(
  win: WindowUtilization,
  customT?: TranslateFn,
): string {
  const label = win.label || win.windowId;
  if (win.windowMinutes === 300) return callTranslate(customT, 'usage.fiveHourUsage');
  if (win.windowMinutes === 1440) return label ? label : callTranslate(customT, 'usage.dailyUsage');
  if (win.windowMinutes === 10080) return callTranslate(customT, 'usage.weeklyUsage');
  if (win.windowMinutes === 43200) return label ? label : callTranslate(customT, 'usage.monthlyUsage');
  return label || callTranslate(customT, 'usage.customQuotaWindow');
}

/**
 * Resolves the quota bars to display for a profile card.
 * Keeps the primary 5-hour and weekly slots aligned while surfacing any
 * model-specific or additional windows (daily, monthly, custom) without duplication.
 */
export function selectProfileQuotaWindows(
  profile: AgentProfileUsage,
  customT?: TranslateFn,
): ProfileQuotaBarItem[] {
  const fiveHour: WindowUtilization = profile.fiveHourUtilization ?? {
    status: 'unavailable',
    windowMinutes: 300,
  };
  const weekly: WindowUtilization = profile.weeklyUtilization ?? {
    status: 'unavailable',
    windowMinutes: 10080,
  };

  const fiveHourTag =
    fiveHour.label &&
    fiveHour.label !== 'five_hour' &&
    fiveHour.label !== '5h'
      ? fiveHour.label
      : undefined;
  const weeklyTag =
    weekly.label &&
    weekly.label !== 'seven_day' &&
    weekly.label !== 'weekly'
      ? weekly.label
      : undefined;

  const items: ProfileQuotaBarItem[] = [
    {
      key: 'five-hour',
      label: callTranslate(customT, 'usage.fiveHourUsage'),
      customTag: fiveHourTag,
      window: fiveHour,
    },
    {
      key: 'weekly',
      label: callTranslate(customT, 'usage.weeklyUsage'),
      customTag: weeklyTag,
      window: weekly,
    },
  ];

  const extra = profile.quotaWindows ?? [];
  for (let i = 0; i < extra.length; i++) {
    const win = extra[i]!;
    const id = win.windowId ?? win.label;
    if (
      (id && id === fiveHour.windowId) ||
      (id && id === weekly.windowId)
    ) {
      continue;
    }
    items.push({
      key: `extra-${id ?? i}`,
      label: formatCustomWindowTitle(win, customT),
      window: win,
    });
  }

  return items;
}

/** Resolves localized i18n label for token scope so single-turn telemetry is never confused with lifetime totals. */
export function formatTokenScope(
  tokens: TokenUsageMetrics | undefined,
  customT?: TranslateFn,
): string | null {
  if (!tokens?.scope) return null;
  switch (tokens.scope) {
    case 'latest-turn':
      return callTranslate(customT, 'usage.scope.latestTurn');
    case 'session-total':
      return callTranslate(customT, 'usage.scope.sessionTotal');
    case 'recent-sessions':
      return callTranslate(customT, 'usage.scope.recentSessions', {
        count: tokens.sessionsSampled ?? 1,
      });
    case 'account-cache':
      return tokens.sessionsSampled && tokens.sessionsSampled > 0
        ? callTranslate(customT, 'usage.scope.accountCachePlusRecent', { count: tokens.sessionsSampled })
        : callTranslate(customT, 'usage.scope.accountCache');
  }
}

function labelForTokenScope(
  scope: TokenScope,
  customT?: TranslateFn,
): string {
  switch (scope) {
    case 'latest-turn':
      return callTranslate(customT, 'usage.scope.latestTurn');
    case 'session-total':
      return callTranslate(customT, 'usage.scope.sessionTotal');
    case 'recent-sessions':
      return callTranslate(customT, 'usage.scope.recentSample');
    case 'account-cache':
      return callTranslate(customT, 'usage.scope.accountCache');
  }
}

export interface GroupTokenSummary {
  readonly scopeTotals: ReadonlyMap<TokenScope, number>;
  readonly legacyUnscopedTotal: number | null;
}

/**
 * Aggregates family-level token totals strictly per scope while excluding shared-storage aliases
 * (`isSharedStorage === true`) so aliased directories are never double-counted and incompatible
 * measurement scopes (e.g. `recent-sessions` vs `session-total`) are never merged.
 */
export function summarizeGroupTokens(profiles: readonly AgentProfileUsage[]): GroupTokenSummary {
  const scopeTotals = new Map<TokenScope, number>();
  let legacyUnscopedTotal: number | null = null;

  for (const p of profiles) {
    if (p.isSharedStorage) continue;
    if (!p.tokens) continue;
    const status = p.tokens.status;
    if (status !== 'available' && status !== 'zero' && status !== undefined) continue;
    if (typeof p.tokens.totalTokens !== 'number' || !Number.isFinite(p.tokens.totalTokens)) continue;

    if (p.tokens.scope) {
      scopeTotals.set(
        p.tokens.scope,
        (scopeTotals.get(p.tokens.scope) ?? 0) + p.tokens.totalTokens,
      );
    } else {
      legacyUnscopedTotal = (legacyUnscopedTotal ?? 0) + p.tokens.totalTokens;
    }
  }

  return { scopeTotals, legacyUnscopedTotal };
}

/** Summarizes token scope label across non-shared profiles when strictly homogeneous. */
export function formatGroupScopeTag(
  profiles: readonly AgentProfileUsage[],
  customT?: TranslateFn,
): string | null {
  const { scopeTotals, legacyUnscopedTotal } = summarizeGroupTokens(profiles);
  if (legacyUnscopedTotal !== null || scopeTotals.size !== 1) return null;
  const only = [...scopeTotals.keys()][0]!;
  return labelForTokenScope(only, customT);
}

/**
 * Formats a provider family header summary without combining incompatible token scopes or
 * double-counting shared-storage profiles.
 */
export function formatGroupStats(
  profiles: readonly AgentProfileUsage[],
  availableCount: number,
  customT?: TranslateFn,
): string {
  const { scopeTotals, legacyUnscopedTotal } = summarizeGroupTokens(profiles);
  const scopeOrder: TokenScope[] = [
    'account-cache',
    'session-total',
    'recent-sessions',
    'latest-turn',
  ];

  if (scopeTotals.size === 1 && legacyUnscopedTotal === null) {
    const [scope, total] = [...scopeTotals.entries()][0]!;
    return callTranslate(customT, 'usage.groupStatsScoped', {
      available: availableCount,
      tokens: formatTokens(total),
      scope: labelForTokenScope(scope, customT),
    });
  }

  if (scopeTotals.size === 0 && legacyUnscopedTotal !== null) {
    return callTranslate(customT, 'usage.groupStats', {
      available: availableCount,
      tokens: formatTokens(legacyUnscopedTotal),
    });
  }

  const parts: string[] = [];
  for (const scope of scopeOrder) {
    const total = scopeTotals.get(scope);
    if (total === undefined) continue;
    if (scopeTotals.size > 1 && total === 0) continue;
    parts.push(
      callTranslate(customT, 'usage.groupScopeTokenPart', {
        tokens: formatTokens(total),
        scope: labelForTokenScope(scope, customT),
      }),
    );
  }
  if (legacyUnscopedTotal !== null && legacyUnscopedTotal > 0) {
    parts.push(formatTokens(legacyUnscopedTotal));
  }

  const head = callTranslate(customT, 'usage.groupAvailableOnly', { available: availableCount });
  return parts.length > 0 ? `${head} · ${parts.join(' · ')}` : head;
}

export interface ScopedSummaryRow {
  readonly key: 'account' | 'session' | 'recent' | 'turn';
  readonly label: string;
  readonly tokens: number;
}

/**
 * Builds distinct scope rows when aggregated telemetry spans multiple incompatible scopes
 * so mixed scopes (e.g. account cache vs session rollouts vs latest turn) are never presented
 * as one combined headline sum.
 */
export function buildSeparatedScopeSummaries(
  breakdown: TokenScopeBreakdown | undefined | null,
  customT?: TranslateFn,
): ScopedSummaryRow[] {
  if (!breakdown || !breakdown.hasMixedScopes) return [];
  const rows: ScopedSummaryRow[] = [];
  if (breakdown.accountTokens > 0) {
    rows.push({
      key: 'account',
      label: callTranslate(customT, 'usage.scope.accountCache'),
      tokens: breakdown.accountTokens,
    });
  }
  if (breakdown.sessionTokens > 0) {
    rows.push({
      key: 'session',
      label: callTranslate(customT, 'usage.scope.sessionTotal'),
      tokens: breakdown.sessionTokens,
    });
  }
  if ((breakdown.recentSessionTokens ?? 0) > 0) {
    rows.push({
      key: 'recent',
      label: callTranslate(customT, 'usage.scope.recentSample'),
      tokens: breakdown.recentSessionTokens!,
    });
  }
  if (breakdown.latestTurnTokens > 0) {
    rows.push({
      key: 'turn',
      label: callTranslate(customT, 'usage.scope.latestTurn'),
      tokens: breakdown.latestTurnTokens,
    });
  }
  return rows;
}

/** Maps machine statusReason to localized user-friendly guidance. */
export function formatStatusReason(
  profile: Pick<AgentProfileUsage, 'statusReason'>,
  customT?: TranslateFn,
): string | null {
  if (!profile.statusReason) return null;
  switch (profile.statusReason) {
    case 'statusline_missing':
      return callTranslate(customT, 'usage.reason.statuslineMissing');
    case 'statusline_other_command':
      return callTranslate(customT, 'usage.reason.statuslineOtherCommand');
    case 'statusline_disabled':
      return callTranslate(customT, 'usage.reason.statuslineDisabled');
    case 'statusline_unreadable':
      return callTranslate(customT, 'usage.reason.statuslineUnreadable');
    case 'statusline_awaiting_event':
      return callTranslate(customT, 'usage.reason.statuslineAwaitingEvent');
    case 'quota_expired':
      return callTranslate(customT, 'usage.reason.quotaExpired');
    case 'telemetry_stale':
      return callTranslate(customT, 'usage.reason.telemetryStale');
    case 'missing_profile_dir':
      return callTranslate(customT, 'usage.reason.missingProfileDir');
    case 'missing_cli_binary':
      return callTranslate(customT, 'usage.reason.missingCliBinary');
    case 'shared_storage':
      return callTranslate(customT, 'usage.reason.sharedStorage');
  }
}

export function computeQuotaSeverity(usedPercent: number): QuotaSeverity {
  if (usedPercent >= QUOTA_CRITICAL_THRESHOLD) return 'critical';
  if (usedPercent >= QUOTA_ELEVATED_THRESHOLD) return 'elevated';
  return 'normal';
}

export function computeQuotaFillClass(usedPercent: number): string {
  const severity = computeQuotaSeverity(usedPercent);
  if (severity === 'critical') return 'fill-critical';
  if (severity === 'elevated') return 'fill-elevated';
  return '';
}

export function computeQuotaDisplay(window: WindowUtilization | undefined | null): QuotaDisplay {
  if (!window) {
    return { hasBar: false, reason: 'unavailable' };
  }

  if (window.status === 'unsupported') {
    return { hasBar: false, reason: 'unsupported' };
  }
  if (window.status === 'error') {
    return { hasBar: false, reason: 'error' };
  }
  if (window.status === 'unavailable') {
    return { hasBar: false, reason: 'unavailable' };
  }

  const rawPercent =
    window.usedPercent !== undefined
      ? window.usedPercent
      : window.status === 'zero'
        ? 0
        : undefined;

  if (
    rawPercent === undefined ||
    rawPercent === null ||
    typeof rawPercent !== 'number' ||
    !Number.isFinite(rawPercent) ||
    rawPercent < 0 ||
    rawPercent > 100
  ) {
    return { hasBar: false, reason: 'unavailable' };
  }

  const usedPercent = Math.round(rawPercent);
  const remainingPercent = Math.min(100, Math.max(0, 100 - usedPercent));

  return {
    hasBar: true,
    usedPercent,
    remainingPercent,
    severity: computeQuotaSeverity(usedPercent),
  };
}

/**
 * Resolves the absolute epoch ms when a quota window resets.
 * Prefers `resetsAt` when valid; falls back to `anchorMs + resetsInSeconds * 1000`.
 */
export function resolveResetTimestamp(
  window: WindowUtilization | undefined | null,
  anchorMs?: number,
): number | null {
  if (!window) return null;

  if (
    typeof window.resetsAt === 'number' &&
    Number.isFinite(window.resetsAt) &&
    window.resetsAt > 0
  ) {
    return window.resetsAt;
  }

  if (
    typeof window.resetsInSeconds === 'number' &&
    Number.isFinite(window.resetsInSeconds) &&
    window.resetsInSeconds >= 0 &&
    typeof anchorMs === 'number' &&
    Number.isFinite(anchorMs)
  ) {
    return anchorMs + window.resetsInSeconds * 1000;
  }

  return null;
}

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function isNextLocalDay(target: Date, now: Date): boolean {
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return isSameLocalDay(target, tomorrow);
}

/**
 * Formats quota reset information relative to `nowMs`.
 * Anchors relative `resetsInSeconds` to `anchorMs` (snapshot observation time)
 * so countdowns tick smoothly without re-querying telemetry and never go negative.
 */
export function formatResetCountdown(
  window: WindowUtilization | undefined | null,
  options: {
    nowMs?: number;
    anchorMs?: number;
    translate?: TranslateFn;
    locale?: string;
  } = {},
): string {
  const customT = options.translate;
  const nowMs = options.nowMs ?? Date.now();
  const anchorMs = options.anchorMs ?? nowMs;
  const resetMs = resolveResetTimestamp(window, anchorMs);

  if (resetMs === null) {
    return customT ? customT('usage.resetUnavailable') : t('usage.resetUnavailable');
  }

  const remainingMs = Math.max(0, resetMs - nowMs);
  if (remainingMs < 60_000) {
    return customT ? customT('usage.resetsSoon') : t('usage.resetsSoon');
  }

  const totalMinutes = Math.floor(remainingMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  if (hours < 24) {
    if (hours === 0) {
      return customT
        ? customT('usage.resetsInMinutes', { minutes })
        : t('usage.resetsInMinutes', { minutes });
    }
    if (minutes === 0) {
      return customT
        ? customT('usage.resetsInHours', { hours })
        : t('usage.resetsInHours', { hours });
    }
    return customT
      ? customT('usage.resetsInHoursMinutes', { hours, minutes })
      : t('usage.resetsInHoursMinutes', { hours, minutes });
  }

  const targetDate = new Date(resetMs);
  const nowDate = new Date(nowMs);
  const timeStr = targetDate.toLocaleTimeString(options.locale, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  if (isNextLocalDay(targetDate, nowDate)) {
    return customT
      ? customT('usage.resetsTomorrowAt', { time: timeStr })
      : t('usage.resetsTomorrowAt', { time: timeStr });
  }

  const dateStr = targetDate.toLocaleDateString(options.locale, {
    month: 'short',
    day: 'numeric',
  });
  return customT
    ? customT('usage.resetsAtDate', { date: dateStr, time: timeStr })
    : t('usage.resetsAtDate', { date: dateStr, time: timeStr });
}

/**
 * Compact legacy helper retained for unit compatibility.
 */
export function formatReset(window: WindowUtilization, nowMs?: number, anchorMs?: number): string {
  const effectiveNow = nowMs ?? Date.now();
  const resetMs = resolveResetTimestamp(window, anchorMs ?? effectiveNow);
  if (resetMs === null) return '';
  const remainingSec = Math.max(0, Math.floor((resetMs - effectiveNow) / 1000));
  if (remainingSec < 60) return 'in <1m';
  const hours = Math.floor(remainingSec / 3600);
  const mins = Math.floor((remainingSec % 3600) / 60);
  if (hours > 0) return `in ${hours}h ${mins}m`;
  return `in ${mins}m`;
}
