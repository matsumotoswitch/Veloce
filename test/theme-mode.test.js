import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { UIManager } from '../src/renderer/renderer-ui.js';
import { appState } from '../src/renderer/renderer-state.js';
import {
  applyViewerTheme,
  handleThemeChangedEvent,
  syncViewerThemeFromStorage
} from '../src/viewer/viewer.js';

describe('Theme Architecture (Dual Theme: Dark & Light Mode Architecture)', () => {
  beforeEach(() => {
    document.documentElement.removeAttribute('data-theme');
    document.body.innerHTML = `
      <div data-tauri-drag-region class="titlebar">
        <div id="tab-bar">
          <div id="tab-container"></div>
          <div id="new-tab-btn" class="new-tab-btn"></div>
        </div>
        <div class="titlebar-controls">
          <div class="titlebar-button" id="titlebar-tab-list"></div>
          <div class="titlebar-divider"></div>
          <div class="titlebar-button" id="titlebar-theme-toggle"></div>
          <div class="titlebar-divider"></div>
          <div class="titlebar-button" id="titlebar-minimize"></div>
          <div class="titlebar-button" id="titlebar-maximize"></div>
          <div class="titlebar-button titlebar-close" id="titlebar-close"></div>
        </div>
      </div>
    `;
  });

  describe('Titlebar DOM & Controls (UI Layout)', () => {
    it('should have controls in strict order: tab-list, divider, theme-toggle, divider, minimize, maximize, close', () => {
      const controls = document.querySelector('.titlebar-controls');
      expect(controls).not.toBeNull();
      const children = Array.from(controls.children);

      expect(children.length).toBe(7);
      expect(children[0].id).toBe('titlebar-tab-list');
      expect(children[1].classList.contains('titlebar-divider')).toBe(true);
      expect(children[2].id).toBe('titlebar-theme-toggle');
      expect(children[3].classList.contains('titlebar-divider')).toBe(true);
      expect(children[4].id).toBe('titlebar-minimize');
      expect(children[5].id).toBe('titlebar-maximize');
      expect(children[6].id).toBe('titlebar-close');
    });

    it('should match index.html titlebar controls layout with theme toggle button and dividers', () => {
      const indexHtmlPath = path.resolve(__dirname, '../src/index.html');
      const htmlContent = fs.readFileSync(indexHtmlPath, 'utf-8');

      // titlebar-theme-toggle が存在すること
      expect(htmlContent).toContain('titlebar-theme-toggle');

      // titlebar-controls 内の順序が tab-list -> divider -> theme-toggle -> divider -> minimize -> maximize -> close であること
      const regex = /id="titlebar-tab-list"[\s\S]*?class="titlebar-divider"[\s\S]*?id="titlebar-theme-toggle"[\s\S]*?class="titlebar-divider"[\s\S]*?id="titlebar-minimize"[\s\S]*?id="titlebar-maximize"[\s\S]*?id="titlebar-close"/;
      expect(htmlContent).toMatch(regex);
    });
  });

  describe('UIManager Theme Handling (Dual Theme)', () => {
    it('should set data-theme="light" and update state when applyTheme("light") is called', () => {
      const ui = new UIManager(appState);
      ui.applyTheme('light');

      expect(document.documentElement.getAttribute('data-theme')).toBe('light');
      expect(ui.state.theme).toBe('light');
    });

    it('should remove data-theme and maintain dark mode when applyTheme("dark") is called', () => {
      const ui = new UIManager(appState);
      ui.applyTheme('light');
      ui.applyTheme('dark');

      expect(document.documentElement.getAttribute('data-theme')).toBeNull();
      expect(ui.state.theme).toBe('dark');
    });

    it('should operate safely without throwing when theme toggle button is absent in DOM', () => {
      const ui = new UIManager(appState);
      expect(() => {
        ui.applyTheme('dark');
        ui.applyTheme('light');
        ui.applyTheme();
      }).not.toThrow();
    });

    it('should toggle theme-switching class synchronously around data-theme change with forced reflow', () => {
      const ui = new UIManager(appState);
      const root = document.documentElement;
      const events = [];
      const origAdd = root.classList.add.bind(root.classList);
      const origRemove = root.classList.remove.bind(root.classList);
      const addSpy = vi.spyOn(root.classList, 'add').mockImplementation((...args) => {
        events.push(`add:${args.join(',')}:theme=${root.getAttribute('data-theme')}`);
        return origAdd(...args);
      });
      const removeSpy = vi.spyOn(root.classList, 'remove').mockImplementation((...args) => {
        events.push(`remove:${args.join(',')}:theme=${root.getAttribute('data-theme')}`);
        return origRemove(...args);
      });
      Object.defineProperty(root, 'offsetHeight', {
        configurable: true,
        get() {
          events.push(`reflow:switching=${root.classList.contains('theme-switching')}:theme=${root.getAttribute('data-theme')}`);
          return 0;
        }
      });

      try {
        ui.applyTheme('light');
        expect(events).toEqual([
          'add:theme-switching:theme=null',
          'reflow:switching=true:theme=light',
          'remove:theme-switching:theme=light'
        ]);
        expect(root.classList.contains('theme-switching')).toBe(false);

        events.length = 0;
        ui.applyTheme('dark');
        expect(events).toEqual([
          'add:theme-switching:theme=light',
          'reflow:switching=true:theme=null',
          'remove:theme-switching:theme=null'
        ]);
        expect(root.classList.contains('theme-switching')).toBe(false);
      } finally {
        addSpy.mockRestore();
        removeSpy.mockRestore();
        delete root.offsetHeight;
      }
    });
  });

  describe('Viewer Theme Handling (Independent Viewer Window)', () => {
    it('should toggle data-theme attribute on viewer window according to theme selection', () => {
      applyViewerTheme('light');
      expect(document.documentElement.getAttribute('data-theme')).toBe('light');

      applyViewerTheme('dark');
      expect(document.documentElement.getAttribute('data-theme')).toBeNull();
    });

    it('should toggle theme-switching class synchronously with forced reflow in applyViewerTheme', () => {
      const root = document.documentElement;
      const events = [];
      const origAdd = root.classList.add.bind(root.classList);
      const origRemove = root.classList.remove.bind(root.classList);
      const addSpy = vi.spyOn(root.classList, 'add').mockImplementation((...args) => {
        events.push(`add:${args.join(',')}:theme=${root.getAttribute('data-theme')}`);
        return origAdd(...args);
      });
      const removeSpy = vi.spyOn(root.classList, 'remove').mockImplementation((...args) => {
        events.push(`remove:${args.join(',')}:theme=${root.getAttribute('data-theme')}`);
        return origRemove(...args);
      });
      Object.defineProperty(root, 'offsetHeight', {
        configurable: true,
        get() {
          events.push(`reflow:switching=${root.classList.contains('theme-switching')}:theme=${root.getAttribute('data-theme')}`);
          return 0;
        }
      });

      try {
        applyViewerTheme('light');
        expect(events).toEqual([
          'add:theme-switching:theme=null',
          'reflow:switching=true:theme=light',
          'remove:theme-switching:theme=light'
        ]);
        expect(root.classList.contains('theme-switching')).toBe(false);

        events.length = 0;
        applyViewerTheme('dark');
        expect(events).toEqual([
          'add:theme-switching:theme=light',
          'reflow:switching=true:theme=null',
          'remove:theme-switching:theme=null'
        ]);
        expect(root.classList.contains('theme-switching')).toBe(false);
      } finally {
        addSpy.mockRestore();
        removeSpy.mockRestore();
        delete root.offsetHeight;
      }
    });
  });

  describe('CSS Theme Selectors & Tokens Integrity', () => {
    const baseCssPath = path.resolve(__dirname, '../src/common/css/base.css');
    const baseContent = fs.readFileSync(baseCssPath, 'utf-8');
    const variablesCssPath = path.resolve(__dirname, '../src/common/css/variables.css');
    const variablesContent = fs.readFileSync(variablesCssPath, 'utf-8');
    const layoutCssPath = path.resolve(__dirname, '../src/renderer/css/layout.css');
    const layoutContent = fs.readFileSync(layoutCssPath, 'utf-8');

    it('should disable transitions globally during theme-switching in base.css', () => {
      const switchingRuleMatch = baseContent.match(
        /html\.theme-switching\s+\*,\s*[\r\n]+html\.theme-switching\s+\*::before,\s*[\r\n]+html\.theme-switching\s+\*::after\s*\{([^}]+)\}/
      );
      expect(switchingRuleMatch).not.toBeNull();
      expect(switchingRuleMatch[1]).toMatch(/transition:\s*none\s*!important;/);
    });

    it('should define light theme overrides block in variables.css with Tokyo Night Light tokens', () => {
      const lightBlockMatch = variablesContent.match(/:root\[data-theme="light"\]\s*\{([^}]+)\}/);
      expect(lightBlockMatch).not.toBeNull();
      const lightBlock = lightBlockMatch[1];
      expect(lightBlock).toContain('--bg-color: #e1e2e7;');
      expect(lightBlock).toContain('--panel-bg: #d5d6db;');
      expect(lightBlock).toContain('--top-bar-bg: #d5d6db;');
      expect(lightBlock).toContain('--bookmark-bar-bg: #d5d6db;');
      expect(lightBlock).toContain('--tab-inactive-bg: #c4c8da;');
      expect(lightBlock).toContain('--titlebar-bg: #b6bbd0;');
      expect(lightBlock).toContain('--text-color: #171b2e;');
      expect(lightBlock).toContain('--text-rgb: 23, 27, 46;');
      expect(lightBlock).toContain('--text-light: #171b2e;');
      expect(lightBlock).toContain('--accent-color: #257e8c;');
      expect(lightBlock).toContain('--accent-rgb: 37, 126, 140;');
      expect(lightBlock).toContain('--accent-hover: #2e96a6;');
      expect(lightBlock).toContain('--accent-hover-rgb: 46, 150, 166;');
    });

    it('should configure light theme pane hierarchy and unified header/resizer rules in layout.css', () => {
      expect(layoutContent).toContain(':root[data-theme="light"] .pane-header');
      expect(layoutContent).toContain(':root[data-theme="light"] #file-table th');
      expect(layoutContent).toContain(':root[data-theme="light"] #thumbnail-controls');
      expect(layoutContent).toContain(':root[data-theme="light"] .resizer');
      expect(layoutContent).toContain(':root[data-theme="light"] .resizer-h');
      expect(layoutContent).toContain(':root[data-theme="light"] .resizer-toggle');
      expect(layoutContent).toContain(':root[data-theme="light"] #inspector-section');
      expect(layoutContent).toContain(':root[data-theme="light"] #tab-container .tab-item');
    });

    it('should configure light theme resizer and resizer-toggle hover/active highlight rules in layout.css', () => {
      expect(layoutContent).toContain(':root[data-theme="light"] .resizer:hover');
      expect(layoutContent).toContain(':root[data-theme="light"] .resizer-h:hover');
      expect(layoutContent).toContain(':root[data-theme="light"] .resizer-toggle:hover');
      expect(layoutContent).toContain('background: var(--accent-color) !important;');
      expect(layoutContent).toContain('color: var(--text-on-accent) !important;');
    });

    it('should define light theme selection/hover rules and share base #file-table tr.selected style with dark theme', () => {
      expect(layoutContent).not.toContain(':root[data-theme="light"] #file-table tr.selected');
      expect(layoutContent).not.toContain(':root[data-theme="light"] #file-table tr.selected td:first-child');
      const lightFileHoverMatch = layoutContent.match(/:root\[data-theme="light"\]\s+#file-table\s+tr:hover:not\(\.selected\)\s*\{([^}]+)\}/);
      expect(lightFileHoverMatch).not.toBeNull();
      expect(lightFileHoverMatch[1]).toContain('background-color: var(--accent-hover-tint) !important;');

      const lightTreeSelMatch = layoutContent.match(/:root\[data-theme="light"\]\s+#dir-tree\s+\.tree-item\.selected\s*\{([^}]+)\}/);
      expect(lightTreeSelMatch).not.toBeNull();
      expect(lightTreeSelMatch[1]).toContain('background-color: rgba(var(--accent-rgb), 0.25) !important;');

      const lightSmartSelMatch = layoutContent.match(/:root\[data-theme="light"\]\s+\.smart-folder-item\.selected\s*\{([^}]+)\}/);
      expect(lightSmartSelMatch).not.toBeNull();
      expect(lightSmartSelMatch[1]).toContain('background-color: rgba(var(--accent-rgb), 0.25) !important;');

      const lightTreeHoverMatch = layoutContent.match(/:root\[data-theme="light"\]\s+#dir-tree\s+\.tree-item:hover:not\(\.selected\)\s*\{([^}]+)\}/);
      expect(lightTreeHoverMatch).not.toBeNull();
      expect(lightTreeHoverMatch[1]).toContain('background-color: var(--accent-hover-tint) !important;');

      const lightSmartHoverMatch = layoutContent.match(/:root\[data-theme="light"\]\s+\.smart-folder-item:hover:not\(\.selected\)\s*\{([^}]+)\}/);
      expect(lightSmartHoverMatch).not.toBeNull();
      expect(lightSmartHoverMatch[1]).toContain('background-color: var(--accent-hover-tint) !important;');

      const lightBookmarkSelMatch = layoutContent.match(/:root\[data-theme="light"\]\s+\.bookmark-item\.selected\s*\{([^}]+)\}/);
      expect(lightBookmarkSelMatch).not.toBeNull();
      expect(lightBookmarkSelMatch[1]).toContain('background-color: rgba(var(--accent-rgb), 0.25) !important;');
      expect(lightBookmarkSelMatch[1]).toContain('color: var(--text-color) !important;');
      expect(lightBookmarkSelMatch[1]).not.toContain('#2e7de9');
      expect(lightBookmarkSelMatch[1]).not.toContain('#c4c8da');
      expect(layoutContent).toContain(':root[data-theme="light"] #search-container');
      expect(layoutContent).toContain(':root[data-theme="light"] .custom-select');
      expect(layoutContent).toContain('#bookmark-bar');
    });

    it('should define titlebar-theme-toggle rules in layout.css for CSS-driven icon switching', () => {
      expect(layoutContent).toContain('#titlebar-theme-toggle');
      expect(layoutContent).toContain(':root[data-theme="light"] #titlebar-theme-toggle .theme-icon-to-light');
      expect(layoutContent).toContain(':root[data-theme="light"] #titlebar-theme-toggle .theme-icon-to-dark');
    });

    it('should configure light theme tab-bar and bookmark-bar rules in layout.css', () => {
      expect(layoutContent).toContain(':root[data-theme="light"] #bookmark-bar');
      expect(layoutContent).toContain('background-color: var(--bookmark-bar-bg);');
      expect(layoutContent).toContain(':root[data-theme="light"] #tab-container .tab-item');
      const lightTabMatch = layoutContent.match(/:root\[data-theme="light"\]\s+#tab-container\s+\.tab-item\s*\{([^}]+)\}/);
      expect(lightTabMatch).not.toBeNull();
      expect(lightTabMatch[1]).toContain('color: var(--text-color) !important;');
      const lightTabHoverMatch = layoutContent.match(/:root\[data-theme="light"\]\s+#tab-container\s+\.tab-item:not\(\.active\):hover\s*\{([^}]+)\}/);
      expect(lightTabHoverMatch).not.toBeNull();
      expect(lightTabHoverMatch[1]).toContain('color: var(--text-color) !important;');
      const lightFileBodyMatch = layoutContent.match(/:root\[data-theme="light"\]\s+#file-table\s+tbody\s*\{([^}]+)\}/);
      expect(lightFileBodyMatch).not.toBeNull();
      expect(lightFileBodyMatch[1]).toContain('background: var(--bg-color);');
      const lightCenterBottomMatch = layoutContent.match(/:root\[data-theme="light"\]\s+#center-bottom\s*\{([^}]+)\}/);
      expect(lightCenterBottomMatch).not.toBeNull();
      expect(lightCenterBottomMatch[1]).toContain('background: var(--bg-color);');
      expect(layoutContent).toContain(':root[data-theme="light"] #tab-container .tab-item.active::after');
      const lightActiveTabMatch = layoutContent.match(/:root\[data-theme="light"\]\s+#tab-container\s+\.tab-item\.active\s*\{([^}]+)\}/);
      expect(lightActiveTabMatch).not.toBeNull();
      expect(lightActiveTabMatch[1]).toContain('background-color: var(--top-bar-bg) !important;');
      const lightActiveTabAfterMatch = layoutContent.match(/:root\[data-theme="light"\]\s+#tab-container\s+\.tab-item\.active::after\s*\{([^}]+)\}/);
      expect(lightActiveTabAfterMatch).not.toBeNull();
      expect(lightActiveTabAfterMatch[1]).toContain('background-color: var(--top-bar-bg) !important;');
      expect(layoutContent).not.toContain(':root[data-theme="light"] .bookmark-item:hover:not(.selected)');
      expect(layoutContent).toContain(':root[data-theme="light"] .titlebar #new-tab-btn');
      expect(layoutContent).toContain('opacity: 1 !important;');
      expect(layoutContent).toContain('border-left: 1px solid rgba(0, 0, 0, 0.08) !important;');
      expect(variablesContent).toContain('--titlebar-divider-color: rgba(0, 0, 0, 0.25);');
    });

    it('should align light theme address-bar, search-container, and custom-select with input-bg and border-color', () => {
      const lightAddressMatch = layoutContent.match(/:root\[data-theme="light"\]\s+#address-bar\s*\{([^}]+)\}/);
      expect(lightAddressMatch).not.toBeNull();
      expect(lightAddressMatch[1]).toContain('background: var(--input-bg);');
      expect(lightAddressMatch[1]).toContain('border: 1px solid var(--border-color);');

      const lightSearchMatch = layoutContent.match(/:root\[data-theme="light"\]\s+#search-container\s*\{([^}]+)\}/);
      expect(lightSearchMatch).not.toBeNull();
      expect(lightSearchMatch[1]).toContain('background: var(--input-bg);');
      expect(lightSearchMatch[1]).toContain('border: 1px solid var(--border-color);');
      expect(lightSearchMatch[1]).toContain('border-radius: var(--radius-sm);');
      expect(lightSearchMatch[1]).not.toContain('border-radius: 14px;');

      const lightSearchFocusMatch = layoutContent.match(/:root\[data-theme="light"\]\s+#search-container:focus-within\s*\{([^}]+)\}/);
      expect(lightSearchFocusMatch).not.toBeNull();
      expect(lightSearchFocusMatch[1]).toContain('background: var(--input-focus-bg);');

      const lightSelectMatch = layoutContent.match(/:root\[data-theme="light"\]\s+\.custom-select\s*\{([^}]+)\}/);
      expect(lightSelectMatch).not.toBeNull();
      expect(lightSelectMatch[1]).toContain('background-color: var(--input-bg);');
    });
  });

  describe('Dark Mode Core Token Integrity (Non-Regression)', () => {
    const variablesCssPath = path.resolve(__dirname, '../src/common/css/variables.css');
    const variablesContent = fs.readFileSync(variablesCssPath, 'utf-8');

    it('should define essential dark theme variables in :root', () => {
      expect(variablesContent).toContain('--bg-color: #080d0f;');
      expect(variablesContent).toContain('--panel-bg: #182529;');
      expect(variablesContent).toContain('--top-bar-bg: #22343a;');
      expect(variablesContent).toContain('--bookmark-bar-bg: var(--top-bar-bg);');
      expect(variablesContent).toContain('--text-color: #cddbe0;');
      expect(variablesContent).toContain('--prompt-bg: #000000;');
      expect(variablesContent).toContain('--border-color: #3b5057;');
      expect(variablesContent).toContain('--accent-color: #257e8c;');
      expect(variablesContent).toContain('--accent-rgb: 37, 126, 140;');
    });

    it('should define 4-step translucent accent tint tokens for unified interaction', () => {
      expect(variablesContent).toMatch(/--accent-subtle:\s*rgba\(var\(--accent-rgb\),\s*0\.12\);/);
      expect(variablesContent).toMatch(/--accent-hover-tint:\s*rgba\(var\(--accent-rgb\),\s*0\.25\);/);
      expect(variablesContent).toMatch(/--accent-active-tint:\s*rgba\(var\(--accent-rgb\),\s*0\.40\);/);
      expect(variablesContent).toMatch(/--accent-focus-ring:\s*rgba\(var\(--accent-rgb\),\s*0\.60\);/);
    });

    it('should define dialog and modal background tokens matching top-bar-bg and panel-bg hierarchy', () => {
      expect(variablesContent).toMatch(/--dialog-bg:\s*#22343a;/);
      expect(variablesContent).toMatch(/--modal-bg:\s*#22343a;/);
      expect(variablesContent).toMatch(/--input-bg:\s*#182529;/);
    });
  });

  describe('Bookmark Bar Height and Pane Position Consistency', () => {
    it('should have strictly synchronized height (28px) and border-box sizing', () => {
      const layoutCssPath = path.resolve(__dirname, '../src/renderer/css/layout.css');
      const layoutContent = fs.readFileSync(layoutCssPath, 'utf-8');

      // #bookmark-bar
      const baseBookmarkMatch = layoutContent.match(/(?:^|\n)#bookmark-bar\s*\{([^}]+)\}/);
      expect(baseBookmarkMatch).not.toBeNull();
      const baseRules = baseBookmarkMatch[1];
      expect(baseRules).toMatch(/height:\s*28px;/);
      expect(baseRules).toMatch(/min-height:\s*28px;/);
      expect(baseRules).toMatch(/max-height:\s*28px;/);
      expect(baseRules).toMatch(/box-sizing:\s*border-box;/);
      expect(baseRules).toMatch(/overflow:\s*hidden;/);

      // .bookmark-item のサイズ制限（親バーを押し広げない定義）
      const itemMatch = layoutContent.match(/(?:^|\n)\.bookmark-item\s*\{([^}]+)\}/);
      expect(itemMatch).not.toBeNull();
      const itemRules = itemMatch[1];
      expect(itemRules).toMatch(/height:\s*22px;/);
      expect(itemRules).toMatch(/max-height:\s*22px;/);
      expect(itemRules).toMatch(/box-sizing:\s*border-box;/);
    });

    it('should align light theme bookmark-item geometry (padding and border-radius) with dark theme', () => {
      const layoutCssPath = path.resolve(__dirname, '../src/renderer/css/layout.css');
      const layoutContent = fs.readFileSync(layoutCssPath, 'utf-8');

      const lightItemMatch = layoutContent.match(/:root\[data-theme="light"\]\s+\.bookmark-item\s*\{([^}]+)\}/);
      expect(lightItemMatch).not.toBeNull();
      const lightRules = lightItemMatch[1];

      // ダークテーマと一致する角丸と横パディング (4px/8px) を設定し、カプセル形状(11px)や横伸長(10px)を排除
      expect(lightRules).toMatch(/border-radius:\s*var\(--radius-xs\);/);
      expect(lightRules).toMatch(/padding:\s*0 8px;/);
      expect(lightRules).not.toContain('border-radius: 11px;');
      expect(lightRules).not.toContain('padding: 0 10px;');
    });
  });

  describe('Visual Style Unification across Components', () => {
    const layoutCssPath = path.resolve(__dirname, '../src/renderer/css/layout.css');
    const layoutContent = fs.readFileSync(layoutCssPath, 'utf-8');
    const componentsCssPath = path.resolve(__dirname, '../src/renderer/css/components.css');
    const componentsContent = fs.readFileSync(componentsCssPath, 'utf-8');

    it('should have plain text smart-folder-count without pill background or padding', () => {
      const baseCountMatch = layoutContent.match(/(?:^|\n)\.smart-folder-count\s*\{([^}]+)\}/);
      expect(baseCountMatch).not.toBeNull();
      expect(baseCountMatch[1]).toMatch(/background:\s*transparent;/);
      expect(baseCountMatch[1]).toMatch(/padding:\s*0;/);
      expect(baseCountMatch[1]).toMatch(/border-radius:\s*0;/);
    });

    it('should not have left accent bar (box-shadow) on #file-table tr.selected', () => {
      const darkRowMatch = layoutContent.match(/(?:^|\n)#file-table\s+tr\.selected\s*\{([^}]+)\}/);
      expect(darkRowMatch).not.toBeNull();
      expect(darkRowMatch[1]).not.toContain('box-shadow');
    });

    it('should scope virtual-scroll list spacer rules under #file-table to override #file-table td padding and border', () => {
      const thumbnailCssPath = path.resolve(__dirname, '../src/renderer/css/thumbnail.css');
      const thumbnailContent = fs.readFileSync(thumbnailCssPath, 'utf-8');

      const spacerRowMatch = thumbnailContent.match(/#file-table\s+\.list-spacer-row\s*\{([^}]+)\}/);
      expect(spacerRowMatch).not.toBeNull();
      expect(spacerRowMatch[1]).toMatch(/border:\s*none;/);
      expect(spacerRowMatch[1]).toMatch(/padding:\s*0;/);

      const spacerCellMatch = thumbnailContent.match(/#file-table\s+\.list-spacer-cell\s*\{([^}]+)\}/);
      expect(spacerCellMatch).not.toBeNull();
      expect(spacerCellMatch[1]).toMatch(/padding:\s*0;/);
      expect(spacerCellMatch[1]).toMatch(/border:\s*none;/);
    });

    it('should set var(--bg-color) background on #thumbnail-controls .custom-select to distinguish from header panel-bg', () => {
      const thumbnailCssPath = path.resolve(__dirname, '../src/renderer/css/thumbnail.css');
      const thumbnailContent = fs.readFileSync(thumbnailCssPath, 'utf-8');

      const thumbSelectMatch = thumbnailContent.match(/#thumbnail-controls\s+\.custom-select\s*\{([^}]+)\}/);
      expect(thumbSelectMatch).not.toBeNull();
      expect(thumbSelectMatch[1]).toMatch(/background-color:\s*var\(--bg-color\);/);
      expect(thumbSelectMatch[1]).toMatch(/height:\s*20px;/);
      expect(thumbSelectMatch[1]).toMatch(/width:\s*160px\s*!important;/);
      expect(thumbSelectMatch[1]).toMatch(/border:\s*1px solid var\(--border-color\);/);
    });

    it('should eliminate vertical borders on #file-table th and td', () => {
      const baseCellsMatch = layoutContent.match(/(?:^|\n)#file-table\s+th,\s*[\r\n]+#file-table\s+td\s*\{([^}]+)\}/);
      expect(baseCellsMatch).not.toBeNull();
      expect(baseCellsMatch[1]).toMatch(/border-right:\s*none;/);
    });

    it('should maintain natural transparent placement for thumbnail items without cards or borders', () => {
      const thumbMatch = componentsContent.match(/(?:^|\n)\.thumbnail-item\s*\{([^}]+)\}/);
      expect(thumbMatch).not.toBeNull();
      expect(thumbMatch[1]).not.toContain('box-shadow: 0 1px 3px');
      expect(thumbMatch[1]).not.toContain('background-color: #');
    });

    it('should set var(--panel-bg) background for search-container and custom-select', () => {
      const searchMatch = layoutContent.match(/(?:^|\n)#search-container\s*\{([^}]+)\}/);
      expect(searchMatch).not.toBeNull();
      expect(searchMatch[1]).toMatch(/background:\s*var\(--panel-bg\);/);

      const selectMatch = componentsContent.match(/(?:^|\n)\.custom-select\s*\{([^}]+)\}/);
      expect(selectMatch).not.toBeNull();
      expect(selectMatch[1]).toMatch(/background-color:\s*var\(--panel-bg\);/);
    });
  });

  describe('Standalone Viewer Theme Tokens Integration', () => {
    const variablesCssPath = path.resolve(__dirname, '../src/common/css/variables.css');
    const variablesContent = fs.readFileSync(variablesCssPath, 'utf-8');
    const viewerCssPath = path.resolve(__dirname, '../src/viewer/viewer.css');
    const viewerContent = fs.readFileSync(viewerCssPath, 'utf-8');

    it('should define standalone viewer overlay and control tokens in variables.css for both dark and light themes', () => {
      // Dark theme tokens
      expect(variablesContent).toContain('--viewer-header-gradient:');
      expect(variablesContent).toContain('--viewer-title-shadow:');
      expect(variablesContent).toContain('--viewer-info-shadow:');
      expect(variablesContent).toContain('--viewer-icon-shadow:');
      expect(variablesContent).toContain('--viewer-controls-bg:');
      expect(variablesContent).toContain('--viewer-controls-color:');

      // Light theme tokens
      const lightThemeMatch = variablesContent.match(/:root\[data-theme="light"\]\s*\{([^}]+)\}/);
      expect(lightThemeMatch).not.toBeNull();
      const lightRules = lightThemeMatch[1];
      expect(lightRules).toContain('--viewer-header-gradient:');
      expect(lightRules).toContain('--viewer-title-shadow:');
      expect(lightRules).toContain('--viewer-info-shadow:');
      expect(lightRules).toContain('--viewer-icon-shadow:');
      expect(lightRules).toContain('--viewer-controls-bg:');
      expect(lightRules).toContain('--viewer-controls-color:');
    });

    it('should use tokens in viewer.css and eliminate all :root[data-theme="light"] overrides', () => {
      expect(viewerContent).toContain('var(--viewer-header-gradient)');
      expect(viewerContent).toContain('var(--viewer-title-shadow)');
      expect(viewerContent).toContain('var(--viewer-info-shadow)');
      expect(viewerContent).toContain('var(--viewer-icon-shadow)');
      expect(viewerContent).toContain('var(--viewer-controls-bg)');
      expect(viewerContent).toContain('var(--viewer-controls-color)');
      expect(viewerContent).not.toContain(':root[data-theme="light"]');
    });

    it('should preserve light translucent viewer header gradient with bright gold star and subtle contour while keeping dark viewer header and dark-pill thumbnail badges intact', () => {
      const dialogsCssPath = path.resolve(__dirname, '../src/renderer/css/dialogs.css');
      const dialogsContent = fs.readFileSync(dialogsCssPath, 'utf-8');
      const componentsCssPath = path.resolve(__dirname, '../src/renderer/css/components.css');
      const componentsContent = fs.readFileSync(componentsCssPath, 'utf-8');

      const darkRootMatch = variablesContent.match(/:root\s*\{([^}]+)\}/);
      const lightThemeMatch = variablesContent.match(/:root\[data-theme="light"\]\s*\{([^}]+)\}/);
      expect(darkRootMatch).not.toBeNull();
      expect(lightThemeMatch).not.toBeNull();
      const darkRules = darkRootMatch[1];
      const lightRules = lightThemeMatch[1];

      // 1. ライトモードのビューア上部ヘッダーが元の半透明グラデーション（不透明白帯ではない）＋暗色文字・白系シャドウを維持すること
      expect(lightRules).toContain('--viewer-header-gradient: linear-gradient(to bottom, rgba(213, 214, 219, 0.88) 0%, rgba(213, 214, 219, 0.45) 60%, rgba(213, 214, 219, 0) 100%);');
      expect(lightRules).toContain('--viewer-title-shadow: 0 1px 2px rgba(255, 255, 255, 0.95), 0 0 6px rgba(255, 255, 255, 0.8);');
      expect(lightRules).toContain('--viewer-info-shadow: 0 1px 2px rgba(255, 255, 255, 0.95);');
      expect(lightRules).toContain('--viewer-icon-shadow: drop-shadow(0 1px 1px rgba(255, 255, 255, 0.8));');
      expect(lightRules).toContain('--viewer-controls-bg: rgba(233, 233, 237, 0.75);');
      expect(lightRules).toContain('--viewer-controls-color: var(--text-color);');
      expect(lightRules).not.toContain('--viewer-header-bg:');

      // 2. ビューアのレーティングスターは両テーマ共通で明るい金色 (#e6c762) を維持し、ライトモードでは細い輪郭と薄い影で補助すること
      expect(darkRules).toContain('--overlay-gold: #e6c762;');
      expect(darkRules).toContain('--overlay-gold-glow: #e6c762cc;');
      expect(darkRules).toContain('--overlay-gold-glow-soft: #e6c76299;');
      expect(darkRules).toContain('--viewer-rating-star-color: var(--overlay-gold);');
      expect(darkRules).toContain('--viewer-rating-star-stroke: none;');
      expect(darkRules).toContain('--viewer-rating-star-shadow: var(--viewer-icon-shadow);');
      expect(lightRules).not.toContain('--overlay-gold:');
      expect(lightRules).not.toContain('--viewer-rating-star-color:');
      expect(lightRules).toContain('--viewer-rating-star-stroke: rgba(154, 109, 14, 0.75);');
      expect(lightRules).toContain('--viewer-rating-star-shadow: drop-shadow(0 1px 1px rgba(120, 82, 8, 0.22));');

      // 3. ダークモードのビューアヘッダー定義が従来通り維持されていること
      expect(darkRules).toContain('--viewer-header-gradient: linear-gradient(to bottom, rgba(0, 0, 0, 0.65) 0%, rgba(0, 0, 0, 0.35) 60%, rgba(0, 0, 0, 0) 100%);');
      expect(darkRules).toContain('--viewer-title-shadow: 0 1px 3px rgba(0, 0, 0, 0.95), 0 2px 6px rgba(0, 0, 0, 0.75);');
      expect(darkRules).toContain('--viewer-info-shadow: 0 1px 3px rgba(0, 0, 0, 0.9), 0 2px 6px rgba(0, 0, 0, 0.75);');
      expect(darkRules).toContain('--viewer-icon-shadow: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.7));');
      expect(darkRules).toContain('--viewer-controls-bg: rgba(0, 0, 0, 0.4);');
      expect(darkRules).toContain('--viewer-controls-color: var(--text-light);');

      // 4. viewer.css のレーティングスターが明るい金色塗りを保ったまま外側細輪郭 (paint-order: stroke fill) と補助影を適用すること
      const viewerStarMatch = viewerContent.match(/\.viewer-rating-display\s+\.rating-star-icon\s*\{([^}]+)\}/);
      expect(viewerStarMatch).not.toBeNull();
      expect(viewerStarMatch[1]).toMatch(/fill:\s*var\(--viewer-rating-star-color\);/);
      expect(viewerStarMatch[1]).toMatch(/stroke:\s*var\(--viewer-rating-star-stroke\);/);
      expect(viewerStarMatch[1]).toMatch(/paint-order:\s*stroke\s+fill;/);
      expect(viewerStarMatch[1]).toMatch(/filter:\s*var\(--viewer-rating-star-shadow\);/);
      expect(viewerStarMatch[1]).not.toContain('rgba(0, 0, 0');

      // 5. サムネイル上のオーバーレイバッジ（rating-badge / media-badge / thumbnail-label）は両テーマ共通で暗いピル＋明るい金色スターを維持すること
      expect(dialogsContent).not.toContain('.viewer-rating-display .rating-star-icon');
      expect(dialogsContent).toMatch(/\.rating-badge\s*\{[^}]*background-color:\s*rgba\(0,\s*0,\s*0,\s*0\.45\);[^}]*color:\s*var\(--text-on-overlay\);/);
      expect(dialogsContent).toMatch(/\.rating-badge\s+svg\s*\{[^}]*fill:\s*var\(--overlay-gold\);/);
      expect(dialogsContent).toMatch(/@keyframes\s+rating-pop[\s\S]*?var\(--overlay-gold-glow\)/);
      expect(dialogsContent).toMatch(/@keyframes\s+rating-hide[\s\S]*?var\(--overlay-gold-glow-soft\)/);
      expect(dialogsContent).toMatch(/\.media-badge\s*\{[^}]*background-color:\s*rgba\(0,\s*0,\s*0,\s*0\.45\);[^}]*color:\s*var\(--text-on-overlay\);/);
      expect(componentsContent).toMatch(/\.thumbnail-label\s*\{[^}]*background-color:\s*rgba\(0,\s*0,\s*0,\s*0\.45\);[^}]*color:\s*var\(--text-on-overlay\);/);

      // 6. 画像外のライトテーマ（一覧表の .rating-star-icon や --glow-gold 等）は維持されること
      expect(lightRules).toContain('--glow-gold: #b8860b;');
      expect(dialogsContent).toMatch(/(?:^|\n)\.rating-star-icon\s*\{[^}]*fill:\s*var\(--glow-gold\);/);
    });
  });

  describe('Viewer Theme Follow Synchronization (Tauri Event & Focus Fallback)', () => {
    it('should emit Tauri theme-changed event via preload.js and wire it after setSetting in renderer.js', async () => {
      const emitMock = vi.fn().mockResolvedValue(undefined);
      const origTauri = window.__TAURI__;
      const origVeloceAPI = window.veloceAPI;

      try {
        window.__TAURI__ = {
          invoke: vi.fn(),
          convertFileSrc: vi.fn((p) => p),
          event: {
            listen: vi.fn(),
            emit: emitMock
          },
          window: {
            appWindow: {}
          }
        };

        const preloadPath = path.resolve(__dirname, '../src/common/preload.js');
        const preloadCode = fs.readFileSync(preloadPath, 'utf-8');
        new Function(preloadCode)();

        expect(typeof window.veloceAPI.emitThemeChanged).toBe('function');
        await window.veloceAPI.emitThemeChanged('light');
        await window.veloceAPI.emitThemeChanged('dark');

        expect(emitMock).toHaveBeenNthCalledWith(1, 'theme-changed', { theme: 'light' });
        expect(emitMock).toHaveBeenNthCalledWith(2, 'theme-changed', { theme: 'dark' });
      } finally {
        window.__TAURI__ = origTauri;
        window.veloceAPI = origVeloceAPI;
      }

      // renderer.js で setSetting('theme', nextTheme) の直後に theme-changed が発信されること
      const rendererPath = path.resolve(__dirname, '../src/renderer/renderer.js');
      const rendererCode = fs.readFileSync(rendererPath, 'utf-8');
      expect(rendererCode).toMatch(
        /setSetting\('theme',\s*nextTheme\);[\s\S]*?(?:emitThemeChanged\(nextTheme\)|emit\('theme-changed',\s*\{\s*theme:\s*nextTheme\s*\}\))/
      );
    });

    it('should apply viewer theme when receiving Tauri theme-changed event', async () => {
      // 直接ハンドラ呼び出しでの切替確認
      handleThemeChangedEvent({ payload: { theme: 'light' } });
      expect(document.documentElement.getAttribute('data-theme')).toBe('light');

      handleThemeChangedEvent({ payload: { theme: 'dark' } });
      expect(document.documentElement.getAttribute('data-theme')).toBeNull();

      // DOMContentLoaded 時に listen('theme-changed', ...) が登録され、コールバックで適用されること
      const listeners = new Map();
      const origTauri = window.__TAURI__;
      const origVeloceAPI = window.veloceAPI;
      try {
        window.__TAURI__ = {
          event: {
            listen: vi.fn((eventName, cb) => {
              listeners.set(eventName, cb);
              return Promise.resolve(() => {});
            })
          }
        };
        window.veloceAPI = {
          convertFileSrc: (p) => `asset://localhost/${encodeURIComponent(p)}`,
          showWindow: vi.fn().mockResolvedValue(true),
          isViewerMaximized: vi.fn().mockResolvedValue(false),
          getAllRatings: vi.fn().mockResolvedValue({}),
          getViewerImage: vi.fn().mockResolvedValue(null),
          getVideoServerPort: vi.fn().mockResolvedValue(1234),
          getVideoServerToken: vi.fn().mockResolvedValue('test'),
          notifyViewerPoolReady: vi.fn().mockResolvedValue(undefined)
        };
        window.dispatchEvent(new Event('DOMContentLoaded'));
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(listeners.has('theme-changed')).toBe(true);
        listeners.get('theme-changed')({ payload: { theme: 'light' } });
        expect(document.documentElement.getAttribute('data-theme')).toBe('light');

        listeners.get('theme-changed')({ payload: { theme: 'dark' } });
        expect(document.documentElement.getAttribute('data-theme')).toBeNull();
      } finally {
        window.__TAURI__ = origTauri;
        window.veloceAPI = origVeloceAPI;
      }
    });

    it('should re-apply stored theme from SettingsStore on window focus and visibilitychange (visible)', () => {
      const origSettingsStore = window.SettingsStore;
      let storedTheme = 'light';
      const origVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');

      try {
        window.SettingsStore = {
          getItem: vi.fn((key) => (key === 'theme' ? storedTheme : null))
        };

        // 初期ダーク状態で focus イベント発火 -> SettingsStore の 'light' が適用される
        applyViewerTheme('dark');
        expect(document.documentElement.getAttribute('data-theme')).toBeNull();

        window.dispatchEvent(new Event('focus'));
        expect(document.documentElement.getAttribute('data-theme')).toBe('light');

        // hidden 状態の visibilitychange では再適用されない
        storedTheme = 'dark';
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => 'hidden'
        });
        document.dispatchEvent(new Event('visibilitychange'));
        expect(document.documentElement.getAttribute('data-theme')).toBe('light');

        // visible 状態の visibilitychange で 'dark' が再適用される
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => 'visible'
        });
        document.dispatchEvent(new Event('visibilitychange'));
        expect(document.documentElement.getAttribute('data-theme')).toBeNull();

        // syncViewerThemeFromStorage 単体でも保存済みテーマを返すこと
        storedTheme = 'light';
        expect(syncViewerThemeFromStorage()).toBe('light');
        expect(document.documentElement.getAttribute('data-theme')).toBe('light');
      } finally {
        window.SettingsStore = origSettingsStore;
        if (origVisibilityDescriptor) {
          Object.defineProperty(document, 'visibilityState', origVisibilityDescriptor);
        } else {
          delete document.visibilityState;
        }
      }
    });
  });
});
