// ============================================================================
// Veloce - Smart Folder UI & Counter Controller (renderer-smart-folder.js)
// ============================================================================
// 本モジュールは、スマートフォルダ一覧（#smart-folders-list）のDOMノード生成、
// 該当件数の一括非同期取得・UI反映、クリックによるディレクトリ遷移、
// およびコンテキストメニューのルーティングを担当する。
// ============================================================================

import { appState } from './renderer-state.js';
import { UIManager, uiManager } from './renderer-ui.js';
import { ICON_SVGS } from './favorite-icons.js';
import { debounce } from '../common/utils.js';
import { setSetting } from '../common/settings-store.js';

export const DUPLICATES_VIRTUAL_PATH = 'duplicates://exact';

const delegatedContainers = new WeakSet();
const delegatedFooters = new WeakSet();
const delegatedSections = new WeakSet();
let currentSmartFolderOptions = {};
let lastDuplicatesGroupCount = null;
let isDuplicatesSelected = false;

/**
 * 固定項目「重複ファイル」の DOM ノードを生成する。
 * 編集・削除対象のユーザー定義スマートフォルダと区別するため `data-fixed="duplicates"` を付与し、
 * `data-id` は設定しないことで `updateSmartFolderCountsUI` による件数上書きを回避する。
 * @param {number|null} [groupCount=null] - 直近の検出グループ数（未検出時は null）
 * @returns {HTMLElement}
 */
export function createFixedDuplicatesNode(groupCount = lastDuplicatesGroupCount) {
  const template = document.getElementById('smart-folder-template');
  let item;
  let iconSpan;
  let nameSpan;
  let countSpan;

  if (template && template.content) {
    const clone = template.content.cloneNode(true);
    item = clone.querySelector('.smart-folder-item');
    iconSpan = clone.querySelector('.smart-folder-icon');
    nameSpan = clone.querySelector('.folder-name');
    countSpan = clone.querySelector('.smart-folder-count');
  }

  if (!item) {
    item = document.createElement('div');
    item.className = 'smart-folder-item';
    iconSpan = document.createElement('span');
    iconSpan.className = 'smart-folder-icon';
    nameSpan = document.createElement('span');
    nameSpan.className = 'folder-name';
    countSpan = document.createElement('span');
    countSpan.className = 'smart-folder-count';
    item.appendChild(iconSpan);
    item.appendChild(nameSpan);
    item.appendChild(countSpan);
  }

  item.id = 'smart-folder-duplicates';
  item.classList.add('smart-folder-fixed-item');
  item.dataset.fixed = 'duplicates';
  if (isDuplicatesSelected) {
    item.classList.add('selected');
  }

  if (iconSpan) {
    iconSpan.innerHTML = UIManager.ICONS.COPY;
    iconSpan.className = 'smart-folder-icon icon-color-default';
  }
  if (nameSpan) {
    nameSpan.textContent = '重複ファイル';
  }
  if (countSpan) {
    if (typeof groupCount === 'number' && groupCount >= 0) {
      countSpan.textContent = groupCount.toLocaleString();
      countSpan.classList.add('show');
    } else {
      countSpan.textContent = '';
      countSpan.classList.remove('show');
    }
  }

  return item;
}

/**
 * 固定項目「重複ファイル」のグループ件数バッジを更新する。
 * @param {number|null} groupCount
 */
export function updateDuplicatesSmartFolderCountUI(groupCount) {
  lastDuplicatesGroupCount = (typeof groupCount === 'number' && groupCount >= 0) ? groupCount : null;
  const item = document.getElementById('smart-folder-duplicates');
  if (!item) return;
  const countSpan = item.querySelector('.smart-folder-count');
  if (!countSpan) return;
  if (lastDuplicatesGroupCount !== null) {
    countSpan.textContent = lastDuplicatesGroupCount.toLocaleString();
    countSpan.classList.add('show');
  } else {
    countSpan.textContent = '';
    countSpan.classList.remove('show');
  }
}

/**
 * 固定項目「重複ファイル」の選択ハイライト状態を同期する。
 * @param {boolean} selected
 */
export function setDuplicatesSmartFolderSelected(selected) {
  isDuplicatesSelected = Boolean(selected);
  const item = document.getElementById('smart-folder-duplicates');
  if (item) {
    item.classList.toggle('selected', isDuplicatesSelected);
  }
}

/**
 * 1件のスマートフォルダ設定データからDOMノード（#smart-folder-template クローン）を生成する
 * @param {Object} f - スマートフォルダ設定オブジェクト
 * @returns {HTMLElement} 生成されたスマートフォルダアイテム要素
 */
export function createSmartFolderNode(f) {
  const template = document.getElementById('smart-folder-template');
  if (!template) return document.createElement('div');
  const clone = template.content.cloneNode(true);
  const item = clone.querySelector('.smart-folder-item');
  if (!item) return document.createElement('div');
  item.dataset.id = f.id;

  const iconSpan = clone.querySelector('.smart-folder-icon');
  if (iconSpan) {
    if (f.icon && ICON_SVGS && ICON_SVGS[f.icon]) {
      iconSpan.innerHTML = ICON_SVGS[f.icon];
      iconSpan.className = `smart-folder-icon icon-color-${f.color || 'default'}`;
    } else if (f.icon && f.icon.startsWith('FAV_')) {
      iconSpan.innerHTML = UIManager.ICONS[f.icon] || UIManager.ICONS['FAV_STAR'];
      iconSpan.className = `smart-folder-icon icon-color-${f.color || 'default'}`;
    } else {
      iconSpan.className = `smart-folder-icon icon-color-${f.color || 'default'}`;
      iconSpan.innerHTML = f.icon || UIManager.ICONS.FAV_STAR;
    }
  }

  const nameSpan = clone.querySelector('.folder-name');
  if (nameSpan) {
    nameSpan.textContent = f.name;
  }

  return item;
}

/**
 * スマートフォルダの件数を取得してUIに反映する非同期関数
 */
export async function updateSmartFolderCountsUI() {
  if (!window.veloceAPI || !window.veloceAPI.getSmartFolderCounts) return;
  try {
    const rules = appState.smartFolders || [];
    const counts = await window.veloceAPI.getSmartFolderCounts(rules);
    const list = document.getElementById('smart-folders-list');
    if (!list) return;
    const items = list.querySelectorAll('.smart-folder-item');
    items.forEach(item => {
      const id = item.dataset.id;
      const countSpan = item.querySelector('.smart-folder-count');
      if (id && countSpan) {
        if (counts[id] !== undefined) {
          countSpan.textContent = Number(counts[id]).toLocaleString();
          countSpan.classList.add('show');
        } else {
          countSpan.classList.remove('show');
        }
      }
    });
  } catch (e) {
    console.error('Failed to update smart folder counts:', e);
  }
}

export const debouncedUpdateSmartFolderCounts = debounce(updateSmartFolderCountsUI, 500);
if (typeof window !== 'undefined') {
  window.debouncedUpdateSmartFolderCounts = debouncedUpdateSmartFolderCounts;
}

/**
 * スマートフォルダのUI初期化とイベント設定を行います
 * @param {Object} [options={}] - 外部連携コールバック
 */
export function initSmartFolders(options = {}) {
  const container = document.getElementById('smart-folders-list');
  if (!container) return;

  currentSmartFolderOptions = options;

  const section = document.getElementById('smart-folders-section');
  let footer = document.getElementById('smart-folders-footer');
  if (!footer && section) {
    footer = document.createElement('div');
    footer.id = 'smart-folders-footer';
    section.appendChild(footer);
  }

  const fragment = document.createDocumentFragment();
  const folders = appState.smartFolders || [];

  folders.forEach(f => {
    fragment.appendChild(createSmartFolderNode(f));
  });

  // 1回のReflowでスクロール対象のユーザー定義スマートフォルダ一覧を更新
  container.replaceChildren(fragment);

  // 固定項目「重複ファイル」はスクロールしても常時表示される下部フッターへ配置する
  if (footer) {
    footer.replaceChildren(createFixedDuplicatesNode(lastDuplicatesGroupCount));
  } else {
    container.appendChild(createFixedDuplicatesNode(lastDuplicatesGroupCount));
  }

  updateSmartFolderCountsUI();

  // 固定フッター内のクリックイベント委譲（フッター要素ごとに1回だけ設定）
  if (footer && !delegatedFooters.has(footer)) {
    delegatedFooters.add(footer);
    footer.addEventListener('click', (e) => {
      const item = e.target.closest('.smart-folder-item[data-fixed="duplicates"]');
      if (!item) return;

      const prevSmartSelected = container.querySelector('.smart-folder-item.selected');
      if (prevSmartSelected) prevSmartSelected.classList.remove('selected');

      const prevTreeSelected = document.querySelector('#dir-tree .tree-item.selected');
      if (prevTreeSelected) prevTreeSelected.classList.remove('selected');

      if (typeof currentSmartFolderOptions.onOpenDuplicates === 'function') {
        currentSmartFolderOptions.onOpenDuplicates();
      }
    });
  }

  // イベント委譲 (Event Delegation) はコンテナ単位で1回だけ設定
  if (!delegatedContainers.has(container)) {
    delegatedContainers.add(container);

    container.addEventListener('click', async (e) => {
      const item = e.target.closest('.smart-folder-item');
      if (!item) return;

      const getTabName = currentSmartFolderOptions.getTabNameForPath || ((path) => path);
      const saveTabs = currentSmartFolderOptions.saveTabsState || (() => {});
      const refresh = currentSmartFolderOptions.refreshFileList || (() => {});

      // 選択状態の更新
      const prevSmartSelected = container.querySelector('.smart-folder-item.selected');
      if (prevSmartSelected && prevSmartSelected !== item) {
        prevSmartSelected.classList.remove('selected');
      }
      const fixedDupItem = document.getElementById('smart-folder-duplicates');
      if (fixedDupItem && fixedDupItem !== item) {
        fixedDupItem.classList.remove('selected');
      }

      // ツリー側の選択状態を解除
      const prevTreeSelected = document.querySelector('#dir-tree .tree-item.selected');
      if (prevTreeSelected) prevTreeSelected.classList.remove('selected');

      // フォールバック（フッター未存在DOMでリスト内描画された場合）の固定項目クリック処理
      if (item.dataset.fixed === 'duplicates') {
        if (typeof currentSmartFolderOptions.onOpenDuplicates === 'function') {
          currentSmartFolderOptions.onOpenDuplicates();
        }
        return;
      }

      const fId = item.dataset.id;
      const f = appState.smartFolders.find(x => x.id === fId);
      if (!f) return;

      const path = `smart://${f.id}`;
      appState.selection.clear();
      appState.selectedIndex = -1;
      uiManager.updateSelectionUI();

      if (window.veloceAPI && window.veloceAPI.loadDirectory) {
        const activeTab = appState.tabs[appState.activeTabIndex];
        if (activeTab) {
          activeTab.path = path;
          activeTab.name = getTabName(path, appState.favorites);
          activeTab.scrollTop = 0;
          appState.currentDirectory = path;
          setSetting('currentDirectory', appState.currentDirectory);
          uiManager.renderTabs();
          saveTabs(appState, uiManager);

          refresh(true);
        }
      }
    });
  }

  if (section && !delegatedSections.has(section)) {
    delegatedSections.add(section);
    section.addEventListener('contextmenu', (e) => {
      const getContextMenu = currentSmartFolderOptions.getContextMenuManager || (() => window.contextMenuManager);
      const cmm = getContextMenu();
      if (!cmm) return;

      // 固定フッター領域での右クリックはスマートフォルダ編集メニューを出さない
      if (e.target.closest('#smart-folders-footer')) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      const item = e.target.closest('.smart-folder-item');
      if (item) {
        // 固定項目には編集・削除コンテキストメニューを表示しない
        e.preventDefault();
        e.stopPropagation();
        if (item.dataset.fixed) return;

        const fId = item.dataset.id;
        const f = appState.smartFolders.find(x => x.id === fId);
        if (!f) return;

        cmm.show('smart-folder', {
          targetSmartFolderId: f.id,
          targetFolder: { path: `smart://${f.id}`, name: f.name }
        }, e.clientX, e.clientY);
      } else {
        // セクション余白での右クリック
        e.preventDefault();
        e.stopPropagation();

        cmm.show('smart-folder-background', {}, e.clientX, e.clientY);
      }
    });
  }
}

