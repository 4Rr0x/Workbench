import type {
  AgentProfileUsage,
  AgentsUsageSnapshot,
  AggregatedUsageSummary,
  ProviderUsageSummary,
  TokenScope,
  TokenScopeBreakdown,
} from '@anvilary/workbench-shared';
import { agentStatusDir } from '../../shared/app-paths.js';
import { STATUS_LINE_READABLE_VERSIONS } from '../antigravity/statusline-script.js';
import { CLAUDE_STATUS_LINE_READABLE_VERSIONS } from '../claude-code/statusline-script.js';
import { loadStatusRecordCache, type PreloadedStatusDirectory } from './attribution.js';
import { discoverProfiles, type MonitoredProfileConfig } from './discovery.js';
import { collectCodexUsage } from './codex-collector.js';
import { collectClaudeUsage } from './claude-collector.js';
import { collectAntigravityUsage } from './antigravity-collector.js';

export interface UsageCollectorOptions {
  readonly configs?: readonly MonitoredProfileConfig[];
  readonly cacheTtlMs?: number;
  readonly antigravityStatusDir?: string;
  readonly claudeStatusDir?: string;
  readonly integrationsPath?: string;
  readonly nowMs?: number;
}

export class AgentsUsageCollector {
  private cachedSnapshot: AgentsUsageSnapshot | null = null;
  private cacheExpiresAt = 0;
  private inflight: Promise<AgentsUsageSnapshot> | null = null;

  constructor(private readonly options: UsageCollectorOptions = {}) {}

  /**
   * Retrieves the current usage snapshot across all monitored profiles.
   * Uses cached results within TTL unless forceRefresh is true.
   */
  async getSnapshot(forceRefresh = false): Promise<AgentsUsageSnapshot> {
    const now = Date.now();
    const ttl = this.options.cacheTtlMs ?? 5000;

    if (!forceRefresh && this.cachedSnapshot && now < this.cacheExpiresAt) {
      return this.cachedSnapshot;
    }

    if (this.inflight) {
      return this.inflight;
    }

    this.inflight = this.collectAll(now).finally(() => {
      this.inflight = null;
    });

    const snapshot = await this.inflight;
    this.cachedSnapshot = snapshot;
    this.cacheExpiresAt = now + ttl;
    return snapshot;
  }

  private async collectAll(timestamp: number): Promise<AgentsUsageSnapshot> {
    const effectiveNow = this.options.nowMs ?? timestamp;
    const discovered = discoverProfiles(this.options.configs);

    const siblingsByCanonical = new Map<string, Set<string>>();
    let needsAgyDir = false;
    let needsClaudeDir = false;
    for (const p of discovered) {
      let set = siblingsByCanonical.get(p.canonicalDir);
      if (!set) {
        set = new Set<string>();
        siblingsByCanonical.set(p.canonicalDir, set);
      }
      set.add(p.profileId);
      if (p.profileId.startsWith('agy') || (!p.profileId.startsWith('codex') && !p.profileId.startsWith('claude') && p.defaultProvider !== 'OpenAI' && p.defaultProvider !== 'Anthropic')) {
        needsAgyDir = true;
      }
      if (p.profileId === 'claude-code' || p.profileId.startsWith('claude') || (!p.profileId.startsWith('codex') && !p.profileId.startsWith('agy') && p.defaultProvider === 'Anthropic')) {
        needsClaudeDir = true;
      }
    }

    const agyCache: PreloadedStatusDirectory | undefined = needsAgyDir
      ? loadStatusRecordCache(
          this.options.antigravityStatusDir ?? agentStatusDir('antigravity'),
          STATUS_LINE_READABLE_VERSIONS,
          effectiveNow,
        )
      : undefined;
    const claudeCache: PreloadedStatusDirectory | undefined = needsClaudeDir
      ? loadStatusRecordCache(
          this.options.claudeStatusDir ?? agentStatusDir('claude-code'),
          CLAUDE_STATUS_LINE_READABLE_VERSIONS,
          effectiveNow,
        )
      : undefined;

    const profilePromises = discovered.map((profile) => {
      const siblingProfileIds = siblingsByCanonical.get(profile.canonicalDir);
      const otherProfileDirs = discovered
        .filter((other) => other.canonicalDir !== profile.canonicalDir)
        .map((other) => other.profileDir);
      try {
        if (profile.profileId.startsWith('codex')) {
          return Promise.resolve(collectCodexUsage(profile));
        } else if (profile.profileId === 'claude-code' || profile.profileId.startsWith('claude')) {
          return Promise.resolve(collectClaudeUsage(profile, {
            statusDir: this.options.claudeStatusDir,
            integrationsPath: this.options.integrationsPath,
            siblingProfileIds,
            otherProfileDirs,
            preloadedDirectory: claudeCache,
            nowMs: effectiveNow,
          }));
        } else if (profile.profileId.startsWith('agy')) {
          return Promise.resolve(collectAntigravityUsage(profile, {
            statusDir: this.options.antigravityStatusDir,
            integrationsPath: this.options.integrationsPath,
            siblingProfileIds,
            otherProfileDirs,
            preloadedDirectory: agyCache,
            nowMs: effectiveNow,
          }));
        } else {
          // Fallback based on defaultProvider
          if (profile.defaultProvider === 'OpenAI') return Promise.resolve(collectCodexUsage(profile));
          if (profile.defaultProvider === 'Anthropic') {
            return Promise.resolve(collectClaudeUsage(profile, {
              statusDir: this.options.claudeStatusDir,
              integrationsPath: this.options.integrationsPath,
              siblingProfileIds,
              otherProfileDirs,
              preloadedDirectory: claudeCache,
              nowMs: effectiveNow,
            }));
          }
          return Promise.resolve(collectAntigravityUsage(profile, {
            statusDir: this.options.antigravityStatusDir,
            integrationsPath: this.options.integrationsPath,
            siblingProfileIds,
            otherProfileDirs,
            preloadedDirectory: agyCache,
            nowMs: effectiveNow,
          }));
        }
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        const fallback: AgentProfileUsage = {
          profileId: profile.profileId,
          label: profile.label,
          provider: profile.defaultProvider,
          model: null,
          profileDir: profile.profileDir,
          canonicalDir: profile.canonicalDir,
          isSharedStorage: profile.isSharedStorage,
          sharedWithProfileId: profile.sharedWithProfileId,
          availability: profile.availability,
          availabilityMessage: profile.availabilityMessage,
          collectionStatus: 'error',
          collectionError: errorMsg,
          fiveHourUtilization: { status: 'error', windowMinutes: 300 },
          weeklyUtilization: { status: 'error', windowMinutes: 10080 },
          tokens: { status: 'error' },
          cost: { status: 'error' },
        };
        return Promise.resolve(fallback);
      }
    });

    const settled = await Promise.allSettled(profilePromises);
    const profiles: AgentProfileUsage[] = settled.map((res, index) => {
      if (res.status === 'fulfilled') return res.value;
      const profile = discovered[index]!;
      return {
        profileId: profile.profileId,
        label: profile.label,
        provider: profile.defaultProvider,
        model: null,
        profileDir: profile.profileDir,
        canonicalDir: profile.canonicalDir,
        isSharedStorage: profile.isSharedStorage,
        sharedWithProfileId: profile.sharedWithProfileId,
        availability: profile.availability,
        availabilityMessage: profile.availabilityMessage,
        collectionStatus: 'error',
        collectionError: res.reason instanceof Error ? res.reason.message : String(res.reason),
        fiveHourUtilization: { status: 'error', windowMinutes: 300 },
        weeklyUtilization: { status: 'error', windowMinutes: 10080 },
        tokens: { status: 'error' },
        cost: { status: 'error' },
      };
    });

    // Providers summary
    const providerMap = new Map<string, {
      profileCount: number;
      availableCount: number;
      totalTokens: number;
      totalCostUSD: number;
      scopes: Set<TokenScope>;
      hasError: boolean;
      hasTelemetry: boolean;
    }>();

    let totalTokens = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCachedTokens = 0;
    let totalCostUSD = 0;
    let accountTokens = 0;
    let sessionTokens = 0;
    let recentSessionTokens = 0;
    let latestTurnTokens = 0;
    const distinctScopes = new Set<TokenScope>();
    let availableProfiles = 0;
    let missingProfiles = 0;
    let anyError = false;

    for (const p of profiles) {
      if (p.availability === 'available') {
        availableProfiles++;
      } else if (p.availability === 'missing') {
        missingProfiles++;
      }

      if (p.collectionStatus === 'error') {
        anyError = true;
      }

      const provKey = p.provider;
      if (!providerMap.has(provKey)) {
        providerMap.set(provKey, {
          profileCount: 0,
          availableCount: 0,
          totalTokens: 0,
          totalCostUSD: 0,
          scopes: new Set<TokenScope>(),
          hasError: false,
          hasTelemetry: false,
        });
      }

      const provData = providerMap.get(provKey)!;
      provData.profileCount++;
      if (p.availability === 'available') provData.availableCount++;
      if (p.collectionStatus === 'error') provData.hasError = true;

      // Avoid double counting if underlying storage is shared with another profile
      if (!p.isSharedStorage) {
        if (p.tokens.status === 'available' || p.tokens.status === 'zero') {
          provData.hasTelemetry = true;
          const inp = p.tokens.inputTokens ?? 0;
          const out = p.tokens.outputTokens ?? 0;
          const cached = p.tokens.cachedInputTokens ?? 0;
          const tot = typeof p.tokens.totalTokens === 'number' ? p.tokens.totalTokens : 0;

          provData.totalTokens += tot;
          totalTokens += tot;
          totalInputTokens += inp;
          totalOutputTokens += out;
          totalCachedTokens += cached;

          if (p.tokens.scope && typeof p.tokens.totalTokens === 'number') {
            provData.scopes.add(p.tokens.scope);
            distinctScopes.add(p.tokens.scope);
            if (p.tokens.scope === 'latest-turn') {
              latestTurnTokens += tot;
            } else if (p.tokens.scope === 'recent-sessions') {
              recentSessionTokens += tot;
            } else if (p.tokens.scope === 'session-total') {
              sessionTokens += tot;
            } else {
              accountTokens += tot;
            }
          }
        }

        if (p.cost.status === 'available' || p.cost.status === 'zero') {
          const c = p.cost.amount ?? 0;
          provData.totalCostUSD += c;
          totalCostUSD += c;
        }
      }
    }

    const providers: ProviderUsageSummary[] = Array.from(providerMap.entries()).map(([provider, data]) => {
      let status: 'healthy' | 'degraded' | 'unavailable' | 'missing';
      if (data.availableCount === 0) {
        status = 'missing';
      } else if (data.hasError) {
        status = 'degraded';
      } else if (data.hasTelemetry) {
        status = 'healthy';
      } else {
        status = 'unavailable';
      }

      const tokenScope: TokenScope | 'mixed' | undefined =
        data.scopes.size > 1 ? 'mixed' : data.scopes.size === 1 ? [...data.scopes][0] : undefined;

      return {
        provider,
        profileCount: data.profileCount,
        availableCount: data.availableCount,
        totalTokens: data.totalTokens,
        tokenScope,
        totalCostUSD: data.totalCostUSD > 0 ? data.totalCostUSD : undefined,
        status,
      };
    });

    const scopeBreakdown: TokenScopeBreakdown | undefined =
      distinctScopes.size > 0
        ? {
            accountTokens,
            sessionTokens,
            recentSessionTokens: recentSessionTokens > 0 ? recentSessionTokens : undefined,
            latestTurnTokens,
            hasMixedScopes: distinctScopes.size > 1,
          }
        : undefined;

    const aggregated: AggregatedUsageSummary = {
      totalProfiles: profiles.length,
      availableProfiles,
      missingProfiles,
      totalTokens,
      totalInputTokens,
      totalOutputTokens,
      totalCachedTokens,
      totalCostUSD,
      scopeBreakdown,
      lastRefresh: timestamp,
      status: anyError ? 'partial' : 'ok',
    };

    return {
      aggregated,
      providers,
      profiles,
    };
  }
}
