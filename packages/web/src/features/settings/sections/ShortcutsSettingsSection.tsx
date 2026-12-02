import { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentInfo } from '@anvilary/workbench-shared';
import {
  findShortcutConflicts,
  formatShortcutBinding,
  isBrowserReservedShortcut,
  isTerminalCtrlACompatActive,
  keyboardEventToBinding,
  resolveShortcutBindings,
  SHORTCUT_ACTIONS,
  SHORTCUT_CATEGORIES,
  shortcutBindingsEqual,
  TERMINAL_CTRL_A_COMPAT_BINDING,
  validateShortcutBinding,
  type ShortcutActionId,
  type ShortcutBinding,
  type ShortcutCategory,
  type ShortcutOverrides,
} from '@anvilary/workbench-shared/shortcuts';
import { AGENT_UI, composerShortcuts } from '../../agents/agent-ui.js';
import {
  setTerminalCtrlAPassthrough,
  subscribeTerminalShortcutPrefs,
  terminalCtrlAPassthrough,
} from '../../terminals/terminal-shortcut-preference.js';
import { t, type MessageKey } from '../../../i18n/index.js';
import { tRich } from '../../../i18n/rich.js';
import {
  SHORTCUT_ACTION_LABEL_KEYS,
  SHORTCUT_CATEGORY_LABEL_KEYS,
  SHORTCUT_CONTEXT_LABEL_KEYS,
} from '../shortcut-registry.js';
import type { AppSettingsApi } from '../useAppSettings.js';

export interface ShortcutsSettingsSectionProps {
  status: AppSettingsApi['status'];
  serverEditable: boolean;
  remoteClient: boolean;
  agents: readonly AgentInfo[];
  highlightedCardId: string | null;
  onUpdateShortcuts: (shortcuts: ShortcutOverrides) => Promise<unknown> | unknown;
}

const VALIDATION_ERROR_KEYS: Record<string, MessageKey> = {
  'modifier-only': 'shortcuts.validation.modifierOnly',
  'missing-modifier': 'shortcuts.validation.missingModifier',
  'altgr-hazard': 'shortcuts.validation.altGrHazard',
  'reserved-interrupt': 'shortcuts.validation.reservedInterrupt',
  'reserved-os': 'shortcuts.validation.reservedOs',
  'invalid-key': 'shortcuts.validation.invalidKey',
};

function overridesFromResolved(
  resolved: Record<ShortcutActionId, ShortcutBinding | null>,
  isMac: boolean,
): ShortcutOverrides {
  const next: ShortcutOverrides = {};
  for (const def of SHORTCUT_ACTIONS) {
    const val = resolved[def.id] ?? null;
    if (!shortcutBindingsEqual(val, def.defaultBinding, isMac)) {
      next[def.id] = val;
    }
  }
  return next;
}

export function ShortcutsSettingsSection({
  status,
  serverEditable,
  remoteClient,
  agents,
  highlightedCardId,
  onUpdateShortcuts,
}: ShortcutsSettingsSectionProps): JSX.Element {
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
  const currentOverrides = status?.shortcuts ?? {};
  const resolved = useMemo(() => resolveShortcutBindings(currentOverrides), [currentOverrides]);

  const [categoryFilter, setCategoryFilter] = useState<'all' | ShortcutCategory>('all');
  const [filterText, setFilterText] = useState('');
  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [browserWarning, setBrowserWarning] = useState<string | null>(null);
  const [pendingConflict, setPendingConflict] = useState<{
    actionId: ShortcutActionId;
    candidate: ShortcutBinding | null;
    conflictIds: ShortcutActionId[];
  } | null>(null);
  const [confirmResetAll, setConfirmResetAll] = useState(false);
  const [showCliReference, setShowCliReference] = useState(false);
  const [ctrlAPassthrough, setCtrlAPassthrough] = useState(terminalCtrlAPassthrough);
  const recorderRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setCtrlAPassthrough(terminalCtrlAPassthrough());
    return subscribeTerminalShortcutPrefs(() => setCtrlAPassthrough(terminalCtrlAPassthrough()));
  }, []);

  const visibleActions = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return SHORTCUT_ACTIONS.filter((action) => {
      if (categoryFilter !== 'all' && action.category !== categoryFilter) return false;
      if (!q) return true;
      const label = t(SHORTCUT_ACTION_LABEL_KEYS[action.id]).toLowerCase();
      const cat = t(SHORTCUT_CATEGORY_LABEL_KEYS[action.category]).toLowerCase();
      const bindingStr = formatShortcutBinding(resolved[action.id], isMac).toLowerCase();
      return (
        label.includes(q) ||
        cat.includes(q) ||
        bindingStr.includes(q) ||
        action.id.toLowerCase().includes(q) ||
        action.context.toLowerCase().includes(q)
      );
    });
  }, [categoryFilter, filterText, resolved, isMac]);

  const applyBinding = async (
    actionId: ShortcutActionId,
    candidate: ShortcutBinding | null,
    replaceConflictIds: readonly ShortcutActionId[] = [],
  ) => {
    const nextResolved = { ...resolved };
    for (const conflictId of replaceConflictIds) {
      if (
        conflictId === 'terminal.selectAll' &&
        isTerminalCtrlACompatActive(currentOverrides, ctrlAPassthrough) &&
        candidate &&
        shortcutBindingsEqual(candidate, TERMINAL_CTRL_A_COMPAT_BINDING, isMac) &&
        !shortcutBindingsEqual(candidate, resolved['terminal.selectAll'], isMac)
      ) {
        // Transfer the compatibility Ctrl+A alias cleanly without erasing Ctrl+Shift+A.
        setTerminalCtrlAPassthrough(true);
      } else {
        nextResolved[conflictId] = null;
      }
    }
    nextResolved[actionId] = candidate;
    const nextOverrides = overridesFromResolved(nextResolved, isMac);
    setPendingConflict(null);
    setRecordingId(null);
    setValidationError(null);
    if (candidate && isBrowserReservedShortcut(candidate, isMac)) {
      setBrowserWarning(
        t('shortcuts.warning.browserReserved', {
          binding: formatShortcutBinding(candidate, isMac),
        }),
      );
    } else {
      setBrowserWarning(null);
    }
    await onUpdateShortcuts(nextOverrides);
  };

  const proposeBinding = (actionId: ShortcutActionId, candidate: ShortcutBinding | null) => {
    if (candidate !== null) {
      const check = validateShortcutBinding(candidate, isMac);
      if (!check.valid) {
        const key = (check.reason && VALIDATION_ERROR_KEYS[check.reason]) ?? 'shortcuts.validation.invalidKey';
        setValidationError(t(key));
        return;
      }
      const conflicts = findShortcutConflicts(actionId, candidate, resolved, isMac, {
        overrides: currentOverrides,
        ctrlAPassthrough,
      });
      if (conflicts.length > 0) {
        setRecordingId(null);
        setValidationError(null);
        setPendingConflict({ actionId, candidate, conflictIds: conflicts });
        return;
      }
    }
    void applyBinding(actionId, candidate);
  };

  useEffect(() => {
    if (!recordingId) return;
    recorderRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        setRecordingId(null);
        setValidationError(null);
        return;
      }
      const candidate = keyboardEventToBinding(event, isMac);
      if (!candidate) return;
      proposeBinding(recordingId, candidate);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  });

  const hasAnyOverride = Object.keys(currentOverrides).length > 0;
  const availableAgent = agents.find((a) => a.available) ?? agents[0] ?? null;

  return (
    <div className="wb-settings-groups wb-shortcuts-editor">
      <div className="wb-shortcuts-toolbar">
        <input
          type="search"
          className="wb-shortcuts-filter"
          placeholder={t('shortcuts.editor.filterPlaceholder')}
          aria-label={t('shortcuts.editor.filterPlaceholder')}
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
        />
        <button
          type="button"
          className="agency-secondary-button"
          data-shortcuts-reset-all
          disabled={!serverEditable || !hasAnyOverride}
          onClick={() => setConfirmResetAll(true)}
        >
          {t('shortcuts.editor.resetAll')}
        </button>
      </div>

      <div className="wb-shortcuts-categories" role="tablist" aria-label={t('settings.category.shortcuts')}>
        <button
          type="button"
          role="tab"
          aria-selected={categoryFilter === 'all'}
          className={`wb-shortcuts-cat-tab${categoryFilter === 'all' ? ' active' : ''}`}
          onClick={() => setCategoryFilter('all')}
        >
          {t('shortcuts.category.all')}
        </button>
        {SHORTCUT_CATEGORIES.map((cat) => (
          <button
            key={cat}
            type="button"
            role="tab"
            aria-selected={categoryFilter === cat}
            className={`wb-shortcuts-cat-tab${categoryFilter === cat ? ' active' : ''}`}
            onClick={() => setCategoryFilter(cat)}
          >
            {t(SHORTCUT_CATEGORY_LABEL_KEYS[cat])}
          </button>
        ))}
      </div>

      {remoteClient && (
        <p className="wb-settings-hint wb-settings-warning">{t('settings.hostOnly')}</p>
      )}
      {status === null && (
        <p className="wb-settings-hint">{t('settings.oldServer')}</p>
      )}
      <p className="wb-settings-hint">{t('shortcuts.editor.nativeCliNote')}</p>

      {validationError && (
        <div className="wb-settings-hint wb-settings-warning" role="alert" data-shortcut-validation-error>
          {validationError}
        </div>
      )}
      {browserWarning && (
        <div className="wb-settings-hint" role="status" data-shortcut-browser-warning>
          {browserWarning}
        </div>
      )}

      {confirmResetAll && (
        <div className="wb-shortcut-confirm-banner" role="alertdialog" aria-label={t('shortcuts.editor.resetAllConfirmTitle')}>
          <p>{t('shortcuts.editor.resetAllConfirmMessage')}</p>
          <div className="wb-shortcut-confirm-actions">
            <button type="button" className="agency-secondary-button" onClick={() => setConfirmResetAll(false)}>
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="agency-primary-button"
              data-shortcuts-reset-all-confirm
              onClick={() => {
                setConfirmResetAll(false);
                setPendingConflict(null);
                setValidationError(null);
                void onUpdateShortcuts({});
              }}
            >
              {t('shortcuts.editor.resetAllConfirmAction')}
            </button>
          </div>
        </div>
      )}

      {pendingConflict && (
        <div className="wb-shortcut-conflict-banner" role="alertdialog" data-shortcut-conflict-dialog>
          <p>
            {t('shortcuts.conflict.message', {
              binding: formatShortcutBinding(pendingConflict.candidate, isMac),
              target: t(SHORTCUT_ACTION_LABEL_KEYS[pendingConflict.actionId]),
              conflicts: pendingConflict.conflictIds
                .map((id) => t(SHORTCUT_ACTION_LABEL_KEYS[id]))
                .join(', '),
            })}
          </p>
          <div className="wb-shortcut-confirm-actions">
            <button
              type="button"
              className="agency-secondary-button"
              data-shortcut-conflict-cancel
              onClick={() => setPendingConflict(null)}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="agency-primary-button"
              data-shortcut-conflict-replace
              onClick={() => {
                void applyBinding(
                  pendingConflict.actionId,
                  pendingConflict.candidate,
                  pendingConflict.conflictIds,
                );
              }}
            >
              {t('shortcuts.conflict.replace')}
            </button>
          </div>
        </div>
      )}

      <div className="wb-shortcuts-list">
        {visibleActions.map((action) => {
          const current = resolved[action.id] ?? null;
          const isDefault = shortcutBindingsEqual(current, action.defaultBinding, isMac);
          const isRecording = recordingId === action.id;
          const isHighlighted = highlightedCardId === `setting-shortcut-${action.id}`;
          return (
            <div
              key={action.id}
              id={`setting-shortcut-${action.id}`}
              data-shortcut-action={action.id}
              className={`wb-shortcut-editor-row${isHighlighted ? ' highlighted' : ''}`}
            >
              <div className="wb-shortcut-meta">
                <div className="wb-shortcut-title-line">
                  <span className="wb-shortcut-name">{t(SHORTCUT_ACTION_LABEL_KEYS[action.id])}</span>
                  <span className="wb-shortcut-context-badge">
                    {t(SHORTCUT_CONTEXT_LABEL_KEYS[action.context])}
                  </span>
                </div>
                <div className="wb-shortcut-default-line">
                  {t('shortcuts.editor.defaultLabel')}:{' '}
                  {action.defaultBinding ? (
                    <kbd>{formatShortcutBinding(action.defaultBinding, isMac)}</kbd>
                  ) : (
                    <span>{t('shortcuts.editor.none')}</span>
                  )}
                  {action.id === 'terminal.selectAll' &&
                    isTerminalCtrlACompatActive(currentOverrides, ctrlAPassthrough) && (
                      <span className="wb-shortcut-compat-alias" data-shortcut-compat-alias="terminal.selectAll">
                        {' '}· {t('shortcuts.editor.compatAliasCtrlA', {
                          binding: formatShortcutBinding(TERMINAL_CTRL_A_COMPAT_BINDING, isMac),
                        })}
                      </span>
                    )}
                </div>
              </div>

              <div className="wb-shortcut-binding-cell">
                {isRecording ? (
                  <div
                    ref={recorderRef}
                    tabIndex={0}
                    data-shortcut-recorder={action.id}
                    className="wb-shortcut-recorder"
                    role="textbox"
                    aria-label={t('shortcuts.editor.pressKeys')}
                  >
                    {t('shortcuts.editor.pressKeys')}
                  </div>
                ) : current ? (
                  <kbd className="wb-shortcut-current-kbd" data-shortcut-binding={action.id}>
                    {formatShortcutBinding(current, isMac)}
                  </kbd>
                ) : (
                  <span className="wb-shortcut-disabled" data-shortcut-binding={action.id}>
                    {t('shortcuts.editor.disabled')}
                  </span>
                )}
              </div>

              <div className="wb-shortcut-row-actions">
                <button
                  type="button"
                  className="agency-secondary-button wb-shortcut-btn"
                  data-shortcut-record={action.id}
                  disabled={!serverEditable}
                  onClick={() => {
                    setPendingConflict(null);
                    setValidationError(null);
                    setRecordingId(isRecording ? null : action.id);
                  }}
                >
                  {isRecording ? t('common.cancel') : t('shortcuts.editor.record')}
                </button>
                <button
                  type="button"
                  className="agency-secondary-button wb-shortcut-btn"
                  data-shortcut-clear={action.id}
                  disabled={!serverEditable || current === null}
                  onClick={() => {
                    setPendingConflict(null);
                    setValidationError(null);
                    void applyBinding(action.id, null);
                  }}
                >
                  {t('shortcuts.editor.clear')}
                </button>
                <button
                  type="button"
                  className="agency-secondary-button wb-shortcut-btn"
                  data-shortcut-reset={action.id}
                  disabled={!serverEditable || isDefault}
                  onClick={() => {
                    setValidationError(null);
                    proposeBinding(action.id, action.defaultBinding ? { ...action.defaultBinding } : null);
                  }}
                >
                  {t('shortcuts.editor.reset')}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <div className="wb-shortcuts-cli-ref">
        <button
          type="button"
          className="agency-secondary-button"
          onClick={() => setShowCliReference((v) => !v)}
          aria-expanded={showCliReference}
        >
          {t('shortcuts.editor.cliReferenceToggle')}
        </button>
        {showCliReference && (
          <div className="wb-shortcuts-cli-panel">
            <p className="wb-settings-hint">{tRich('shortcuts.cliHint')}</p>
            <p className="wb-settings-hint">{tRich('shortcuts.browserReserved')}</p>
            <p className="wb-settings-hint">{tRich('shortcuts.altNumber')}</p>
            <h4>{t('shortcuts.section.composer')}</h4>
            <dl className="shortcut-list">
              {composerShortcuts(availableAgent !== null && availableAgent.capabilities.imagesByPath !== null).map((s) => (
                <div className="shortcut-row" key={s.keys}>
                  <dt><kbd>{s.keys}</kbd></dt>
                  <dd>{s.description}</dd>
                </div>
              ))}
            </dl>
            {availableAgent && (
              <>
                <h4>{t('shortcuts.section.cli')} ({availableAgent.label || availableAgent.id})</h4>
                <dl className="shortcut-list">
                  {AGENT_UI[availableAgent.id].shortcuts.map((s) => (
                    <div className="shortcut-row" key={s.keys}>
                      <dt><kbd>{s.keys}</kbd></dt>
                      <dd>{s.description}</dd>
                    </div>
                  ))}
                </dl>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
