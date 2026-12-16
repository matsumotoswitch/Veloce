/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  shouldBlockBrowserShortcut,
  installBrowserShortcutBlocker,
  isContextMenuShortcutKey
} from '../src/common/browser-shortcuts.js';

describe('Browser Built-in Shortcut Blocker (src/common/browser-shortcuts.js)', () => {
  let disposeBlocker = null;

  beforeEach(() => {
    document.body.innerHTML = `
      <input type="text" id="test-input" value="sample text" />
      <textarea id="test-textarea">multi line</textarea>
      <div id="test-surface" tabindex="0"></div>
    `;
    disposeBlocker = installBrowserShortcutBlocker(window);
  });

  afterEach(() => {
    if (disposeBlocker) {
      disposeBlocker();
      disposeBlocker = null;
    }
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  describe('Blocked browser shortcuts call preventDefault in capture phase', () => {
    const blockedCases = [
      // ファンクションキー
      ['F3', { key: 'F3', code: 'F3' }],
      ['Shift+F3', { key: 'F3', code: 'F3', shiftKey: true }],
      ['F4', { key: 'F4', code: 'F4' }],
      ['Ctrl+F4', { key: 'F4', code: 'F4', ctrlKey: true }],
      ['Ctrl+F5', { key: 'F5', code: 'F5', ctrlKey: true }],
      ['Shift+F5', { key: 'F5', code: 'F5', shiftKey: true }],
      ['F6', { key: 'F6', code: 'F6' }],
      ['F7', { key: 'F7', code: 'F7' }],
      ['F8', { key: 'F8', code: 'F8' }],
      ['F9', { key: 'F9', code: 'F9' }],
      ['F10', { key: 'F10', code: 'F10' }],
      ['Alt+F10', { key: 'F10', code: 'F10', altKey: true }],
      ['Ctrl+F10', { key: 'F10', code: 'F10', ctrlKey: true }],
      ['Ctrl+Shift+F10', { key: 'F10', code: 'F10', ctrlKey: true, shiftKey: true }],
      ['Alt+Shift+F10', { key: 'F10', code: 'F10', altKey: true, shiftKey: true }],
      ['F12', { key: 'F12', code: 'F12' }],
      // Ctrl 系ブラウザ機能
      ['Ctrl+G', { key: 'g', code: 'KeyG', ctrlKey: true }],
      ['Ctrl+Shift+G', { key: 'G', code: 'KeyG', ctrlKey: true, shiftKey: true }],
      ['Ctrl+P', { key: 'p', code: 'KeyP', ctrlKey: true }],
      ['Ctrl+S', { key: 's', code: 'KeyS', ctrlKey: true }],
      ['Ctrl+O', { key: 'o', code: 'KeyO', ctrlKey: true }],
      ['Ctrl+N', { key: 'n', code: 'KeyN', ctrlKey: true }],
      ['Ctrl+Shift+N', { key: 'N', code: 'KeyN', ctrlKey: true, shiftKey: true }],
      ['Ctrl+T', { key: 't', code: 'KeyT', ctrlKey: true }],
      ['Ctrl+Shift+T', { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true }],
      ['Ctrl+W', { key: 'w', code: 'KeyW', ctrlKey: true }],
      ['Ctrl+R', { key: 'r', code: 'KeyR', ctrlKey: true }],
      ['Ctrl+Shift+R', { key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true }],
      ['Ctrl+U', { key: 'u', code: 'KeyU', ctrlKey: true }],
      ['Ctrl+J', { key: 'j', code: 'KeyJ', ctrlKey: true }],
      ['Ctrl+Shift+J', { key: 'J', code: 'KeyJ', ctrlKey: true, shiftKey: true }],
      ['Ctrl+H', { key: 'h', code: 'KeyH', ctrlKey: true }],
      ['Ctrl+D', { key: 'd', code: 'KeyD', ctrlKey: true }],
      ['Ctrl+E', { key: 'e', code: 'KeyE', ctrlKey: true }],
      ['Ctrl+K', { key: 'k', code: 'KeyK', ctrlKey: true }],
      ['Ctrl+Shift+I', { key: 'I', code: 'KeyI', ctrlKey: true, shiftKey: true }],
      ['Ctrl+Shift+C', { key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true }],
      ['Ctrl+Shift+B', { key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true }],
      ['Ctrl+Shift+Delete', { key: 'Delete', code: 'Delete', ctrlKey: true, shiftKey: true }],
      // タブ切替・ズーム
      ['Ctrl+0', { key: '0', code: 'Digit0', ctrlKey: true }],
      ['Ctrl+1', { key: '1', code: 'Digit1', ctrlKey: true }],
      ['Ctrl+5', { key: '5', code: 'Digit5', ctrlKey: true }],
      ['Ctrl+9', { key: '9', code: 'Digit9', ctrlKey: true }],
      ['Ctrl+Numpad0', { key: '0', code: 'Numpad0', ctrlKey: true }],
      ['Ctrl++', { key: '+', code: 'Equal', ctrlKey: true, shiftKey: true }],
      ['Ctrl+=', { key: '=', code: 'Equal', ctrlKey: true }],
      ['Ctrl+-', { key: '-', code: 'Minus', ctrlKey: true }],
      ['Ctrl+NumpadAdd', { key: '+', code: 'NumpadAdd', ctrlKey: true }],
      ['Ctrl+NumpadSubtract', { key: '-', code: 'NumpadSubtract', ctrlKey: true }],
      // Alt 系・ブラウザ専用キー
      ['Alt+Home', { key: 'Home', code: 'Home', altKey: true }],
      ['Alt+D', { key: 'd', code: 'KeyD', altKey: true }],
      ['Alt+E', { key: 'e', code: 'KeyE', altKey: true }],
      ['Alt+F', { key: 'f', code: 'KeyF', altKey: true }],
      ['BrowserBack', { key: 'BrowserBack', code: 'BrowserBack' }],
      ['BrowserForward', { key: 'BrowserForward', code: 'BrowserForward' }],
      ['BrowserSearch', { key: 'BrowserSearch', code: 'BrowserSearch' }]
    ];

    it.each(blockedCases)('should preventDefault and stopPropagation on %s', (_label, init) => {
      const surface = document.getElementById('test-surface');
      const bubbleSpy = vi.fn();
      window.addEventListener('keydown', bubbleSpy);

      try {
        const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
        expect(shouldBlockBrowserShortcut(event)).toBe(true);
        const pdSpy = vi.spyOn(event, 'preventDefault');
        surface.dispatchEvent(event);

        expect(pdSpy).toHaveBeenCalled();
        expect(event.defaultPrevented).toBe(true);
        expect(bubbleSpy).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener('keydown', bubbleSpy);
      }
    });

    it('should allow ContextMenu key and Shift+F10 through capture blocker while keeping F10 and Alt+F10 blocked', () => {
      const surface = document.getElementById('test-surface');
      const allowedCases = [
        ['ContextMenu', { key: 'ContextMenu', code: 'ContextMenu' }],
        ['Shift+F10', { key: 'F10', code: 'F10', shiftKey: true }]
      ];

      for (const [label, init] of allowedCases) {
        const bubbleSpy = vi.fn();
        window.addEventListener('keydown', bubbleSpy);
        try {
          const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
          expect(shouldBlockBrowserShortcut(event), `${label} should not be blocked`).toBe(false);
          expect(isContextMenuShortcutKey(event), `${label} should be recognized as menu key`).toBe(true);
          surface.dispatchEvent(event);

          expect(event.defaultPrevented, `${label} should not call preventDefault`).toBe(false);
          expect(bubbleSpy, `${label} should reach app bubble listeners`).toHaveBeenCalledTimes(1);
        } finally {
          window.removeEventListener('keydown', bubbleSpy);
        }
      }

      for (const [label, init] of [
        ['F10', { key: 'F10', code: 'F10' }],
        ['Alt+F10', { key: 'F10', code: 'F10', altKey: true }]
      ]) {
        const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
        expect(shouldBlockBrowserShortcut(event), `${label} must remain blocked`).toBe(true);
        expect(isContextMenuShortcutKey(event), `${label} must not be treated as Shift+F10`).toBe(false);
        surface.dispatchEvent(event);
        expect(event.defaultPrevented, `${label} should be prevented`).toBe(true);
      }
    });

    it('should allow ContextMenu and Shift+F10 inside input/textarea while still blocking F3, F7, F10, Alt+F10, F12, Ctrl+P, Ctrl+G, Alt+Home', () => {
      const input = document.getElementById('test-input');
      const textarea = document.getElementById('test-textarea');
      const targets = [input, textarea];
      const browserShortcuts = [
        { key: 'F3', code: 'F3' },
        { key: 'F7', code: 'F7' },
        { key: 'F10', code: 'F10' },
        { key: 'F10', code: 'F10', altKey: true },
        { key: 'F12', code: 'F12' },
        { key: 'g', code: 'KeyG', ctrlKey: true },
        { key: 'p', code: 'KeyP', ctrlKey: true },
        { key: 's', code: 'KeyS', ctrlKey: true },
        { key: 'r', code: 'KeyR', ctrlKey: true },
        { key: 'Home', code: 'Home', altKey: true }
      ];
      const editableMenuShortcuts = [
        { key: 'ContextMenu', code: 'ContextMenu' },
        { key: 'F10', code: 'F10', shiftKey: true }
      ];

      for (const el of targets) {
        el.focus();
        for (const init of browserShortcuts) {
          const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
          el.dispatchEvent(event);
          expect(event.defaultPrevented, `${init.key} should be prevented in ${el.tagName}`).toBe(true);
        }
        for (const init of editableMenuShortcuts) {
          const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
          el.dispatchEvent(event);
          expect(event.defaultPrevented, `${init.key} should be allowed in ${el.tagName}`).toBe(false);
        }
      }
    });
  });

  describe('Application shortcuts remain unblocked and reach app handlers', () => {
    const appShortcuts = [
      ['F1 (Help)', { key: 'F1', code: 'F1' }],
      ['F2 (Rename)', { key: 'F2', code: 'F2' }],
      ['F5 (Refresh)', { key: 'F5', code: 'F5' }],
      ['F11 (Viewer Fullscreen)', { key: 'F11', code: 'F11' }],
      ['Ctrl+F (Search focus)', { key: 'f', code: 'KeyF', ctrlKey: true }],
      ['Ctrl+A (Select all)', { key: 'a', code: 'KeyA', ctrlKey: true }],
      ['Ctrl+C (Copy)', { key: 'c', code: 'KeyC', ctrlKey: true }],
      ['Ctrl+Z (Undo)', { key: 'z', code: 'KeyZ', ctrlKey: true }],
      ['Ctrl+L (Address bar)', { key: 'l', code: 'KeyL', ctrlKey: true }],
      ['Alt+ArrowLeft (Back)', { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true }],
      ['Alt+ArrowRight (Forward)', { key: 'ArrowRight', code: 'ArrowRight', altKey: true }],
      ['Alt+ArrowUp (Parent)', { key: 'ArrowUp', code: 'ArrowUp', altKey: true }],
      ['Ctrl+Tab (Next tab)', { key: 'Tab', code: 'Tab', ctrlKey: true }],
      ['Ctrl+Shift+Tab (Prev tab)', { key: 'Tab', code: 'Tab', ctrlKey: true, shiftKey: true }],
      ['Ctrl+PageDown (Next tab)', { key: 'PageDown', code: 'PageDown', ctrlKey: true }],
      ['Ctrl+PageUp (Prev tab)', { key: 'PageUp', code: 'PageUp', ctrlKey: true }],
      ['Alt+F4 (OS close window)', { key: 'F4', code: 'F4', altKey: true }],
      ['Digit 3 (Rating)', { key: '3', code: 'Digit3' }],
      ['H (Help / Flip X)', { key: 'h', code: 'KeyH' }],
      ['D (Diff)', { key: 'd', code: 'KeyD' }],
      ['S (Video seekbar)', { key: 's', code: 'KeyS' }],
      ['I (Metadata overlay)', { key: 'i', code: 'KeyI' }],
      ['Escape', { key: 'Escape', code: 'Escape' }],
      ['Delete', { key: 'Delete', code: 'Delete' }]
    ];

    it.each(appShortcuts)('should allow %s to reach bubble-phase app listeners', (_label, init) => {
      const surface = document.getElementById('test-surface');
      const appHandler = vi.fn();
      window.addEventListener('keydown', appHandler);

      try {
        const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
        expect(shouldBlockBrowserShortcut(event)).toBe(false);
        surface.dispatchEvent(event);

        expect(event.defaultPrevented).toBe(false);
        expect(appHandler).toHaveBeenCalledTimes(1);
      } finally {
        window.removeEventListener('keydown', appHandler);
      }
    });
  });

  describe('Text editing shortcuts inside input and textarea are not interfered with', () => {
    const editingShortcuts = [
      ['Ctrl+A', { key: 'a', code: 'KeyA', ctrlKey: true }],
      ['Ctrl+C', { key: 'c', code: 'KeyC', ctrlKey: true }],
      ['Ctrl+V', { key: 'v', code: 'KeyV', ctrlKey: true }],
      ['Ctrl+X', { key: 'x', code: 'KeyX', ctrlKey: true }],
      ['Ctrl+Z', { key: 'z', code: 'KeyZ', ctrlKey: true }],
      ['Ctrl+Y', { key: 'y', code: 'KeyY', ctrlKey: true }],
      ['Ctrl+Shift+Z', { key: 'Z', code: 'KeyZ', ctrlKey: true, shiftKey: true }],
      ['Home', { key: 'Home', code: 'Home' }],
      ['End', { key: 'End', code: 'End' }],
      ['ArrowLeft', { key: 'ArrowLeft', code: 'ArrowLeft' }],
      ['ArrowRight', { key: 'ArrowRight', code: 'ArrowRight' }],
      ['ArrowUp', { key: 'ArrowUp', code: 'ArrowUp' }],
      ['ArrowDown', { key: 'ArrowDown', code: 'ArrowDown' }],
      ['Shift+ArrowLeft', { key: 'ArrowLeft', code: 'ArrowLeft', shiftKey: true }],
      ['Ctrl+ArrowRight', { key: 'ArrowRight', code: 'ArrowRight', ctrlKey: true }],
      ['Ctrl+Delete (word delete)', { key: 'Delete', code: 'Delete', ctrlKey: true }],
      ['Backspace', { key: 'Backspace', code: 'Backspace' }],
      ['Delete', { key: 'Delete', code: 'Delete' }]
    ];

    it.each(editingShortcuts)('should not prevent %s inside input or textarea', (_label, init) => {
      for (const el of [document.getElementById('test-input'), document.getElementById('test-textarea')]) {
        el.focus();
        const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
        el.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
      }
    });
  });

  describe('Ctrl+Wheel zoom suppression and viewer compatibility', () => {
    it('should preventDefault on Ctrl+Wheel without stopping propagation to bubble-phase viewer zoom', () => {
      const surface = document.getElementById('test-surface');
      const viewerWheelHandler = vi.fn();
      window.addEventListener('wheel', viewerWheelHandler);

      try {
        const ctrlWheel = new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true });
        surface.dispatchEvent(ctrlWheel);
        expect(ctrlWheel.defaultPrevented).toBe(true);
        expect(viewerWheelHandler).toHaveBeenCalledTimes(1);

        const plainWheel = new WheelEvent('wheel', { deltaY: 100, ctrlKey: false, bubbles: true, cancelable: true });
        surface.dispatchEvent(plainWheel);
        expect(plainWheel.defaultPrevented).toBe(false);
        expect(viewerWheelHandler).toHaveBeenCalledTimes(2);
      } finally {
        window.removeEventListener('wheel', viewerWheelHandler);
      }
    });
  });

  describe('Wiring and idempotency', () => {
    it('should be idempotent on repeated installation and cleanly removable via dispose', () => {
      const disposeAgain = installBrowserShortcutBlocker(window);
      expect(disposeAgain).toBe(disposeBlocker);

      disposeBlocker();
      disposeBlocker = null;

      const f3AfterDispose = new KeyboardEvent('keydown', { key: 'F3', code: 'F3', bubbles: true, cancelable: true });
      window.dispatchEvent(f3AfterDispose);
      expect(f3AfterDispose.defaultPrevented).toBe(false);
    });

    it('should be wired into both renderer.js and viewer.js', () => {
      const rendererSrc = fs.readFileSync(path.resolve(__dirname, '../src/renderer/renderer.js'), 'utf-8');
      const viewerSrc = fs.readFileSync(path.resolve(__dirname, '../src/viewer/viewer.js'), 'utf-8');
      expect(rendererSrc).toContain('installBrowserShortcutBlocker()');
      expect(viewerSrc).toContain('installBrowserShortcutBlocker()');
    });
  });
});
