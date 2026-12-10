import { checkPathExists } from '../common/path-utils.js';
import { getFolderSort, setSetting } from '../common/settings-store.js';

export const TABS_STATE_KEY = 'tabsState';
export const TABS_STATE_BACKUP_KEY = 'tabsStateBackup';

const tabPersistenceState = {
  restored: false,
  overwriteBlocked: false,
  restoreSource: 'none'
};

/**
 * 設定ストアがタブの復元・保存を受け入れられる状態かを判定する。
 * `window.SettingsStore` が存在する環境では、初期化完了かつ DB ロード成功時のみ true を返す。
 * @returns {boolean}
 */
export function isSettingsStoreReadyForTabs() {
  if (typeof window !== 'undefined' && window.SettingsStore) {
    if (typeof window.SettingsStore.isInitialized === 'function' && !window.SettingsStore.isInitialized()) {
      return false;
    }
    if (typeof window.SettingsStore.didInitFail === 'function' && window.SettingsStore.didInitFail()) {
      return false;
    }
  }
  return true;
}

/**
 * タブ永続化ガードの現在状態を返す。
 * @returns {{ restored: boolean, overwriteBlocked: boolean, restoreSource: string }}
 */
export function getTabPersistenceState() {
  return { ...tabPersistenceState };
}

/**
 * タブ復元が完了しているかを返す。
 * @returns {boolean}
 */
export function isTabsRestored() {
  return tabPersistenceState.restored === true;
}

/**
 * 既存 `tabsState` 保護のため上書き保存がブロックされているかを返す。
 * @returns {boolean}
 */
export function isTabsOverwriteBlocked() {
  return tabPersistenceState.overwriteBlocked === true;
}

/**
 * タブ永続化ガードの状態を初期状態へ戻す（テストおよび再初期化用）。
 */
export function resetTabPersistenceState() {
  tabPersistenceState.restored = false;
  tabPersistenceState.overwriteBlocked = false;
  tabPersistenceState.restoreSource = 'none';
}

/**
 * タブ復元完了状態を明示設定する。
 * @param {{ overwriteBlocked?: boolean, restoreSource?: string }} [options={}]
 */
export function markTabsRestored(options = {}) {
  tabPersistenceState.restored = true;
  tabPersistenceState.overwriteBlocked = Boolean(options.overwriteBlocked);
  tabPersistenceState.restoreSource = options.restoreSource || 'manual';
}

/**
 * ストレージからタブ設定値を読み取る（SettingsStore 優先、未定義環境のみ localStorage 参照）。
 * @param {string} key
 * @returns {string|null}
 */
function readTabSettingRaw(key) {
  if (typeof window !== 'undefined' && window.SettingsStore && typeof window.SettingsStore.getItem === 'function') {
    const val = window.SettingsStore.getItem(key);
    return val === undefined ? null : val;
  }
  if (typeof localStorage !== 'undefined') {
    const val = localStorage.getItem(key);
    return val === undefined ? null : val;
  }
  return null;
}

/**
 * ストレージへタブ設定値を書き込む（SettingsStore 優先、未定義環境のみ localStorage 参照）。
 * @param {string} key
 * @param {string} serialized
 */
function writeTabSettingRaw(key, serialized) {
  if (typeof window !== 'undefined' && window.SettingsStore && typeof window.SettingsStore.setItem === 'function') {
    window.SettingsStore.setItem(key, serialized);
  } else if (typeof localStorage !== 'undefined') {
    localStorage.setItem(key, serialized);
  }
}

/**
 * 保存済みの `tabsState` JSON 文字列を検証・正規化する。
 * 壊れた JSON、配列欠如、空配列、または有効な `path` を持つタブが 1 件も存在しない場合は `null` を返す。
 * 通常のディレクトリパスに加えて `PC`、`smart://`、`duplicates://` 仮想パスも有効タブとして扱う。
 * @param {string|null|undefined} raw
 * @param {(path: string) => string} [resolveName]
 * @returns {{ tabs: Array<Object>, activeTabIndex: number } | null}
 */
export function parseTabsStatePayload(raw, resolveName = null) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.tabs) || parsed.tabs.length === 0) {
    return null;
  }

  const normalizedTabs = [];
  for (let i = 0; i < parsed.tabs.length; i++) {
    const t = parsed.tabs[i];
    if (!t || typeof t !== 'object' || typeof t.path !== 'string' || t.path.trim() === '') {
      continue;
    }
    const tabPath = t.path;
    const history = Array.isArray(t.history) && t.history.length > 0
      ? t.history.filter((p) => typeof p === 'string' && p.trim() !== '')
      : [tabPath];
    const safeHistory = history.length > 0 ? history : [tabPath];
    const rawHistoryIndex = typeof t.historyIndex === 'number' && Number.isFinite(t.historyIndex)
      ? Math.trunc(t.historyIndex)
      : safeHistory.length - 1;
    const safeHistoryIndex = Math.max(0, Math.min(rawHistoryIndex, safeHistory.length - 1));
    const fallbackName = typeof resolveName === 'function'
      ? resolveName(tabPath)
      : getTabNameForPath(tabPath, []);

    normalizedTabs.push({
      ...t,
      id: t.id !== undefined && t.id !== null ? t.id : Date.now() + i,
      path: tabPath,
      name: (typeof t.name === 'string' && t.name.length > 0) ? t.name : fallbackName,
      searchQuery: typeof t.searchQuery === 'string' ? t.searchQuery : '',
      sortConfig: (t.sortConfig && typeof t.sortConfig.key === 'string')
        ? { key: t.sortConfig.key, asc: Boolean(t.sortConfig.asc) }
        : { key: 'name', asc: true },
      scrollTop: typeof t.scrollTop === 'number' && Number.isFinite(t.scrollTop) ? t.scrollTop : 0,
      history: safeHistory,
      historyIndex: safeHistoryIndex
    });
  }

  if (normalizedTabs.length === 0) {
    return null;
  }

  const rawActiveIdx = typeof parsed.activeTabIndex === 'number' && Number.isFinite(parsed.activeTabIndex)
    ? Math.trunc(parsed.activeTabIndex)
    : 0;
  const activeTabIndex = (rawActiveIdx >= 0 && rawActiveIdx < normalizedTabs.length)
    ? rawActiveIdx
    : 0;

  return {
    tabs: normalizedTabs,
    activeTabIndex
  };
}

/**
 * 表示用のフォールバック初期タブを 1 件生成する。
 * @param {import('./renderer-state.js').AppState} appState
 * @param {Object} [options={}]
 * @returns {Object}
 */
function createDisplayFallbackTab(appState, options = {}) {
  const readSetting = typeof options.getSetting === 'function'
    ? options.getSetting
    : ((k) => readTabSettingRaw(k));
  const resolveName = typeof options.getTabNameForPath === 'function'
    ? options.getTabNameForPath
    : ((p) => getTabNameForPath(p, appState.favorites || []));
  const savedDirectory = readSetting('currentDirectory') || 'PC';
  return {
    id: Date.now(),
    path: savedDirectory,
    name: resolveName(savedDirectory),
    searchQuery: '',
    sortConfig: appState.sortConfig ? JSON.parse(JSON.stringify(appState.sortConfig)) : { key: 'name', asc: true },
    scrollTop: 0,
    history: [savedDirectory],
    historyIndex: 0
  };
}

/**
 * 設定ストア初期化完了後にタブ一覧を復元する。
 * - 設定ストア未初期化／DB 読み込み失敗時は復元完了とみなさず、保存を完全に抑止する。
 * - `tabsState` が破損または空の場合は 1 世代バックアップ（`tabsStateBackup`）からの復旧を試みる。
 * - 保存済み `tabsState` が存在するにもかかわらず復元できなかった場合は、表示用の初期タブのみ生成し、
 *   既存データを保護するため以降の上書き保存を禁止する。
 * @param {import('./renderer-state.js').AppState} appState
 * @param {Object} [options={}]
 * @param {(path: string) => string} [options.getTabNameForPath]
 * @param {(key: string, defaultValue?: any) => string|null} [options.getSetting]
 * @returns {{ restored: boolean, source: string, overwriteBlocked: boolean }}
 */
export function restoreTabsState(appState, options = {}) {
  const resolveName = typeof options.getTabNameForPath === 'function'
    ? options.getTabNameForPath
    : ((p) => getTabNameForPath(p, (appState && appState.favorites) || []));

  if (!isSettingsStoreReadyForTabs()) {
    tabPersistenceState.restored = false;
    tabPersistenceState.overwriteBlocked = true;
    tabPersistenceState.restoreSource = 'uninitialized';
    if (appState && (!Array.isArray(appState.tabs) || appState.tabs.length === 0)) {
      appState.tabs = [createDisplayFallbackTab(appState, options)];
      appState.activeTabIndex = 0;
    }
    return { restored: false, source: 'uninitialized', overwriteBlocked: true };
  }

  const rawPrimary = readTabSettingRaw(TABS_STATE_KEY);
  const rawBackup = readTabSettingRaw(TABS_STATE_BACKUP_KEY);
  const hasSavedPrimary = rawPrimary !== null && rawPrimary !== undefined;

  const parsedPrimary = parseTabsStatePayload(rawPrimary, resolveName);
  if (parsedPrimary) {
    appState.tabs = parsedPrimary.tabs;
    appState.activeTabIndex = parsedPrimary.activeTabIndex;
    tabPersistenceState.restored = true;
    tabPersistenceState.overwriteBlocked = false;
    tabPersistenceState.restoreSource = 'primary';
    return { restored: true, source: 'primary', overwriteBlocked: false };
  }

  const parsedBackup = parseTabsStatePayload(rawBackup, resolveName);
  if (parsedBackup) {
    console.warn('[Tabs] Saved tabsState was invalid or empty; restored from tabsStateBackup.');
    appState.tabs = parsedBackup.tabs;
    appState.activeTabIndex = parsedBackup.activeTabIndex;
    tabPersistenceState.restored = true;
    tabPersistenceState.overwriteBlocked = false;
    tabPersistenceState.restoreSource = 'backup';
    return { restored: true, source: 'backup', overwriteBlocked: false };
  }

  // 初期タブは表示のためにのみ生成する
  appState.tabs = [createDisplayFallbackTab(appState, options)];
  appState.activeTabIndex = 0;

  if (hasSavedPrimary) {
    console.warn('[Tabs] Existing tabsState could not be restored and no valid backup exists; blocking overwrite.');
    tabPersistenceState.restored = true;
    tabPersistenceState.overwriteBlocked = true;
    tabPersistenceState.restoreSource = 'fallback_blocked';
    return { restored: false, source: 'fallback_blocked', overwriteBlocked: true };
  }

  tabPersistenceState.restored = true;
  tabPersistenceState.overwriteBlocked = false;
  tabPersistenceState.restoreSource = 'fresh';
  return { restored: true, source: 'fresh', overwriteBlocked: false };
}

/**
 * 現在のタブの状態を同期します。
 * @param {import('./renderer-state.js').AppState} appState
 * @param {import('./renderer-ui.js').UIManager} uiManager
 */
export function updateCurrentTabState(appState, uiManager) {
  if (appState && appState.activeTabIndex >= 0 && appState.tabs && appState.tabs[appState.activeTabIndex]) {
    const currentTab = appState.tabs[appState.activeTabIndex];
    if (typeof appState.searchQuery !== 'undefined') currentTab.searchQuery = appState.searchQuery;
    if (appState.sortConfig) currentTab.sortConfig = { ...appState.sortConfig };
    if (uiManager && uiManager.elements && uiManager.elements.thumbnailGrid) {
      currentTab.scrollTop = uiManager.elements.thumbnailGrid.scrollTop || 0;
    }
  }
}

/**
 * タブの状態を永続化します。
 * 以下のガード条件を満たさない場合は既存データを保護するため書き込みを行わず `false` を返します:
 * 1. 設定ストアの初期化が完了し DB 読み込みに失敗していないこと
 * 2. タブ復元が完了していること（初期化中・リロード過渡期の空上書き防止）
 * 3. 保存済み `tabsState` の復元失敗による上書き禁止フラグが立っていないこと
 * 4. 有効なタブが 1 件以上存在すること
 * 保存時は前回の有効な `tabsState` を 1 世代バックアップ（`tabsStateBackup`）として退避します。
 * @param {import('./renderer-state.js').AppState} appState
 * @param {import('./renderer-ui.js').UIManager} uiManager
 * @returns {boolean} 実際に保存を実行した場合は true
 */
export function saveTabsState(appState, uiManager) {
  if (!isSettingsStoreReadyForTabs()) {
    return false;
  }
  if (!tabPersistenceState.restored || tabPersistenceState.overwriteBlocked) {
    return false;
  }
  if (!appState || !Array.isArray(appState.tabs) || appState.tabs.length === 0) {
    return false;
  }

  updateCurrentTabState(appState, uiManager);

  const validTabs = appState.tabs
    .filter((t) => t && typeof t.path === 'string' && t.path.trim() !== '')
    .map((t) => ({
      id: t.id,
      path: t.path,
      name: t.name,
      searchQuery: t.searchQuery || '',
      sortConfig: t.sortConfig || { key: 'name', asc: true },
      scrollTop: t.scrollTop || 0,
      history: Array.isArray(t.history) && t.history.length > 0 ? t.history : [t.path],
      historyIndex: t.historyIndex !== undefined ? t.historyIndex : 0
    }));

  if (validTabs.length === 0) {
    return false;
  }

  const safeActiveIdx = (appState.activeTabIndex >= 0 && appState.activeTabIndex < validTabs.length)
    ? appState.activeTabIndex
    : 0;

  const serializedNext = JSON.stringify({
    tabs: validTabs,
    activeTabIndex: safeActiveIdx
  });

  // 前回の tabsState が有効なタブ一覧であり、かつ新状態と異なる（またはバックアップ未作成）場合のみ 1 世代退避する
  const prevRaw = readTabSettingRaw(TABS_STATE_KEY);
  const existingBackup = readTabSettingRaw(TABS_STATE_BACKUP_KEY);
  if (parseTabsStatePayload(prevRaw) !== null) {
    if (prevRaw !== serializedNext || existingBackup === null || existingBackup === undefined) {
      writeTabSettingRaw(TABS_STATE_BACKUP_KEY, prevRaw);
    }
  }

  writeTabSettingRaw(TABS_STATE_KEY, serializedNext);
  return true;
}

/**
 * パスからタブの表示名を取得します。
 * @param {string} path
 * @param {Array<{path: string, name: string}>} favorites
 */
export function getTabNameForPath(path, favorites) {
  if (!path) return '';
  if (path === 'PC') return 'PC';
  if (path.startsWith('duplicates://')) return '重複ファイル';
  const fav = Array.isArray(favorites) ? favorites.find(f => f.path === path) : null;
  if (fav) return fav.name;
  return path.split('\\').pop() || path;
}

/**
 * タブ操作ハンドラを初期化して window に登録します。
 * @param {object} ctx
 */
export function initTabHandlers(ctx) {
  const {
    appState,
    uiManager,
    expandTreeToPath,
    clearMetadataUI,
    updateNavButtons,
    updateSortIndicators,
    renderAddressBar,
    onEnterDuplicates,
    onLeaveDuplicates
  } = ctx;

  window.onTabClick = async (index) => {
    if (index === appState.activeTabIndex) return;

    const tab = appState.tabs[index];
    if (!tab) return;

    const exists = await checkPathExists(tab.path);
    if (!exists) {
      const canCloseTab = appState.tabs.length > 1;
      const action = await uiManager.showMissingFolderDialog(tab.path, canCloseTab);
      if (action === 'close') {
        await window.onTabClose(index);
      }
      return;
    }

    updateCurrentTabState(appState, uiManager);

    // タブ切り替え直前に、前タブで実行中だったサムネイル生成・Worker・バッチ処理を即座に全破棄し、新タブの描画に影響を与えない
    if (window.thumbnailManager && typeof window.thumbnailManager.clear === 'function') {
      window.thumbnailManager.clear();
    }

    appState.activeTabIndex = index;
    uiManager.renderTabs();
    if (uiManager && typeof uiManager.scrollTabIntoView === 'function') {
      uiManager.scrollTabIntoView();
    }

    appState.searchQuery = tab.searchQuery || '';
    if (uiManager.elements.searchBar) uiManager.elements.searchBar.value = appState.searchQuery;
    const folderSort = getFolderSort(tab.path);
    if (folderSort) {
      appState.sortConfig = { ...folderSort };
      tab.sortConfig = { ...folderSort };
    } else if (tab.sortConfig) {
      appState.sortConfig = { ...tab.sortConfig };
    }
    setSetting('currentSort', JSON.stringify(appState.sortConfig));
    updateSortIndicators();

    const isDuplicatesTab = typeof tab.path === 'string' && tab.path.startsWith('duplicates://');
    if (isDuplicatesTab) {
      appState.currentDirectory = tab.path;
      setSetting('currentDirectory', appState.currentDirectory);
      appState.totalCount = 0;
      appState.selection.clear();
      appState.selectedIndex = -1;
      uiManager.renderAll(true);
      clearMetadataUI();
      updateNavButtons();
      if (typeof renderAddressBar === 'function') renderAddressBar();
      if (typeof onEnterDuplicates === 'function') {
        onEnterDuplicates({ rescan: false });
      }
      saveTabsState(appState, uiManager);
    } else if (window.veloceAPI.loadDirectory) {
      if (typeof onLeaveDuplicates === 'function') {
        onLeaveDuplicates();
      }
      if (window.veloceAPI.setViewParams) {
        await appState.setViewParams(true);
      }
      appState.currentDirectory = tab.path;
      setSetting('currentDirectory', appState.currentDirectory);
      appState.totalCount = 0;
      appState.selection.clear();
      appState.selectedIndex = -1;
      uiManager.renderAll(true);
      clearMetadataUI();
      uiManager.showToast('フォルダを読み込み中', 0, 'dir-load-progress', 'info');

      // 次に読み込まれるディレクトリ描画後に復元するスクロール位置をセット
      appState.savedScrollTopGrid = tab.scrollTop || 0;

      updateNavButtons();
      if (typeof renderAddressBar === 'function') renderAddressBar();

      window.veloceAPI.loadDirectory(tab.path);

      await expandTreeToPath(appState.currentDirectory);
      saveTabsState(appState, uiManager);
    }
  };

  window.onNewTabClick = async () => {
    let newPath = 'PC';
    try {
      if (window.__TAURI__?.path?.pictureDir) {
        newPath = await window.__TAURI__.path.pictureDir();
      }
    } catch (e) {
      console.warn('Failed to get picture dir:', e);
    }

    const newTab = {
      id: Date.now(),
      path: newPath,
      name: getTabNameForPath(newPath, appState.favorites),
      isNew: true,
      searchQuery: '',
      sortConfig: { key: 'name', asc: true },
      scrollTop: 0,
      history: [newPath],
      historyIndex: 0
    };
    appState.tabs.push(newTab);
    saveTabsState(appState, uiManager);

    await window.onTabClick(appState.tabs.length - 1);

    const container = document.getElementById('tab-container');
    if (container) {
      container.scrollLeft = container.scrollWidth;
    }
  };

  window.onTabClose = async (index) => {
    if (appState.tabs.length <= 1) return;

    const tabToRemove = appState.tabs[index];
    if (!tabToRemove || tabToRemove.isClosing) return;
    tabToRemove.isClosing = true;

    const container = document.getElementById('tab-container');
    let targetTabEl = null;

    if (container) {
      targetTabEl = container.querySelector(`.tab-item[data-tab-id="${tabToRemove.id}"]`) || container.querySelector(`.tab-item[data-index="${index}"]`);
    }

    // フェーズ1: tabFadeOut アニメーション開始
    if (targetTabEl) {
      // アニメーション開始前に現在の幅を確定してロック（flex による可変幅を固定値にする）
      const currentWidth = targetTabEl.getBoundingClientRect().width;
      targetTabEl.style.minWidth = currentWidth + 'px';
      targetTabEl.style.maxWidth = currentWidth + 'px';
      targetTabEl.style.width = currentWidth + 'px';

      targetTabEl.classList.add('tab-dent');

      // transform のバウンスが完了するタイミング(約70ms)で幅ゼロへのトランジションを開始する
      // overflow: hidden を解除したため、幅が縮小しても transform アニメーションは途切れない
      setTimeout(() => {
        if (!targetTabEl.parentNode) return;
        targetTabEl.classList.add('tab-collapsing');
      }, 70);
    }

    let nextIndex = appState.activeTabIndex;
    let shouldSwitch = false;

    if (appState.activeTabIndex === index) {
      nextIndex = index - 1;
      if (nextIndex < 0) nextIndex = 0;
      shouldSwitch = true;
    } else if (appState.activeTabIndex > index) {
      appState.activeTabIndex -= 1;
    }

    if (shouldSwitch && appState.tabs[nextIndex]) {
      const nextTab = appState.tabs[nextIndex];
      appState.activeTabIndex = nextIndex;

      if (container) {
        container.querySelectorAll('.tab-item').forEach(el => el.classList.remove('active'));
        const newActiveEl = container.querySelector(`.tab-item[data-tab-id="${nextTab.id}"]`) || container.querySelector(`.tab-item[data-index="${nextIndex}"]`);
        if (newActiveEl) newActiveEl.classList.add('active');
      }

      if (window.veloceAPI?.loadDirectory) {
        // 重いDOM更新とIPC通信を遅延させ、タブが閉じるアニメーション（220ms）が
        // メインスレッドのブロックによってコマ落ち（フレームドロップ）しないようにする
        setTimeout(async () => {
          // もし遅延中に別のタブがアクティブになっていたらキャンセル
          if (appState.activeTabIndex !== nextIndex) return;

          appState.currentDirectory = nextTab.path;
          setSetting('currentDirectory', appState.currentDirectory);
          
          appState.searchQuery = nextTab.searchQuery || '';
          if (uiManager.elements.searchBar) uiManager.elements.searchBar.value = appState.searchQuery;
          const folderSort = getFolderSort(nextTab.path);
          if (folderSort) {
            appState.sortConfig = { ...folderSort };
            nextTab.sortConfig = { ...folderSort };
          } else if (nextTab.sortConfig) {
            appState.sortConfig = JSON.parse(JSON.stringify(nextTab.sortConfig));
          }
          setSetting('currentSort', JSON.stringify(appState.sortConfig));
          updateSortIndicators();

          appState.totalCount = 0;
          appState.selection.clear();
          appState.selectedIndex = -1;
          uiManager.renderAll(true);
          clearMetadataUI();
          updateNavButtons();
          if (typeof renderAddressBar === 'function') renderAddressBar();
          
          const nextIsDuplicates = typeof nextTab.path === 'string' && nextTab.path.startsWith('duplicates://');
          if (nextIsDuplicates) {
            if (typeof onEnterDuplicates === 'function') {
              onEnterDuplicates({ rescan: false });
            }
          } else {
            if (typeof onLeaveDuplicates === 'function') {
              onLeaveDuplicates();
            }
            if (window.veloceAPI.setViewParams) {
              await appState.setViewParams(true);
            }

            appState.savedScrollTopGrid = nextTab.scrollTop || 0;
            
            window.veloceAPI.loadDirectory(nextTab.path);
            expandTreeToPath(appState.currentDirectory);
          }
          if (uiManager && typeof uiManager.scrollTabIntoView === 'function') {
            uiManager.scrollTabIntoView();
          }
        }, 230);
      }
    }

    // フェーズ2: アニメーション(70ms遅延) + 幅縮小(150ms) + 余白(10ms) = 230ms後にDOM削除
    setTimeout(function() {
      const currentTabIdx = appState.tabs.indexOf(tabToRemove);
      if (currentTabIdx !== -1) {
        appState.tabs.splice(currentTabIdx, 1);
      }

      if (targetTabEl && targetTabEl.parentNode) {
        targetTabEl.remove();
      }

      uiManager.renderTabs();
      saveTabsState(appState, uiManager);
    }, 230);
  };

  window.onTabMove = (fromIndex, toIndex, insertAfter) => {
    if (fromIndex === toIndex) return;

    const tabs = appState.tabs;
    const activeTab = tabs[appState.activeTabIndex];

    const [movedTab] = tabs.splice(fromIndex, 1);

    let adjustedToIndex = toIndex;
    if (fromIndex < toIndex) adjustedToIndex -= 1;
    if (insertAfter) adjustedToIndex += 1;

    tabs.splice(adjustedToIndex, 0, movedTab);
    appState.activeTabIndex = tabs.indexOf(activeTab);

    uiManager.renderTabs();
    saveTabsState(appState, uiManager);
  };
}
