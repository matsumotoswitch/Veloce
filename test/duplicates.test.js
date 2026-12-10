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
  resolveDuplicateMemberThumbnail
} from '../src/renderer/renderer-duplicates.js';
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
