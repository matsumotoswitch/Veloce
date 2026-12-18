// ============================================================================
// Veloce - Main Application Controller (renderer.js)
// ============================================================================
// 本モジュールは、メインウィンドウの全体統括コントローラーとして、
// 以下のライフサイクル・イベント管理およびUIオーケストレーションを担う。
//
// 主な責務:
// 1. バックエンドIPC通信の調整 (ディレクトリ走査、メタデータ解析、スマートフォルダ検索等)
// 2. タブ・ナビゲーション履歴 (進む/戻る/タブ切り替え) とレイアウト状態の永続化
// 3. 仮想スクロールとDOMイベントのバインド (グリッド/リスト切り替え、インスペクター同期)
// 4. グローバルショートカットおよびコンテキストメニューのルーティング
// 5. アンドゥ・リドゥスタックおよびファイル操作 (リネーム、ゴミ箱移動、レーティング設定)
// ============================================================================

import { appState, SmartFolderStore } from './renderer-state.js';
import { UIManager, uiManager, formatSize, formatBytesHuman, formatDate, ICON_SVGS, COLORS, createFavoriteEditorUI } from './renderer-ui.js';
import { ThumbnailQueueManager, thumbnailWorkerPool, evictThumbnailCache, cleanupContext, resetThumbnailPreloader } from './renderer-thumbnails.js';
import { debounce, getStreamUrl } from '../common/utils.js';
import { installBrowserShortcutBlocker, isContextMenuShortcutKey } from '../common/browser-shortcuts.js';
import { validateFilename, getParentDirectory, isSameOrSubdirectory, replaceDirectoryPrefix } from '../common/path-utils.js';
import { extractMetadataFields, highlightSearchTerms, buildInspectorSections, createSearchTermsRegex } from '../common/metadata-format.js';
import { resolvePathDisplay } from './favorite-icons.js';
import {
  initTabHandlers,
  updateCurrentTabState as syncCurrentTabState,
  saveTabsState as persistTabsState,
  restoreTabsState,
  isSettingsStoreReadyForTabs,
  getTabNameForPath as resolveTabName
} from './renderer-tabs.js';

import {
  ContextMenuManager,
  showMenuWithAnimation,
  createMenuItem,
  createMenuSeparator,
  createSendToSubmenuElement,
  populateSendToSubmenu
} from './renderer-context-menu.js';
import {
  parseLicenseMarkdown,
  showLicenseDialog,
  toggleHelpOverlay
} from './renderer-help.js';
import {
  getInspectorSection,
  getInspectorTag,
  resetInspectorPools,
  clearMetadataUI,
  renderMultipleSelectionSummary,
  initInspectorDelegation,
  renderMetadata
} from './renderer-inspector.js';
import {
  updateSmartFolderRowUI,
  showEditSmartFolderModal,
  showEditFavoriteModal,
  openCacheSettingsModal,
  openSendToAppsModal,
  initModalHandlers,
  handleModalEscapeKey
} from './renderer-dialogs.js';
import {
  initDragTooltip,
  updateDragTooltip,
  hideDragTooltip,
  getPathsFromDragEventAsync,
  handleItemDragStart,
  initGlobalDndHandlers,
  initDirTreeDnd,
  initFavoritesDnd
} from './renderer-dnd.js';
import { initResizers, updateResizerToggleStates } from './renderer-resizer.js';
import {
  updateThumbnailSize,
  setupThumbnailSliderEvents,
  setupSearchBarEvents,
  toggleTagInQuery,
  resolveChipFilterMode
} from './renderer-toolbar.js';
import {
  createSmartFolderNode,
  updateSmartFolderCountsUI,
  debouncedUpdateSmartFolderCounts,
  initSmartFolders as initSmartFolderModule
} from './renderer-smart-folder.js';
import {
  createDuplicatesController,
  DUPLICATES_VIRTUAL_PATH
} from './renderer-duplicates.js';
import { createTagFrequencyController } from './renderer-tag-frequency.js';
import {
  initNav,
  updateNavButtons,
  navigateUp,
  navigateHistory,
  showHistoryMenu,
  setupNavButtonEvents,
  initNavUpButton
} from './renderer-nav.js';
import {
  initAddressBar,
  renderAddressBar,
  enterAddressBarEditMode,
  closeAddressBarMenu,
  isAddressBarMenuOpen
} from './renderer-address-bar.js';
import { getSetting, setSetting, getFolderSort, setFolderSort } from '../common/settings-store.js';
import { renderFavorites, initBookmarkEvents } from './renderer-bookmarks.js';
import {
  initFileOps,
  renameSelectedFolder,
  deleteSelectedFolder,
  renameSelectedFile,
  rebuildSelectedCache,
  deleteSelectedFiles,
  performUndo,
  syncFolderRatingsOnRename,
  syncFolderRenameInRendererState,
  syncFolderDeleteInRendererState,
  SEND_TO_APPS_SETTING_KEY,
  parseSendToApps,
  getSelectedFilePathsForSendTo,
  executeSendToApp
} from './renderer-file-ops.js';
import {
  initFolderTree,
  scrollTreeItemIntoView,
  createTreeNode,
  expandTreeToPath,
  refreshTree,
  handleTreeNavigation
} from './renderer-folder-tree.js';

export {
  showMenuWithAnimation,
  createMenuItem,
  createMenuSeparator,
  renderMultipleSelectionSummary,
  updateSmartFolderRowUI,
  showEditSmartFolderModal,
  showEditFavoriteModal,
  handleItemDragStart,
  getPathsFromDragEventAsync,
  updateDragTooltip,
  initFolderTree,
  scrollTreeItemIntoView,
  createTreeNode,
  expandTreeToPath,
  refreshTree,
  handleTreeNavigation,
  updateSortIndicators,
  updateThumbnailSize,
  setupThumbnailSliderEvents,
  setupSearchBarEvents,
  createSmartFolderNode,
  updateSmartFolderCountsUI,
  debouncedUpdateSmartFolderCounts,
  initSmartFolders,
  updateNavButtons,
  navigateUp,
  initNavUpButton,
  scheduleRefresh,
  _internalScheduleRefresh
};

// 不要なブラウザ組み込みショートカット（F3, F7, F12, Ctrl+P/R/G 等）の無効化
installBrowserShortcutBlocker();

// レンダリング制御およびUI更新ディレイの定数定義
const CONFIG = {
  CHUNK_SIZE: 100,        // 一度にDOMに追加する要素数（描画負荷軽減）
  SEARCH_DELAY: 300,      // 検索入力時の反映デバウンス時間(ms)
  REFRESH_DELAY: 100,     // リフレッシュ処理の遅延時間(ms)
  SELECT_METADATA_DELAY: 40, // 選択変更時のインスペクター更新デバウンス(ms)
  GRID_GAP: 8,            // サムネイルグリッドの隙間(px)
  GRID_PADDING: 8         // サムネイルグリッドのパディング(px)
};

let _inspectorDebounceTimer = null;

// ----------------------------------------------------
// UI State & Global DOM Elements
// ----------------------------------------------------

// タブ機能の状態初期化
appState.tabs = [];
appState.activeTabIndex = -1;

const contextMenuManager = new ContextMenuManager();
window.contextMenuManager = contextMenuManager;
const contextMenu = contextMenuManager.menuElement;

const duplicatesController = createDuplicatesController({
  showNotification,
  onSelectMember: async (member) => {
    if (!member || !member.path) return;
    if (!window.veloceAPI || typeof window.veloceAPI.getFullMetadataBatch !== 'function') return;
    try {
      const results = await window.veloceAPI.getFullMetadataBatch([member.path]);
      const meta = Array.isArray(results) && results[0] ? results[0] : null;
      renderMetadata({
        name: member.name,
        path: member.path,
        size: member.size,
        mtime: member.mtime,
        width: (meta && meta.width) || member.width || 0,
        height: (meta && meta.height) || member.height || 0,
        prompt: (meta && meta.prompt) || '',
        negativePrompt: (meta && meta.negativePrompt) || '',
        params: (meta && meta.params) || {},
        source: (meta && meta.source) || '',
        metadataSource: (meta && meta.metadataSource) || ''
      });
    } catch (_) {}
  }
});

/**
 * 固定項目「重複ファイル」を開き、アクティブタブを仮想パスへ切り替えて検出を実行する。
 * @param {{ rescan?: boolean }} [options={}]
 */
function openDuplicatesView(options = {}) {
  const rescan = options.rescan !== false;
  const activeTab = appState.tabs && appState.tabs[appState.activeTabIndex];
  if (activeTab) {
    activeTab.path = DUPLICATES_VIRTUAL_PATH;
    activeTab.name = getTabNameForPath(DUPLICATES_VIRTUAL_PATH);
    activeTab.scrollTop = 0;
  }
  appState.currentDirectory = DUPLICATES_VIRTUAL_PATH;
  setSetting('currentDirectory', appState.currentDirectory);
  appState.totalCount = 0;
  appState.selection.clear();
  appState.selectedIndex = -1;
  uiManager.updateSelectionUI();
  clearMetadataUI();
  uiManager.renderTabs();
  saveTabsState();
  appState.pushHistory(DUPLICATES_VIRTUAL_PATH);
  updateNavButtons();
  renderAddressBar();
  duplicatesController.enter({ rescan });
}

// ナビゲーション連携コールバックの即時初期化
initNav({
  refreshFileList,
  expandTreeToPath,
  saveTabsState,
  getTabNameForPath
});

// アドレスバー連携コールバックの即時初期化
initAddressBar({
  refreshFileList,
  expandTreeToPath,
  saveTabsState,
  getTabNameForPath,
  showNotification
});

// タブ一覧メニュー
const tabListMenu = document.createElement('div');
tabListMenu.id = 'tab-list-menu';
document.body.appendChild(tabListMenu);

// ============================================================================
// 2. Tauri API & Backend Communication
// ============================================================================

async function refreshFileList(showToast = false) {
  if (!appState.currentDirectory) return;

  // 画面切り替え時に表示されたままのツールチップを強制消去
  uiManager.hideCustomTooltip();

  // 仮想パス「重複ファイル」への遷移・再読み込み時は通常ディレクトリ読み込みを行わず重複検出ビューへ切り替える
  if (appState.currentDirectory.startsWith('duplicates://')) {
    appState.totalCount = 0;
    appState.selection.clear();
    appState.selectedIndex = -1;
    cleanupContext();
    appState.thumbnailTotalRequested = 0;
    appState.thumbnailCompleted = 0;
    uiManager.dismissToast('thumbnail-progress');
    clearMetadataUI();
    appState.pushHistory(appState.currentDirectory);
    updateNavButtons();
    renderAddressBar();
    await duplicatesController.enter({ rescan: true });
    return;
  }

  duplicatesController.leave();

  if (showToast) {
    uiManager.showToast('フォルダを読み込み中', 0, 'dir-load-progress', 'info');
  }

  // フォルダ（またはスマートフォルダ）固有のソート設定があれば復元
  const savedFolderSort = getFolderSort(appState.currentDirectory);
  if (savedFolderSort) {
    appState.sortConfig.key = savedFolderSort.key;
    appState.sortConfig.asc = savedFolderSort.asc;
    const activeTab = appState.tabs && appState.tabs[appState.activeTabIndex];
    if (activeTab) {
      activeTab.sortConfig = { ...savedFolderSort };
    }
    updateSortIndicators();
  }

  // スクロール位置のキャッシュ: 現在と同じフォルダの再読み込み（F5など）時のみスクロール位置を維持し、
  // 別フォルダやスマートフォルダへの遷移時は 0（先頭）から即時描画する
  const activeTab = appState.tabs && appState.tabs[appState.activeTabIndex];
  const isReloadingCurrent = activeTab && activeTab.path === appState.currentDirectory && (activeTab.scrollTop !== 0);
  const gridContainer = uiManager.elements.thumbnailGrid;
  const listContainer = document.getElementById('center-top');
  appState.savedScrollTopGrid = (typeof appState.savedScrollTopGrid === 'number' && appState.savedScrollTopGrid > 0)
    ? appState.savedScrollTopGrid
    : (isReloadingCurrent && gridContainer ? gridContainer.scrollTop : (activeTab ? activeTab.scrollTop || 0 : 0));
  appState.savedScrollTopList = (typeof appState.savedScrollTopList === 'number' && appState.savedScrollTopList > 0)
    ? appState.savedScrollTopList
    : (isReloadingCurrent && listContainer ? listContainer.scrollTop : 0);
  if (!isReloadingCurrent && listContainer) {
    listContainer.scrollLeft = 0;
  }

  // UIとデータの初期化
  appState.totalCount = 0;
  appState.selection.clear();
  appState.selectedIndex = -1;
  cleanupContext();
  
  // フォルダ切り替え時にサムネイル読み込み中のトーストを強制的に消去
  appState.thumbnailTotalRequested = 0;
  appState.thumbnailCompleted = 0;
  uiManager.dismissToast('thumbnail-progress');

  if (uiManager.elements.searchBar) {
    uiManager.elements.searchBar.value = '';
  }
  appState.searchQuery = '';
  uiManager.renderAll();

  try {
    appState.pushHistory(appState.currentDirectory);
    updateNavButtons();
    renderAddressBar();
    // Rust側のバックグラウンド処理をキックする（直前の最新ソート設定を保存のみ反映、再ソートはload_directoryに委ねる）
    if (window.veloceAPI && window.veloceAPI.setViewParams) {
      await appState.setViewParams(true);
    }
    // スマートフォルダ読み込み時にメモリ上の ratings が空の場合は念のため最新を再取得
    if (appState.currentDirectory.startsWith('smart://') && (!appState.ratings || Object.keys(appState.ratings).length === 0)) {
      if (window.veloceAPI && window.veloceAPI.getAllRatings) {
        try {
          const dbRatings = await window.veloceAPI.getAllRatings();
          if (dbRatings) appState.ratings = dbRatings;
        } catch (_) {}
      }
    }
    await window.veloceAPI.loadDirectory(appState.currentDirectory);
  } catch (error) {
    console.error('Failed to start loading directory:', error);
  }
}

// (refreshTree, scrollTreeItemIntoView, expandTreeToPath are modularized into renderer-folder-tree.js)

/**
 * タブ要素を安全に横スクロール表示する
 * @param {HTMLElement} [tabEl] - 表示対象のタブ要素（省略時はアクティブタブ）
 */
function scrollTabIntoView(tabEl) {
  if (uiManager && typeof uiManager.scrollTabIntoView === 'function') {
    uiManager.scrollTabIntoView(tabEl);
  }
}

function updateMetadataToast() {
  const total = appState.metadataTargetCount;
  const current = appState.metadataCompleted;

  if (total === 0 || current >= total) {
    uiManager.dismissToast('metadata-load');
    return;
  }

  const msg = `ファイル情報を読み込み中 (${current}/${total})`;
  uiManager.showToast(msg, 0, 'metadata-load', 'info');
}


// (File operations renameSelectedFolder/File, deleteSelectedFolder/Files, and rebuildSelectedCache are modularized into renderer-file-ops.js)

// (Favorites bar rendering and overflow logic are modularized into renderer-bookmarks.js)

// ============================================================================
// 3. Core Business Logic & Helpers
// ============================================================================

function showNotification(message, type = 'info', duration = null, id = null) {
  let finalDuration = duration;
  if (finalDuration === null) {
    finalDuration = (type === 'info') ? 1500 : 3000;
  }
  uiManager.showToast(message, finalDuration, id, type);
}




// (clearMetadataUI and renderMultipleSelectionSummary are modularized into renderer-inspector.js)

export function applyRatingUI(path, rating, isOptimistic = false) {
  if (rating === 0) {
    delete appState.ratings[path];
  } else {
    appState.ratings[path] = rating;
  }

  if (uiManager.elements.thumbnailGrid || uiManager.elements.fileListBody) {
    // 1. サムネイルグリッドの更新 (O(1) 高速同期 & 星ポップアニメーション)
    if (uiManager._domByPath) {
      const domItem = uiManager._domByPath.get(path);
      if (domItem) {
        domItem._cachedRating = rating;
        let badge = domItem.children[2];
        if (!badge || !badge.classList.contains('rating-badge')) {
          badge = domItem.querySelector('.rating-badge');
        }
        if (badge) {
          if (rating > 0) {
            if (badge._hideTimer) {
              clearTimeout(badge._hideTimer);
              badge._hideTimer = null;
            }
            badge.children[1].textContent = rating;
            badge.classList.remove('rating-hide');
            badge.classList.add('show');
            // すでにアニメーション中の場合は再起動によるカクつきを防ぐ
            if (isOptimistic || !badge.classList.contains('rating-pop')) {
              badge.classList.remove('rating-pop');
              void badge.offsetWidth;
              badge.classList.add('rating-pop');
            }
          } else {
            // レーティング解除時: 膨らんでから徐々に縮小・消滅するアニメーション
            if (badge.classList.contains('show')) {
              badge.classList.remove('rating-pop');
              badge.classList.remove('rating-hide');
              void badge.offsetWidth;
              badge.classList.add('rating-hide');
              if (badge._hideTimer) clearTimeout(badge._hideTimer);
              badge._hideTimer = setTimeout(() => {
                badge.classList.remove('show', 'rating-hide');
                badge._hideTimer = null;
              }, 280);
            } else {
              badge.classList.remove('show', 'rating-pop', 'rating-hide');
            }
          }
        }
      }
    }

    // 2. ファイルテーブル行の更新 (O(1) 高速同期)
    if (uiManager._listDomByPath) {
      const tr = uiManager._listDomByPath.get(path);
      if (tr) {
        const td = tr.children[7];
        if (td) {
          td._cachedRating = rating;
          if (rating > 0) {
            const starSvg = '<svg class="rating-star-icon" viewBox="0 0 24 24" width="14" height="14"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>';
            td.innerHTML = starSvg + rating;
          } else {
            td.replaceChildren();
            td.textContent = '-';
          }
        }
      }
    }
  }

  if (appState.ratingFilterVal > 0 || appState.sortConfig.key === 'rating') {
    scheduleRefresh();
  }
  if (typeof window.debouncedUpdateSmartFolderCounts === 'function') {
    window.debouncedUpdateSmartFolderCounts();
  }
}

let pendingRefreshResetScroll = false;
let pendingRefreshResetPreload = false;

let tagFrequencyController = null;
const debouncedRefreshTagFrequencies = debounce(() => {
  if (tagFrequencyController) {
    tagFrequencyController.refresh();
  }
}, 250);

const _internalScheduleRefresh = debounce(async () => {
  const shouldResetScroll = pendingRefreshResetScroll;
  const shouldResetPreload = pendingRefreshResetPreload;
  pendingRefreshResetScroll = false;
  pendingRefreshResetPreload = false;

  if (shouldResetPreload) {
    appState.preloadCursor = 0;
    if (window.thumbnailManager) {
      window.thumbnailManager._preloadAnchor = 0;
      window.thumbnailManager._preloadWrapped = false;
    }
  }

  await appState.setViewParams();
  if (tagFrequencyController) {
    tagFrequencyController.refresh();
  }
  uiManager.renderAll(shouldResetScroll);
  uiManager.updateSelectionUI();
  if (appState.selectedIndex === -1) {
    clearMetadataUI();
  } else if (appState.selection.size > 1) {
    renderMultipleSelectionSummary();
  } else {
    window.veloceAPI.getFileByIndex(appState.selectedIndex).then(file => {
      if (file) renderMetadata(file);
    });
  }
}, CONFIG.REFRESH_DELAY);

/**
 * リフレッシュをスケジュールする
 * @param {boolean|{resetScroll?: boolean, resetPreload?: boolean}} [resetScrollOrOptions=false]
 * @param {boolean} [resetPreload=true] - プリロード進捗をリセットするかどうか（表示定義変更時は true、ウォッチャー更新時は false）
 */
const scheduleRefresh = (resetScrollOrOptions = false, resetPreload = true) => {
  let shouldResetScroll = false;
  let shouldResetPreload = true;

  if (typeof resetScrollOrOptions === 'object' && resetScrollOrOptions !== null) {
    shouldResetScroll = resetScrollOrOptions.resetScroll === true;
    shouldResetPreload = resetScrollOrOptions.resetPreload !== false;
  } else {
    shouldResetScroll = resetScrollOrOptions === true;
    shouldResetPreload = resetPreload !== false;
  }

  if (shouldResetScroll) {
    pendingRefreshResetScroll = true;
  }
  if (shouldResetPreload) {
    pendingRefreshResetPreload = true;
  }
  _internalScheduleRefresh();
};

window.scheduleRefresh = scheduleRefresh;

initFileOps({
  refreshFileList,
  refreshTree,
  scheduleRefresh,
  clearMetadataUI,
  showNotification
});

// (createTreeNode is modularized into renderer-folder-tree.js)

const TABLE_HEADERS = {
  name: '名前',
  ext: '拡張子',
  width: '幅',
  height: '高さ',
  ratio: '比率',
  size: 'サイズ',
  mtime: '更新日時',
  rating: 'レーティング',
};

let cachedSortHeaders = null;
export function resetCachedSortHeaders() {
  cachedSortHeaders = null;
}
function getSortHeaders() {
  if (!cachedSortHeaders || cachedSortHeaders.length === 0 || !cachedSortHeaders[0]?.isConnected) {
    const table = uiManager?.elements?.fileTable || document.getElementById('file-table');
    if (table) {
      cachedSortHeaders = Array.from(table.querySelectorAll('th[data-sort]'));
    }
  }
  return cachedSortHeaders || [];
}

function updateSortIndicators() {
  const headers = getSortHeaders();
  for (let i = 0; i < headers.length; i++) {
    const th = headers[i];
    const key = th.dataset.sort;
    const headerTitle = TABLE_HEADERS[key];
    if (!headerTitle) continue;

    let arrow = th.querySelector('.sort-arrow');
    if (appState.sortConfig.key === key) {
      if (!arrow) {
        th.innerHTML = `${headerTitle}${UIManager.ICONS.SORT_ARROW || ''}`;
        arrow = th.querySelector('.sort-arrow');
      }
      if (arrow) {
        arrow.classList.toggle('asc', appState.sortConfig.asc);
        arrow.classList.toggle('desc', !appState.sortConfig.asc);
      }
    } else {
      if (arrow) arrow.remove();
      if (th.textContent !== headerTitle) {
        th.textContent = headerTitle;
      }
    }
  }

  // ソートドロップダウンの表示も同期する
  updateSortSelectDropdown();
}

/**
 * #sort-select-container のラベルと選択状態を appState.sortConfig に同期する
 */
function updateSortSelectDropdown() {
  const container = document.getElementById('sort-select-container');
  const label = document.getElementById('sort-select-label');
  if (!container || !label) return;

  const menu = document.getElementById('sort-select-menu') || container.querySelector('.custom-select-menu');
  const items = menu ? menu.children : container.querySelectorAll('.custom-select-item');
  const { key, asc } = appState.sortConfig;
  let matched = null;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const itemKey = item.dataset.sortKey;
    const itemAsc = item.dataset.sortAsc === 'true';
    const isMatch = itemKey === key && itemAsc === asc;
    item.classList.toggle('selected', isMatch);
    if (isMatch) matched = item;
  }

  const targetText = matched
    ? matched.textContent
    : (TABLE_HEADERS[key] || key) + (asc ? ' (昇順)' : ' (降順)');

  if (label.textContent !== targetText) {
    label.textContent = targetText;
  }
}

/**
 * 指定インデックスのアイテムを選択し、選択集合・カーソル位置・選択アンカーおよびスクロール位置を更新します。
 * Shift選択時はアンカーを固定したままカーソルのみを移動し、無効アンカー時は現在のカーソル位置へフォールバックします。
 *
 * @param {number} index - 選択対象アイテムのインデックス
 * @param {{ctrlKey?: boolean, shiftKey?: boolean}|null} [event=null] - 修飾キー状態を持つイベントオブジェクト
 * @returns {Promise<void>}
 */
export async function selectImage(index, event = null) {
  window.getSelection().removeAllRanges();
  if (document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA')) {
    document.activeElement.blur();
  }
  if (event && event.ctrlKey) {
    // Ctrlキーで個別に選択/解除
    if (appState.selection.has(index)) {
      appState.selection.delete(index);
      if (appState.selectedIndex === index || appState.selectionAnchorIndex === index) {
        const fallbackIndex = appState.selection.size > 0 ? Array.from(appState.selection).pop() : -1;
        if (appState.selectedIndex === index) {
          appState.selectedIndex = fallbackIndex;
        }
        if (appState.selectionAnchorIndex === index) {
          appState.selectionAnchorIndex = fallbackIndex;
        }
      }
    } else {
      appState.selection.add(index);
      appState.selectedIndex = index;
      appState.selectionAnchorIndex = index;
    }
  } else if (event && event.shiftKey) {
    // Shiftキーでアンカー起点の範囲選択（アンカー無効時は現在の選択位置を新たな起点とする）
    let anchor = appState.selectionAnchorIndex;
    if (anchor === -1 || !appState.selection.has(anchor)) {
      anchor = appState.selectedIndex;
      appState.selectionAnchorIndex = anchor;
    }
    if (anchor === -1) {
      appState.selection.clear();
      appState.selection.add(index);
      appState.selectedIndex = index;
      appState.selectionAnchorIndex = index;
    } else {
      const start = Math.min(anchor, index);
      const end = Math.max(anchor, index);
      appState.selection.clear();
      for (let i = start; i <= end; i++) {
        appState.selection.add(i);
      }
      appState.selectedIndex = index;
    }
  } else {
    // 通常のクリック（単一選択）
    appState.selection.clear();
    appState.selection.add(index);
    appState.selectedIndex = index;
    appState.selectionAnchorIndex = index;
  }

  if (appState.selectedIndex === -1) {
    uiManager.updateSelectionUI();
    clearMetadataUI();
    return;
  }

  uiManager.updateSelectionUI();

  // 選択した画像が画面内に表示されるように自動スクロール (仮想スクロール対応)
  const container = uiManager.elements.thumbnailGrid;
  if (container) {
    const itemSize = parseFloat(uiManager.elements.thumbnailSizeSlider?.value) || 120;
    const gap = 8;
    const padding = 8;
    const width = container.clientWidth - (padding * 2);
    const cols = Math.max(1, Math.floor((width + gap) / (itemSize + gap)));

    const row = Math.floor(index / cols);
    const targetY = row * (itemSize + gap);

    if (targetY < container.scrollTop) {
      container.scrollTop = targetY;
    } else if (targetY + itemSize + gap > container.scrollTop + container.clientHeight) {
      container.scrollTop = targetY + itemSize + gap - container.clientHeight + padding * 2;
    }
  }

  // リストビューのスクロール位置を調整 (仮想スクロール対応)
  const listContainer = document.getElementById('center-top');
  if (listContainer) {
    const rowHeight = 28;
    const theadHeight = 32;
    const targetY = theadHeight + (index * rowHeight);

    // ヘッダーが position: sticky; top: 0; であるため、表示領域の上端は scrollTop + theadHeight
    if (targetY < listContainer.scrollTop + theadHeight) {
      listContainer.scrollTop = targetY - theadHeight;
    } else if (targetY + rowHeight > listContainer.scrollTop + listContainer.clientHeight) {
      listContainer.scrollTop = targetY + rowHeight - listContainer.clientHeight;
    }
  }

  syncInspectorForCurrentSelection(index);
}

/**
 * 現在の選択状態（複数選択または単一選択）に応じて右ペインのインスペクター表示を更新します。
 * 保留中のデバウンスタイマーを取り消した上で、複数選択時は複数選択概要を描画し、
 * 単一選択時はデバウンス後に該当ファイルのメタデータを取得して描画します。
 *
 * @param {number} targetIndex - 単一選択時にメタデータを取得する対象インデックス
 */
function syncInspectorForCurrentSelection(targetIndex) {
  // インスペクターの更新 (短時間の連続移動を30〜50msでデバウンスし、不要なIPCを間引く)
  if (_inspectorDebounceTimer) {
    clearTimeout(_inspectorDebounceTimer);
    _inspectorDebounceTimer = null;
  }

  if (appState.selection.size > 1) {
    renderMultipleSelectionSummary();
  } else {
    _inspectorDebounceTimer = setTimeout(async () => {
      _inspectorDebounceTimer = null;
      if (appState.selectedIndex !== targetIndex || appState.selection.size !== 1) {
        return;
      }
      try {
        const file = await window.veloceAPI.getFileByIndex(targetIndex);
        // await 完了時点で選択がすでに別の index に移っていたら renderMetadata を呼ばない
        if (appState.selectedIndex !== targetIndex || appState.selection.size !== 1) {
          return;
        }
        if (file) renderMetadata(file);
      } catch (err) {
        console.error('Failed to get file for inspector:', err);
      }
    }, CONFIG.SELECT_METADATA_DELAY);
  }
}

function openViewer(index, filePath = null, width = 0, height = 0) {
  if (index < 0 && !filePath) return;

  const targetFilePath = filePath || null;

  // パスが判明している場合のみ、初期表示用のデータを LocalStorage に保存して直接渡す
  // 未判明の場合でも Rust 側でインデックスからパスと寸法を解決し、ビューアーは ?index= と get_viewer_image で初期表示できる
  if (targetFilePath) {
    localStorage.setItem('viewerInitialData', JSON.stringify({
      path: targetFilePath,
      total: appState.totalCount,
      index: index
    }));
  } else {
    localStorage.removeItem('viewerInitialData');
  }

  // パス配列はRust側にあるため転送不要
  localStorage.removeItem('viewerPaths');
  localStorage.removeItem('viewerStartIndex');

  window.veloceAPI.openViewer({
    currentIndex: index,
    filePath: targetFilePath,
    width: width || 0,
    height: height || 0,
    monitorWidth: window.screen.availWidth,
    monitorHeight: window.screen.availHeight
  });
}

// (Help & License overlays are modularized into renderer-help.js)

/**
 * 現在のタブの状態を同期します。
 */
function updateCurrentTabState() {
  syncCurrentTabState(appState, uiManager);
}


/**
 * タブの状態をローカルストレージに保存します。
 */
function saveTabsState() {
  return persistTabsState(appState, uiManager);
}

/**
 * パスからタブの表示名を取得します。
 */
function getTabNameForPath(path) {
  if (path.startsWith('duplicates://')) {
    return '重複ファイル';
  }
  if (path.startsWith('smart://')) {
    const id = path.replace('smart://', '');
    const sf = appState.smartFolders?.find(f => f.id === id);
    if (sf) return sf.name;
    return 'スマートフォルダ';
  }
  return resolveTabName(path, appState.favorites);
}

// ============================================================================
// 4. Event Handlers (User Interactions)
// ============================================================================

const menuNewFolder = createMenuItem('フォルダを新規作成', UIManager.ICONS.FOLDER_PLUS, async () => {
  if (!contextMenu.targetFolder) return;
  const folderName = await uiManager.showPrompt('新しいフォルダ名を入力してください:');
  if (folderName !== null) {
    const validation = validateFilename(folderName);
    if (!validation.valid) {
      showNotification(validation.message, 'warning');
      return;
    }

    const parentPath = contextMenu.targetFolder.path;
    const result = await window.veloceAPI.createFolder(parentPath, folderName);
    if (result && result.success) {
      showNotification(`フォルダ「${folderName}」を作成しました`, 'success');
      await refreshTree();

      await expandTreeToPath(parentPath, true);
      const escapedParentPath = CSS.escape(parentPath);
      const parentDiv = document.querySelector(`.tree-item[data-path="${escapedParentPath}"]`);
      if (parentDiv && parentDiv.expandNode) {
        await parentDiv.expandNode();
      }

      if (appState.currentDirectory) {
        const escapedCurrent = CSS.escape(appState.currentDirectory);
        const currentDiv = document.querySelector(`.tree-item[data-path="${escapedCurrent}"]`);
        if (currentDiv) {
          const activeItem = document.querySelector('.tree-item.selected');
          if (activeItem) activeItem.classList.remove('selected');
          currentDiv.classList.add('selected');
        }
      }
    } else {
      const errorMsg = result ? result.error : 'Unknown error';
      showNotification(`フォルダの作成に失敗しました: ${errorMsg}`, 'error');
    }
  }
});

// (Inspector DOM Pool and renderMetadata are modularized into renderer-inspector.js)


const menuRenameFolder = createMenuItem('フォルダ名を変更...', UIManager.ICONS.FOLDER_PEN, async () => {
  if (!contextMenu.targetFolder) return;
  const oldPath = contextMenu.targetFolder.path;
  const newName = await uiManager.showPrompt('新しいフォルダ名を入力してください:', contextMenu.targetFolder.name);
  if (newName !== null && newName !== contextMenu.targetFolder.name) {
    const valResult = validateFilename(newName, 'フォルダ名');
    if (!valResult.valid) {
      showNotification(valResult.message, 'warning');
      return;
    }

    const result = await window.veloceAPI.renameFolder(oldPath, newName);
    if (result && result.success) {
      appState.undoStack.push({ type: 'RENAME_FOLDER', oldPath, newPath: result.path });
      syncFolderRatingsOnRename(oldPath, result.path);
      showNotification(`フォルダ名を「${newName}」に変更しました`, 'success');
      const { currentDirChanged } = syncFolderRenameInRendererState(oldPath, result.path);
      if (currentDirChanged) {
        refreshFileList(false);
      }
      await refreshTree();
    } else {
      showNotification(`フォルダ名の変更に失敗しました: ${result ? result.error : '不明なエラー'}`, 'warning');
    }
  }
});

const menuDeleteFolder = createMenuItem('フォルダを削除', UIManager.ICONS.FOLDER_X, async () => {
  if (!contextMenu.targetFolder) return;
  const oldPath = contextMenu.targetFolder.path;
  const isConfirmed = await uiManager.showConfirm(`本当にフォルダ「${contextMenu.targetFolder.name}」をゴミ箱に移動しますか？`);
  if (isConfirmed) {
    const result = await window.veloceAPI.trashFolder(oldPath);
    if (result && result.success) {
      showNotification(`フォルダ「${contextMenu.targetFolder.name}」をゴミ箱に移動しました`, 'warning');
      const { currentDirChanged } = syncFolderDeleteInRendererState(oldPath);
      if (currentDirChanged) {
        await refreshFileList();
      }
      await refreshTree();
    } else {
      const errorMsg = result ? result.error : 'Unknown error';
      showNotification(`フォルダの削除に失敗しました: ${errorMsg}`, 'error');
    }
  }
}, true, 'Delete');

const menuRenameFile = createMenuItem('ファイル名を変更...', UIManager.ICONS.FILE_PEN, renameSelectedFile, false, 'F2');
/**
 * 2つの画像を選択してDiff比較モーダルを開きます。
 * @param {number[]} indices 比較対象の2つのアイテムインデックス
 */
export async function openDiffModal(indices) {
  if (!indices || indices.length !== 2) return;
  const file1 = await window.veloceAPI.getFileByIndex(indices[0]);
  const file2 = await window.veloceAPI.getFileByIndex(indices[1]);
  if (!file1 || !file2) return;

  uiManager.showToast('比較データを読み込み中', 0, 'diff-loading', 'info');
  try {
    const [meta1, meta2] = await Promise.all([
      window.veloceAPI.parseMetadata(file1.path),
      window.veloceAPI.parseMetadata(file2.path)
    ]);
    uiManager.dismissToast('diff-loading');
    uiManager.showDiffModal(file1, file2, meta1, meta2);
  } catch (err) {
    console.error('Failed to load diff metadata:', err);
    uiManager.dismissToast('diff-loading');
    uiManager.showToast('比較データの読み込みに失敗しました。', 3000, null, 'warning');
  }
}

const menuDiffFiles = createMenuItem('2つの画像を比較...', UIManager.ICONS.DIFF, async () => {
  if (appState.selection.size === 2) {
    await openDiffModal(Array.from(appState.selection));
  }
}, false, 'D');
const menuRebuildCache = createMenuItem('選択項目のキャッシュを再構築', UIManager.ICONS.REFRESH, rebuildSelectedCache);

const menuRebuildFolderCache = createMenuItem('フォルダ全体のキャッシュを再構築', UIManager.ICONS.REFRESH, async () => {
  try {
    if (!appState.currentDirectory) return;
    uiManager.showToast('フォルダ全体のキャッシュを再構築しています...', 0, 'rebuild-folder', 'info');

    const pathsToRebuild = [];
    const total = appState.totalCount;
    const batchSize = 1000;
    for (let i = 0; i < total; i += batchSize) {
      const size = Math.min(batchSize, total - i);
      const files = await window.veloceAPI.getItems(i, size);
      for (const file of files) {
        pathsToRebuild.push(file.path);
        file.hasThumbnailCache = false;
        if (appState.thumbnailUrls.has(file.path)) {
          const oldUrl = appState.thumbnailUrls.get(file.path);
          if (oldUrl && oldUrl.startsWith('blob:')) URL.revokeObjectURL(oldUrl);
          appState.thumbnailUrls.delete(file.path);
        }
      }
    }

    if (window.veloceAPI && window.veloceAPI.clearMetadataCache) {
      await window.veloceAPI.clearMetadataCache(pathsToRebuild);

      appState.thumbnailTotalRequested = pathsToRebuild.length;
      appState.thumbnailCompleted = 0;

      const tm = window.thumbnailManager;
      const uiMgr = window.uiManager || uiManager;
      const PLACEHOLDER_GIF_URL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

      if (!appState.rebuiltPaths) appState.rebuiltPaths = new Set();
      pathsToRebuild.forEach(p => {
        appState.thumbnailCounted.delete(p);
        appState.rebuiltPaths.add(p);
        if (tm && typeof tm.remove === 'function') {
          tm.remove(p);
        }
        if (uiMgr && uiMgr._domByPath) {
          const wrapper = uiMgr._domByPath.get(p);
          if (wrapper) {
            wrapper.classList.add('loading');
            wrapper._thumbPlaceholder = true;
            const img = wrapper.children ? wrapper.children[0] : null;
            if (img) {
              img.dataset.currentSrc = '';
              img.classList.add('loading');
              img.src = PLACEHOLDER_GIF_URL;
            }
          }
        }
      });

      if (typeof uiManager.invalidateItemWindowCache === 'function') {
        uiManager.invalidateItemWindowCache();
      }
      if (typeof uiManager.updateVirtualGrid === 'function') {
        await uiManager.updateVirtualGrid(true);
      }

      if (window.thumbnailManager) {
        if (typeof window.thumbnailManager.enqueueRebuild === 'function') {
          window.thumbnailManager.enqueueRebuild(pathsToRebuild);
        } else if (typeof window.thumbnailManager.unshiftPreload === 'function') {
          window.thumbnailManager.unshiftPreload(pathsToRebuild);
        }
      }

      uiManager.dismissToast('rebuild-folder');

      if (typeof window.updateThumbnailToast === 'function') window.updateThumbnailToast();
      if (typeof window.processNextTask === 'function') window.processNextTask();
    } else {
      uiManager.showToast("エラー: APIが見つかりません", 5000, 'error');
      if (typeof uiManager.invalidateItemWindowCache === 'function') {
        uiManager.invalidateItemWindowCache();
      }
      if (typeof uiManager.updateVirtualGrid === 'function') {
        uiManager.updateVirtualGrid(true);
      }
    }

    if (typeof uiManager.updateVirtualList === 'function') {
      uiManager.updateVirtualList(true);
    }
  } catch (err) {
    uiManager.showToast(`再構築に失敗しました: ${err}`, 3000, 'rebuild-folder', 'error');
  }
});
const menuDeleteFile = createMenuItem('ファイルを削除', UIManager.ICONS.FILE_X, deleteSelectedFiles, true, 'Delete');
const menuSendTo = createSendToSubmenuElement({
  iconSvg: UIManager.ICONS.SEND,
  chevronSvg: UIManager.ICONS.CHEVRON_RIGHT
});

/**
 * ソート条件を変更し、UIインジケーター・現在のフォルダ・アクティブタブ・グローバル設定へ同期して再描画をスケジュールします。
 * @param {string} [key] - ソート対象キー（省略時は現在のキー）
 * @param {boolean} [asc] - 昇順フラグ（省略時は現在の値）
 */
function applySortChange(key, asc) {
  if (key) appState.sortConfig.key = key;
  if (asc !== undefined) appState.sortConfig.asc = asc;

  setSetting('currentSort', JSON.stringify(appState.sortConfig));
  if (appState.currentDirectory) {
    setFolderSort(appState.currentDirectory, appState.sortConfig);
  }

  const activeTab = appState.tabs && appState.tabs[appState.activeTabIndex];
  if (activeTab) {
    activeTab.sortConfig = { ...appState.sortConfig };
    saveTabsState();
  }

  updateSortIndicators();
  scheduleRefresh();
}

const menuAddFavorite = createMenuItem('お気に入りに追加', UIManager.ICONS.STAR, async () => {
  if (!contextMenu.targetFolder) return;
  const path = contextMenu.targetFolder.path;
  const name = contextMenu.targetFolder.name;
  if (appState.favorites.find(f => f.path === path)) {
    showNotification(`「${name}」はすでにお気に入りにあります`, 'warning');
    return;
  }
  appState.favorites.push({ id: Date.now().toString(), name, path, icon: 'star', color: 'default' });
  setSetting('favorites', JSON.stringify(appState.favorites));
  renderFavorites();

  // 現在開いているタブの中で該当パスがあれば、お気に入りの名前に更新する
  let tabUpdated = false;
  appState.tabs.forEach(t => {
    if (t.path === path) {
      t.name = name;
      tabUpdated = true;
    }
  });
  if (tabUpdated) { saveTabsState(); uiManager.renderTabs(); }

  showNotification(`「${name}」をお気に入りに追加しました`, 'success');
});

const menuAddSmartFolder = createMenuItem('スマートフォルダを追加...', UIManager.ICONS.FOLDER_PLUS, () => {
  showEditSmartFolderModal({ name: '', icon: 'FAV_STAR', color: 'orange', conditions: [] }, true, {
    createSmartFolderNode,
    refreshFileList,
    updateSmartFolderCountsUI
  });
});

const menuEditSmartFolder = createMenuItem('スマートフォルダを編集...', UIManager.ICONS.EDIT, () => {
  if (!contextMenu.targetSmartFolderId) return;
  const sf = appState.smartFolders.find(f => f.id === contextMenu.targetSmartFolderId);
  if (sf) {
    showEditSmartFolderModal(sf, false, {
      createSmartFolderNode,
      refreshFileList,
      updateSmartFolderCountsUI
    });
  }
});

const menuDuplicateSmartFolder = createMenuItem('スマートフォルダを複製...', UIManager.ICONS.COPY || '', () => {
  if (!contextMenu.targetSmartFolderId) return;
  const sf = appState.smartFolders.find(f => f.id === contextMenu.targetSmartFolderId);
  if (sf) {
    const newName = `${sf.name || '無題のスマートフォルダ'} (1)`;
    const newSf = {
      name: newName,
      icon: sf.icon,
      color: sf.color,
      conditions: sf.conditions ? JSON.parse(JSON.stringify(sf.conditions)) : []
    };
    showEditSmartFolderModal(newSf, true, {
      createSmartFolderNode,
      refreshFileList,
      updateSmartFolderCountsUI
    });
  }
});


const menuDeleteSmartFolder = createMenuItem('スマートフォルダを削除', UIManager.ICONS.TRASH, async () => {
  if (!contextMenu.targetSmartFolderId) return;
  const id = contextMenu.targetSmartFolderId;
  const index = appState.smartFolders.findIndex(f => f.id === id);
  if (index !== -1) {
    appState.smartFolders = await SmartFolderStore.deleteFolder(id);

    const node = document.querySelector(`.smart-folder-item[data-id="${id}"]`);
    if (node) node.remove();
  }
}, true);

const menuPrecacheFolder = createMenuItem('これ以下のファイル情報をすべて取得', UIManager.ICONS.REFRESH, async () => {
  if (contextMenu.targetFolder && contextMenu.targetFolder.path) {
    const path = contextMenu.targetFolder.path;
    showNotification('キャッシュの作成を開始しました。処理中はアプリを閉じないでください。', 'info', null, 'precache');
    try {
      const status = await window.__TAURI__.invoke('precache_directory_recursively', { targetPath: path });
      if (status !== 'superseded') {
        showNotification('キャッシュの作成が完了しました', 'success', null, 'precache');
      }
    } catch (e) {
      showNotification(`エラーが発生しました: ${e}`, 'error', null, 'precache');
    }
  }
});

const menuEditFavorite = createMenuItem('お気に入りを編集...', UIManager.ICONS.EDIT, () => {
  if (!contextMenu.targetFavoriteId) return;
  const fav = appState.favorites.find(f => String(f.id) === String(contextMenu.targetFavoriteId));
  if (fav) {
    contextMenu.editingFavoriteId = fav.id;
    showEditFavoriteModal(fav, {
      renderFavorites,
      saveTabsState,
      renderTabs: () => uiManager.renderTabs()
    });
  }
});

const menuDeleteFavorite = createMenuItem('お気に入りを削除', UIManager.ICONS.TRASH, async () => {
  if (!contextMenu.targetFavoriteId) return;
  const favIndex = appState.favorites.findIndex(f => f.id === contextMenu.targetFavoriteId);
  if (favIndex > -1) {
    const fav = appState.favorites[favIndex];
    const isConfirmed = await uiManager.showConfirm(`「${fav.name}」をお気に入りから削除しますか？`);
    if (isConfirmed) {
      appState.favorites.splice(favIndex, 1);
      setSetting('favorites', JSON.stringify(appState.favorites));
      renderFavorites();

      // 現在開いているタブの中から該当パスを探してデフォルトのフォルダ名に戻す
      let tabUpdated = false;
      appState.tabs.forEach(t => {
        if (t.path === fav.path) {
          t.name = getTabNameForPath(t.path);
          tabUpdated = true;
        }
      });
      if (tabUpdated) { saveTabsState(); uiManager.renderTabs(); }

      showNotification(`お気に入りから削除しました`, 'success');
    }
  }
}, true);

const menuOpenInExplorer = createMenuItem('エクスプローラで開く', UIManager.ICONS.FOLDER_OPEN, async () => {
  let path = '';
  if (contextMenu.targetFavoritePath) path = contextMenu.targetFavoritePath;
  else if (contextMenu.targetFolder) path = contextMenu.targetFolder.path;

  if (path && window.veloceAPI.openInExplorer) {
    try {
      await window.veloceAPI.openInExplorer(path);
    } catch (e) {
      showNotification(`開けませんでした: ${e}`, 'error');
    }
  }
});

const menuOpenInNewTab = createMenuItem('新しいタブで開く', UIManager.ICONS.FILE_PLUS, async () => {
  let path = '';
  let name = '';
  if (contextMenu.targetFavoritePath) {
    path = contextMenu.targetFavoritePath;
    const fav = appState.favorites.find(f => f.id === contextMenu.targetFavoriteId);
    name = fav ? fav.name : (path.split('\\').pop() || path);
  } else if (contextMenu.targetFolder) {
    path = contextMenu.targetFolder.path;
    name = contextMenu.targetFolder.name;
  }

  if (path) {
    const newTab = {
      id: Date.now(),
      path: path,
      name: name,
      isNew: true,
      searchQuery: '',
      sortConfig: { key: 'name', asc: true },
      scrollTop: 0,
      history: [path],
      historyIndex: 0
    };
    appState.tabs.push(newTab);
    saveTabsState();

    await window.onTabClick(appState.tabs.length - 1);

    const container = document.getElementById('tab-container');
    if (container) {
      container.scrollLeft = container.scrollWidth;
    }
  }
});

const menuReloadFolder = createMenuItem('フォルダを再読み込み', UIManager.ICONS.RELOAD, async () => {
  if (contextMenu.targetFolderElement && contextMenu.targetFolderElement.reloadFolder) {
    await contextMenu.targetFolderElement.reloadFolder();

    // 現在アクティブなタブで開いているフォルダ（またはその親）なら、メインビューも再読込する
    const currentTab = appState.tabs[appState.activeTabIndex];
    if (currentTab && contextMenu.targetFolder && currentTab.path === contextMenu.targetFolder.path) {
      if (typeof refreshFileList === 'function') {
        await refreshFileList(true);
      } else if (window.veloceAPI && window.veloceAPI.loadDirectory) {
        if (window.veloceAPI.setViewParams) {
          await appState.setViewParams(true);
        }
        await window.veloceAPI.loadDirectory(currentTab.path);
      }
    }
  } else {
    // 中央ペインの背景などから呼ばれた場合は、現在のフォルダを再読み込みする
    if (typeof refreshFileList === 'function') {
      await refreshFileList(true);
    }
  }
}, false, 'F5');

// --- タブ用メニューの作成 ---
const menuTabClose = createMenuItem('閉じる', UIManager.ICONS.X, () => {
  if (contextMenu.targetTabIndex !== undefined) {
    window.onTabClose(contextMenu.targetTabIndex);
  }
});

const menuTabDuplicate = createMenuItem('タブを複製', UIManager.ICONS.COPY, async () => {
  if (contextMenu.targetTabIndex === undefined) return;

  const sourceIndex = contextMenu.targetTabIndex;
  const sourceTab = appState.tabs[sourceIndex];
  if (!sourceTab) return;

  // 複製時はUIの状態を最新にして引き継ぐ
  if (sourceIndex === appState.activeTabIndex) {
    updateCurrentTabState();
  }

  const newTab = {
    id: Date.now(),
    path: sourceTab.path,
    name: sourceTab.name,
    isNew: true,
    searchQuery: sourceTab.searchQuery || '',
    sortConfig: sourceTab.sortConfig ? JSON.parse(JSON.stringify(sourceTab.sortConfig)) : { key: 'name', asc: true },
    scrollTop: sourceTab.scrollTop || 0,
    history: [...(sourceTab.history || [sourceTab.path])],
    historyIndex: sourceTab.historyIndex !== undefined ? sourceTab.historyIndex : 0
  };

  const insertAtIndex = sourceIndex + 1;
  appState.tabs.splice(insertAtIndex, 0, newTab);

  appState.activeTabIndex = -1; // 切り替えを強制
  await window.onTabClick(insertAtIndex);
});

const menuTabCloseOthers = createMenuItem('他のタブをすべて閉じる', UIManager.ICONS.X_CIRCLE, async () => {
  if (contextMenu.targetTabIndex !== undefined) {
    const targetTab = appState.tabs[contextMenu.targetTabIndex];
    appState.tabs = [targetTab];
    appState.activeTabIndex = -1; // 再読み込みを強制するためリセット
    saveTabsState();
    uiManager.renderTabs();
    await window.onTabClick(0);
  }
});

const menuTabCloseRight = createMenuItem('右側のタブをすべて閉じる', UIManager.ICONS.ARROW_RIGHT_TO_LINE, async () => {
  if (contextMenu.targetTabIndex !== undefined) {
    const targetIndex = contextMenu.targetTabIndex;
    if (targetIndex >= appState.tabs.length - 1) return;

    appState.tabs.splice(targetIndex + 1);

    if (appState.activeTabIndex > targetIndex) {
      appState.activeTabIndex = -1; // 再読み込みを強制
      saveTabsState();
      uiManager.renderTabs();
      await window.onTabClick(targetIndex);
    } else {
      saveTabsState();
      uiManager.renderTabs();
    }
  }
});

const menuTabOpenExplorer = createMenuItem('エクスプローラで開く', UIManager.ICONS.FOLDER_OPEN, async () => {
  if (contextMenu.targetTabIndex !== undefined) {
    const tab = appState.tabs[contextMenu.targetTabIndex];
    if (tab && window.veloceAPI.openInExplorer) {
      try {
        await window.veloceAPI.openInExplorer(tab.path);
      } catch (e) {
        showNotification(`開けませんでした: ${e}`, 'error');
      }
    }
  }
});

const menuTabCopyPath = createMenuItem('パスをコピー', UIManager.ICONS.CLIPBOARD, async () => {
  if (contextMenu.targetTabIndex !== undefined) {
    const tab = appState.tabs[contextMenu.targetTabIndex];
    if (tab) {
      try {
        await navigator.clipboard.writeText(tab.path);
        showNotification('パスをコピーしました', 'success');
      } catch (e) {
        showNotification('コピーに失敗しました', 'error');
      }
    }
  }
});

const menuCopyPath = createMenuItem('パスをコピー', UIManager.ICONS.CLIPBOARD, async () => {
  let textToCopy = null;
  if (contextMenu.targetFolder && contextMenu.targetFolder.path) {
    textToCopy = contextMenu.targetFolder.path;
  }
  if (textToCopy && !textToCopy.startsWith('smart://') && !textToCopy.startsWith('duplicates://')) {
    try {
      await navigator.clipboard.writeText(textToCopy);
      showNotification('パスをコピーしました', 'success');
    } catch (e) {
      showNotification('コピーに失敗しました', 'error');
    }
  }
});


const menuTabAddFavorite = createMenuItem('お気に入りに追加', UIManager.ICONS.STAR, () => {
  if (contextMenu.targetTabIndex !== undefined) {
    if (menuTabAddFavorite.disabled) return;
    const tab = appState.tabs[contextMenu.targetTabIndex];
    if (tab) {
      const path = tab.path;
      const name = tab.name;
      if (appState.favorites.find(f => f.path === path)) {
        return;
      }
      appState.favorites.push({ id: Date.now().toString(), name, path, icon: 'star', color: 'default' });
      setSetting('favorites', JSON.stringify(appState.favorites));
      renderFavorites();

      // タブの名前をお気に入りの名前に更新
      let tabUpdated = false;
      appState.tabs.forEach(t => {
        if (t.path === path) {
          t.name = name;
          tabUpdated = true;
        }
      });
      if (tabUpdated) { saveTabsState(); uiManager.renderTabs(); }

      showNotification(`「${name}」をお気に入りに追加しました`, 'success');
    }
  }
});

// ----------------------------------------------------
// 宣言的コンテキストメニューの定義・登録
// ----------------------------------------------------
contextMenuManager.register('inspector-header', [
  { id: 'open-in-new-tab', element: menuOpenInNewTab },
  { id: 'open-in-explorer', element: menuOpenInExplorer },
  { id: 'copy-path', element: menuCopyPath }
]);

contextMenuManager.register('tab', [
  { id: 'tab-open-explorer', element: menuTabOpenExplorer },
  { id: 'tab-copy-path', element: menuTabCopyPath },
  { type: 'separator' },
  { id: 'tab-duplicate', element: menuTabDuplicate },
  { id: 'tab-close', element: menuTabClose, enabled: (ctx) => ctx.tabsCount > 1 },
  { id: 'tab-close-others', element: menuTabCloseOthers, enabled: (ctx) => ctx.tabsCount > 1 },
  { id: 'tab-close-right', element: menuTabCloseRight, enabled: (ctx) => ctx.index < ctx.tabsCount - 1 },
  { type: 'separator' },
  { id: 'tab-add-favorite', element: menuTabAddFavorite, enabled: (ctx) => !ctx.isFavorite }
]);

contextMenuManager.register('folder-tree', [
  { id: 'open-in-new-tab', element: menuOpenInNewTab },
  { id: 'open-in-explorer', element: menuOpenInExplorer },
  { id: 'copy-path', element: menuCopyPath },
  { id: 'reload-folder', element: menuReloadFolder },
  { id: 'precache-folder', element: menuPrecacheFolder },
  { type: 'separator' },
  { id: 'new-folder', element: menuNewFolder },
  { type: 'separator' },
  { id: 'rename-folder', element: menuRenameFolder, visible: (ctx) => !ctx.isRoot },
  { id: 'delete-folder', element: menuDeleteFolder, visible: (ctx) => !ctx.isRoot },
  { type: 'separator' },
  { id: 'add-favorite', element: menuAddFavorite, visible: (ctx) => !ctx.isRoot }
]);

contextMenuManager.register('thumbnail-item', [
  { id: 'rename-file', element: menuRenameFile, visible: (ctx) => ctx.selectionSize === 1 },
  { id: 'diff-files', element: menuDiffFiles, visible: (ctx) => ctx.selectionSize === 2 },
  { id: 'delete-file', element: menuDeleteFile },
  {
    id: 'send-to',
    element: menuSendTo,
    enabled: (ctx) => Boolean(ctx && ctx.hasSelectedFiles),
    beforeShow: (el, ctx) => {
      const apps = parseSendToApps(getSetting(SEND_TO_APPS_SETTING_KEY, '[]'));
      populateSendToSubmenu(el, {
        apps,
        settingsIconSvg: UIManager.ICONS.SETTINGS,
        onSelectApp: async (app) => {
          const filePaths = (ctx && Array.isArray(ctx.selectedFilePaths))
            ? ctx.selectedFilePaths
            : await getSelectedFilePathsForSendTo(appState.selection);
          await executeSendToApp(app, filePaths);
        },
        onOpenSettings: () => {
          openSendToAppsModal();
        }
      });
    }
  },
  { type: 'separator' },
  { id: 'rebuild-cache', element: menuRebuildCache }
]);

contextMenuManager.register('grid-background', [
  { id: 'reload-folder', element: menuReloadFolder },
  { type: 'separator' },
  { id: 'rebuild-folder-cache', element: menuRebuildFolderCache }
]);

contextMenuManager.register('favorite', [
  { id: 'open-in-new-tab', element: menuOpenInNewTab },
  { id: 'open-in-explorer', element: menuOpenInExplorer },
  { id: 'copy-path', element: menuCopyPath },
  { type: 'separator' },
  { id: 'edit-favorite', element: menuEditFavorite },
  { id: 'delete-favorite', element: menuDeleteFavorite }
]);

contextMenuManager.register('smart-folder', [
  { id: 'open-in-new-tab', element: menuOpenInNewTab },
  { type: 'separator' },
  { id: 'edit-smart-folder', element: menuEditSmartFolder },
  { id: 'duplicate-smart-folder', element: menuDuplicateSmartFolder },
  { id: 'delete-smart-folder', element: menuDeleteSmartFolder }
]);

contextMenuManager.register('smart-folder-background', [
  { id: 'add-smart-folder', element: menuAddSmartFolder }
]);

window.onTabContextMenu = (e, index) => {
  e.preventDefault();
  e.stopPropagation();

  const tab = appState.tabs[index];
  contextMenuManager.show('tab', {
    targetTabIndex: index,
    index,
    tab,
    tabsCount: appState.tabs.length,
    isFavorite: tab ? appState.favorites.some(f => f.path === tab.path) : false
  }, e.clientX, e.clientY);
};

const closeAllMenus = (e) => {
  let t = e ? e.target : null;
  // テキストノードがクリックされた場合は親要素を取得
  if (t && t.nodeType === Node.TEXT_NODE) t = t.parentNode;

  const isChevronClick = Boolean(t && t.closest && t.closest('.address-bar-chevron'));

  if (t && t.closest) {
    // メニュー自身をクリックした場合は閉じない
    if (t.closest('#context-menu') || t.closest('#tab-list-menu') || t.closest('#history-menu') || t.closest('#bookmark-overflow-menu') || t.closest('#address-bar-menu')) return;
    // タブリスト展開ボタンは専用のトグル制御があるため無視
    if (t.closest('#titlebar-tab-list')) return;
    // 履歴ボタンでのクリック時は長押しによるメニュー維持を優先するため除外
    if (e && e.type === 'click' && (t.closest('#nav-back-btn') || t.closest('#nav-forward-btn'))) return;
  }

  // 現在の display 状態を問わず、強制的にすべて非表示にする
  if (typeof contextMenuManager !== 'undefined' && contextMenuManager) {
    contextMenuManager.hide();
  } else if (typeof contextMenu !== 'undefined' && contextMenu) {
    contextMenu.classList.remove('show');
  }
  if (typeof tabListMenu !== 'undefined' && tabListMenu) tabListMenu.classList.remove('show');
  const historyMenu = document.getElementById('history-menu');
  if (historyMenu) historyMenu.classList.remove('show');
  const overflowMenu = document.getElementById('bookmark-overflow-menu');
  if (overflowMenu) overflowMenu.classList.remove('show');
  if (!isChevronClick) {
    closeAddressBarMenu();
  }

  const tabListBtn = document.getElementById('titlebar-tab-list');
  if (tabListBtn) tabListBtn.classList.remove('open');
  const overflowBtn = document.getElementById('bookmark-overflow-btn');
  if (overflowBtn) overflowBtn.classList.remove('open');
  document.querySelectorAll('.context-menu-item.open').forEach(el => el.classList.remove('open'));
};

let _suppressNextSyntheticContextMenuUntil = 0;

/**
 * テキスト編集用の入力要素（input/textarea/contentEditable）かを判定する
 * （チェックボックス・レンジスライダー等はブラウザ既定メニュー抑止の対象とする）
 * @param {EventTarget|null} target
 * @returns {boolean}
 */
function isTextEditableElement(target) {
  const el = target && target.nodeType === Node.TEXT_NODE ? target.parentElement : target;
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName ? el.tagName.toLowerCase() : '';
  if (tag === 'textarea') return true;
  if (tag === 'input') {
    const type = (el.type || 'text').toLowerCase();
    return !['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'file', 'color'].includes(type);
  }
  return false;
}

// 全てのマウス・タッチ操作の「キャプチャフェーズ（最優先）」で強制実行する
window.addEventListener('pointerdown', (e) => {
  _suppressNextSyntheticContextMenuUntil = 0;
  closeAllMenus(e);
}, true);
window.addEventListener('mousedown', (e) => {
  _suppressNextSyntheticContextMenuUntil = 0;
  closeAllMenus(e);
}, true);
window.addEventListener('click', closeAllMenus, true);
window.addEventListener('contextmenu', (e) => {
  if (isTextEditableElement(e.target)) {
    _suppressNextSyntheticContextMenuUntil = 0;
    closeAllMenus(e);
    return;
  }
  if (_suppressNextSyntheticContextMenuUntil > 0) {
    const shouldSuppress = Date.now() <= _suppressNextSyntheticContextMenuUntil;
    _suppressNextSyntheticContextMenuUntil = 0;
    if (shouldSuppress) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
  }
  closeAllMenus(e);
}, true);


initDragTooltip();
initGlobalDndHandlers({
  refreshFileList
});

function handleItemClick(e, isGrid) {
  appState.activeCenterPane = isGrid ? 'grid' : 'table';
  const item = e.target.closest(isGrid ? '.thumbnail-item' : 'tr');
  if (!item || !item.dataset.index) return;
  selectImage(parseInt(item.dataset.index, 10), e);
}

function handleItemDblClick(e, isGrid) {
  appState.activeCenterPane = isGrid ? 'grid' : 'table';
  const item = e.target.closest(isGrid ? '.thumbnail-item' : 'tr');
  if (!item || item.dataset.index === undefined) return;
  const idx = parseInt(item.dataset.index, 10);
  const filePath = item.dataset.filepath || null;
  if (!isNaN(idx)) {
    selectImage(idx, e);
    openViewer(idx, filePath);
  }
}


let itemContextMenuSeq = 0;

/**
 * 現在選択中のファイル（単一・複数）に対応するサムネイル/リスト行のコンテキストメニューを表示する
 * マウス右クリックとキーボード（Menuキー / Shift+F10）の両経路から共用する
 * @param {number} clientX
 * @param {number} clientY
 * @param {boolean} isGrid
 */
async function showSelectedThumbnailContextMenu(clientX, clientY, isGrid) {
  const selectionSet = appState.selection.size > 0
    ? appState.selection
    : (appState.selectedIndex > -1 ? new Set([appState.selectedIndex]) : new Set());
  if (selectionSet.size === 0) return;

  const reqId = ++itemContextMenuSeq;
  const selectedFilePaths = await getSelectedFilePathsForSendTo(selectionSet);
  if (reqId !== itemContextMenuSeq) return;

  contextMenuManager.show('thumbnail-item', {
    selectionSize: selectionSet.size,
    selectedFilePaths,
    hasSelectedFiles: selectedFilePaths.length > 0,
    isGrid
  }, clientX, clientY);
}

/**
 * フォルダツリーの選択中ノード向けコンテキストメニューを表示する
 * @param {HTMLElement} itemDiv
 * @param {number} clientX
 * @param {number} clientY
 */
function showFolderTreeContextMenu(itemDiv, clientX, clientY) {
  if (!itemDiv) return;
  const activeItem = document.querySelector('#dir-tree .tree-item.selected');
  if (activeItem) activeItem.classList.remove('selected');
  itemDiv.classList.add('selected');

  const isRoot = itemDiv.dataset.isRoot === 'true';

  contextMenuManager.show('folder-tree', {
    targetFolder: {
      path: itemDiv.dataset.path,
      name: itemDiv.dataset.name
    },
    targetFolderElement: itemDiv,
    isRoot
  }, clientX, clientY);
}

/**
 * キーボードからメニューを開く際のアンカー要素とコンテナから表示座標を算出する
 * レイアウト未確定時（jsdom等）はフォールバック座標を返す
 * @param {HTMLElement|null} targetEl
 * @param {HTMLElement|null} containerEl
 * @returns {{ x: number, y: number }}
 */
function resolveElementContextMenuCoords(targetEl, containerEl) {
  const rect = targetEl && typeof targetEl.getBoundingClientRect === 'function'
    ? targetEl.getBoundingClientRect()
    : null;
  const contRect = containerEl && typeof containerEl.getBoundingClientRect === 'function'
    ? containerEl.getBoundingClientRect()
    : null;

  let baseRect = rect && rect.width > 0 && rect.height > 0 ? rect : null;
  if (baseRect && contRect && contRect.width > 0 && contRect.height > 0) {
    const left = Math.max(baseRect.left, contRect.left);
    const right = Math.min(baseRect.right, contRect.right);
    const top = Math.max(baseRect.top, contRect.top);
    const bottom = Math.min(baseRect.bottom, contRect.bottom);
    if (right > left && bottom > top) {
      baseRect = { left, right, top, bottom, width: right - left, height: bottom - top };
    } else {
      baseRect = contRect;
    }
  } else if (!baseRect && contRect && contRect.width > 0 && contRect.height > 0) {
    baseRect = contRect;
  }

  if (!baseRect) {
    return { x: 100, y: 100 };
  }

  const maxW = Math.max(1, window.innerWidth || 1000);
  const maxH = Math.max(1, window.innerHeight || 800);
  const x = Math.max(0, Math.min(maxW - 1, Math.round(baseRect.left + baseRect.width / 2)));
  const y = Math.max(0, Math.min(maxH - 1, Math.round(baseRect.top + baseRect.height / 2)));
  return { x, y };
}

/**
 * 現在の表示モード（グリッドまたはテーブル）から選択中ファイルのDOM要素を特定する
 * @param {boolean} isGrid
 * @returns {HTMLElement|null}
 */
function findSelectedFileElement(isGrid) {
  const container = isGrid ? uiManager.elements.thumbnailGrid : uiManager.elements.fileListBody;
  if (!container || typeof container.querySelector !== 'function') return null;

  const targetIndex = appState.selectedIndex > -1
    ? appState.selectedIndex
    : (appState.selection.size > 0 ? Array.from(appState.selection)[0] : -1);
  const selector = isGrid ? '.thumbnail-item' : 'tr';
  if (targetIndex > -1) {
    const indexedEl = container.querySelector(`${selector}[data-index="${targetIndex}"]`);
    if (indexedEl) return indexedEl;
  }
  return container.querySelector(`${selector}.selected`);
}

/**
 * Menuキー / Shift+F10 押下時に現在の選択状態・フォーカス領域に応じたアプリ側コンテキストメニューを開く
 * @returns {Promise<boolean>} メニューを開いた場合 true
 */
async function openContextMenuFromKeyboard() {
  const dupView = document.getElementById('duplicates-view');
  if (dupView && !dupView.hidden) return false;

  const activeEl = document.activeElement;
  if (activeEl && activeEl.closest && (activeEl.closest('#directories-section') || activeEl.closest('#dir-tree'))) {
    const selectedFolder = document.querySelector('#dir-tree .tree-item.selected');
    if (selectedFolder) {
      const { x, y } = resolveElementContextMenuCoords(selectedFolder, document.getElementById('directories-section'));
      closeAllMenus();
      showFolderTreeContextMenu(selectedFolder, x, y);
      return true;
    }
  }

  if (appState.selection.size > 0 || appState.selectedIndex > -1) {
    const isGrid = appState.activeCenterPane !== 'table';
    const targetEl = findSelectedFileElement(isGrid);
    const containerEl = isGrid ? uiManager.elements.thumbnailGrid : document.getElementById('center-top');
    const { x, y } = resolveElementContextMenuCoords(targetEl, containerEl);
    closeAllMenus();
    await showSelectedThumbnailContextMenu(x, y, isGrid);
    return true;
  }

  if (appState.currentDirectory || (activeEl && activeEl.closest && (activeEl.closest('#center-bottom') || activeEl.closest('#center-top')))) {
    const isGrid = appState.activeCenterPane !== 'table';
    const containerEl = isGrid ? uiManager.elements.thumbnailGrid : document.getElementById('center-top');
    const { x, y } = resolveElementContextMenuCoords(containerEl, containerEl);
    closeAllMenus();
    contextMenuManager.show('grid-background', { isGrid }, x, y);
    return true;
  }

  return false;
}

async function handleItemContextMenu(e, isGrid) {
  appState.activeCenterPane = isGrid ? 'grid' : 'table';
  e.preventDefault();
  e.stopPropagation();

  const item = e.target.closest(isGrid ? '.thumbnail-item' : 'tr');

  if (!item || !item.dataset.index) {
    appState.selection.clear();
    appState.selectedIndex = -1;
    uiManager.updateSelectionUI();

    contextMenuManager.show('grid-background', { isGrid }, e.clientX, e.clientY);
    return;
  }

  const index = parseInt(item.dataset.index, 10);

  if (!appState.selection.has(index)) selectImage(index);

  await showSelectedThumbnailContextMenu(e.clientX, e.clientY, isGrid);
}

uiManager.elements.thumbnailGrid.addEventListener('click', (e) => handleItemClick(e, true));
uiManager.elements.thumbnailGrid.addEventListener('dblclick', (e) => handleItemDblClick(e, true));
uiManager.elements.thumbnailGrid.addEventListener('dragstart', (e) => handleItemDragStart(e, true, { showNotification }));
uiManager.elements.thumbnailGrid.addEventListener('contextmenu', (e) => handleItemContextMenu(e, true));

// サムネイル上のファイル名の箇所に来たときだけカスタムツールチップを表示
let currentHoveredLabel = null;
uiManager.elements.thumbnailGrid.addEventListener('mouseover', (e) => {
  const label = e.target.closest('.thumbnail-label');
  if (!label) {
    if (currentHoveredLabel) {
      uiManager.hideCustomTooltip();
      currentHoveredLabel = null;
    }
    return;
  }
  if (label !== currentHoveredLabel) {
    currentHoveredLabel = label;
    const name = label.textContent;
    if (name) {
      uiManager.showCustomTooltip(name, e.clientX, e.clientY);
    } else {
      uiManager.hideCustomTooltip();
    }
  }
});
uiManager.elements.thumbnailGrid.addEventListener('mousemove', (e) => {
  const label = e.target.closest('.thumbnail-label');
  if (!label) {
    if (currentHoveredLabel) {
      uiManager.hideCustomTooltip();
      currentHoveredLabel = null;
    }
    return;
  }
  const name = label.textContent;
  if (name) {
    uiManager.showCustomTooltip(name, e.clientX, e.clientY);
  }
});
uiManager.elements.thumbnailGrid.addEventListener('mouseleave', () => {
  if (currentHoveredLabel) {
    uiManager.hideCustomTooltip();
    currentHoveredLabel = null;
  }
});
uiManager.elements.thumbnailGrid.addEventListener('mousedown', () => {
  if (currentHoveredLabel) {
    uiManager.hideCustomTooltip();
    currentHoveredLabel = null;
  }
});

uiManager.elements.fileListBody.addEventListener('click', (e) => handleItemClick(e, false));
uiManager.elements.fileListBody.addEventListener('dblclick', (e) => handleItemDblClick(e, false));
uiManager.elements.fileListBody.addEventListener('dragstart', (e) => handleItemDragStart(e, false, { showNotification }));
uiManager.elements.fileListBody.addEventListener('contextmenu', (e) => handleItemContextMenu(e, false));

// ファイル一覧テーブルのカスタムツールチップ表示
let currentHoveredListRow = null;
uiManager.elements.fileListBody.addEventListener('mouseover', (e) => {
  const tr = e.target.closest('tr');
  if (!tr) {
    if (currentHoveredListRow) {
      uiManager.hideCustomTooltip();
      currentHoveredListRow = null;
    }
    return;
  }
  const firstTd = tr.children[0];
  if (firstTd && (e.target === firstTd || firstTd.contains(e.target))) {
    const name = firstTd.textContent;
    if (name && name !== currentHoveredListRow) {
      currentHoveredListRow = name;
      uiManager.showCustomTooltip(name, e.clientX, e.clientY);
    }
  } else if (currentHoveredListRow) {
    uiManager.hideCustomTooltip();
    currentHoveredListRow = null;
  }
});
uiManager.elements.fileListBody.addEventListener('mousemove', (e) => {
  if (currentHoveredListRow) {
    uiManager.showCustomTooltip(currentHoveredListRow, e.clientX, e.clientY);
  }
});
uiManager.elements.fileListBody.addEventListener('mouseleave', () => {
  if (currentHoveredListRow) {
    uiManager.hideCustomTooltip();
    currentHoveredListRow = null;
  }
});
uiManager.elements.fileListBody.addEventListener('mousedown', () => {
  if (currentHoveredListRow) {
    uiManager.hideCustomTooltip();
    currentHoveredListRow = null;
  }
});

// ============================================================================
// Directory Tree Event Delegation
// ============================================================================
document.getElementById('left-pane')?.addEventListener('mousedown', () => {
  const dirSection = document.getElementById('directories-section');
  if (dirSection) dirSection.focus();
});
document.getElementById('center-top')?.addEventListener('mousedown', () => {
  appState.activeCenterPane = 'table';
});
document.getElementById('center-bottom')?.addEventListener('mousedown', () => {
  appState.activeCenterPane = 'grid';
});

uiManager.elements.dirTree.addEventListener('click', async (e) => {
  const toggleIcon = e.target.closest('.toggle-icon');
  const itemDiv = e.target.closest('.tree-item');
  if (!itemDiv) return;

  const childrenUl = itemDiv.nextElementSibling;
  const isExpanded = childrenUl && childrenUl.classList.contains('expanded');

  // トグルアイコンがクリックされた場合
  if (toggleIcon) {
    e.stopPropagation();
    if (isExpanded) {
      if (itemDiv.collapseNode) itemDiv.collapseNode();
    } else {
      if (itemDiv.expandNode) await itemDiv.expandNode();
    }
    return;
  }

  // フォルダ本体がクリックされた場合
  e.stopPropagation();
  appState.selection.clear();
  appState.selectedIndex = -1;
  uiManager.updateSelectionUI();

  const path = itemDiv.dataset.path;
  if (window.veloceAPI.loadDirectory) {
    // アクティブなタブの内容を更新する
    const activeTab = appState.tabs[appState.activeTabIndex];
    if (activeTab) {
      activeTab.path = path;
      activeTab.name = getTabNameForPath(path);
      activeTab.scrollTop = 0;
      appState.currentDirectory = path;
      setSetting('currentDirectory', path);
      uiManager.renderTabs();
      saveTabsState();

      // 古い applyNewFileList ではなく、refreshFileList を呼んで非同期ロードを開始する
      refreshFileList(true);
      await expandTreeToPath(path);
    }
  }

  if (!isExpanded) {
    if (itemDiv.expandNode) await itemDiv.expandNode();
  }

  const activeItem = document.querySelector('#dir-tree .tree-item.selected');
  if (activeItem) activeItem.classList.remove('selected');
  itemDiv.classList.add('selected');
});

uiManager.elements.dirTree.addEventListener('contextmenu', (e) => {
  const itemDiv = e.target.closest('.tree-item');
  if (!itemDiv) return;

  e.preventDefault();
  e.stopPropagation();

  showFolderTreeContextMenu(itemDiv, e.clientX, e.clientY);
});

initDirTreeDnd(uiManager.elements.dirTree, {
  refreshFileList,
  showNotification
});

initResizers();

if (uiManager?.elements?.thumbnailSizeSlider && typeof uiManager.elements.thumbnailSizeSlider.addEventListener === 'function') {
  setupThumbnailSliderEvents(uiManager.elements.thumbnailSizeSlider);
}

// リサイズイベント発生時にディレイなしで枠線の表示・非表示を切り替える
window.addEventListener('resize', () => {
  if (window.veloceAPI && window.veloceAPI.isViewerMaximized) {
    window.veloceAPI.isViewerMaximized().then(isMax => {
      const borderOverlay = document.getElementById('border-overlay');
      if (borderOverlay) {
        borderOverlay.style.display = isMax ? 'none' : 'block';
      }
      const maxBtn = document.getElementById('titlebar-maximize');
      if (maxBtn) {
        maxBtn.innerHTML = isMax ? UIManager.ICONS.WINDOW_RESTORE : UIManager.ICONS.WINDOW_MAXIMIZE;
      }
    });
  }
});

window.addEventListener('resize', debounce(() => {
  if (window.veloceAPI && window.veloceAPI.isViewerMaximized) {
    window.veloceAPI.isViewerMaximized().then(isMax => {
      setSetting('mainWinMaximized', isMax);
      if (!isMax) {
        setSetting('mainWinWidth', Math.max(800, window.outerWidth));
        setSetting('mainWinHeight', Math.max(600, window.outerHeight));
        setSetting('mainWinX', window.screenX);
        setSetting('mainWinY', window.screenY);
      }
    });
  }
  uiManager.updateTabScrollState();
  if (uiManager && typeof uiManager.scrollTabIntoView === 'function') {
    uiManager.scrollTabIntoView();
  }
}, 500));

window.addEventListener('beforeunload', () => {
  if (isSettingsStoreReadyForTabs() && getSetting('mainWinMaximized') !== 'true') {
    setSetting('mainWinX', window.screenX);
    setSetting('mainWinY', window.screenY);
  }
  saveTabsState(); // タブ復元完了済みかつ上書き許可時のみ終了時状態を保存する
});

const fileTableHead = document.querySelector('#file-table thead') || document.getElementById('file-table');
if (fileTableHead) {
  fileTableHead.addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sort]');
    if (!th) return;
    const key = th.dataset.sort;
    if (!key) return;
    const asc = appState.sortConfig.key === key ? !appState.sortConfig.asc : true;
    applySortChange(key, asc);
  });
}

/**
 * モーダルやダイアログ、オーバーレイが現在表示中であるかを判定する。
 * 背景の画像アイテムやフォルダツリーに対するショートカットキー貫通（誤削除、レーティング変更等）を防止するために使用。
 * @returns {boolean} モーダル・ダイアログ表示中の場合は true
 */
export function isModalOrOverlayOpen() {
  return Boolean(
    document.querySelector('.modal.show, .dialog-overlay.show, #help-overlay, #license-overlay, #diff-modal.show, #edit-favorite-modal.show, #edit-smart-folder-modal.show')
  );
}

/**
 * アプリケーション全体のグローバルキーボードショートカットハンドラー
 * 入力フォームフォーカス時の除外判定、モーダル/ダイアログのEscape優先制御、
 * モーダル表示中のキー貫通防止ガード、タブ切り替え、ファイル操作、レーティング、
 * およびグリッド内カーソル移動を統括ルーティングする
 * @param {KeyboardEvent} e - キーイベントオブジェクト
 */
export const globalKeydownHandler = async (e) => {
  // フォールバック用の合成イベント再帰を防止
  if (e._isAggressiveFallback) return;

  const activeTagName = document.activeElement ? document.activeElement.tagName.toLowerCase() : '';

  // 1. ナビゲーション履歴の進む / 戻る / 上のフォルダへ移動 (Alt + ArrowLeft / ArrowRight / ArrowUp)
  if (e.altKey && e.key === 'ArrowLeft') {
    e.preventDefault();
    navigateHistory(-1);
    return;
  }
  if (e.altKey && e.key === 'ArrowRight') {
    e.preventDefault();
    navigateHistory(1);
    return;
  }
  if (e.altKey && !e.ctrlKey && !e.shiftKey && e.key === 'ArrowUp') {
    if (isModalOrOverlayOpen()) return;
    if (activeTagName === 'input' || activeTagName === 'textarea') return;
    e.preventDefault();
    await navigateUp();
    return;
  }

  // 2. タブ切り替えショートカット (Ctrl + Tab / PageDown / PageUp)
  // 入力欄フォーカス時でもタブ切り替えを妨げないため、入力欄チェックの前に評価
  if (e.ctrlKey && (e.key === 'Tab' || e.key === 'PageDown' || e.key === 'PageUp')) {
    e.preventDefault();
    if (appState.tabs.length > 1) {
      let nextIndex = appState.activeTabIndex;
      if ((e.key === 'Tab' && !e.shiftKey) || e.key === 'PageDown') {
        nextIndex = (appState.activeTabIndex + 1) % appState.tabs.length;
      } else if ((e.key === 'Tab' && e.shiftKey) || e.key === 'PageUp') {
        nextIndex = (appState.activeTabIndex - 1 + appState.tabs.length) % appState.tabs.length;
      }

      if (nextIndex !== appState.activeTabIndex) {
        await window.onTabClick(nextIndex);
        const container = document.getElementById('tab-container');
        if (container) {
          const tabEls = container.querySelectorAll('.tab-item:not(.new-tab-btn)');
          if (tabEls[nextIndex]) {
            scrollTabIntoView(tabEls[nextIndex]);
          }
        }
      }
    }
    return;
  }

  // 2.5 アドレスバーのテキスト編集モード起動 (Ctrl + L)
  if (e.ctrlKey && !e.altKey && !e.shiftKey && (e.key.toLowerCase() === 'l' || e.code === 'KeyL')) {
    if (isModalOrOverlayOpen()) return;
    e.preventDefault();
    enterAddressBarEditMode();
    return;
  }

  // 3. テキスト入力欄フォーカス時は、Escape以外の一般ショートカットを無視（Menuキー/Shift+F10も通常テキストメニューを妨げない）
  if ((activeTagName === 'input' || activeTagName === 'textarea' || (document.activeElement && document.activeElement.isContentEditable)) && e.key !== 'Escape') {
    return;
  }

  // 4. Escape キーによるダイアログ・モーダル・メニューのクローズ処理
  if (e.key === 'Escape' || e.keyCode === 27) {
    // 汎用ダイアログ（プロンプトや確認等）の強制クローズ処理
    const dialogOverlays = document.querySelectorAll('.dialog-overlay.show');
    if (dialogOverlays.length > 0) {
      e.preventDefault();
      dialogOverlays.forEach(overlay => {
        overlay.classList.remove('show');
        // 要素自体の削除は呼び出し元の cleanup に任せるが、静的モーダル以外は非表示化を保証する
        if (overlay.id !== 'edit-favorite-modal' && overlay.id !== 'edit-smart-folder-modal') {
          overlay.style.display = 'none';
        } else {
          overlay.style.display = '';
        }
        
        // Escapeキーのイベントをディスパッチして、元のハンドラ（Promiseの解決など）をトリガーする
        const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        // このイベントは既に処理済みとするためのフラグ
        escEvent._isAggressiveFallback = true;
        
        // もし入力フィールドがあればそこに、なければオーバーレイ自身にイベントを送る
        const input = overlay.querySelector('input');
        if (input) {
          input.dispatchEvent(escEvent);
        } else {
          overlay.dispatchEvent(escEvent);
        }
      });
      return;
    }

    if (handleModalEscapeKey(e)) {
      return;
    }
    if (document.getElementById('help-overlay')) {
      e.preventDefault();
      toggleHelpOverlay(false);
      return;
    }
    const historyMenu = document.getElementById('history-menu');
    const overflowMenu = document.getElementById('bookmark-overflow-menu');
    if (contextMenu.classList.contains('show') || tabListMenu.classList.contains('show') || (historyMenu && historyMenu.classList.contains('show')) || (overflowMenu && overflowMenu.classList.contains('show')) || isAddressBarMenuOpen()) {
      e.preventDefault();
      contextMenu.classList.remove('show');
      tabListMenu.classList.remove('show');
      if (historyMenu) historyMenu.classList.remove('show');
      if (overflowMenu) overflowMenu.classList.remove('show');
      closeAddressBarMenu();
      const overflowBtn = document.getElementById('bookmark-overflow-btn');
      if (overflowBtn) overflowBtn.classList.remove('open');
      const tabListBtn = document.getElementById('titlebar-tab-list');
      if (tabListBtn) tabListBtn.classList.remove('open');
      return;
    }
  }

  // 5. モーダル・ダイアログ・オーバーレイ表示中は、背後のアイテムに対するショートカットキー実行をガード
  if (isModalOrOverlayOpen()) {
    return;
  }

  // 5.5 Menu キー / Shift+F10 によるアプリ側コンテキストメニュー表示
  if (isContextMenuShortcutKey(e)) {
    e.preventDefault();
    e.stopPropagation();
    _suppressNextSyntheticContextMenuUntil = Date.now() + 400;
    await openContextMenuFromKeyboard();
    return;
  }

  // 6. ヘルプオーバーレイのトグル (F1 または H)
  if (e.key === 'F1' || e.key.toLowerCase() === 'h') {
    e.preventDefault();
    toggleHelpOverlay();
    return;
  }

  // 7. レーティング設定 (0 〜 5)
  // 単一または複数選択されたアイテムに対してトグル/更新を適用
  if (['0', '1', '2', '3', '4', '5'].includes(e.key) && !e.ctrlKey && !e.altKey && !e.shiftKey) {
    let targetIndices = [];
    if (appState.selection.size > 0) {
      targetIndices = Array.from(appState.selection);
    } else if (appState.selectedIndex !== -1) {
      targetIndices = [appState.selectedIndex];
    }

    if (targetIndices.length > 0) {
      e.preventDefault();
      const rating = parseInt(e.key, 10);

      // バッチでファイル情報を一括取得
      const files = ((window.veloceAPI && typeof window.veloceAPI.getFilesByIndices === 'function')
        ? await window.veloceAPI.getFilesByIndices(targetIndices)
        : (window.veloceAPI && typeof window.veloceAPI.getFileByIndex === 'function'
            ? await Promise.all(targetIndices.map(idx => window.veloceAPI.getFileByIndex(idx)))
            : [])
      ).filter(Boolean);

      if (files.length > 0) {
        const allHaveSameRating = files.every(f => (appState.ratings[f.path] || 0) === rating);
        const newRating = allHaveSameRating ? 0 : rating;

        // 1. IPC待機を待たずにUI側で即座に星表示アニメーションを更新（楽観的UI更新）
        for (const file of files) {
          applyRatingUI(file.path, newRating, true);
        }

        // 2. バックエンドへバッチ非同期で永続化保存
        if (window.veloceAPI && typeof window.veloceAPI.setRatingsBatch === 'function') {
          const entries = files.map(file => ({ path: file.path, rating: newRating }));
          await window.veloceAPI.setRatingsBatch(entries);
        } else if (window.veloceAPI && typeof window.veloceAPI.setRating === 'function') {
          await Promise.all(files.map(file => window.veloceAPI.setRating(file.path, newRating)));
        }
      }
      return;
    }
  }

  if ((e.key === 'l' || e.key === 'L') && !e.ctrlKey) {
    e.preventDefault();
    if (window.veloceAPI.arrangeViewers) {
      window.veloceAPI.arrangeViewers();
    }
  }

  if ((e.key === 'd' || e.key === 'D') && !e.ctrlKey) {
    e.preventDefault();
    if (appState.selection.size === 2) {
      await openDiffModal(Array.from(appState.selection));
    } else {
      uiManager.showToast('Diff機能を使用するには、Ctrlキーを押しながら画像を2つ選択してください。', 3000, null, 'warning');
    }
  }

  if (e.key === 'F5') {
    e.preventDefault();
    await refreshFileList();
  }

  if (e.ctrlKey && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    performUndo();
  }

  if (e.key === 'F2') {
    e.preventDefault();
    if (appState.selection.size > 0) {
      renameSelectedFile();
    } else {
      const selectedFolder = document.querySelector('#dir-tree .tree-item.selected');
      if (selectedFolder) {
        renameSelectedFolder();
      }
    }
  }

  if (e.key === 'Enter' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
    e.preventDefault();
    if (appState.selectedIndex > -1) {
      let targetPath = null;
      const selItem = document.querySelector('.thumbnail-item.selected, tr.selected');
      if (selItem && selItem.dataset && selItem.dataset.filepath) {
        targetPath = selItem.dataset.filepath;
      }
      openViewer(appState.selectedIndex, targetPath);
    }
  }

  if (e.key === 'Delete') {
    if (appState.selection.size > 0) {
      deleteSelectedFiles();
    } else {
      const selectedFolder = document.querySelector('#dir-tree .tree-item.selected');
      if (selectedFolder) {
        deleteSelectedFolder();
      }
    }
  }

  if (e.ctrlKey && (e.key === 'c' || e.key === 'C')) {
    if (window.getSelection().toString()) {
      showNotification('テキストをクリップボードにコピーしました', 'success');
      return;
    }

    if (appState.selectedIndex > -1) {
      const idx = appState.selectedIndex;
      window.veloceAPI.getFileByIndex(idx).then(file => {
        if (file) {
          Promise.resolve(window.veloceAPI.copyImageToClipboard(file.path))
            .then(() => {
              showNotification('画像をクリップボードにコピーしました', 'success');

              // 対象要素（サムネイルまたはリスト行）の領域にシャッターフラッシュエフェクトを適用
              const applyFlash = (el) => {
                if (!el) return;
                const rect = el.getBoundingClientRect();
                if (rect.width === 0 || rect.height === 0) return;

                // スクロールコンテナ等のクリッピング領域を取得して、可視範囲のみにフラッシュを制限する
                const container = el.closest('#center-top, #center-bottom');
                let top = rect.top;
                let left = rect.left;
                let width = rect.width;
                let height = rect.height;

                if (container) {
                  const containerRect = container.getBoundingClientRect();
                  top = Math.max(rect.top, containerRect.top);
                  left = Math.max(rect.left, containerRect.left);
                  const bottom = Math.min(rect.bottom, containerRect.bottom);
                  const right = Math.min(rect.right, containerRect.right);
                  width = right - left;
                  height = bottom - top;
                }

                // 要素がコンテナの可視範囲外（完全に隠れている）場合はエフェクトを表示しない
                if (width <= 0 || height <= 0) return;

                const flash = document.createElement('div');
                flash.className = 'thumbnail-flash-effect';
                flash.style.top = top + 'px';
                flash.style.left = left + 'px';
                flash.style.width = width + 'px';
                flash.style.height = height + 'px';
                document.body.appendChild(flash);

                const animation = flash.animate([
                  { opacity: 1 },
                  { opacity: 0 }
                ], {
                  duration: 600,
                  easing: 'cubic-bezier(0.16, 1, 0.3, 1)'
                });

                animation.onfinish = () => {
                  if (flash.parentNode) flash.remove();
                };
              };

              // 現在の表示モードに応じた要素にエフェクトを適用
              if (file && uiManager._domByPath) {
                const domItem = uiManager._domByPath.get(file.path);
                if (domItem) applyFlash(domItem);
              }
            })
            .catch((err) => {
              console.error('Failed to copy image to clipboard:', err);
              showNotification('画像のコピーに失敗しました', 'error');
            });
        }
      });
    }
  }

  if (e.ctrlKey && (e.key.toLowerCase() === 'f' || e.code === 'KeyF')) {
    e.preventDefault();
    if (uiManager.elements.searchBar) {
      uiManager.elements.searchBar.focus();
      uiManager.elements.searchBar.select();
    }
    return;
  }

  if (e.ctrlKey && (e.key.toLowerCase() === 'a' || e.code === 'KeyA')) {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

    e.preventDefault();
    if (appState.totalCount === 0) return;

    appState.selection.clear();
    for (let i = 0; i < appState.totalCount; i++) {
      appState.selection.add(i);
    }
    appState.selectionAnchorIndex = 0;
    appState.selectedIndex = appState.totalCount - 1;

    uiManager.updateSelectionUI();
    syncInspectorForCurrentSelection(appState.selectedIndex);
    return;
  }

  // 6. カーソル移動・選択ナビゲーション (矢印キー, PageUp/Down, Home, End)
  if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) {
    // 左ペインのフォルダツリーがアクティブな場合はツリー内ナビゲーションへ委譲
    const isLeftPaneFocused = document.activeElement && document.activeElement.closest('#left-pane');
    if (isLeftPaneFocused) {
      e.preventDefault();
      handleTreeNavigation(e.key);
      return;
    }

    if (appState.totalCount === 0) return;

    e.preventDefault();

    let newIndex = appState.selectedIndex;

    if (newIndex === -1) {
      newIndex = 0;
    } else {
      const isTableFocused = (document.activeElement && document.activeElement.closest('#center-top')) ||
                             (appState.activeCenterPane === 'table');

      if (isTableFocused) {
        // ファイル一覧テーブルでのナビゲーション: 上下キー・左右キーで1行ずつ移動
        const listContainer = document.getElementById('center-top');
        const visibleRows = listContainer ? Math.max(1, Math.floor(listContainer.clientHeight / 28)) : 10;

        if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
          newIndex = Math.max(0, appState.selectedIndex - 1);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
          newIndex = Math.min(appState.totalCount - 1, appState.selectedIndex + 1);
        } else if (e.key === 'PageUp') {
          newIndex = Math.max(0, appState.selectedIndex - visibleRows);
        } else if (e.key === 'PageDown') {
          newIndex = Math.min(appState.totalCount - 1, appState.selectedIndex + visibleRows);
        } else if (e.key === 'Home') {
          newIndex = 0;
        } else if (e.key === 'End') {
          newIndex = appState.totalCount - 1;
        }
      } else {
        // サムネイルグリッドでのナビゲーション: 列数に応じた2次元グリッド移動
        const containerWidth = uiManager.elements.thumbnailGrid.clientWidth;
        const itemSize = parseFloat(uiManager.elements.thumbnailSizeSlider.value) || 120;
        const gap = CONFIG.GRID_GAP;
        const padding = CONFIG.GRID_PADDING;
        const availableWidth = Math.max(1, containerWidth - padding * 2);
        const columns = Math.max(1, Math.floor((availableWidth + gap) / (itemSize + gap)));

        if (e.key === 'ArrowLeft') newIndex = Math.max(0, appState.selectedIndex - 1);
        else if (e.key === 'ArrowRight') newIndex = Math.min(appState.totalCount - 1, appState.selectedIndex + 1);
        else if (e.key === 'ArrowUp') newIndex = Math.max(0, appState.selectedIndex - columns);
        else if (e.key === 'ArrowDown') newIndex = Math.min(appState.totalCount - 1, appState.selectedIndex + columns);
        else if (e.key === 'PageUp') {
          const rows = Math.max(1, Math.floor(uiManager.elements.thumbnailGrid.clientHeight / (itemSize + gap)));
          newIndex = Math.max(0, appState.selectedIndex - (columns * rows));
        }
        else if (e.key === 'PageDown') {
          const rows = Math.max(1, Math.floor(uiManager.elements.thumbnailGrid.clientHeight / (itemSize + gap)));
          newIndex = Math.min(appState.totalCount - 1, appState.selectedIndex + (columns * rows));
        }
        else if (e.key === 'Home') newIndex = 0;
        else if (e.key === 'End') newIndex = appState.totalCount - 1;
      }
    }

    if (newIndex !== appState.selectedIndex) {
      if (e.shiftKey) {
        selectImage(newIndex, { shiftKey: true });
      } else {
        selectImage(newIndex);
      }
    }
  }
};
window.addEventListener('keydown', globalKeydownHandler);

document.addEventListener('contextmenu', (e) => {
  // テキスト入力要素（検索欄・アドレスバー等）では通常のテキスト編集コンテキストメニューを許可する
  if (isTextEditableElement(e.target)) {
    if (typeof closeAllMenus === 'function') closeAllMenus(e);
    return;
  }
  e.preventDefault();
  if (typeof closeAllMenus === 'function') closeAllMenus(e);
});

// (handleTreeNavigation is modularized into renderer-folder-tree.js)

// ============================================================================
// 5. Application Initialization
// ============================================================================

window.addEventListener('DOMContentLoaded', async () => {
  // SettingsStore.init と独立しているローカルメディアサーバー情報の取得を先に並列開始し、
  // 起動時の直列 IPC ラウンドトリップ（3往復 -> 1往復）を削減する
  const videoServerPortPromise = (window.veloceAPI && window.veloceAPI.getVideoServerPort)
    ? Promise.resolve(window.veloceAPI.getVideoServerPort()).catch((e) => {
        console.warn("Failed to get video server port", e);
        return undefined;
      })
    : Promise.resolve(undefined);
  const videoServerTokenPromise = (window.veloceAPI && window.veloceAPI.getVideoServerToken)
    ? Promise.resolve(window.veloceAPI.getVideoServerToken()).catch(() => undefined)
    : Promise.resolve(undefined);

  // 1. SQLite設定DBを起動時4条件に基づいて初期化・調停（すべての設定・タブ復元の前提）
  if (window.SettingsStore) {
    try {
      await window.SettingsStore.init(window.veloceAPI);
      // DBから読み込まれた真実の設定データでスマートフォルダ・お気に入り・ソート設定を同期更新
      appState.smartFolders = SmartFolderStore.load(true);
      const savedFavs = getSetting('favorites');
      if (savedFavs) {
        try {
          appState.favorites = JSON.parse(savedFavs);
        } catch (_) {}
      }
      const savedSort = getSetting('currentSort');
      if (savedSort) {
        try {
          appState.sortConfig = JSON.parse(savedSort);
        } catch (e) {
          console.error('Failed to parse saved sort:', e);
        }
      }
    } catch (e) {
      console.warn('[SettingsStore] Failed to initialize settings store:', e);
    }
  }

  // 2. 設定ストア初期化完了直後にタブ一覧を復元する（他の非同期初期化や操作より前に順序を保証）
  restoreTabsState(appState, {
    getTabNameForPath,
    getSetting
  });
  uiManager.renderTabs();

  // アプリ終了時に保留中の設定を確実にSQLiteへ書き込み（設定ストア初期化完了済みの場合のみ）
  window.addEventListener('beforeunload', () => {
    if (window.SettingsStore && (typeof window.SettingsStore.isInitialized !== 'function' || window.SettingsStore.isInitialized())) {
      window.SettingsStore.flush();
    }
  });

  // ウィンドウ全体の不正なスクロールを絶対防止するガード
  const resetWindowScroll = () => {
    if (window.scrollY !== 0 || window.scrollX !== 0) window.scrollTo(0, 0);
    if (document.documentElement.scrollTop !== 0 || document.documentElement.scrollLeft !== 0) {
      document.documentElement.scrollTop = 0;
      document.documentElement.scrollLeft = 0;
    }
    if (document.body.scrollTop !== 0 || document.body.scrollLeft !== 0) {
      document.body.scrollTop = 0;
      document.body.scrollLeft = 0;
    }
  };
  resetWindowScroll();
  window.addEventListener('scroll', resetWindowScroll, { passive: false });

  const [resolvedVideoPort, resolvedVideoToken] = await Promise.all([
    videoServerPortPromise,
    videoServerTokenPromise
  ]);
  if (resolvedVideoPort !== undefined) {
    window.videoServerPort = resolvedVideoPort;
    if (resolvedVideoToken !== undefined) {
      window.videoServerToken = resolvedVideoToken;
    }
  }
  window.__TAURI__.event.listen('precache-progress', (event) => {
    const [current, total] = event.payload;
    showNotification(`${current} / ${total} 件のキャッシュを作成中...`, 'info', 1000, 'precache');
  });

  initTabHandlers({
    appState,
    uiManager,
    expandTreeToPath,
    clearMetadataUI,
    updateNavButtons,
    updateSortIndicators,
    renderAddressBar,
    onEnterDuplicates: (opts) => duplicatesController.enter(opts),
    onLeaveDuplicates: () => duplicatesController.leave()
  });

  initInspectorDelegation({ contextMenuManager });

  initBookmarkEvents({
    onNavigate: async (path, name) => {
      if (window.veloceAPI.loadDirectory) {
        const activeTab = appState.tabs[appState.activeTabIndex];
        if (activeTab) {
          activeTab.path = path;
          activeTab.name = name;
          activeTab.scrollTop = 0;
          appState.currentDirectory = path;
          setSetting('currentDirectory', appState.currentDirectory);
          if (window.uiManager) window.uiManager.renderTabs();

          if (typeof saveTabsState === 'function') saveTabsState();
          if (typeof refreshFileList === 'function') refreshFileList(true);
          if (typeof expandTreeToPath === 'function') await expandTreeToPath(path);
        }
      }
    }
  });

  initFolderTree({
    refreshFileList,
    getTabNameForPath,
    saveTabsState,
    showNotification
  });

  // renderFavorites() は checkBookmarkOverflow() で scrollWidth を読み強制同期レイアウトを誘発するため、
  // レイアウト適用および初期 loadDirectory 発行後の遅延初期化フェーズで実行する

  initNav({
    refreshFileList,
    expandTreeToPath,
    saveTabsState,
    getTabNameForPath
  });

  initAddressBar({
    refreshFileList,
    expandTreeToPath,
    saveTabsState,
    getTabNameForPath,
    showNotification
  });

    setupNavButtonEvents('nav-back-btn', -1, '戻る');
  setupNavButtonEvents('nav-forward-btn', 1, '進む');
  initNavUpButton(document.getElementById('nav-up-btn'));

  const reloadBtn = document.getElementById('nav-reload-btn');
  if (reloadBtn) {
    reloadBtn.innerHTML = UIManager.ICONS.RELOAD;
    uiManager.bindTooltip(reloadBtn, '再読み込み');
    reloadBtn.addEventListener('click', async () => {
      uiManager.hideCustomTooltip();
      reloadBtn.classList.remove('refreshing');
      void reloadBtn.offsetWidth;
      reloadBtn.classList.add('refreshing');
      setTimeout(() => reloadBtn.classList.remove('refreshing'), 600);
      await refreshFileList(true);
    });
  }

  window.addEventListener('mouseup', (e) => {
    if (e.button === 3) navigateHistory(-1);
    if (e.button === 4) navigateHistory(1);
  });

  if (window.veloceAPI.onMetadataBatchUpdated) {
    window.veloceAPI.onMetadataBatchUpdated((payload) => {
      appState.metadataTargetCount = payload.total;
      appState.metadataCompleted = payload.processed;
      updateMetadataToast();
      if (payload.processed >= payload.total) {
        if (['width', 'height', 'ratio'].includes(appState.sortConfig.key) || appState.searchQuery.trim() !== '') {
          scheduleRefresh();
        } else {
          if (typeof uiManager.invalidateItemWindowCache === 'function') {
            uiManager.invalidateItemWindowCache();
          }
          if (typeof uiManager.updateVirtualList === 'function') {
            uiManager.updateVirtualList(true);
          }
          if (tagFrequencyController) {
            tagFrequencyController.refresh();
          }
          if (appState.selection.size > 0) {
            const idx = Array.from(appState.selection)[0];
            window.veloceAPI.getFileByIndex(idx).then(file => {
              if (file) renderMetadata(file);
            });
          }
        }
      } else {
        // 情報取得の進行に合わせてタグ頻度も段階的に追従させる
        debouncedRefreshTagFrequencies();
      }
    });
  }

  if (window.veloceAPI.onSmartFolderPurged) {
    window.veloceAPI.onSmartFolderPurged(() => {
      if (typeof window.debouncedUpdateSmartFolderCounts === 'function') {
        window.debouncedUpdateSmartFolderCounts();
      }
    });
  }

  let ratingsLoadedFromEvent = false;
  if (window.veloceAPI.onRatingsLoaded) {
    window.veloceAPI.onRatingsLoaded((ratings) => {
      if (ratings) {
        ratingsLoadedFromEvent = true;
        appState.ratings = ratings;
        uiManager.renderAll();
      }
    });
  }

  if (window.veloceAPI.onDirectoryLoaded) {
    window.veloceAPI.onDirectoryLoaded(async (payload) => {
      if (payload.path !== appState.currentDirectory) return;
      appState.totalCount = payload.totalCount;
      if (payload.initialChunk) {
        appState.initialChunk = payload.initialChunk;
        // 通常のディレクトリ読み込み時は全件トーストは表示せず、トップ進捗バー等で必要なアイテムのみ進捗管理する
        appState.thumbnailTotalRequested = 0;
        appState.thumbnailCompleted = 0;
        appState.thumbnailCounted.clear();
        
        // ソート順変更時などにもキューと現在実行中のタスクをリセットし、
        // 画面に新たに表示されたアイテムが即座に生成枠を獲得できるようにする
        if (window.thumbnailManager) window.thumbnailManager.clear();
      }
      
      // ディレクトリ読み込み完了時はRust側ですでにソート・フィルタが適用され
      // initialChunk (最大100件) が同梱されているため、100msのdebounce待機や
      // 冗長な setViewParams（全件再ソート）を行わず、即座に画面へ同期的描画を開始する
      appState.preloadCursor = 0;
      uiManager.renderAll();
      uiManager.updateSelectionUI();
      if (tagFrequencyController) {
        tagFrequencyController.refresh({ resetExpand: true });
      }
      if (appState.selectedIndex === -1) {
        clearMetadataUI();
      } else if (appState.selection.size > 1) {
        renderMultipleSelectionSummary();
      } else {
        window.veloceAPI.getFileByIndex(appState.selectedIndex).then(file => {
          if (file) renderMetadata(file);
        });
      }
      
      setTimeout(() => {
        uiManager.dismissToast('dir-load-progress');
      }, 100);
    });
  }

  const minBtn = document.getElementById('titlebar-minimize');
  const maxBtn = document.getElementById('titlebar-maximize');
  const closeBtn = document.getElementById('titlebar-close');
  const tabListBtn = document.getElementById('titlebar-tab-list');
  const tabContainer = document.getElementById('tab-container');
  const newTabBtn = document.getElementById('new-tab-btn');

  const titlebar = document.querySelector('.titlebar');
  if (titlebar) {
    titlebar.addEventListener('mousedown', (e) => {
      if (e.target.closest('.tab-item') || e.target.closest('.titlebar-button') || e.target.closest('#new-tab-btn')) return;
      if (e.button === 0) {
        if (e.detail === 2) { // 2回連続クリックされた場合（ダブルクリック）
          if (window.veloceAPI && window.veloceAPI.maximizeViewer) window.veloceAPI.maximizeViewer();
        } else if (e.detail === 1) { // 1回目のクリックの場合（ドラッグ開始）
          if (window.veloceAPI && window.veloceAPI.startViewerDragging) window.veloceAPI.startViewerDragging();
        }
      }
    });
  }

  if (tabContainer) {
    tabContainer.addEventListener('wheel', (e) => {
      if (e.deltaY !== 0) {
        e.preventDefault();
        tabContainer.scrollLeft += e.deltaY;
      }
    });
    tabContainer.addEventListener('scroll', () => {
      uiManager.updateTabScrollState();
    });

  }

  const tabBar = document.getElementById('tab-bar') || tabContainer;
  if (tabBar) {
    // --- イベント委譲(Event Delegation)によるタブ追加ボタンの制御 ---
    // タブバー配下にボタンが配置されていても確実にイベントを捕捉する
    tabBar.addEventListener('click', (e) => {
      if (e.target.closest('#new-tab-btn')) {
        uiManager.hideCustomTooltip();
        if (window.onNewTabClick) window.onNewTabClick();
      }
    });

    tabBar.addEventListener('mouseover', (e) => {
      if (e.target.closest('#new-tab-btn')) {
        uiManager.showCustomTooltip('新しいタブを開く', e.clientX, e.clientY);
      }
    });

    tabBar.addEventListener('mouseout', (e) => {
      if (e.target.closest('#new-tab-btn')) {
        uiManager.hideCustomTooltip();
      }
    });
  }

  const updateTabListMenu = () => {
    tabListMenu.replaceChildren();
    appState.tabs.forEach((tab, index) => {
      const option = document.createElement('div');
      // 右クリックメニューと同じベースクラスを適用し、CSS側にデザインを委ねる
      option.className = 'context-menu-item tab-list-item';

      // 現在アクティブなタブのみ、専用のハイライトスタイルを個別に適用する
      if (index === appState.activeTabIndex) {
        option.classList.add('active');
      }

      let itemData = null;
      if (appState.favorites) {
        itemData = appState.favorites.find(f => f.path === tab.path);
      }
      if (!itemData && tab.path && tab.path.startsWith('smart://')) {
        const id = tab.path.replace('smart://', '');
        if (appState.smartFolders) {
          itemData = appState.smartFolders.find(f => f.id === id);
        }
      }

      let iconHtml = '';
      let iconClass = '';
      if (itemData) {
        iconClass = `icon-color-${itemData.color || 'default'}`;

        if (itemData.icon && typeof ICON_SVGS !== 'undefined' && ICON_SVGS[itemData.icon]) {
          iconHtml = ICON_SVGS[itemData.icon];
        } else if (itemData.icon && itemData.icon.startsWith('FAV_')) {
          iconHtml = UIManager.ICONS[itemData.icon] || UIManager.ICONS.FAV_STAR;
        } else {
          iconHtml = UIManager.ICONS.FAV_STAR;
        }
      } else {
        iconHtml = UIManager.ICONS.FOLDER;
        iconClass = 'icon-color-folder';
      }

      const iconSpan = document.createElement('span');
      iconSpan.className = `tab-list-icon ${iconClass}`;
      iconSpan.innerHTML = iconHtml;

      const svg = iconSpan.querySelector('svg');
      if (svg) {
        svg.setAttribute('width', '14');
        svg.setAttribute('height', '14');
      }

      const textContainer = document.createElement('div');
      textContainer.className = 'tab-menu-item-text';

      const nameLabel = document.createElement('span');
      nameLabel.className = 'tab-menu-item-name';
      nameLabel.textContent = tab.name;

      const pathLabel = document.createElement('span');
      pathLabel.className = 'path-label';
      pathLabel.textContent = tab.path;
      pathLabel.title = tab.path;

      textContainer.appendChild(nameLabel);
      textContainer.appendChild(pathLabel);

      const closeBtn = document.createElement('span');
      closeBtn.className = 'tab-close-btn';
      closeBtn.innerHTML = `<svg viewBox="0 0 10 10" width="7" height="7"><path d="M1,1 L9,9 M9,1 L1,9" stroke="currentColor" stroke-width="1.5"/></svg>`;

      closeBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (window.onTabClose) {
          await window.onTabClose(index);
          if (tabListMenu.classList.contains('show')) updateTabListMenu();
        }
      });

      option.appendChild(iconSpan);
      option.appendChild(textContainer);
      option.appendChild(closeBtn);

      // ホバー時の背景色・文字色の変化はCSS（context-menu-item:hover）に任せ、アイコンの色変化は行わない（常にお気に入り/フォルダ固有の色を保つ）

      option.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
      option.addEventListener('auxclick', async (e) => {
        if (e.button === 1) { // 中クリック
          e.stopPropagation();
          if (window.onTabClose) {
            await window.onTabClose(index);
            if (tabListMenu.classList.contains('show')) updateTabListMenu();
          }
        }
      });

      option.addEventListener('click', async (e) => {
        e.stopPropagation();
        tabListMenu.classList.remove('show');
        await window.onTabClick(index);

        const container = document.getElementById('tab-container');
        if (container) {
          const tabEls = container.querySelectorAll('.tab-item:not(.new-tab-btn)');
          if (tabEls[index]) {
            scrollTabIntoView(tabEls[index]);
          }
        }
      });
      tabListMenu.appendChild(option);
    });
  };

  if (tabListBtn) {
    uiManager.bindTooltip(tabListBtn, 'タブ一覧');

    tabListBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      uiManager.hideCustomTooltip();
      if (tabListMenu.classList.contains('show')) {
        tabListMenu.classList.remove('show');
        tabListBtn.classList.remove('open');
        return;
      }

      updateTabListMenu();

      const rect = tabListBtn.getBoundingClientRect();
      tabListBtn.classList.add('open');
      showMenuWithAnimation(tabListMenu, rect.left, rect.bottom, true);
    });
  }

  if (minBtn) {
    minBtn.innerHTML = UIManager.ICONS.WINDOW_MINIMIZE;
    minBtn.addEventListener('click', () => window.veloceAPI.minimizeViewer());
  }
  if (maxBtn) {
    maxBtn.innerHTML = UIManager.ICONS.WINDOW_MAXIMIZE;
    maxBtn.addEventListener('click', () => window.veloceAPI.maximizeViewer());
  }
  if (closeBtn) {
    closeBtn.innerHTML = UIManager.ICONS.WINDOW_CLOSE;
    closeBtn.addEventListener('click', () => window.veloceAPI.closeWindow());
  }

  // テーマの初期化と切り替え制御
  // <head> のインラインスクリプトで既に同一テーマ属性が適用済みの場合は、
  // applyTheme 内の同期レイアウト再計算（offsetHeight）を省略して状態のみ同期する
  const savedTheme = getSetting('theme') === 'light' ? 'light' : 'dark';
  const currentDomIsLight = document.documentElement.getAttribute('data-theme') === 'light';
  if ((savedTheme === 'light') !== currentDomIsLight) {
    uiManager.applyTheme(savedTheme);
  } else {
    appState.theme = savedTheme;
  }

  const themeToggleBtn = document.getElementById('titlebar-theme-toggle');
  if (themeToggleBtn) {
    uiManager.bindTooltip(themeToggleBtn, () => {
      const isLight = document.documentElement.getAttribute('data-theme') === 'light';
      return isLight ? 'ダークモードに切り替え' : 'ライトモードに切り替え';
    });

    themeToggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      uiManager.hideCustomTooltip();
      const currentIsLight = document.documentElement.getAttribute('data-theme') === 'light';
      const nextTheme = currentIsLight ? 'dark' : 'light';
      uiManager.applyTheme(nextTheme);
      setSetting('theme', nextTheme);
      if (window.veloceAPI && typeof window.veloceAPI.emitThemeChanged === 'function') {
        window.veloceAPI.emitThemeChanged(nextTheme);
      } else {
        const emit = (window.__TAURI__ && window.__TAURI__.event && window.__TAURI__.event.emit)
          || (window.__TAURI__ && window.__TAURI__.tauri && window.__TAURI__.tauri.emit)
          || (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.emit);
        if (typeof emit === 'function') {
          Promise.resolve(emit('theme-changed', { theme: nextTheme })).catch(() => {});
        }
      }
    });
  }

  const savedWinW = getSetting('mainWinWidth');
  const savedWinH = getSetting('mainWinHeight');
  const savedWinX = getSetting('mainWinX');
  const savedWinY = getSetting('mainWinY');
  const savedWinMax = getSetting('mainWinMaximized');

  if (savedWinW && savedWinH && window.veloceAPI && window.veloceAPI.resizeViewerWindow) {
    const w = Math.max(800, parseInt(savedWinW, 10));
    const h = Math.max(600, parseInt(savedWinH, 10));
    window.veloceAPI.resizeViewerWindow(w, h);
  }
  if (savedWinX && savedWinY && window.veloceAPI && window.veloceAPI.moveViewerWindow) {
    let x = parseInt(savedWinX, 10);
    let y = parseInt(savedWinY, 10);

    const checkAndMove = async () => {
      try {
        if (window.__TAURI__ && window.__TAURI__.window && window.__TAURI__.window.availableMonitors) {
          const monitors = await window.__TAURI__.window.availableMonitors();
          const isVisible = monitors.some(m => {
            const scale = m.scaleFactor || 1;
            const mx = m.position.x / scale;
            const my = m.position.y / scale;
            const mw = m.size.width / scale;
            const mh = m.size.height / scale;
            // タイトルバー付近がモニター内にあるか判定
            return x >= mx - 100 && x < mx + mw - 100 && y >= my - 50 && y < my + mh - 50;
          });

          if (!isVisible && monitors.length > 0) {
            const primary = monitors[0];
            const scale = primary.scaleFactor || 1;
            x = Math.round(primary.position.x / scale) + 100;
            y = Math.round(primary.position.y / scale) + 100;
          }
        }
      } catch (err) {
        console.warn("Failed to check monitors:", err);
      }
      window.veloceAPI.moveViewerWindow(x, y);
    };
    checkAndMove();
  }
  if (savedWinMax === 'true' && window.veloceAPI && window.veloceAPI.isViewerMaximized && window.veloceAPI.maximizeViewer) {
    window.veloceAPI.isViewerMaximized().then(isMax => {
      if (!isMax) window.veloceAPI.maximizeViewer();
    });
  }

  const savedLeftWidth = getSetting('leftWidth');
  if (savedLeftWidth) appState.layout.leftWidth = parseInt(savedLeftWidth, 10);

  const savedRightWidth = getSetting('rightWidth');
  if (savedRightWidth) appState.layout.rightWidth = parseInt(savedRightWidth, 10);

  const savedLeftVisible = getSetting('leftVisible');
  if (savedLeftVisible !== null) appState.layout.leftVisible = savedLeftVisible === 'true';

  const savedRightVisible = getSetting('rightVisible');
  if (savedRightVisible !== null) appState.layout.rightVisible = savedRightVisible === 'true';

  const savedLeftTopHeight = getSetting('leftTopHeight');
  if (savedLeftTopHeight) {
    const parsedH = parseInt(savedLeftTopHeight, 10);
    if (!isNaN(parsedH) && parsedH > 0) {
      appState.layout.leftTopHeight = parsedH;
    }
  }

  const savedLeftTopVisible = getSetting('leftTopVisible');
  if (savedLeftTopVisible !== null) {
    appState.layout.leftTopVisible = savedLeftTopVisible === 'true';
  } else if (savedLeftTopHeight === '0px') {
    appState.layout.leftTopVisible = false;
  }

  const savedLeftBottomHeight = getSetting('leftBottomHeight');
  if (savedLeftBottomHeight) {
    const parsedH = parseInt(savedLeftBottomHeight, 10);
    if (!isNaN(parsedH) && parsedH > 0) {
      appState.layout.leftBottomHeight = parsedH;
    }
  }

  const savedLeftBottomVisible = getSetting('leftBottomVisible');
  if (savedLeftBottomVisible !== null) {
    appState.layout.leftBottomVisible = savedLeftBottomVisible === 'true';
  } else if (savedLeftBottomHeight === '0px') {
    appState.layout.leftBottomVisible = false;
  }

  const savedRightTopHeight = getSetting('rightTopHeight');
  if (savedRightTopHeight) {
    const parsedH = parseInt(savedRightTopHeight, 10);
    if (!isNaN(parsedH) && parsedH > 0) {
      appState.layout.rightTopHeight = parsedH;
    }
  }

  const savedRightTopVisible = getSetting('rightTopVisible');
  if (savedRightTopVisible !== null) {
    appState.layout.rightTopVisible = savedRightTopVisible === 'true';
  } else if (savedRightTopHeight === '0px') {
    appState.layout.rightTopVisible = false;
  }

  uiManager.applyLayout();

  const savedTopHeight = getSetting('topHeight');
  if (savedTopHeight) {
    document.documentElement.style.setProperty('--top-height', savedTopHeight);
    if (savedTopHeight === '0px') {
      document.documentElement.setAttribute('data-center-collapsed', 'true');
    } else {
      document.documentElement.removeAttribute('data-center-collapsed');
    }
  }

  updateResizerToggleStates();

  const savedThumbScale = getSetting('thumbnailScale');
  if (savedThumbScale !== null && parseFloat(savedThumbScale) >= 100) {
    uiManager.elements.thumbnailSizeSlider.value = savedThumbScale;
  } else {
    uiManager.elements.thumbnailSizeSlider.value = 120;
  }
  updateThumbnailSize();

  const updateFilterIndicator = () => {
    const currentQuery = (uiManager.elements.searchBar ? uiManager.elements.searchBar.value : appState.searchQuery) || '';
    if (tagFrequencyController) {
      tagFrequencyController.updateSelectionHighlight(currentQuery);
    }
    if (!uiManager.elements.searchClearBtn) return;
    const hasSearch = currentQuery.trim() !== '';
    const hasRatingFilter = appState.ratingFilterVal !== 0;
    if (hasSearch || hasRatingFilter) {
      uiManager.elements.searchClearBtn.classList.add('active');
    } else {
      uiManager.elements.searchClearBtn.classList.remove('active');
    }
  };

  /**
   * タグチップの Shift+クリックおよびタグ頻度パネルのクリックで共有する
   * 検索クエリトグル処理。パネル独自の絞り込み状態を持たず検索バーを単一ソースとする。
   * @param {string} rawTagText - 対象タグ文字列
   * @param {'include'|'exclude'} [mode='include'] - フィルタ種別
   * @param {HTMLElement|null} [sourceEl=null] - グロー演出対象要素
   */
  const applyTagFilterToggle = (rawTagText, mode = 'include', sourceEl = null) => {
    const tagText = typeof rawTagText === 'string' ? rawTagText.trim() : '';
    if (!tagText) return;

    const currentQuery = (uiManager.elements.searchBar ? uiManager.elements.searchBar.value : appState.searchQuery) || '';
    const prevCount = currentQuery.split(',').map(t => t.trim()).filter(Boolean).length;
    const nextQuery = toggleTagInQuery(currentQuery, tagText, mode);
    const nextCount = nextQuery.split(',').map(t => t.trim()).filter(Boolean).length;
    const isAdded = nextCount > prevCount;

    if (uiManager.elements.searchBar) {
      uiManager.elements.searchBar.value = nextQuery;
    }
    appState.searchQuery = nextQuery;
    updateFilterIndicator();
    if (tagFrequencyController) {
      tagFrequencyController.updateSelectionHighlight(nextQuery);
    }
    scheduleRefresh(true);

    const displayTxt = tagText.length > 30 ? tagText.substring(0, 30) + '...' : tagText;
    const prefix = mode === 'exclude'
      ? (isAdded ? '除外に追加: ' : '除外から解除: ')
      : (isAdded ? 'フィルタに追加: ' : 'フィルタから解除: ');
    if (typeof uiManager !== 'undefined' && uiManager) {
      uiManager.showToast(prefix + displayTxt, 3000, null, 'success');
      if (sourceEl) {
        uiManager.applyGlowEffect(sourceEl);
      }
      if (typeof uiManager.hideCustomTooltip === 'function') {
        uiManager.hideCustomTooltip();
      }
    } else if (typeof showNotification === 'function') {
      showNotification(prefix + displayTxt, 'success');
    }
  };

  const setupDeferredTagAndStyleHandlers = () => {
    const tagFrequencyClearBtn = document.getElementById('tag-frequency-clear-btn');
    if (tagFrequencyClearBtn) {
      tagFrequencyClearBtn.innerHTML = UIManager.ICONS.ERASER;
      uiManager.bindTooltip(tagFrequencyClearBtn, 'タグの選択をすべて解除');
    }

    tagFrequencyController = createTagFrequencyController({
      listEl: document.getElementById('tag-frequency-list'),
      clearBtn: tagFrequencyClearBtn,
      getSearchQuery: () => (uiManager.elements.searchBar ? uiManager.elements.searchBar.value : appState.searchQuery) || '',
      fetchTagFrequencies: async () => {
        if (window.veloceAPI && typeof window.veloceAPI.getTagFrequencies === 'function') {
          return await window.veloceAPI.getTagFrequencies();
        }
        return [];
      },
      onToggleTag: (tag, rowEl) => {
        applyTagFilterToggle(tag, 'include', rowEl);
      },
      onClearTags: (nextQuery, _removedCount, btnEl) => {
        if (uiManager.elements.searchBar) {
          uiManager.elements.searchBar.value = nextQuery;
        }
        appState.searchQuery = nextQuery;
        updateFilterIndicator();
        if (tagFrequencyController) {
          tagFrequencyController.updateSelectionHighlight(nextQuery);
        }
        scheduleRefresh(true);

        if (typeof uiManager !== 'undefined' && uiManager) {
          uiManager.showToast('タグの選択を解除しました', 3000, null, 'success');
          if (btnEl) {
            uiManager.applyGlowEffect(btnEl);
          }
          if (typeof uiManager.hideCustomTooltip === 'function') {
            uiManager.hideCustomTooltip();
          }
        }
      }
    });
    if (appState.totalCount > 0) {
      tagFrequencyController.refresh({ resetExpand: true });
    }

    // チップ用スタイル注入は初期スタイル再計算を loadDirectory 発行前と競合させないよう遅延実行する
    if (!document.getElementById('veloce-global-tag-style')) {
      const globalTagStyle = document.createElement('style');
      globalTagStyle.id = 'veloce-global-tag-style';
      globalTagStyle.textContent = `
        .prompt-tag, .diff-tag {
          cursor: pointer !important;
          display: inline-block !important;
          transition: all 0.2s !important;
        }
        .prompt-tag:hover, .diff-tag:hover {
          opacity: 0.85 !important;
          transform: scale(1.05) !important;
          background-color: var(--accent-hover-tint) !important;
        }
      `;
      document.head.appendChild(globalTagStyle);
    }
  };

  if (uiManager.elements.searchBar) {
    setupSearchBarEvents(uiManager.elements.searchBar, {
      searchDelay: CONFIG.SEARCH_DELAY,
      onSearch: (query) => {
        appState.searchQuery = query;
        scheduleRefresh(true);
      },
      updateIndicator: updateFilterIndicator,
      clearBtn: uiManager.elements.searchClearBtn
    });
  }

  if (uiManager.elements.searchClearBtn) {
    uiManager.elements.searchClearBtn.innerHTML = UIManager.ICONS.ERASER;
    uiManager.bindTooltip(uiManager.elements.searchClearBtn, '検索をクリア');
    uiManager.elements.searchClearBtn.addEventListener('click', () => {
      let changed = false;
      if (uiManager.elements.searchBar && uiManager.elements.searchBar.value !== '') {
        uiManager.elements.searchBar.value = '';
        appState.searchQuery = '';
        changed = true;
      }

      const resetCustomSelectUI = (containerId, val) => {
        const container = document.getElementById(containerId);
        if (!container) return;
        const menu = container.querySelector('.custom-select-menu');
        const items = menu ? menu.children : container.querySelectorAll('.custom-select-item');
        const targetItem = Array.from(items).find(i => i.dataset.value == val);
        if (targetItem) {
          const prevSelected = container.querySelector('.custom-select-item.selected');
          if (prevSelected) prevSelected.classList.remove('selected');
          targetItem.classList.add('selected');
          const label = container.querySelector('.custom-select-label');
          if (label && label.textContent !== targetItem.textContent) {
            label.textContent = targetItem.textContent;
          }
        }
      };

      if (appState.ratingFilterVal !== 0 || appState.ratingFilterOp !== 'gte') {
        appState.ratingFilterVal = 0;
        appState.ratingFilterOp = 'gte';
        resetCustomSelectUI('custom-rating-val-container', 0);
        resetCustomSelectUI('custom-rating-op-container', 'gte');
        changed = true;
      }

      updateFilterIndicator();

      if (changed) {
        scheduleRefresh(true);
      } else if (uiManager.elements.searchBar) {
        // Fallback for visual clear even if already empty
        uiManager.elements.searchBar.value = '';
        appState.searchQuery = '';
        scheduleRefresh(true);
      }

      uiManager.applyGlowEffect(uiManager.elements.searchClearBtn);
      uiManager.hideCustomTooltip();
    });
  }

  const handleOpenCacheFolder = () => {
    if (window.veloceAPI && window.veloceAPI.openCacheFolder) {
      window.veloceAPI.openCacheFolder();
    }
  };

  const handleClearCache = async () => {
    const isConfirmed = await uiManager.showConfirm('すべてのキャッシュを削除しますか？\nこの操作は元に戻せません。');
    if (isConfirmed) {
      uiManager.showToast('キャッシュを削除しています', 0, 'cache-clear', 'info');
      try {
        await window.veloceAPI.clearCache();
        cleanupContext();
        resetThumbnailPreloader();
        await refreshFileList();
        uiManager.showToast('すべてのキャッシュを削除しました。', 3000, 'cache-clear', 'success');
      } catch (err) {
        console.error('Failed to clear cache:', err);
        uiManager.showToast('キャッシュの削除に失敗しました。', 3000, 'cache-clear', 'error');
      }
    }
  };

  const handleAuditCache = async () => {
    const isConfirmed = await uiManager.showConfirm('キャッシュの精査と修復を実行しますか？\n\n・存在しないファイルのキャッシュ削除\n・欠損メタデータやサムネイルの再生成\n\n上記が行われます。件数によっては\n非常に時間がかかる場合があります。');
    if (isConfirmed) {
      let unlisten = null;
      try {
        unlisten = await window.__TAURI__.event.listen('audit-progress', (event) => {
          const p = event.payload;
          uiManager.showToast(`キャッシュ精査中... ${p.current} / ${p.total}\n削除: ${p.deleted} | 修復: ${p.fixed}`, 0, 'cache-audit', 'info');
        });
        uiManager.showToast('キャッシュの精査を開始しました...', 0, 'cache-audit', 'info');

        const invoke = window.__TAURI__.invoke || (window.__TAURI__.tauri && window.__TAURI__.tauri.invoke) || (window.__TAURI__.core && window.__TAURI__.core.invoke);
        await invoke('audit_cache');

        uiManager.showToast('キャッシュの精査と修復が完了しました！', 3000, 'cache-audit', 'success');
      } catch (err) {
        console.error('Failed to audit cache:', err);
        uiManager.showToast('キャッシュの精査中にエラーが発生しました。', 3000, 'cache-audit', 'error');
      } finally {
        if (unlisten) unlisten();
      }
    }
  };

  if (uiManager.elements.cacheSettingsBtn) {
    uiManager.elements.cacheSettingsBtn.innerHTML = UIManager.ICONS.SETTINGS;
    uiManager.bindTooltip(uiManager.elements.cacheSettingsBtn, 'キャッシュ設定');
    uiManager.elements.cacheSettingsBtn.addEventListener('click', () => {
      uiManager.applyGlowEffect(uiManager.elements.cacheSettingsBtn);
      uiManager.hideCustomTooltip();
      openCacheSettingsModal({
        onOpenCacheFolder: handleOpenCacheFolder,
        onClearCache: handleClearCache,
        onAuditCache: handleAuditCache
      });
    });
  }

  // --- ツールバー：ファイル名表示設定の初期化 ---
  const chkThumbnailName = document.getElementById('show-thumbnail-name-chk');
  const chkViewerName = document.getElementById('show-viewer-name-chk');

  if (chkThumbnailName) {
    const showThumbnailName = getSetting('showThumbnailNames') === 'true';
    chkThumbnailName.checked = showThumbnailName;
    if (showThumbnailName) {
      document.body.classList.add('show-thumbnail-names');
    }
    chkThumbnailName.addEventListener('change', (e) => {
      setSetting('showThumbnailNames', e.target.checked);
      if (e.target.checked) {
        document.body.classList.add('show-thumbnail-names');
      } else {
        document.body.classList.remove('show-thumbnail-names');
      }
    });
  }

  if (chkViewerName) {
    const showViewerName = getSetting('showViewerFilename') !== 'false'; // Default to true
    chkViewerName.checked = showViewerName;
    chkViewerName.addEventListener('change', (e) => {
      setSetting('showViewerFilename', e.target.checked);
    });
  }

  const chkViewerSeekBar = document.getElementById('show-viewer-seekbar-chk');
  if (chkViewerSeekBar) {
    const showViewerSeekBar = getSetting('showViewerSeekBar') === 'true'; // Default to false
    chkViewerSeekBar.checked = showViewerSeekBar;
    chkViewerSeekBar.addEventListener('change', (e) => {
      setSetting('showViewerSeekBar', e.target.checked);
    });
  }

  // D&D・モーダル・データフォルダ通知・ツリー・スマートフォルダ・レーティング同期は
  // 初期フォルダ一覧の loadDirectory 発行後に非ブロッキングで実行する
  const setupDeferredFavoritesAndPanels = () => {
    renderFavorites();

    const favListElement = document.getElementById('bookmark-list');
    if (favListElement) {
      initFavoritesDnd(favListElement, {
        renderFavorites,
        showNotification
      });

      favListElement.addEventListener('click', async (e) => {
        const itemDiv = e.target.closest('.bookmark-item');
        if (!itemDiv) return;

        const path = itemDiv.dataset.path;
        appState.selection.clear();
        appState.selectedIndex = -1;
        uiManager.updateSelectionUI();

        if (window.veloceAPI.loadDirectory) {
          const activeTab = appState.tabs[appState.activeTabIndex];
          if (activeTab) {
            activeTab.path = path;
            activeTab.name = getTabNameForPath(path);
            activeTab.scrollTop = 0;
            appState.currentDirectory = path;
            setSetting('currentDirectory', appState.currentDirectory);
            uiManager.renderTabs();
            saveTabsState();

            refreshFileList(true);
            await expandTreeToPath(path);
          }
        }
      });

      favListElement.addEventListener('contextmenu', (e) => {
        const itemDiv = e.target.closest('.bookmark-item');
        if (!itemDiv) return;
        e.preventDefault();
        e.stopPropagation();

        contextMenuManager.show('favorite', {
          targetFavoriteId: itemDiv.dataset.id,
          targetFavoritePath: itemDiv.dataset.path
        }, e.clientX, e.clientY);
      });
    }

    initModalHandlers();
    setupDeferredTagAndStyleHandlers();
  };

  // 復元済みタブの表示を最終同期
  const currentTab = appState.tabs[appState.activeTabIndex];

  appState.searchQuery = currentTab.searchQuery || '';
  if (uiManager.elements.searchBar) {
    uiManager.elements.searchBar.value = appState.searchQuery;
  }

  const setupCustomSelect = (containerId, valueKey) => {
    const container = document.getElementById(containerId);
    if (!container) return;
    const label = container.querySelector('.custom-select-label');
    const items = container.querySelectorAll('.custom-select-item');

    const initialVal = appState[valueKey];
    const initialItem = Array.from(items).find(i => i.dataset.value == initialVal);
    if (initialItem && label) {
      label.textContent = initialItem.textContent;
      items.forEach(i => i.classList.remove('selected'));
      initialItem.classList.add('selected');
    }

    container.addEventListener('click', (e) => {
      e.stopPropagation();
      const openSelect = document.querySelector('.custom-select.open');
      if (openSelect && openSelect !== container) {
        openSelect.classList.remove('open', 'open-up');
      }
      container.classList.toggle('open');
    });

    items.forEach(item => {
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        const val = item.dataset.value;
        const parsedVal = valueKey === 'ratingFilterVal' ? parseInt(val, 10) : val;

        if (appState[valueKey] !== parsedVal) {
          appState[valueKey] = parsedVal;
          if (label) label.textContent = item.textContent;
          items.forEach(i => i.classList.remove('selected'));
          item.classList.add('selected');
          updateFilterIndicator();
          scheduleRefresh(true);
        }
        container.classList.remove('open');
      });
    });
  };

  setupCustomSelect('custom-rating-val-container', 'ratingFilterVal');
  setupCustomSelect('custom-rating-op-container', 'ratingFilterOp');

  // ----------------------------------------------------------------------------
  // ソートドロップダウン (#sort-select-container) の初期化
  // ----------------------------------------------------------------------------
  (function setupSortSelect() {
    const container = document.getElementById('sort-select-container');
    if (!container) return;

    // 開閉トグル
    container.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = container.classList.contains('open');

      const openSelect = document.querySelector('.custom-select.open');
      if (openSelect && openSelect !== container) {
        openSelect.classList.remove('open', 'open-up');
      }

      if (!isOpen) {
        container.classList.add('open');
        const rect = container.getBoundingClientRect();
        const spaceBelow = window.innerHeight - rect.bottom;
        if (spaceBelow < 260 && rect.top > 260) {
          container.classList.add('open-up');
        } else {
          container.classList.remove('open-up');
        }
      } else {
        container.classList.remove('open');
        container.classList.remove('open-up');
      }
    });

    // 各アイテムのクリック
    container.querySelectorAll('.custom-select-item').forEach(item => {
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        const key = item.dataset.sortKey;
        const asc = item.dataset.sortAsc === 'true';
        applySortChange(key, asc);
        container.classList.remove('open');
      });
    });

    // 初期表示を現在のソートに同期
    updateSortSelectDropdown();
  })();

  // ----------------------------------------------------------------------------
  // GLOBAL TAG LISTENER (covers diff-tag; CSS injection is deferred to setupDeferredTagAndStyleHandlers)
  // ----------------------------------------------------------------------------

  // Shift+クリックによるチップ操作時にブラウザ既定のテキスト範囲選択が走らないよう mousedown で抑止する
  document.body.addEventListener('mousedown', (e) => {
    if (e.shiftKey && e.target && e.target.closest && e.target.closest('.diff-tag')) {
      e.preventDefault();
    }
  }, true);

  let _lastCopiedTags = "";
  document.body.addEventListener('click', async (e) => {
    const tagEl = e.target.closest('.diff-tag');
    if (tagEl) {
      try {
        const text = tagEl.textContent;
        if (text) {
          // Shift+クリック: タグを検索ボックスのフィルタ（UCセクションは除外）としてトグルし、コピーは行わない
          if (e.shiftKey && tagEl.dataset?.nonFilterable !== 'true') {
            e.preventDefault();
            if (window.getSelection) {
              window.getSelection().removeAllRanges();
            }
            const tagText = text.trim();
            if (!tagText) return;

            const mode = resolveChipFilterMode(tagEl);
            applyTagFilterToggle(tagText, mode, tagEl);
            return;
          }

          let textToCopy = text;
          let isAppended = false;
          // Ctrl+Click の場合は内部キャッシュをもとにカンマ区切りで追記する
          // (navigator.clipboard.readText は権限プロンプトが出るため使用しない)
          if (e.ctrlKey && _lastCopiedTags) {
            isAppended = true;
            const currentTags = _lastCopiedTags.split(',').map(t => t.trim()).filter(t => t);
            if (!currentTags.includes(text)) {
              textToCopy = _lastCopiedTags + ', ' + text;
            } else {
              textToCopy = _lastCopiedTags; // 既に含まれている場合はそのまま
            }
          }
          _lastCopiedTags = textToCopy;
          
          await navigator.clipboard.writeText(textToCopy);
          const displayTxt = textToCopy.length > 20 ? textToCopy.substring(0, 20) + '...' : textToCopy;
          const prefix = isAppended ? '追加コピーしました: ' : 'コピーしました: ';
          if (typeof uiManager !== 'undefined' && uiManager) {
            uiManager.showToast(prefix + displayTxt, 3000, null, 'success');
            uiManager.applyGlowEffect(tagEl);
          } else if (typeof showNotification === 'function') {
            showNotification(prefix + displayTxt, 'success');
          }
        }
      } catch(err) {
        if (typeof uiManager !== 'undefined' && uiManager) uiManager.showToast('Error: ' + err, 3000, null, 'error');
      }
    }
  }, true);

  document.addEventListener('click', () => {
    const openSelect = document.querySelector('.custom-select.open');
    if (openSelect) {
      openSelect.classList.remove('open', 'open-up');
      openSelect.querySelectorAll('.custom-select-item').forEach(i => i.classList.remove('keyboard-focused'));
    }
  });

  // ----------------------------------------------------------------------------
  // .custom-select のキーボードアクセシビリティ対応 (Enter, Space, 矢印キー, Escape)
  // ----------------------------------------------------------------------------
  document.addEventListener('keydown', (e) => {
    const customSelect = e.target && e.target.closest ? e.target.closest('.custom-select') : null;
    if (!customSelect) return;

    const isOpen = customSelect.classList.contains('open');

    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      e.stopPropagation();
      if (!isOpen) {
        customSelect.click();
      } else {
        const highlighted = customSelect.querySelector('.custom-select-item.keyboard-focused') ||
                            customSelect.querySelector('.custom-select-item.selected');
        if (highlighted) {
          highlighted.click();
        } else {
          customSelect.click();
        }
      }
    } else if (e.key === 'ArrowDown' || e.key === 'Down') {
      e.preventDefault();
      e.stopPropagation();
      const items = Array.from(customSelect.querySelectorAll('.custom-select-item'));
      if (items.length === 0) return;

      if (!isOpen) {
        customSelect.click();
      }
      let currentIdx = items.findIndex(i => i.classList.contains('keyboard-focused') || (!customSelect.querySelector('.custom-select-item.keyboard-focused') && i.classList.contains('selected')));
      let nextIdx = currentIdx + 1;
      if (nextIdx >= items.length) nextIdx = 0;

      items.forEach(i => i.classList.remove('keyboard-focused'));
      items[nextIdx].classList.add('keyboard-focused');
      if (typeof items[nextIdx].scrollIntoView === 'function') {
        items[nextIdx].scrollIntoView({ block: 'nearest' });
      }
    } else if (e.key === 'ArrowUp' || e.key === 'Up') {
      e.preventDefault();
      e.stopPropagation();
      const items = Array.from(customSelect.querySelectorAll('.custom-select-item'));
      if (items.length === 0) return;

      if (!isOpen) {
        customSelect.click();
      }
      let currentIdx = items.findIndex(i => i.classList.contains('keyboard-focused') || (!customSelect.querySelector('.custom-select-item.keyboard-focused') && i.classList.contains('selected')));
      let prevIdx = currentIdx - 1;
      if (prevIdx < 0) prevIdx = items.length - 1;

      items.forEach(i => i.classList.remove('keyboard-focused'));
      items[prevIdx].classList.add('keyboard-focused');
      if (typeof items[prevIdx].scrollIntoView === 'function') {
        items[prevIdx].scrollIntoView({ block: 'nearest' });
      }
    } else if (e.key === 'Escape' || e.key === 'Esc') {
      if (isOpen) {
        e.preventDefault();
        e.stopPropagation();
        customSelect.classList.remove('open', 'open-up');
        customSelect.querySelectorAll('.custom-select-item').forEach(i => i.classList.remove('keyboard-focused'));
      }
    }
  });
  const initialFolderSort = getFolderSort(currentTab.path);
  if (initialFolderSort) {
    appState.sortConfig = { ...initialFolderSort };
    currentTab.sortConfig = { ...initialFolderSort };
  } else if (currentTab.sortConfig) {
    appState.sortConfig = JSON.parse(JSON.stringify(currentTab.sortConfig));
  }
  updateSortIndicators();

  const isInitialSmartFolder = typeof currentTab.path === 'string' && currentTab.path.startsWith('smart://');
  if (typeof currentTab.path === 'string' && currentTab.path.startsWith('duplicates://')) {
    appState.currentDirectory = currentTab.path;
    setSetting('currentDirectory', appState.currentDirectory);
    appState.totalCount = 0;
    uiManager.renderAll(true);
    clearMetadataUI();
    updateNavButtons();
    renderAddressBar();
    duplicatesController.enter({ rescan: true });
    saveTabsState();
  } else if (window.veloceAPI.loadDirectory) {
    appState.currentDirectory = currentTab.path;
    setSetting('currentDirectory', appState.currentDirectory);
    appState.totalCount = 0;
    uiManager.renderAll(true);
    clearMetadataUI();
    uiManager.showToast('フォルダを読み込み中', 0, 'dir-load-progress', 'info');

    updateNavButtons();
    renderAddressBar();

    // 初期タブがスマートフォルダの場合のみ、load_directory 前にルール定義をバックエンドへ同期する
    if (isInitialSmartFolder && window.veloceAPI.updateSmartFolders) {
      await window.veloceAPI.updateSmartFolders(SmartFolderStore.load()).catch(err => console.error("Failed to sync smart folders on init:", err));
    }

    // 起動時のディレクトリ読み込み前にソート条件をバックエンドへ同期させ、initialChunkが正しくソートされるようにする
    if (window.veloceAPI.setViewParams) {
      await appState.setViewParams(true);
    }
    window.veloceAPI.loadDirectory(currentTab.path);

    saveTabsState();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        scrollTabIntoView();
      });
    }
  }

  // 初期フォルダ読み込みの IPC 発行を優先するため、左ペイン（ツリー・スマートフォルダ・タグ頻度・お気に入り）、
  // モーダル、およびレーティング一括同期は初期表示のクリティカルパス外へ遅延して並列実行する
  const runDeferredStartupInit = async () => {
    setupDeferredFavoritesAndPanels();
    initSmartFolders();
    if (!isInitialSmartFolder && window.veloceAPI && window.veloceAPI.updateSmartFolders) {
      window.veloceAPI.updateSmartFolders(SmartFolderStore.load()).catch(err => console.error("Failed to sync smart folders on init:", err));
    }
    uiManager.renderTabs();
    scrollTabIntoView();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        scrollTabIntoView();
      });
    }

    // 起動時にデータフォルダのフォールバックが発生していれば1回だけ通知する
    if (window.veloceAPI && window.veloceAPI.getDataFolderStatus) {
      window.veloceAPI.getDataFolderStatus()
        .then((status) => {
          if (status && status.fell_back) {
            uiManager.showToast(
              '指定されたデータフォルダが使えないため、既定のフォルダで起動しました',
              6000,
              'data-folder-fallback',
              'warning'
            );
          }
        })
        .catch((err) => console.error('Failed to get data folder status:', err));
    }

    const treeTask = (async () => {
      await refreshTree();
      if (appState.currentDirectory && !appState.currentDirectory.startsWith('duplicates://')) {
        await expandTreeToPath(appState.currentDirectory);
      }
    })();

    const ratingsTask = (async () => {
      if (!window.veloceAPI.getAllRatings) return;
      const oldRatingsJson = localStorage.getItem('ratings');
      if (oldRatingsJson) {
        try {
          const oldRatings = JSON.parse(oldRatingsJson);
          if (Object.keys(oldRatings).length > 0 && window.veloceAPI.migrateRatings) {
            await window.veloceAPI.migrateRatings(oldRatings);
            ratingsLoadedFromEvent = false;
          }
        } catch (e) {
          console.error('Failed to migrate ratings:', e);
        }
        localStorage.removeItem('ratings');
      }

      if (!ratingsLoadedFromEvent) {
        const dbRatings = await window.veloceAPI.getAllRatings();
        if (dbRatings) {
          appState.ratings = dbRatings;
          if (Object.keys(dbRatings).length > 0 && appState.totalCount > 0) {
            uiManager.renderAll();
          }
        }
      }
    })();

    await Promise.allSettled([treeTask, ratingsTask]);
  };
  setTimeout(() => {
    runDeferredStartupInit().catch((err) => console.error('[Startup] Deferred init failed:', err));
  }, 0);

  if (window.veloceAPI.onRatingChanged) {
    window.veloceAPI.onRatingChanged((payload) => {
      const { path, rating } = payload;
      applyRatingUI(path, rating, false);
    });
  }
  if (window.veloceAPI.onRatingsBatchChanged) {
    window.veloceAPI.onRatingsBatchChanged((entries) => {
      if (Array.isArray(entries)) {
        for (const item of entries) {
          if (item && item.path) {
            applyRatingUI(item.path, item.rating, false);
          }
        }
      }
    });
  }

  if (window.veloceAPI.onFileChanged || window.veloceAPI.onFileRemoved) {
    const WATCHER_BATCH_WINDOW_MS = 40;
    const pendingChangedFiles = new Map();
    const pendingRemovedPaths = new Set();
    let watcherFlushTimer = null;

    const flushWatcherEvents = async () => {
      watcherFlushTimer = null;
      const changedList = Array.from(pendingChangedFiles.values());
      const removedList = Array.from(pendingRemovedPaths);
      pendingChangedFiles.clear();
      pendingRemovedPaths.clear();

      if (changedList.length === 0 && removedList.length === 0) return;

      let newTotal;
      if (typeof window.veloceAPI.notifyFilesBatch === 'function') {
        newTotal = await window.veloceAPI.notifyFilesBatch(changedList, removedList);
      } else {
        for (const f of changedList) {
          if (typeof window.veloceAPI.notifyFileChanged === 'function') {
            newTotal = await window.veloceAPI.notifyFileChanged(f);
          }
        }
        for (const p of removedList) {
          if (typeof window.veloceAPI.notifyFileRemoved === 'function') {
            newTotal = await window.veloceAPI.notifyFileRemoved(p);
          }
        }
      }

      if (typeof newTotal === 'number') appState.totalCount = newTotal;
      if (window.uiManager && typeof window.uiManager.updateFileDimensions === 'function') {
        for (const f of changedList) {
          if (f.width > 0 && f.height > 0) {
            window.uiManager.updateFileDimensions(f.path, f.width, f.height);
          }
        }
      }
      scheduleRefresh({ resetScroll: false, resetPreload: false });
      if (typeof window.debouncedUpdateSmartFolderCounts === 'function') {
        window.debouncedUpdateSmartFolderCounts();
      }
    };

    const scheduleWatcherFlush = () => {
      if (watcherFlushTimer === null) {
        watcherFlushTimer = setTimeout(flushWatcherEvents, WATCHER_BATCH_WINDOW_MS);
      }
    };

    if (window.veloceAPI.onFileChanged) {
      window.veloceAPI.onFileChanged((newFile) => {
        const oldUrl = appState.thumbnailUrls.get(newFile.path);
        if (oldUrl && oldUrl.startsWith('blob:')) {
          URL.revokeObjectURL(oldUrl);
        }
        appState.thumbnailUrls.delete(newFile.path);

        if (window.thumbnailManager) window.thumbnailManager.remove(newFile.path);

        if (window.uiManager && window.uiManager._domByPath) {
          const wrapper = window.uiManager._domByPath.get(newFile.path);
          if (wrapper) {
            wrapper.dataset.filepath = ''; // 意図的に空にして updateVirtualGrid での再描画を強制する
            const img = wrapper.children && wrapper.children[0];
            if (img && img.dataset) {
              img.dataset.currentSrc = '';
            }
            window.uiManager._domByPath.delete(newFile.path);
          }
        }

        pendingRemovedPaths.delete(newFile.path);
        pendingChangedFiles.set(newFile.path, newFile);
        scheduleWatcherFlush();
      });
    }

    if (window.veloceAPI.onFileRemoved) {
      window.veloceAPI.onFileRemoved((path) => {
        pendingChangedFiles.delete(path);
        pendingRemovedPaths.add(path);
        scheduleWatcherFlush();
      });
    }
  }

  if (window.veloceAPI.onDirectoryChanged) {
    const handleDirChange = debounce(async () => {
      await refreshTree();

      if (appState.currentDirectory && !appState.currentDirectory.startsWith('duplicates://')) {
        refreshFileList(false);
        await expandTreeToPath(appState.currentDirectory);
      }
    }, 500);

    window.veloceAPI.onDirectoryChanged(() => {
      handleDirChange();
    });
  }

  if (window.veloceAPI && window.veloceAPI.isViewerMaximized) {
    window.veloceAPI.isViewerMaximized().then(isMax => {
      const borderOverlay = document.getElementById('border-overlay');
      if (borderOverlay) borderOverlay.style.display = isMax ? 'none' : 'block';
      const maxBtn = document.getElementById('titlebar-maximize');
      if (maxBtn) maxBtn.innerHTML = isMax ? UIManager.ICONS.WINDOW_RESTORE : UIManager.ICONS.WINDOW_MAXIMIZE;
    }).catch(() => { });
  }
});

function initSmartFolders() {
  return initSmartFolderModule({
    getTabNameForPath,
    saveTabsState,
    refreshFileList,
    getContextMenuManager: () => contextMenuManager,
    onOpenDuplicates: () => openDuplicatesView({ rescan: true })
  });
}

// (Undo logic performUndo is modularized into renderer-file-ops.js)

