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

test('createDesktopShortcut dispatches Ctrl+W, Ctrl+T (on release), Ctrl+T+W, Ctrl+Shift+T, Ctrl+Tab and F11', () => {
  const h = makeHarness();

  // Ctrl+W closes immediately
  assert.equal(h.trigger({ control: true, key: 'w', code: 'KeyW' }), false);
  assert.equal(h.trigger({ type: 'keyUp', control: true, key: 'w', code: 'KeyW' }), false);

  // Ctrl+T opens a terminal on keyUp without calling preventDefault
  assert.equal(h.trigger({ control: true, key: 't', code: 'KeyT' }), false);
  assert.equal(h.sent.length, 1);
  h.trigger({ type: 'keyUp', control: true, key: 't', code: 'KeyT' });
  h.trigger({ type: 'keyUp', control: false, key: 'Control', code: 'ControlLeft' });
  assert.equal(h.sent.length, 2);

  // Hold Ctrl+T and press W -> opens browser tab ONLY, never opens a terminal on release
  h.trigger({ control: true, key: 'Control', code: 'ControlLeft' });
  h.trigger({ control: true, key: 't', code: 'KeyT' });
  h.trigger({ control: true, key: 'w', code: 'KeyW' });
  h.trigger({ type: 'keyUp', control: true, key: 'w', code: 'KeyW' });
  h.trigger({ type: 'keyUp', control: true, key: 't', code: 'KeyT' });
  h.trigger({ type: 'keyUp', control: false, key: 'Control', code: 'ControlLeft' });

  // Ctrl+Shift+T, Ctrl+Tab, F11
  h.trigger({ control: true, shift: true, key: 'T', code: 'KeyT' });
  h.trigger({ type: 'keyUp', control: true, shift: true, key: 'T', code: 'KeyT' });
  assert.equal(h.trigger({ control: true, key: 'Tab' }), true);
  assert.equal(h.trigger({ control: true, shift: true, key: 'Tab' }), true);
  assert.equal(h.trigger({ key: 'F11' }), true);
  assert.equal(h.isFullscreen(), true);

  assert.deepEqual(h.sent, [
    { type: 'close-shortcut' },
    { type: 'new-tab-shortcut' },
    { type: 'new-browser-tab-shortcut' },
    { type: 'reopen-tab-shortcut' },
    { type: 'tab-shortcut', direction: 1 },
    { type: 'tab-shortcut', direction: -1 },
  ]);
});

test('createDesktopShortcut handles alternate modifier release orders, auto-repeat, and focus resets', () => {
  const h = makeHarness();

  // Ctrl released BEFORE T during Ctrl+T -> opens terminal on Control keyUp, not again on T keyUp
  h.trigger({ control: true, key: 'Control', code: 'ControlLeft' });
  h.trigger({ control: true, key: 't', code: 'KeyT' });
  h.trigger({ isAutoRepeat: true, control: true, key: 't', code: 'KeyT' });
  h.trigger({ type: 'keyUp', control: false, key: 'Control', code: 'ControlLeft' });
  h.trigger({ type: 'keyUp', control: false, key: 't', code: 'KeyT' });
  assert.deepEqual(h.sent, [{ type: 'new-tab-shortcut' }]);

  // Ctrl+T+W with Control released before W and T -> 1 browser tab, 0 terminals, no stuck state
  h.sent.length = 0;
  h.trigger({ control: true, key: 'Control', code: 'ControlLeft' });
  h.trigger({ control: true, key: 't', code: 'KeyT' });
  h.trigger({ control: true, key: 'w', code: 'KeyW' });
  h.trigger({ isAutoRepeat: true, control: true, key: 'w', code: 'KeyW' });
  h.trigger({ type: 'keyUp', control: false, key: 'Control', code: 'ControlLeft' });
  h.trigger({ type: 'keyUp', control: false, key: 't', code: 'KeyT' });
  h.trigger({ type: 'keyUp', control: false, key: 'w', code: 'KeyW' });
  assert.deepEqual(h.sent, [{ type: 'new-browser-tab-shortcut' }]);

  // Subsequent Ctrl+W works cleanly after chord
  h.trigger({ control: true, key: 'w', code: 'KeyW' });
  h.trigger({ type: 'keyUp', control: true, key: 'w', code: 'KeyW' });
  assert.deepEqual(h.sent, [{ type: 'new-browser-tab-shortcut' }, { type: 'close-shortcut' }]);

  // Focus change / reset during held Ctrl+T cancels pending terminal
  h.sent.length = 0;
  h.trigger({ control: true, key: 't', code: 'KeyT' }, { source: 'view', sourceId: 1 });
  h.reset();
  h.trigger({ type: 'keyUp', control: true, key: 't', code: 'KeyT' }, { source: 'view', sourceId: 1 });
  assert.deepEqual(h.sent, []);

  // Cross-view source change during held Ctrl+T also cancels pending terminal
  h.trigger({ control: true, key: 't', code: 'KeyT' }, { source: 'view', sourceId: 1 });
  h.trigger({ type: 'keyUp', control: true, key: 't', code: 'KeyT' }, { source: 'view', sourceId: 2 });
  assert.deepEqual(h.sent, []);
});

test('createDesktopShortcut ignores AltGr, autoRepeat, unrelated keys, and window-source T/W', () => {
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

  // Window source delegates T/W to renderer DOM while keeping F11/Ctrl+Tab and resetting renderer chord state
  h.sent.length = 0;
  h.trigger({ control: true, key: 't', code: 'KeyT' }, { source: 'window', sourceId: 9 });
  h.trigger({ type: 'keyUp', control: true, key: 't', code: 'KeyT' }, { source: 'window', sourceId: 9 });
  assert.deepEqual(h.sent, []);
  assert.equal(h.trigger({ control: true, key: 'Tab' }, { source: 'window', sourceId: 9 }), true);
  assert.equal(h.trigger({ key: 'F11' }, { source: 'window', sourceId: 9 }), true);
  assert.deepEqual(h.sent, [
    { type: 'reset-tab-shortcuts' },
    { type: 'tab-shortcut', direction: 1 },
    { type: 'reset-tab-shortcuts' },
  ]);

  // US Dvorak Ctrl+, (physical KeyW with ASCII ',') must not trigger close-shortcut,
  // while non-ASCII non-Latin physical KeyW (e.g. Cyrillic 'ц') still matches.
  h.sent.length = 0;
  h.trigger({ control: true, key: ',', code: 'KeyW' });
  assert.deepEqual(h.sent, []);
  h.trigger({ control: true, key: 'ц', code: 'KeyW' });
  h.trigger({ type: 'keyUp', control: true, key: 'ц', code: 'KeyW' });
  assert.deepEqual(h.sent, [{ type: 'close-shortcut' }]);
});
