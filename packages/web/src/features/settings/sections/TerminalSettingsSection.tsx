import type { ConsoleShellId, TerminalClosePolicy } from '@anvilary/workbench-shared';
import { TERMINAL_CLOSE_POLICIES } from '@anvilary/workbench-shared/shortcuts';
import { useState } from 'react';
import {
  setTerminalCtrlAPassthrough,
  setTerminalTabShortcutPassthrough,
  terminalCtrlAPassthrough,
  terminalTabShortcutPassthrough,
} from '../../terminals/terminal-shortcut-preference.js';
import { t, type MessageKey } from '../../../i18n/index.js';
import type { AppSettingsApi } from '../useAppSettings.js';
import { CollapsibleSubsection } from '../CollapsibleSubsection.js';

export interface TerminalSettingsSectionProps {
  status: AppSettingsApi['status'];
  shellChoices: readonly { id: ConsoleShellId; label: string }[];
  shownShell: ConsoleShellId;
  serverEditable: boolean;
  remoteClient: boolean;
  highlightedCardId: string | null;
  expandSignal?: number;
  onSelectShell: (shellId: ConsoleShellId) => void;
  onSelectClosePolicy?: (policy: TerminalClosePolicy) => void;
}

const CLOSE_POLICY_LABELS: Record<TerminalClosePolicy, MessageKey> = {
  ask: 'settings.terminal.closePolicyAsk',
  keep: 'settings.terminal.closePolicyKeep',
  terminate: 'settings.terminal.closePolicyTerminate',
};

export function TerminalSettingsSection({
  status,
  shellChoices,
  shownShell,
  serverEditable,
  remoteClient,
  highlightedCardId,
  expandSignal,
  onSelectShell,
  onSelectClosePolicy,
}: TerminalSettingsSectionProps): JSX.Element {
  const [passthrough, setPassthrough] = useState(terminalCtrlAPassthrough);
  const [tabShortcutPassthrough, setTabShortcutPassthrough] = useState(terminalTabShortcutPassthrough);
  const closePolicy: TerminalClosePolicy = status?.terminalClosePolicy ?? 'ask';
  return (
    <div className="wb-settings-groups">
      <CollapsibleSubsection
        id="setting-card-terminal-close-policy"
        title={t('settings.terminal.closePolicy')}
        highlighted={highlightedCardId === 'setting-card-terminal-close-policy'}
        forceExpanded={highlightedCardId === 'setting-card-terminal-close-policy'}
        expandSignal={expandSignal}
      >
        <div className="wb-settings-choices" role="radiogroup" aria-label={t('settings.terminal.closePolicy')}>
          {TERMINAL_CLOSE_POLICIES.map((policy) => (
            <label key={policy} className="wb-settings-choice">
              <input
                type="radio"
                name="terminal-close-policy"
                value={policy}
                checked={closePolicy === policy}
                disabled={!serverEditable || !onSelectClosePolicy}
                onChange={() => onSelectClosePolicy?.(policy)}
              />
              <span className="wb-settings-choice-label">{t(CLOSE_POLICY_LABELS[policy] ?? 'settings.terminal.closePolicyAsk')}</span>
            </label>
          ))}
        </div>
        <p className="wb-settings-hint">{t('settings.terminal.closePolicyHint')}</p>
        {remoteClient && (
          <p className="wb-settings-hint wb-settings-warning">{t('settings.hostOnly')}</p>
        )}
      </CollapsibleSubsection>
      <CollapsibleSubsection
        id="setting-card-terminal-shortcuts"
        title={t('settings.terminal.ctrlA')}
        highlighted={highlightedCardId === 'setting-card-terminal-shortcuts'}
        forceExpanded={highlightedCardId === 'setting-card-terminal-shortcuts'}
        expandSignal={expandSignal}
      >
        <div className="wb-settings-choices" role="radiogroup" aria-label={t('settings.terminal.ctrlA')}>
          {[false, true].map(send => (
            <label key={String(send)} className="wb-settings-choice">
              <input type="radio" name="terminal-ctrl-a" checked={passthrough === send} onChange={() => {
                setTerminalCtrlAPassthrough(send);
                setPassthrough(send);
              }} />
              <span className="wb-settings-choice-label">
                {t(send ? 'settings.terminal.ctrlASend' : 'settings.terminal.ctrlASelect')}
              </span>
            </label>
          ))}
        </div>
      </CollapsibleSubsection>
      <CollapsibleSubsection
        id="setting-card-terminal-tab-shortcuts"
        title={t('settings.terminal.tabShortcuts')}
        highlighted={highlightedCardId === 'setting-card-terminal-tab-shortcuts'}
        forceExpanded={highlightedCardId === 'setting-card-terminal-tab-shortcuts'}
        expandSignal={expandSignal}
      >
        <div className="wb-settings-choices" role="radiogroup" aria-label={t('settings.terminal.tabShortcuts')}>
          {[false, true].map(send => (
            <label key={String(send)} className="wb-settings-choice">
              <input type="radio" name="terminal-tab-shortcuts" checked={tabShortcutPassthrough === send} onChange={() => {
                setTerminalTabShortcutPassthrough(send);
                setTabShortcutPassthrough(send);
              }} />
              <span className="wb-settings-choice-label">
                {t(send ? 'settings.terminal.tabShortcutsSend' : 'settings.terminal.tabShortcutsApp')}
              </span>
            </label>
          ))}
        </div>
        <p className="wb-settings-hint">{t('settings.terminal.tabShortcutsHint')}</p>
      </CollapsibleSubsection>
      <CollapsibleSubsection
        id="setting-card-console"
        title={t('settings.section.console')}
        highlighted={highlightedCardId === 'setting-card-console'}
        forceExpanded={highlightedCardId === 'setting-card-console'}
        expandSignal={expandSignal}
      >
        {status === null ? (
          <p className="wb-settings-hint">{t('settings.oldServer')}</p>
        ) : status.consoleShells.length === 0 ? (
          <p className="wb-settings-hint">{t('console.noShell')}</p>
        ) : (
          <>
            <div
              className="wb-settings-choices"
              role="radiogroup"
              aria-label={t('settings.section.console')}
            >
              {shellChoices.map((choice) => (
                <label key={choice.id} className="wb-settings-choice">
                  <input
                    type="radio"
                    name="console-shell"
                    checked={shownShell === choice.id}
                    disabled={!serverEditable}
                    onChange={() => onSelectShell(choice.id)}
                  />
                  <span className="wb-settings-choice-label">{choice.label}</span>
                </label>
              ))}
            </div>
            <p className="wb-settings-hint">{t('settings.console.hint')}</p>
            {remoteClient && (
              <p className="wb-settings-hint wb-settings-warning">{t('settings.hostOnly')}</p>
            )}
          </>
        )}
      </CollapsibleSubsection>
    </div>
  );
}
