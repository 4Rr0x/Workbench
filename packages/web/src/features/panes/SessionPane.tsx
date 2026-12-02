import { useEffect, useState } from 'react';
import type { AgencyCliProfile, AgencyRuntimeSession } from '@anvilary/workbench-shared';
import type { AgentConnection } from '../../connection/connection.js';
import { TerminalView } from '../terminals/TerminalView.js';
import { canLaunchAgent } from '../workspaces/workspace-model.js';
import { t } from '../../i18n/index.js';
import type { useWorkbenchStore } from '../workspaces/useWorkbenchStore.js';
import { useTerminalWarm } from '../terminals/terminal-warm-set.js';

interface Props {
  session: AgencyRuntimeSession;
  active: boolean;
  focusTerminal: boolean;
  connection: AgentConnection;
  online: boolean;
  request: ReturnType<typeof useWorkbenchStore>['request'];
  report: (error: string) => void;
  onDisplayed: (tabId: string, ready: boolean) => void;
  profile?: AgencyCliProfile;
  busy?: boolean;
  onConfigure?: (profile: AgencyCliProfile) => void;
  onStartAgain?: (session: AgencyRuntimeSession) => void;
}

export function SessionPane({
  session,
  active,
  focusTerminal,
  connection,
  online,
  request,
  report,
  onDisplayed,
  profile,
  busy,
  onConfigure,
  onStartAgain,
}: Props): JSX.Element {
  const [rendered, setRendered] = useState(false);
  const [resuming, setResuming] = useState(false);

  const live = ['starting', 'running', 'stopping'].includes(session.lifecycle);

  /*
    Conjunto caliente acotado (WB-05): la pty vive siempre en el servidor, pero el
    xterm solo se monta para las terminales a la vista y las ultimas que se vieron.
    Las demas desmontan su instancia y vuelven con el replay al mostrarse de nuevo.
  */
  const warm = useTerminalWarm(live && session.terminalId ? session.terminalId : null, active);

  useEffect(() => {
    if (!session.tab) return;
    const id = session.tab.id;
    let frame = 0;
    const check = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() =>
        onDisplayed(id, active && online && !document.hidden && (!live || rendered)),
      );
    };
    check();
    document.addEventListener('visibilitychange', check);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', check);
      onDisplayed(id, false);
    };
  }, [active, online, live, rendered, session.tab?.id, onDisplayed]);

  async function resume() {
    if (resuming || !session.tab) return;
    setResuming(true);
    try {
      await request({
        type: 'agency.tab.action',
        workspaceId: session.workspaceId,
        tabId: session.tab.id,
        action: 'resume',
      });
    } catch (reason) {
      report(String(reason));
    } finally {
      setResuming(false);
    }
  }

  const shellRestartedTitle =
    session.kind === 'terminal' && session.recovery?.status === 'resumed'
      ? t('agency.tabs.shellRestarted')
      : undefined;

  return (
    <div
      className="wb-session-pane"
      hidden={!active}
      role="tabpanel"
      id={'pane-' + session.tab?.id}
      aria-labelledby={'tab-' + session.tab?.id}
      title={shellRestartedTitle}
    >
      <div className="agency-agent-body">
        {live && session.terminalId ? (
          <div className="agency-xterm-host">
            {!warm ? (
              // La caja la pone el host, no la vista: al remontar, el primer fit tiene
              // que medir el tamano real y no caer al 80x24 de emergencia.
              <div className="agency-xterm-dormant" data-terminal-dormant={session.terminalId} style={{ width: '100%', height: '100%' }} />
            ) : (
            <TerminalView
              key={session.terminalId}
              terminalId={session.terminalId}
              connection={connection}
              theme={typeof document !== 'undefined' && document.documentElement.dataset['terminalTheme'] === 'light' ? 'light' : 'dark'}
              active={active}
              paneFocused={focusTerminal}
              autoFocus={focusTerminal}
              onTerminalInstance={(instance) => {
                if (instance) instance.onRender(() => setRendered(true));
                else setRendered(false);
              }}
            />
            )}
          </div>
        ) : (
          <div className="agency-shell-placeholder">
            <p>
              {session.lifecycle === 'starting'
                ? t('agency.ui.starting')
                : session.exitCode === null
                  ? t('agency.ui.previousAgentExited')
                  : t('agency.ui.previousAgentExitedCode', { code: session.exitCode })}
            </p>
            {session.recovery?.message && <p role="status">{session.recovery.message}</p>}
            <p>{t('agency.tabs.historyKept')}</p>
            {(session.kind === 'terminal' || session.nativeSessionId) && (
              <button
                type="button"
                className="agency-secondary-button"
                disabled={!online || resuming || live}
                onClick={() => void resume()}
              >
                {session.kind === 'terminal' ? t('agency.tabs.restartShell') : t('agency.ui.resumeNative')}
              </button>
            )}
            {session.kind === 'agent' && !session.nativeSessionId && (session.lifecycle === 'failed' || session.lifecycle === 'exited') && session.tab && (
              <div className="agency-dialog-actions">
                {onStartAgain && (
                  <button
                    type="button"
                    className="agency-secondary-button"
                    disabled={!online || busy || !canLaunchAgent(profile)}
                    onClick={() => onStartAgain(session)}
                  >
                    {t('agency.tabs.startAgain')}
                  </button>
                )}
                {onConfigure && profile && !(connection.isRemoteClient ? connection.isRemoteClient() : false) && (
                  <button
                    type="button"
                    className="agency-secondary-button"
                    disabled={!online}
                    onClick={() => onConfigure(profile)}
                  >
                    {t('agency.profile.configure')}
                  </button>
                )}
                <button
                  type="button"
                  className="agency-secondary-button"
                  disabled={!online}
                  onClick={() =>
                    void request({
                      type: 'agency.tab.action',
                      workspaceId: session.workspaceId,
                      tabId: session.tab!.id,
                      action: 'close',
                    })
                  }
                >
                  {t('agency.tabs.closeSession')}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

    </div>
  );
}
