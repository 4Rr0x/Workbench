/**
 * Types and schema for the Agents Usage monitoring system (Settings > Agents Usage).
 *
 * Provides read-only telemetry aggregation across Codex, AGY, and Claude profiles.
 * Distinguishes between zero usage, unavailable telemetry, missing profiles,
 * collection errors, unsupported metrics, stale observations, and expired windows.
 */

import type { StatusLineSetupInfo, StatusLineState } from './agents.js';

export type MetricStatus = 'available' | 'zero' | 'unavailable' | 'unsupported' | 'error';

export type TokenScope = 'account-cache' | 'session-total' | 'latest-turn' | 'recent-sessions';

export type TelemetryOrigin =
  | 'rollout-log'
  | 'statusline'
  | 'brain-transcript'
  | 'stats-cache'
  | 'stats-cache-and-jsonl'
  | 'statusline-and-stats-cache'
  | 'none';

export type UsageStatusReason =
  | 'statusline_missing'
  | 'statusline_other_command'
  | 'statusline_disabled'
  | 'statusline_unreadable'
  | 'statusline_awaiting_event'
  | 'quota_expired'
  | 'telemetry_stale'
  | 'missing_profile_dir'
  | 'missing_cli_binary'
  | 'shared_storage';

export interface WindowUtilization {
  readonly status: MetricStatus;
  /** Stable identifier of the quota window when reported (e.g. 'five_hour', 'gemini-weekly'). */
  readonly windowId?: string;
  /** Optional display label when distinct from generic 5h/weekly headings. */
  readonly label?: string;
  /** Percentage used (0..100) when status is 'available' or 'zero'. */
  readonly usedPercent?: number;
  /** Duration of window in minutes when known (e.g. 300 for 5 hours, 10080 for weekly). */
  readonly windowMinutes?: number;
  /** Absolute epoch ms when the quota window resets, if reported by telemetry. */
  readonly resetsAt?: number;
  /** Relative seconds until reset, if reported by telemetry. */
  readonly resetsInSeconds?: number;
  /** Epoch ms when this window value was observed. */
  readonly observedAt?: number;
  /** True when the observation age exceeds the active freshness threshold. */
  readonly isStale?: boolean;
  /** True when resetsAt is in the past so the window reset has elapsed. */
  readonly isExpired?: boolean;
}

export interface TokenUsageMetrics {
  readonly status: MetricStatus;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly totalTokens?: number;
  readonly reasoningOutputTokens?: number;
  /** Scope of the recorded tokens so single-turn/session values are never misread as account lifetime totals. */
  readonly scope?: TokenScope;
  /** Number of sessions included when scope is bounded/recent sessions or complete post-cache delta. */
  readonly sessionsSampled?: number;
  /** Number of post-cache or session files discovered when a complete sum was not computed. */
  readonly totalPostCacheSessions?: number;
  /** True when the reported token count represents a bounded or incomplete sample. */
  readonly isPartial?: boolean;
  /** Epoch ms of the token observation when distinct from profile observedAt. */
  readonly observedAt?: number;
  /** True when token telemetry is known to lag behind newer local session activity. */
  readonly isStale?: boolean;
}

export interface CostMetrics {
  readonly status: MetricStatus;
  readonly currency?: string;
  readonly amount?: number;
}

export type ProfileAvailability = 'available' | 'missing' | 'unconfigured' | 'error';
export type CollectionStatus = 'healthy' | 'partial' | 'unavailable' | 'missing' | 'error';

export interface AgentProfileUsage {
  readonly profileId: string;
  readonly label: string;
  /** Subscription / CLI quota owner (OpenAI, Google, Anthropic). */
  readonly provider: string;
  /** Underlying model vendor when it differs from the CLI quota owner (e.g. Anthropic Claude inside AGY). */
  readonly modelProvider?: string;
  readonly model: string | null;
  readonly profileDir: string;
  readonly canonicalDir: string;
  readonly isSharedStorage: boolean;
  readonly sharedWithProfileId?: string;
  readonly availability: ProfileAvailability;
  readonly availabilityMessage?: string;
  readonly collectionStatus: CollectionStatus;
  readonly collectionError?: string;
  readonly observedAt?: number;
  readonly isStale?: boolean;
  readonly telemetryOrigin?: TelemetryOrigin;
  readonly statusLineState?: StatusLineState | 'unsupported';
  readonly statusLineSetup?: StatusLineSetupInfo;
  readonly statusReason?: UsageStatusReason;
  readonly fiveHourUtilization: WindowUtilization;
  readonly weeklyUtilization: WindowUtilization;
  /** Additional or model-specific quota windows reported by telemetry (daily, monthly, model-scoped). */
  readonly quotaWindows?: readonly WindowUtilization[];
  readonly tokens: TokenUsageMetrics;
  readonly cost: CostMetrics;
  readonly planType?: string;
  readonly credits?: {
    readonly hasCredits: boolean;
    readonly balance?: string;
    readonly unlimited?: boolean;
  };
}

export interface ProviderUsageSummary {
  readonly provider: string;
  readonly profileCount: number;
  readonly availableCount: number;
  readonly totalTokens: number;
  readonly tokenScope?: TokenScope | 'mixed';
  readonly totalCostUSD?: number;
  readonly status: 'healthy' | 'degraded' | 'unavailable' | 'missing';
}

export interface TokenScopeBreakdown {
  readonly accountTokens: number;
  readonly sessionTokens: number;
  readonly recentSessionTokens?: number;
  readonly latestTurnTokens: number;
  readonly hasMixedScopes: boolean;
}

export interface AggregatedUsageSummary {
  readonly totalProfiles: number;
  readonly availableProfiles: number;
  readonly missingProfiles: number;
  readonly totalTokens: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCachedTokens: number;
  readonly totalCostUSD: number;
  readonly scopeBreakdown?: TokenScopeBreakdown;
  readonly lastRefresh: number;
  readonly status: 'ok' | 'partial' | 'error';
}

export interface AgentsUsageSnapshot {
  readonly aggregated: AggregatedUsageSummary;
  readonly providers: readonly ProviderUsageSummary[];
  readonly profiles: readonly AgentProfileUsage[];
}
