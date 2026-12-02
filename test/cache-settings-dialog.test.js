/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  openCacheSettingsModal,
  closeCacheSettingsModal,
  formatCacheSizeDisplay,
  handleModalEscapeKey
} from '../src/renderer/renderer-dialogs.js';
import { uiManager } from '../src/renderer/renderer-ui.js';

const INDEX_HTML = fs.readFileSync(path.resolve(__dirname, '../src/index.html'), 'utf-8');

function mountCacheSettingsModalDom() {
  const parser = new DOMParser();
  const doc = parser.parseFromString(INDEX_HTML, 'text/html');
  const modal = doc.getElementById('cache-settings-modal');
  document.body.innerHTML = '';
  document.body.appendChild(modal);
  return document.getElementById('cache-settings-modal');
}

describe('Cache Settings Dialog & Data Folder Configuration', () => {
  beforeEach(() => {
    mountCacheSettingsModalDom();
    window.veloceAPI = {
      getDataFolderStatus: vi.fn().mockResolvedValue({
        effective_path: 'C:\\Users\\test\\AppData\\Local\\Veloce',
        default_path: 'C:\\Users\\test\\AppData\\Local\\Veloce',
        is_custom: false,
        fell_back: false
      }),
      getCacheInfo: vi.fn().mockResolvedValue({
        path: 'C:\\Users\\test\\AppData\\Local\\Veloce',
        totalSizeBytes: 52 * 1024 * 1024
      }),
      openCacheFolder: vi.fn(),
      pickDataFolder: vi.fn().mockResolvedValue(null),
      setDataFolder: vi.fn().mockResolvedValue({
        new_path: 'D:\\VeloceData',
        migrated: true,
        restart_required: true
      }),
      resetDataFolder: vi.fn().mockResolvedValue({
        new_path: 'C:\\Users\\test\\AppData\\Local\\Veloce',
        migrated: false,
        restart_required: true
      }),
      restartApp: vi.fn().mockResolvedValue(undefined)
    };
  });

  afterEach(() => {
    closeCacheSettingsModal();
    vi.restoreAllMocks();
    delete window.veloceAPI;
  });

  it('replaces the 3 cache toolbar buttons with a single gear icon button in index.html', () => {
    expect(INDEX_HTML).toContain('id="cache-settings-btn"');
    expect(INDEX_HTML).toContain('title="キャッシュ設定"');
    expect(INDEX_HTML).not.toContain('id="open-cache-btn"');
    expect(INDEX_HTML).not.toContain('id="clear-cache-btn"');
    expect(INDEX_HTML).not.toContain('id="audit-cache-btn"');
    expect(INDEX_HTML).toContain('id="cache-settings-modal"');
    expect(INDEX_HTML).toContain('id="cache-settings-close-btn"');
  });

  it('formats cache size into MB and GB cleanly', () => {
    expect(formatCacheSizeDisplay(0)).toBe('0.00 MB');
    expect(formatCacheSizeDisplay(10 * 1024 * 1024)).toBe('10.00 MB');
    expect(formatCacheSizeDisplay(2.5 * 1024 * 1024 * 1024)).toBe('2.50 GB');
    expect(formatCacheSizeDisplay(null)).toBe('-');
  });

  it('displays default folder path and size without custom badge or fallback warning', async () => {
    await openCacheSettingsModal();

    expect(document.getElementById('cache-settings-modal').classList.contains('show')).toBe(true);
    expect(document.getElementById('cache-folder-path').textContent).toBe('C:\\Users\\test\\AppData\\Local\\Veloce');
    expect(document.getElementById('cache-folder-size').textContent).toBe('キャッシュサイズ: 52.00 MB');
    expect(document.getElementById('cache-folder-status-badge').classList.contains('is-hidden')).toBe(true);
    expect(document.getElementById('cache-folder-fallback-warning').classList.contains('is-hidden')).toBe(true);
    expect(document.getElementById('cache-folder-reset-btn').classList.contains('is-hidden')).toBe(true);
  });

  it('displays custom badge and reset button when using a custom data folder', async () => {
    window.veloceAPI.getDataFolderStatus.mockResolvedValue({
      effective_path: 'D:\\VeloceData',
      default_path: 'C:\\Users\\test\\AppData\\Local\\Veloce',
      is_custom: true,
      fell_back: false
    });
    window.veloceAPI.getCacheInfo.mockResolvedValue({
      path: 'D:\\VeloceData',
      totalSizeBytes: 1.5 * 1024 * 1024 * 1024
    });

    await openCacheSettingsModal();

    expect(document.getElementById('cache-folder-path').textContent).toBe('D:\\VeloceData');
    expect(document.getElementById('cache-folder-size').textContent).toBe('キャッシュサイズ: 1.50 GB');
    expect(document.getElementById('cache-folder-status-badge').classList.contains('is-hidden')).toBe(false);
    expect(document.getElementById('cache-folder-reset-btn').classList.contains('is-hidden')).toBe(false);
    expect(document.getElementById('cache-folder-fallback-warning').classList.contains('is-hidden')).toBe(true);
  });

  it('displays fallback warning when fell_back is true', async () => {
    window.veloceAPI.getDataFolderStatus.mockResolvedValue({
      effective_path: 'C:\\Users\\test\\AppData\\Local\\Veloce',
      default_path: 'C:\\Users\\test\\AppData\\Local\\Veloce',
      is_custom: false,
      fell_back: true
    });

    await openCacheSettingsModal();

    expect(document.getElementById('cache-folder-fallback-warning').classList.contains('is-hidden')).toBe(false);
    expect(document.getElementById('cache-folder-status-badge').classList.contains('is-hidden')).toBe(true);
    expect(document.getElementById('cache-folder-reset-btn').classList.contains('is-hidden')).toBe(true);
  });

  it('wires the 3 existing cache operations inside the dialog and refreshes cache size', async () => {
    const onOpenCacheFolder = vi.fn();
    const onClearCache = vi.fn().mockImplementation(async () => {
      window.veloceAPI.getCacheInfo.mockResolvedValue({
        path: 'C:\\Users\\test\\AppData\\Local\\Veloce',
        totalSizeBytes: 0
      });
    });
    const onAuditCache = vi.fn().mockResolvedValue(undefined);

    await openCacheSettingsModal({ onOpenCacheFolder, onClearCache, onAuditCache });

    document.getElementById('cache-dialog-open-btn').click();
    expect(onOpenCacheFolder).toHaveBeenCalledTimes(1);

    document.getElementById('cache-dialog-clear-btn').click();
    await vi.waitFor(() => {
      expect(onClearCache).toHaveBeenCalledTimes(1);
      expect(document.getElementById('cache-folder-size').textContent).toBe('キャッシュサイズ: 0.00 MB');
    });

    document.getElementById('cache-dialog-audit-btn').click();
    await vi.waitFor(() => {
      expect(onAuditCache).toHaveBeenCalledTimes(1);
    });
  });

  it('transitions through pick -> confirm (migrate/fresh) -> restart prompt -> restartApp', async () => {
    window.veloceAPI.pickDataFolder.mockResolvedValueOnce('D:\\VeloceData');

    await openCacheSettingsModal();

    // 1. 変更… クリック -> 確認ビューへ遷移
    document.getElementById('cache-folder-change-btn').click();
    await vi.waitFor(() => {
      expect(document.getElementById('cache-settings-confirm-view').classList.contains('is-hidden')).toBe(false);
    });
    expect(document.getElementById('cache-settings-main-view').classList.contains('is-hidden')).toBe(true);
    expect(document.getElementById('cache-folder-target-path').textContent).toBe('D:\\VeloceData');
    expect(document.getElementById('cache-migrate-radio').checked).toBe(true);

    // 2. 新規開始を選択して適用 -> setDataFolder(path, false) が呼ばれ、再起動促しビューへ遷移
    document.getElementById('cache-fresh-radio').checked = true;
    document.getElementById('cache-migrate-radio').checked = false;
    window.veloceAPI.setDataFolder.mockResolvedValueOnce({
      new_path: 'D:\\VeloceData',
      migrated: false,
      restart_required: true
    });

    document.getElementById('cache-folder-apply-btn').click();
    await vi.waitFor(() => {
      expect(window.veloceAPI.setDataFolder).toHaveBeenCalledWith('D:\\VeloceData', false);
      expect(document.getElementById('cache-settings-restart-view').classList.contains('is-hidden')).toBe(false);
    });
    expect(document.getElementById('cache-folder-restart-message').textContent).toContain('D:\\VeloceData');

    // 3. 今すぐ再起動 -> restartApp が呼ばれる
    document.getElementById('cache-folder-restart-now-btn').click();
    await vi.waitFor(() => {
      expect(window.veloceAPI.restartApp).toHaveBeenCalledTimes(1);
    });
  });

  it('shows inline error on setDataFolder failure and allows returning to main view', async () => {
    window.veloceAPI.pickDataFolder.mockResolvedValueOnce('E:\\Occupied');
    window.veloceAPI.setDataFolder.mockRejectedValueOnce('既存のデータベースファイルが存在します');

    await openCacheSettingsModal();

    document.getElementById('cache-folder-change-btn').click();
    await vi.waitFor(() => {
      expect(document.getElementById('cache-settings-confirm-view').classList.contains('is-hidden')).toBe(false);
    });

    document.getElementById('cache-folder-apply-btn').click();
    await vi.waitFor(() => {
      const errEl = document.getElementById('cache-folder-error');
      expect(errEl.classList.contains('is-hidden')).toBe(false);
      expect(errEl.textContent).toContain('既存のデータベースファイルが存在します');
    });
    expect(document.getElementById('cache-settings-confirm-view').classList.contains('is-hidden')).toBe(false);

    document.getElementById('cache-folder-back-btn').click();
    expect(document.getElementById('cache-settings-main-view').classList.contains('is-hidden')).toBe(false);
    expect(document.getElementById('cache-settings-confirm-view').classList.contains('is-hidden')).toBe(true);
  });

  it('resets to default folder after confirmation and closes via Escape key', async () => {
    window.veloceAPI.getDataFolderStatus.mockResolvedValue({
      effective_path: 'D:\\VeloceData',
      default_path: 'C:\\Users\\test\\AppData\\Local\\Veloce',
      is_custom: true,
      fell_back: false
    });
    vi.spyOn(uiManager, 'showConfirm').mockResolvedValue(true);

    await openCacheSettingsModal();

    document.getElementById('cache-folder-reset-btn').click();
    await vi.waitFor(() => {
      expect(window.veloceAPI.resetDataFolder).toHaveBeenCalledTimes(1);
      expect(document.getElementById('cache-settings-restart-view').classList.contains('is-hidden')).toBe(false);
    });

    expect(handleModalEscapeKey()).toBe(true);
    expect(document.getElementById('cache-settings-modal').classList.contains('show')).toBe(false);
  });
});
