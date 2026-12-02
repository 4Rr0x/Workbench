import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesktopShortcut } from '../../../src/app/shell-shortcuts.mjs';

function makeHarness() {
  const sent = [];
  let fullscreen = false;
  const win = {
    isFullScreen: () => fullscreen,
    setFullScreen: (next) => { fullscreen = next; },
  };
  const shortcut = createDesktopShortcut({
    win,
    send: (msg) => sent.push(msg),
  });
  return {
    sent,
    reset: () => shortcut.reset(),
    setOverrides: (overrides) => shortcut.setOverrides(overrides),
    getResolved: () => shortcut.getResolved(),
    trigger: (input, context) => {
      let prevented = false;
      shortcut({ preventDefault: () => { prevented = true; } }, {
        type: 'keyDown',
        control: false,
        meta: false,
        shift: false,
        alt: false,
        isAutoRepeat: false,
        ...input,
      }, context);
      return prevented;
    },
    isFullscreen: () => fullscreen,
  };
}

test('createDesktopShortcut dispatches single-combo defaults for WebContentsView, Ctrl+Tab, and F11', () => {
  const h = makeHarness();

  assert.equal(h.trigger({ control: true, key: 'w', code: 'KeyW' }), true);
  assert.equal(h.trigger({ control: true, key: 't', code: 'KeyT' }), true);
  assert.equal(h.trigger({ control: true, shift: true, key: 'B', code: 'KeyB' }), true);
  assert.equal(h.trigger({ control: true, shift: true, key: 'T', code: 'KeyT' }), true);
  assert.equal(h.trigger({ control: true, key: 'Tab' }), true);
  assert.equal(h.trigger({ control: true, shift: true, key: 'Tab' }), true);
  assert.equal(h.trigger({ control: true, key: 'PageDown' }), true);
  assert.equal(h.trigger({ control: true, shift: false, key: 'PageUp' }), true);
  assert.equal(h.trigger({ key: 'F11' }), true);
  assert.equal(h.isFullscreen(), true);

  assert.deepEqual(h.sent, [
    { type: 'shortcut-action', actionId: 'tabs.close' },
    { type: 'shortcut-action', actionId: 'tabs.newTerminal' },
    { type: 'shortcut-action', actionId: 'tabs.newBrowser' },
    { type: 'shortcut-action', actionId: 'tabs.reopenClosed' },
    { type: 'tab-shortcut', direction: 1 },
    { type: 'tab-shortcut', direction: -1 },
    { type: 'tab-shortcut', direction: 1 },
    { type: 'tab-shortcut', direction: -1 },
  ]);
});

test('createDesktopShortcut supports customized overrides, disabled bindings, and reset to defaults', () => {
  const h = makeHarness();

  h.setOverrides({
    'tabs.newBrowser': { key: 'B', code: 'KeyB', alt: true, primary: false, shift: false },
    'tabs.close': null,
  });

  // Old Ctrl+Shift+B and Ctrl+W no longer fire
  assert.equal(h.trigger({ control: true, shift: true, key: 'B', code: 'KeyB' }), false);
  assert.equal(h.trigger({ control: true, key: 'w', code: 'KeyW' }), false);
  assert.deepEqual(h.sent, []);

  // Custom Alt+B fires tabs.newBrowser
  assert.equal(h.trigger({ alt: true, key: 'b', code: 'KeyB' }), true);
  assert.deepEqual(h.sent, [{ type: 'shortcut-action', actionId: 'tabs.newBrowser' }]);

  // Resetting overrides restores default bindings
  h.sent.length = 0;
  h.setOverrides({});
  assert.equal(h.trigger({ alt: true, key: 'b', code: 'KeyB' }), false);
  assert.equal(h.trigger({ control: true, shift: true, key: 'B', code: 'KeyB' }), true);
  assert.deepEqual(h.sent, [{ type: 'shortcut-action', actionId: 'tabs.newBrowser' }]);
});

test('createDesktopShortcut enforces AltGr/autoRepeat/interrupt guards, layout rules, and window delegation', () => {
  const h = makeHarness();

  assert.equal(h.trigger({ type: 'keyUp', control: true, key: 'w' }), false);
  assert.equal(h.trigger({ isAutoRepeat: true, control: true, key: 'w' }), false);
  assert.equal(h.trigger({ isAutoRepeat: true, control: true, key: 't' }), false);
  assert.equal(h.trigger({ isAutoRepeat: true, control: true, shift: true, key: 'T' }), false);
  assert.equal(h.trigger({ control: true, alt: true, key: 'w' }), false);
  assert.equal(h.trigger({ control: true, alt: true, key: 't' }), false);
  assert.equal(h.trigger({ control: true, modifiers: ['control', 'altgraph'], key: 't' }), false);
  assert.equal(h.trigger({ control: true, shift: true, key: 'w' }), false);
  assert.equal(h.trigger({ control: true, key: 'c' }), false);
  assert.equal(h.trigger({ control: true, shift: true, key: 'c' }), false);

  // Window source delegates customizable tab/pane/workspace actions to renderer DOM while keeping F11/Ctrl+Tab
  h.sent.length = 0;
  assert.equal(h.trigger({ control: true, key: 't', code: 'KeyT' }, { source: 'window', sourceId: 9 }), false);
  assert.equal(h.trigger({ control: true, shift: true, key: 'B', code: 'KeyB' }, { source: 'window', sourceId: 9 }), false);
  assert.equal(h.trigger({ control: true, key: 'w', code: 'KeyW' }, { source: 'window', sourceId: 9 }), false);
  assert.deepEqual(h.sent, []);
  assert.equal(h.trigger({ control: true, key: 'Tab' }, { source: 'window', sourceId: 9 }), true);
  assert.equal(h.trigger({ key: 'F11' }, { source: 'window', sourceId: 9 }), true);
  assert.deepEqual(h.sent, [
    { type: 'reset-tab-shortcuts' },
    { type: 'tab-shortcut', direction: 1 },
    { type: 'reset-tab-shortcuts' },
  ]);

  // US Dvorak Ctrl+, (physical KeyW mapping to ASCII ',') triggers openSettings, NOT tabs.close;
  // unrelated ASCII key (e.g. 'x' on KeyW) does not trigger tabs.close; Cyrillic 'ц' on KeyW still matches tabs.close.
  h.sent.length = 0;
  assert.equal(h.trigger({ control: true, key: 'x', code: 'KeyW' }), false);
  assert.deepEqual(h.sent, []);
  assert.equal(h.trigger({ control: true, key: ',', code: 'KeyW' }), true);
  assert.equal(h.trigger({ control: true, key: 'ц', code: 'KeyW' }), true);
  assert.deepEqual(h.sent, [
    { type: 'shortcut-action', actionId: 'general.openSettings' },
    { type: 'shortcut-action', actionId: 'tabs.close' },
  ]);
});
