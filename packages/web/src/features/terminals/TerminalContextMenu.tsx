import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../../i18n/index.js';
import { getActionShortcutLabel, matchesResolvedShortcut, useResolvedShortcuts } from '../settings/shortcut-registry.js';

interface Props {
  x: number;
  y: number;
  hasSelection: boolean;
  mouseReporting: boolean;
  onCopy: () => void;
  onCopyAll: () => void;
  onClose: (restoreFocus: boolean) => void;
}

export function TerminalContextMenu({ x, y, hasSelection, mouseReporting, onCopy, onCopyAll, onClose }: Props): JSX.Element {
  const menuRef = useRef<HTMLDivElement>(null);
  const resolvedShortcuts = useResolvedShortcuts();
  const copyLabel = getActionShortcutLabel('terminal.copy', resolvedShortcuts);
  const selectionHint = mouseReporting && !hasSelection ? t('agency.ui.selectWithShift') : undefined;

  useLayoutEffect(() => {
    const menu = menuRef.current!;
    const place = () => {
      const { width, height } = menu.getBoundingClientRect();
      menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - width - 4))}px`;
      menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - height - 4))}px`;
    };
    place();
    menu.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.contains(event.target)) onClose(false);
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('resize', place);
    };
  }, [x, y, onClose]);

  return createPortal(
    <div
      ref={menuRef}
      className="wb-context-menu wb-terminal-context-menu"
      role="menu"
      aria-label={t('agency.ui.copy')}
      aria-description={selectionHint}
      title={selectionHint}
      onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        event.stopPropagation();
        if (matchesResolvedShortcut('terminal.copy', event, resolvedShortcuts)) {
          event.preventDefault();
          onCopy();
          onClose(true);
          return;
        }
        if (event.key === 'Escape' || event.key === 'Tab') {
          event.preventDefault();
          onClose(true);
          return;
        }
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          const items = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled)')];
          const active = items.indexOf(document.activeElement as HTMLElement);
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
            : (active + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
          items[next]?.focus();
        }
      }}
    >
      <button type="button" role="menuitem" disabled={!hasSelection} aria-keyshortcuts={copyLabel || undefined} onClick={() => {
        onCopy();
        onClose(true);
      }}>
        {t('agency.ui.copy')} {copyLabel && <kbd aria-hidden="true">{copyLabel}</kbd>}
      </button>
      <button type="button" role="menuitem" onClick={() => {
        onCopyAll();
        onClose(true);
      }}>
        {t('agency.ui.copyAll')}
      </button>
    </div>,
    document.body,
  );
}
