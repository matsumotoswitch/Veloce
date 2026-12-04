// ============================================================================
// Veloce - Dialog & Modal Management Module (renderer-dialogs.js)
// ============================================================================
// 本モジュールは、各種モーダルダイアログ（スマートフォルダ編集、お気に入り編集、
// 差分表示モーダル等）のUI生成・表示制御・イベントバインドおよび安全なクローズ処理を担当する。
//
// 主な責務:
// 1. スマートフォルダ編集モーダルの初期化、条件行UI生成、保存・更新処理
// 2. お気に入り編集モーダルの初期化、アイコンセレクター連携、保存処理
// 3. モーダル共通のクローズ処理（×ボタン、キャンセル、オーバーレイ背景クリック、Escapeキー）
// 4. Chromium 109 / Windows 8.1 互換のイベント管理とDOM更新
// ============================================================================

import { appState, SmartFolderStore } from './renderer-state.js';
import { createFavoriteEditorUI, uiManager } from './renderer-ui.js';
import { getSetting, setSetting } from '../common/settings-store.js';
import { parseSendToApps, SEND_TO_APPS_SETTING_KEY } from './renderer-file-ops.js';

let sfModalDelegated = false;

/**
 * 指定パスを保存前に検証し、期待する種別（'file' または 'directory'）との一致状態を返す。
 *
 * @param {string} targetPath - 検証対象パス
 * @param {'file' | 'directory'} expect - 期待するパス種別
 * @param {{ getPathType?: (path: string) => Promise<string> }} [deps={}] - テスト用依存差し替え
 * @returns {Promise<'ok' | 'blocked' | 'missing'>}
 */
export async function checkPathBeforeSave(targetPath, expect, deps = {}) {
  const getPathTypeFn = deps.getPathType ||
    (typeof window !== 'undefined' && window.veloceAPI ? window.veloceAPI.getPathType : null);

  if (typeof getPathTypeFn !== 'function') {
    return 'ok';
  }

  let actualType = 'missing';
  try {
    actualType = await getPathTypeFn(targetPath);
  } catch (err) {
    console.error('Failed to check path type:', err);
    actualType = 'missing';
  }

  if (actualType === expect) {
    return 'ok';
  }
  if (
    (expect === 'file' && actualType === 'directory') ||
    (expect === 'directory' && actualType === 'file')
  ) {
    return 'blocked';
  }
  return 'missing';
}

/**
 * 保存前のパスチェックを行い、ブロック時のエラーダイアログ表示および未存在時の確認ダイアログ表示を行う。
 * - `'ok'`: そのまま保存許可
 * - `'blocked'`: エラーダイアログ（showAlert）を表示して保存を止める
 * - `'missing'`: 確認ダイアログ（showConfirm）で「保存する」が選ばれた場合のみ保存許可
 *
 * @param {string} targetPath - 検証対象パス
 * @param {'file' | 'directory'} expect - 期待するパス種別
 * @param {{ getPathType?: (path: string) => Promise<string>, showConfirm?: Function, showAlert?: Function }} [deps={}]
 * @returns {Promise<{ status: 'ok' | 'blocked' | 'missing', allowed: boolean, reason: string }>}
 */
export async function confirmOrBlockPathSave(targetPath, expect, deps = {}) {
  const status = await checkPathBeforeSave(targetPath, expect, deps);
  if (status === 'ok') {
    return { status: 'ok', allowed: true, reason: '' };
  }

  if (status === 'blocked') {
    const reason = expect === 'file'
      ? 'プログラムにはファイルを指定してください'
      : 'パスにはフォルダを指定してください';
    const showAlertFn = deps.showAlert ||
      (uiManager && typeof uiManager.showAlert === 'function' ? uiManager.showAlert.bind(uiManager) : null);
    if (typeof showAlertFn === 'function') {
      await showAlertFn(reason);
    }
    return { status: 'blocked', allowed: false, reason };
  }

  const showConfirmFn = deps.showConfirm ||
    (uiManager && typeof uiManager.showConfirm === 'function' ? uiManager.showConfirm.bind(uiManager) : null);
  const confirmed = typeof showConfirmFn === 'function'
    ? await showConfirmFn('指定されたパスは存在しません。このまま保存しますか？', {
        confirmLabel: '保存する',
        confirmClassName: 'dialog-btn primary'
      })
    : true;

  return { status: 'missing', allowed: Boolean(confirmed), reason: '' };
}

/**
 * スマートフォルダ保存時に全パス条件（type === 'path'）を一括検証し、
 * フォルダとして存在しないパス（未存在またはファイル）がある場合は 1 回の確認ダイアログで尋ねる。
 * ブロックは行わず、「保存する」が選ばれた場合のみ true を返す。
 *
 * @param {Array<{ type: string, value: string }>} rules - 保存対象の条件配列
 * @param {{ getPathType?: (path: string) => Promise<string>, showConfirm?: Function }} [deps={}]
 * @returns {Promise<boolean>} 保存を続行してよければ true
 */
export async function confirmSmartFolderPathConditions(rules, deps = {}) {
  if (!Array.isArray(rules) || rules.length === 0) {
    return true;
  }

  const getPathTypeFn = deps.getPathType ||
    (typeof window !== 'undefined' && window.veloceAPI ? window.veloceAPI.getPathType : null);
  if (typeof getPathTypeFn !== 'function') {
    return true;
  }

  const checkedPaths = new Set();
  const invalidEntries = [];

  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!rule || rule.type !== 'path') continue;
    const pathVal = typeof rule.value === 'string' ? rule.value.trim() : '';
    if (!pathVal || checkedPaths.has(pathVal)) continue;
    checkedPaths.add(pathVal);

    let actualType = 'missing';
    try {
      actualType = await getPathTypeFn(pathVal);
    } catch (err) {
      console.error('Failed to check smart folder path condition:', err);
      actualType = 'missing';
    }

    if (actualType !== 'directory') {
      invalidEntries.push({ path: pathVal, type: actualType });
    }
  }

  if (invalidEntries.length === 0) {
    return true;
  }

  const lines = invalidEntries.map((entry) => (
    entry.type === 'file'
      ? `・${entry.path}（フォルダではなくファイルです）`
      : `・${entry.path}（存在しません）`
  ));
  const message = `次のパス条件はフォルダとして存在しません。このまま保存しますか？\n\n${lines.join('\n')}`;

  const showConfirmFn = deps.showConfirm ||
    (uiManager && typeof uiManager.showConfirm === 'function' ? uiManager.showConfirm.bind(uiManager) : null);
  if (typeof showConfirmFn !== 'function') {
    return true;
  }

  const confirmed = await showConfirmFn(message, {
    confirmLabel: '保存する',
    confirmClassName: 'dialog-btn primary'
  });
  return Boolean(confirmed);
}

/**
 * スマートフォルダ条件行のUI（演算子プルダウンおよび入力欄）を条件種別に応じて更新する。
 *
 * @param {HTMLElement} row - 条件行要素 (.sf-condition-row)
 * @param {string} type - 条件種別 ('prompt' | 'negative_prompt' | 'source' | 'metadata_source' | 'media_type' | 'ext' | 'width' | 'height' | 'rating' | 'aspect_ratio' | 'path')
 * @param {Object|null} initialCond - 既存条件データ
 */
export function updateSmartFolderRowUI(row, type, initialCond = null) {
  const typeSelect = row.querySelector('.cond-type-select');
  const typeInput = row.querySelector('.cond-type');
  const opSelect = row.querySelector('.cond-op-select');
  const opInput = row.querySelector('.cond-operator');
  const valueContainer = row.querySelector('.cond-value-container');

  if (typeInput) typeInput.value = type;
  if (typeSelect) {
    const typeLabel = typeSelect.querySelector('.custom-select-label');
    const typeItems = typeSelect.querySelectorAll('.custom-select-item');
    typeItems.forEach(i => {
      const match = i.dataset.value === type;
      i.classList.toggle('selected', match);
      if (match && typeLabel) typeLabel.textContent = i.textContent;
    });
  }

  const opVal = initialCond ? initialCond.operator : null;
  const valVal = initialCond ? initialCond.value : '';

  function setOpCustomSelect(ops) {
    if (!opSelect) return;
    const menu = opSelect.querySelector('.custom-select-menu');
    const label = opSelect.querySelector('.custom-select-label');
    const selectedOp = ops.find(o => o.value === opVal) || ops[0];

    if (menu) {
      menu.innerHTML = ops.map(o => `<div class="custom-select-item ${o.value === selectedOp.value ? 'selected' : ''}" data-value="${o.value}">${o.label}</div>`).join('');
    }
    if (label) label.textContent = selectedOp.label;
    if (opInput) opInput.value = selectedOp.value;
  }

  function setValueCustomSelect(items) {
    const selectedItem = items.find(item => item.value === valVal) || items[0];
    const itemsHtml = items
      .map(item => `<div class="custom-select-item ${item.value === selectedItem.value ? 'selected' : ''}" data-value="${item.value}">${item.label}</div>`)
      .join('');
    valueContainer.innerHTML = `
      <div class="custom-select cond-value-select flex-1" tabindex="0">
        <span class="custom-select-label">${selectedItem.label}</span>
        <svg class="custom-select-arrow" viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
        <div class="custom-select-menu">${itemsHtml}</div>
        <input type="hidden" class="cond-value-input" value="${selectedItem.value}">
      </div>
    `;
  }

  if (type === 'prompt' || type === 'negative_prompt') {
    setOpCustomSelect([
      { value: 'contains', label: 'を含む' },
      { value: 'not_contains', label: 'を含まない' }
    ]);
    valueContainer.innerHTML = '<input type="text" class="cond-value-input dialog-input flex-1" placeholder="キーワード">';
    valueContainer.querySelector('input').value = valVal;
  } else if (type === 'source') {
    setOpCustomSelect([
      { value: '==', label: 'と一致' },
      { value: '!=', label: 'と一致しない' }
    ]);
    valueContainer.innerHTML = '<input type="text" class="cond-value-input dialog-input flex-1" placeholder="生成元">';
    valueContainer.querySelector('input').value = valVal;
  } else if (type === 'media_type') {
    setOpCustomSelect([
      { value: '==', label: 'と一致' },
      { value: '!=', label: 'と一致しない' }
    ]);
    setValueCustomSelect([
      { value: 'image', label: '画像 (PNG/JPEG/WebP等)' },
      { value: 'video', label: '動画 (MP4)' },
      { value: 'audio', label: '音声 (MP3)' }
    ]);
  } else if (type === 'ext') {
    setOpCustomSelect([
      { value: '==', label: 'と一致' },
      { value: '!=', label: 'と一致しない' }
    ]);
    valueContainer.innerHTML = '<input type="text" class="cond-value-input dialog-input flex-1" placeholder="例: png, jpg, mp3">';
    valueContainer.querySelector('input').value = valVal;
  } else if (type === 'metadata_source') {
    setOpCustomSelect([
      { value: '==', label: 'と一致' },
      { value: '!=', label: 'と一致しない' }
    ]);
    setValueCustomSelect([
      { value: 'Alpha Channel', label: 'Alpha Channel (Stealth)' },
      { value: 'PNG Chunks', label: 'PNG Chunks' },
      { value: 'WebP EXIF', label: 'WebP EXIF / XMP' },
      { value: 'JPEG EXIF', label: 'JPEG EXIF / XMP' },
      { value: 'Audio Tags', label: 'Audio Tags (MP3)' },
      { value: 'None', label: 'None (メタデータなし)' }
    ]);
  } else if (type === 'width' || type === 'height') {
    setOpCustomSelect([
      { value: '<=', label: '以下' },
      { value: '==', label: 'ちょうど' },
      { value: '>=', label: '以上' }
    ]);
    valueContainer.innerHTML = '<input type="number" class="cond-value-input dialog-input flex-1" min="0">';
    valueContainer.querySelector('input').value = valVal || 0;
  } else if (type === 'rating') {
    setOpCustomSelect([
      { value: '>=', label: '以上' },
      { value: '<=', label: '以下' },
      { value: '==', label: 'と一致' }
    ]);
    valueContainer.innerHTML = '<input type="number" class="cond-value-input dialog-input flex-1" min="0" max="5">';
    valueContainer.querySelector('input').value = valVal || 0;
  } else if (type === 'aspect_ratio') {
    setOpCustomSelect([
      { value: 'portrait', label: '縦長' },
      { value: 'landscape', label: '横長' },
      { value: 'square', label: '正方形' }
    ]);
    valueContainer.innerHTML = '<div class="flex-1"></div><input type="hidden" class="cond-value-input" value="">';
  } else if (type === 'path') {
    setOpCustomSelect([
      { value: 'in_folder', label: '直下のみ' },
      { value: 'under_folder', label: 'サブフォルダ含む' }
    ]);
    valueContainer.innerHTML = `
      <input type="text" class="cond-value-input dialog-input cond-path-input flex-1">
      <button type="button" class="btn-browse-path dialog-btn">参照...</button>
    `;
    valueContainer.querySelector('input').value = valVal;
  }
}

/**
 * スマートフォルダ新規作成・編集モーダルを表示する。
 *
 * @param {Object} sf - 編集対象のスマートフォルダオブジェクト
 * @param {boolean} isNew - 新規作成フラグ
 * @param {Object} options - コールバック群 ({ createSmartFolderNode, refreshFileList, updateSmartFolderCountsUI })
 */
export function showEditSmartFolderModal(sf, isNew = false, options = {}) {
  try {
    const {
      createSmartFolderNode = null,
      refreshFileList = null,
      updateSmartFolderCountsUI = null
    } = options;

    const modal = document.getElementById('edit-smart-folder-modal');
    if (!modal) return;
    modal.style.display = ''; // Inline style のリセット
    const titleEl = document.getElementById('smart-modal-title');
    if (titleEl) {
      titleEl.textContent = isNew ? '新規スマートフォルダ' : 'スマートフォルダを編集';
    }
    const container = document.getElementById('smart-icon-selector');
    const getIconData = createFavoriteEditorUI(container, sf.icon || 'FAV_STAR', sf.color || 'orange');

    const nameInput = document.getElementById('smart-name-input');
    nameInput.value = sf.name || '';

    const conditionsList = document.getElementById('smart-conditions-list');
    const template = document.getElementById('sf-condition-template');
    const fragment = document.createDocumentFragment();
    const conds = Array.isArray(sf.conditions) ? sf.conditions : [];

    conds.forEach(cond => {
      const clone = template.content.cloneNode(true);
      const row = clone.querySelector('.sf-condition-row');
      const typeInput = row.querySelector('.cond-type');
      if (typeInput) typeInput.value = cond.type;
      updateSmartFolderRowUI(row, cond.type, cond);
      fragment.appendChild(clone);
    });
    conditionsList.replaceChildren(fragment);

    if (!sfModalDelegated) {
      sfModalDelegated = true;

      modal.addEventListener('click', async (e) => {
        const selectItem = e.target.closest('.custom-select-item');
        if (selectItem) {
          const parentSelect = selectItem.closest('.custom-select');
          if (parentSelect) {
            const hiddenInput = parentSelect.querySelector('input[type="hidden"]');
            const label = parentSelect.querySelector('.custom-select-label');
            const val = selectItem.dataset.value;

            parentSelect.querySelectorAll('.custom-select-item').forEach(i => i.classList.remove('selected'));
            selectItem.classList.add('selected');
            if (label) label.textContent = selectItem.textContent;
            if (hiddenInput) hiddenInput.value = val;
            parentSelect.classList.remove('open');
            parentSelect.classList.remove('open-up');

            const parentRow = parentSelect.closest('.sf-condition-row');
            if (parentRow) parentRow.classList.remove('open-select');

            if (parentSelect.classList.contains('cond-type-select')) {
              if (parentRow) updateSmartFolderRowUI(parentRow, val);
            }
          }
          return;
        }

        const customSelect = e.target.closest('.custom-select');
        if (customSelect) {
          e.stopPropagation();
          const isOpen = customSelect.classList.contains('open');

          const openSelect = modal.querySelector('.custom-select.open');
          if (openSelect) openSelect.classList.remove('open', 'open-up');
          const openRow = modal.querySelector('.sf-condition-row.open-select');
          if (openRow) openRow.classList.remove('open-select');

          if (!isOpen) {
            customSelect.classList.add('open');
            const row = customSelect.closest('.sf-condition-row');
            if (row) row.classList.add('open-select');

            const rect = customSelect.getBoundingClientRect();
            const spaceBelow = window.innerHeight - rect.bottom;

            if (spaceBelow < 180 && rect.top > 200) {
              customSelect.classList.add('open-up');
            }
          }
          return;
        }

        const openSelect = modal.querySelector('.custom-select.open');
        if (openSelect) openSelect.classList.remove('open', 'open-up');
        const openRow = modal.querySelector('.sf-condition-row.open-select');
        if (openRow) openRow.classList.remove('open-select');

        if (e.target.closest('.btn-remove-cond')) {
          const row = e.target.closest('.sf-condition-row');
          if (row) {
            row.classList.add('row-fade-out');
            setTimeout(() => {
              if (row.parentNode) row.remove();
            }, 240);
          }
        }

        if (e.target.closest('#smart-add-condition-btn')) {
          const clone = template.content.cloneNode(true);
          const row = clone.querySelector('.sf-condition-row');
          const list = document.getElementById('smart-conditions-list');
          list.appendChild(clone);
          const newRow = list.lastElementChild;
          const typeInput = newRow.querySelector('.cond-type');
          if (typeInput) typeInput.value = 'rating';
          updateSmartFolderRowUI(newRow, 'rating', { operator: '>=', value: '4' });
        }

        if (e.target.closest('.btn-browse-path')) {
          const row = e.target.closest('.sf-condition-row');
          const input = row.querySelector('.cond-value-input');
          if (window.veloceAPI && window.veloceAPI.openFolderDialog) {
            const folder = await window.veloceAPI.openFolderDialog();
            if (folder) input.value = folder;
          }
        }
      });

      modal.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          if (e.target && e.target.tagName === 'BUTTON') return;
          e.preventDefault();
          e.stopPropagation();
          document.getElementById('smart-save-btn').click();
        }
      });
    }

    const saveBtn = document.getElementById('smart-save-btn');
    const cancelBtn = document.getElementById('smart-cancel-btn');

    const newSaveBtn = saveBtn.cloneNode(true);
    saveBtn.parentNode.replaceChild(newSaveBtn, saveBtn);

    const newCancelBtn = cancelBtn.cloneNode(true);
    cancelBtn.parentNode.replaceChild(newCancelBtn, cancelBtn);

    newCancelBtn.addEventListener('click', (e) => {
      e.preventDefault();
      modal.classList.remove('show');
    });

    newSaveBtn.addEventListener('click', async () => {
      const rules = [];
      const rows = conditionsList.querySelectorAll('.sf-condition-row');
      for (const row of rows) {
        const type = row.querySelector('.cond-type').value;
        const operator = row.querySelector('.cond-operator').value;
        const valInput = row.querySelector('.cond-value-input');
        const value = valInput ? valInput.value.trim() : '';

        if (value === '' && type !== 'aspect_ratio' && type !== 'rating') {
          continue;
        }

        rules.push({ type, operator, value });
      }

      if (typeof window !== 'undefined' && window.veloceAPI && typeof window.veloceAPI.getPathType === 'function') {
        const proceed = await confirmSmartFolderPathConditions(rules);
        if (!proceed) return;
      }

      const data = getIconData();
      sf.icon = data.icon;
      sf.color = data.color;
      sf.name = nameInput.value || '無題のスマートフォルダ';
      sf.conditions = rules;
      sf.matchType = 'all';

      if (isNew) {
        sf.id = 'smart_' + Date.now();
      }
      appState.smartFolders = await SmartFolderStore.upsertFolder(sf);

      if (createSmartFolderNode) {
        if (isNew) {
          const listContainer = document.getElementById('smart-folders-list');
          if (listContainer) listContainer.appendChild(createSmartFolderNode(sf));
        } else {
          const oldNode = document.querySelector(`.smart-folder-item[data-id="${sf.id}"]`);
          if (oldNode) {
            const newNode = createSmartFolderNode(sf);
            if (oldNode.classList.contains('selected')) {
              newNode.classList.add('selected');
            }
            oldNode.replaceWith(newNode);
          }
        }
      }

      modal.classList.remove('show');

      if (appState.currentDirectory === 'smart://' + sf.id && refreshFileList) {
        refreshFileList(true);
      }

      if (updateSmartFolderCountsUI) {
        updateSmartFolderCountsUI();
      }
    });

    modal.classList.add('show');
  } catch (err) {
    console.error('showEditSmartFolderModal error:', err);
    if (uiManager && uiManager.showToast) {
      uiManager.showToast('Error: ' + err.message, 5000, 'error');
    }
  }
}

/**
 * お気に入り編集モーダルを表示する。
 *
 * @param {Object} fav - 編集対象のお気に入りオブジェクト
 * @param {Object} options - コールバック群 ({ renderFavorites, saveTabsState, renderTabs })
 */
export function showEditFavoriteModal(fav, options = {}) {
  const {
    renderFavorites = null,
    saveTabsState = null,
    renderTabs = null
  } = options;

  const modal = document.getElementById('edit-favorite-modal');
  if (modal) {
    modal.style.display = ''; // Inline style のリセット
  }
  const container = document.getElementById('fav-icon-selector');
  const getFavData = createFavoriteEditorUI(container, fav.icon, fav.color || 'default');

  const saveBtn = document.getElementById('fav-save-btn');
  const cancelBtn = document.getElementById('fav-cancel-btn');
  const browseBtn = document.getElementById('fav-browse-btn');

  const newSaveBtn = saveBtn.cloneNode(true);
  saveBtn.parentNode.replaceChild(newSaveBtn, saveBtn);
  newSaveBtn.style.display = '';

  const newCancelBtn = cancelBtn.cloneNode(true);
  cancelBtn.parentNode.replaceChild(newCancelBtn, cancelBtn);
  newCancelBtn.style.display = '';

  if (browseBtn) {
    const newBrowseBtn = browseBtn.cloneNode(true);
    browseBtn.parentNode.replaceChild(newBrowseBtn, browseBtn);
    newBrowseBtn.addEventListener('click', async () => {
      if (window.veloceAPI && typeof window.veloceAPI.openFolderDialog === 'function') {
        try {
          const picked = await window.veloceAPI.openFolderDialog();
          if (picked) {
            const pathInput = document.getElementById('fav-path-input');
            if (pathInput) pathInput.value = picked;
          }
        } catch (err) {
          console.error('Failed to open folder dialog:', err);
          if (uiManager && typeof uiManager.showToast === 'function') {
            uiManager.showToast('フォルダ選択ダイアログを開けませんでした。', 3000, 'fav-dialog', 'error');
          }
        }
      }
    });
  }

  newCancelBtn.addEventListener('click', (e) => {
    e.preventDefault();
    if (modal) {
      modal.classList.remove('show');
      modal.style.display = '';
    }
  });

  const commitFavoriteSave = (nameVal, pathVal) => {
    const data = getFavData();
    fav.icon = data.icon;
    fav.color = data.color;
    fav.name = nameVal;
    fav.path = pathVal;
    setSetting('favorites', JSON.stringify(appState.favorites));
    if (renderFavorites) renderFavorites();

    let tabUpdated = false;
    appState.tabs.forEach(t => {
      if (t.path === fav.path) {
        t.name = fav.name;
        tabUpdated = true;
      }
    });
    if (tabUpdated) {
      if (saveTabsState) saveTabsState();
      if (renderTabs) renderTabs();
      else if (uiManager && uiManager.renderTabs) uiManager.renderTabs();
    }

    if (modal) {
      modal.classList.remove('show');
      modal.style.display = '';
    }
  };

  let isSavingFavorite = false;
  newSaveBtn.addEventListener('click', async () => {
    if (isSavingFavorite) return;
    const nameVal = document.getElementById('fav-name-input').value;
    const pathVal = document.getElementById('fav-path-input').value;
    const trimmedPath = pathVal.trim();

    const hasPathTypeApi = Boolean(
      typeof window !== 'undefined' && window.veloceAPI && typeof window.veloceAPI.getPathType === 'function'
    );
    if (trimmedPath !== '' && hasPathTypeApi) {
      isSavingFavorite = true;
      try {
        const result = await confirmOrBlockPathSave(trimmedPath, 'directory');
        if (!result.allowed) {
          return;
        }
      } finally {
        isSavingFavorite = false;
      }
    }

    commitFavoriteSave(nameVal, pathVal);
  });

  const nameInput = document.getElementById('fav-name-input');
  nameInput.value = fav.name;
  document.getElementById('fav-path-input').value = fav.path;
  if (modal) {
    modal.classList.add('show');
  }
  nameInput.focus();
  nameInput.select();
}

/**
 * モーダル共通のイベントハンドラ（閉じるボタン、オーバーレイ背景クリック）を初期化する。
 */
export function initModalHandlers() {
  document.getElementById('fav-cancel-btn')?.addEventListener('click', () => {
    const m = document.getElementById('edit-favorite-modal');
    if (m) {
      m.classList.remove('show');
      m.style.display = '';
    }
  });

  document.getElementById('fav-modal-close-btn')?.addEventListener('click', () => {
    const m = document.getElementById('edit-favorite-modal');
    if (m) {
      m.classList.remove('show');
      m.style.display = '';
    }
  });

  document.getElementById('smart-modal-close-btn')?.addEventListener('click', () => {
    const m = document.getElementById('edit-smart-folder-modal');
    if (m) {
      m.classList.remove('show');
      m.style.display = '';
    }
  });

  document.getElementById('diff-close-btn')?.addEventListener('click', () => {
    document.getElementById('diff-modal')?.classList.remove('show');
  });

  document.getElementById('diff-bottom-close-btn')?.addEventListener('click', () => {
    document.getElementById('diff-modal')?.classList.remove('show');
  });

  document.getElementById('cache-settings-close-btn')?.addEventListener('click', () => {
    closeCacheSettingsModal();
  });

  document.getElementById('cache-settings-footer-close-btn')?.addEventListener('click', () => {
    closeCacheSettingsModal();
  });

  document.getElementById('send-to-modal-close-btn')?.addEventListener('click', () => {
    closeSendToAppsModal();
  });

  // オーバーレイ背景クリック時の安全な閉じる処理
  window.addEventListener('click', (e) => {
    const diffModal = document.getElementById('diff-modal');
    if (diffModal && e.target === diffModal) {
      diffModal.classList.remove('show');
    }
    const favModal = document.getElementById('edit-favorite-modal');
    if (favModal && e.target === favModal) {
      favModal.classList.remove('show');
    }
    const sfModal = document.getElementById('edit-smart-folder-modal');
    if (sfModal && e.target === sfModal) {
      sfModal.classList.remove('show');
    }
    const cacheModal = document.getElementById('cache-settings-modal');
    if (cacheModal && e.target === cacheModal) {
      closeCacheSettingsModal();
    }
    const sendToModal = document.getElementById('send-to-apps-modal');
    if (sendToModal && e.target === sendToModal) {
      closeSendToAppsModal();
    }
  });
}

/**
 * キャッシュサイズ（バイト数）を人間が読みやすい MB / GB 表記に整形する。
 * @param {number|null|undefined} bytes
 * @returns {string}
 */
export function formatCacheSizeDisplay(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return '-';
  }
  const GB = 1024 * 1024 * 1024;
  const MB = 1024 * 1024;
  if (bytes >= GB) {
    const gb = (bytes / GB).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${gb} GB`;
  }
  const mb = (bytes / MB).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${mb} MB`;
}

let _cacheSettingsBoundModal = null;
let _cacheSettingsCallbacks = {};
let _cacheSettingsPendingPath = null;
let _cacheSettingsBusy = false;

/**
 * キャッシュ設定ダイアログ内の表示ビュー（main / confirm / restart）を切り替える。
 * @param {'main'|'confirm'|'restart'} view
 */
function setCacheSettingsView(view) {
  const mainView = document.getElementById('cache-settings-main-view');
  const confirmView = document.getElementById('cache-settings-confirm-view');
  const restartView = document.getElementById('cache-settings-restart-view');
  if (mainView) mainView.classList.toggle('is-hidden', view !== 'main');
  if (confirmView) confirmView.classList.toggle('is-hidden', view !== 'confirm');
  if (restartView) restartView.classList.toggle('is-hidden', view !== 'restart');
}

/**
 * キャッシュ設定ダイアログの現在のデータフォルダパス・状態・キャッシュサイズを再取得して表示する。
 */
export async function refreshCacheSettingsInfo() {
  const pathEl = document.getElementById('cache-folder-path');
  const sizeEl = document.getElementById('cache-folder-size');
  const badgeEl = document.getElementById('cache-folder-status-badge');
  const warningEl = document.getElementById('cache-folder-fallback-warning');
  const resetBtn = document.getElementById('cache-folder-reset-btn');

  let status = null;
  let info = null;

  try {
    const [s, i] = await Promise.all([
      window.veloceAPI && window.veloceAPI.getDataFolderStatus
        ? window.veloceAPI.getDataFolderStatus()
        : Promise.resolve(null),
      window.veloceAPI && window.veloceAPI.getCacheInfo
        ? window.veloceAPI.getCacheInfo()
        : Promise.resolve(null)
    ]);
    status = s;
    info = i;
  } catch (err) {
    console.error('Failed to refresh cache settings info:', err);
  }

  const effectivePath = (status && status.effective_path) || (info && info.path) || '-';
  if (pathEl) pathEl.textContent = effectivePath;

  const sizeBytes = info ? info.totalSizeBytes : null;
  if (sizeEl) sizeEl.textContent = `キャッシュサイズ: ${formatCacheSizeDisplay(sizeBytes)}`;

  const isCustom = Boolean(status && status.is_custom);
  const fellBack = Boolean(status && status.fell_back);

  if (badgeEl) badgeEl.classList.toggle('is-hidden', !isCustom);
  if (warningEl) warningEl.classList.toggle('is-hidden', !fellBack);
  if (resetBtn) resetBtn.classList.toggle('is-hidden', !isCustom);
}

/**
 * キャッシュ設定ダイアログを閉じる（移行処理実行中は閉じない）。
 */
export function closeCacheSettingsModal() {
  if (_cacheSettingsBusy) return;
  const modal = document.getElementById('cache-settings-modal');
  if (modal) {
    modal.classList.remove('show');
    modal.style.display = '';
  }
  _cacheSettingsPendingPath = null;
  const errorEl = document.getElementById('cache-folder-error');
  if (errorEl) {
    errorEl.textContent = '';
    errorEl.classList.add('is-hidden');
  }
  setCacheSettingsView('main');
}

/**
 * キャッシュ設定ダイアログ内のボタンイベントを初期化する（DOM要素単位で一度だけバインド）。
 * @param {HTMLElement} modal
 */
function ensureCacheSettingsModalBound(modal) {
  if (_cacheSettingsBoundModal === modal) return;
  _cacheSettingsBoundModal = modal;

  document.getElementById('cache-settings-close-btn')?.addEventListener('click', () => {
    closeCacheSettingsModal();
  });

  document.getElementById('cache-settings-footer-close-btn')?.addEventListener('click', () => {
    closeCacheSettingsModal();
  });

  document.getElementById('cache-dialog-open-btn')?.addEventListener('click', () => {
    if (_cacheSettingsCallbacks.onOpenCacheFolder) {
      _cacheSettingsCallbacks.onOpenCacheFolder();
    } else if (window.veloceAPI && window.veloceAPI.openCacheFolder) {
      window.veloceAPI.openCacheFolder();
    }
  });

  document.getElementById('cache-dialog-clear-btn')?.addEventListener('click', async () => {
    if (_cacheSettingsCallbacks.onClearCache) {
      await _cacheSettingsCallbacks.onClearCache();
      await refreshCacheSettingsInfo();
    }
  });

  document.getElementById('cache-dialog-audit-btn')?.addEventListener('click', async () => {
    if (_cacheSettingsCallbacks.onAuditCache) {
      await _cacheSettingsCallbacks.onAuditCache();
      await refreshCacheSettingsInfo();
    }
  });

  document.getElementById('cache-folder-change-btn')?.addEventListener('click', async () => {
    if (_cacheSettingsBusy || !window.veloceAPI || !window.veloceAPI.pickDataFolder) return;
    try {
      const picked = await window.veloceAPI.pickDataFolder();
      if (!picked) return;

      _cacheSettingsPendingPath = picked;
      const targetPathEl = document.getElementById('cache-folder-target-path');
      if (targetPathEl) targetPathEl.textContent = picked;

      const migrateRadio = document.getElementById('cache-migrate-radio');
      if (migrateRadio) migrateRadio.checked = true;

      const errorEl = document.getElementById('cache-folder-error');
      if (errorEl) {
        errorEl.textContent = '';
        errorEl.classList.add('is-hidden');
      }

      setCacheSettingsView('confirm');
    } catch (err) {
      console.error('Failed to pick data folder:', err);
      uiManager.showToast('フォルダ選択ダイアログを開けませんでした。', 3000, 'cache-settings', 'error');
    }
  });

  document.getElementById('cache-folder-back-btn')?.addEventListener('click', () => {
    if (_cacheSettingsBusy) return;
    _cacheSettingsPendingPath = null;
    const errorEl = document.getElementById('cache-folder-error');
    if (errorEl) {
      errorEl.textContent = '';
      errorEl.classList.add('is-hidden');
    }
    setCacheSettingsView('main');
  });

  document.getElementById('cache-folder-apply-btn')?.addEventListener('click', async () => {
    if (_cacheSettingsBusy || !_cacheSettingsPendingPath) return;
    if (!window.veloceAPI || !window.veloceAPI.setDataFolder) return;

    const migrateRadio = document.getElementById('cache-migrate-radio');
    const migrate = migrateRadio ? Boolean(migrateRadio.checked) : true;
    const applyBtn = document.getElementById('cache-folder-apply-btn');
    const backBtn = document.getElementById('cache-folder-back-btn');
    const closeBtn = document.getElementById('cache-settings-close-btn');
    const errorEl = document.getElementById('cache-folder-error');

    _cacheSettingsBusy = true;
    if (applyBtn) {
      applyBtn.disabled = true;
      applyBtn.textContent = migrate ? '移行中...' : '保存中...';
    }
    if (backBtn) backBtn.disabled = true;
    if (closeBtn) closeBtn.disabled = true;
    if (errorEl) {
      errorEl.textContent = '';
      errorEl.classList.add('is-hidden');
    }

    try {
      const res = await window.veloceAPI.setDataFolder(_cacheSettingsPendingPath, migrate);
      const restartMsgEl = document.getElementById('cache-folder-restart-message');
      if (restartMsgEl) {
        const destPath = (res && res.new_path) || _cacheSettingsPendingPath;
        const modeDesc = migrate ? '既存データの移行と検証が完了しました。' : '新規開始として保存先を設定しました。';
        restartMsgEl.textContent = `${modeDesc}\n新しい保存先（${destPath}）はアプリの再起動後に反映されます。\n再起動するまでは現在のフォルダで動作します。`;
      }
      _cacheSettingsPendingPath = null;
      setCacheSettingsView('restart');
    } catch (err) {
      if (errorEl) {
        errorEl.textContent = typeof err === 'string' ? err : (err && err.message ? err.message : String(err));
        errorEl.classList.remove('is-hidden');
      }
    } finally {
      _cacheSettingsBusy = false;
      if (applyBtn) {
        applyBtn.disabled = false;
        applyBtn.textContent = '変更を適用';
      }
      if (backBtn) backBtn.disabled = false;
      if (closeBtn) closeBtn.disabled = false;
    }
  });

  document.getElementById('cache-folder-reset-btn')?.addEventListener('click', async () => {
    if (_cacheSettingsBusy || !window.veloceAPI || !window.veloceAPI.resetDataFolder) return;
    const confirmed = await uiManager.showConfirm(
      'データフォルダを既定のフォルダに戻しますか？\n変更はアプリの再起動後に反映されます。\n（現在のカスタムフォルダ内のデータは削除されません）'
    );
    if (!confirmed) return;

    try {
      const res = await window.veloceAPI.resetDataFolder();
      const restartMsgEl = document.getElementById('cache-folder-restart-message');
      if (restartMsgEl) {
        const destPath = (res && res.new_path) ? `（${res.new_path}）` : '';
        restartMsgEl.textContent = `既定のデータフォルダ${destPath}へ戻す設定を保存しました。\n変更はアプリの再起動後に反映されます。\n（カスタムフォルダ側のデータはそのまま残ります）`;
      }
      setCacheSettingsView('restart');
    } catch (err) {
      console.error('Failed to reset data folder:', err);
      uiManager.showToast('既定のフォルダへの復元に失敗しました。', 3000, 'cache-settings', 'error');
    }
  });

  document.getElementById('cache-folder-restart-now-btn')?.addEventListener('click', async () => {
    if (window.veloceAPI && window.veloceAPI.restartApp) {
      try {
        await window.veloceAPI.restartApp();
      } catch (err) {
        console.error('Failed to restart app:', err);
        uiManager.showToast('アプリの再起動に失敗しました。手動で再起動してください。', 4000, 'cache-settings', 'error');
      }
    }
  });

  document.getElementById('cache-folder-restart-later-btn')?.addEventListener('click', () => {
    closeCacheSettingsModal();
  });
}

/**
 * キャッシュ設定ダイアログを開き、現在のデータフォルダ状態とキャッシュサイズを読み込む。
 * @param {{ onOpenCacheFolder?: () => void, onClearCache?: () => Promise<void>, onAuditCache?: () => Promise<void> }} [callbacks={}]
 */
export async function openCacheSettingsModal(callbacks = {}) {
  const modal = document.getElementById('cache-settings-modal');
  if (!modal) return;

  _cacheSettingsCallbacks = callbacks || {};
  _cacheSettingsPendingPath = null;
  _cacheSettingsBusy = false;

  ensureCacheSettingsModalBound(modal);
  setCacheSettingsView('main');
  modal.classList.add('show');

  await refreshCacheSettingsInfo();
}

let _sendToBoundModal = null;
let _sendToApps = [];
let _sendToEditingId = null;

/**
 * 送るアプリ用のユニークな識別子を生成する。
 * @returns {string}
 */
function generateSendToAppId() {
  return `sendto_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 送るアプリ登録ダイアログのエラーメッセージ表示を更新する。
 * @param {string} message - 表示するエラー文字列（空文字で非表示）
 */
function setSendToFormError(message) {
  const errorEl = document.getElementById('send-to-form-error');
  if (!errorEl) return;
  if (message) {
    errorEl.textContent = message;
    errorEl.classList.remove('is-hidden');
  } else {
    errorEl.textContent = '';
    errorEl.classList.add('is-hidden');
  }
}

/**
 * 送るアプリ登録ダイアログの編集フォームを新規追加状態または選択アプリ状態に同期する。
 * @param {Object|null} app - 編集対象アプリ（新規追加モードの場合は null）
 */
function populateSendToForm(app) {
  const headingEl = document.getElementById('send-to-form-heading');
  const nameInput = document.getElementById('send-to-name-input');
  const pathInput = document.getElementById('send-to-path-input');
  const argsInput = document.getElementById('send-to-args-input');
  const batchRadio = document.getElementById('send-to-mode-batch');
  const eachRadio = document.getElementById('send-to-mode-each');
  const submitBtn = document.getElementById('send-to-submit-btn');

  if (app) {
    _sendToEditingId = app.id;
    if (headingEl) headingEl.textContent = 'アプリを編集';
    if (nameInput) nameInput.value = app.name || '';
    if (pathInput) pathInput.value = app.path || '';
    if (argsInput) argsInput.value = app.args || '';
    if (batchRadio) batchRadio.checked = app.multiMode !== 'each';
    if (eachRadio) eachRadio.checked = app.multiMode === 'each';
    if (submitBtn) submitBtn.textContent = '保存';
  } else {
    _sendToEditingId = null;
    if (headingEl) headingEl.textContent = '新規アプリを追加';
    if (nameInput) nameInput.value = '';
    if (pathInput) pathInput.value = '';
    if (argsInput) argsInput.value = '';
    if (batchRadio) batchRadio.checked = true;
    if (eachRadio) eachRadio.checked = false;
    if (submitBtn) submitBtn.textContent = '追加';
  }

  setSendToFormError('');
}

/**
 * 登録済み送るアプリ一覧を設定ストアへ即時永続化する。
 */
function persistSendToApps() {
  setSetting(SEND_TO_APPS_SETTING_KEY, JSON.stringify(_sendToApps));
}

/**
 * 登録済み送るアプリ一覧をダイアログ内のリスト領域へ描画する。
 * XSS 防止のためアプリ名・パスはすべて textContent で描画する。
 */
function renderSendToAppsList() {
  const listEl = document.getElementById('send-to-apps-list');
  if (!listEl) return;

  if (_sendToApps.length === 0) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'send-to-empty';
    emptyEl.textContent = '登録されたアプリはありません';
    listEl.replaceChildren(emptyEl);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (let i = 0; i < _sendToApps.length; i++) {
    const app = _sendToApps[i];
    const row = document.createElement('div');
    row.className = 'send-to-app-row';
    if (app.id === _sendToEditingId) {
      row.classList.add('active');
    }
    row.dataset.appId = app.id;

    const info = document.createElement('div');
    info.className = 'send-to-app-info';

    const nameEl = document.createElement('div');
    nameEl.className = 'send-to-app-name';
    nameEl.textContent = app.name;

    const pathEl = document.createElement('div');
    pathEl.className = 'send-to-app-path';
    pathEl.textContent = app.path;

    info.appendChild(nameEl);
    info.appendChild(pathEl);

    const actions = document.createElement('div');
    actions.className = 'send-to-app-actions';

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'dialog-btn danger send-to-delete-btn';
    deleteBtn.textContent = '削除';
    deleteBtn.dataset.deleteAppId = app.id;

    actions.appendChild(deleteBtn);
    row.appendChild(info);
    row.appendChild(actions);
    fragment.appendChild(row);
  }

  listEl.replaceChildren(fragment);
}

/**
 * 送るアプリ登録ダイアログを閉じ、フォームと編集状態をリセットする。
 */
export function closeSendToAppsModal() {
  const modal = document.getElementById('send-to-apps-modal');
  if (modal) {
    modal.classList.remove('show');
    modal.style.display = '';
  }
  populateSendToForm(null);
}

/**
 * 送るアプリ登録ダイアログ内のイベントハンドラを DOM 要素単位で1度だけ初期化する。
 * @param {HTMLElement} modal
 */
function ensureSendToAppsModalBound(modal) {
  if (_sendToBoundModal === modal) return;
  _sendToBoundModal = modal;

  document.getElementById('send-to-modal-close-btn')?.addEventListener('click', () => {
    closeSendToAppsModal();
  });

  document.getElementById('send-to-new-btn')?.addEventListener('click', () => {
    populateSendToForm(null);
    renderSendToAppsList();
    document.getElementById('send-to-name-input')?.focus();
  });

  // 一覧のイベント委譲（行選択で編集、削除ボタンで即時削除）
  document.getElementById('send-to-apps-list')?.addEventListener('click', (e) => {
    const deleteBtn = e.target.closest('.send-to-delete-btn');
    if (deleteBtn) {
      e.stopPropagation();
      const targetId = deleteBtn.dataset.deleteAppId;
      _sendToApps = _sendToApps.filter((a) => a.id !== targetId);
      if (_sendToEditingId === targetId) {
        populateSendToForm(null);
      }
      persistSendToApps();
      renderSendToAppsList();
      return;
    }

    const row = e.target.closest('.send-to-app-row');
    if (row) {
      const targetId = row.dataset.appId;
      const app = _sendToApps.find((a) => a.id === targetId);
      if (app) {
        populateSendToForm(app);
        renderSendToAppsList();
      }
    }
  });

  // 実行ファイル選択ボタン（.exe フィルタ）
  document.getElementById('send-to-browse-btn')?.addEventListener('click', async () => {
    try {
      let picked = null;
      if (window.veloceAPI && typeof window.veloceAPI.openExecutableDialog === 'function') {
        picked = await window.veloceAPI.openExecutableDialog();
      } else if (window.__TAURI__ && window.__TAURI__.dialog && typeof window.__TAURI__.dialog.open === 'function') {
        const res = await window.__TAURI__.dialog.open({
          multiple: false,
          filters: [{ name: '実行ファイル', extensions: ['exe'] }]
        });
        picked = res ? String(res) : null;
      }

      if (picked) {
        const pathInput = document.getElementById('send-to-path-input');
        const nameInput = document.getElementById('send-to-name-input');
        if (pathInput) pathInput.value = picked;
        if (nameInput && nameInput.value.trim() === '') {
          const base = picked.split(/[/\\]/).pop() || '';
          nameInput.value = base.replace(/\.exe$/i, '');
        }
        setSendToFormError('');
      }
    } catch (err) {
      console.error('Failed to open executable dialog:', err);
      uiManager.showToast('ファイル選択ダイアログを開けませんでした。', 3000, 'send-to-dialog', 'error');
    }
  });

  // 追加／保存ボタン
  let isSubmittingSendTo = false;
  document.getElementById('send-to-submit-btn')?.addEventListener('click', async () => {
    if (isSubmittingSendTo) return;
    const nameInput = document.getElementById('send-to-name-input');
    const pathInput = document.getElementById('send-to-path-input');
    const argsInput = document.getElementById('send-to-args-input');
    const eachRadio = document.getElementById('send-to-mode-each');

    const name = nameInput ? nameInput.value.trim() : '';
    const appPath = pathInput ? pathInput.value.trim() : '';
    const args = argsInput ? argsInput.value : '';
    const multiMode = eachRadio && eachRadio.checked ? 'each' : 'batch';

    if (!name && !appPath) {
      setSendToFormError('名前とプログラムのパスを入力してください。');
      return;
    }
    if (!name) {
      setSendToFormError('名前を入力してください。');
      return;
    }
    if (!appPath) {
      setSendToFormError('プログラムのパスを入力してください。');
      return;
    }

    setSendToFormError('');

    const hasPathTypeApi = Boolean(
      typeof window !== 'undefined' && window.veloceAPI && typeof window.veloceAPI.getPathType === 'function'
    );
    if (hasPathTypeApi) {
      isSubmittingSendTo = true;
      try {
        const result = await confirmOrBlockPathSave(appPath, 'file');
        if (!result.allowed) {
          return;
        }
      } finally {
        isSubmittingSendTo = false;
      }
    }

    if (_sendToEditingId) {
      const idx = _sendToApps.findIndex((a) => a.id === _sendToEditingId);
      if (idx >= 0) {
        _sendToApps[idx] = {
          id: _sendToEditingId,
          name,
          path: appPath,
          args,
          multiMode
        };
      } else {
        _sendToApps.push({
          id: generateSendToAppId(),
          name,
          path: appPath,
          args,
          multiMode
        });
      }
    } else {
      _sendToApps.push({
        id: generateSendToAppId(),
        name,
        path: appPath,
        args,
        multiMode
      });
    }

    persistSendToApps();
    populateSendToForm(null);
    renderSendToAppsList();
  });

  // キャンセルボタン（編集中は新規モードへ戻し、新規時はダイアログを閉じる）
  document.getElementById('send-to-cancel-btn')?.addEventListener('click', () => {
    if (_sendToEditingId) {
      populateSendToForm(null);
      renderSendToAppsList();
    } else {
      closeSendToAppsModal();
    }
  });
}

/**
 * 「送るアプリの登録」独立ダイアログを開き、設定ストアから登録一覧を読み込んで表示する。
 */
export function openSendToAppsModal() {
  const modal = document.getElementById('send-to-apps-modal');
  if (!modal) return;

  _sendToApps = parseSendToApps(getSetting(SEND_TO_APPS_SETTING_KEY, '[]'));
  ensureSendToAppsModalBound(modal);
  populateSendToForm(null);
  renderSendToAppsList();
  modal.classList.add('show');
}

/**
 * Escapeキー押下時に開いている各種モーダルを安全に閉じる。
 *
 * @param {KeyboardEvent} [e] - キーボードイベント（提供された場合は preventDefault を実行）
 * @returns {boolean} モーダルが閉じられた場合は true、開いているモーダルがなければ false
 */
export function handleModalEscapeKey(e = null) {
  // 確認ダイアログ（showAppDialog が動的生成する id なしオーバーレイ）が開いている間は
  // ダイアログ自身の Escape ハンドラに委ね、背後のモーダルを閉じない
  if (document.querySelector('.dialog-overlay.show:not([id])')) {
    return false;
  }
  const sendToModal = document.getElementById('send-to-apps-modal');
  if (sendToModal && sendToModal.classList.contains('show')) {
    if (e) e.preventDefault();
    closeSendToAppsModal();
    return true;
  }
  const cacheModal = document.getElementById('cache-settings-modal');
  if (cacheModal && cacheModal.classList.contains('show')) {
    if (e) e.preventDefault();
    closeCacheSettingsModal();
    return true;
  }
  const diffModal = document.getElementById('diff-modal');
  if (diffModal && diffModal.classList.contains('show')) {
    if (e) e.preventDefault();
    diffModal.classList.remove('show');
    return true;
  }
  const favModal = document.getElementById('edit-favorite-modal');
  if (favModal && favModal.classList.contains('show')) {
    if (e) e.preventDefault();
    favModal.classList.remove('show');
    return true;
  }
  const sfModal = document.getElementById('edit-smart-folder-modal');
  if (sfModal && sfModal.classList.contains('show')) {
    if (e) e.preventDefault();
    sfModal.classList.remove('show');
    return true;
  }
  return false;
}
