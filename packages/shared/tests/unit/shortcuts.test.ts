import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findShortcutConflicts,
  formatShortcutBinding,
  getBrowserRefreshAction,
  isTerminalCtrlACompatActive,
  matchShortcutBinding,
  matchesTerminalSelectAll,
  parseShortcutsMap,
  resolveShortcutBindings,
  SHORTCUT_ACTIONS,
  validateShortcutBinding,
} from '@anvilary/workbench-shared/shortcuts';

test('validateShortcutBinding rejects unsafe, reserved, bare, and AltGr bindings', () => {
  assert.deepEqual(validateShortcutBinding({ key: 'Escape', code: 'Escape', primary: false }), { valid: false, reason: 'reserved-os' });
  assert.deepEqual(validateShortcutBinding({ key: 'Control', code: 'ControlLeft', primary: true }), { valid: false, reason: 'modifier-only' });
  assert.deepEqual(validateShortcutBinding({ key: 'k', code: 'KeyK', primary: false, shift: true }), { valid: false, reason: 'missing-modifier' });
  assert.deepEqual(validateShortcutBinding({ key: 'c', code: 'KeyC', primary: true }), { valid: false, reason: 'reserved-interrupt' });
  assert.deepEqual(validateShortcutBinding({ key: 'v', code: 'KeyV', alt: true }), { valid: false, reason: 'reserved-interrupt' });
  assert.deepEqual(validateShortcutBinding({ key: 'w', code: 'KeyW', primary: true, alt: true }), { valid: false, reason: 'altgr-hazard' });

  // Function keys without modifier and modified non-reserved keys are accepted
  assert.deepEqual(validateShortcutBinding({ key: 'F5', code: 'F5' }), { valid: true });
  assert.deepEqual(validateShortcutBinding({ key: 'F11', code: 'F11' }), { valid: true });
  assert.deepEqual(validateShortcutBinding({ key: 'B', code: 'KeyB', primary: true, shift: true }), { valid: true });
});

test('findShortcutConflicts scopes conflicts accurately by action context', () => {
  const defaults = resolveShortcutBindings({});

  // Global action conflicts with workspace/terminal/browser/editor bindings
  const globalConflict = findShortcutConflicts(
    'tabs.newBrowser',
    { key: 't', code: 'KeyT', primary: true },
    defaults,
  );
  assert.ok(globalConflict.includes('tabs.newTerminal'));

  // Editor-only vs Browser-only actions can share the same binding (editor.save vs browser.find)
  const disjointConflicts = findShortcutConflicts(
    'editor.save',
    { key: 'f', code: 'KeyF', primary: true },
    defaults,
  );
  assert.deepEqual(disjointConflicts, []);

  // Browser action vs Browser action conflicts cleanly
  const sameContextConflicts = findShortcutConflicts(
    'browser.find',
    { key: 'r', code: 'KeyR', primary: true },
    defaults,
  );
  assert.ok(sameContextConflicts.includes('browser.reload'));
});

test('parseShortcutsMap & resolveShortcutBindings handle explicit null disabling and formatting', () => {
  const parsed = parseShortcutsMap({
    'tabs.newBrowser': { key: 'b', code: 'KeyB', alt: true },
    'tabs.close': null,
    'unknown.action': { key: 'k', primary: true },
    'tabs.newTerminal': { key: 'c', code: 'KeyC', primary: true }, // rejected reserved Ctrl+C interrupt on non-Mac
    'tabs.next': { key: 'c', code: 'KeyC', ctrl: true }, // rejected Ctrl+C on all platforms
  }, false);
  assert.ok(parsed);
  assert.equal(parsed['tabs.close'], null);
  assert.deepEqual(parsed['tabs.newBrowser'], {
    key: 'b',
    code: 'KeyB',
    alt: true,
  });
  assert.equal('unknown.action' in parsed, false);
  assert.equal('tabs.newTerminal' in parsed, false);
  assert.equal('tabs.next' in parsed, false);

  const resolved = resolveShortcutBindings(parsed);
  assert.equal(resolved['tabs.close'], null);
  assert.equal(formatShortcutBinding(resolved['tabs.newBrowser'], false), 'Alt+B');
  assert.equal(formatShortcutBinding(resolved['tabs.close'], false), '');
  assert.ok(SHORTCUT_ACTIONS.length >= 25);
});

test('matchShortcutBinding & getBrowserRefreshAction enforce non-Latin layout fallback and guards', () => {
  const resolved = resolveShortcutBindings({});
  const reloadBinding = resolved['browser.reload']!;
  assert.equal(matchShortcutBinding({ type: 'keyDown', key: 'r', code: 'KeyR', ctrlKey: true }, reloadBinding, false), true);
  // US Dvorak physical KeyR produces 'p' (ASCII -> must NOT trigger KeyR binding)
  assert.equal(matchShortcutBinding({ type: 'keyDown', key: 'p', code: 'KeyR', ctrlKey: true }, reloadBinding, false), false);
  // Cyrillic 'к' on physical KeyR -> non-ASCII KeyCode fallback triggers
  assert.equal(matchShortcutBinding({ type: 'keyDown', key: 'к', code: 'KeyR', ctrlKey: true }, reloadBinding, false), true);
  // Composing IME / AltGraph / Repeat blocked
  assert.equal(matchShortcutBinding({ type: 'keyDown', key: 'r', code: 'KeyR', ctrlKey: true, isComposing: true }, reloadBinding, false), false);
  assert.equal(matchShortcutBinding({ type: 'keyDown', key: 'r', code: 'KeyR', ctrlKey: true, altGraph: true }, reloadBinding, false), false);
  assert.equal(matchShortcutBinding({ type: 'keyDown', key: 'r', code: 'KeyR', ctrlKey: true, repeat: true }, reloadBinding, false), false);

  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'F5' }, false, resolved), 'reload');
  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'F5', ctrlKey: true }, false, resolved), 'reload-ignoring-cache');
});

test('terminal Ctrl+A compat alias tracks overrides & passthrough and reports conflicts accurately', () => {
  const defaults = resolveShortcutBindings({});

  // Default state (no override on terminal.selectAll, passthrough off): Ctrl+A alias is active
  assert.equal(isTerminalCtrlACompatActive({}, false), true);
  assert.equal(isTerminalCtrlACompatActive({}, true), false);
  assert.equal(isTerminalCtrlACompatActive({ 'terminal.selectAll': null }, false), false);
  assert.equal(
    isTerminalCtrlACompatActive({ 'terminal.selectAll': { key: 's', code: 'KeyS', alt: true } }, false),
    false,
  );

  const ctrlAInput = { type: 'keyDown' as const, key: 'a', code: 'KeyA', ctrlKey: true };
  assert.equal(matchesTerminalSelectAll(ctrlAInput, defaults, {}, false, false), true);
  assert.equal(matchesTerminalSelectAll(ctrlAInput, defaults, {}, true, false), false);

  const disabledResolved = resolveShortcutBindings({ 'terminal.selectAll': null });
  assert.equal(matchesTerminalSelectAll(ctrlAInput, disabledResolved, { 'terminal.selectAll': null }, false, false), false);

  const reboundOverrides = { 'terminal.selectAll': { key: 's', code: 'KeyS', alt: true } };
  const reboundResolved = resolveShortcutBindings(reboundOverrides);
  assert.equal(matchesTerminalSelectAll(ctrlAInput, reboundResolved, reboundOverrides, false, false), false);
  assert.equal(
    matchesTerminalSelectAll({ type: 'keyDown', key: 's', code: 'KeyS', altKey: true }, reboundResolved, reboundOverrides, false, false),
    true,
  );

  // Conflict detection flags Ctrl+A when compat alias is active, and stops once passthrough/disabled/rebound
  assert.deepEqual(
    findShortcutConflicts('tabs.newTerminal', { key: 'a', code: 'KeyA', primary: true }, defaults, false, {
      overrides: {},
      ctrlAPassthrough: false,
    }),
    ['terminal.selectAll'],
  );
  assert.deepEqual(
    findShortcutConflicts('tabs.newTerminal', { key: 'a', code: 'KeyA', primary: true }, defaults, false, {
      overrides: {},
      ctrlAPassthrough: true,
    }),
    [],
  );
  assert.deepEqual(
    findShortcutConflicts('tabs.newTerminal', { key: 'a', code: 'KeyA', primary: true }, disabledResolved, false, {
      overrides: { 'terminal.selectAll': null },
      ctrlAPassthrough: false,
    }),
    [],
  );
});
