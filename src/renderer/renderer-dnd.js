// ============================================================================
// Veloce - Drag and Drop Management Module (renderer-dnd.js)
// ============================================================================
// 本モジュールは、ファイル・サムネイルおよびディレクトリツリー、お気に入りバーの
// ドラッグ＆ドロップ（DnD）操作を一括管理する。
//
// 主な責務:
// 1. ドラッグツールチップ（件数、移動/コピー先フォルダ表示）の生成および追従制御
// 2. ドラッグイベント（DataTransfer）からのパス解決（内部選択、外部ドロップ、JSON等）
// 3. サムネイル・リストアイテムのドラッグ開始ハンドリング
// 4. フォルダツリーへのドラッグオーバー／ドロップによるファイル移動・コピー実行とアンドゥ連携
// 5. お気に入りバーへのフォルダドロップ（追加）およびドラッグ並び替え
// ============================================================================

import { appState, dndState, fileOpsState } from './renderer-state.js';
import { UIManager, uiManager } from './renderer-ui.js';
import { setSetting } from '../common/settings-store.js';

export { dndState };

/**
 * 現在アプリ内でアイテムがドラッグ中であるかを取得します。
 * @returns {boolean}
 */
export function isAppDragging() {
  return dndState.isAppDragging;
}

let dragTooltip = null;
let dragTooltipText = null;
let emptyDragImage = null;
let draggedFavoriteId = null;
let globalDndRefreshCallback = null;
let globalDndHandlersInitialized = false;
let postDragClickListenersInitialized = false;
let postDragClickSuppressUntil = 0;
let lastDroppedNativeDrag = null;
let lastSentExternalHoverMode = 'none';

const POST_DRAG_CLICK_SUPPRESS_MS = 250;
const NATIVE_DROP_HANDOFF_MS = 300;
const DRAG_PREVIEW_FALLBACK_RIGHT_OFFSET = 136;

/**
 * ネイティブドラッグ中のフォルダツリーホバー種別（'same_drive' | 'diff_drive' | 'none'）を
 * 前回値から変化したときだけ Rust 側の GiveFeedback 判定へ差分通知する。
 * @param {'none'|'same_drive'|'diff_drive'} mode
 */
function syncExternalDragHoverMode(mode) {
  const next = mode === 'same_drive' || mode === 'diff_drive' ? mode : 'none';
  if (next === lastSentExternalHoverMode) return;
  lastSentExternalHoverMode = next;
  if (window.veloceAPI && typeof window.veloceAPI.setExternalDragHoverMode === 'function') {
    Promise.resolve(window.veloceAPI.setExternalDragHoverMode(next)).catch(() => {});
  }
}

/**
 * ネイティブドラッグ完了直後に WebView2 から遅れて発火するゴースト click を
 * 1 回だけ抑止するためのウィンドウをセットする。
 * ユーザーが新たに mousedown した時点で即解除されるため、通常のクリック・ダブルクリックは妨げない。
 */
function armPostDragClickSuppression() {
  postDragClickSuppressUntil = Date.now() + POST_DRAG_CLICK_SUPPRESS_MS;
}

/**
 * ドラッグ終了直後の 1 回限りの誤クリック抑止リスナーを一度だけ登録する。
 */
function ensurePostDragClickSuppressor() {
  if (postDragClickListenersInitialized || typeof window === 'undefined') return;
  postDragClickListenersInitialized = true;

  // 新たなポインタ押下が始まったら抑止を即解除し、直後の意図的なクリック／ダブルクリックを阻害しない
  window.addEventListener('mousedown', () => {
    postDragClickSuppressUntil = 0;
  }, true);

  window.addEventListener('click', (e) => {
    if (postDragClickSuppressUntil <= 0) return;
    const shouldSuppress = Date.now() <= postDragClickSuppressUntil;
    postDragClickSuppressUntil = 0;
    if (shouldSuppress) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
}

/**
 * ドラッグ状態（ツールチップ・パス・フラグ）を冪等にリセットし、
 * 保留中のファイル一覧更新（pendingRefresh）があれば 1 回だけ実行する。
 * `expectedSessionId` が指定された場合は現在のドラッグ世代と一致するときのみリセットし、
 * 先行ドラッグの遅延完了通知が後続ドラッグの状態を破壊する競合を防止する。
 * @param {Function|null} [refreshFileList=null]
 * @param {number|null} [expectedSessionId=null]
 */
export async function resetDragState(refreshFileList = null, expectedSessionId = null) {
  if (expectedSessionId !== null && dndState.dragSessionId !== expectedSessionId) {
    return;
  }

  hideDragTooltip();
  syncExternalDragHoverMode('none');
  dndState.paths = [];
  dndState.indices = [];
  dndState.cachedRoot = null;
  dndState.isAppDragging = false;
  dndState.isExternalDragging = false;

  if (dndState.pendingRefresh) {
    dndState.pendingRefresh = false;
    const refreshFn = refreshFileList || globalDndRefreshCallback;
    if (typeof refreshFn === 'function') {
      await refreshFn();
    }
  }
}

/**
 * 透明なドラッグプレビュー画像とドラッグツールチップDOMを初期化する。
 */
export function initDragTooltip() {
  if (emptyDragImage) {
    if (dragTooltip && !dragTooltip.isConnected && document.body) {
      document.body.appendChild(dragTooltip);
    }
    return;
  }

  emptyDragImage = new Image();
  emptyDragImage.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

  dragTooltip = document.createElement('div');
  dragTooltip.id = 'drag-tooltip';
  dragTooltip.className = 'custom-tooltip';
  dragTooltip.style.pointerEvents = 'none'; // マウスイベントを吸収してドロップを妨害しない

  const dragTooltipInner = document.createElement('span');
  dragTooltipInner.className = 'drag-tooltip-inner';
  const dragTooltipIcon = document.createElement('span');
  dragTooltipIcon.className = 'drag-tooltip-icon';
  dragTooltipIcon.innerHTML = UIManager.ICONS.COPY;

  dragTooltipText = document.createElement('span');
  dragTooltipInner.appendChild(dragTooltipIcon);
  dragTooltipInner.appendChild(dragTooltipText);
  dragTooltip.appendChild(dragTooltipInner);
  document.body.appendChild(dragTooltip);
}

/**
 * ドラッグツールチップのテキストと座標を更新する。
 * Reflowを抑制するため、テキストが変化した場合のみ textContent への書き込みを行う。
 *
 * @param {string} text - 表示テキスト
 * @param {number} x - マウスX座標
 * @param {number} y - マウスY座標
 */
export function updateDragTooltip(text, x, y) {
  if (!dragTooltip || !dragTooltip.isConnected) initDragTooltip();
  if (dragTooltipText.textContent !== text) {
    dragTooltipText.textContent = text;
  }
  if (!dragTooltip.classList.contains('show')) {
    dragTooltip.classList.add('show');
  }

  // ネイティブ OLE ドラッグ時は OS のドラッグ画像（ptOffset=(0,0)、カーソル右下最大128x128）が
  // Veloce ウィンドウより手前に描画されるため、ツールチップをカーソルの上側へ配置して重なりを避ける。
  if (dndState && dndState.isExternalDragging) {
    const tooltipHeight = dragTooltip.offsetHeight || 28;
    const topAbove = y - tooltipHeight - 10;
    if (topAbove >= 4) {
      dragTooltip.style.left = (x + 10) + 'px';
      dragTooltip.style.top = topAbove + 'px';
    } else {
      dragTooltip.style.left = (x + DRAG_PREVIEW_FALLBACK_RIGHT_OFFSET) + 'px';
      dragTooltip.style.top = Math.max(4, y) + 'px';
    }
  } else {
    dragTooltip.style.left = (x + 15) + 'px';
    dragTooltip.style.top = (y + 15) + 'px';
  }
}

/**
 * ドラッグツールチップを非表示にする。
 */
export function hideDragTooltip() {
  if (dragTooltip) {
    dragTooltip.classList.remove('show');
  }
}

/**
 * ドラッグイベントの DataTransfer からファイルパス一覧を非同期に解決・取得する。
 *
 * @param {DragEvent} e - ドラッグイベントオブジェクト
 * @returns {Promise<string[]>} 抽出されたパスの配列
 */
export async function getPathsFromDragEventAsync(e) {
  if (dndState.paths && dndState.paths.length > 0) {
    return [...dndState.paths];
  }

  // ネイティブ OLE ドラッグ中は DataTransfer に独自 MIME が乗らないため、
  // 内部保持している選択インデックスから全選択分のパスを解決する。
  const stateIndices = (dndState.indices && dndState.indices.length > 0)
    ? [...dndState.indices]
    : null;
  if (stateIndices && window.veloceAPI && window.veloceAPI.getFilesByIndices) {
    try {
      const files = await window.veloceAPI.getFilesByIndices(stateIndices);
      if (files && files.length > 0) return files.map(f => f.path);
    } catch (err) { }
  }

  const dt = e && e.dataTransfer ? e.dataTransfer : null;
  const indicesStr = dt && typeof dt.getData === 'function' ? dt.getData('application/json-indices') : '';
  if (indicesStr) {
    try {
      const indices = JSON.parse(indicesStr);
      if (indices && indices.length > 0 && window.veloceAPI && window.veloceAPI.getFilesByIndices) {
        const files = await window.veloceAPI.getFilesByIndices(indices);
        if (files) return files.map(f => f.path);
      }
    } catch (err) { }
  }

  const paths = [];
  const folderDataStr = dt && typeof dt.getData === 'function' ? dt.getData('application/json-folder') : '';
  if (folderDataStr) {
    try {
      const folderData = JSON.parse(folderDataStr);
      if (folderData && folderData.path) return [folderData.path];
    } catch (err) { }
  }

  const jsonData = dt && typeof dt.getData === 'function' ? dt.getData('application/json') : '';
  if (jsonData) {
    try {
      const parsed = JSON.parse(jsonData);
      if (Array.isArray(parsed)) return parsed;
    } catch (err) { }
  }

  const sourcePath = dt && typeof dt.getData === 'function' ? dt.getData('text/plain') : '';
  if (sourcePath) {
    let cleanPath = decodeURIComponent(sourcePath).trim();
    cleanPath = cleanPath.replace(/^file:(?:\/|\\)*/i, '');
    if (!cleanPath.match(/^[A-Za-z]:/)) cleanPath = '/' + cleanPath;
    paths.push(cleanPath);
    return paths;
  }

  // ネイティブドラッグの IPC 完了通知が WebView2 の drop イベントより数ミリ秒早く到着した場合のハンドオフ
  if (lastDroppedNativeDrag) {
    const handoff = lastDroppedNativeDrag;
    lastDroppedNativeDrag = null;
    if (
      Date.now() <= handoff.expiresAt &&
      handoff.indices.length > 0 &&
      window.veloceAPI &&
      window.veloceAPI.getFilesByIndices
    ) {
      try {
        const files = await window.veloceAPI.getFilesByIndices(handoff.indices);
        if (files && files.length > 0) return files.map(f => f.path);
      } catch (err) { }
    }
  }

  return paths;
}

/**
 * サムネイルまたはリスト行のドラッグ開始（dragstart）を処理する。
 * HTML5 ドラッグを抑止して Windows ネイティブ OLE ドラッグ（startExternalDrag）を開始し、
 * 外部アプリへのファイルドロップと Veloce 内フォルダツリーへの移動／コピーを両立させる。
 *
 * @param {DragEvent} e - dragstartイベント
 * @param {boolean} isGrid - グリッド表示かリスト表示か
 * @param {Object} callbacks - コールバック群 ({ updateSelectionUI, showNotification })
 * @returns {Promise<{status: string, count: number}|void>}
 */
export function handleItemDragStart(e, isGrid, callbacks = {}) {
  const { updateSelectionUI = null, showNotification = null } = callbacks;
  const item = e.target.closest(isGrid ? '.thumbnail-item' : 'tr');
  if (!item || !item.dataset.index) return;
  const index = parseInt(item.dataset.index, 10);

  if (!appState.selection.has(index)) {
    appState.selection.clear();
    appState.selection.add(index);
    appState.selectedIndex = index;
    if (updateSelectionUI) {
      updateSelectionUI();
    } else if (uiManager && uiManager.updateSelectionUI) {
      uiManager.updateSelectionUI();
    }
  }

  if (typeof e.preventDefault === 'function') {
    e.preventDefault();
  }

  ensurePostDragClickSuppressor();

  const selectedIndices = Array.from(appState.selection);
  const getRoot = p => p.match(/^[A-Za-z]:/) ? p.match(/^[A-Za-z]:/)[0].toLowerCase() : '/';
  const cachedRoot = getRoot(item.dataset.filepath || '');
  const sessionId = ++dndState.dragSessionId;

  // dndState.paths には掴んだ1件のみを入れず空のまま保持し、選択分全体は indices から解決させる
  lastDroppedNativeDrag = null;
  lastSentExternalHoverMode = 'none';
  dndState.paths = [];
  dndState.indices = selectedIndices;
  dndState.cachedRoot = cachedRoot;
  dndState.isAppDragging = true;
  dndState.isExternalDragging = true;

  const count = selectedIndices.length;
  const text = count > 1 ? `${count} 個のアイテム` : '1 個のアイテム';
  updateDragTooltip(text, e.clientX, e.clientY);

  const notifyError = (err) => {
    const msg = typeof err === 'string' && err
      ? err
      : (err && err.message ? err.message : '外部ドラッグの開始に失敗しました');
    if (typeof showNotification === 'function') {
      showNotification(msg, 'error');
    } else if (uiManager && typeof uiManager.showToast === 'function') {
      uiManager.showToast(msg, 3000, 'external-drag', 'error');
    }
  };

  if (!window.veloceAPI || typeof window.veloceAPI.startExternalDrag !== 'function') {
    notifyError('外部ドラッグ機能が利用できません');
    return resetDragState(null, sessionId);
  }

  let dragPromise;
  try {
    dragPromise = Promise.resolve(window.veloceAPI.startExternalDrag(selectedIndices, index));
  } catch (syncErr) {
    dragPromise = Promise.reject(syncErr);
  }

  return dragPromise
    .then(async (result) => {
      armPostDragClickSuppression();
      if (dndState.dragSessionId !== sessionId) {
        return result;
      }
      if (result && result.status === 'dropped') {
        lastDroppedNativeDrag = {
          sessionId,
          indices: [...selectedIndices],
          cachedRoot,
          expiresAt: Date.now() + NATIVE_DROP_HANDOFF_MS
        };
      }
      await resetDragState(null, sessionId);
      return result;
    })
    .catch(async (err) => {
      armPostDragClickSuppression();
      if (dndState.dragSessionId === sessionId) {
        await resetDragState(null, sessionId);
      }
      notifyError(err);
    });
}

/**
 * ウィンドウ全体のドラッグオーバーおよびドラッグ終了（dragend）イベントを初期化する。
 *
 * @param {Object} callbacks - コールバック群 ({ refreshFileList })
 */
export function initGlobalDndHandlers(callbacks = {}) {
  const { refreshFileList = null } = callbacks;
  globalDndRefreshCallback = refreshFileList || null;

  if (globalDndHandlersInitialized) return;
  globalDndHandlersInitialized = true;
  ensurePostDragClickSuppressor();

  document.addEventListener('dragover', (e) => {
    // フォルダツリー・お気に入りバー・タブ等の有効ドロップ先以外では、WebView2 既定の
    // ファイルドロップ処理（関連付けアプリ起動やページ遷移）を抑止しドロップ不可とする
    if (!e.defaultPrevented) {
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'none';
      }
    }

    if (dndState && dndState.isAppDragging) {
      const count = (dndState.indices && dndState.indices.length > 0)
        ? dndState.indices.length
        : (dndState.paths ? dndState.paths.length : 0);
      let text = count > 1 ? `${count} 個のアイテム` : '1 個のアイテム';

      const itemDiv = e.target.closest('#dir-tree .tree-item');
      if (itemDiv && itemDiv.dataset.path) {
        let actionStr = 'コピー';
        if (count > 0) {
          if (e.ctrlKey) {
            actionStr = 'コピー';
          } else if (e.shiftKey) {
            actionStr = '移動';
          } else {
            const getRoot = p => p.match(/^[A-Za-z]:/) ? p.match(/^[A-Za-z]:/)[0].toLowerCase() : '/';
            const cachedRoot = dndState.cachedRoot || (dndState.paths && dndState.paths.length > 0 ? getRoot(dndState.paths[0]) : null);
            actionStr = cachedRoot === getRoot(itemDiv.dataset.path) ? '移動' : 'コピー';
          }
        }
        const isRoot = itemDiv.dataset.isRoot === 'true';
        const folderName = isRoot ? itemDiv.dataset.path : itemDiv.dataset.name;

        text = count > 1 ? `${count}個のアイテムを「${folderName}」へ${actionStr}` : `「${folderName}」へ${actionStr}`;
      } else if (dndState.isExternalDragging) {
        syncExternalDragHoverMode('none');
      }

      updateDragTooltip(text, e.clientX, e.clientY);
    }
  });

  // 有効なドロップ先以外へファイルがドロップされた場合の WebView2 既定動作（関連付けアプリ起動等）を抑止する
  document.addEventListener('drop', (e) => {
    if (!e.defaultPrevented) {
      e.preventDefault();
    }
  });

  // ウィンドウ外へカーソルが出た際はツールチップ表示のみ隠す（状態は保持し、再入場時の内部ドロップ判定を維持）
  document.addEventListener('dragleave', (e) => {
    if (dndState && dndState.isAppDragging && e.relatedTarget === null) {
      hideDragTooltip();
      if (dndState.isExternalDragging) {
        syncExternalDragHoverMode('none');
      }
    }
  });

  document.addEventListener('dragend', async () => {
    // ネイティブドラッグのライフサイクルは startExternalDrag の完了通知とセッション世代で管理する
    if (dndState && dndState.isExternalDragging) return;
    await resetDragState();
  });

  // WebView2 / Chromium で HTML5 ドラッグ元要素のデタッチやウィンドウ外終了により dragend が届かない場合のフェイルセーフ。
  // ネイティブ OLE ドラッグ中は外部ウィンドウへ出た際の blur で状態を破棄しない。
  window.addEventListener('blur', async () => {
    if (dndState && dndState.isAppDragging && !dndState.isExternalDragging) {
      await resetDragState();
    }
  });

  // ネイティブ OLE ドラッグ中の Escape キャンセルは OLE 側（IDropSource::QueryContinueDrag）へ委ねる
  document.addEventListener('keydown', async (e) => {
    if (e.key === 'Escape' && dndState && dndState.isAppDragging && !dndState.isExternalDragging) {
      await resetDragState();
    }
  });
}

/**
 * フォルダツリー要素へのドラッグ＆ドロップイベントリスナーを登録する。
 *
 * @param {HTMLElement} dirTreeElement - ディレクトリツリーコンテナ
 * @param {Object} callbacks - コールバック群 ({ refreshFileList, showNotification })
 */
export function initDirTreeDnd(dirTreeElement, callbacks = {}) {
  if (!dirTreeElement) return;
  const { refreshFileList = null, showNotification = null } = callbacks;

  dirTreeElement.addEventListener('dragstart', (e) => {
    const itemDiv = e.target.closest('.tree-item');
    if (!itemDiv || itemDiv.dataset.isRoot === 'true') {
      e.preventDefault();
      return;
    }

    const folderData = {
      path: itemDiv.dataset.path,
      name: itemDiv.dataset.name,
      isRoot: false
    };
    e.dataTransfer.setData('application/json-folder', JSON.stringify(folderData));
    e.dataTransfer.effectAllowed = 'copyMove';

    const getRoot = p => p.match(/^[A-Za-z]:/) ? p.match(/^[A-Za-z]:/)[0].toLowerCase() : '/';
    ++dndState.dragSessionId;
    lastDroppedNativeDrag = null;
    dndState.indices = [];
    dndState.paths = [itemDiv.dataset.path];
    dndState.cachedRoot = getRoot(itemDiv.dataset.path);
    dndState.isAppDragging = true;
    dndState.isExternalDragging = false;
  });

  dirTreeElement.addEventListener('dragenter', (e) => {
    if (draggedFavoriteId) return;
    const itemDiv = e.target.closest('.tree-item');
    if (!itemDiv) return;
    e.preventDefault();
    itemDiv.classList.add('drop-target');
    if (dndState.isExternalDragging && itemDiv.dataset.path) {
      const getRoot = p => p.match(/^[A-Za-z]:/) ? p.match(/^[A-Za-z]:/)[0].toLowerCase() : '/';
      const cachedRoot = dndState.cachedRoot || (dndState.paths && dndState.paths.length > 0 ? getRoot(dndState.paths[0]) : null);
      const isSameDrive = cachedRoot === getRoot(itemDiv.dataset.path);
      syncExternalDragHoverMode(isSameDrive ? 'same_drive' : 'diff_drive');
    }
  });

  dirTreeElement.addEventListener('dragover', (e) => {
    if (draggedFavoriteId) return;
    const itemDiv = e.target.closest('.tree-item');
    if (!itemDiv) return;
    e.preventDefault();

    let actionStr = 'コピー';
    const hasItems = (dndState.indices && dndState.indices.length > 0) || (dndState.paths && dndState.paths.length > 0);
    const getRoot = p => p.match(/^[A-Za-z]:/) ? p.match(/^[A-Za-z]:/)[0].toLowerCase() : '/';
    const cachedRoot = dndState.cachedRoot || (dndState.paths && dndState.paths.length > 0 ? getRoot(dndState.paths[0]) : null);
    const isSameDrive = !!(itemDiv.dataset.path && cachedRoot === getRoot(itemDiv.dataset.path));
    if (hasItems) {
      if (e.ctrlKey) {
        actionStr = 'コピー';
      } else if (e.shiftKey) {
        actionStr = '移動';
      } else {
        actionStr = isSameDrive ? '移動' : 'コピー';
      }
    }
    if (dndState.isExternalDragging) {
      syncExternalDragHoverMode(isSameDrive ? 'same_drive' : 'diff_drive');
    }
    // ネイティブ OLE ドラッグは DROPEFFECT_COPY のみ許可されるため、Chromium / WebView2 が
    // dropEffect = 'move' を非互換としてドロップ拒否する挙動を避け 'copy' を返す。
    // 実際の移動／コピー実行判定は drop ハンドラ内の修飾キーおよびドライブ比較で行い、
    // カーソル表示は Rust 側 IDropSource::GiveFeedback で同期的に出し分ける。
    e.dataTransfer.dropEffect = dndState.isExternalDragging
      ? 'copy'
      : (actionStr === '移動' ? 'move' : 'copy');
  });

  dirTreeElement.addEventListener('dragleave', (e) => {
    if (draggedFavoriteId) return;
    const itemDiv = e.target.closest('.tree-item');
    if (!itemDiv) return;
    if (!itemDiv.contains(e.relatedTarget)) {
      itemDiv.classList.remove('drop-target');
      const nextTreeItem = e.relatedTarget && typeof e.relatedTarget.closest === 'function'
        ? e.relatedTarget.closest('#dir-tree .tree-item')
        : null;
      if (dndState.isExternalDragging && !nextTreeItem) {
        syncExternalDragHoverMode('none');
      }
    }
  });

  dirTreeElement.addEventListener('drop', async (e) => {
    if (draggedFavoriteId) return;
    const itemDiv = e.target.closest('.tree-item');
    if (!itemDiv) return;
    e.preventDefault();
    itemDiv.classList.remove('drop-target');
    hideDragTooltip();
    syncExternalDragHoverMode('none');

    const dropSessionId = dndState.dragSessionId;
    const paths = await getPathsFromDragEventAsync(e);
    lastDroppedNativeDrag = null;
    if (paths.length > 0 && window.veloceAPI && window.veloceAPI.moveOrCopyFile) {
      let actionStr = 'コピー';
      let intent = 'auto';
      if (paths.length > 0) {
        if (e.ctrlKey) {
          actionStr = 'コピー';
          intent = 'copy';
        } else if (e.shiftKey) {
          actionStr = '移動';
          intent = 'move';
        } else {
          const getRoot = p => p.match(/^[A-Za-z]:/) ? p.match(/^[A-Za-z]:/)[0].toLowerCase() : '/';
          actionStr = getRoot(paths[0]) === getRoot(itemDiv.dataset.path) ? '移動' : 'コピー';
        }
      }

      setTimeout(async () => {
        try {
          let targetPaths = paths;
          let skipCount = 0;

          if (window.veloceAPI.checkConflicts && uiManager.showConflictDialog) {
            try {
              const conflicts = await window.veloceAPI.checkConflicts(paths, itemDiv.dataset.path);
              if (conflicts && conflicts.length > 0) {
                const choice = await uiManager.showConflictDialog(conflicts.length, actionStr);
                if (choice === 'cancel') {
                  if (uiManager.showToast) uiManager.showToast('操作をキャンセルしました', 3000, 'file-move');
                  return;
                } else if (choice === 'skip') {
                  targetPaths = paths.filter(p => !conflicts.includes(p));
                  skipCount = conflicts.length;
                  if (targetPaths.length === 0) {
                    if (uiManager.showToast) uiManager.showToast(`${skipCount}件の重複をスキップしました`, 3000, 'file-move');
                    return;
                  }
                }
              }
            } catch (err) {
              console.error('Failed to check conflicts:', err);
            }
          }

          if (uiManager.showToast) {
            uiManager.showToast(`${targetPaths.length}件のファイルを${actionStr}中`, 0, 'file-move', 'info');
          }

          const useBatchSync = Boolean(window.veloceAPI && typeof window.veloceAPI.syncFilesMoveBatch === 'function');
          const movedPairs = [];
          let successCount = 0;
          for (const p of targetPaths) {
            const result = useBatchSync
              ? await window.veloceAPI.moveOrCopyFile(p, itemDiv.dataset.path, intent, { deferSync: true })
              : await window.veloceAPI.moveOrCopyFile(p, itemDiv.dataset.path, intent);
            if (result && result.success) {
              successCount++;
              if (result.action === 'move') {
                if (useBatchSync && result.syncDeferred !== false) {
                  movedPairs.push({ oldPath: p, newPath: result.targetPath });
                }
                if (appState && appState.ratings && appState.ratings[p] !== undefined) {
                  appState.ratings[result.targetPath] = appState.ratings[p];
                  delete appState.ratings[p];
                }
                fileOpsState.push({ type: 'MOVE_FILE', sourcePath: p, targetPath: result.targetPath });
              } else if (result.action === 'copy') {
                fileOpsState.push({ type: 'COPY_FILE', sourcePath: p, targetPath: result.targetPath });
              }
            }
          }
          if (useBatchSync && movedPairs.length > 0) {
            try {
              await window.veloceAPI.syncFilesMoveBatch(movedPairs);
            } catch (syncErr) {
              console.error('Failed to batch sync file moves:', syncErr);
            }
          }
          if (successCount > 0) {
            let msg = `${successCount}件のファイルを${actionStr}しました`;
            if (skipCount > 0) msg += `（${skipCount}件スキップ）`;
            if (uiManager.showToast) uiManager.showToast(msg, 3000, 'file-move');
            if (dndState.isAppDragging) {
              dndState.pendingRefresh = true;
            } else if (refreshFileList) {
              await refreshFileList();
            }
          } else {
            if (uiManager.showToast) uiManager.showToast(`ファイルの${actionStr}に失敗しました`, 3000, 'file-move');
          }
        } finally {
          await resetDragState(refreshFileList, dropSessionId);
        }
      }, 10);
    } else {
      await resetDragState(refreshFileList, dropSessionId);
    }
  });
}

/**
 * お気に入りバー要素へのドラッグ＆ドロップイベントリスナーを登録する。
 *
 * @param {HTMLElement} favListElement - お気に入り一覧コンテナ
 * @param {Object} callbacks - コールバック群 ({ renderFavorites, showNotification })
 */
export function initFavoritesDnd(favListElement, callbacks = {}) {
  if (!favListElement) return;
  const { renderFavorites = null, showNotification = null } = callbacks;

  favListElement.addEventListener('dragstart', (e) => {
    const itemDiv = e.target.closest('.bookmark-item');
    if (!itemDiv) {
      e.preventDefault();
      return;
    }
    draggedFavoriteId = itemDiv.dataset.id;
    e.dataTransfer.effectAllowed = 'move';

    const dragGhost = itemDiv.cloneNode(true);
    dragGhost.className = `${itemDiv.className} bookmark-drag-ghost`;
    document.body.appendChild(dragGhost);

    e.dataTransfer.setDragImage(dragGhost, 15, 15);

    setTimeout(() => {
      if (dragGhost.parentNode) dragGhost.parentNode.removeChild(dragGhost);
    }, 0);

    setTimeout(() => { itemDiv.classList.add('is-dragging'); }, 0);
  });

  favListElement.addEventListener('dragend', (e) => {
    const itemDiv = e.target.closest('.bookmark-item');
    if (itemDiv) itemDiv.classList.remove('is-dragging');
    draggedFavoriteId = null;
    favListElement.querySelectorAll('.bookmark-item').forEach(item => {
      item.classList.remove('drop-target-left', 'drop-target-right');
    });
  });

  favListElement.addEventListener('dragover', (e) => {
    const isFolderDrop = Array.from(e.dataTransfer.types).includes('application/json-folder');
    if (!draggedFavoriteId && !isFolderDrop) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = isFolderDrop ? 'copy' : 'move';

    const itemDiv = e.target.closest('.bookmark-item');

    favListElement.querySelectorAll('.bookmark-item').forEach(item => {
      item.classList.remove('drop-target-left', 'drop-target-right');
    });

    if (!itemDiv || (draggedFavoriteId && itemDiv.dataset.id === draggedFavoriteId)) {
      const items = favListElement.querySelectorAll('.bookmark-item');
      if (items.length > 0) {
        const lastItem = items[items.length - 1];
        if (lastItem.dataset.id !== draggedFavoriteId) {
          lastItem.classList.add('drop-target-right');
        }
      }
      return;
    }

    const rect = itemDiv.getBoundingClientRect();
    const midX = rect.left + rect.width / 2;

    if (e.clientX < midX) {
      itemDiv.classList.add('drop-target-left');
    } else {
      itemDiv.classList.add('drop-target-right');
    }
  });

  favListElement.addEventListener('dragleave', (e) => {
    if (e.relatedTarget && favListElement.contains(e.relatedTarget)) return;
    favListElement.querySelectorAll('.bookmark-item').forEach(item => {
      item.classList.remove('drop-target-left', 'drop-target-right');
    });
  });

  favListElement.addEventListener('drop', (e) => {
    const isFolderDrop = Array.from(e.dataTransfer.types).includes('application/json-folder');
    if (!draggedFavoriteId && !isFolderDrop) return;
    e.preventDefault();

    favListElement.querySelectorAll('.bookmark-item').forEach(item => {
      item.classList.remove('drop-target-left', 'drop-target-right');
    });

    if (isFolderDrop) {
      const jsonData = e.dataTransfer.getData('application/json-folder');
      if (jsonData) {
        try {
          const folder = JSON.parse(jsonData);
          if (appState.favorites.find(f => f.path === folder.path)) {
            if (showNotification) {
              showNotification(`「${folder.name}」はすでにお気に入りにあります`, 'warning');
            }
            return;
          }

          let insertIndex = appState.favorites.length;
          const itemDiv = e.target.closest('.bookmark-item');
          if (itemDiv) {
            const targetId = itemDiv.dataset.id;
            const rect = itemDiv.getBoundingClientRect();
            const midX = rect.left + rect.width / 2;
            const insertAfter = e.clientX >= midX;
            const newIndex = appState.favorites.findIndex(f => f.id === targetId);
            if (newIndex > -1) {
              insertIndex = insertAfter ? newIndex + 1 : newIndex;
            }
          }

          const newFav = { id: Date.now().toString(), name: folder.name, path: folder.path, icon: 'star', color: 'default' };
          appState.favorites.splice(insertIndex, 0, newFav);
          setSetting('favorites', JSON.stringify(appState.favorites));
          if (renderFavorites) renderFavorites();
          if (showNotification) {
            showNotification(`「${folder.name}」をお気に入りに追加しました`, 'success');
          }
        } catch (err) { }
      }
      return;
    }

    const itemDiv = e.target.closest('.bookmark-item');
    if (itemDiv && itemDiv.dataset.id === draggedFavoriteId) return;

    const fromIndex = appState.favorites.findIndex(f => f.id === draggedFavoriteId);
    if (fromIndex > -1) {
      const [movedItem] = appState.favorites.splice(fromIndex, 1);
      let newIndex = appState.favorites.length;

      if (itemDiv) {
        const targetId = itemDiv.dataset.id;
        newIndex = appState.favorites.findIndex(f => f.id === targetId);
        if (newIndex > -1) {
          const rect = itemDiv.getBoundingClientRect();
          const midX = rect.left + rect.width / 2;
          const insertAfter = e.clientX >= midX;
          if (insertAfter) newIndex += 1;
        } else {
          newIndex = appState.favorites.length;
        }
      }

      appState.favorites.splice(newIndex, 0, movedItem);
      setSetting('favorites', JSON.stringify(appState.favorites));
      if (renderFavorites) renderFavorites();
    }
  });
}
