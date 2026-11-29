import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultMonitoredProfiles, discoverProfiles, getUserHome, type MonitoredProfileConfig } from '../../../src/agents/usage/discovery.js';
import { collectCodexUsage } from '../../../src/agents/usage/codex-collector.js';
import { collectClaudeUsage } from '../../../src/agents/usage/claude-collector.js';
import { collectAntigravityUsage } from '../../../src/agents/usage/antigravity-collector.js';
import { AgentsUsageCollector } from '../../../src/agents/usage/collector.js';
import { installStatusLineScript, STATUS_LINE_READABLE_VERSIONS } from '../../../src/agents/antigravity/statusline-script.js';
import { installClaudeStatusLineScript } from '../../../src/agents/claude-code/statusline-script.js';
import { PlanLimitsBook, PlanLimitsRecordDir } from '../../../src/agents/plan-limits.js';
import {
  filterActiveAccountRecords,
  loadStatusRecordCache,
  profileHomeHashes,
} from '../../../src/agents/usage/attribution.js';

const execFileAsync = promisify(execFile);

describe('Agents Usage Backend', () => {
  describe('Profile Discovery & Provider Mapping', () => {
    it('a fresh HOME with no CLI directories yields only installed-CLI defaults', async () => {
      const home = await mkdtemp(join(tmpdir(), 'maw-usage-home-'));
      try {
        assert.deepEqual(defaultMonitoredProfiles({ home, env: {}, which: () => null }), []);

        const installed = new Set(['codex', 'claude']);
        const which = (name: string) => (installed.has(name) ? join('/usr/bin', name) : null);
        const configs = defaultMonitoredProfiles({ home, env: {}, which });
        assert.deepEqual(configs.map((c) => [c.profileId, c.binaryName, c.profileDir]), [
          ['codex', 'codex', join(home, '.codex')],
          ['claude-code', 'claude', join(home, '.claude')],
        ]);
        const profiles = discoverProfiles(configs, { home, env: {}, which });
        assert.deepEqual(profiles.map((p) => [p.profileId, p.provider, p.availability]), [
          ['codex', 'OpenAI', 'missing'],
          ['claude-code', 'Anthropic', 'missing'],
        ]);

        // Standard homes honour CODEX_HOME and CLAUDE_CONFIG_DIR; AGY uses the user home.
        const env = { CODEX_HOME: join(home, 'codex-home'), CLAUDE_CONFIG_DIR: join(home, 'claude-home') };
        const all = defaultMonitoredProfiles({ home, env, which: (name) => join('/usr/bin', name) });
        assert.deepEqual(all.map((c) => [c.profileId, c.profileDir]), [
          ['codex', env.CODEX_HOME], ['agy', home], ['claude-code', env.CLAUDE_CONFIG_DIR],
        ]);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    it('discovers additional accounts only from existing multi-account directories', async () => {
      const home = await mkdtemp(join(tmpdir(), 'maw-usage-home-'));
      try {
        await mkdir(join(home, '.codex'), { recursive: true });
        await writeFile(join(home, '.codex', 'auth.json'), '{}');
        for (const name of ['.codex-work', '.codex2']) {
          await mkdir(join(home, name), { recursive: true });
          await writeFile(join(home, name, 'config.toml'), '');
        }
        await mkdir(join(home, '.codex-empty'), { recursive: true }); // no auth/config files
        await mkdir(join(home, '.codex.bak'), { recursive: true });
        await writeFile(join(home, '.codex.bak', 'auth.json'), '{}'); // not an account suffix
        await writeFile(join(home, '.codexfile'), ''); // not a directory
        await mkdir(join(home, '.local/share/agy-personal-profile/home'), { recursive: true });
        await mkdir(join(home, '.local/share/agy-work-profile/home'), { recursive: true });
        await mkdir(join(home, '.local/share/agy-stale-profile'), { recursive: true }); // no home
        await mkdir(join(home, '.local/share/other-profile/home'), { recursive: true });

        const configs = defaultMonitoredProfiles({ home, env: {}, which: () => null });
        assert.deepEqual(configs.map((c) => [c.profileId, c.label, c.defaultProvider, c.binaryName]), [
          ['codex', 'Codex', 'OpenAI', 'codex'],
          ['codex-work', 'Codex work', 'OpenAI', 'codex-work'],
          ['codex2', 'Codex 2', 'OpenAI', 'codex2'],
          ['agy-personal', 'AGY personal', 'Google', 'agy-personal'],
          ['agy-work', 'AGY work', 'Google', 'agy-work'],
        ]);
        assert.equal(configs.find((c) => c.profileId === 'agy-work')!.profileDir, join(home, '.local/share/agy-work-profile/home'));
        const profiles = discoverProfiles(configs, { home, env: {}, which: () => null });
        assert.ok(profiles.every((p) => p.availability === 'available'));

        // Running inside an AGY profile home still discovers from the real home.
        assert.equal(getUserHome(join(home, '.local/share/agy-work-profile/home')), home);
        assert.equal(getUserHome(home), home);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    it('identifies missing profile directories gracefully', async () => {
      const missingConfig: MonitoredProfileConfig[] = [
        {
          profileId: 'nonexistent-profile',
          label: 'Non-existent Agent',
          agentType: 'codex',
          provider: 'OpenAI',
          profileDir: join(tmpdir(), 'nonexistent-dir-for-maw-test-' + Date.now()),
        },
      ];

      const profiles = await discoverProfiles(missingConfig);
      assert.equal(profiles.length, 1);
      assert.equal(profiles[0]!.availability, 'missing');
      assert.equal(profiles[0]!.isSharedStorage, false);
    });

    it('detects shared canonical storage between profiles', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'maw-shared-'));
      try {
        const configs: MonitoredProfileConfig[] = [
          {
            profileId: 'agent-primary',
            label: 'Primary Agent',
            agentType: 'antigravity',
            provider: 'Google',
            profileDir: tempDir,
          },
          {
            profileId: 'agent-secondary',
            label: 'Secondary Agent',
            agentType: 'antigravity',
            provider: 'Google',
            profileDir: tempDir,
          },
        ];

        const profiles = await discoverProfiles(configs);
        assert.equal(profiles.length, 2);
        assert.equal(profiles[0]!.isSharedStorage, false);
        assert.equal(profiles[1]!.isSharedStorage, true);
        assert.equal(profiles[1]!.sharedWithProfileId, 'agent-primary');
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('Telemetry Parsing: Codex', () => {
    it('parses rollout tokens, rate limits, and plan type', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'maw-codex-test-'));
      try {
        const sessionsDir = join(tempDir, 'sessions', '2026', '11', '09');
        await mkdir(sessionsDir, { recursive: true });

        const rolloutFile = join(sessionsDir, 'rollout-2026-11-09T08-00-00-001Z.jsonl');
        const sessionMeta = JSON.stringify({
          type: 'session_meta',
          payload: { plan_type: 'pro', credits: { has_credits: true, balance: '$120.00' } },
        });
        const tokenCount = JSON.stringify({
          type: 'token_count',
          payload: {
            input_tokens: 1500,
            output_tokens: 350,
            cached_tokens: 600,
            rate_limits: {
              primary: { used_percent: 42.5, window_minutes: 300, resets_in_seconds: 7200 },
              secondary: { used_percent: 91.0, window_minutes: 10080, resets_in_seconds: 144000 },
              plan_type: 'pro',
              credits: { has_credits: true, balance: '$120.00' },
            },
          },
        });

        await writeFile(rolloutFile, `${sessionMeta}\n${tokenCount}\n`);

        const usage = await collectCodexUsage({
          profileId: 'codex-test',
          label: 'Test Codex',
          defaultProvider: 'OpenAI',
          provider: 'OpenAI',
          binaryName: 'codex',
          executablePath: null,
          profileDir: tempDir,
          canonicalDir: tempDir,
          availability: 'available',
          isSharedStorage: false,
        });

        assert.equal(usage.collectionStatus, 'healthy');
        assert.equal(usage.planType, 'pro');
        assert.equal(usage.credits?.hasCredits, true);
        assert.equal(usage.credits?.balance, '$120.00');

        assert.equal(usage.fiveHourUtilization.status, 'available');
        assert.equal(usage.fiveHourUtilization.usedPercent, 42.5);
        assert.equal(usage.fiveHourUtilization.windowMinutes, 300);
        assert.equal(usage.fiveHourUtilization.resetsInSeconds, 7200);

        assert.equal(usage.weeklyUtilization.status, 'available');
        assert.equal(usage.weeklyUtilization.usedPercent, 91.0);
        assert.equal(usage.weeklyUtilization.windowMinutes, 10080);

        assert.equal(usage.tokens.status, 'available');
        assert.equal(usage.tokens.inputTokens, 1500);
        assert.equal(usage.tokens.outputTokens, 350);
        assert.equal(usage.tokens.cachedInputTokens, 600);
        assert.equal(usage.tokens.totalTokens, 1850);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it('distinguishes between zero tokens and unavailable telemetry', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'maw-codex-empty-'));
      try {
        const usage = await collectCodexUsage({
          profileId: 'codex-empty',
          label: 'Empty Codex',
          defaultProvider: 'OpenAI',
          provider: 'OpenAI',
          binaryName: 'codex',
          executablePath: null,
          profileDir: tempDir,
          canonicalDir: tempDir,
          availability: 'available',
          isSharedStorage: false,
        });

        assert.equal(usage.tokens.status, 'unavailable');
        assert.equal(usage.fiveHourUtilization.status, 'unavailable');
        assert.equal(usage.weeklyUtilization.status, 'unavailable');
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('Telemetry Parsing: Claude', () => {
    it('parses stats-cache.json model usage and costs', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'maw-claude-test-'));
      try {
        const statsFile = join(tempDir, 'stats-cache.json');
        await writeFile(
          statsFile,
          JSON.stringify({
            modelUsage: {
              'claude-3-7-sonnet': {
                inputTokens: 10000,
                outputTokens: 2500,
                cacheReadInputTokens: 4000,
                costUSD: 0.15,
              },
              'claude-opus-4': {
                inputTokens: 5000,
                outputTokens: 1000,
                cacheReadInputTokens: 0,
                costUSD: 0.25,
              },
            },
          }),
        );

        const usage = await collectClaudeUsage({
          profileId: 'claude-test',
          label: 'Test Claude',
          defaultProvider: 'Anthropic',
          provider: 'Anthropic',
          binaryName: 'claude',
          executablePath: null,
          profileDir: tempDir,
          canonicalDir: tempDir,
          availability: 'available',
          isSharedStorage: false,
        });

        assert.equal(usage.collectionStatus, 'partial');
        assert.equal(usage.statusLineState, 'missing');
        assert.equal(usage.statusReason, 'statusline_missing');
        assert.equal(usage.tokens.status, 'available');
        assert.equal(usage.tokens.inputTokens, 15000);
        assert.equal(usage.tokens.outputTokens, 3500);
        assert.equal(usage.tokens.cachedInputTokens, 4000);
        assert.equal(usage.tokens.totalTokens, 22500);

        assert.equal(usage.cost.status, 'available');
        assert.equal(usage.cost.currency, 'USD');
        assert.equal(Number(usage.cost.amount?.toFixed(2)), 0.4);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it('marks cost as unavailable when costUSD is missing rather than fabricating zero', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'maw-claude-test-missing-cost-'));
      try {
        const statsFile = join(tempDir, 'stats-cache.json');
        await writeFile(
          statsFile,
          JSON.stringify({
            modelUsage: {
              'claude-sonnet-4-6': {
                inputTokens: 5000,
                outputTokens: 1000,
              },
            },
          }),
        );

        const usage = await collectClaudeUsage({
          profileId: 'claude-test',
          label: 'Test Claude',
          defaultProvider: 'Anthropic',
          provider: 'Anthropic',
          binaryName: 'claude',
          executablePath: null,
          profileDir: tempDir,
          canonicalDir: tempDir,
          availability: 'available',
          isSharedStorage: false,
        });

        assert.equal(usage.tokens.status, 'available');
        assert.equal(usage.tokens.totalTokens, 6000);
        assert.equal(usage.cost.status, 'unavailable', 'Missing costUSD must be marked unavailable');
        assert.equal(usage.cost.amount, undefined);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it('records zero cost when costUSD is explicitly 0 from local subscription cache', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'maw-claude-test-zero-cost-'));
      try {
        const statsFile = join(tempDir, 'stats-cache.json');
        await writeFile(
          statsFile,
          JSON.stringify({
            modelUsage: {
              'claude-sonnet-4-6': {
                inputTokens: 5000,
                outputTokens: 1000,
                costUSD: 0,
              },
            },
          }),
        );

        const usage = await collectClaudeUsage({
          profileId: 'claude-test',
          label: 'Test Claude',
          defaultProvider: 'Anthropic',
          provider: 'Anthropic',
          binaryName: 'claude',
          executablePath: null,
          profileDir: tempDir,
          canonicalDir: tempDir,
          availability: 'available',
          isSharedStorage: false,
        });

        assert.equal(usage.tokens.status, 'available');
        assert.equal(usage.cost.status, 'zero', 'Explicit costUSD: 0 must be marked zero');
        assert.equal(usage.cost.amount, 0);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('Telemetry Parsing: Antigravity', () => {
    it('marks cost as unsupported for Antigravity profiles and separates modelProvider from quota owner', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'maw-agy-test-'));
      try {
        const settingsDir = join(tempDir, '.gemini', 'antigravity-cli');
        const logsDir = join(settingsDir, 'brain', '99999999-9999-9999-9999-999999999999', '.system_generated', 'logs');
        await mkdir(logsDir, { recursive: true });
        await writeFile(
          join(settingsDir, 'settings.json'),
          JSON.stringify({ model: 'Claude Sonnet 4.6 (Thinking)' }),
        );
        await writeFile(
          join(logsDir, 'transcript.jsonl'),
          `${JSON.stringify({ input_tokens: 3200, output_tokens: 450, cache_read_tokens: 10000, created_at: '2026-11-28T12:00:00Z' })}\n`,
        );

        const usage = await collectAntigravityUsage({
          profileId: 'agy-test',
          label: 'Test AGY',
          defaultProvider: 'Google',
          provider: 'Google',
          binaryName: 'agy',
          executablePath: null,
          profileDir: tempDir,
          canonicalDir: tempDir,
          availability: 'available',
          isSharedStorage: false,
        });

        assert.equal(usage.cost.status, 'unsupported', 'AGY cost must be marked as unsupported');
        assert.equal(usage.cost.amount, undefined);
        assert.equal(usage.provider, 'Google', 'AGY quota provider must stay Google regardless of selected model');
        assert.equal(usage.modelProvider, 'Anthropic');
        assert.equal(usage.model, 'Claude Sonnet 4.6 (Thinking)');
        assert.equal(usage.collectionStatus, 'partial');
        assert.equal(usage.statusLineState, 'missing');
        assert.equal(usage.statusReason, 'missing_cli_binary');
        assert.equal(usage.telemetryOrigin, 'brain-transcript');
        assert.equal(usage.tokens.scope, 'latest-turn');
        assert.equal(usage.tokens.totalTokens, 13650);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    it('isolates AGY statusline roundtrip records strictly per profile without cross-account leakage', async () => {
      const root = await mkdtemp(join(tmpdir(), 'maw-agy-multi-'));
      try {
        const appDir = join(root, 'app');
        const integrationsDir = join(appDir, 'integrations');
        const statusDir = join(appDir, 'agent-status', 'antigravity');
        const script = await installStatusLineScript(integrationsDir);

        const homeA = join(root, 'agy01-home');
        const homeB = join(root, 'agy02-home');
        const homeC = join(root, 'agy03-home');
        for (const h of [homeA, homeB, homeC]) {
          await mkdir(join(h, '.gemini', 'antigravity-cli', 'brain'), { recursive: true });
        }

        await writeFile(
          join(homeA, '.gemini', 'antigravity-cli', 'settings.json'),
          JSON.stringify({ model: 'Gemini 4 Hydrogen', statusLine: { type: 'command', command: `node "${script}"` } }),
        );
        await writeFile(
          join(homeB, '.gemini', 'antigravity-cli', 'settings.json'),
          JSON.stringify({ model: 'Claude Sonnet 4.6 (Thinking)', statusLine: { type: 'command', command: 'echo custom-line' } }),
        );
        await writeFile(
          join(homeC, '.gemini', 'antigravity-cli', 'settings.json'),
          JSON.stringify({ model: 'Gemini 4 Neon', statusLine: { type: 'command', command: `node "${script}"`, enabled: false } }),
        );

        const nowMs = Date.now();
        const convA = '11111111-1111-1111-1111-111111111111';
        const convB = '22222222-2222-2222-2222-222222222222';
        await mkdir(join(homeB, '.gemini', 'antigravity-cli', 'brain', convB), { recursive: true });

        // Execute actual AGY statusline producer for profile A with multiple custom windows (5h, weekly, daily, monthly)
        const payloadA = {
          conversation_id: convA,
          email: 'secret-user@example.com',
          model: { id: 'gemini-4-h', display_name: 'Gemini 4 Hydrogen (High)' },
          context_window: {
            total_input_tokens: 18500,
            total_output_tokens: 2400,
            size: 1048576,
            used_percentage: 2.0,
            current_usage: {
              input_tokens: 1200,
              output_tokens: 400,
              cache_read_input_tokens: 5000,
              cache_creation_input_tokens: 1000,
            },
          },
          quota: {
            'gemini-5h': { remaining_fraction: 0.85, reset_time: new Date(nowMs + 3600_000).toISOString() },
            'gemini-weekly': { remaining_fraction: 0.7, reset_time: new Date(nowMs + 86400_000).toISOString() },
            'claude-daily': { remaining_fraction: 1.0, reset_time: new Date(nowMs + 43200_000).toISOString() },
            'tier-monthly': { remaining_fraction: 0.5, reset_time: new Date(nowMs + 10 * 86400_000).toISOString() },
          },
        };
        const child = execFileAsync(process.execPath, [script], {
          env: { ...process.env, HOME: homeA, WORKBENCH_PROFILE_ID: 'agy01' },
        });
        child.child.stdin?.end(JSON.stringify(payloadA));
        await child;

        // Also write a legacy v2 untagged record owned by homeB via brain directory + custom statusLine state
        await writeFile(
          join(statusDir, `${convB}.json`),
          JSON.stringify({
            v: 2,
            at: nowMs,
            conversationId: convB,
            model: { id: 'claude-sonnet', displayName: 'Claude Sonnet 4.6' },
            contextWindow: { totalInputTokens: 900, totalOutputTokens: 100, currentUsage: null },
            planLimits: [
              { id: 'gemini-5h', minutes: 300, usedPercent: 100, resetsAt: nowMs - 60_000, observedAt: nowMs - 120_000 },
            ],
          }),
        );

        const configs: MonitoredProfileConfig[] = [
          { profileId: 'agy01', label: 'AGY 01', agentType: 'antigravity', defaultProvider: 'Google', profileDir: homeA },
          { profileId: 'agy02', label: 'AGY 02', agentType: 'antigravity', defaultProvider: 'Google', profileDir: homeB },
          { profileId: 'agy03', label: 'AGY 03', agentType: 'antigravity', defaultProvider: 'Google', profileDir: homeC },
        ];
        const collector = new AgentsUsageCollector({
          configs,
          cacheTtlMs: 0,
          antigravityStatusDir: statusDir,
          nowMs,
        });
        const snap = await collector.getSnapshot(true);
        const serialized = JSON.stringify(snap);
        assert.ok(!serialized.includes('secret-user@example.com'));

        const pA = snap.profiles.find((p) => p.profileId === 'agy01')!;
        const pB = snap.profiles.find((p) => p.profileId === 'agy02')!;
        const pC = snap.profiles.find((p) => p.profileId === 'agy03')!;

        assert.equal(pA.collectionStatus, 'healthy');
        assert.equal(pA.statusLineState, 'active');
        assert.equal(pA.fiveHourUtilization.usedPercent, 15);
        assert.equal(pA.weeklyUtilization.usedPercent, 30);
        assert.equal(pA.quotaWindows?.length, 4);
        assert.equal(pA.tokens.scope, 'latest-turn');
        assert.equal(pA.tokens.inputTokens, 1200);
        assert.equal(pA.tokens.outputTokens, 400);
        assert.equal(pA.tokens.cachedInputTokens, 6000);
        assert.equal(pA.tokens.totalTokens, 7600);

        // Profile B must NOT inherit Profile A's 4 windows, must detect expired window + Anthropic model vendor under Google owner
        assert.equal(pB.provider, 'Google');
        assert.equal(pB.modelProvider, 'Anthropic');
        assert.equal(pB.statusLineState, 'other-command');
        assert.equal(pB.quotaWindows?.length, 1);
        assert.equal(pB.fiveHourUtilization.usedPercent, 100);
        assert.equal(pB.fiveHourUtilization.isExpired, true);
        assert.equal(pB.statusReason, 'quota_expired');

        // Profile C has disabled statusLine and zero cross-account leakage from A or B
        assert.equal(pC.statusLineState, 'disabled');
        assert.equal(pC.statusReason, 'statusline_disabled');
        assert.equal(pC.fiveHourUtilization.status, 'unavailable');
        assert.equal(pC.tokens.status, 'unavailable');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('isolates multiple Claude profiles, detects post-cache JSONL deltas, and ignores backup directories', async () => {
      const root = await mkdtemp(join(tmpdir(), 'maw-claude-multi-'));
      try {
        const fakeHome = join(root, 'home');
        const claudeMain = join(fakeHome, '.claude');
        const claudeWork = join(fakeHome, '.claude-work');
        const claudeBackup = join(fakeHome, '.claude-clean-reset-20260405');
        await mkdir(join(claudeMain, 'projects', 'proj-1'), { recursive: true });
        await mkdir(join(claudeWork, 'projects', 'proj-w'), { recursive: true });
        await mkdir(claudeBackup, { recursive: true });
        await writeFile(join(claudeBackup, 'settings.json'), '{}');

        const appDir = join(root, 'app');
        const script = await installClaudeStatusLineScript(join(appDir, 'integrations'));
        const statusDir = join(appDir, 'agent-status', 'claude-code');
        await writeFile(
          join(claudeMain, 'settings.json'),
          JSON.stringify({ statusLine: { type: 'command', command: `node "${script}"` } }),
        );
        await writeFile(
          join(claudeWork, 'settings.json'),
          JSON.stringify({ statusLine: { type: 'command', command: 'echo my-custom-claude-statusline' } }),
        );

        const discovered = defaultMonitoredProfiles({ home: fakeHome, env: {}, which: () => null });
        assert.deepEqual(
          discovered.map((c) => c.profileId),
          ['claude-code', 'claude-work'],
          'Must discover .claude-work while ignoring backup dirs like .claude-clean-reset-*',
        );

        const nowMs = Date.now();
        const sidMain = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
        const child = execFileAsync(process.execPath, [script], {
          env: { ...process.env, HOME: fakeHome, CLAUDE_CONFIG_DIR: claudeMain, WORKBENCH_PROFILE_ID: 'claude-code' },
        });
        child.child.stdin?.end(JSON.stringify({
          session_id: sidMain,
          rate_limits: {
            five_hour: { used_percentage: 0, resets_at: Math.floor((nowMs + 3600_000) / 1000) },
            seven_day: { used_percentage: 27, resets_at: Math.floor((nowMs + 5 * 86400_000) / 1000) },
          },
        }));
        await child;

        // Stale stats-cache ('2020-01-01') + multi-day project JSONL containing pre-cache, streaming, and post-cache entries
        await writeFile(
          join(claudeMain, 'stats-cache.json'),
          JSON.stringify({
            lastComputedDate: '2020-01-01',
            modelUsage: { 'claude-opus-5-5': { inputTokens: 1000, outputTokens: 200, costUSD: 0 } },
          }),
        );
        await writeFile(
          join(claudeMain, 'projects', 'proj-1', `${sidMain}.jsonl`),
          [
            JSON.stringify({
              uuid: 'u0',
              timestamp: '2019-12-31T20:00:00.000Z',
              message: { id: 'm0-precache', model: 'claude-opus-5-5', usage: { input_tokens: 9999, output_tokens: 999 } },
            }),
            JSON.stringify({
              uuid: 'u1a',
              timestamp: '2020-01-02T10:00:00.000Z',
              message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 300, output_tokens: 10, cache_read_input_tokens: 150 } },
            }),
            JSON.stringify({
              uuid: 'u1b',
              timestamp: '2020-01-02T10:00:01.000Z',
              message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 300, output_tokens: 50, cache_read_input_tokens: 150 } },
            }),
          ].join('\n') + '\n',
        );

        const profiles = discoverProfiles(discovered, { home: fakeHome, env: {}, which: () => null });
        const mainRes = collectClaudeUsage(profiles.find((p) => p.profileId === 'claude-code')!, { statusDir, nowMs });
        const workRes = collectClaudeUsage(profiles.find((p) => p.profileId === 'claude-work')!, { statusDir, nowMs });

        assert.equal(mainRes.collectionStatus, 'healthy');
        assert.equal(mainRes.statusLineState, 'active');
        assert.equal(mainRes.statusLineSetup?.settingsPath, join(claudeMain, 'settings.json'));
        assert.equal(mainRes.fiveHourUtilization.status, 'zero');
        assert.equal(mainRes.fiveHourUtilization.usedPercent, 0);
        assert.equal(mainRes.weeklyUtilization.usedPercent, 27);
        assert.equal(mainRes.tokens.totalTokens, 1200, 'Calendar-date cache boundary must not fold unanchored JSONL deltas');
        assert.equal(mainRes.tokens.isPartial, true);
        assert.equal(mainRes.tokens.isStale, true);
        assert.equal(mainRes.tokens.totalPostCacheSessions, 1);

        assert.equal(workRes.statusLineState, 'other-command');
        assert.equal(workRes.statusReason, 'statusline_other_command');
        assert.equal(workRes.fiveHourUtilization.status, 'unavailable');
        assert.equal(workRes.tokens.status, 'unavailable');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('rejects mismatched WORKBENCH_PROFILE_ID vs HOME, isolates account switches, handles symlinks, and flags large incomplete Claude backlogs', async () => {
      const root = await mkdtemp(join(tmpdir(), 'maw-closure-edge-'));
      try {
        const realA = join(root, 'real-agy01');
        const linkA = join(root, 'symlink-agy01');
        const appDir = join(root, 'app');
        const integrationsDir = join(appDir, 'integrations');
        const statusDir = join(appDir, 'agent-status', 'antigravity');
        const agyScript = await installStatusLineScript(integrationsDir);
        await mkdir(join(realA, '.gemini', 'antigravity-cli', 'brain'), { recursive: true });
        await symlink(realA, linkA);
        await writeFile(
          join(realA, '.gemini', 'antigravity-cli', 'settings.json'),
          JSON.stringify({ statusLine: { type: 'command', command: `node "${agyScript}"`, stack_with_default: true } }),
        );

        const nowMs = Date.now();
        // 1. Account A record earlier
        const convOld = '11111111-1111-1111-1111-11111111111a';
        const runOld = execFileAsync(process.execPath, [agyScript], {
          env: { ...process.env, HOME: realA, WORKBENCH_PROFILE_ID: 'agy01' },
        });
        runOld.child.stdin?.end(JSON.stringify({
          conversation_id: convOld,
          email: 'account-a@example.com',
          context_window: { total_input_tokens: 99999, total_output_tokens: 999, current_usage: null },
          quota: { 'old-daily': { remaining_fraction: 0.1, reset_time: new Date(nowMs + 7200_000).toISOString() } },
        }));
        await runOld;
        await new Promise((r) => setTimeout(r, 15));

        // 2. Spoofed WORKBENCH_PROFILE_ID disagreeing with HOME (profileId='agy02' while HOME=realA) -> must be rejected!
        const convSpoof = '22222222-2222-2222-2222-22222222222b';
        const runSpoof = execFileAsync(process.execPath, [agyScript], {
          env: { ...process.env, HOME: realA, WORKBENCH_PROFILE_ID: 'agy02' },
        });
        runSpoof.child.stdin?.end(JSON.stringify({
          conversation_id: convSpoof,
          email: 'spoof@example.com',
          context_window: { total_input_tokens: 77777, total_output_tokens: 77, current_usage: null },
          quota: { 'spoof-5h': { remaining_fraction: 0.05, reset_time: new Date(nowMs + 3600_000).toISOString() } },
        }));
        await runSpoof;
        await new Promise((r) => setTimeout(r, 15));

        // 3. New signed-in Account B in same realA directory via symlinked HOME
        const convNew = '33333333-3333-3333-3333-33333333333c';
        const runNew = execFileAsync(process.execPath, [agyScript], {
          env: { ...process.env, HOME: linkA, WORKBENCH_PROFILE_ID: 'agy01' },
        });
        runNew.child.stdin?.end(JSON.stringify({
          conversation_id: convNew,
          email: 'account-b@example.com',
          context_window: { total_input_tokens: 1500, total_output_tokens: 200, current_usage: null },
          quota: { 'new-5h': { remaining_fraction: 0.9, reset_time: new Date(nowMs + 3600_000).toISOString() } },
        }));
        await runNew;

        const agyUsage = collectAntigravityUsage(
          {
            profileId: 'agy01',
            label: 'AGY 01',
            defaultProvider: 'Google',
            provider: 'Google',
            binaryName: 'agy01',
            executablePath: '/usr/bin/agy01',
            profileDir: linkA,
            canonicalDir: realA,
            availability: 'available',
            isSharedStorage: false,
          },
          { statusDir, integrationsPath: integrationsDir, nowMs },
        );

        assert.equal(agyUsage.fiveHourUtilization.usedPercent, 10, 'Must resolve symlinked homeHash cleanly');
        assert.equal(agyUsage.quotaWindows?.length, 1, 'Must discard older Account A windows and mismatched WORKBENCH_PROFILE_ID records');
        assert.equal(agyUsage.quotaWindows?.[0]?.windowId, 'new-5h');
        assert.equal(agyUsage.tokens.scope, 'session-total');
        assert.equal(agyUsage.tokens.inputTokens, 1500);
        assert.equal(agyUsage.tokens.outputTokens, 200);
        assert.equal(agyUsage.tokens.totalTokens, undefined);
        assert.ok(agyUsage.statusLineSetup?.fragment?.includes('stack_with_default'));

        // 3b. Legacy untagged record claimed by two independent profiles via shared/symlinked brain dir must be rejected as ambiguous
        const sharedBrain = join(root, 'shared-brain');
        const ambConv = '44444444-4444-4444-4444-44444444444d';
        await mkdir(join(sharedBrain, ambConv), { recursive: true });
        const prof1 = join(root, 'amb-p1');
        const prof2 = join(root, 'amb-p2');
        await mkdir(join(prof1, '.gemini', 'antigravity-cli'), { recursive: true });
        await mkdir(join(prof2, '.gemini', 'antigravity-cli'), { recursive: true });
        await symlink(sharedBrain, join(prof1, '.gemini', 'antigravity-cli', 'brain'));
        await symlink(sharedBrain, join(prof2, '.gemini', 'antigravity-cli', 'brain'));
        await writeFile(
          join(statusDir, `${ambConv}.json`),
          JSON.stringify({
            v: 2,
            at: nowMs,
            conversationId: ambConv,
            model: { id: 'gemini-4', displayName: 'Gemini 4' },
            contextWindow: { totalInputTokens: 500, totalOutputTokens: 50, currentUsage: null },
            planLimits: [{ id: 'five_hour', minutes: 300, usedPercent: 44, resetsAt: nowMs + 3600_000, observedAt: nowMs }],
          }),
        );
        const ambCollector = new AgentsUsageCollector({
          configs: [
            { profileId: 'agy-p1', label: 'AGY P1', agentType: 'antigravity', defaultProvider: 'Google', profileDir: prof1 },
            { profileId: 'agy-p2', label: 'AGY P2', agentType: 'antigravity', defaultProvider: 'Google', profileDir: prof2 },
          ],
          cacheTtlMs: 0,
          antigravityStatusDir: statusDir,
          integrationsPath: integrationsDir,
          nowMs,
        });
        const ambSnap = await ambCollector.getSnapshot(true);
        assert.equal(ambSnap.profiles[0]!.fiveHourUtilization.status, 'unavailable', 'Ambiguous legacy record via symlinked brain must not attribute to P1');
        assert.equal(ambSnap.profiles[1]!.fiveHourUtilization.status, 'unavailable', 'Ambiguous legacy record via symlinked brain must not attribute to P2');

        // 4. Backup directories with auth.json must be excluded in discovery
        const backupRoot = join(root, 'backup-home');
        await mkdir(join(backupRoot, '.codex-backups'), { recursive: true });
        await writeFile(join(backupRoot, '.codex-backups', 'auth.json'), '{}');
        await mkdir(join(backupRoot, '.codex01'), { recursive: true });
        await writeFile(join(backupRoot, '.codex01', 'auth.json'), '{}');
        const disc = defaultMonitoredProfiles({ home: backupRoot, env: {}, which: () => null });
        assert.deepEqual(disc.map((d) => d.profileId), ['codex01']);

        // 5. Large Claude post-cache backlog (>16 files) must NOT fold an incomplete slice into cache total
        const claudeLarge = join(root, '.claude-large');
        await mkdir(join(claudeLarge, 'projects', 'p1'), { recursive: true });
        await writeFile(
          join(claudeLarge, 'stats-cache.json'),
          JSON.stringify({ lastComputedDate: '2020-01-01', modelUsage: { m: { inputTokens: 5000, outputTokens: 500, costUSD: 0 } } }),
        );
        for (let i = 0; i < 18; i++) {
          await writeFile(
            join(claudeLarge, 'projects', 'p1', `00000000-0000-0000-0000-0000000000${String(i).padStart(2, '0')}.jsonl`),
            `${JSON.stringify({ uuid: `u-${i}`, timestamp: '2020-01-03T00:00:00.000Z', message: { id: `m-${i}`, usage: { input_tokens: 100, output_tokens: 10 } } })}\n`,
          );
        }
        const claudeRes = collectClaudeUsage(
          {
            profileId: 'claude-large',
            label: 'Claude Large',
            defaultProvider: 'Anthropic',
            provider: 'Anthropic',
            binaryName: 'claude',
            executablePath: '/usr/bin/claude',
            profileDir: claudeLarge,
            canonicalDir: claudeLarge,
            availability: 'available',
            isSharedStorage: false,
          },
          { statusDir: join(appDir, 'agent-status', 'claude-code'), integrationsPath: integrationsDir, nowMs },
        );
        assert.equal(claudeRes.tokens.totalTokens, 5500, 'Must preserve exact cache baseline without incomplete tail addition');
        assert.equal(claudeRes.tokens.isPartial, true);
        assert.equal(claudeRes.tokens.totalPostCacheSessions, 18);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  describe('Aggregation & Security Guarantees', () => {
    it('aggregates multiple profiles correctly without double-counting shared storage', async () => {
      const tempDirA = await mkdtemp(join(tmpdir(), 'maw-agg-a-'));
      const tempDirB = await mkdtemp(join(tmpdir(), 'maw-agg-b-'));
      try {
        const statsFileA = join(tempDirA, 'stats-cache.json');
        await writeFile(
          statsFileA,
          JSON.stringify({
            modelUsage: {
              'model-1': { inputTokens: 1000, outputTokens: 200, costUSD: 0.05 },
            },
          }),
        );

        const configs: MonitoredProfileConfig[] = [
          {
            profileId: 'p1',
            label: 'Profile 1',
            agentType: 'claude',
            provider: 'Anthropic',
            profileDir: tempDirA,
          },
          {
            profileId: 'p2-shared',
            label: 'Profile 2 Shared',
            agentType: 'claude',
            provider: 'Anthropic',
            profileDir: tempDirA, // Same canonical path
          },
          {
            profileId: 'p3-missing',
            label: 'Profile 3 Missing',
            agentType: 'codex',
            provider: 'OpenAI',
            profileDir: join(tmpdir(), 'does-not-exist-maw-' + Date.now()),
          },
        ];

        const collector = new AgentsUsageCollector({ configs, cacheTtlMs: 0 });
        const snapshot = await collector.getSnapshot(true);

        assert.equal(snapshot.aggregated.totalProfiles, 3);
        assert.equal(snapshot.aggregated.availableProfiles, 2);
        assert.equal(snapshot.aggregated.missingProfiles, 1);

        // Tokens from p1 should be counted, but p2-shared (isSharedStorage = true) must not double count
        assert.equal(snapshot.aggregated.totalTokens, 1200);
        assert.equal(snapshot.aggregated.totalCostUSD, 0.05);

        // Check provider breakdown
        const anthropicSummary = snapshot.providers.find((p) => p.provider === 'Anthropic');
        assert.ok(anthropicSummary);
        assert.equal(anthropicSummary.profileCount, 2);
        assert.equal(anthropicSummary.availableCount, 2);
        assert.equal(anthropicSummary.totalTokens, 1200);
        assert.equal(anthropicSummary.totalCostUSD, 0.05);
      } finally {
        await rm(tempDirA, { recursive: true, force: true });
        await rm(tempDirB, { recursive: true, force: true });
      }
    });

    it('guarantees no authentication secrets or tokens are exposed', async () => {
      const collector = new AgentsUsageCollector({ cacheTtlMs: 0 });
      const snapshot = await collector.getSnapshot(true);

      const serialized = JSON.stringify(snapshot);
      assert.ok(!serialized.includes('sk-'), 'Must never leak OpenAI/Anthropic secret API keys');
      assert.ok(!serialized.includes('Bearer '), 'Must never leak bearer tokens');
      assert.ok(!serialized.includes('auth_token'), 'Must never leak auth tokens');
      assert.ok(!serialized.includes('cookie'), 'Must never leak session cookies');
    });
  });

  describe('F1-F5 Independent Review Regressions', () => {
    it('F1: rejects ambiguous account-switch and mixed tagged/untagged telemetry', () => {
      const now = 1_780_000_000_000;

      // 1. Account A -> Account B switch keeps only contiguous newest B records
      const switched = filterActiveAccountRecords([
        { recordAt: now, record: { accountHash: 'acct-b', v: 2 } },
        { recordAt: now - 1000, record: { accountHash: 'acct-b', v: 2 } },
        { recordAt: now - 2000, record: { accountHash: 'acct-a', v: 2 } },
      ]);
      assert.equal(switched.length, 2);
      assert.ok(switched.every((e) => e.record['accountHash'] === 'acct-b'));

      // 2. Untagged record between differently tagged records is NEVER merged into active account B
      const interleaved = filterActiveAccountRecords([
        { recordAt: now, record: { accountHash: 'acct-b', tag: 'newest-b' } },
        { recordAt: now - 500, record: { tag: 'untagged-middle' } },
        { recordAt: now - 2000, record: { accountHash: 'acct-a', tag: 'older-a' } },
      ]);
      assert.deepEqual(
        interleaved.map((e) => e.record['tag']),
        ['newest-b'],
      );

      // 3. Newest record is untagged while older tagged records exist -> returns [] (withheld)
      const newestUntagged = filterActiveAccountRecords([
        { recordAt: now, record: { tag: 'newest-untagged' } },
        { recordAt: now - 1000, record: { accountHash: 'acct-a', tag: 'older-a' } },
      ]);
      assert.deepEqual(newestUntagged, []);

      // 4. Missing accountHash across ALL records -> historical compatibility preserves entries
      const allUntagged = filterActiveAccountRecords([
        { recordAt: now, record: { tag: 'u1' } },
        { recordAt: now - 1000, record: { tag: 'u2' } },
      ]);
      assert.equal(allUntagged.length, 2);

      // 5. Multiple records sharing the SAME verified accountHash merge cleanly (even across an untagged hole)
      const sameAccount = filterActiveAccountRecords([
        { recordAt: now, record: { accountHash: 'acct-a', tag: 'a1' } },
        { recordAt: now - 500, record: { tag: 'untagged-hole' } },
        { recordAt: now - 1000, record: { accountHash: 'acct-a', tag: 'a2' } },
      ]);
      assert.deepEqual(
        sameAccount.map((e) => e.record['tag']),
        ['a1', 'a2'],
      );
    });

    it('F1/F6: independent profiles sharing symlinked brain dir do not inherit mismatched tagged telemetry', async () => {
      const root = await mkdtemp(join(tmpdir(), 'maw-f1-symlink-'));
      try {
        const sharedBrain = join(root, 'shared-brain');
        await mkdir(join(sharedBrain, 'conv-1111'), { recursive: true });
        const profileOne = join(root, 'agy-one');
        const profileTwo = join(root, 'agy-two');
        await mkdir(join(profileOne, '.gemini', 'antigravity-cli'), { recursive: true });
        await mkdir(join(profileTwo, '.gemini', 'antigravity-cli'), { recursive: true });
        await symlink(sharedBrain, join(profileOne, '.gemini', 'antigravity-cli', 'brain'));
        await symlink(sharedBrain, join(profileTwo, '.gemini', 'antigravity-cli', 'brain'));

        const statusDir = join(root, 'status');
        await mkdir(statusDir, { recursive: true });
        const now = Date.now();
        const hashesOne = profileHomeHashes({
          profileDir: profileOne,
          canonicalDir: profileOne,
        });

        await writeFile(
          join(statusDir, 'conv-1111.json'),
          JSON.stringify({
            v: 2,
            at: now,
            conversationId: 'conv-1111',
            profileId: 'agy-one',
            homeHash: [...hashesOne][0],
            accountHash: 'acct-one',
            contextWindow: { currentUsage: { inputTokens: 100, outputTokens: 50 } },
            planLimits: [{ id: 'five_hour', minutes: 300, usedPercent: 44, resetsAt: now + 3600_000, observedAt: now }],
          }),
        );

        const resTwo = collectAntigravityUsage(
          {
            profileId: 'agy-two',
            label: 'AGY Two',
            provider: 'Google',
            defaultProvider: 'Google',
            binaryName: 'agy',
            executablePath: '/usr/bin/agy',
            profileDir: profileTwo,
            canonicalDir: profileTwo,
            isSharedStorage: false,
            availability: 'available',
          },
          { statusDir, otherProfileDirs: [profileOne], nowMs: now },
        );
        assert.equal(resTwo.fiveHourUtilization.status, 'unavailable');
        assert.equal(resTwo.tokens.status, 'unavailable');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('F2: PlanLimitsRecordDir isolates AGY default profile from other AGY profiles and ambiguous account switches', async () => {
      const root = await mkdtemp(join(tmpdir(), 'maw-f2-plan-'));
      try {
        const homeDefault = join(root, 'home-default');
        const homeOther = join(root, 'home-other');
        const statusDir = join(root, 'agent-status', 'antigravity');
        await mkdir(join(homeDefault, '.gemini', 'antigravity-cli', 'brain', 'conv-default'), { recursive: true });
        await mkdir(join(homeOther, '.gemini', 'antigravity-cli', 'brain', 'conv-other'), { recursive: true });
        await mkdir(statusDir, { recursive: true });

        const now = Date.now();
        const hashesDefault = profileHomeHashes({
          profileDir: homeDefault,
          canonicalDir: homeDefault,
        });
        const hashesOther = profileHomeHashes({
          profileDir: homeOther,
          canonicalDir: homeOther,
        });

        const convDefNew = '11111111-1111-4111-8111-111111111111';
        const convDefOld = '22222222-2222-4222-8222-222222222222';
        const convOther = '33333333-3333-4333-8333-333333333333';
        const convUntagged = '44444444-4444-4444-8444-444444444444';

        // Current account on default profile (`agy`): 22%
        await writeFile(
          join(statusDir, `${convDefNew}.json`),
          JSON.stringify({
            v: 2,
            at: now - 1000,
            conversationId: 'conv-default',
            profileId: 'agy',
            homeHash: [...hashesDefault][0],
            accountHash: 'acct-current',
            planLimits: [{ id: 'five_hour', minutes: 300, usedPercent: 22, resetsAt: now + 3600_000, observedAt: now - 1000 }],
          }),
        );
        // Prior account on default profile before switch: 99% (must NOT override/mix)
        await writeFile(
          join(statusDir, `${convDefOld}.json`),
          JSON.stringify({
            v: 2,
            at: now - 5000,
            conversationId: 'conv-default',
            profileId: 'agy',
            homeHash: [...hashesDefault][0],
            accountHash: 'acct-old',
            planLimits: [
              { id: 'five_hour', minutes: 300, usedPercent: 99, resetsAt: now + 1800_000, observedAt: now - 5000 },
              { id: 'seven_day', minutes: 10080, usedPercent: 95, resetsAt: now + 86400_000, observedAt: now - 5000 },
            ],
          }),
        );
        // Independent AGY01 profile: 87% with newer timestamp (must NOT leak into default AGY)
        await writeFile(
          join(statusDir, `${convOther}.json`),
          JSON.stringify({
            v: 2,
            at: now,
            conversationId: 'conv-other',
            profileId: 'agy01',
            homeHash: [...hashesOther][0],
            accountHash: 'acct-other-profile',
            planLimits: [{ id: 'five_hour', minutes: 300, usedPercent: 87, resetsAt: now + 7200_000, observedAt: now }],
          }),
        );

        const defaultPlanDir = new PlanLimitsRecordDir(() => statusDir, {
          now: () => now + 1500,
          attribution: {
            kind: 'antigravity',
            profileId: 'agy',
            siblingProfileIds: ['agy00'],
            profileDir: () => homeDefault,
            otherProfileDirs: () => [homeOther],
            readableVersions: STATUS_LINE_READABLE_VERSIONS,
          },
        });

        await defaultPlanDir.tick();
        const windows = defaultPlanDir.current();
        assert.equal(windows.length, 1);
        assert.equal(windows[0]?.usedPercent, 22);
        assert.equal(windows[0]?.resetsAt, now + 3600_000);

        // If a newer untagged record lands in statusDir alongside tagged history -> withhold plan limits
        await writeFile(
          join(statusDir, `${convUntagged}.json`),
          JSON.stringify({
            v: 2,
            at: now + 1000,
            conversationId: 'conv-default',
            profileId: 'agy',
            homeHash: [...hashesDefault][0],
            planLimits: [{ id: 'five_hour', minutes: 300, usedPercent: 5, resetsAt: now + 3600_000, observedAt: now + 1000 }],
          }),
        );
        await defaultPlanDir.tick();
        assert.deepEqual(defaultPlanDir.current(), []);

        // Codex PlanLimitsBook still preserves direct turn recording untouched
        const codexBook = new PlanLimitsBook();
        codexBook.observe([{ id: 'five_hour', minutes: 300, usedPercent: 31, resetsAt: now + 3600_000, observedAt: now }]);
        assert.equal(codexBook.current()[0]?.usedPercent, 31);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('F4: AGY tokens keep currentUsage single-request scope and avoid mixing totalInputTokens/currentUsage', async () => {
      const root = await mkdtemp(join(tmpdir(), 'maw-f4-tokens-'));
      try {
        const profileA = join(root, 'agy-current');
        const profileB = join(root, 'agy-fallback');
        const statusDir = join(root, 'status');
        await mkdir(join(profileA, '.gemini', 'antigravity-cli', 'brain', 'conv-a'), { recursive: true });
        await mkdir(join(profileB, '.gemini', 'antigravity-cli', 'brain', 'conv-b'), { recursive: true });
        await mkdir(statusDir, { recursive: true });
        const now = Date.now();
        const hashesA = profileHomeHashes({ profileDir: profileA, canonicalDir: profileA });
        const hashesB = profileHomeHashes({ profileDir: profileB, canonicalDir: profileB });

        await writeFile(
          join(statusDir, 'conv-a.json'),
          JSON.stringify({
            v: 2,
            at: now,
            conversationId: 'conv-a',
            profileId: 'agy-a',
            homeHash: [...hashesA][0],
            contextWindow: {
              totalInputTokens: 50_000,
              totalOutputTokens: 8_000,
              currentUsage: {
                inputTokens: 1_200,
                outputTokens: 400,
                cacheReadInputTokens: 5_000,
                cacheCreationInputTokens: 1_000,
              },
            },
          }),
        );

        await writeFile(
          join(statusDir, 'conv-b.json'),
          JSON.stringify({
            v: 2,
            at: now,
            conversationId: 'conv-b',
            profileId: 'agy-b',
            homeHash: [...hashesB][0],
            contextWindow: {
              totalInputTokens: 900,
              totalOutputTokens: 100,
              currentUsage: null,
            },
          }),
        );

        const resA = collectAntigravityUsage(
          {
            profileId: 'agy-a',
            label: 'AGY A',
            provider: 'Google',
            defaultProvider: 'Google',
            binaryName: 'agy',
            executablePath: '/usr/bin/agy',
            profileDir: profileA,
            canonicalDir: profileA,
            isSharedStorage: false,
            availability: 'available',
          },
          { statusDir, nowMs: now },
        );
        assert.equal(resA.tokens.scope, 'latest-turn');
        assert.equal(resA.tokens.inputTokens, 1200);
        assert.equal(resA.tokens.outputTokens, 400);
        assert.equal(resA.tokens.cachedInputTokens, 6000);
        assert.equal(resA.tokens.totalTokens, 7600);

        const resB = collectAntigravityUsage(
          {
            profileId: 'agy-b',
            label: 'AGY B',
            provider: 'Google',
            defaultProvider: 'Google',
            binaryName: 'agy',
            executablePath: '/usr/bin/agy',
            profileDir: profileB,
            canonicalDir: profileB,
            isSharedStorage: false,
            availability: 'available',
          },
          { statusDir, nowMs: now },
        );
        assert.equal(resB.tokens.scope, 'session-total');
        assert.equal(resB.tokens.inputTokens, 900);
        assert.equal(resB.tokens.outputTokens, 100);
        assert.equal(resB.tokens.cachedInputTokens, undefined);
        assert.equal(resB.tokens.totalTokens, undefined);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('F3/F5: collector separates recentSessionTokens from sessionTokens and scans shared status directories once', async () => {
      const root = await mkdtemp(join(tmpdir(), 'maw-f5-populated-'));
      try {
        const agyStatusDir = join(root, 'status', 'antigravity');
        const claudeStatusDir = join(root, 'status', 'claude-code');
        await mkdir(agyStatusDir, { recursive: true });
        await mkdir(claudeStatusDir, { recursive: true });

        const now = Date.now();
        const configs: MonitoredProfileConfig[] = [];

        // 6 independent AGY profiles with multiple records/profile + 1 shared symlink alias
        const agyDirs: string[] = [];
        for (let i = 0; i < 6; i++) {
          const dir = join(root, `agy0${i + 1}`);
          agyDirs.push(dir);
          const conv = `conv-agy-${i + 1}`;
          await mkdir(join(dir, '.gemini', 'antigravity-cli', 'brain', conv), { recursive: true });
          const hashes = profileHomeHashes({
            profileDir: dir,
            canonicalDir: dir,
          });
          const hash = [...hashes][0];
          for (let r = 0; r < 3; r++) {
            await writeFile(
              join(agyStatusDir, `${conv}-${r}.json`),
              JSON.stringify({
                v: 2,
                at: now - r * 1000,
                conversationId: conv,
                profileId: `agy0${i + 1}`,
                homeHash: hash,
                accountHash: `acct-agy-${i + 1}`,
                contextWindow: { currentUsage: { inputTokens: 100, outputTokens: 25 } },
                planLimits: [{ id: 'five_hour', minutes: 300, usedPercent: 10 + i, resetsAt: now + 3600_000, observedAt: now - r * 1000 }],
              }),
            );
          }
          configs.push({
            profileId: `agy0${i + 1}`,
            label: `AGY 0${i + 1}`,
            agentType: 'antigravity',
            defaultProvider: 'Google',
            profileDir: dir,
          });
        }

        // Expired + malformed JSON in AGY status dir
        await writeFile(join(agyStatusDir, 'malformed.json'), '{broken json');
        await writeFile(
          join(agyStatusDir, 'expired.json'),
          JSON.stringify({
            v: 2,
            at: now - 10 * 24 * 3600_000,
            conversationId: 'conv-agy-1',
            profileId: 'agy01',
            planLimits: [{ id: 'five_hour', minutes: 300, usedPercent: 55, resetsAt: now - 60_000, observedAt: now - 10 * 24 * 3600_000 }],
          }),
        );

        // Shared-storage symlink alias to agy01
        const agyAlias = join(root, 'agy-alias');
        await symlink(agyDirs[0]!, agyAlias);
        configs.push({
          profileId: 'agy-alias',
          label: 'AGY Alias',
          agentType: 'antigravity',
          defaultProvider: 'Google',
          profileDir: agyAlias,
        });

        // 1 Claude profile with recent JSONL session (no stats-cache -> recent-sessions)
        const claudeDir = join(root, 'claude-main');
        await mkdir(join(claudeDir, 'projects', 'proj-1'), { recursive: true });
        await writeFile(
          join(claudeDir, 'projects', 'proj-1', '11111111-1111-1111-1111-111111111111.jsonl'),
          JSON.stringify({ message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 400, output_tokens: 150 } } }) + '\n',
        );
        configs.push({
          profileId: 'claude-code',
          label: 'Claude Code',
          agentType: 'claude',
          provider: 'Anthropic',
          profileDir: claudeDir,
        });

        // Verify loadStatusRecordCache enumerates directory once regardless of profile count
        const scan = loadStatusRecordCache(agyStatusDir, STATUS_LINE_READABLE_VERSIONS, now);
        assert.equal(scan.stats.dirEnumerations, 1);
        assert.ok(scan.stats.recordsRead >= 19);
        assert.ok(scan.stats.bytesRead > 0);

        const collector = new AgentsUsageCollector({
          configs,
          cacheTtlMs: 0,
          antigravityStatusDir: agyStatusDir,
          claudeStatusDir,
        });
        const snap = await collector.getSnapshot(true);

        assert.equal(snap.aggregated.totalProfiles, 8);
        assert.equal(snap.aggregated.scopeBreakdown?.recentSessionTokens, 550);
        assert.equal(snap.aggregated.scopeBreakdown?.sessionTokens, 0);
        assert.equal(snap.aggregated.scopeBreakdown?.latestTurnTokens, 6 * 125);
        assert.equal(snap.aggregated.scopeBreakdown?.hasMixedScopes, true);
        const aliasProfile = snap.profiles.find((p) => p.profileId === 'agy-alias');
        assert.equal(aliasProfile?.isSharedStorage, true);
        // Total tokens excludes agy-alias duplicate
        assert.equal(snap.aggregated.totalTokens, 6 * 125 + 550);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});
