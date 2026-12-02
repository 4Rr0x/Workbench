import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type {
  AgencyAgentSession,
  AgencyRuntimeSession,
  AgencyWorkspace,
  CliProfileId,
  CliProvider,
  RuntimeSessionId,
  SessionActivity,
  WorkspaceId,
} from '@anvilary/workbench-shared';
import { CLI_PROVIDERS, validateWebTabTitle } from '@anvilary/workbench-shared';
import type { AgentId, TerminalActivity, TerminalId } from '@anvilary/workbench-shared';
import type { OpenTerminalOptions, TerminalRegistry } from '../terminals/terminal-registry.js';
import { TerminalOpenError } from '../terminals/terminal-open-error.js';
import { MAX_SESSIONS } from '../../pty-host/pty-host-types.js';
import { isInsideProtected } from '../files/directory-picker.js';
import type { LaunchSession } from '../../agents/adapter.js';
import type { NativeIdentity } from './native-identity.js';
import { AgencySessionStore, isLiveSession, migrateSessionTabs, type AgencySessionPersistence } from './session-store.js';
import { CodexTurnWatcher } from '../../agents/codex/turn-watcher.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTIVE = new Set(['starting', 'running', 'stopping']);
const MAX_ACTIVE_SESSIONS = MAX_SESSIONS;
const NOW = (): string => new Date().toISOString();
const AT_LEAST_NOW = (prev?: string | null): string => {
  const prevMs = prev ? Date.parse(prev) : 0;
  return new Date(Math.max(Date.now(), Number.isFinite(prevMs) ? prevMs : 0)).toISOString();
};
const NEXT_NOW = (prev?: string | null): string => {
  const prevMs = prev ? Date.parse(prev) : 0;
  return new Date(Math.max(Date.now(), Number.isFinite(prevMs) ? prevMs + 1 : 0)).toISOString();
};

export interface CloseTabHistoryMeta {
  closedSeq?: number;
  closedPaneId?: string | null;
  closedPaneIndex?: number | null;
}

export type AgencySessionCreateInput =
  | { workspaceId: WorkspaceId; kind: 'terminal'; cols: number; rows: number; launchId?: string; tabId?: string }
  | {
      workspaceId: WorkspaceId;
      launchId?: string;
      tabId?: string;
      kind: 'agent';
      profileId: CliProfileId;
      cols: number;
      rows: number;
      resumeNativeSessionId?: string;
      model?: string;
      effort?: string;
    };

export interface ValidatedNativeLaunch {
  /** Exact requested named profile. Cross-account fallback is forbidden. */
  profileId: CliProfileId;
  nativeIdentity?: NativeIdentity | null;
  provider: CliProvider;
  file: string;
  args: readonly string[];
  /** A fresh isolated environment approved by Lane B, never persisted here. */
  env: Record<string, string>;
  /** Lane B's original adapter.launch result, never synthesized by Lane C. */
  session: LaunchSession;
  /** Echo of the single preparation token, checked before spawning a PTY. */
  launchToken: string;
  /** Server-proposed UUID used only when the native adapter explicitly accepts it. */
  proposedSessionId: string;
  /** Lane B must return the same canonical cwd without relocation. */
  cwd: string;
  /** Values actually applied to the native invocation. Unconfirmed values stay null. */
  appliedModel?: string | null;
  appliedEffort?: string | null;
}

export interface AgencyProfileLaunchProvider {
  resolveLaunch(input: {
    profileId: CliProfileId;
    cwd: string;
    resumeNativeSessionId: string | null;
    proposedSessionId: string;
    launchToken: string;
    model?: string;
    effort?: string;
  }): Promise<ValidatedNativeLaunch>;
  /** Optional future native control. Must reject if a setting cannot actually be applied. */
  applySelection?(input: {
    profileId: CliProfileId;
    terminalId: string;
    nativeSessionId: string | null;
    model: string | null;
    effort: string | null;
  }): Promise<{ model: string | null; effort: string | null }>;
}

export interface AgencyWorkspaceSource {
  /** The same adapter-supplied protected CLI homes used by Lane A's picker. */
  protectedDirectories(): readonly string[];
  /**
   * Required integration-owner gate, shared with Lane A's guarded deletion.
   * Under the same per-workspace lock: load the canonical row, validate it,
   * reserve an independent runtime/tab attempt and durably save 'starting'. Only then release.
   * The deletion path MUST take the identical lock, and MUST reject every
   * historical/active Agency session reference while holding it.
   * A missing lock is unsafe; there is deliberately no unlocked fallback.
   */
  withSessionReservation<T>(
    workspaceId: WorkspaceId,
    action: (workspace: AgencyWorkspace | null) => Promise<T>,
  ): Promise<T>;
}

export type AgencyTerminalRegistry = Pick<
  TerminalRegistry,
  'open' | 'get' | 'list' | 'has' | 'close' | 'activityOf' | 'on' | 'off'
> & Partial<Pick<TerminalRegistry, 'terminate' | 'consumeTombstone' | 'isPersistent' | 'pidOf' | 'isSupervisorSessionUnconfirmed' | 'isAgencyManaged' | 'activeCount'>>;

export interface AgencyRuntimeOptions {
  registry: AgencyTerminalRegistry;
  workspaces: AgencyWorkspaceSource;
  profiles: AgencyProfileLaunchProvider;
  store?: AgencySessionPersistence;
}

/** Stable error codes are mapped by the integration owner to agency.error. */
export class AgencyRuntimeError extends Error {
  constructor(
    readonly code: 'invalid-request' | 'not-found' | 'conflict' | 'invalid-directory' |
      'profile-unavailable' | 'unsupported-capability' | 'session-unavailable' | 'internal-error',
    message: string,
  ) {
    super(message);
    this.name = 'AgencyRuntimeError';
  }
}

function activityFor(activity: TerminalActivity | null): SessionActivity {
  switch (activity) {
    case 'busy': return 'working';
    case 'idle': return 'idle';
    case 'waiting': return 'awaiting-user';
    case 'offline': return 'offline';
    default: return 'unknown';
  }
}

function providerAgent(provider: CliProvider): AgentId {
  return provider;
}

function checkDimensions(cols: number, rows: number): void {
  if (!Number.isInteger(cols) || cols < 2 || cols > 500 ||
      !Number.isInteger(rows) || rows < 1 || rows > 200) {
    throw new AgencyRuntimeError('invalid-request', 'Invalid terminal dimensions');
  }
}

function checkId(value: string): void {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new AgencyRuntimeError('invalid-request', 'Invalid Agency ID');
  }
}

function validateLaunch(plan: ValidatedNativeLaunch): void {
  if (!CLI_PROVIDERS.includes(plan.provider) ||
      typeof plan.file !== 'string' || plan.file.trim().length === 0 ||
      plan.file.includes('\0') || !Array.isArray(plan.args) ||
      !plan.args.every((arg) => typeof arg === 'string' && !arg.includes('\0')) ||
      typeof plan.env !== 'object' || plan.env === null || Array.isArray(plan.env) ||
      typeof plan.cwd !== 'string' || typeof plan.launchToken !== 'string' ||
      typeof plan.proposedSessionId !== 'string' ||
      (plan.session?.kind !== 'discover' && (plan.session?.kind !== 'known' ||
        typeof plan.session.sessionId !== 'string' || plan.session.sessionId.length === 0)) ||
      !Object.entries(plan.env).every(([key, value]) =>
        typeof value === 'string' && !key.includes('\0') && !value.includes('\0'))) {
    throw new AgencyRuntimeError('profile-unavailable', 'Invalid validated CLI launch specification');
  }
}

/**
 * One controller for Agency metadata, one upstream TerminalRegistry for all PTYs.
 * No socket ownership, no second PTY, no new transport and no native API calls.
 */
export class AgencySessionRuntime extends EventEmitter {
  private readonly sessions = new Map<RuntimeSessionId, AgencyRuntimeSession>();
  private readonly store: AgencySessionPersistence;
  private readonly registry: AgencyTerminalRegistry;
  private readonly workspaces: AgencyWorkspaceSource;
  private readonly profiles: AgencyProfileLaunchProvider;
  private readonly byTerminal = new Map<TerminalId, RuntimeSessionId>();
  /** No two live Agency PTYs may control one provider-native conversation. */
  private readonly nativeClaims = new Map<string, RuntimeSessionId>();
  private initialized = false;
  private recoveryFlight: Promise<void> | null = null;
  private disposed = false;
  private readonly launchSignatures = new Map<string, string>();
  private readonly launches = new Map<string, Promise<AgencyRuntimeSession>>();
  private readonly finishing = new Map<RuntimeSessionId, Promise<AgencyRuntimeSession>>();
  private readonly nativeTurnWatchers = new Map<RuntimeSessionId, CodexTurnWatcher>();
  private readonly closingTabs = new Map<string, { promise: Promise<void>; sessionId: RuntimeSessionId }>();

  constructor(options: AgencyRuntimeOptions) {
    super();
    this.registry = options.registry;
    this.workspaces = options.workspaces;
    this.profiles = options.profiles;
    this.store = options.store ?? new AgencySessionStore();
  }

  /** Called once after TerminalRegistry setup, before accepting Agency requests. */
  async initialize(): Promise<void> {
    if (this.initialized) throw new Error('Agency runtime already initialized');
    let changed = false;
    for (const previous of migrateSessionTabs(await this.store.load())) {
      const liveDescriptor = previous.terminalId ? this.registry.get(previous.terminalId) : null;
      const mayStillBeLive = liveDescriptor?.alive ||
        (previous.terminalId && this.registry.isSupervisorSessionUnconfirmed?.(previous.terminalId));
      if (mayStillBeLive && (ACTIVE.has(previous.lifecycle) || previous.recovery?.status === 'resuming')) {
        // Keep the original session association until the supervisor confirms an exit.
        const session: AgencyRuntimeSession = {
          ...previous,
          lifecycle: 'running',
          activity: activityFor(this.registry.activityOf(previous.terminalId!)),
          updatedAt: NOW(),
        };
        this.byTerminal.set(previous.terminalId!, session.id);
        if (session.kind === 'agent' && session.nativeIdentity && session.nativeSessionId) {
          try {
            this.claimNative('provider:' + session.nativeIdentity.provider + ':' + session.nativeSessionId, session.id);
          } catch {}
        }
        this.sessions.set(session.id, session);
        continue;
      }

      const tombstone = previous.terminalId && typeof this.registry.consumeTombstone === 'function'
        ? this.registry.consumeTombstone(previous.terminalId)
        : null;
      if (tombstone && ACTIVE.has(previous.lifecycle)) {
        // Child PTY exited while backend was down
        const session: AgencyRuntimeSession = {
          ...previous,
          lifecycle: 'exited',
          activity: 'offline',
          exitCode: tombstone.exitCode,
          stoppedAt: tombstone.exitedAt ?? NOW(),
          updatedAt: NOW(),
        };
        changed = true;
        this.sessions.set(session.id, session);
        if (previous.terminalId) {
          this.registry.close(previous.terminalId);
        }
        continue;
      }

      const needsRecovery = ACTIVE.has(previous.lifecycle) || previous.recovery?.status === 'resuming';
      const session: AgencyRuntimeSession = needsRecovery ? {
        ...previous,
        lifecycle: 'exited',
        ...(previous.lifecycle !== 'stopping' && !previous.stoppedByUser && !previous.tab?.closedAt && previous.tab?.current !== false ? { recovery: { status: 'pending' as const, message: null } } : {}),
        activity: 'offline',
        // A backend restart loses the owned PTY. No exit code can be inferred.
        exitCode: null,
        stoppedAt: previous.stoppedAt ?? NOW(),
        updatedAt: NOW(),
      } : previous;
      changed ||= needsRecovery;
      this.sessions.set(session.id, session);
      if (previous.terminalId && !mayStillBeLive) {
        this.registry.close(previous.terminalId);
      }
    }
    const liveTerminalIds = new Set(this.byTerminal.keys());
    for (const terminal of this.registry.list()) {
      if (this.registry.isAgencyManaged?.(terminal.terminalId) &&
          !liveTerminalIds.has(terminal.terminalId) &&
          !terminal.alive &&
          !this.registry.isSupervisorSessionUnconfirmed?.(terminal.terminalId)) {
        this.registry.close(terminal.terminalId);
      }
    }
    if (changed || this.sessions.size > 0) await this.persist();
    this.registry.on('exit', this.onExit);
    this.registry.on('activity', this.onActivity);
    this.registry.on('session', this.onNativeSession);
    this.initialized = true;
  }

  getLiveSessionIds(): ReadonlySet<RuntimeSessionId> {
    this.assertReady();
    return new Set(this.liveList().map((s) => s.id));
  }

  /** Startup only. Single-flight and sequential: never invoked by browser reconnect. */
  recoverActive(projectActive: (workspace: AgencyWorkspace) => boolean, capacity: (provider: CliProvider) => Promise<boolean> = async () => true): Promise<void> {
    this.assertReady();
    if (this.recoveryFlight) return this.recoveryFlight;
    this.recoveryFlight = this.runRecovery(projectActive, capacity);
    return this.recoveryFlight;
  }

  private async runRecovery(projectActive: (workspace: AgencyWorkspace) => boolean, capacity: (provider: CliProvider) => Promise<boolean>): Promise<void> {
    for (const previous of [...this.sessions.values()]) {
      if (this.disposed) return;
      if (previous.recovery?.status !== 'pending' || previous.stoppedByUser || previous.tab?.closedAt || previous.tab?.current === false) continue;
      if (previous.terminalId && this.registry.isSupervisorSessionUnconfirmed?.(previous.terminalId)) continue;
      const recordOutcome = async (status: 'resuming' | 'resumed' | 'manual' | 'failed' | 'superseded', message: string | null) => {
        const current = this.sessions.get(previous.id) ?? previous;
        const next = { ...current, ...(status === 'superseded' && current.tab ? { tab: { ...current.tab, current: false } } : {}), recovery: { status, message }, updatedAt: NOW() };
        this.sessions.set(previous.id, next);
        await this.publish(next);
      };
      try {
        await this.workspaces.withSessionReservation(previous.workspaceId, async workspace => {
          if (!workspace || workspace.status !== 'active' || !projectActive(workspace)) throw new Error('Workspace or project is inactive');
          await this.assertSafeDirectory(workspace.cwd);
        });
        if (previous.kind === 'agent' && (!previous.nativeIdentity || !previous.nativeSessionId)) throw new Error('Manual resume required: native identity or conversation is unverified');
        if (previous.kind === 'agent' && previous.nativeIdentity!.provider !== 'codex' && !previous.nativeIdentity!.bindingId) throw new Error('Manual resume required: historical execution context is unattested');
        if (previous.kind === 'agent' && !await capacity(previous.nativeIdentity!.provider)) throw new Error('Manual resume required: native recovery capacity is unavailable');
        await recordOutcome('resuming', null);
        const resumed = await this.resumeTab(previous.workspaceId, previous.tab!.id);
        const next = { ...resumed, recovery: { status: 'resumed' as const, message: null } };
        this.sessions.set(next.id, next);
        await this.publish(next);
        await recordOutcome('superseded', null);
      } catch (error) {
        await recordOutcome('manual', error instanceof Error ? error.message : 'Native recovery failed');
      }
    }
  }

  list(workspaceId?: WorkspaceId): AgencyRuntimeSession[] {
    this.assertReady();
    if (workspaceId !== undefined) checkId(workspaceId);
    return [...this.sessions.values()].filter((session) =>
      workspaceId === undefined || session.workspaceId === workspaceId);
  }

  /** Live sessions only (see isLiveSession): what snapshots carry. */
  liveList(workspaceId?: WorkspaceId): AgencyRuntimeSession[] {
    return this.list(workspaceId).filter(isLiveSession);
  }

  /** Closed tabs and superseded attempts, newest first, paged. Retained in memory and on disk. */
  history(options: { workspaceId?: WorkspaceId; offset?: number; limit?: number } = {}): { sessions: AgencyRuntimeSession[]; total: number } {
    const at = (s: AgencyRuntimeSession) => s.tab?.closedAt ?? s.stoppedAt ?? s.updatedAt;
    const rows = this.list(options.workspaceId).filter(session => !isLiveSession(session))
      .sort((a, b) => (at(a) < at(b) ? 1 : at(a) > at(b) ? -1 : a.id.localeCompare(b.id)));
    const offset = options.offset ?? 0;
    return { sessions: rows.slice(offset, offset + (options.limit ?? 50)), total: rows.length };
  }

  get(sessionId: RuntimeSessionId): AgencyRuntimeSession | null {
    this.assertReady();
    checkId(sessionId);
    return this.sessions.get(sessionId) ?? null;
  }

  /** No implicit process removal. Lane A can use this for guarded deletion. */
  hasWorkspaceReferences(workspaceId: WorkspaceId): boolean {
    this.assertReady();
    checkId(workspaceId);
    return [...this.sessions.values()].some((s) => s.workspaceId === workspaceId && (ACTIVE.has(s.lifecycle) || (s.tab?.current !== false && !s.tab?.closedAt)));
  }

  /**
   * Reserve an independent tab attempt after resolving the canonical workspace.
   * Concurrent launches share resource/native ownership gates, not per-kind slots.
   */
  create(input: AgencySessionCreateInput): Promise<AgencyRuntimeSession> {
    if (!input.launchId) return this.createAttempt(input);
    checkId(input.launchId);
    const prior = this.list().find(s => s.launchId === input.launchId);
    if (prior) {
      if (prior.workspaceId !== input.workspaceId || prior.kind !== input.kind || prior.profileId !== (input.kind === 'agent' ? input.profileId : null) || (input.kind === 'agent' && input.resumeNativeSessionId !== undefined && prior.nativeSessionId !== input.resumeNativeSessionId)) return Promise.reject(new AgencyRuntimeError('conflict', 'Launch identity already used'));
      return this.launches.get(input.launchId) ?? Promise.resolve(prior);
    }
    const signature = JSON.stringify([input.workspaceId, input.kind, input.kind === 'agent' ? input.profileId : null, input.kind === 'agent' ? input.resumeNativeSessionId : null]);
    const existing = this.launches.get(input.launchId);
    if (existing) return this.launchSignatures.get(input.launchId) === signature ? existing : Promise.reject(new AgencyRuntimeError('conflict', 'Launch identity already used'));
    this.launchSignatures.set(input.launchId, signature);
    const job = this.createAttempt(input);
    this.launches.set(input.launchId, job);
    void job.finally(() => { this.launches.delete(input.launchId!); this.launchSignatures.delete(input.launchId!); }).catch(() => undefined);
    return job;
  }

  private async createAttempt(input: AgencySessionCreateInput): Promise<AgencyRuntimeSession> {
    this.assertReady();
    checkId(input.workspaceId);
    checkDimensions(input.cols, input.rows);
    if (input.kind === 'agent' && (typeof input.profileId !== 'string' || input.profileId.trim() === '')) {
      throw new AgencyRuntimeError('invalid-request', 'A named CLI profile is required');
    }
    const id = randomUUID() as RuntimeSessionId;
    // Distinct IDs: Agency session, proposed native session, and launch correlation.
    const proposedSessionId = randomUUID();
    const launchToken = randomUUID();
    let assignedTabId: string | null = null;
    const workspace = await this.workspaces.withSessionReservation(input.workspaceId, async (row) => {
      if (row === null || row.id !== input.workspaceId) {
        throw new AgencyRuntimeError('not-found', 'Workspace does not exist');
      }
      if (row.status !== 'active') throw new AgencyRuntimeError('conflict', 'Workspace is Done');
      await this.assertSafeDirectory(row.cwd);
      if (this.list().filter(s => ACTIVE.has(s.lifecycle)).length >= MAX_ACTIVE_SESSIONS) throw new AgencyRuntimeError('conflict', `Active process limit reached (${MAX_ACTIVE_SESSIONS})`);
      const original = input.tabId ? this.list().find(s => s.workspaceId === input.workspaceId && s.tab?.id === input.tabId && s.tab?.current) : undefined;
      if (input.tabId && (!original || original.tab?.closedAt || ACTIVE.has(original.lifecycle))) throw new AgencyRuntimeError('conflict', 'Tab is closed or already active');
      const tab = original?.tab ? { ...original.tab } : { id: randomUUID(), name: null, ...(input.kind === 'terminal' ? { terminalNumber: new Set(this.list(input.workspaceId).filter(s => s.kind === 'terminal').map(s => s.tab?.id)).size + 1 } : {}), order: Math.max(-1, ...this.list(input.workspaceId).map(s => s.tab?.order ?? -1)) + 1, selected: true, closedAt: null, current: true };
      assignedTabId = tab.id;
      if (input.kind === 'agent' && input.resumeNativeSessionId !== undefined &&
          (input.resumeNativeSessionId.length === 0 || input.resumeNativeSessionId.length > 512)) {
        throw new AgencyRuntimeError('invalid-request', 'Invalid native resume session ID');
      }
      const now = NOW();
      const base = {
        id,
        workspaceId: input.workspaceId,
        tab,
        ...(input.launchId ? { launchId: input.launchId } : {}),
        terminalId: null,
        lifecycle: 'starting' as const,
        activity: 'unknown' as const,
        createdAt: now,
        updatedAt: now,
        startedAt: null,
        stoppedAt: null,
        exitCode: null,
      };
      const session: AgencyRuntimeSession = input.kind === 'agent'
        ? {
            ...base,
            kind: 'agent',
            profileId: input.profileId,
            nativeSessionId: original?.kind === 'agent' ? original.nativeSessionId : null,
            nativeIdentity: original?.kind === 'agent' ? original.nativeIdentity : null,
            selectedModel: null,
            selectedEffort: null,
          }
        : {
            ...base,
            kind: 'terminal',
            profileId: null,
            nativeSessionId: null,
            selectedModel: null,
            selectedEffort: null,
          };
      const beforeReservation = this.list(input.workspaceId);
      for (const old of this.list(input.workspaceId)) {
        if (old.tab) this.sessions.set(old.id, { ...old, tab: { ...old.tab, ...(original && old.tab.id === tab.id ? { current: false } : {}), ...(!original ? { selected: false } : {}) } });
      }
      this.sessions.set(id, session);
      try {
        if (input.kind === 'agent' && input.resumeNativeSessionId !== undefined) {
          this.claimNative('profile:' + input.profileId + ':' + input.resumeNativeSessionId, id);
        }
        await this.publish(session);
        for (const row of this.list(input.workspaceId)) if (row.id !== id) this.emit('changed', row);
      } catch (error) {
        this.sessions.delete(id);
        for (const row of beforeReservation) this.sessions.set(row.id, row);
        this.releaseNative(id);
        throw error;
      }
      return row;
    });
    let observedNativeId: string | null = null;
    let openedTerminalId: TerminalId | null = null;

    try {
      const options: OpenTerminalOptions = {
        cwd: workspace.cwd,
        cols: input.cols,
        rows: input.rows,
        kind: input.kind === 'terminal' ? 'shell' : 'agent',
        agencyManaged: true,
        historyId: assignedTabId ?? undefined,
      };
      let native: ValidatedNativeLaunch | null = null;
      if (input.kind === 'agent') {
        native = await this.profiles.resolveLaunch({
          profileId: input.profileId,
          cwd: workspace.cwd,
          resumeNativeSessionId: input.resumeNativeSessionId ?? null,
          proposedSessionId,
          launchToken,
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
        });
        validateLaunch(native);
        if (native.profileId !== input.profileId || native.cwd !== workspace.cwd ||
            native.launchToken !== launchToken || native.proposedSessionId !== proposedSessionId) {
          throw new AgencyRuntimeError('profile-unavailable', 'Profile launch changed the validated identity or token');
        }
        if ((input.model ?? null) !== (native.appliedModel ?? null) ||
            (input.effort ?? null) !== (native.appliedEffort ?? null)) {
          throw new AgencyRuntimeError('unsupported-capability', 'Native CLI did not confirm requested selection');
        }
        if (input.resumeNativeSessionId !== undefined &&
            (native.session.kind !== 'known' || native.session.sessionId !== input.resumeNativeSessionId)) {
          throw new AgencyRuntimeError('session-unavailable', 'Native resume identity was not preserved');
        }
        const identity = native.nativeIdentity ?? null;
        if (identity !== null && (identity.provider !== native.provider || !path.isAbsolute(identity.home))) {
          throw new AgencyRuntimeError('profile-unavailable', 'Native home identity changed provider or is invalid');
        }
        if (input.resumeNativeSessionId !== undefined) {
          if (identity === null || this.list().some((s) => s.id !== id && s.kind === 'agent' &&
              s.nativeSessionId === input.resumeNativeSessionId &&
              (s.nativeIdentity?.provider !== identity.provider || s.nativeIdentity?.home !== identity.home || s.nativeIdentity?.bindingId !== identity.bindingId))) {
            throw new AgencyRuntimeError('session-unavailable', 'Native resume ownership is unverified or belongs to another home');
          }
        }
        const reserved = this.sessions.get(id)!;
        if (reserved.kind === 'agent') {
          this.sessions.set(id, { ...reserved, nativeIdentity: identity, launchDefinition: { executable: native.file, args: [...native.args], contextRef: identity?.bindingId ?? null },
            nativeSessionId: native.session.kind === 'known' ? native.session.sessionId : null,
            historyAvailability: identity === null ? 'unavailable' : 'available' });
        }
        const initialNative = native.session.kind === 'known' ? native.session.sessionId : null;
        const provider = native.provider;
        if (initialNative !== null) {
          if (this.registry.list().some((terminal) =>
            (terminal.alive || this.registry.isSupervisorSessionUnconfirmed?.(terminal.terminalId)) &&
            terminal.kind === 'agent' && terminal.agent === provider &&
            terminal.sessionId === initialNative)) {
            throw new AgencyRuntimeError('conflict', 'Native conversation already has a terminal controller');
          }
          this.claimNative('provider:' + provider + ':' + initialNative, id);
        }
        await this.publish(this.sessions.get(id)!);
        options.agent = providerAgent(provider);
        if (input.resumeNativeSessionId !== undefined) options.resumeSessionId = input.resumeNativeSessionId;
        options.agencyLaunch = {
          nativeIdentity: identity,
          file: native.file,
          args: native.args,
          env: native.env,
          session: native.session,
          launchToken,
          proposedSessionId,
          acceptNativeSessionId: (terminalId, discovered) => {
            const current = this.sessions.get(id);
            if (provider === 'codex' && identity === null) return false;
            if (current === undefined || !ACTIVE.has(current.lifecycle) ||
                discovered.length === 0 || discovered.length > 512) return false;
            if (this.registry.list().some((terminal) =>
              terminal.terminalId !== terminalId && terminal.kind === 'agent' &&
              terminal.agent === provider && terminal.sessionId === discovered &&
              (terminal.alive || this.registry.isSupervisorSessionUnconfirmed?.(terminal.terminalId)))) return false;
            try {
              this.claimNative('provider:' + provider + ':' + discovered, id);
            } catch {
              return false;
            }
            observedNativeId = discovered;
            if (current.kind === 'agent') {
              const updated = { ...current, nativeSessionId: discovered, updatedAt: NOW() };
              this.sessions.set(id, updated);
              void this.publish(updated).catch((error: unknown) =>
                console.warn('[agency] failed persisting native discovery: ' + String(error)));
            }
            return true;
          },
        };
      }
      // Stop during async profile resolution must prevent spawning.
      if (this.disposed || this.sessions.get(id)?.lifecycle === 'stopping') {
        return await this.finish(id, null, 'exited');
      }
      // A previously safe path or CLI home may have been swapped while the
      // asynchronous named-profile launch plan was prepared.
      await this.assertSafeDirectory(workspace.cwd);
      const terminal = await this.registry.open(options);
      openedTerminalId = terminal.terminalId;
      this.byTerminal.set(terminal.terminalId, id);
      // An extremely short-lived process may exit before its open promise
      // resolves, before byTerminal exists to correlate the exit event.
      const observed = this.registry.get(terminal.terminalId) ?? terminal;
      const persistedNative = observedNativeId ??
        (observed.kind === 'agent' && observed.sessionId.length > 0 ? observed.sessionId : null) ??
        (native?.session.kind === 'known' ? native.session.sessionId : null);
      const current = this.sessions.get(id);
      if (current === undefined) throw new Error('Reserved session disappeared');
      const stopping = this.disposed || current.lifecycle === 'stopping';
      const alive = observed.alive && !stopping;
      const next: AgencyRuntimeSession = {
        ...current,
        terminalId: terminal.terminalId,
        nativeSessionId: current.kind === 'agent' ? persistedNative : null,
        selectedModel: current.kind === 'agent' ? (native?.appliedModel ?? null) : null,
        selectedEffort: current.kind === 'agent' ? (native?.appliedEffort ?? null) : null,
        startedAt: new Date(terminal.launchedAt ?? Date.now()).toISOString(),
        lifecycle: stopping ? 'stopping' : alive ? 'running' : 'exited',
        activity: alive ? activityFor(this.registry.activityOf(terminal.terminalId)) : 'offline',
        exitCode: alive ? null : observed.exitCode,
        stoppedAt: alive || stopping ? null : NOW(),
        updatedAt: NOW(),
      } as AgencyRuntimeSession;
      this.sessions.set(id, next);
      this.watchNativeTurns(next, workspace.cwd);
      if (!alive && !stopping) { this.releaseNative(id); this.registry.close(terminal.terminalId); }
      if (stopping) this.registry.close(terminal.terminalId);
      await this.publish(next);
      return this.sessions.get(id) ?? next;
      } catch (error) {
        if (openedTerminalId !== null) {
          this.byTerminal.delete(openedTerminalId);
          this.registry.close(openedTerminalId);
        }
        const current = this.sessions.get(id);
        if (current?.terminalId !== null && current?.terminalId !== undefined) {
          this.registry.close(current.terminalId);
        }
        return await this.fail(id, error);
      }
  }

  private async assertSafeDirectory(cwd: string): Promise<void> {
    const resolved = path.isAbsolute(cwd) ? await realpath(cwd).catch(() => null) : null;
    const info = resolved === cwd ? await stat(cwd).catch(() => null) : null;
    if (resolved !== cwd || info?.isDirectory() !== true) {
      throw new AgencyRuntimeError('invalid-directory', 'Workspace canonical directory is unavailable');
    }
    const directories = this.workspaces.protectedDirectories();
    if (!Array.isArray(directories) ||
        directories.some((dir) => typeof dir !== 'string' || !path.isAbsolute(dir))) {
      throw new AgencyRuntimeError('invalid-directory', 'Protected CLI directory guard unavailable');
    }
    const protectedCanonical = await Promise.all(directories.map(async (dir) =>
      realpath(dir).catch(() => path.resolve(dir))));
    if (isInsideProtected(cwd, directories) || isInsideProtected(cwd, protectedCanonical)) {
      throw new AgencyRuntimeError('invalid-directory', 'Workspace overlaps a protected CLI directory');
    }
  }

  /** Reattach is lookup only. Existing /ws terminal.attach performs the replay. */
  liveTerminal(sessionId: RuntimeSessionId): string {
    this.assertReady();
    checkId(sessionId);
    const session = this.sessions.get(sessionId);
    if (session === undefined || session.terminalId === null ||
        !ACTIVE.has(session.lifecycle) || !this.registry.get(session.terminalId)?.alive) {
      throw new AgencyRuntimeError('session-unavailable', 'No live PTY to reattach');
    }
    return session.terminalId;
  }

  /** Explicit stop, never invoked by Done or socket detach. */
  async stop(sessionId: RuntimeSessionId): Promise<AgencyRuntimeSession> {
    this.assertReady();
    checkId(sessionId);
    const session = this.sessions.get(sessionId);
    if (session === undefined) throw new AgencyRuntimeError('not-found', 'Session does not exist');
    if (!ACTIVE.has(session.lifecycle)) return session;

    let stopping = session;
    if (session.lifecycle !== 'stopping') {
      stopping = { ...session, stoppedByUser: true, lifecycle: 'stopping' as const, updatedAt: NOW() };
      this.sessions.set(sessionId, stopping);
      try { await this.publish(stopping); } catch (error) { this.sessions.set(sessionId, session); throw error; }
    }

    if (stopping.terminalId === null) return stopping; // pending open resolves and stops itself

    if (typeof this.registry.terminate === 'function') {
      const outcome = await this.registry.terminate(stopping.terminalId);
      if (outcome === 'exited') {
        const exitCode = this.registry.get(stopping.terminalId)?.exitCode ?? null;
        return this.finish(sessionId, exitCode, 'exited');
      }
      if (outcome === 'unconfirmed') {
        throw new AgencyRuntimeError(
          'session-unavailable',
          'PTY termination could not be confirmed; retry or wait for supervisor recovery',
        );
      }
      return this.sessions.get(sessionId) ?? stopping;
    }

    const terminal = this.registry.get(stopping.terminalId);
    if (!terminal || (!terminal.alive && !this.registry.isSupervisorSessionUnconfirmed?.(stopping.terminalId))) {
      this.registry.close(stopping.terminalId);
      return this.finish(sessionId, terminal?.exitCode ?? null, 'exited');
    }
    if (!this.registry.close(stopping.terminalId)) {
      return this.finish(sessionId, null, 'exited');
    }
    return this.sessions.get(sessionId) ?? stopping;
  }

  async resumeTab(workspaceId: WorkspaceId, tabId: string): Promise<AgencyRuntimeSession> {
    const source = this.list(workspaceId).find(s => s.tab?.id === tabId && s.tab.current && !s.tab.closedAt);
    if (!source) throw new AgencyRuntimeError('not-found', 'Tab does not exist');
    if (source.kind === 'agent' && !source.nativeSessionId) throw new AgencyRuntimeError('session-unavailable', 'Native conversation is unknown; start a new CLI explicitly');
    return this.create({ workspaceId, tabId, kind: source.kind, cols: 100, rows: 30,
      ...(source.kind === 'agent' ? { profileId: source.profileId, resumeNativeSessionId: source.nativeSessionId! } : {}) } as AgencySessionCreateInput);
  }

  async renameTab(workspaceId: WorkspaceId, tabId: string, name: string): Promise<void> {
    this.assertReady();
    checkId(workspaceId); checkId(tabId);
    if (!validateWebTabTitle(name)) throw new AgencyRuntimeError('invalid-request', 'Invalid tab title');
    await this.workspaces.withSessionReservation(workspaceId, async () => {
      const source = this.list(workspaceId).find(s => s.tab?.id === tabId && s.tab.current && !s.tab.closedAt);
      if (!source?.tab) throw new AgencyRuntimeError('not-found', 'Tab does not exist');
      const next = { ...source, tab: { ...source.tab, name: name.trim() }, updatedAt: NOW() };
      this.sessions.set(source.id, next);
      try { await this.persist(); }
      catch (error) {
        // PTY events can arrive while saving; roll back only the title, never process state.
        const current = this.sessions.get(source.id)!;
        this.sessions.set(source.id, { ...current, tab: { ...current.tab!, name: source.tab.name } });
        throw error;
      }
      this.emit('changed', this.sessions.get(source.id));
    });
  }

  isClosing(tabId: string): boolean {
    return this.closingTabs.has(tabId);
  }

  async tabAction(
    workspaceId: WorkspaceId,
    tabId: string,
    action: 'select' | 'close' | 'resume' | 'terminate',
    closeMeta?: CloseTabHistoryMeta,
    options?: { expectedSessionId?: RuntimeSessionId },
  ): Promise<void> {
    checkId(workspaceId); checkId(tabId);
    if (options?.expectedSessionId !== undefined) checkId(options.expectedSessionId);
    const expectedSessionId = options?.expectedSessionId;
    if (action === 'terminate') {
      const existing = this.closingTabs.get(tabId);
      if (existing) {
        if (expectedSessionId && existing.sessionId !== expectedSessionId) {
          throw new AgencyRuntimeError('conflict', 'Target session has changed and is no longer the confirmed session');
        }
        return existing.promise;
      }
    }
    const source = action === 'terminate'
      ? this.list(workspaceId).find(s => s.tab?.id === tabId && s.tab.current)
      : this.list(workspaceId).find(s => s.tab?.id === tabId && s.tab.current && !s.tab.closedAt);
    if (!source) {
      if (expectedSessionId && this.list(workspaceId).some(s => s.id === expectedSessionId)) {
        throw new AgencyRuntimeError('conflict', 'Target session has already been replaced or closed');
      }
      throw new AgencyRuntimeError('not-found', 'Tab does not exist');
    }
    if (expectedSessionId && source.id !== expectedSessionId) {
      throw new AgencyRuntimeError('conflict', 'Target session has changed and is no longer the confirmed session');
    }
    if (action === 'resume') { await this.resumeTab(workspaceId, tabId); return; }
    if (action === 'terminate') {
      const targetSessionId = source.id;
      const terminatePromise = (async () => {
        try {
          if (ACTIVE.has(source.lifecycle)) {
            await this.stop(targetSessionId);
            const deadline = Date.now() + 5000;
            while (ACTIVE.has(this.sessions.get(targetSessionId)?.lifecycle ?? 'exited')) {
              if (Date.now() >= deadline) throw new AgencyRuntimeError('session-unavailable', 'Termination not confirmed; tab remains visible');
              await new Promise(resolve => setTimeout(resolve, 20));
            }
          }
          if (source.terminalId) {
            this.byTerminal.delete(source.terminalId);
            this.registry.close(source.terminalId);
          }
          await this.workspaces.withSessionReservation(workspaceId, async () => {
            const rows = this.list(workspaceId);
            const currentOwner = rows.find(s => s.tab?.id === tabId && s.tab.current);
            if (currentOwner && currentOwner.id !== targetSessionId) {
              throw new AgencyRuntimeError('conflict', 'Target session was replaced before termination completed');
            }
            const wasSelected = rows.find(s => s.id === targetSessionId && s.tab?.current)?.tab?.selected;
            const next = rows.filter(s => s.tab?.current && !s.tab.closedAt && s.tab.id !== tabId).sort((a,b) => a.tab!.order - b.tab!.order)[0];
            const changed: AgencyRuntimeSession[] = [];
            for (const row of rows) {
              if (!row.tab) continue;
              const tab = { ...row.tab };
              const updatedAt = AT_LEAST_NOW(row.updatedAt);
              const markStopped = row.id === targetSessionId;
              if (row.id === targetSessionId) {
                tab.closedAt = tab.closedAt ?? updatedAt;
                tab.selected = false;
                tab.closedSeq = null;
                tab.closedPaneId = null;
                tab.closedPaneIndex = null;
              } else if (wasSelected) {
                tab.selected = tab.current && !tab.closedAt && tab.id === next?.tab?.id;
              }
              if (
                tab.selected === row.tab.selected &&
                tab.closedAt === row.tab.closedAt &&
                (tab.closedSeq ?? null) === (row.tab.closedSeq ?? null) &&
                (!markStopped || row.stoppedByUser === true)
              ) continue;
              changed.push(row);
              this.sessions.set(row.id, { ...row, ...(markStopped ? { stoppedByUser: true } : {}), tab, updatedAt });
            }
            if (!changed.length) return;
            try { await this.persist(); }
            catch (error) {
              for (const row of changed) {
                const current = this.sessions.get(row.id)!;
                this.sessions.set(row.id, { ...current, stoppedByUser: row.stoppedByUser, tab: row.tab, updatedAt: row.updatedAt });
              }
              throw error;
            }
            for (const row of changed) this.emit('changed', this.sessions.get(row.id));
          });
        } finally {
          this.closingTabs.delete(tabId);
        }
      })();
      this.closingTabs.set(tabId, { promise: terminatePromise, sessionId: targetSessionId });
      return terminatePromise;
    }
    if (action === 'close') {
      // UI tab closure is non-destructive: detach from the tab strip while keeping any running PTY alive.
      await this.workspaces.withSessionReservation(workspaceId, async () => {
        const rows = this.list(workspaceId);
        const wasSelected = rows.find(s => s.tab?.id === tabId && s.tab.current)?.tab?.selected;
        const next = rows.filter(s => s.tab?.current && !s.tab.closedAt && s.tab.id !== tabId).sort((a,b) => a.tab!.order - b.tab!.order)[0];
        const changed: AgencyRuntimeSession[] = [];
        for (const row of rows) {
          if (!row.tab) continue;
          const tab = { ...row.tab };
          const updatedAt = AT_LEAST_NOW(row.updatedAt);
          if (tab.id === tabId) {
            tab.closedAt = updatedAt;
            tab.selected = false;
            if (closeMeta?.closedSeq !== undefined) tab.closedSeq = closeMeta.closedSeq;
            if (closeMeta?.closedPaneId !== undefined) tab.closedPaneId = closeMeta.closedPaneId;
            if (closeMeta?.closedPaneIndex !== undefined) tab.closedPaneIndex = closeMeta.closedPaneIndex;
          } else if (wasSelected) {
            tab.selected = tab.current && !tab.closedAt && tab.id === next?.tab?.id;
          }
          if (tab.selected === row.tab.selected && tab.closedAt === row.tab.closedAt && tab.closedSeq === row.tab.closedSeq) continue;
          changed.push(row);
          this.sessions.set(row.id, { ...row, tab, updatedAt });
        }
        if (!changed.length) return;
        try { await this.persist(); }
        catch (error) {
          for (const row of changed) {
            const current = this.sessions.get(row.id)!;
            this.sessions.set(row.id, { ...current, tab: row.tab, updatedAt: row.updatedAt });
          }
          throw error;
        }
        for (const row of changed) this.emit('changed', this.sessions.get(row.id));
      });
      return;
    }
    await this.workspaces.withSessionReservation(workspaceId, async () => {
      const rows = this.list(workspaceId);
      const wasSelected = rows.find(s => s.tab?.id === tabId && s.tab.current)?.tab?.selected;
      const next = rows.filter(s => s.tab?.current && !s.tab.closedAt && s.tab.id !== tabId).sort((a,b) => a.tab!.order - b.tab!.order)[0];
      const changed: AgencyRuntimeSession[] = [];
      const updatedAt = NOW();
      for (const row of rows) {
        if (!row.tab) continue;
        const tab = { ...row.tab };
        if (action === 'select') tab.selected = tab.current && !tab.closedAt && tab.id === tabId;
        else if (wasSelected) tab.selected = tab.current && tab.id === next?.tab?.id;
        if (tab.selected === row.tab.selected && tab.closedAt === row.tab.closedAt) continue;
        changed.push(row);
        this.sessions.set(row.id, { ...row, tab, updatedAt });
      }
      if (!changed.length) return;
      try { await this.persist(); }
      catch (error) {
        for (const row of changed) {
          const current = this.sessions.get(row.id)!;
          this.sessions.set(row.id, { ...current, tab: row.tab });
        }
        throw error;
      }
      for (const row of changed) this.emit('changed', this.sessions.get(row.id));
    });
  }

  /** Reopen a closed tab without spawning a duplicate process or restarting an exited command. */
  async reopenTab(workspaceId: WorkspaceId, tabId: string): Promise<AgencyRuntimeSession> {
    this.assertReady();
    checkId(workspaceId); checkId(tabId);
    return this.workspaces.withSessionReservation(workspaceId, async (workspace) => {
      if (!workspace || workspace.status !== 'active') {
        throw new AgencyRuntimeError('conflict', 'Workspace is unavailable');
      }
      const rows = this.list(workspaceId);
      const source = rows.find(s => s.tab?.id === tabId && s.tab.current && s.tab.closedAt !== null);
      if (!source?.tab) throw new AgencyRuntimeError('not-found', 'Closed tab does not exist');
      const changed: AgencyRuntimeSession[] = [];
      for (const row of rows) {
        if (!row.tab) continue;
        const tab = { ...row.tab };
        const updatedAt = NEXT_NOW(row.updatedAt);
        if (tab.id === tabId && tab.current) {
          tab.closedAt = null;
          tab.selected = true;
          tab.closedSeq = null;
          tab.closedPaneId = null;
          tab.closedPaneIndex = null;
        } else if (tab.selected) {
          tab.selected = false;
        } else {
          continue;
        }
        changed.push(row);
        this.sessions.set(row.id, { ...row, tab, updatedAt });
      }
      try { await this.persist(); }
      catch (error) {
        for (const row of changed) {
          const current = this.sessions.get(row.id)!;
          this.sessions.set(row.id, { ...current, tab: row.tab, updatedAt: row.updatedAt });
        }
        throw error;
      }
      for (const row of changed) this.emit('changed', this.sessions.get(row.id));
      return this.sessions.get(source.id)!;
    });
  }

  /** Evict history metadata for older closed entries without terminating any running PTY. */
  async evictClosedHistory(workspaceId: WorkspaceId, tabIds: readonly string[]): Promise<void> {
    this.assertReady();
    checkId(workspaceId);
    if (tabIds.length === 0) return;
    const evictSet = new Set(tabIds);
    await this.workspaces.withSessionReservation(workspaceId, async () => {
      const changed: AgencyRuntimeSession[] = [];
      for (const row of this.list(workspaceId)) {
        if (!row.tab || !evictSet.has(row.tab.id) || row.tab.closedAt === null) continue;
        if ((row.tab.closedSeq ?? null) === null && (row.tab.closedPaneId ?? null) === null && (row.tab.closedPaneIndex ?? null) === null) continue;
        changed.push(row);
        this.sessions.set(row.id, {
          ...row,
          tab: { ...row.tab, closedSeq: null, closedPaneId: null, closedPaneIndex: null },
        });
      }
      if (!changed.length) return;
      try { await this.persist(); }
      catch (error) {
        for (const row of changed) this.sessions.set(row.id, row);
        throw error;
      }
    });
  }

  async orderTabs(workspaceId: WorkspaceId, tabIds: readonly string[], positions?: ReadonlyMap<string, number>): Promise<void> {
    await this.workspaces.withSessionReservation(workspaceId, async () => {
      const current = this.list(workspaceId).filter(s => s.tab?.current && !s.tab.closedAt);
      if (tabIds.length !== current.length || new Set(tabIds).size !== tabIds.length || current.some(s => !tabIds.includes(s.tab!.id))) throw new AgencyRuntimeError('invalid-request', 'Order must contain every open tab exactly once');
      for (const row of this.list(workspaceId)) if (row.tab && tabIds.includes(row.tab.id)) this.sessions.set(row.id, { ...row, tab: { ...row.tab, order: positions?.get(row.tab.id) ?? tabIds.indexOf(row.tab.id) } });
      await this.persist();
      for (const row of this.list(workspaceId)) this.emit('changed', row);
    });
  }

  /** Cross-domain selection uses the caller's coordinator; no process is stopped. */
  async clearWorkspaceSelection(workspaceId: WorkspaceId): Promise<void> {
    this.assertReady();
    checkId(workspaceId);
    const previous = this.list(workspaceId).filter(row => row.tab?.selected);
    if (previous.length === 0) return;
    for (const row of previous) this.sessions.set(row.id, { ...row, tab: { ...row.tab!, selected: false } });
    try { await this.persist(); }
    catch (error) { for (const row of previous) this.sessions.set(row.id, row); throw error; }
    for (const row of previous) this.emit('changed', this.sessions.get(row.id)!);
  }

  /** Only confirmed native setting changes may be reflected in metadata. */
  async setSelection(
    sessionId: RuntimeSessionId,
    model: string | null,
    effort: string | null,
  ): Promise<AgencyAgentSession> {
    this.assertReady();
    checkId(sessionId);
    const session = this.sessions.get(sessionId);
    if (session === undefined || session.kind !== 'agent') {
      throw new AgencyRuntimeError('not-found', 'Agent session does not exist');
    }
    if (session.lifecycle !== 'running' || session.terminalId === null) {
      throw new AgencyRuntimeError('session-unavailable', 'Agent is not running');
    }
    if (this.profiles.applySelection === undefined) {
      throw new AgencyRuntimeError('unsupported-capability', 'Native selection changes unavailable');
    }
    const actual = await this.profiles.applySelection({
      profileId: session.profileId,
      terminalId: session.terminalId,
      nativeSessionId: session.nativeSessionId,
      model,
      effort,
    });
    if (actual.model !== model || actual.effort !== effort) {
      throw new AgencyRuntimeError('unsupported-capability', 'Native selection was not confirmed');
    }
    const latest = this.sessions.get(sessionId);
    if (latest?.lifecycle !== 'running' || latest.kind !== 'agent') {
      throw new AgencyRuntimeError('session-unavailable', 'Agent exited during selection');
    }
    const next: AgencyAgentSession = { ...latest, selectedModel: model, selectedEffort: effort, updatedAt: NOW() };
    this.sessions.set(sessionId, next);
    await this.publish(next);
    return next;
  }

  /** Detach listeners at shutdown; TerminalRegistry.disposeAll owns termination. */
  dispose(): void {
    this.disposed = true;
    for (const watcher of this.nativeTurnWatchers.values()) watcher.dispose();
    this.nativeTurnWatchers.clear();
    this.finishing.clear();
    this.registry.off('exit', this.onExit);
    this.registry.off('activity', this.onActivity);
    this.registry.off('session', this.onNativeSession);
    this.removeAllListeners();
  }

  private readonly onExit = (terminalId: TerminalId, code: number | null): void => {
    const id = this.byTerminal.get(terminalId);
    if (id === undefined) {
      if (this.registry.isAgencyManaged?.(terminalId)) {
        this.registry.close(terminalId);
      }
      return;
    }
    this.byTerminal.delete(terminalId);
    void this.finish(id, code, 'exited')
      .catch((error: unknown) => {
        console.warn('[agency] failed persisting PTY exit: ' + String(error));
      })
      .finally(() => {
        this.registry.close(terminalId);
      });
  };

  private readonly onActivity = (terminalId: TerminalId, activity: TerminalActivity): void => {
    const id = this.byTerminal.get(terminalId);
    if (id === undefined) return;
    const session = this.sessions.get(id);
    if (session === undefined || !ACTIVE.has(session.lifecycle)) return;
    const next = { ...session, activity: activityFor(activity), updatedAt: NOW() };
    this.sessions.set(id, next);
    void this.publish(next).catch((error: unknown) => {
      console.warn('[agency] failed persisting PTY activity: ' + String(error));
    });
  };

  private readonly onNativeSession = (terminalId: TerminalId, nativeSessionId: string): void => {
    const id = this.byTerminal.get(terminalId);
    const current = id === undefined ? undefined : this.sessions.get(id);
    if (current?.kind !== 'agent' || nativeSessionId.length === 0) return;
    const provider = this.registry.get(terminalId)?.agent;
    if (provider !== null && provider !== undefined) {
      try {
        this.claimNative('provider:' + provider + ':' + nativeSessionId, current.id);
      } catch {
        // The CLI just reported an ID another active PTY controls. Do not
        // allow two controllers to continue on that native conversation.
        this.registry.close(terminalId);
        void this.finish(current.id, null, 'failed').catch(() => undefined);
        return;
      }
    }
    const next = { ...current, nativeSessionId, updatedAt: NOW() };
    this.sessions.set(current.id, next);
    if (current.nativeSessionId !== nativeSessionId) {
      this.nativeTurnWatchers.get(current.id)?.dispose();
      this.nativeTurnWatchers.delete(current.id);
    }
    const cwd = this.registry.get(terminalId)?.cwd;
    if (cwd) this.watchNativeTurns(next, cwd);
    void this.publish(next).catch((error: unknown) => {
      console.warn('[agency] failed persisting native session ID: ' + String(error));
    });
  };

  private async finish(
    id: RuntimeSessionId,
    exitCode: number | null,
    lifecycle: 'exited' | 'failed',
  ): Promise<AgencyRuntimeSession> {
    const flight = this.finishing.get(id);
    if (flight !== undefined) return flight;
    const task = (async () => {
      try {
        const previous = this.sessions.get(id);
        if (previous === undefined) throw new AgencyRuntimeError('not-found', 'Session does not exist');
        if (previous.lifecycle === 'exited' || previous.lifecycle === 'failed') return previous;
        // Consume an explicitly persisted final event before releasing a short-lived CLI.
        await this.nativeTurnWatchers.get(id)?.poll();
        const next: AgencyRuntimeSession = {
          ...previous,
          lifecycle,
          activity: 'offline',
          exitCode: previous.exitCode ?? exitCode,
          stoppedAt: NOW(),
          updatedAt: NOW(),
        };
        this.sessions.set(id, next);
        this.nativeTurnWatchers.get(id)?.dispose();
        this.nativeTurnWatchers.delete(id);
        this.releaseNative(id);
        await this.publish(next);
        return next;
      } finally {
        this.finishing.delete(id);
      }
    })();
    this.finishing.set(id, task);
    return task;
  }

  private watchNativeTurns(session: AgencyRuntimeSession, cwd: string): void {
    if (this.disposed || this.nativeTurnWatchers.has(session.id) || session.kind !== 'agent' ||
        session.nativeIdentity?.provider !== 'codex' || !session.nativeSessionId ||
        !session.startedAt || session.lifecycle !== 'running') return;
    const watcher = new CodexTurnWatcher({
      home: session.nativeIdentity.home, cwd, sessionId: session.nativeSessionId,
      launchedAt: Date.parse(session.startedAt),
      onTurn: (turn) => {
        const current = this.sessions.get(session.id);
        if (!current || current.lifecycle !== 'running' || current.tab?.closedAt) return;
        this.emit('nativeTurn', { sessionId: session.id, workspaceId: session.workspaceId,
          provider: 'codex', ...turn });
      },
    });
    this.nativeTurnWatchers.set(session.id, watcher);
    watcher.start();
  }

  private claimNative(key: string, id: RuntimeSessionId): void {
    const existing = this.nativeClaims.get(key);
    if (existing !== undefined && existing !== id &&
        ACTIVE.has(this.sessions.get(existing)?.lifecycle ?? 'exited')) {
      throw new AgencyRuntimeError('conflict', 'Native conversation already has an active controller');
    }
    this.nativeClaims.set(key, id);
  }

  private releaseNative(id: RuntimeSessionId): void {
    for (const [key, owner] of this.nativeClaims) {
      if (owner === id) this.nativeClaims.delete(key);
    }
  }

  private async fail(id: RuntimeSessionId, reason: unknown): Promise<never> {
    await this.finish(id, null, 'failed');
    const failed = this.sessions.get(id);
    if (failed) { const next = { ...failed, recovery: { status: 'failed' as const, message: reason instanceof Error ? reason.message : String(reason) } }; this.sessions.set(id, next); await this.publish(next); }
    if (reason instanceof AgencyRuntimeError) throw reason;
    if (reason instanceof TerminalOpenError && reason.code === 'too-many-terminals') {
      throw new AgencyRuntimeError('conflict', reason.detail ?? `Active process limit reached (${MAX_ACTIVE_SESSIONS})`);
    }
    throw new AgencyRuntimeError('internal-error', reason instanceof Error ? reason.message : String(reason));
  }

  private async persist(): Promise<void> {
    await this.store.save([...this.sessions.values()]);
  }

  private async publish(session: AgencyRuntimeSession): Promise<void> {
    await this.persist();
    session = this.sessions.get(session.id) ?? session;
    this.emit('changed', session);
    this.emit('activity', {
      sessionId: session.id,
      workspaceId: session.workspaceId,
      lifecycle: session.lifecycle,
      activity: session.activity,
    });
  }

  private assertReady(): void {
    if (!this.initialized) throw new Error('Agency runtime must be initialized first');
  }
}
