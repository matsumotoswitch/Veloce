import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { appState } from '../src/renderer/renderer-state.js';
import { uiManager } from '../src/renderer/renderer-ui.js';
import {
  initSmartFolders,
  updateDuplicatesSmartFolderCountUI,
  DUPLICATES_VIRTUAL_PATH
} from '../src/renderer/renderer-smart-folder.js';
import {
  createDuplicatesController,
  resolveDuplicateMemberThumbnail,
  DUPLICATE_KEEP_PRIORITY_FOLDERS_KEY,
  BULK_DELETE_PREVIEW_SAMPLE_LIMIT,
  getFormatPriorityRank,
  getEffectiveTimestamp,
  chooseKeepMemberPath,
  applyKeepRulesToGroups,
  buildBulkDeletePreview
} from '../src/renderer/renderer-duplicates.js';
import { SettingsStore, getSetting } from '../src/common/settings-store.js';
import {
  isAddressBarEditable,
  parsePathToSegments,
  resolveAddressBarTarget
} from '../src/renderer/renderer-address-bar.js';
import {
  checkPathExists,
  getParentDirectory
} from '../src/common/path-utils.js';

function setupBaseDom() {
  document.body.innerHTML = `
    <div id="smart-folders-section">
      <div class="pane-header">スマートフォルダ</div>
      <div id="smart-folders-list"></div>
    </div>
    <div id="center-pane">
      <div id="center-top"></div>
      <div id="resizer-center"></div>
      <div id="thumbnail-controls"></div>
      <div id="center-bottom"></div>
      <div id="duplicates-view" class="duplicates-view" hidden></div>
    </div>
    <template id="smart-folder-template">
      <div class="smart-folder-item">
        <span class="smart-folder-icon"></span>
        <span class="folder-name"></span>
        <span class="smart-folder-count"></span>
      </div>
    </template>
  `;
}

describe('Exact Duplicate Detection UI & Smart Folder Integration', () => {
  let progressCallback;

  beforeEach(() => {
    vi.clearAllMocks();
    progressCallback = null;
    setupBaseDom();

    window.videoServerPort = 43210;
    window.videoServerToken = 'test-token';
    appState.smartFolders = [
      { id: 'sf1', name: 'お気に入り高評価', icon: 'FAV_STAR', color: 'yellow', matchType: 'all', conditions: [] }
    ];
    appState.tabs = [
      { id: 1, path: 'C:\\Images', name: 'Images', scrollTop: 0, history: ['C:\\Images'], historyIndex: 0 }
    ];
    appState.activeTabIndex = 0;

    window.veloceAPI = {
      getSmartFolderCounts: vi.fn().mockResolvedValue({ sf1: 12 }),
      findExactDuplicates: vi.fn(),
      cancelDuplicateScan: vi.fn().mockResolvedValue(undefined),
      onDuplicateScanProgress: vi.fn((cb) => {
        progressCallback = cb;
      }),
      ignoreDuplicateGroup: vi.fn().mockResolvedValue('v1:2:abcdef0123456789'),
      trashFile: vi.fn().mockResolvedValue(true),
      notifyFileRemoved: vi.fn().mockResolvedValue(0),
      openViewer: vi.fn().mockResolvedValue(undefined),
      getThumbnail: vi.fn().mockResolvedValue('http://127.0.0.1:43210/?thumb=generated'),
      convertFileSrc: vi.fn((p) => `asset://localhost/${encodeURIComponent(p)}`)
    };
  });

  afterEach(() => {
    delete window.videoServerPort;
    delete window.videoServerToken;
    localStorage.clear();
  });

  it('renders fixed "重複ファイル" item in smart folder section without smart-folder edit context menu', () => {
    const onOpenDuplicates = vi.fn();
    const mockContextMenu = { show: vi.fn() };

    initSmartFolders({
      onOpenDuplicates,
      getContextMenuManager: () => mockContextMenu
    });

    const fixedItem = document.getElementById('smart-folder-duplicates');
    expect(fixedItem).not.toBeNull();
    expect(fixedItem.dataset.fixed).toBe('duplicates');
    expect(fixedItem.dataset.id).toBeUndefined();
    expect(fixedItem.querySelector('.folder-name').textContent).toBe('重複ファイル');
    expect(fixedItem.querySelector('.smart-folder-icon svg')).not.toBeNull();

    // クリックで重複検出ビュー起動コールバックが呼ばれること
    fixedItem.click();
    expect(onOpenDuplicates).toHaveBeenCalledTimes(1);

    // 右クリックしてもスマートフォルダ編集・削除用コンテキストメニューが開かないこと
    const ctxEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 20 });
    fixedItem.dispatchEvent(ctxEvent);
    expect(mockContextMenu.show).not.toHaveBeenCalled();
  });

  it('displays scan progress and switches to grouped results with thumbnail, full path, mtime, count, and size', async () => {
    let resolveScan;
    window.veloceAPI.findExactDuplicates.mockImplementation(() => new Promise((resolve) => {
      resolveScan = resolve;
    }));

    const controller = createDuplicatesController();
    const enterPromise = controller.enter({ rescan: true });

    const centerPane = document.getElementById('center-pane');
    const view = document.getElementById('duplicates-view');
    expect(centerPane.classList.contains('duplicates-mode')).toBe(true);
    expect(view.hidden).toBe(false);

    // 検出中の進捗通知が UI に反映されること
    expect(typeof progressCallback).toBe('function');
    progressCallback({ scanId: 1, processed: 50, total: 200, phase: 'hashing' });
    expect(view.querySelector('.duplicates-progress-text').textContent).toContain('50 / 200');
    expect(view.querySelector('.duplicates-progress-fill').style.width).toBe('25%');

    // スキャン完了（XSSペイロードを含むファイル名も安全にテキスト描画されること）
    const xssPath = 'D:\\Archive\\<img src=x onerror=alert(1)>.png';
    resolveScan({
      scanId: 1,
      cancelled: false,
      totalCandidates: 200,
      hashedCount: 200,
      cachedCount: 0,
      skippedMissingCount: 0,
      ignoredGroupCount: 0,
      groups: [
        {
          groupSignature: 'v1:2:1111222233334444',
          contentHash: 'aaaa1111bbbb2222',
          size: 204800,
          members: [
            {
              path: 'C:\\FolderA\\image_01.png',
              name: 'image_01.png',
              size: 204800,
              mtime: 1700000000000,
              width: 832,
              height: 1216,
              hasThumbnailCache: true,
              hashKey: 'hk_a1'
            },
            {
              path: xssPath,
              name: '<img src=x onerror=alert(1)>.png',
              size: 204800,
              mtime: 1700003600000,
              width: 832,
              height: 1216,
              hasThumbnailCache: true,
              hashKey: 'hk_a2'
            }
          ]
        }
      ]
    });

    await enterPromise;

    const cards = view.querySelectorAll('.duplicate-group-card');
    expect(cards).toHaveLength(1);
    expect(cards[0].querySelector('.duplicate-group-count').textContent).toBe('2 件');
    expect(cards[0].querySelector('.duplicate-group-size').textContent).toContain('200.0 KB');

    const rows = cards[0].querySelectorAll('.duplicate-member-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector('.duplicate-member-path').textContent).toBe('C:\\FolderA\\image_01.png');
    expect(rows[0].querySelector('.duplicate-member-mtime').textContent).toContain('更新日時:');
    expect(rows[0].querySelector('img.duplicate-member-thumb').src).toContain('thumb=1');
    expect(rows[0].querySelector('img.duplicate-member-thumb').src).toContain('hash=hk_a1');

    // XSS パスが生 HTML として解釈されず textContent として安全に表示されること
    expect(rows[1].querySelector('.duplicate-member-path').textContent).toBe(xssPath);
    expect(rows[1].querySelector('.duplicate-member-path').querySelector('img')).toBeNull();
  });

  it('opens standalone viewer on member double-click and ignores double-clicks on buttons', async () => {
    window.veloceAPI.findExactDuplicates.mockResolvedValue({
      scanId: 2,
      cancelled: false,
      totalCandidates: 2,
      hashedCount: 2,
      cachedCount: 0,
      skippedMissingCount: 0,
      ignoredGroupCount: 0,
      groups: [
        {
          groupSignature: 'v1:2:aaaa0000bbbb1111',
          contentHash: '1234567890abcdef',
          size: 4096,
          members: [
            {
              path: 'C:\\Dir1\\pic.png',
              name: 'pic.png',
              size: 4096,
              mtime: 1700000000000,
              width: 512,
              height: 768,
              hasThumbnailCache: true,
              hashKey: 'hk1'
            },
            {
              path: 'E:\\Backup\\pic_copy.png',
              name: 'pic_copy.png',
              size: 4096,
              mtime: 1700000001000,
              width: 512,
              height: 768,
              hasThumbnailCache: true,
              hashKey: 'hk2'
            }
          ]
        }
      ]
    });

    const controller = createDuplicatesController();
    await controller.enter({ rescan: true });

    const view = document.getElementById('duplicates-view');
    const secondRow = view.querySelectorAll('.duplicate-member-row')[1];

    // ゴミ箱ボタン上のダブルクリックではビューアを開かないこと
    const trashBtn = secondRow.querySelector('.duplicate-trash-btn');
    trashBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(window.veloceAPI.openViewer).not.toHaveBeenCalled();

    // メンバー行のダブルクリックで対象ファイルとグループ内パス一覧を渡してビューアを開くこと
    secondRow.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(window.veloceAPI.openViewer).toHaveBeenCalledTimes(1);
    expect(window.veloceAPI.openViewer).toHaveBeenCalledWith(expect.objectContaining({
      currentIndex: 1,
      filePath: 'E:\\Backup\\pic_copy.png',
      paths: ['C:\\Dir1\\pic.png', 'E:\\Backup\\pic_copy.png'],
      width: 512,
      height: 768
    }));

    const initialData = JSON.parse(localStorage.getItem('viewerInitialData'));
    expect(initialData).toEqual({
      path: 'E:\\Backup\\pic_copy.png',
      total: 2,
      index: 1
    });
  });

  it('removes trashed member from group and removes entire group once <= 1 member remains', async () => {
    initSmartFolders({ onOpenDuplicates: vi.fn() });

    window.veloceAPI.findExactDuplicates.mockResolvedValue({
      scanId: 3,
      cancelled: false,
      totalCandidates: 3,
      hashedCount: 3,
      cachedCount: 0,
      skippedMissingCount: 0,
      ignoredGroupCount: 0,
      groups: [
        {
          groupSignature: 'v1:3:9999888877776666',
          contentHash: 'fedcba9876543210',
          size: 10240,
          members: [
            { path: 'C:\\A\\1.png', name: '1.png', size: 10240, mtime: 1700000000000, width: 100, height: 100, hasThumbnailCache: true, hashKey: 'h1' },
            { path: 'C:\\B\\2.png', name: '2.png', size: 10240, mtime: 1700000001000, width: 100, height: 100, hasThumbnailCache: true, hashKey: 'h2' },
            { path: 'C:\\C\\3.png', name: '3.png', size: 10240, mtime: 1700000002000, width: 100, height: 100, hasThumbnailCache: true, hashKey: 'h3' }
          ]
        }
      ]
    });

    const controller = createDuplicatesController();
    await controller.enter({ rescan: true });

    const view = document.getElementById('duplicates-view');
    expect(view.querySelectorAll('.duplicate-group-card')).toHaveLength(1);
    expect(view.querySelectorAll('.duplicate-member-row')).toHaveLength(3);

    // 1件目をゴミ箱へ移動 -> 残り2件でグループ維持・件数表示更新
    const firstTrashBtn = view.querySelectorAll('.duplicate-trash-btn')[0];
    firstTrashBtn.click();
    await vi.waitFor(() => {
      expect(view.querySelectorAll('.duplicate-member-row')).toHaveLength(2);
    });
    expect(window.veloceAPI.trashFile).toHaveBeenCalledWith('C:\\A\\1.png');
    expect(view.querySelector('.duplicate-group-count').textContent).toBe('2 件');

    // 2件目をゴミ箱へ移動 -> 残り1件となりグループが一覧から消滅し空状態表示へ切り替わること
    const nextTrashBtn = view.querySelectorAll('.duplicate-trash-btn')[0];
    nextTrashBtn.click();
    await vi.waitFor(() => {
      expect(view.querySelectorAll('.duplicate-group-card')).toHaveLength(0);
    });
    expect(window.veloceAPI.trashFile).toHaveBeenCalledWith('C:\\B\\2.png');
    expect(view.querySelector('.duplicates-empty-state')).not.toBeNull();
    expect(document.querySelector('#smart-folder-duplicates .smart-folder-count').textContent).toBe('0');
  });

  it('registers ignored group via ignoreDuplicateGroup and removes it from the list', async () => {
    initSmartFolders({ onOpenDuplicates: vi.fn() });

    window.veloceAPI.findExactDuplicates.mockResolvedValue({
      scanId: 4,
      cancelled: false,
      totalCandidates: 4,
      hashedCount: 4,
      cachedCount: 0,
      skippedMissingCount: 0,
      ignoredGroupCount: 0,
      groups: [
        {
          groupSignature: 'v1:2:sig_group_1',
          contentHash: 'hash1',
          size: 8192,
          members: [
            { path: 'C:\\G1\\a.png', name: 'a.png', size: 8192, mtime: 1700000000000, width: 100, height: 100, hasThumbnailCache: true, hashKey: 'g1a' },
            { path: 'C:\\G1\\b.png', name: 'b.png', size: 8192, mtime: 1700000000000, width: 100, height: 100, hasThumbnailCache: true, hashKey: 'g1b' }
          ]
        },
        {
          groupSignature: 'v1:2:sig_group_2',
          contentHash: 'hash2',
          size: 4096,
          members: [
            { path: 'C:\\G2\\c.png', name: 'c.png', size: 4096, mtime: 1700000000000, width: 100, height: 100, hasThumbnailCache: true, hashKey: 'g2c' },
            { path: 'C:\\G2\\d.png', name: 'd.png', size: 4096, mtime: 1700000000000, width: 100, height: 100, hasThumbnailCache: true, hashKey: 'g2d' }
          ]
        }
      ]
    });

    const controller = createDuplicatesController();
    await controller.enter({ rescan: true });

    const view = document.getElementById('duplicates-view');
    expect(view.querySelectorAll('.duplicate-group-card')).toHaveLength(2);

    // 1つ目のグループを無視登録
    const ignoreBtn = view.querySelector('.duplicate-group-card[data-group-signature="v1:2:sig_group_1"] .duplicate-ignore-btn');
    ignoreBtn.click();

    await vi.waitFor(() => {
      expect(view.querySelectorAll('.duplicate-group-card')).toHaveLength(1);
    });

    expect(window.veloceAPI.ignoreDuplicateGroup).toHaveBeenCalledWith(
      'exact',
      'v1:2:sig_group_1',
      ['C:\\G1\\a.png', 'C:\\G1\\b.png']
    );
    expect(view.querySelector('.duplicate-group-card').dataset.groupSignature).toBe('v1:2:sig_group_2');
    expect(document.querySelector('#smart-folder-duplicates .smart-folder-count').textContent).toBe('1');
  });

  it('supports duplicates://exact virtual path in address bar and path utilities', async () => {
    expect(isAddressBarEditable(DUPLICATES_VIRTUAL_PATH)).toBe(false);
    expect(getParentDirectory(DUPLICATES_VIRTUAL_PATH)).toBeNull();
    expect(await checkPathExists(DUPLICATES_VIRTUAL_PATH)).toBe(true);
    expect(parsePathToSegments(DUPLICATES_VIRTUAL_PATH)).toEqual([
      { label: '重複ファイル', path: DUPLICATES_VIRTUAL_PATH, isVirtual: true, isRoot: true }
    ]);
    expect(await resolveAddressBarTarget(DUPLICATES_VIRTUAL_PATH)).toEqual({
      status: 'directory',
      targetPath: DUPLICATES_VIRTUAL_PATH,
      normalizedPath: DUPLICATES_VIRTUAL_PATH
    });

    const resolvedThumb = resolveDuplicateMemberThumbnail({
      path: 'C:\\Art\\sample.png',
      mtime: 123456,
      hasThumbnailCache: true,
      hashKey: 'abc123'
    });
    expect(resolvedThumb.needsAsyncFallback).toBe(false);
    expect(resolvedThumb.src).toContain('127.0.0.1:43210');
    expect(resolvedThumb.src).toContain('hash=abc123');
    expect(resolvedThumb.src).toContain('token=test-token');
  });

  it('uses custom tooltip instead of native title attributes across duplicates view', async () => {
    const showTooltipSpy = vi.spyOn(uiManager, 'showCustomTooltip').mockImplementation(() => {});
    const hideTooltipSpy = vi.spyOn(uiManager, 'hideCustomTooltip').mockImplementation(() => {});

    window.veloceAPI.findExactDuplicates.mockResolvedValue({
      scanId: 5,
      cancelled: false,
      totalCandidates: 2,
      hashedCount: 2,
      cachedCount: 0,
      skippedMissingCount: 0,
      ignoredGroupCount: 0,
      groups: [
        {
          groupSignature: 'v1:2:tooltip_test',
          contentHash: 'abcd1234',
          size: 4096,
          members: [
            { path: 'C:\\DirA\\pic1.png', name: 'pic1.png', size: 4096, mtime: 1700000000000, width: 200, height: 200, hasThumbnailCache: true, hashKey: 'tk1' },
            { path: 'C:\\DirB\\pic2.png', name: 'pic2.png', size: 4096, mtime: 1700000000000, width: 200, height: 200, hasThumbnailCache: true, hashKey: 'tk2' }
          ]
        }
      ]
    });

    const controller = createDuplicatesController();
    await controller.enter({ rescan: true });

    const view = document.getElementById('duplicates-view');

    // ネイティブ title 属性が重複画面内に一切残っていないこと
    expect(view.querySelectorAll('[title]')).toHaveLength(0);

    // 「無視」ボタンホバーでカスタムツールチップが表示されること
    const ignoreBtn = view.querySelector('.duplicate-ignore-btn');
    ignoreBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 120, clientY: 80 }));
    expect(showTooltipSpy).toHaveBeenCalledWith('このグループを無視して次回以降表示しない', 120, 80);

    // 「ゴミ箱へ移動」ボタンホバーでカスタムツールチップが表示されること
    const trashBtn = view.querySelector('.duplicate-trash-btn');
    trashBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 200, clientY: 160 }));
    expect(showTooltipSpy).toHaveBeenCalledWith('このファイルをゴミ箱へ移動', 200, 160);

    // 「再検出」ボタンホバーでカスタムツールチップが表示されること
    const rescanBtn = view.querySelector('.duplicates-rescan-btn');
    rescanBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 300, clientY: 20 }));
    expect(showTooltipSpy).toHaveBeenCalledWith('重複ファイルを再検出', 300, 20);

    // パスおよびメンバー行ホバーでカスタムツールチップが表示されること
    const pathEl = view.querySelector('.duplicate-member-path');
    pathEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 150, clientY: 140 }));
    expect(showTooltipSpy).toHaveBeenCalledWith('C:\\DirA\\pic1.png', 150, 140);

    const rowEl = view.querySelector('.duplicate-member-row');
    rowEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: 90, clientY: 140 }));
    expect(showTooltipSpy).toHaveBeenCalledWith('ダブルクリックでビューアを開く', 90, 140);

    // コンテナから離れたらカスタムツールチップが隠れること
    view.dispatchEvent(new MouseEvent('mouseleave'));
    expect(hideTooltipSpy).toHaveBeenCalled();

    showTooltipSpy.mockRestore();
    hideTooltipSpy.mockRestore();
  });

  it('pins fixed "重複ファイル" item in #smart-folders-footer below scrollable #smart-folders-list while preserving count', () => {
    const onOpenDuplicates = vi.fn();
    initSmartFolders({ onOpenDuplicates });
    updateDuplicatesSmartFolderCountUI(5681);

    const list = document.getElementById('smart-folders-list');
    const footer = document.getElementById('smart-folders-footer');
    const fixedItem = document.getElementById('smart-folder-duplicates');

    expect(footer).not.toBeNull();
    expect(footer.contains(fixedItem)).toBe(true);
    expect(list.contains(fixedItem)).toBe(false);
    expect(fixedItem.querySelector('.smart-folder-count').textContent).toBe('5,681');
    expect(fixedItem.querySelector('.smart-folder-count').classList.contains('show')).toBe(true);

    // スマートフォルダ再描画後も下部フッターへの固定配置と件数表示が維持されること
    initSmartFolders({ onOpenDuplicates });
    const fixedAfterRerender = document.getElementById('smart-folder-duplicates');
    expect(document.getElementById('smart-folders-footer').contains(fixedAfterRerender)).toBe(true);
    expect(fixedAfterRerender.querySelector('.smart-folder-count').textContent).toBe('5,681');

    fixedAfterRerender.click();
    expect(onOpenDuplicates).toHaveBeenCalledTimes(1);
  });

  it('enforces 128px member thumbnails, center pane left/right borders, sticky footer, and aligned count right-edge in CSS & HTML', () => {
    const baseCss = fs.readFileSync(path.resolve(__dirname, '../src/common/css/base.css'), 'utf-8');
    const componentsCss = fs.readFileSync(path.resolve(__dirname, '../src/renderer/css/components.css'), 'utf-8');
    const layoutCss = fs.readFileSync(path.resolve(__dirname, '../src/renderer/css/layout.css'), 'utf-8');
    const indexHtml = fs.readFileSync(path.resolve(__dirname, '../src/index.html'), 'utf-8');

    // 1. メンバーサムネイルが 128x128px であること
    expect(componentsCss).toMatch(/\.duplicate-member-thumb-wrap\s*\{[^}]*width:\s*128px;[^}]*height:\s*128px;/);

    // 2. 重複ビュー本体に通常サムネイルペインと同じ左右枠線があること（両テーマの --border-color 使用）
    expect(componentsCss).toMatch(/\.duplicates-body\s*\{[^}]*border-left:\s*1px solid var\(--border-color\);/);
    expect(componentsCss).toMatch(/\.duplicates-body\s*\{[^}]*border-right:\s*1px solid var\(--border-color\);/);
    expect(layoutCss).toContain(':root[data-theme="light"] .duplicates-header');
    expect(layoutCss).toContain(':root[data-left-collapsed="true"] .duplicates-body');
    expect(layoutCss).toContain(':root[data-right-collapsed="true"] .duplicates-body');

    // 4. スマートフォルダ欄下部フッターが HTML と CSS で固定配置されていること
    expect(indexHtml).toContain('<div id="smart-folders-footer"></div>');
    expect(layoutCss).toMatch(/#smart-folders-list\s*\{[^}]*overflow-y:\s*scroll;[^}]*min-height:\s*0;/);
    expect(layoutCss).toMatch(/#smart-folders-footer\s*\{[^}]*flex-shrink:\s*0;[^}]*border-top:\s*1px solid var\(--border-color\);/);

    // 5. #smart-folders-list（右パディング 8px + カスタムスクロールバー幅 12px = 20px）と
    //    #smart-folders-footer（右パディング 20px）の右端インセットが一致し、件数が tabular-nums であること
    const scrollbarWidthMatch = baseCss.match(/::-webkit-scrollbar\s*\{[^}]*width:\s*(\d+)px;/);
    const listPaddingMatch = layoutCss.match(/#smart-folders-list\s*\{[^}]*padding:\s*\d+px\s+(\d+)px\s+\d+px\s+(\d+)px;/);
    const footerPaddingMatch = layoutCss.match(/#smart-folders-footer\s*\{[^}]*padding:\s*\d+px\s+(\d+)px\s+\d+px\s+(\d+)px;/);
    expect(scrollbarWidthMatch).not.toBeNull();
    expect(listPaddingMatch).not.toBeNull();
    expect(footerPaddingMatch).not.toBeNull();
    const scrollbarWidth = Number(scrollbarWidthMatch[1]);
    const listRightPad = Number(listPaddingMatch[1]);
    const listLeftPad = Number(listPaddingMatch[2]);
    const footerRightPad = Number(footerPaddingMatch[1]);
    const footerLeftPad = Number(footerPaddingMatch[2]);
    expect(footerRightPad).toBe(listRightPad + scrollbarWidth);
    expect(footerLeftPad).toBe(listLeftPad);
    expect(layoutCss).toMatch(/\.smart-folder-count\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/);
  });
});

describe('Duplicate Keep Rules & Bulk Trash Preview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupBaseDom();
    delete SettingsStore._cache[DUPLICATE_KEEP_PRIORITY_FOLDERS_KEY];
    SettingsStore._pendingWrites.delete(DUPLICATE_KEEP_PRIORITY_FOLDERS_KEY);
    localStorage.clear();

    window.videoServerPort = 43210;
    window.videoServerToken = 'test-token';
    window.veloceAPI = {
      getSmartFolderCounts: vi.fn().mockResolvedValue({}),
      findExactDuplicates: vi.fn(),
      cancelDuplicateScan: vi.fn().mockResolvedValue(undefined),
      onDuplicateScanProgress: vi.fn(),
      ignoreDuplicateGroup: vi.fn().mockResolvedValue('sig'),
      trashFile: vi.fn().mockResolvedValue(true),
      trashFilesBatch: vi.fn().mockResolvedValue([]),
      trashFilesBatchDetailed: vi.fn().mockResolvedValue({ succeeded: [], failed: [] }),
      notifyFileRemoved: vi.fn().mockResolvedValue(0),
      notifyFilesBatch: vi.fn().mockResolvedValue(0),
      openViewer: vi.fn().mockResolvedValue(undefined),
      openFolderDialog: vi.fn().mockResolvedValue(null),
      getThumbnail: vi.fn().mockResolvedValue('http://127.0.0.1:43210/?thumb=generated'),
      convertFileSrc: vi.fn((p) => `asset://localhost/${encodeURIComponent(p)}`)
    };
  });

  afterEach(() => {
    document.querySelectorAll('.dialog-overlay').forEach((el) => el.remove());
    delete window.videoServerPort;
    delete window.videoServerToken;
    delete SettingsStore._cache[DUPLICATE_KEEP_PRIORITY_FOLDERS_KEY];
    SettingsStore._pendingWrites.delete(DUPLICATE_KEEP_PRIORITY_FOLDERS_KEY);
    localStorage.clear();
  });

  it('chooses 1 file to keep strictly by priority folder > format (PNG > JPEG > other) > oldest (ctime fallback mtime) > path ascending', () => {
    // 1. 優先フォルダが形式・日付・パス順すべてに優先し、複数指定時は指定順を尊重する
    // また C:\Keep が C:\KeepBackup に誤一致しないことも確認
    const folderMembers = [
      { path: 'C:\\KeepBackup\\a.png', ctime: 100, mtime: 100 },
      { path: 'D:\\Second\\b.png', ctime: 200, mtime: 200 },
      { path: 'C:\\Keep\\sub\\z.webp', ctime: 900, mtime: 900 }
    ];
    expect(chooseKeepMemberPath(folderMembers, ['C:\\Keep', 'D:\\Second'])).toBe('C:\\Keep\\sub\\z.webp');
    expect(chooseKeepMemberPath(folderMembers, ['D:\\Second', 'C:\\Keep'])).toBe('D:\\Second\\b.png');

    // 2. 形式優先度: PNG > JPEG (.jpg / .jpeg) > その他
    expect(getFormatPriorityRank('C:\\a\\img.PNG')).toBe(0);
    expect(getFormatPriorityRank('C:\\a\\img.jpg')).toBe(1);
    expect(getFormatPriorityRank('C:\\a\\img.JPEG')).toBe(1);
    expect(getFormatPriorityRank('C:\\a\\img.webp')).toBe(2);

    const formatMembers = [
      { path: 'C:\\a\\01.webp', ctime: 100, mtime: 100 },
      { path: 'C:\\a\\02.jpeg', ctime: 200, mtime: 200 },
      { path: 'C:\\a\\03.png', ctime: 900, mtime: 900 }
    ];
    expect(chooseKeepMemberPath(formatMembers, [])).toBe('C:\\a\\03.png');

    const jpegVsWebp = [
      { path: 'C:\\a\\01.webp', ctime: 100, mtime: 100 },
      { path: 'C:\\a\\02.jpg', ctime: 500, mtime: 500 }
    ];
    expect(chooseKeepMemberPath(jpegVsWebp, [])).toBe('C:\\a\\02.jpg');

    // 3. 日付最古優先: 作成日時 (ctime) を優先し、取れない場合は更新日時 (mtime) にフォールバック
    expect(getEffectiveTimestamp({ ctime: 1000, mtime: 5000 })).toBe(1000);
    expect(getEffectiveTimestamp({ ctime: null, mtime: 2500 })).toBe(2500);
    expect(getEffectiveTimestamp({ mtime: 3000 })).toBe(3000);

    const dateMembers = [
      { path: 'C:\\a\\newer_ctime.png', ctime: 5000, mtime: 1000 },
      { path: 'C:\\z\\older_ctime.png', ctime: 2000, mtime: 9000 }
    ];
    expect(chooseKeepMemberPath(dateMembers, [])).toBe('C:\\z\\older_ctime.png');

    const fallbackDateMembers = [
      { path: 'C:\\a\\has_ctime.png', ctime: 4000, mtime: 4000 },
      { path: 'C:\\z\\no_ctime_older_mtime.png', ctime: null, mtime: 1500 }
    ];
    expect(chooseKeepMemberPath(fallbackDateMembers, [])).toBe('C:\\z\\no_ctime_older_mtime.png');

    // 4. 同点時はパス文字列の昇順で決定的に選ぶ
    const tieMembers = [
      { path: 'C:\\DirC\\img.png', ctime: 1000, mtime: 1000 },
      { path: 'C:\\DirA\\img.png', ctime: 1000, mtime: 1000 },
      { path: 'C:\\DirB\\img.png', ctime: 1000, mtime: 1000 }
    ];
    expect(chooseKeepMemberPath(tieMembers, [])).toBe('C:\\DirA\\img.png');
  });

  it('excludes ignored groups when applying keep rules across groups', () => {
    const groups = [
      {
        groupSignature: 'sig-active',
        size: 1000,
        members: [
          { path: 'C:\\Keep\\a.png', ctime: 2000, mtime: 2000 },
          { path: 'C:\\Trash\\b.png', ctime: 1000, mtime: 1000 }
        ]
      },
      {
        groupSignature: 'sig-flagged-ignored',
        ignored: true,
        size: 1000,
        members: [
          { path: 'C:\\Keep\\c.png', ctime: 2000, mtime: 2000 },
          { path: 'C:\\Trash\\d.png', ctime: 1000, mtime: 1000 }
        ]
      },
      {
        groupSignature: 'sig-in-ignored-set',
        size: 1000,
        members: [
          { path: 'C:\\Keep\\e.png', ctime: 2000, mtime: 2000 },
          { path: 'C:\\Trash\\f.png', ctime: 1000, mtime: 1000 }
        ]
      }
    ];

    const ignoredSet = new Set(['sig-in-ignored-set']);
    const marked = applyKeepRulesToGroups(groups, ['C:\\Keep'], ignoredSet);

    expect(Array.from(marked)).toEqual(['C:\\Trash\\b.png']);
  });

  it('persists priority folders in SettingsStore and allows auto-select with manual override', async () => {
    window.veloceAPI.findExactDuplicates.mockResolvedValue({
      scanId: 1,
      cancelled: false,
      totalCandidates: 4,
      hashedCount: 4,
      cachedCount: 0,
      skippedMissingCount: 0,
      ignoredGroupCount: 0,
      groups: [
        {
          groupSignature: 'sig-1',
          contentHash: 'h1',
          size: 2048,
          members: [
            { path: 'C:\\Other\\a.png', name: 'a.png', size: 2048, mtime: 1000, ctime: 1000, width: 100, height: 100, hasThumbnailCache: false, hashKey: 'k1' },
            { path: 'C:\\KeepDir\\b.png', name: 'b.png', size: 2048, mtime: 5000, ctime: 5000, width: 100, height: 100, hasThumbnailCache: false, hashKey: 'k2' }
          ]
        },
        {
          groupSignature: 'sig-2',
          contentHash: 'h2',
          size: 4096,
          members: [
            { path: 'C:\\Temp\\c.png', name: 'c.png', size: 4096, mtime: 3000, ctime: 3000, width: 100, height: 100, hasThumbnailCache: false, hashKey: 'k3' },
            { path: 'C:\\Temp\\d.png', name: 'd.png', size: 4096, mtime: 1000, ctime: 1000, width: 100, height: 100, hasThumbnailCache: false, hashKey: 'k4' }
          ]
        }
      ]
    });

    const pickPriorityFolder = vi.fn().mockResolvedValueOnce('C:\\KeepDir\\');
    const controller = createDuplicatesController({ pickPriorityFolder });
    await controller.enter({ rescan: true });

    const view = document.getElementById('duplicates-view');

    // 初期状態は削除対象 0 件のため一括削除ボタンは無効化されていること
    const bulkBtn = view.querySelector('button[data-action="open-bulk-trash-preview"]');
    expect(bulkBtn.disabled).toBe(true);

    // 優先フォルダを追加し、既存設定ストレージへ永続化されること
    const addFolderBtn = view.querySelector('button[data-action="add-priority-folder"]');
    addFolderBtn.click();
    await new Promise((r) => setTimeout(r, 0));

    expect(controller.getState().priorityFolders).toEqual(['C:\\KeepDir']);
    expect(JSON.parse(getSetting(DUPLICATE_KEEP_PRIORITY_FOLDERS_KEY, '[]'))).toEqual(['C:\\KeepDir']);
    expect(view.querySelectorAll('.duplicates-priority-chip')).toHaveLength(1);
    expect(view.querySelectorAll('[title]')).toHaveLength(0);

    // 別コントローラー生成時に永続化設定が復元されること
    const secondController = createDuplicatesController();
    expect(secondController.getState().priorityFolders).toEqual(['C:\\KeepDir']);

    // 「ルールで自動選択」を実行すると、グループ1は KeepDir 側が残り、グループ2は最古の d.png が残ること
    view.querySelector('button[data-action="auto-select-keep"]').click();
    const afterAuto = controller.getState().markedForDelete;
    expect(afterAuto.has('C:\\KeepDir\\b.png')).toBe(false);
    expect(afterAuto.has('C:\\Other\\a.png')).toBe(true);
    expect(afterAuto.has('C:\\Temp\\d.png')).toBe(false);
    expect(afterAuto.has('C:\\Temp\\c.png')).toBe(true);
    expect(bulkBtn.disabled).toBe(false);

    // 手動で上書き（Other\a.png を残すに戻し、KeepDir\b.png を削除対象へ切り替え）できること
    const markButtons = Array.from(view.querySelectorAll('button[data-action="toggle-delete-mark"]'));
    const toggleOtherBtn = markButtons.find((b) => b.dataset.memberPath === 'C:\\Other\\a.png');
    const toggleKeepBtn = markButtons.find((b) => b.dataset.memberPath === 'C:\\KeepDir\\b.png');
    toggleOtherBtn.click();
    toggleKeepBtn.click();

    const afterManual = controller.getState().markedForDelete;
    expect(afterManual.has('C:\\Other\\a.png')).toBe(false);
    expect(afterManual.has('C:\\KeepDir\\b.png')).toBe(true);
    expect(afterManual.has('C:\\Temp\\c.png')).toBe(true);

    // 優先フォルダ削除で設定ストレージも更新されること
    view.querySelector('button[data-action="remove-priority-folder"]').click();
    expect(controller.getState().priorityFolders).toEqual([]);
    expect(JSON.parse(getSetting(DUPLICATE_KEEP_PRIORITY_FOLDERS_KEY, '[]'))).toEqual([]);
  });

  it('aggregates bulk delete preview counts, reclaimable bytes, and caps sample paths without dumping all paths', () => {
    const groups = [];
    const marked = new Set();
    for (let i = 1; i <= 4; i++) {
      const members = [
        { path: `C:\\G${i}\\keep.png`, size: 1024 * i },
        { path: `C:\\G${i}\\del1.png`, size: 1024 * i },
        { path: `C:\\G${i}\\del2.png`, size: 1024 * i }
      ];
      groups.push({ groupSignature: `sig-${i}`, size: 1024 * i, members });
      marked.add(`C:\\G${i}\\del1.png`);
      marked.add(`C:\\G${i}\\del2.png`);
    }

    const preview = buildBulkDeletePreview(groups, marked);
    // 4グループ × 各2件削除 = 8ファイル, 容量 = 2*(1024 + 2048 + 3072 + 4096) = 20480
    expect(preview.fileCount).toBe(8);
    expect(preview.groupCount).toBe(4);
    expect(preview.reclaimableBytes).toBe(20480);
    expect(preview.samplePaths).toHaveLength(BULK_DELETE_PREVIEW_SAMPLE_LIMIT);
    expect(preview.remainingCount).toBe(8 - BULK_DELETE_PREVIEW_SAMPLE_LIMIT);
    expect(preview.fullDeleteGroupCount).toBe(0);
  });

  it('shows preview dialog before bulk trash and deletes nothing when cancelled', async () => {
    window.veloceAPI.findExactDuplicates.mockResolvedValue({
      scanId: 1,
      cancelled: false,
      totalCandidates: 8,
      hashedCount: 8,
      cachedCount: 0,
      skippedMissingCount: 0,
      ignoredGroupCount: 0,
      groups: [
        {
          groupSignature: 'sig-a',
          contentHash: 'ha',
          size: 1024,
          members: [
            { path: 'C:\\A\\keep.png', name: 'keep.png', size: 1024, mtime: 100, ctime: 100, width: 10, height: 10, hasThumbnailCache: false, hashKey: 'ka1' },
            { path: 'C:\\A\\del1.png', name: 'del1.png', size: 1024, mtime: 200, ctime: 200, width: 10, height: 10, hasThumbnailCache: false, hashKey: 'ka2' },
            { path: 'C:\\A\\del2.png', name: 'del2.png', size: 1024, mtime: 300, ctime: 300, width: 10, height: 10, hasThumbnailCache: false, hashKey: 'ka3' },
            { path: 'C:\\A\\del3.png', name: 'del3.png', size: 1024, mtime: 400, ctime: 400, width: 10, height: 10, hasThumbnailCache: false, hashKey: 'ka4' }
          ]
        },
        {
          groupSignature: 'sig-b',
          contentHash: 'hb',
          size: 2048,
          members: [
            { path: 'C:\\B\\keep.png', name: 'keep.png', size: 2048, mtime: 100, ctime: 100, width: 10, height: 10, hasThumbnailCache: false, hashKey: 'kb1' },
            { path: 'C:\\B\\del4.png', name: 'del4.png', size: 2048, mtime: 200, ctime: 200, width: 10, height: 10, hasThumbnailCache: false, hashKey: 'kb2' },
            { path: 'C:\\B\\del5.png', name: 'del5.png', size: 2048, mtime: 300, ctime: 300, width: 10, height: 10, hasThumbnailCache: false, hashKey: 'kb3' },
            { path: 'C:\\B\\del6.png', name: 'del6.png', size: 2048, mtime: 400, ctime: 400, width: 10, height: 10, hasThumbnailCache: false, hashKey: 'kb4' }
          ]
        }
      ]
    });

    const controller = createDuplicatesController();
    await controller.enter({ rescan: true });
    controller.autoSelectByKeepRules();

    const bulkPromise = controller.requestBulkTrash();

    // 確認ダイアログが表示され、件数・グループ数・回収可能容量・先頭5件パス＋残余件数が出ていること
    const overlay = document.querySelector('.dialog-overlay[data-dialog-type="duplicates-bulk-preview"]');
    expect(overlay).not.toBeNull();
    expect(overlay.querySelector('[data-preview-stat="file-count"]').textContent).toBe('6 件');
    expect(overlay.querySelector('[data-preview-stat="group-count"]').textContent).toBe('2 グループ');
    expect(overlay.querySelector('[data-preview-stat="reclaimable-bytes"]').textContent).toBe('9.0 KB');
    expect(overlay.querySelectorAll('.duplicates-preview-path-item')).toHaveLength(5);
    expect(overlay.querySelector('.duplicates-preview-more').textContent).toContain('ほか 1 件');

    // キャンセルをクリック
    overlay.querySelector('button[data-action="preview-cancel"]').click();
    const res = await bulkPromise;

    expect(res.cancelled).toBe(true);
    expect(window.veloceAPI.trashFilesBatchDetailed).not.toHaveBeenCalled();
    expect(window.veloceAPI.trashFilesBatch).not.toHaveBeenCalled();
    expect(window.veloceAPI.trashFile).not.toHaveBeenCalled();
    expect(controller.getState().groups).toHaveLength(2);
    expect(controller.getState().markedForDelete.size).toBe(6);
  });

  it('executes bulk trash on confirm, updates groups, and reports failed count and reason on partial failure', async () => {
    window.veloceAPI.findExactDuplicates.mockResolvedValue({
      scanId: 1,
      cancelled: false,
      totalCandidates: 5,
      hashedCount: 5,
      cachedCount: 0,
      skippedMissingCount: 0,
      ignoredGroupCount: 0,
      groups: [
        {
          groupSignature: 'sig-1',
          contentHash: 'h1',
          size: 1024,
          members: [
            { path: 'C:\\G1\\keep.png', name: 'keep.png', size: 1024, mtime: 100, ctime: 100, width: 10, height: 10, hasThumbnailCache: false, hashKey: 'k1' },
            { path: 'C:\\G1\\del_ok.png', name: 'del_ok.png', size: 1024, mtime: 200, ctime: 200, width: 10, height: 10, hasThumbnailCache: false, hashKey: 'k2' }
          ]
        },
        {
          groupSignature: 'sig-2',
          contentHash: 'h2',
          size: 2048,
          members: [
            { path: 'C:\\G2\\keep.png', name: 'keep.png', size: 2048, mtime: 100, ctime: 100, width: 10, height: 10, hasThumbnailCache: false, hashKey: 'k3' },
            { path: 'C:\\G2\\del_fail.png', name: 'del_fail.png', size: 2048, mtime: 200, ctime: 200, width: 10, height: 10, hasThumbnailCache: false, hashKey: 'k4' }
          ]
        }
      ]
    });

    window.veloceAPI.trashFilesBatchDetailed.mockResolvedValue({
      succeeded: ['C:\\G1\\del_ok.png'],
      failed: [{ path: 'C:\\G2\\del_fail.png', reason: 'アクセスが拒否されました' }]
    });

    const notifications = [];
    const onGroupCountChanged = vi.fn();
    const controller = createDuplicatesController({
      showNotification: (msg, type) => notifications.push({ msg, type }),
      onGroupCountChanged
    });
    await controller.enter({ rescan: true });
    controller.autoSelectByKeepRules();

    const bulkPromise = controller.requestBulkTrash();
    const overlay = document.querySelector('.dialog-overlay[data-dialog-type="duplicates-bulk-preview"]');
    overlay.querySelector('button[data-action="preview-confirm"]').click();
    const res = await bulkPromise;

    expect(res.cancelled).toBe(false);
    expect(window.veloceAPI.trashFilesBatchDetailed).toHaveBeenCalledWith([
      'C:\\G1\\del_ok.png',
      'C:\\G2\\del_fail.png'
    ]);
    expect(window.veloceAPI.notifyFilesBatch).toHaveBeenCalledWith([], ['C:\\G1\\del_ok.png']);

    // 成功した G1 は残り1件となり解消、失敗した G2 のみ残ること
    expect(controller.getState().groups).toHaveLength(1);
    expect(controller.getState().groups[0].groupSignature).toBe('sig-2');
    expect(onGroupCountChanged).toHaveBeenLastCalledWith(1);

    // 失敗件数と理由が通知および画面内バナーに報告されること
    expect(notifications.some((n) => n.msg.includes('1 件') && n.msg.includes('アクセスが拒否されました'))).toBe(true);
    const view = document.getElementById('duplicates-view');
    const banner = view.querySelector('.duplicates-failure-banner');
    expect(banner).not.toBeNull();
    expect(banner.textContent).toContain('1 件の移動に失敗しました');
    expect(banner.textContent).toContain('C:\\G2\\del_fail.png: アクセスが拒否されました');
    expect(view.querySelectorAll('[title]')).toHaveLength(0);
  });
});
