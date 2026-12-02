import { useEffect, useMemo, useState } from 'react';
import type {
  AgencyCliProfile,
  AgencyProject,
  AgencyRuntimeSession,
  AgencyWorkspace,
  TerminalDescriptor,
  WorkspaceId,
} from '@anvilary/workbench-shared';
import { t, type MessageKey } from '../../i18n/index.js';

const SESSION_FILTER_LABELS: Record<'all' | 'running' | 'detached' | 'exited', MessageKey> = {
  all: 'sessions.manager.filter.all',
  running: 'sessions.manager.filter.running',
  detached: 'sessions.manager.filter.detached',
  exited: 'sessions.manager.filter.exited',
};

const SESSION_LIFECYCLE_LABELS: Record<AgencyRuntimeSession['lifecycle'], MessageKey> = {
  starting: 'sessions.manager.lifecycle.starting',
  running: 'sessions.manager.lifecycle.running',
  stopping: 'sessions.manager.lifecycle.stopping',
  exited: 'sessions.manager.lifecycle.exited',
  failed: 'sessions.manager.lifecycle.failed',
};

export interface SessionManagerViewProps {
  projects: readonly AgencyProject[];
  workspaces: readonly AgencyWorkspace[];
  sessions: readonly AgencyRuntimeSession[];
  profiles: readonly AgencyCliProfile[];
  terminalsById: Readonly<Record<string, TerminalDescriptor>>;
  online: boolean;
  onFocusTab: (workspaceId: WorkspaceId, tabId: string) => Promise<void> | void;
  onReopenSession: (session: AgencyRuntimeSession) => Promise<void>;
  onTerminateSession: (session: AgencyRuntimeSession) => Promise<void>;
  onRecoverSession: (session: AgencyRuntimeSession) => Promise<void>;
  onViewHistory: (session: AgencyRuntimeSession) => Promise<void>;
}

const ACTIVE_LIFECYCLES = new Set(['starting', 'running', 'stopping']);

function isLiveLifecycle(lifecycle: AgencyRuntimeSession['lifecycle']): boolean {
  return ACTIVE_LIFECYCLES.has(lifecycle);
}

function sessionDisplayName(session: AgencyRuntimeSession, profiles: readonly AgencyCliProfile[]): string {
  if (session.tab?.name) return session.tab.name;
  if (session.kind === 'terminal') {
    return t('agency.tabs.terminalNamed', { number: session.tab?.terminalNumber ?? 1 });
  }
  return profiles.find((p) => p.id === session.profileId)?.label ?? session.profileId;
}

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return '—';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '—';
  try {
    return new Date(parsed).toLocaleString();
  } catch {
    return iso;
  }
}

export function SessionManagerView({
  projects,
  workspaces,
  sessions,
  profiles,
  terminalsById,
  online,
  onFocusTab,
  onReopenSession,
  onTerminateSession,
  onRecoverSession,
  onViewHistory,
}: SessionManagerViewProps): JSX.Element {
  const [statusFilter, setStatusFilter] = useState<'all' | 'running' | 'detached' | 'exited'>('all');
  const [workspaceFilter, setWorkspaceFilter] = useState<string>('all');
  const [search, setSearch] = useState('');
  const [confirmTerminate, setConfirmTerminate] = useState<AgencyRuntimeSession | null>(null);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const currentSessions = useMemo(
    () => sessions.filter((s) => s.tab?.current !== false),
    [sessions],
  );

  // Dismiss stale terminate confirmation if the session exited or was replaced by another session on the same tab.
  useEffect(() => {
    if (!confirmTerminate) return;
    const stillActive = currentSessions.some(
      (s) => s.id === confirmTerminate.id && isLiveLifecycle(s.lifecycle),
    );
    if (!stillActive) {
      setConfirmTerminate(null);
    }
  }, [confirmTerminate, currentSessions]);

  const counts = useMemo(() => {
    let running = 0;
    let attached = 0;
    let detached = 0;
    let exited = 0;
    for (const s of currentSessions) {
      if (isLiveLifecycle(s.lifecycle)) {
        running += 1;
        if (s.tab?.closedAt) detached += 1;
        else attached += 1;
      } else {
        exited += 1;
      }
    }
    return { total: currentSessions.length, running, attached, detached, exited };
  }, [currentSessions]);

  const workspaceMap = useMemo(
    () => new Map(workspaces.map((w) => [w.id, w])),
    [workspaces],
  );
  const projectMap = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects],
  );

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return currentSessions.filter((s) => {
      const live = isLiveLifecycle(s.lifecycle);
      const isDetached = Boolean(s.tab?.closedAt);
      if (statusFilter === 'running' && !live) return false;
      if (statusFilter === 'detached' && !(live && isDetached)) return false;
      if (statusFilter === 'exited' && live) return false;
      if (workspaceFilter !== 'all' && s.workspaceId !== workspaceFilter) return false;
      if (!q) return true;
      const ws = workspaceMap.get(s.workspaceId);
      const name = sessionDisplayName(s, profiles).toLowerCase();
      const wsName = (ws?.name ?? '').toLowerCase();
      const profile = (s.profileId ?? '').toLowerCase();
      const term = s.terminalId ? terminalsById[s.terminalId] : undefined;
      const pidText = term?.pid ? String(term.pid) : '';
      return (
        name.includes(q) ||
        wsName.includes(q) ||
        profile.includes(q) ||
        pidText.includes(q) ||
        s.lifecycle.includes(q)
      );
    });
  }, [currentSessions, statusFilter, workspaceFilter, search, workspaceMap, profiles, terminalsById]);

  const groupedByWorkspace = useMemo(() => {
    const map = new Map<WorkspaceId, AgencyRuntimeSession[]>();
    for (const s of filteredSessions) {
      const list = map.get(s.workspaceId);
      if (list) list.push(s);
      else map.set(s.workspaceId, [s]);
    }
    return [...map.entries()].map(([workspaceId, list]) => ({
      workspaceId,
      workspace: workspaceMap.get(workspaceId),
      sessions: [...list].sort((a, b) => {
        const aLive = isLiveLifecycle(a.lifecycle) ? 0 : 1;
        const bLive = isLiveLifecycle(b.lifecycle) ? 0 : 1;
        if (aLive !== bLive) return aLive - bLive;
        return b.updatedAt.localeCompare(a.updatedAt);
      }),
    }));
  }, [filteredSessions, workspaceMap]);

  const runAction = async (sessionId: string, fn: () => Promise<void>) => {
    setActionError(null);
    setBusySessionId(sessionId);
    try {
      await fn();
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusySessionId(null);
    }
  };

  return (
    <section className="wb-session-manager" aria-labelledby="wb-session-manager-title" data-session-manager>
      <header className="wb-sm-header">
        <div>
          <h1 id="wb-session-manager-title">{t('sessions.manager.title')}</h1>
          <p className="agency-muted">{t('sessions.manager.subtitle')}</p>
        </div>
        <div className="wb-sm-summary" role="status">
          <span className="wb-sm-stat" data-sm-running-count>{t('sessions.manager.countRunning', { count: counts.running })}</span>
          <span className="wb-sm-stat" data-sm-attached-count>{t('sessions.manager.countAttached', { count: counts.attached })}</span>
          <span className={`wb-sm-stat${counts.detached > 0 ? ' is-warning' : ''}`} data-sm-detached-count>
            {t('sessions.manager.countDetached', { count: counts.detached })}
          </span>
          <span className="wb-sm-stat" data-sm-exited-count>{t('sessions.manager.countExited', { count: counts.exited })}</span>
        </div>
      </header>

      <div className="wb-sm-controls">
        <div className="wb-sm-filter-tabs" role="tablist" aria-label={t('sessions.manager.filterLabel')}>
          {(['all', 'running', 'detached', 'exited'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              role="tab"
              aria-selected={statusFilter === mode}
              data-sm-filter={mode}
              className={`agency-secondary-button${statusFilter === mode ? ' agency-text-button selected' : ''}`}
              onClick={() => setStatusFilter(mode)}
            >
              {t(SESSION_FILTER_LABELS[mode])}
            </button>
          ))}
        </div>

        <select
          className="wb-sm-workspace-select"
          aria-label={t('sessions.manager.workspaceFilter')}
          value={workspaceFilter}
          onChange={(e) => setWorkspaceFilter(e.target.value)}
        >
          <option value="all">{t('sessions.manager.allWorkspaces')}</option>
          {workspaces.filter((ws) => ws.status === 'active').map((ws) => (
            <option key={ws.id} value={ws.id}>{ws.name}</option>
          ))}
        </select>

        <input
          type="search"
          className="wb-sm-search"
          placeholder={t('sessions.manager.searchPlaceholder')}
          aria-label={t('sessions.manager.searchPlaceholder')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      {actionError && (
        <div className="agency-error-bar" role="alert">
          {actionError}
          <button type="button" onClick={() => setActionError(null)} aria-label={t('agency.ui.dismissError')}>×</button>
        </div>
      )}

      {groupedByWorkspace.length === 0 ? (
        <div className="agency-empty-state">{t('sessions.manager.empty')}</div>
      ) : (
        <div className="wb-sm-groups">
          {groupedByWorkspace.map(({ workspaceId, workspace, sessions: wsSessions }) => {
            const project = workspace ? projectMap.get(workspace.projectId) : undefined;
            return (
              <section key={workspaceId} className="wb-sm-workspace-group" data-sm-workspace={workspaceId}>
                <header className="wb-sm-group-header">
                  <strong>{workspace?.name ?? workspaceId}</strong>
                  {project && <span className="agency-muted"> · {project.name}</span>}
                  {workspace?.cwd && <span className="wb-sm-cwd">{workspace.cwd}</span>}
                </header>

                <div className="wb-sm-rows">
                  {wsSessions.map((session) => {
                    const live = isLiveLifecycle(session.lifecycle);
                    const detached = Boolean(session.tab?.closedAt);
                    const term = session.terminalId ? terminalsById[session.terminalId] : undefined;
                    const pid = live && term?.pid ? term.pid : null;
                    const busy = busySessionId === session.id;
                    const agentLabel = session.kind === 'agent'
                      ? (profiles.find((p) => p.id === session.profileId)?.label ?? session.profileId)
                      : t('sessions.manager.shellKind');
                    const lifecycleText = live && term && !term.alive && session.lifecycle === 'running'
                      ? t('sessions.manager.unconfirmed')
                      : session.lifecycle === 'exited' && session.exitCode !== null
                        ? `${t('sessions.manager.lifecycle.exited')} (${session.exitCode})`
                        : t(SESSION_LIFECYCLE_LABELS[session.lifecycle]);
                    const trustworthyActivity = live && session.activity !== 'offline' ? session.activity : null;

                    return (
                      <article
                        key={session.id}
                        className={`wb-sm-row${detached && live ? ' is-detached' : ''}`}
                        data-sm-session-id={session.id}
                        data-sm-tab-id={session.tab?.id}
                      >
                        <div className="wb-sm-main">
                          <div className="wb-sm-title-line">
                            <span className="wb-sm-name">{sessionDisplayName(session, profiles)}</span>
                            <span className="wb-sm-badge wb-sm-type-badge">{agentLabel}</span>
                            <span className={`wb-sm-badge ${detached ? 'wb-sm-detached-badge' : 'wb-sm-attached-badge'}`}>
                              {detached ? t('sessions.manager.state.detached') : t('sessions.manager.state.attached')}
                            </span>
                            <span className={`wb-sm-badge wb-sm-lifecycle-badge is-${session.lifecycle}`}>
                              {lifecycleText}
                            </span>
                          </div>
                          <div className="wb-sm-meta-line">
                            <span>{t('sessions.manager.startedAt')}: {formatTimestamp(session.startedAt)}</span>
                            <span>{t('sessions.manager.pidLabel')}: {pid !== null ? String(pid) : t('sessions.manager.pidUnavailable')}</span>
                            {trustworthyActivity && (
                              <span>{t('sessions.manager.activityLabel')}: {trustworthyActivity}</span>
                            )}
                            <span>{t('sessions.manager.updatedLabel')}: {formatTimestamp(session.updatedAt)}</span>
                          </div>
                        </div>

                        <div className="wb-sm-actions">
                          {live && !detached && session.tab && (
                            <button
                              type="button"
                              className="agency-secondary-button"
                              data-session-focus={session.id}
                              disabled={!online || busy}
                              onClick={() => void runAction(session.id, async () => {
                                await onFocusTab(session.workspaceId, session.tab!.id);
                              })}
                            >
                              {t('sessions.manager.action.openTab')}
                            </button>
                          )}

                          {live && detached && session.tab && (
                            <button
                              type="button"
                              className="agency-primary-button"
                              data-session-reopen={session.id}
                              disabled={!online || busy}
                              onClick={() => void runAction(session.id, () => onReopenSession(session))}
                            >
                              {t('sessions.manager.action.reopenExisting')}
                            </button>
                          )}

                          {live && session.tab && (
                            <button
                              type="button"
                              className="agency-secondary-button agency-text-danger"
                              data-session-terminate={session.id}
                              disabled={!online || busy}
                              onClick={() => setConfirmTerminate(session)}
                            >
                              {t('agency.tabs.terminateSession')}
                            </button>
                          )}

                          {!live && session.tab && (
                            <>
                              <button
                                type="button"
                                className="agency-secondary-button"
                                data-session-history={session.id}
                                disabled={!online || busy}
                                onClick={() => void runAction(session.id, () => onViewHistory(session))}
                              >
                                {t('sessions.manager.action.viewHistory')}
                              </button>
                              <button
                                type="button"
                                className="agency-secondary-button"
                                data-session-recover={session.id}
                                title={t('sessions.manager.action.recoverHint')}
                                disabled={!online || busy}
                                onClick={() => void runAction(session.id, () => onRecoverSession(session))}
                              >
                                {session.kind === 'agent'
                                  ? t('sessions.manager.action.recoverAgent')
                                  : t('sessions.manager.action.startReplacement')}
                              </button>
                            </>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {confirmTerminate && (
        <div className="agency-modal-backdrop">
          <div className="agency-dialog" role="dialog" aria-modal="true" aria-labelledby="wb-sm-term-title" data-sm-confirm-terminate>
            <h2 id="wb-sm-term-title">{t('sessions.manager.confirmTerminateTitle')}</h2>
            <p>
              {t('sessions.manager.confirmTerminateMessage', {
                name: sessionDisplayName(confirmTerminate, profiles),
              })}
            </p>
            <div className="agency-dialog-actions">
              <button
                type="button"
                className="agency-secondary-button"
                data-sm-terminate-cancel
                onClick={() => setConfirmTerminate(null)}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="agency-secondary-button agency-text-danger"
                data-sm-terminate-confirm
                disabled={!online || busySessionId === confirmTerminate.id}
                onClick={() => {
                  const target = confirmTerminate;
                  setConfirmTerminate(null);
                  void runAction(target.id, () => onTerminateSession(target));
                }}
              >
                {t('sessions.manager.confirmTerminateAction')}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
