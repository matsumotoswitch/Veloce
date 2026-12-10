// ============================================================================
// Veloce - Exact Duplicate Detection View Controller (renderer-duplicates.js)
// ============================================================================
// 本モジュールは、ライブラリ全体の完全一致重複ファイル検出ビュー（#duplicates-view）の
// 状態管理、進捗表示、グループ単位の一覧描画、メンバーのビューアー起動、
// 個別ゴミ箱移動およびグループ単位の無視登録を担当する。
//
// コア設計方針:
// 1. イベント委譲 (Event Delegation):
//    クリックおよびダブルクリックリスナーをコンテナ（#duplicates-view）に1回だけ登録し、
//    大量のグループ・メンバー描画時のリスナー増殖とGC負荷を抑止する。
// 2. 分割描画 (Incremental Batch Rendering):
//    初回は先頭100グループを DocumentFragment で一括描画し、スクロール到達時に後続バッチを
//    追加描画することで、多数の重複グループ検出時でも初回描画遅延を抑制する。
// 3. XSS 対策と規約準拠:
//    ファイルパス・エラー文字列等の外部由来テキストはすべて textContent で描画し、
//    アイコンには静的 SVG 定数のみを使用する。
// ============================================================================

import { UIManager, uiManager, formatBytesHuman, formatSize, formatDate, PLACEHOLDER_GIF_URL, AUDIO_PLACEHOLDER_URL } from './renderer-ui.js';
import { isAudioFile, getAudioCoverUrl } from '../common/utils.js';
import {
  DUPLICATES_VIRTUAL_PATH,
  updateDuplicatesSmartFolderCountUI,
  setDuplicatesSmartFolderSelected
} from './renderer-smart-folder.js';

export { DUPLICATES_VIRTUAL_PATH };

const RENDER_BATCH_SIZE = 100;

/**
 * メンバーのサムネイル表示 URL を解決する。
 * 音声ファイルはカバー画像 URL、DB サムネイルキャッシュ保有時はローカル HTTP サーバーの
 * PRIMARY KEY (hash_key) 直撃 URL を優先使用する。
 * @param {Object} member
 * @returns {{ src: string|null, needsAsyncFallback: boolean }}
 */
export function resolveDuplicateMemberThumbnail(member) {
  if (!member || !member.path) {
    return { src: PLACEHOLDER_GIF_URL, needsAsyncFallback: false };
  }

  if (isAudioFile(member.path)) {
    const coverUrl = getAudioCoverUrl(member.path);
    return {
      src: coverUrl || AUDIO_PLACEHOLDER_URL,
      needsAsyncFallback: false
    };
  }

  const hasPort = typeof window !== 'undefined' && Boolean(window.videoServerPort);
  if (member.hasThumbnailCache && hasPort) {
    const hashParam = member.hashKey ? `&hash=${encodeURIComponent(member.hashKey)}` : '';
    const tokenParam = window.videoServerToken
      ? `&token=${encodeURIComponent(window.videoServerToken)}`
      : '';
    const url = `http://127.0.0.1:${window.videoServerPort}/?path=${encodeURIComponent(member.path)}&mtime=${member.mtime || 0}&thumb=1${hashParam}${tokenParam}`;
    return { src: url, needsAsyncFallback: false };
  }

  return { src: PLACEHOLDER_GIF_URL, needsAsyncFallback: true };
}

/**
 * 重複ファイル検出ビューのコントローラーを生成する。
 * @param {Object} [options={}]
 * @param {() => HTMLElement|null} [options.getCenterPane]
 * @param {() => HTMLElement|null} [options.getContainer]
 * @param {(message: string, type?: string) => void} [options.showNotification]
 * @param {(member: Object) => void} [options.onSelectMember]
 * @param {(groupCount: number|null) => void} [options.onGroupCountChanged]
 * @returns {Object}
 */
export function createDuplicatesController(options = {}) {
  const getCenterPane = options.getCenterPane || (() => document.getElementById('center-pane'));
  const getContainer = options.getContainer || (() => document.getElementById('duplicates-view'));
  const showNotification = options.showNotification || (() => {});
  const onSelectMember = options.onSelectMember || null;
  const onGroupCountChanged = options.onGroupCountChanged || updateDuplicatesSmartFolderCountUI;

  const state = {
    active: false,
    scanning: false,
    hasCompletedScan: false,
    requestSeq: 0,
    processed: 0,
    totalCandidates: 0,
    phase: 'idle',
    skippedMissingCount: 0,
    ignoredGroupCount: 0,
    error: null,
    groups: [],
    renderedGroupCount: 0,
    selectedPath: null
  };

  let progressSubscribed = false;
  let boundContainer = null;

  // 進捗表示時の O(1) 差分更新用 DOM 参照
  let progressTextEl = null;
  let progressFillEl = null;
  let summaryEl = null;
  let rescanBtnEl = null;
  let bodyEl = null;
  let groupListEl = null;
  let loadMoreEl = null;

  function computeSummaryTotals() {
    let totalFiles = 0;
    let reclaimableBytes = 0;
    for (let i = 0; i < state.groups.length; i++) {
      const g = state.groups[i];
      const count = Array.isArray(g.members) ? g.members.length : 0;
      totalFiles += count;
      if (count > 1 && typeof g.size === 'number' && g.size > 0) {
        reclaimableBytes += (count - 1) * g.size;
      }
    }
    return {
      groupCount: state.groups.length,
      totalFiles,
      reclaimableBytes
    };
  }

  function updateSummaryText() {
    if (!summaryEl) return;
    let nextText = '';
    if (state.scanning) {
      if (state.totalCandidates > 0) {
        nextText = `検出中 (${state.processed.toLocaleString()} / ${state.totalCandidates.toLocaleString()})`;
      } else {
        nextText = '候補を抽出しています...';
      }
    } else if (state.error) {
      nextText = '検出エラー';
    } else if (state.groups.length === 0) {
      nextText = state.ignoredGroupCount > 0
        ? `重複なし（無視済み: ${state.ignoredGroupCount.toLocaleString()} グループ）`
        : '重複なし';
    } else {
      const { groupCount, totalFiles, reclaimableBytes } = computeSummaryTotals();
      nextText = `${groupCount.toLocaleString()} グループ / ${totalFiles.toLocaleString()} ファイル（削減可能: ${formatBytesHuman(reclaimableBytes)}）`;
    }
    if (summaryEl.textContent !== nextText) {
      summaryEl.textContent = nextText;
    }
    if (rescanBtnEl) {
      rescanBtnEl.disabled = state.scanning;
    }
  }

  function updateProgressElements() {
    if (!state.scanning) return;
    const total = state.totalCandidates;
    const processed = Math.min(state.processed, total || state.processed);
    const pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 0;

    if (progressTextEl) {
      const nextText = total > 0
        ? `処理済み: ${processed.toLocaleString()} / ${total.toLocaleString()} 件 (${pct}%)`
        : '候補ファイルを抽出しています...';
      if (progressTextEl.textContent !== nextText) {
        progressTextEl.textContent = nextText;
      }
    }
    if (progressFillEl) {
      const widthVal = `${pct}%`;
      if (progressFillEl.style.width !== widthVal) {
        progressFillEl.style.width = widthVal;
      }
    }
    updateSummaryText();
  }

  function attachThumbnailLoader(imgEl, member) {
    const resolved = resolveDuplicateMemberThumbnail(member);
    imgEl.src = resolved.src || PLACEHOLDER_GIF_URL;

    let fallbackRequested = false;
    const requestFallback = () => {
      if (fallbackRequested) return;
      fallbackRequested = true;

      if (isAudioFile(member.path)) {
        imgEl.src = AUDIO_PLACEHOLDER_URL;
        return;
      }

      if (window.veloceAPI && typeof window.veloceAPI.getThumbnail === 'function') {
        Promise.resolve(window.veloceAPI.getThumbnail(member.path))
          .then((url) => {
            if (url && imgEl.isConnected) {
              imgEl.src = url;
            }
          })
          .catch(() => {
            if (imgEl.isConnected && window.veloceAPI && typeof window.veloceAPI.convertFileSrc === 'function') {
              imgEl.src = window.veloceAPI.convertFileSrc(member.path);
            }
          });
      } else if (window.veloceAPI && typeof window.veloceAPI.convertFileSrc === 'function') {
        imgEl.src = window.veloceAPI.convertFileSrc(member.path);
      }
    };

    imgEl.onerror = () => {
      if (!fallbackRequested) {
        requestFallback();
      } else {
        imgEl.onerror = null;
        imgEl.src = PLACEHOLDER_GIF_URL;
      }
    };

    if (resolved.needsAsyncFallback) {
      requestFallback();
    }
  }

  function createMemberRowElement(group, member, memberIndex) {
    const row = document.createElement('div');
    row.className = 'duplicate-member-row';
    if (state.selectedPath && state.selectedPath === member.path) {
      row.classList.add('selected');
    }
    row.dataset.groupSignature = group.groupSignature;
    row.dataset.memberPath = member.path;
    row.dataset.memberIndex = String(memberIndex);
    row.dataset.tooltip = 'ダブルクリックでビューアを開く';

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'duplicate-member-thumb-wrap';
    const img = document.createElement('img');
    img.className = 'duplicate-member-thumb';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = member.name || '';
    attachThumbnailLoader(img, member);
    thumbWrap.appendChild(img);

    const info = document.createElement('div');
    info.className = 'duplicate-member-info';

    const pathEl = document.createElement('div');
    pathEl.className = 'duplicate-member-path';
    pathEl.textContent = member.path;
    pathEl.dataset.tooltip = member.path;

    const metaEl = document.createElement('div');
    metaEl.className = 'duplicate-member-meta';

    const mtimeEl = document.createElement('span');
    mtimeEl.className = 'duplicate-member-mtime';
    mtimeEl.textContent = `更新日時: ${formatDate(member.mtime)}`;
    metaEl.appendChild(mtimeEl);

    if (member.width > 0 && member.height > 0) {
      const dimEl = document.createElement('span');
      dimEl.className = 'duplicate-member-dim';
      dimEl.textContent = `${member.width} x ${member.height}`;
      metaEl.appendChild(dimEl);
    }

    info.appendChild(pathEl);
    info.appendChild(metaEl);

    const actions = document.createElement('div');
    actions.className = 'duplicate-member-actions';

    const trashBtn = document.createElement('button');
    trashBtn.type = 'button';
    trashBtn.className = 'duplicate-action-btn duplicate-trash-btn';
    trashBtn.dataset.action = 'trash-member';
    trashBtn.dataset.groupSignature = group.groupSignature;
    trashBtn.dataset.memberPath = member.path;
    trashBtn.dataset.tooltip = 'このファイルをゴミ箱へ移動';

    const trashIcon = document.createElement('span');
    trashIcon.className = 'duplicate-btn-icon';
    trashIcon.innerHTML = UIManager.ICONS.TRASH;
    const trashLabel = document.createElement('span');
    trashLabel.textContent = 'ゴミ箱へ移動';
    trashBtn.appendChild(trashIcon);
    trashBtn.appendChild(trashLabel);

    actions.appendChild(trashBtn);

    row.appendChild(thumbWrap);
    row.appendChild(info);
    row.appendChild(actions);
    return row;
  }

  function createGroupCardElement(group) {
    const card = document.createElement('section');
    card.className = 'duplicate-group-card';
    card.dataset.groupSignature = group.groupSignature;

    const header = document.createElement('div');
    header.className = 'duplicate-group-header';

    const infoWrap = document.createElement('div');
    infoWrap.className = 'duplicate-group-info';

    const countBadge = document.createElement('span');
    countBadge.className = 'duplicate-group-count';
    countBadge.textContent = `${group.members.length} 件`;

    const sizeEl = document.createElement('span');
    sizeEl.className = 'duplicate-group-size';
    sizeEl.textContent = `${formatBytesHuman(group.size)} (${formatSize(group.size)} B)`;

    const reclaimEl = document.createElement('span');
    reclaimEl.className = 'duplicate-group-reclaim';
    const reclaimBytes = Math.max(0, group.members.length - 1) * (group.size || 0);
    reclaimEl.textContent = `削減可能: ${formatBytesHuman(reclaimBytes)}`;

    infoWrap.appendChild(countBadge);
    infoWrap.appendChild(sizeEl);
    infoWrap.appendChild(reclaimEl);

    const ignoreBtn = document.createElement('button');
    ignoreBtn.type = 'button';
    ignoreBtn.className = 'duplicate-action-btn duplicate-ignore-btn';
    ignoreBtn.dataset.action = 'ignore-group';
    ignoreBtn.dataset.groupSignature = group.groupSignature;
    ignoreBtn.dataset.tooltip = 'このグループを無視して次回以降表示しない';

    const ignoreIcon = document.createElement('span');
    ignoreIcon.className = 'duplicate-btn-icon';
    ignoreIcon.innerHTML = UIManager.ICONS.EYE_OFF;
    const ignoreLabel = document.createElement('span');
    ignoreLabel.textContent = '無視';
    ignoreBtn.appendChild(ignoreIcon);
    ignoreBtn.appendChild(ignoreLabel);

    header.appendChild(infoWrap);
    header.appendChild(ignoreBtn);

    const memberList = document.createElement('div');
    memberList.className = 'duplicate-member-list';
    for (let i = 0; i < group.members.length; i++) {
      memberList.appendChild(createMemberRowElement(group, group.members[i], i));
    }

    card.appendChild(header);
    card.appendChild(memberList);
    return card;
  }

  function updateLoadMoreBanner() {
    if (!loadMoreEl) return;
    const remaining = state.groups.length - state.renderedGroupCount;
    if (remaining <= 0) {
      loadMoreEl.hidden = true;
      return;
    }
    loadMoreEl.hidden = false;
    const nextBatch = Math.min(remaining, RENDER_BATCH_SIZE);
    loadMoreEl.textContent = `残りのグループを表示（あと ${remaining.toLocaleString()} 件 / 次 ${nextBatch} 件を読み込み）`;
  }

  function appendNextGroupBatch() {
    if (!groupListEl) return;
    if (state.renderedGroupCount >= state.groups.length) return;

    const start = state.renderedGroupCount;
    const end = Math.min(start + RENDER_BATCH_SIZE, state.groups.length);
    const fragment = document.createDocumentFragment();
    for (let i = start; i < end; i++) {
      fragment.appendChild(createGroupCardElement(state.groups[i]));
    }
    groupListEl.appendChild(fragment);
    state.renderedGroupCount = end;
    updateLoadMoreBanner();
  }

  function renderEmptyState(message, subMessage = null) {
    const empty = document.createElement('div');
    empty.className = 'duplicates-empty-state';

    const icon = document.createElement('div');
    icon.className = 'duplicates-empty-icon';
    icon.innerHTML = UIManager.ICONS.COPY;

    const title = document.createElement('div');
    title.className = 'duplicates-empty-title';
    title.textContent = message;

    empty.appendChild(icon);
    empty.appendChild(title);

    if (subMessage) {
      const sub = document.createElement('div');
      sub.className = 'duplicates-empty-sub';
      sub.textContent = subMessage;
      empty.appendChild(sub);
    }

    return empty;
  }

  function render() {
    const container = getContainer();
    if (!container) return;

    bindContainerEvents(container);

    const rootFragment = document.createDocumentFragment();

    // ヘッダーバー
    const header = document.createElement('div');
    header.className = 'duplicates-header';

    const titleGroup = document.createElement('div');
    titleGroup.className = 'duplicates-title-group';

    const titleIcon = document.createElement('span');
    titleIcon.className = 'duplicates-title-icon';
    titleIcon.innerHTML = UIManager.ICONS.COPY;

    const titleEl = document.createElement('span');
    titleEl.className = 'duplicates-title';
    titleEl.textContent = '重複ファイル（完全一致）';

    summaryEl = document.createElement('span');
    summaryEl.className = 'duplicates-summary';

    titleGroup.appendChild(titleIcon);
    titleGroup.appendChild(titleEl);
    titleGroup.appendChild(summaryEl);

    rescanBtnEl = document.createElement('button');
    rescanBtnEl.type = 'button';
    rescanBtnEl.className = 'duplicate-action-btn duplicates-rescan-btn';
    rescanBtnEl.dataset.action = 'rescan';
    rescanBtnEl.disabled = state.scanning;
    rescanBtnEl.dataset.tooltip = '重複ファイルを再検出';

    const rescanIcon = document.createElement('span');
    rescanIcon.className = 'duplicate-btn-icon';
    rescanIcon.innerHTML = UIManager.ICONS.RELOAD;
    const rescanLabel = document.createElement('span');
    rescanLabel.textContent = '再検出';
    rescanBtnEl.appendChild(rescanIcon);
    rescanBtnEl.appendChild(rescanLabel);

    header.appendChild(titleGroup);
    header.appendChild(rescanBtnEl);
    rootFragment.appendChild(header);

    // 本体スクロール領域
    bodyEl = document.createElement('div');
    bodyEl.className = 'duplicates-body';

    progressTextEl = null;
    progressFillEl = null;
    groupListEl = null;
    loadMoreEl = null;
    state.renderedGroupCount = 0;

    if (state.scanning) {
      const panel = document.createElement('div');
      panel.className = 'duplicates-progress-panel';

      const heading = document.createElement('div');
      heading.className = 'duplicates-progress-heading';
      heading.textContent = 'ライブラリ全体の重複ファイルを検出しています...';

      progressTextEl = document.createElement('div');
      progressTextEl.className = 'duplicates-progress-text';

      const track = document.createElement('div');
      track.className = 'duplicates-progress-track';
      progressFillEl = document.createElement('div');
      progressFillEl.className = 'duplicates-progress-fill';
      track.appendChild(progressFillEl);

      panel.appendChild(heading);
      panel.appendChild(progressTextEl);
      panel.appendChild(track);
      bodyEl.appendChild(panel);
    } else if (state.error) {
      bodyEl.appendChild(renderEmptyState('重複ファイルの検出に失敗しました', String(state.error)));
    } else if (state.groups.length === 0) {
      const sub = state.ignoredGroupCount > 0
        ? `無視登録済みのグループ: ${state.ignoredGroupCount.toLocaleString()} 件`
        : 'キャッシュに登録されたファイル内に完全一致する重複はありません。';
      bodyEl.appendChild(renderEmptyState('完全一致する重複ファイルは見つかりませんでした', sub));
    } else {
      groupListEl = document.createElement('div');
      groupListEl.className = 'duplicates-group-list';
      bodyEl.appendChild(groupListEl);

      loadMoreEl = document.createElement('button');
      loadMoreEl.type = 'button';
      loadMoreEl.className = 'duplicates-load-more-btn';
      loadMoreEl.dataset.action = 'load-more';
      loadMoreEl.hidden = true;
      bodyEl.appendChild(loadMoreEl);

      appendNextGroupBatch();

      bodyEl.addEventListener('scroll', () => {
        if (!bodyEl || state.renderedGroupCount >= state.groups.length) return;
        const threshold = 400;
        if (bodyEl.scrollTop + bodyEl.clientHeight + threshold >= bodyEl.scrollHeight) {
          appendNextGroupBatch();
        }
      });
    }

    rootFragment.appendChild(bodyEl);
    container.replaceChildren(rootFragment);

    if (state.scanning) {
      updateProgressElements();
    } else {
      updateSummaryText();
    }
  }

  function findGroupBySignature(groupSignature) {
    for (let i = 0; i < state.groups.length; i++) {
      if (state.groups[i].groupSignature === groupSignature) {
        return { group: state.groups[i], index: i };
      }
    }
    return { group: null, index: -1 };
  }

  function openMemberInViewer(groupSignature, memberPath) {
    const { group } = findGroupBySignature(groupSignature);
    if (!group || !Array.isArray(group.members)) return;

    const memberIndex = group.members.findIndex((m) => m.path === memberPath);
    if (memberIndex < 0) return;

    const member = group.members[memberIndex];
    const groupPaths = group.members.map((m) => m.path);

    try {
      localStorage.setItem('viewerInitialData', JSON.stringify({
        path: member.path,
        total: groupPaths.length,
        index: memberIndex
      }));
      localStorage.removeItem('viewerPaths');
      localStorage.removeItem('viewerStartIndex');
    } catch (_) {}

    if (window.veloceAPI && typeof window.veloceAPI.openViewer === 'function') {
      window.veloceAPI.openViewer({
        currentIndex: memberIndex,
        filePath: member.path,
        paths: groupPaths,
        width: member.width || 0,
        height: member.height || 0,
        monitorWidth: (typeof window !== 'undefined' && window.screen && window.screen.availWidth) || 1920,
        monitorHeight: (typeof window !== 'undefined' && window.screen && window.screen.availHeight) || 1080
      });
    }
  }

  async function trashMember(groupSignature, memberPath, buttonEl) {
    const { group, index: groupIndex } = findGroupBySignature(groupSignature);
    if (!group || !Array.isArray(group.members)) return;

    if (!window.veloceAPI || typeof window.veloceAPI.trashFile !== 'function') return;

    if (buttonEl) buttonEl.disabled = true;
    let trashed = false;
    try {
      trashed = Boolean(await window.veloceAPI.trashFile(memberPath));
    } catch (err) {
      console.error('Failed to trash duplicate member:', err);
      trashed = false;
    }

    if (!trashed) {
      if (buttonEl) buttonEl.disabled = false;
      showNotification('ゴミ箱への移動に失敗しました', 'warning');
      return;
    }

    if (typeof window.veloceAPI.notifyFileRemoved === 'function') {
      try {
        await window.veloceAPI.notifyFileRemoved(memberPath);
      } catch (_) {}
    }

    // グループから対象メンバーを除去
    group.members = group.members.filter((m) => m.path !== memberPath);

    const container = getContainer();
    const card = container
      ? Array.from(container.querySelectorAll('.duplicate-group-card')).find(
          (el) => el.dataset.groupSignature === groupSignature
        )
      : null;

    if (group.members.length <= 1) {
      // 残り1件以下になったグループは一覧から消滅させる
      state.groups.splice(groupIndex, 1);
      if (groupIndex < state.renderedGroupCount) {
        state.renderedGroupCount = Math.max(0, state.renderedGroupCount - 1);
      }
      if (card) {
        card.remove();
      }
      if (state.groups.length === 0) {
        render();
      } else {
        updateSummaryText();
        updateLoadMoreBanner();
      }
    } else if (card) {
      // 対象メンバー行のみ DOM から削除し、残存メンバーとグループヘッダを同期更新
      const memberRows = card.querySelectorAll('.duplicate-member-row');
      for (let i = 0; i < memberRows.length; i++) {
        if (memberRows[i].dataset.memberPath === memberPath) {
          memberRows[i].remove();
          break;
        }
      }
      const remainingRows = card.querySelectorAll('.duplicate-member-row');
      for (let i = 0; i < remainingRows.length; i++) {
        remainingRows[i].dataset.memberIndex = String(i);
      }
      const countBadge = card.querySelector('.duplicate-group-count');
      if (countBadge) {
        countBadge.textContent = `${group.members.length} 件`;
      }
      const reclaimEl = card.querySelector('.duplicate-group-reclaim');
      if (reclaimEl) {
        const reclaimBytes = Math.max(0, group.members.length - 1) * (group.size || 0);
        reclaimEl.textContent = `削減可能: ${formatBytesHuman(reclaimBytes)}`;
      }
      updateSummaryText();
    } else {
      updateSummaryText();
    }

    if (typeof onGroupCountChanged === 'function') {
      onGroupCountChanged(state.groups.length);
    }
    showNotification('ゴミ箱に移動しました', 'success');
  }

  async function ignoreGroup(groupSignature, buttonEl) {
    const { group, index: groupIndex } = findGroupBySignature(groupSignature);
    if (!group) return;

    if (!window.veloceAPI || typeof window.veloceAPI.ignoreDuplicateGroup !== 'function') return;

    if (buttonEl) buttonEl.disabled = true;
    const memberPaths = Array.isArray(group.members) ? group.members.map((m) => m.path) : [];

    try {
      await window.veloceAPI.ignoreDuplicateGroup('exact', group.groupSignature, memberPaths);
    } catch (err) {
      console.error('Failed to ignore duplicate group:', err);
      if (buttonEl) buttonEl.disabled = false;
      showNotification('無視登録に失敗しました', 'warning');
      return;
    }

    state.groups.splice(groupIndex, 1);
    state.ignoredGroupCount += 1;
    if (groupIndex < state.renderedGroupCount) {
      state.renderedGroupCount = Math.max(0, state.renderedGroupCount - 1);
    }

    const container = getContainer();
    const card = container
      ? Array.from(container.querySelectorAll('.duplicate-group-card')).find(
          (el) => el.dataset.groupSignature === groupSignature
        )
      : null;
    if (card) {
      card.remove();
    }

    if (state.groups.length === 0) {
      render();
    } else {
      updateSummaryText();
      updateLoadMoreBanner();
    }

    if (typeof onGroupCountChanged === 'function') {
      onGroupCountChanged(state.groups.length);
    }
    showNotification('グループを無視リストに登録しました', 'info');
  }

  function bindContainerEvents(container) {
    if (!container || boundContainer === container) return;
    boundContainer = container;

    const hideTooltip = () => {
      if (uiManager && typeof uiManager.hideCustomTooltip === 'function') {
        uiManager.hideCustomTooltip();
      }
    };

    const showDelegatedTooltip = (e) => {
      const target = e.target && typeof e.target.closest === 'function'
        ? e.target.closest('[data-tooltip]')
        : null;
      if (!target || target.disabled) {
        hideTooltip();
        return;
      }
      const text = target.dataset.tooltip;
      if (text && uiManager && typeof uiManager.showCustomTooltip === 'function') {
        uiManager.showCustomTooltip(text, e.clientX, e.clientY);
      } else {
        hideTooltip();
      }
    };

    container.addEventListener('mouseover', showDelegatedTooltip);
    container.addEventListener('mousemove', showDelegatedTooltip);
    container.addEventListener('mouseleave', hideTooltip);

    container.addEventListener('click', (e) => {
      hideTooltip();
      const actionBtn = e.target.closest('button[data-action]');
      if (actionBtn) {
        e.stopPropagation();
        const action = actionBtn.dataset.action;
        if (action === 'rescan') {
          runScan();
        } else if (action === 'load-more') {
          appendNextGroupBatch();
        } else if (action === 'trash-member') {
          trashMember(actionBtn.dataset.groupSignature, actionBtn.dataset.memberPath, actionBtn);
        } else if (action === 'ignore-group') {
          ignoreGroup(actionBtn.dataset.groupSignature, actionBtn);
        }
        return;
      }

      const row = e.target.closest('.duplicate-member-row');
      if (row) {
        const prev = container.querySelector('.duplicate-member-row.selected');
        if (prev && prev !== row) {
          prev.classList.remove('selected');
        }
        row.classList.add('selected');
        state.selectedPath = row.dataset.memberPath || null;

        if (typeof onSelectMember === 'function') {
          const { group } = findGroupBySignature(row.dataset.groupSignature);
          const member = group ? group.members.find((m) => m.path === row.dataset.memberPath) : null;
          if (member) {
            onSelectMember(member);
          }
        }
      }
    });

    container.addEventListener('dblclick', (e) => {
      // ボタン連打による意図しないビューアー起動を防止
      if (e.target.closest('button')) return;
      const row = e.target.closest('.duplicate-member-row');
      if (!row) return;
      openMemberInViewer(row.dataset.groupSignature, row.dataset.memberPath);
    });
  }

  function handleProgress(payload) {
    if (!state.active || !state.scanning || !payload) return;
    if (typeof payload.processed === 'number') {
      state.processed = payload.processed;
    }
    if (typeof payload.total === 'number') {
      state.totalCandidates = payload.total;
    }
    if (typeof payload.phase === 'string') {
      state.phase = payload.phase;
    }
    updateProgressElements();
  }

  function ensureProgressListener() {
    if (progressSubscribed) return;
    if (window.veloceAPI && typeof window.veloceAPI.onDuplicateScanProgress === 'function') {
      progressSubscribed = true;
      window.veloceAPI.onDuplicateScanProgress(handleProgress);
    }
  }

  async function runScan() {
    ensureProgressListener();
    const mySeq = ++state.requestSeq;
    state.scanning = true;
    state.processed = 0;
    state.totalCandidates = 0;
    state.phase = 'hashing';
    state.error = null;
    render();

    if (!window.veloceAPI || typeof window.veloceAPI.findExactDuplicates !== 'function') {
      state.scanning = false;
      state.error = '重複検出 API が利用できません';
      render();
      return null;
    }

    try {
      const result = await window.veloceAPI.findExactDuplicates();
      if (mySeq !== state.requestSeq || !state.active) {
        return null;
      }
      if (result && result.cancelled) {
        state.scanning = false;
        return result;
      }

      const rawGroups = result && Array.isArray(result.groups) ? result.groups : [];
      state.groups = rawGroups.map((g) => ({
        groupSignature: g.groupSignature,
        contentHash: g.contentHash || '',
        size: Number(g.size) || 0,
        members: Array.isArray(g.members) ? g.members.slice() : []
      }));
      state.totalCandidates = result && typeof result.totalCandidates === 'number' ? result.totalCandidates : 0;
      state.processed = state.totalCandidates;
      state.skippedMissingCount = result && typeof result.skippedMissingCount === 'number' ? result.skippedMissingCount : 0;
      state.ignoredGroupCount = result && typeof result.ignoredGroupCount === 'number' ? result.ignoredGroupCount : 0;
      state.scanning = false;
      state.hasCompletedScan = true;
      state.phase = 'done';

      if (typeof onGroupCountChanged === 'function') {
        onGroupCountChanged(state.groups.length);
      }
      render();
      return result;
    } catch (err) {
      if (mySeq !== state.requestSeq || !state.active) {
        return null;
      }
      console.error('Failed to run exact duplicate scan:', err);
      state.scanning = false;
      state.error = (err && err.message) ? err.message : String(err);
      render();
      return null;
    }
  }

  function enter({ rescan = true } = {}) {
    state.active = true;
    const centerPane = getCenterPane();
    const container = getContainer();
    if (centerPane) {
      centerPane.classList.add('duplicates-mode');
    }
    if (container) {
      container.hidden = false;
    }
    setDuplicatesSmartFolderSelected(true);
    ensureProgressListener();

    if (rescan || !state.hasCompletedScan) {
      return runScan();
    }
    render();
    return Promise.resolve(null);
  }

  function leave() {
    if (!state.active) return;
    state.active = false;
    state.requestSeq += 1;
    if (uiManager && typeof uiManager.hideCustomTooltip === 'function') {
      uiManager.hideCustomTooltip();
    }
    if (state.scanning) {
      state.scanning = false;
      if (window.veloceAPI && typeof window.veloceAPI.cancelDuplicateScan === 'function') {
        Promise.resolve(window.veloceAPI.cancelDuplicateScan()).catch(() => {});
      }
    }
    const centerPane = getCenterPane();
    const container = getContainer();
    if (centerPane) {
      centerPane.classList.remove('duplicates-mode');
    }
    if (container) {
      container.hidden = true;
    }
    setDuplicatesSmartFolderSelected(false);
  }

  return {
    isActive: () => state.active,
    getState: () => ({ ...state, groups: state.groups.map((g) => ({ ...g, members: g.members.slice() })) }),
    enter,
    leave,
    runScan,
    handleProgress,
    openMemberInViewer,
    trashMember,
    ignoreGroup,
    render
  };
}
