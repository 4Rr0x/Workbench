import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { getBrowserRefreshAction, validCommand } from '../../../policy.mjs';
import { createDesktopShortcut } from '../../../src/app/shell-shortcuts.mjs';
import { createBrowserViewState } from '../../../src/browser/view-state.mjs';
import { createViewLayout } from '../../../src/browser/view-layout.mjs';
import { createNavigationGuard } from '../../../src/browser/navigation-guard.mjs';
import { createPageCommands } from '../../../src/browser/page-commands.mjs';

test('getBrowserRefreshAction classifies F5, Ctrl+R, Ctrl+F5, and Ctrl+Shift+R with strict guards', () => {
  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'F5' }), 'reload');
  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'f5', code: 'F5' }), 'reload');
  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'r', control: true }), 'reload');
  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'R', control: true }), 'reload');
  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'к', code: 'KeyR', control: true }), 'reload');
  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'К', code: 'KeyR', control: true, shift: true }), 'reload-ignoring-cache');

  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'F5', control: true }), 'reload-ignoring-cache');
  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'R', control: true, shift: true }), 'reload-ignoring-cache');

  // Ignored states
  assert.equal(getBrowserRefreshAction({ type: 'keyUp', key: 'F5' }), null);
  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'F5', isAutoRepeat: true }), null);
  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'r', control: true, isAutoRepeat: true }), null);
  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'r', control: true, alt: true }), null);
  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'F5', modifiers: ['altGraph'] }), null);
  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'F5', shift: true }), null);
  assert.equal(getBrowserRefreshAction({ type: 'keyDown', key: 'r' }), null);
});

test('validCommand accepts reload-ignoring-cache alongside reload', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  assert.equal(validCommand({ type: 'browser-action', id, action: 'reload' }), true);
  assert.equal(validCommand({ type: 'browser-action', id, action: 'reload-ignoring-cache' }), true);
});

test('navigation-guard handles F5/Ctrl+R/Ctrl+F5/Ctrl+Shift+R inside embedded WebContentsView once without leaking', () => {
  const state = createBrowserViewState();
  const reloads = [];
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    setWindowOpenHandler() {},
    reload: () => reloads.push('reload'),
    reloadIgnoringCache: () => reloads.push('reload-ignoring-cache'),
  });
  state.views.set('tab-1', { webContents: contents });
  state.failures.set('tab-1', 'Transient error');

  const shortcutCalls = [];
  const { guard } = createNavigationGuard({
    electron: { shell: {}, dialog: {} },
    win: {},
    send: () => {},
    backend: { current: () => ({ port: 45_000 }) },
    secure: {},
    state,
    layout: {},
    flushBrowserSession() {},
    desktopShortcut: (_e, input) => shortcutCalls.push(input),
  });
  guard(contents);

  const fire = (input) => {
    let prevented = false;
    contents.emit('before-input-event', { preventDefault: () => { prevented = true; } }, {
      type: 'keyDown',
      control: false,
      meta: false,
      shift: false,
      alt: false,
      ...input,
    });
    return prevented;
  };

  assert.equal(fire({ key: 'F5' }), true);
  assert.equal(state.failures.has('tab-1'), false, 'reload clears stale failure state');
  assert.equal(fire({ key: 'r', control: true }), true);
  assert.equal(fire({ key: 'F5', control: true }), true);
  assert.equal(fire({ key: 'R', control: true, shift: true }), true);

  assert.deepEqual(reloads, ['reload', 'reload', 'reload-ignoring-cache', 'reload-ignoring-cache']);
  assert.equal(shortcutCalls.length, 0, 'handled refresh shortcuts must not invoke desktopShortcut');
  assert.equal(typeof state.lastAccessedAt.get('tab-1'), 'number');
});

test('page-commands browserAction dispatches both reload and reload-ignoring-cache', () => {
  const state = createBrowserViewState();
  const calls = [];
  const contents = {
    isDestroyed: () => false,
    reload: () => calls.push('reload'),
    reloadIgnoringCache: () => calls.push('reload-ignoring-cache'),
  };
  state.views.set('tab-1', { webContents: contents });
  state.failures.set('tab-1', 'Stale error');

  const { browserAction } = createPageCommands({
    electron: { shell: {} },
    clipboard: {},
    state,
    guard: {},
    send: () => {},
  });

  browserAction({ id: 'tab-1', action: 'reload' });
  assert.equal(state.failures.has('tab-1'), false);
  browserAction({ id: 'tab-1', action: 'reload-ignoring-cache' });
  assert.deepEqual(calls, ['reload', 'reload-ignoring-cache']);
});

test('createDesktopShortcut leaves Ctrl+R and F5 unblocked in main window so terminal/editor keep existing behavior', () => {
  const sent = [];
  const shortcut = createDesktopShortcut({
    win: { isFullScreen: () => false, setFullScreen() {} },
    send: (m) => sent.push(m),
  });
  let preventedR = false;
  shortcut({ preventDefault: () => { preventedR = true; } }, { type: 'keyDown', key: 'r', control: true, meta: false, shift: false, alt: false });
  let preventedF5 = false;
  shortcut({ preventDefault: () => { preventedF5 = true; } }, { type: 'keyDown', key: 'F5', control: false, meta: false, shift: false, alt: false });

  assert.equal(preventedR, false);
  assert.equal(preventedF5, false);
  assert.deepEqual(sent, []);
});

test('auth popup does not trigger parent tab reload via refresh shortcuts or desktop tab shortcuts', () => {
  const state = createBrowserViewState();
  const popupReloads = [];
  const shortcutCalls = [];
  const popupContents = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    setWindowOpenHandler() {},
    reload: () => popupReloads.push('reload'),
    reloadIgnoringCache: () => popupReloads.push('reload-ignoring-cache'),
  });
  state.popupOwners.set(popupContents, 'parent-tab-1');
  state.failures.set('parent-tab-1', 'Parent failure');

  const { guard } = createNavigationGuard({
    electron: { shell: {}, dialog: {} },
    win: {},
    send: () => {},
    backend: { current: () => ({ port: 45_000 }) },
    secure: {},
    state,
    layout: {},
    flushBrowserSession() {},
    desktopShortcut: (_e, input) => shortcutCalls.push(input),
  });
  guard(popupContents, 'chatgpt', false);

  let prevented = false;
  popupContents.emit('before-input-event', { preventDefault: () => { prevented = true; } }, {
    type: 'keyDown',
    key: 'F5',
    control: false,
    meta: false,
    shift: false,
    alt: false,
  });
  popupContents.emit('before-input-event', { preventDefault: () => { prevented = true; } }, {
    type: 'keyDown',
    key: 'w',
    code: 'KeyW',
    control: true,
    meta: false,
    shift: false,
    alt: false,
  });
  assert.equal(prevented, false);
  assert.deepEqual(popupReloads, []);
  assert.deepEqual(shortcutCalls, []);
  assert.equal(state.failures.has('parent-tab-1'), true);
});

test('applyLayout returns OS focus to main window when focus moves from embedded browser view to non-browser pane', () => {
  const state = createBrowserViewState();
  let childFocused = true;
  let winFocused = 0;
  const viewWebContents = {
    isDestroyed: () => false,
    isFocused: () => childFocused,
    focus: () => { childFocused = true; },
    invalidate() {},
    setBackgroundThrottling() {},
  };
  const view = {
    webContents: viewWebContents,
    setBounds() {},
    setVisible() {},
  };
  state.views.set('web-1', view);
  state.attachedViews.set('web-1', view);
  state.layoutFocusedId = 'web-1';

  const win = {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    getContentSize: () => [1200, 800],
    contentView: { addChildView() {}, removeChildView() {} },
    webContents: {
      isDestroyed: () => false,
      getZoomFactor: () => 1,
      focus: () => { winFocused += 1; childFocused = false; },
    },
  };

  const { applyLayout } = createViewLayout({ win, send: () => {}, state });

  // Case 1: Split pane stays visible (web-1 in left pane), focusedId switches to terminal pane (null native view)
  applyLayout({
    focusedId: null,
    viewport: { width: 1200, height: 800 },
    views: [{ id: 'web-1', bounds: { x: 0, y: 0, width: 600, height: 800 } }],
  });
  assert.equal(winFocused, 1, 'main window must regain OS focus when switching away from WebContentsView in split pane');

  // Case 2: Child view re-focused, then all child views hidden (e.g. switched away from browser tabs)
  childFocused = true;
  state.layoutFocusedId = 'web-1';
  applyLayout({
    focusedId: null,
    viewport: { width: 1200, height: 800 },
    views: [],
  });
  assert.equal(winFocused, 2, 'main window must regain OS focus when last focused child view hides');

  // Case 3: Multi-browser split layout where focused web-1 detaches while web-2 stays visible unfocused
  let child2Focused = false;
  const view2 = {
    webContents: {
      isDestroyed: () => false,
      isFocused: () => child2Focused,
      focus: () => { child2Focused = true; },
      invalidate() {},
      setBackgroundThrottling() {},
    },
    setBounds() {},
    setVisible() {},
  };
  childFocused = true;
  state.views.set('web-2', view2);
  state.attachedViews.set('web-1', view);
  state.attachedViews.set('web-2', view2);
  state.layoutFocusedId = 'web-1';
  applyLayout({
    focusedId: null,
    viewport: { width: 1200, height: 800 },
    views: [{ id: 'web-2', bounds: { x: 600, y: 0, width: 600, height: 800 } }],
  });
  assert.equal(winFocused, 3, 'main window must regain OS focus when focused web-1 detaches while web-2 stays visible');

  // Case 4: Overlay covers focused view without changing focusedId (focusChanged === false, view detached)
  childFocused = true;
  state.views.set('web-1', view);
  state.attachedViews.clear();
  state.attachedViews.set('web-1', view);
  state.layoutFocusedId = 'web-1';
  applyLayout({
    focusedId: 'web-1',
    viewport: { width: 1200, height: 800 },
    views: [],
  });
  assert.equal(winFocused, 4, 'main window must regain OS focus when overlay detaches focused WebContentsView even if focusedId is unchanged');

  // Case 5: Geometry update while focused view stays attached with focusChanged === false must NOT steal focus
  childFocused = true;
  state.attachedViews.set('web-1', view);
  state.layoutFocusedId = 'web-1';
  applyLayout({
    focusedId: 'web-1',
    viewport: { width: 1200, height: 800 },
    views: [{ id: 'web-1', bounds: { x: 0, y: 0, width: 1000, height: 800 } }],
  });
  assert.equal(winFocused, 4, 'normal geometry update keeping focused view attached must not steal focus back to main window');
});
