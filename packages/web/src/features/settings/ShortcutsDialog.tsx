/**
 * Lista de atajos.
 *
 * Por que una lista y no un editor de atajos: la app captura **cuatro**
 * combinaciones y ninguna mas. Todo lo demas —`Esc`, `Esc Esc`, `Ctrl+C`,
 * `Ctrl+R`, `Ctrl+O`, `Shift+Tab`, las flechas y sobre todo `Alt+V`, que es el
 * pegado de imagenes— tiene que llegar intacto a la CLI, y un remapeo libre es
 * la forma mas facil de robarle una tecla sin darse cuenta. Con cinco atajos, lo
 * que falta no es poder cambiarlos: es saber cuales son.
 *
 * Los `Ctrl+T`, `Ctrl+W` y `Ctrl+Tab` que pedia el brief **no existen en un
 * navegador**: Chrome se los queda para sus propias pestanas y el evento nunca
 * llega a la pagina. De ahi la familia `Alt`.
 *
 * `Alt + 1..9` estuvo y se saco: en Windows, Alt con el teclado numerico es
 * como se escriben los caracteres que no estan en el teclado (Alt+164 = ñ),
 * y capturarlo le rompe la escritura en espanol a quien usa un teclado en
 * ingles. Es el ejemplo exacto de por que la lista de atajos es corta.
 */

import { useEffect } from 'react';
import type { AgentInfo, ShortcutOverrides } from '@anvilary/workbench-shared';
import {
  formatShortcutBinding,
  isTerminalCtrlACompatActive,
  resolveShortcutBindings,
  SHORTCUT_ACTIONS,
  TERMINAL_CTRL_A_COMPAT_BINDING,
} from '@anvilary/workbench-shared/shortcuts';
import { AGENT_UI, composerShortcuts, type Shortcut } from '../agents/agent-ui.js';
import { terminalCtrlAPassthrough } from '../terminals/terminal-shortcut-preference.js';
import { t } from '../../i18n/index.js';
import { tRich } from '../../i18n/rich.js';
import { SHORTCUT_ACTION_LABEL_KEYS } from './shortcut-registry.js';
import { SUPPORT_URL } from './support.js';

function appShortcuts(overrides?: ShortcutOverrides): readonly Shortcut[] {
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
  const resolved = resolveShortcutBindings(overrides ?? {});
  const items = SHORTCUT_ACTIONS.filter((action) => resolved[action.id] !== null).map((action) => ({
    keys: formatShortcutBinding(resolved[action.id], isMac),
    description: t(SHORTCUT_ACTION_LABEL_KEYS[action.id]),
  }));
  if (isTerminalCtrlACompatActive(overrides, terminalCtrlAPassthrough())) {
    items.push({
      keys: formatShortcutBinding(TERMINAL_CTRL_A_COMPAT_BINDING, isMac),
      description: t('shortcuts.action.terminal.selectAll'),
    });
  }
  return items;
}

/*
  Las teclas del cuadro de escritura salen de `composerShortcuts` y las de la
  CLI de `AGENT_UI` (`agent-ui.ts`): dependen de la CLI de la pestana, y ahi
  las compara el chequeo con las de siempre.

  El cuadro tiene teclas propias, y son distintas de las de la terminal a
  proposito: es otro widget. Que `Enter` envie y `Shift+Enter` salte de linea
  solo es posible porque el texto viaja como un pegado.
*/

interface ShortcutsDialogProps {
  /**
   * La CLI de la que habla el dialogo (`shortcutsAgent`): la de la pestana
   * activa, o la que se usaria para abrir una. null solo antes del `hello`, y
   * ahi no se dibuja la seccion de la terminal: no hay de quien hablar.
   */
  agent: AgentInfo | null;
  shortcuts?: ShortcutOverrides;
  onClose: () => void;
}

export function ShortcutsDialog({ agent, shortcuts, onClose }: ShortcutsDialogProps): JSX.Element {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        // Sin esto el Escape seguiria hasta xterm y ademas interrumpiria a la
        // CLI, que es justo lo que no se pidio al cerrar un dialogo.
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-label={t('shortcuts.ariaLabel')}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="modal-header">
          <span className="modal-title">{t('shortcuts.title')}</span>
          <button className="icon-button" onClick={onClose} title={t('common.close')}>
            ×
          </button>
        </header>

        <div className="modal-body">
          <h3 className="modal-section">{t('shortcuts.section.app')}</h3>
          <ShortcutList shortcuts={appShortcuts(shortcuts)} />

          <h3 className="modal-section">{t('shortcuts.section.composer')}</h3>
          <ShortcutList
            shortcuts={composerShortcuts(agent !== null && agent.capabilities.imagesByPath !== null)}
          />

          {agent !== null && (
            <>
              <h3 className="modal-section">{t('shortcuts.section.cli')}</h3>
              <p className="modal-hint">{tRich('shortcuts.cliHint')}</p>
              <ShortcutList shortcuts={AGENT_UI[agent.id].shortcuts} />
              {/* Las teclas que la CLI tiene y que aca no le llegan. */}
              {AGENT_UI[agent.id].shortcutsNote !== null && (
                <p className="modal-hint">{AGENT_UI[agent.id].shortcutsNote}</p>
              )}
            </>
          )}

          <p className="modal-hint">{tRich('shortcuts.browserReserved')}</p>

          <p className="modal-hint">{tRich('shortcuts.altNumber')}</p>

          {/* Permanently accessible support link. */}
          <p className="modal-hint support-hint">
            {t('support.notice')}{' '}
            <a href={SUPPORT_URL} target="_blank" rel="noreferrer noopener">
              {t('support.link')}
            </a>
          </p>
        </div>
      </div>
    </div>
  );
}

function ShortcutList({ shortcuts }: { shortcuts: readonly Shortcut[] }): JSX.Element {
  return (
    <dl className="shortcut-list">
      {shortcuts.map((shortcut) => (
        <div className="shortcut-row" key={shortcut.keys}>
          <dt>
            <kbd>{shortcut.keys}</kbd>
          </dt>
          <dd>{shortcut.description}</dd>
        </div>
      ))}
    </dl>
  );
}
