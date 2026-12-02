/**
 * Authoritative Workbench keyboard shortcut registry, binding parser, validator,
 * conflict detector, and matcher shared across web, server, and desktop runtime.
 */

export const SHORTCUT_CATEGORIES = [
  'general',
  'tabs',
  'panes',
  'terminal',
  'browser',
  'sessions',
  'editor',
];

export const SHORTCUT_CONTEXTS = [
  'global',
  'desktop',
  'workspace',
  'terminal',
  'browser',
  'desktop-browser',
  'editor',
];

export const TERMINAL_CLOSE_POLICIES = ['ask', 'keep', 'terminate'];

export const BLOCKING_SHORTCUT_SELECTOR =
  '[role="dialog"], [role="menu"], .wb-tab-name-input, .agency-inline-rename-input, .wb-browser-dest-picker, [data-shortcut-recorder]';

export function hasBlockingShortcutOverlay(doc = typeof document !== 'undefined' ? document : null) {
  return Boolean(doc?.querySelector?.(BLOCKING_SHORTCUT_SELECTOR));
}

export function isNonEditableShortcutTarget(el) {
  if (!el || typeof el.closest !== 'function') return true;
  if (el.closest('[data-shortcut-recorder]')) return false;
  return true;
}

export function matchesShortcutKey(key, code, expectedKey, expectedCode) {
  if (key === expectedKey) return true;
  // Non-Latin keyboard layouts may emit non-ASCII localized key while physical code stays KeyT/KeyR/etc.
  // Exclude ASCII characters (e.g. Dvorak ',' on KeyW) so Ctrl+, continues to match comma cleanly.
  return typeof expectedCode === 'string' && expectedCode.length > 0 && !/^[\x00-\x7f]$/.test(key) && code === expectedCode;
}

function makeBinding(spec) {
  const out = { key: spec.key.toLowerCase() };
  if (typeof spec.code === 'string' && spec.code.length > 0) out.code = spec.code;
  if (spec.primary) out.primary = true;
  if (spec.ctrl) out.ctrl = true;
  if (spec.meta) out.meta = true;
  if (spec.shift) out.shift = true;
  if (spec.alt) out.alt = true;
  return Object.freeze(out);
}

/**
 * Authoritative Workbench-owned shortcut definitions.
 * Native coding-agent CLIs (Claude Code, Codex, AGY, OpenCode, Pi) and shell bindings
 * are NOT included here; unassigned combinations pass directly to the active surface.
 */
export const SHORTCUT_ACTIONS = Object.freeze([
  {
    id: 'general.openSettings',
    category: 'general',
    context: 'global',
    labelKey: 'shortcuts.action.general.openSettings',
    defaultBinding: makeBinding({ key: ',', code: 'Comma', primary: true }),
  },
  {
    id: 'general.toggleSidebar',
    category: 'general',
    context: 'global',
    labelKey: 'shortcuts.action.general.toggleSidebar',
    defaultBinding: null,
  },
  {
    id: 'general.toggleFullscreen',
    category: 'general',
    context: 'desktop',
    labelKey: 'shortcuts.action.general.toggleFullscreen',
    defaultBinding: makeBinding({ key: 'f11', code: 'F11' }),
  },
  {
    id: 'tabs.newTerminal',
    category: 'tabs',
    context: 'workspace',
    labelKey: 'shortcuts.action.tabs.newTerminal',
    defaultBinding: makeBinding({ key: 't', code: 'KeyT', primary: true }),
  },
  {
    id: 'tabs.newBrowser',
    category: 'tabs',
    context: 'workspace',
    labelKey: 'shortcuts.action.tabs.newBrowser',
    defaultBinding: makeBinding({ key: 'b', code: 'KeyB', primary: true, shift: true }),
  },
  {
    id: 'tabs.close',
    category: 'tabs',
    context: 'workspace',
    labelKey: 'shortcuts.action.tabs.close',
    defaultBinding: makeBinding({ key: 'w', code: 'KeyW', primary: true }),
  },
  {
    id: 'tabs.reopenClosed',
    category: 'tabs',
    context: 'workspace',
    labelKey: 'shortcuts.action.tabs.reopenClosed',
    defaultBinding: makeBinding({ key: 't', code: 'KeyT', primary: true, shift: true }),
  },
  {
    id: 'tabs.next',
    category: 'tabs',
    context: 'desktop',
    labelKey: 'shortcuts.action.tabs.next',
    defaultBinding: makeBinding({ key: 'tab', code: 'Tab', ctrl: true }),
  },
  {
    id: 'tabs.previous',
    category: 'tabs',
    context: 'desktop',
    labelKey: 'shortcuts.action.tabs.previous',
    defaultBinding: makeBinding({ key: 'tab', code: 'Tab', ctrl: true, shift: true }),
  },
  {
    id: 'panes.splitVertical',
    category: 'panes',
    context: 'workspace',
    labelKey: 'shortcuts.action.panes.splitVertical',
    defaultBinding: null,
  },
  {
    id: 'panes.splitHorizontal',
    category: 'panes',
    context: 'workspace',
    labelKey: 'shortcuts.action.panes.splitHorizontal',
    defaultBinding: null,
  },
  {
    id: 'panes.toggleMaximize',
    category: 'panes',
    context: 'workspace',
    labelKey: 'shortcuts.action.panes.toggleMaximize',
    defaultBinding: null,
  },
  {
    id: 'panes.close',
    category: 'panes',
    context: 'workspace',
    labelKey: 'shortcuts.action.panes.close',
    defaultBinding: null,
  },
  {
    id: 'terminal.copy',
    category: 'terminal',
    context: 'terminal',
    labelKey: 'shortcuts.action.terminal.copy',
    defaultBinding: makeBinding({ key: 'c', code: 'KeyC', primary: true, shift: true }),
  },
  {
    id: 'terminal.paste',
    category: 'terminal',
    context: 'terminal',
    labelKey: 'shortcuts.action.terminal.paste',
    defaultBinding: makeBinding({ key: 'v', code: 'KeyV', primary: true, shift: true }),
  },
  {
    id: 'terminal.selectAll',
    category: 'terminal',
    context: 'terminal',
    labelKey: 'shortcuts.action.terminal.selectAll',
    defaultBinding: makeBinding({ key: 'a', code: 'KeyA', primary: true, shift: true }),
  },
  {
    id: 'terminal.find',
    category: 'terminal',
    context: 'terminal',
    labelKey: 'shortcuts.action.terminal.find',
    defaultBinding: makeBinding({ key: 'f', code: 'KeyF', primary: true, shift: true }),
  },
  {
    id: 'browser.reload',
    category: 'browser',
    context: 'browser',
    labelKey: 'shortcuts.action.browser.reload',
    defaultBinding: makeBinding({ key: 'r', code: 'KeyR', primary: true }),
  },
  {
    id: 'browser.hardReload',
    category: 'browser',
    context: 'browser',
    labelKey: 'shortcuts.action.browser.hardReload',
    defaultBinding: makeBinding({ key: 'r', code: 'KeyR', primary: true, shift: true }),
  },
  {
    id: 'browser.zoomIn',
    category: 'browser',
    context: 'browser',
    labelKey: 'shortcuts.action.browser.zoomIn',
    defaultBinding: makeBinding({ key: '=', code: 'Equal', primary: true }),
  },
  {
    id: 'browser.zoomOut',
    category: 'browser',
    context: 'browser',
    labelKey: 'shortcuts.action.browser.zoomOut',
    defaultBinding: makeBinding({ key: '-', code: 'Minus', primary: true }),
  },
  {
    id: 'browser.zoomReset',
    category: 'browser',
    context: 'browser',
    labelKey: 'shortcuts.action.browser.zoomReset',
    defaultBinding: makeBinding({ key: '0', code: 'Digit0', primary: true }),
  },
  {
    id: 'browser.find',
    category: 'browser',
    context: 'desktop-browser',
    labelKey: 'shortcuts.action.browser.find',
    defaultBinding: makeBinding({ key: 'f', code: 'KeyF', primary: true }),
  },
  {
    id: 'browser.addressBar',
    category: 'browser',
    context: 'desktop-browser',
    labelKey: 'shortcuts.action.browser.addressBar',
    defaultBinding: makeBinding({ key: 'l', code: 'KeyL', ctrl: true }),
  },
  {
    id: 'sessions.openManager',
    category: 'sessions',
    context: 'global',
    labelKey: 'shortcuts.action.sessions.openManager',
    defaultBinding: null,
  },
  {
    id: 'sessions.newAgent',
    category: 'sessions',
    context: 'workspace',
    labelKey: 'shortcuts.action.sessions.newAgent',
    defaultBinding: null,
  },
  {
    id: 'sessions.terminateActive',
    category: 'sessions',
    context: 'workspace',
    labelKey: 'shortcuts.action.sessions.terminateActive',
    defaultBinding: null,
  },
  {
    id: 'editor.save',
    category: 'editor',
    context: 'editor',
    labelKey: 'shortcuts.action.editor.save',
    defaultBinding: makeBinding({ key: 's', code: 'KeyS', primary: true }),
  },
]);

export const SHORTCUT_ACTION_MAP = new Map(SHORTCUT_ACTIONS.map((a) => [a.id, a]));
export const SHORTCUT_ACTION_IDS = Object.freeze(SHORTCUT_ACTIONS.map((a) => a.id));

const MODIFIER_ONLY_KEYS = new Set([
  'control', 'shift', 'alt', 'meta', 'altgraph', 'capslock', 'numlock', 'scrolllock', 'fn', 'fnlock',
  'process', 'unidentified', 'dead',
]);

const FUNCTION_KEY_RE = /^f(?:[1-9]|1[0-2])$/;
const SPECIAL_UNMODIFIED_SAFE = new Set([
  'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12',
]);

export function canonicalShortcutKey(rawKey, rawCode) {
  if (typeof rawKey !== 'string') return '';
  const trimmed = rawKey === ' ' ? 'space' : rawKey.trim().toLowerCase();
  if (trimmed === '+') return '=';
  if (trimmed === '_' && rawCode === 'Minus') return '-';
  return trimmed;
}

export function inferShortcutCode(key) {
  if (key.length === 1 && key >= 'a' && key <= 'z') return 'Key' + key.toUpperCase();
  if (key.length === 1 && key >= '0' && key <= '9') return 'Digit' + key;
  if (key === ',') return 'Comma';
  if (key === '.') return 'Period';
  if (key === '=') return 'Equal';
  if (key === '-') return 'Minus';
  if (key === 'tab') return 'Tab';
  if (FUNCTION_KEY_RE.test(key)) return key.toUpperCase();
  return undefined;
}

export function normalizeShortcutBinding(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const rawKey = typeof value.key === 'string' ? value.key : '';
  const rawCode = typeof value.code === 'string' && value.code.length > 0 && value.code.length <= 32 ? value.code : undefined;
  const key = canonicalShortcutKey(rawKey, rawCode);
  if (!key || key.length > 24 || /[\r\n\0]/.test(key)) return undefined;

  const out = { key };
  const code = rawCode ?? inferShortcutCode(key);
  if (code) out.code = code;
  if (value.primary === true) out.primary = true;
  if (value.ctrl === true) out.ctrl = true;
  if (value.meta === true) out.meta = true;
  if (value.shift === true) out.shift = true;
  if (value.alt === true) out.alt = true;
  return out;
}

export function validateShortcutBinding(binding, isMac = false) {
  if (binding === null) return { valid: true };
  if (!binding || typeof binding !== 'object' || !binding.key) {
    return { valid: false, reason: 'invalid-key' };
  }
  const key = binding.key.toLowerCase();
  if (MODIFIER_ONLY_KEYS.has(key)) {
    return { valid: false, reason: 'modifier-only' };
  }
  const hasCtrl = Boolean(binding.ctrl) || (!isMac && Boolean(binding.primary));
  const hasMeta = Boolean(binding.meta) || (isMac && Boolean(binding.primary));
  const hasShift = Boolean(binding.shift);
  const hasAlt = Boolean(binding.alt);

  if (key === 'escape') {
    return { valid: false, reason: 'reserved-os' };
  }
  if (!hasCtrl && !hasMeta && !hasAlt && !SPECIAL_UNMODIFIED_SAFE.has(key)) {
    return { valid: false, reason: 'missing-modifier' };
  }
  // Protect Ctrl+Alt (AltGr on international keyboards)
  if (hasCtrl && hasAlt && !hasMeta) {
    return { valid: false, reason: 'altgr-hazard' };
  }
  // Protect POSIX Ctrl+C interrupt signal in terminals and Ctrl+V image paste / Alt+V
  if (hasCtrl && !hasMeta && !hasShift && !hasAlt && key === 'c') {
    return { valid: false, reason: 'reserved-interrupt' };
  }
  if (!hasCtrl && !hasMeta && hasAlt && !hasShift && key === 'v') {
    return { valid: false, reason: 'reserved-interrupt' };
  }
  if ((hasMeta && !hasCtrl && hasAlt && key === 'q') || (hasAlt && key === 'f4')) {
    return { valid: false, reason: 'reserved-os' };
  }
  return { valid: true };
}

function defaultIsMac() {
  if (typeof navigator !== 'undefined' && typeof navigator.platform === 'string') {
    return /Mac|iPhone|iPad/i.test(navigator.platform);
  }
  if (typeof process !== 'undefined' && process.platform) {
    return process.platform === 'darwin';
  }
  return false;
}

export function parseShortcutsMap(value, isMac = defaultIsMac()) {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result = {};
  for (const [actionId, rawBinding] of Object.entries(value)) {
    if (!SHORTCUT_ACTION_MAP.has(actionId)) continue;
    if (rawBinding === null) {
      result[actionId] = null;
      continue;
    }
    const parsed = normalizeShortcutBinding(rawBinding);
    if (!parsed) continue;
    if (!validateShortcutBinding(parsed, isMac).valid) {
      continue;
    }
    result[actionId] = parsed;
  }
  return result;
}

export function resolveShortcutBindings(overrides = {}) {
  const resolved = {};
  for (const action of SHORTCUT_ACTIONS) {
    if (overrides && Object.prototype.hasOwnProperty.call(overrides, action.id)) {
      resolved[action.id] = overrides[action.id] ?? null;
    } else {
      resolved[action.id] = action.defaultBinding ? { ...action.defaultBinding } : null;
    }
  }
  return resolved;
}

export function shortcutBindingsEqual(a, b, isMac = false) {
  if (a === null || b === null) return a === b;
  if (!a || !b) return false;
  const aCtrl = Boolean(a.ctrl) || (!isMac && Boolean(a.primary));
  const bCtrl = Boolean(b.ctrl) || (!isMac && Boolean(b.primary));
  const aMeta = Boolean(a.meta) || (isMac && Boolean(a.primary));
  const bMeta = Boolean(b.meta) || (isMac && Boolean(b.primary));
  return (
    a.key === b.key &&
    aCtrl === bCtrl &&
    aMeta === bMeta &&
    Boolean(a.shift) === Boolean(b.shift) &&
    Boolean(a.alt) === Boolean(b.alt)
  );
}

const CONTEXT_OVERLAPS = {
  global: new Set(SHORTCUT_CONTEXTS),
  desktop: new Set(['global', 'desktop', 'browser', 'desktop-browser']),
  workspace: new Set(['global', 'workspace', 'terminal', 'browser', 'desktop-browser', 'editor']),
  terminal: new Set(['global', 'workspace', 'terminal']),
  browser: new Set(['global', 'desktop', 'workspace', 'browser', 'desktop-browser']),
  'desktop-browser': new Set(['global', 'desktop', 'workspace', 'browser', 'desktop-browser']),
  editor: new Set(['global', 'workspace', 'editor']),
};

export function contextsConflict(aContext, bContext) {
  return Boolean(CONTEXT_OVERLAPS[aContext]?.has(bContext) || CONTEXT_OVERLAPS[bContext]?.has(aContext));
}

export const TERMINAL_CTRL_A_COMPAT_BINDING = Object.freeze({ key: 'a', code: 'KeyA', primary: true });

export function isTerminalCtrlACompatActive(overrides = {}, ctrlAPassthrough = false) {
  if (ctrlAPassthrough) return false;
  return !overrides || !Object.prototype.hasOwnProperty.call(overrides, 'terminal.selectAll');
}

export function matchesTerminalSelectAll(
  input,
  resolvedBindings,
  overrides = {},
  ctrlAPassthrough = false,
  isMac = false,
) {
  if (matchShortcutBinding(input, resolvedBindings?.['terminal.selectAll'], isMac)) {
    return true;
  }
  if (isTerminalCtrlACompatActive(overrides, ctrlAPassthrough)) {
    return matchShortcutBinding(input, TERMINAL_CTRL_A_COMPAT_BINDING, isMac);
  }
  return false;
}

export function findShortcutConflicts(
  actionId,
  candidateBinding,
  resolvedBindings,
  isMac = false,
  options = {},
) {
  if (!candidateBinding) return [];
  const targetDef = SHORTCUT_ACTION_MAP.get(actionId);
  if (!targetDef) return [];
  const conflicts = [];
  const ctrlACompat = isTerminalCtrlACompatActive(options?.overrides, Boolean(options?.ctrlAPassthrough));
  for (const def of SHORTCUT_ACTIONS) {
    if (def.id === actionId) continue;
    if (!contextsConflict(targetDef.context, def.context)) continue;
    const existing = resolvedBindings[def.id];
    const matchesPrimary = Boolean(existing) && shortcutBindingsEqual(candidateBinding, existing, isMac);
    const matchesCompat =
      def.id === 'terminal.selectAll' &&
      ctrlACompat &&
      shortcutBindingsEqual(candidateBinding, TERMINAL_CTRL_A_COMPAT_BINDING, isMac);
    if (matchesPrimary || matchesCompat) {
      conflicts.push(def.id);
    }
  }
  return conflicts;
}

export function matchShortcutBinding(input, binding, isMac = false) {
  if (!binding || !input || input.type !== 'keyDown') return false;
  const hasAltGr = Array.isArray(input.modifiers)
    ? input.modifiers.some((m) => typeof m === 'string' && m.toLowerCase() === 'altgraph')
    : Boolean(input.altGraph);
  if (input.repeat || input.isAutoRepeat || input.isComposing || input.keyCode === 229 || hasAltGr) {
    return false;
  }

  const hasCtrl = Boolean(input.control ?? input.ctrlKey);
  const hasMeta = Boolean(input.meta ?? input.metaKey);
  const hasShift = Boolean(input.shift ?? input.shiftKey);
  const hasAlt = Boolean(input.alt ?? input.altKey);

  const needCtrl = Boolean(binding.ctrl) || (!isMac && Boolean(binding.primary));
  const needMeta = Boolean(binding.meta) || (isMac && Boolean(binding.primary));
  const needShift = Boolean(binding.shift);
  const needAlt = Boolean(binding.alt);

  if (hasCtrl !== needCtrl || hasMeta !== needMeta || hasShift !== needShift || hasAlt !== needAlt) {
    return false;
  }

  const key = canonicalShortcutKey(input.key, input.code);
  const code = typeof input.code === 'string' ? input.code : '';
  if (binding.key === '=') {
    return key === '=' || key === '+' || key === 'add' || code === 'Equal' || code === 'NumpadAdd';
  }
  if (binding.key === '-') {
    return key === '-' || key === '_' || key === 'subtract' || code === 'Minus' || code === 'NumpadSubtract';
  }
  if (binding.key === '0') {
    return key === '0' || code === 'Digit0' || code === 'Numpad0';
  }
  return matchesShortcutKey(key, code, binding.key, binding.code);
}

export function keyboardEventToBinding(event, isMac = false) {
  const key = canonicalShortcutKey(event.key, event.code);
  const ctrl = Boolean(event.ctrlKey);
  const meta = Boolean(event.metaKey);
  const shift = Boolean(event.shiftKey);
  const alt = Boolean(event.altKey);
  const spec = { key, code: event.code };
  if (isMac) {
    if (meta && !ctrl) spec.primary = true;
    else if (ctrl) spec.ctrl = true;
    if (meta && ctrl) spec.meta = true;
  } else {
    if (ctrl && !meta) spec.primary = true;
    else if (meta) spec.meta = true;
    if (ctrl && meta) spec.ctrl = true;
  }
  if (shift) spec.shift = true;
  if (alt) spec.alt = true;
  return normalizeShortcutBinding(spec);
}

export function formatShortcutBinding(binding, isMac = false) {
  if (!binding) return '';
  const parts = [];
  const hasCtrl = Boolean(binding.ctrl) || (!isMac && Boolean(binding.primary));
  const hasMeta = Boolean(binding.meta) || (isMac && Boolean(binding.primary));
  if (hasCtrl) parts.push('Ctrl');
  if (hasMeta) parts.push(isMac ? 'Cmd' : 'Meta');
  if (binding.alt) parts.push(isMac ? 'Option' : 'Alt');
  if (binding.shift) parts.push('Shift');

  const keyDisplay = binding.key === ' ' || binding.key === 'space'
    ? 'Space'
    : binding.key === 'tab'
      ? 'Tab'
      : binding.key === 'pageup'
        ? 'PageUp'
        : binding.key === 'pagedown'
          ? 'PageDown'
          : binding.key.length === 1
            ? binding.key.toUpperCase()
            : FUNCTION_KEY_RE.test(binding.key)
              ? binding.key.toUpperCase()
              : binding.key[0].toUpperCase() + binding.key.slice(1);
  parts.push(keyDisplay);
  return parts.join('+');
}

const BROWSER_RESERVED_KEYS = new Set(['t', 'w', 'n', 'r', 'tab']);

export function isBrowserReservedShortcut(binding, isMac = false) {
  if (!binding) return false;
  const hasPrimary = Boolean(binding.primary) || (isMac ? Boolean(binding.meta) : Boolean(binding.ctrl));
  if (!hasPrimary && !(binding.ctrl && binding.key === 'tab')) return false;
  return BROWSER_RESERVED_KEYS.has(binding.key);
}

export function getBrowserRefreshAction(input, isMac = false, resolvedBindings = null) {
  const hasAltGr = Array.isArray(input?.modifiers)
    ? input.modifiers.some((m) => typeof m === 'string' && m.toLowerCase() === 'altgraph')
    : Boolean(input?.altGraph);
  if (!input || input.type !== 'keyDown' || input.repeat || input.isAutoRepeat || input.alt || hasAltGr) return null;

  if (resolvedBindings) {
    const hardBinding = resolvedBindings['browser.hardReload'];
    if (hardBinding && matchShortcutBinding(input, hardBinding, isMac)) {
      return 'reload-ignoring-cache';
    }
    const reloadBinding = resolvedBindings['browser.reload'];
    if (reloadBinding && matchShortcutBinding(input, reloadBinding, isMac)) {
      return 'reload';
    }
    // Keep F5 / Ctrl+F5 platform secondary convenience when browser.reload / browser.hardReload retain default bindings.
    const defaultReload = SHORTCUT_ACTION_MAP.get('browser.reload')?.defaultBinding;
    const defaultHard = SHORTCUT_ACTION_MAP.get('browser.hardReload')?.defaultBinding;
    const key = typeof input.key === 'string' ? input.key.toLowerCase() : '';
    const code = typeof input.code === 'string' ? input.code : '';
    const isF5 = key === 'f5' || code === 'F5';
    const control = Boolean(input.control ?? input.ctrlKey);
    const meta = Boolean(input.meta ?? input.metaKey);
    const shift = Boolean(input.shift ?? input.shiftKey);
    const primaryMod = (control && !meta) || (isMac && meta && !control);
    if (isF5 && primaryMod && !shift && defaultHard && shortcutBindingsEqual(hardBinding, defaultHard, isMac)) {
      return 'reload-ignoring-cache';
    }
    if (isF5 && !control && !meta && !shift && defaultReload && shortcutBindingsEqual(reloadBinding, defaultReload, isMac)) {
      return 'reload';
    }
    return null;
  }

  const key = typeof input.key === 'string' ? input.key.toLowerCase() : '';
  const code = typeof input.code === 'string' ? input.code : '';
  const isF5 = key === 'f5' || code === 'F5';
  const control = Boolean(input.control ?? input.ctrlKey);
  const meta = Boolean(input.meta ?? input.metaKey);
  const shift = Boolean(input.shift ?? input.shiftKey);
  const primaryMod = (control && !meta) || (isMac && meta && !control);
  if (isF5 && !control && !meta && !shift) {
    return 'reload';
  }
  if (isF5 && primaryMod && !shift) {
    return 'reload-ignoring-cache';
  }
  if (matchesShortcutKey(key, code, 'r', 'KeyR') && primaryMod) {
    return shift ? 'reload-ignoring-cache' : 'reload';
  }
  return null;
}

export function getBrowserZoomAction(input, isMac = false, resolvedBindings = null) {
  if (!input || input.type !== 'keyDown' || input.repeat || input.isAutoRepeat) return null;
  if (resolvedBindings) {
    if (resolvedBindings['browser.zoomIn'] && matchShortcutBinding(input, resolvedBindings['browser.zoomIn'], isMac)) {
      return 'zoom-in';
    }
    if (resolvedBindings['browser.zoomOut'] && matchShortcutBinding(input, resolvedBindings['browser.zoomOut'], isMac)) {
      return 'zoom-out';
    }
    if (resolvedBindings['browser.zoomReset'] && matchShortcutBinding(input, resolvedBindings['browser.zoomReset'], isMac)) {
      return 'zoom-reset';
    }
    return null;
  }
  if ((!input.control && !input.ctrlKey && !input.meta && !input.metaKey) || input.alt || input.altKey) return null;
  const key = input.key;
  const code = input.code;
  if (key === '+' || key === '=' || key === 'Add' || code === 'NumpadAdd' || code === 'Equal') return 'zoom-in';
  if (key === '-' || key === '_' || key === 'Subtract' || code === 'NumpadSubtract' || code === 'Minus') return 'zoom-out';
  if (key === '0' || code === 'Digit0' || code === 'Numpad0') return 'zoom-reset';
  return null;
}
