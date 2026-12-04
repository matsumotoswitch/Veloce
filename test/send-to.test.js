/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  SEND_TO_APPS_SETTING_KEY,
  parseSendToApps,
  splitSendToArgs,
  buildSendToLaunchPlans,
  isFileEntryForSendTo,
  getSelectedFilePathsForSendTo,
  executeSendToApp
} from '../src/renderer/renderer-file-ops.js';
import {
  openSendToAppsModal,
  closeSendToAppsModal,
  handleModalEscapeKey
} from '../src/renderer/renderer-dialogs.js';
import {
  ContextMenuManager,
  createSendToSubmenuElement,
  populateSendToSubmenu
} from '../src/renderer/renderer-context-menu.js';
import { SettingsStore, getSetting, setSetting } from '../src/common/settings-store.js';

const INDEX_HTML = fs.readFileSync(path.resolve(__dirname, '../src/index.html'), 'utf-8');

function mountSendToModalDom() {
  const parser = new DOMParser();
  const doc = parser.parseFromString(INDEX_HTML, 'text/html');
  const modal = doc.getElementById('send-to-apps-modal');
  document.body.innerHTML = '';
  document.body.appendChild(modal);
  return document.getElementById('send-to-apps-modal');
}

describe('Send-To Feature - Pure Helpers (Step 2)', () => {
  describe('parseSendToApps', () => {
    it('returns normalized array for valid JSON', () => {
      const json = JSON.stringify([
        {
          id: 'app-1',
          name: 'ペイント',
          path: 'C:\\Windows\\System32\\mspaint.exe',
          args: '',
          multiMode: 'each'
        },
        {
          id: 'app-2',
          name: 'GIMP',
          path: 'C:\\Program Files\\GIMP\\bin\\gimp.exe',
          args: '--new-instance',
          multiMode: 'batch'
        }
      ]);

      expect(parseSendToApps(json)).toEqual([
        {
          id: 'app-1',
          name: 'ペイント',
          path: 'C:\\Windows\\System32\\mspaint.exe',
          args: '',
          multiMode: 'each'
        },
        {
          id: 'app-2',
          name: 'GIMP',
          path: 'C:\\Program Files\\GIMP\\bin\\gimp.exe',
          args: '--new-instance',
          multiMode: 'batch'
        }
      ]);
    });

    it('returns empty array for broken JSON, non-array, or empty input', () => {
      expect(parseSendToApps('{broken json')).toEqual([]);
      expect(parseSendToApps('{"name":"x"}')).toEqual([]);
      expect(parseSendToApps('"hello"')).toEqual([]);
      expect(parseSendToApps('123')).toEqual([]);
      expect(parseSendToApps('')).toEqual([]);
      expect(parseSendToApps(null)).toEqual([]);
      expect(parseSendToApps(undefined)).toEqual([]);
    });

    it('falls back invalid multiMode to batch and filters out entries with empty name or path', () => {
      const json = JSON.stringify([
        { id: 'ok-1', name: 'Viewer', path: 'C:\\app.exe', args: 123, multiMode: 'invalid' },
        { id: 'no-name', name: '   ', path: 'C:\\a.exe', args: '', multiMode: 'each' },
        { id: 'no-path', name: 'NoPath', path: '', args: '', multiMode: 'batch' },
        null,
        'not-an-object',
        { name: 'AutoId', path: 'C:\\b.exe' }
      ]);

      const result = parseSendToApps(json);
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        id: 'ok-1',
        name: 'Viewer',
        path: 'C:\\app.exe',
        args: '',
        multiMode: 'batch'
      });
      expect(result[1].name).toBe('AutoId');
      expect(result[1].path).toBe('C:\\b.exe');
      expect(result[1].multiMode).toBe('batch');
      expect(result[1].id).toBeTruthy();
    });
  });

  describe('splitSendToArgs', () => {
    it('returns empty array for empty or whitespace-only string', () => {
      expect(splitSendToArgs('')).toEqual([]);
      expect(splitSendToArgs('   \t  ')).toEqual([]);
      expect(splitSendToArgs(null)).toEqual([]);
      expect(splitSendToArgs(undefined)).toEqual([]);
    });

    it('splits whitespace-separated arguments and preserves double-quoted spans without escape processing', () => {
      expect(splitSendToArgs('-a "C:\\My Tools\\opt"')).toEqual([
        '-a',
        'C:\\My Tools\\opt'
      ]);
      expect(splitSendToArgs('  --mode   fast  "file one.png"  --flag="a b" ')).toEqual([
        '--mode',
        'fast',
        'file one.png',
        '--flag=a b'
      ]);
    });
  });

  describe('buildSendToLaunchPlans', () => {
    const files = ['C:\\img\\a.png', 'C:\\img\\b.png'];

    it('creates a single launch plan with all files in batch mode', () => {
      const plans = buildSendToLaunchPlans(
        { args: '-a "C:\\My Tools\\opt"', multiMode: 'batch' },
        files
      );
      expect(plans).toEqual([
        {
          args: ['-a', 'C:\\My Tools\\opt'],
          files: ['C:\\img\\a.png', 'C:\\img\\b.png']
        }
      ]);
    });

    it('creates one launch plan per file in each mode', () => {
      const plans = buildSendToLaunchPlans(
        { args: '--single', multiMode: 'each' },
        files
      );
      expect(plans).toEqual([
        { args: ['--single'], files: ['C:\\img\\a.png'] },
        { args: ['--single'], files: ['C:\\img\\b.png'] }
      ]);
    });

    it('returns empty array for empty selection', () => {
      expect(buildSendToLaunchPlans({ args: '-x', multiMode: 'batch' }, [])).toEqual([]);
      expect(buildSendToLaunchPlans({ args: '-x', multiMode: 'each' }, [])).toEqual([]);
      expect(buildSendToLaunchPlans(null, files)).toEqual([]);
    });
  });

  describe('isFileEntryForSendTo & getSelectedFilePathsForSendTo', () => {
    it('excludes folder items and collects only file paths', async () => {
      expect(isFileEntryForSendTo({ path: 'C:\\a.png' })).toBe(true);
      expect(isFileEntryForSendTo({ path: 'C:\\dir', isDirectory: true })).toBe(false);
      expect(isFileEntryForSendTo({ path: 'C:\\dir', is_dir: true })).toBe(false);
      expect(isFileEntryForSendTo({ path: 'C:\\dir', isFolder: true })).toBe(false);
      expect(isFileEntryForSendTo({ path: 'C:\\dir', type: 'folder' })).toBe(false);

      const mockApi = {
        getFilesByIndices: vi.fn().mockResolvedValue([
          { path: 'C:\\a.png' },
          { path: 'C:\\subfolder', isDirectory: true },
          { path: 'C:\\b.webp' }
        ])
      };

      const paths = await getSelectedFilePathsForSendTo(new Set([0, 1, 2]), mockApi);
      expect(paths).toEqual(['C:\\a.png', 'C:\\b.webp']);
    });
  });

  describe('executeSendToApp', () => {
    it('continues remaining plans on partial failure and notifies failure count via toast', async () => {
      const launchMock = vi.fn()
        .mockRejectedValueOnce(new Error('not found'))
        .mockResolvedValueOnce(undefined);
      const toastMock = vi.fn();

      const res = await executeSendToApp(
        { name: 'ペイント', path: 'C:\\mspaint.exe', args: '', multiMode: 'each' },
        ['C:\\a.png', 'C:\\b.png'],
        { launchAppWithFiles: launchMock, showToast: toastMock }
      );

      expect(launchMock).toHaveBeenCalledTimes(2);
      expect(launchMock).toHaveBeenNthCalledWith(1, 'C:\\mspaint.exe', [], ['C:\\a.png']);
      expect(launchMock).toHaveBeenNthCalledWith(2, 'C:\\mspaint.exe', [], ['C:\\b.png']);
      expect(res).toEqual({ total: 2, succeeded: 1, failed: 1 });
      expect(toastMock).toHaveBeenCalledTimes(1);
      expect(toastMock.mock.calls[0][0]).toContain('ペイントを起動できませんでした');
      expect(toastMock.mock.calls[0][0]).toContain('1/2件失敗');
    });

    it('shows simple error toast when single launch fails', async () => {
      const launchMock = vi.fn().mockRejectedValue(new Error('ENOENT'));
      const toastMock = vi.fn();

      await executeSendToApp(
        { name: 'MissingApp', path: 'C:\\missing.exe', args: '-q', multiMode: 'batch' },
        ['C:\\a.png'],
        { launchAppWithFiles: launchMock, showToast: toastMock }
      );

      expect(toastMock).toHaveBeenCalledTimes(1);
      expect(toastMock.mock.calls[0][0]).toBe('MissingAppを起動できませんでした');
    });
  });
});

function resetSendToSetting() {
  if (SettingsStore && SettingsStore._cache) {
    delete SettingsStore._cache[SEND_TO_APPS_SETTING_KEY];
  }
  localStorage.removeItem(SEND_TO_APPS_SETTING_KEY);
}

describe('Send-To Apps Registration Dialog (Step 3)', () => {
  beforeEach(() => {
    resetSendToSetting();
    mountSendToModalDom();
    window.veloceAPI = {
      openExecutableDialog: vi.fn().mockResolvedValue('C:\\Windows\\System32\\mspaint.exe')
    };
  });

  afterEach(() => {
    closeSendToAppsModal();
    resetSendToSetting();
    vi.restoreAllMocks();
    delete window.veloceAPI;
  });

  it('opens dialog, adds an app, updates list and persists to setting immediately', () => {
    openSendToAppsModal();
    const modal = document.getElementById('send-to-apps-modal');
    expect(modal.classList.contains('show')).toBe(true);
    expect(document.getElementById('send-to-apps-list').textContent).toContain('登録されたアプリはありません');

    document.getElementById('send-to-name-input').value = 'ペイント';
    document.getElementById('send-to-path-input').value = 'C:\\Windows\\System32\\mspaint.exe';
    document.getElementById('send-to-args-input').value = '--flag "a b"';
    document.getElementById('send-to-mode-each').checked = true;
    document.getElementById('send-to-submit-btn').click();

    const rows = document.querySelectorAll('#send-to-apps-list .send-to-app-row');
    expect(rows).toHaveLength(1);
    expect(rows[0].querySelector('.send-to-app-name').textContent).toBe('ペイント');
    expect(rows[0].querySelector('.send-to-app-path').textContent).toBe('C:\\Windows\\System32\\mspaint.exe');

    const persisted = parseSendToApps(getSetting(SEND_TO_APPS_SETTING_KEY, '[]'));
    expect(persisted).toHaveLength(1);
    expect(persisted[0].name).toBe('ペイント');
    expect(persisted[0].path).toBe('C:\\Windows\\System32\\mspaint.exe');
    expect(persisted[0].args).toBe('--flag "a b"');
    expect(persisted[0].multiMode).toBe('each');
    expect(persisted[0].id).toBeTruthy();
  });

  it('edits an existing app preserving id and deletes an app persisting immediately', () => {
    setSetting(SEND_TO_APPS_SETTING_KEY, JSON.stringify([
      { id: 'fixed-id', name: 'Paint', path: 'C:\\mspaint.exe', args: '', multiMode: 'batch' }
    ]));

    openSendToAppsModal();
    const row = document.querySelector('.send-to-app-row');
    row.click();

    expect(document.getElementById('send-to-submit-btn').textContent).toBe('保存');
    expect(document.getElementById('send-to-name-input').value).toBe('Paint');

    document.getElementById('send-to-name-input').value = 'MS Paint';
    document.getElementById('send-to-mode-each').checked = true;
    document.getElementById('send-to-submit-btn').click();

    let persisted = parseSendToApps(getSetting(SEND_TO_APPS_SETTING_KEY, '[]'));
    expect(persisted).toHaveLength(1);
    expect(persisted[0].id).toBe('fixed-id');
    expect(persisted[0].name).toBe('MS Paint');
    expect(persisted[0].multiMode).toBe('each');

    // 削除ボタンクリック
    const deleteBtn = document.querySelector('.send-to-delete-btn');
    deleteBtn.click();

    expect(document.querySelectorAll('.send-to-app-row')).toHaveLength(0);
    persisted = parseSendToApps(getSetting(SEND_TO_APPS_SETTING_KEY, '[]'));
    expect(persisted).toEqual([]);
  });

  it('prevents saving when name or path is empty and shows inline validation error', () => {
    openSendToAppsModal();
    const errorEl = document.getElementById('send-to-form-error');

    // 両方空
    document.getElementById('send-to-submit-btn').click();
    expect(errorEl.classList.contains('is-hidden')).toBe(false);
    expect(errorEl.textContent).toContain('名前');
    expect(parseSendToApps(getSetting(SEND_TO_APPS_SETTING_KEY, '[]'))).toEqual([]);

    // 名前のみ入力（パス空）
    document.getElementById('send-to-name-input').value = 'TestApp';
    document.getElementById('send-to-path-input').value = '   ';
    document.getElementById('send-to-submit-btn').click();
    expect(errorEl.classList.contains('is-hidden')).toBe(false);
    expect(errorEl.textContent).toContain('プログラムのパス');
    expect(parseSendToApps(getSetting(SEND_TO_APPS_SETTING_KEY, '[]'))).toEqual([]);

    // パスのみ入力（名前空）
    document.getElementById('send-to-name-input').value = '';
    document.getElementById('send-to-path-input').value = 'C:\\test.exe';
    document.getElementById('send-to-submit-btn').click();
    expect(errorEl.classList.contains('is-hidden')).toBe(false);
    expect(errorEl.textContent).toContain('名前');
    expect(parseSendToApps(getSetting(SEND_TO_APPS_SETTING_KEY, '[]'))).toEqual([]);
  });

  it('closes dialog safely on Escape key and escapes XSS payloads in app name', () => {
    setSetting(SEND_TO_APPS_SETTING_KEY, JSON.stringify([
      { id: 'xss-1', name: '<img src=x onerror=alert(1)>', path: 'C:\\app.exe', args: '', multiMode: 'batch' }
    ]));

    openSendToAppsModal();
    const listEl = document.getElementById('send-to-apps-list');
    expect(listEl.querySelector('img')).toBeNull();
    expect(listEl.querySelector('.send-to-app-name').textContent).toBe('<img src=x onerror=alert(1)>');

    const closed = handleModalEscapeKey();
    expect(closed).toBe(true);
    expect(document.getElementById('send-to-apps-modal').classList.contains('show')).toBe(false);
  });

  it('fixes registered apps list height to 2.2 items with overflow-y auto so 3rd item triggers scrolling', () => {
    const dialogsCss = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/css/dialogs.css'),
      'utf-8'
    );
    expect(dialogsCss).toMatch(/\.send-to-apps-list\s*\{[^}]*--send-to-row-height:\s*48px/s);
    expect(dialogsCss).toMatch(/\.send-to-apps-list\s*\{[^}]*height:\s*calc\(var\(--send-to-row-height\)\s*\*\s*2\.2\s*\+\s*10px\)/s);
    expect(dialogsCss).toMatch(/\.send-to-apps-list\s*\{[^}]*overflow-y:\s*auto/s);
    expect(dialogsCss).toMatch(/\.send-to-apps-list\s*\{[^}]*scrollbar-gutter:\s*stable/s);
    expect(dialogsCss).toMatch(/\.send-to-app-row\s*\{[^}]*height:\s*var\(--send-to-row-height\)/s);
  });
});

describe('Send-To Context Menu Integration (Step 4)', () => {
  beforeEach(() => {
    resetSendToSetting();
    document.body.innerHTML = '<div id="context-menu"></div>';
  });

  afterEach(() => {
    resetSendToSetting();
    vi.restoreAllMocks();
    delete window.veloceAPI;
  });

  it('lists registered apps with separator + manage item and invokes launchAppWithFiles with expected args', async () => {
    const apps = [
      {
        id: 'app-batch',
        name: 'Editor',
        path: 'C:\\Tools\\editor.exe',
        args: '-o "C:\\My Opts\\cfg"',
        multiMode: 'batch'
      },
      {
        id: 'app-each',
        name: 'Paint',
        path: 'C:\\Windows\\System32\\mspaint.exe',
        args: '',
        multiMode: 'each'
      }
    ];
    setSetting(SEND_TO_APPS_SETTING_KEY, JSON.stringify(apps));

    const launchMock = vi.fn().mockResolvedValue(undefined);
    window.veloceAPI = { launchAppWithFiles: launchMock };

    const manager = new ContextMenuManager(document.getElementById('context-menu'));
    const sendToEl = createSendToSubmenuElement();
    const openSettingsSpy = vi.fn();

    manager.register('thumbnail-item', [
      {
        id: 'send-to',
        element: sendToEl,
        enabled: (ctx) => Boolean(ctx && ctx.hasSelectedFiles),
        beforeShow: (el, ctx) => {
          const loaded = parseSendToApps(getSetting(SEND_TO_APPS_SETTING_KEY, '[]'));
          populateSendToSubmenu(el, {
            apps: loaded,
            onSelectApp: async (app) => {
              await executeSendToApp(app, ctx.selectedFilePaths);
            },
            onOpenSettings: openSettingsSpy
          });
        }
      }
    ]);

    manager.show('thumbnail-item', {
      selectionSize: 2,
      selectedFilePaths: ['C:\\img\\1.png', 'C:\\img\\2.png'],
      hasSelectedFiles: true
    }, 100, 100);

    expect(sendToEl.classList.contains('disabled')).toBe(false);
    const submenu = sendToEl.querySelector('.send-to-submenu');
    const appItems = submenu.querySelectorAll('.send-to-app-item');
    expect(appItems).toHaveLength(2);
    expect(appItems[0].querySelector('.menu-label').textContent).toBe('Editor');
    expect(appItems[1].querySelector('.menu-label').textContent).toBe('Paint');
    expect(submenu.querySelectorAll('.menu-separator')).toHaveLength(1);
    expect(submenu.querySelector('.send-to-manage-item .menu-label').textContent).toBe('アプリを登録・編集…');

    // batch モードのアプリをクリック
    appItems[0].click();
    await Promise.resolve();
    expect(launchMock).toHaveBeenCalledTimes(1);
    expect(launchMock).toHaveBeenCalledWith(
      'C:\\Tools\\editor.exe',
      ['-o', 'C:\\My Opts\\cfg'],
      ['C:\\img\\1.png', 'C:\\img\\2.png']
    );

    // each モードのアプリをクリック
    launchMock.mockClear();
    appItems[1].click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(launchMock).toHaveBeenCalledTimes(2);
    expect(launchMock).toHaveBeenNthCalledWith(1, 'C:\\Windows\\System32\\mspaint.exe', [], ['C:\\img\\1.png']);
    expect(launchMock).toHaveBeenNthCalledWith(2, 'C:\\Windows\\System32\\mspaint.exe', [], ['C:\\img\\2.png']);

    // 「アプリを登録・編集…」をクリック
    submenu.querySelector('.send-to-manage-item').click();
    expect(openSettingsSpy).toHaveBeenCalledTimes(1);
  });

  it('shows only manage item without separator when no apps are registered', () => {
    const manager = new ContextMenuManager(document.getElementById('context-menu'));
    const sendToEl = createSendToSubmenuElement();

    manager.register('thumbnail-item', [
      {
        id: 'send-to',
        element: sendToEl,
        enabled: (ctx) => Boolean(ctx && ctx.hasSelectedFiles),
        beforeShow: (el) => {
          const loaded = parseSendToApps(getSetting(SEND_TO_APPS_SETTING_KEY, '[]'));
          populateSendToSubmenu(el, { apps: loaded });
        }
      }
    ]);

    manager.show('thumbnail-item', {
      selectionSize: 1,
      selectedFilePaths: ['C:\\img\\1.png'],
      hasSelectedFiles: true
    }, 50, 50);

    const submenu = sendToEl.querySelector('.send-to-submenu');
    expect(submenu.querySelectorAll('.send-to-app-item')).toHaveLength(0);
    expect(submenu.querySelectorAll('.menu-separator')).toHaveLength(0);
    expect(submenu.querySelectorAll('.send-to-manage-item')).toHaveLength(1);
    expect(submenu.querySelector('.send-to-manage-item .menu-label').textContent).toBe('アプリを登録・編集…');
  });

  it('disables Send-To menu item when selection contains no files (e.g. folder-only selection)', () => {
    const manager = new ContextMenuManager(document.getElementById('context-menu'));
    const sendToEl = createSendToSubmenuElement();

    manager.register('thumbnail-item', [
      {
        id: 'send-to',
        element: sendToEl,
        enabled: (ctx) => Boolean(ctx && ctx.hasSelectedFiles),
        beforeShow: (el) => {
          populateSendToSubmenu(el, { apps: [] });
        }
      }
    ]);

    manager.show('thumbnail-item', {
      selectionSize: 1,
      selectedFilePaths: [],
      hasSelectedFiles: false
    }, 50, 50);

    expect(sendToEl.classList.contains('disabled')).toBe(true);
    expect(sendToEl.disabled).toBe(true);
    expect(sendToEl.style.opacity).toBe('0.5');
    expect(sendToEl.style.pointerEvents).toBe('none');
  });

  it('uses compact 2-element flex layout for submenu items so labels are not squeezed by shortcut columns', () => {
    const sendToEl = createSendToSubmenuElement();
    populateSendToSubmenu(sendToEl, {
      apps: [{ id: 'a1', name: '秀丸', path: 'C:\\Hidemaru.exe', args: '', multiMode: 'batch' }]
    });

    const submenu = sendToEl.querySelector('.send-to-submenu');
    expect(submenu.querySelectorAll('.menu-shortcut')).toHaveLength(0);
    expect(submenu.querySelector('.send-to-app-item').children).toHaveLength(2);
    expect(submenu.querySelector('.send-to-manage-item').children).toHaveLength(2);

    const componentsCss = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/css/components.css'),
      'utf-8'
    );
    expect(componentsCss).toMatch(/\.send-to-submenu\s*\{[^}]*width:\s*max-content/s);
    expect(componentsCss).toMatch(/\.send-to-submenu\s+\.context-menu-item\s*\{[^}]*display:\s*flex/s);
  });

  it('registers delete-file before send-to in thumbnail-item context menu', () => {
    const rendererJs = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/renderer.js'),
      'utf-8'
    );
    const match = rendererJs.match(/contextMenuManager\.register\('thumbnail-item',\s*\[([\s\S]*?)\]\);/);
    expect(match).not.toBeNull();
    const block = match[1];
    const deleteIdx = block.indexOf("id: 'delete-file'");
    const sendToIdx = block.indexOf("id: 'send-to'");
    expect(deleteIdx).toBeGreaterThan(-1);
    expect(sendToIdx).toBeGreaterThan(deleteIdx);
  });
});
