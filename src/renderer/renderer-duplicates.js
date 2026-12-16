// ============================================================================
// Veloce - Exact Duplicate Detection View Controller (renderer-duplicates.js)
// ============================================================================
// 本モジュールは、ライブラリ全体の完全一致重複ファイル検出ビュー（#duplicates-view）の
// 状態管理、進捗表示、グループ単位の一覧描画、メンバーのビューアー起動、
// keep ルールによる残す1枚の自動選択・手動上書き、一括削除プレビュー、
// 個別・一括ゴミ箱移動およびグループ単位の無視登録を担当する。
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
import { isSameOrSubdirectory } from '../common/path-utils.js';
import { getSetting, setSetting } from '../common/settings-store.js';
import { createDialogShell } from '../common/dialog-base.js';
import {
  DUPLICATES_VIRTUAL_PATH,
  updateDuplicatesSmartFolderCountUI,
  setDuplicatesSmartFolderSelected
} from './renderer-smart-folder.js';

export { DUPLICATES_VIRTUAL_PATH };

export const DUPLICATE_KEEP_PRIORITY_FOLDERS_KEY = 'duplicateKeepPriorityFolders';
export const BULK_DELETE_PREVIEW_SAMPLE_LIMIT = 5;

const RENDER_BATCH_SIZE = 100;

const CLOSE_ICON_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
const CHECK_MARK_ICON_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
const UNCHECKED_BOX_ICON_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2" ry="2"></rect></svg>';
const AUTO_SELECT_ICON_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 11 12 14 22 4"></polyline><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>';

/**
 * 優先フォルダパスを正規化する（スラッシュ統一、ドライブルート以外の末尾区切り除去）。
 * @param {string} folderPath
 * @returns {string}
 */
export function normalizePriorityFolderPath(folderPath) {
  if (typeof folderPath !== 'string') return '';
  const trimmed = folderPath.trim();
  if (!trimmed) return '';
  const unified = trimmed.replace(/\//g, '\\');
  if (/^[A-Za-z]:\\+$/.test(unified)) {
    return `${unified.slice(0, 2)}\\`;
  }
  return unified.replace(/\\+$/, '');
}

/**
 * 設定値（JSON 文字列または配列）から優先フォルダ配列を安全に復元する。
 * 大文字・小文字を区別しない重複排除を行い、登録順を維持する。
 * @param {string|string[]|null|undefined} raw
 * @returns {string[]}
 */
export function parsePriorityFolders(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        list = parsed;
      }
    } catch (_) {
      list = [];
    }
  }

  const seen = new Set();
  const result = [];
  for (let i = 0; i < list.length; i++) {
    const normalized = normalizePriorityFolderPath(list[i]);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

/**
 * 優先フォルダ配列に対する一致順位（0 始まり）を返す。いずれにも一致しない場合は Infinity。
 * @param {string} filePath
 * @param {string[]} [priorityFolders=[]]
 * @returns {number}
 */
export function getPriorityFolderRank(filePath, priorityFolders = []) {
  if (!filePath || !Array.isArray(priorityFolders) || priorityFolders.length === 0) {
    return Number.POSITIVE_INFINITY;
  }
  for (let i = 0; i < priorityFolders.length; i++) {
    const folder = priorityFolders[i];
    if (folder && isSameOrSubdirectory(filePath, folder)) {
      return i;
    }
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * ファイル形式の優先順位を返す（小さいほど優先）。
 * PNG (0) > JPEG (.jpg / .jpeg) (1) > その他 (2)。
 * @param {string} filePath
 * @returns {number}
 */
export function getFormatPriorityRank(filePath) {
  if (typeof filePath !== 'string' || !filePath) return 2;
  const normalized = filePath.replace(/\\/g, '/');
  const slashIdx = normalized.lastIndexOf('/');
  const baseName = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const dotIdx = baseName.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === baseName.length - 1) return 2;
  const ext = baseName.slice(dotIdx + 1).toLowerCase();
  if (ext === 'png') return 0;
  if (ext === 'jpg' || ext === 'jpeg') return 1;
  return 2;
}

/**
 * メンバーの比較用タイムスタンプ（最古判定用）を返す。
 * 作成日時 (ctime) が正の有限数として取得できる場合は ctime を優先し、
 * 取れない場合は更新日時 (mtime) にフォールバックする。
 * @param {Object} member
 * @returns {number}
 */
export function getEffectiveTimestamp(member) {
  if (!member || typeof member !== 'object') return Number.POSITIVE_INFINITY;
  if (typeof member.ctime === 'number' && Number.isFinite(member.ctime) && member.ctime > 0) {
    return member.ctime;
  }
  if (typeof member.mtime === 'number' && Number.isFinite(member.mtime) && member.mtime > 0) {
    return member.mtime;
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * keep ルールの優先順位で 2 つの候補を比較する（負値なら a が優先）。
 * 1. 優先フォルダ順位
 * 2. 形式（PNG > JPEG > その他）
 * 3. 日付（最古優先: 作成日時、取れない場合は更新日時）
 * 4. パス文字列の昇順（決定的なタイブレーク）
 * @param {Object} a
 * @param {Object} b
 * @param {string[]} [priorityFolders=[]]
 * @returns {number}
 */
export function compareKeepCandidates(a, b, priorityFolders = []) {
  const folderRankA = getPriorityFolderRank(a && a.path, priorityFolders);
  const folderRankB = getPriorityFolderRank(b && b.path, priorityFolders);
  if (folderRankA !== folderRankB) {
    return folderRankA < folderRankB ? -1 : 1;
  }

  const formatRankA = getFormatPriorityRank(a && a.path);
  const formatRankB = getFormatPriorityRank(b && b.path);
  if (formatRankA !== formatRankB) {
    return formatRankA < formatRankB ? -1 : 1;
  }

  const timeA = getEffectiveTimestamp(a);
  const timeB = getEffectiveTimestamp(b);
  if (timeA !== timeB) {
    return timeA < timeB ? -1 : 1;
  }

  const pathA = String((a && a.path) || '');
  const pathB = String((b && b.path) || '');
  const lowerA = pathA.toLowerCase();
  const lowerB = pathB.toLowerCase();
  if (lowerA !== lowerB) {
    return lowerA < lowerB ? -1 : 1;
  }
  if (pathA !== pathB) {
    return pathA < pathB ? -1 : 1;
  }
  return 0;
}

/**
 * 重複グループ内のメンバー一覧から、keep ルールに基づき「残す 1 枚」のパスを決定する。
 * 入力配列は変更しない。
 * @param {Array<Object>} members
 * @param {string[]} [priorityFolders=[]]
 * @returns {string|null}
 */
export function chooseKeepMemberPath(members, priorityFolders = []) {
  if (!Array.isArray(members) || members.length === 0) return null;
  let best = members[0];
  for (let i = 1; i < members.length; i++) {
    if (compareKeepCandidates(members[i], best, priorityFolders) < 0) {
      best = members[i];
    }
  }
  return best && best.path ? best.path : null;
}

/**
 * 表示中の全重複グループに対して keep ルールを一括適用し、削除対象パス集合を返す。
 * 無視登録済みグループ（group.ignored === true または ignoredSignatures に含まれるグループ）および
 * メンバー数が 1 件以下のグループは対象外とする。
 * @param {Array<Object>} groups
 * @param {string[]} [priorityFolders=[]]
 * @param {Set<string>|null} [ignoredSignatures=null]
 * @returns {Set<string>}
 */
export function applyKeepRulesToGroups(groups, priorityFolders = [], ignoredSignatures = null) {
  const markedForDelete = new Set();
  if (!Array.isArray(groups)) return markedForDelete;

  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (!group || group.ignored === true) continue;
    if (ignoredSignatures && group.groupSignature && ignoredSignatures.has(group.groupSignature)) {
      continue;
    }
    const members = Array.isArray(group.members) ? group.members : [];
    if (members.length <= 1) continue;

    const keepPath = chooseKeepMemberPath(members, priorityFolders);
    for (let j = 0; j < members.length; j++) {
      const m = members[j];
      if (m && m.path && m.path !== keepPath) {
        markedForDelete.add(m.path);
      }
    }
  }

  return markedForDelete;
}

/**
 * 単一グループの回収可能容量（バイト数）を算出する共通ヘルパー。
 * @param {Object} group
 * @returns {number}
 */
export function computeGroupReclaimableBytes(group) {
  if (!group) return 0;
  const count = Array.isArray(group.members) ? group.members.length : 0;
  const size = typeof group.size === 'number' && group.size > 0 ? group.size : 0;
  return count > 1 ? (count - 1) * size : 0;
}

/**
 * 一括削除プレビュー用の集計情報（対象ファイル数・対象グループ数・回収可能容量合計・先頭数件パス）を構築する。
 * @param {Array<Object>} groups
 * @param {Set<string>|string[]} markedForDelete
 * @param {number} [sampleLimit=BULK_DELETE_PREVIEW_SAMPLE_LIMIT]
 * @returns {{ fileCount: number, groupCount: number, reclaimableBytes: number, samplePaths: string[], remainingCount: number, targetPaths: string[], fullDeleteGroupCount: number }}
 */
export function buildBulkDeletePreview(groups, markedForDelete, sampleLimit = BULK_DELETE_PREVIEW_SAMPLE_LIMIT) {
  const markSet = markedForDelete instanceof Set
    ? markedForDelete
    : new Set(Array.isArray(markedForDelete) ? markedForDelete : []);

  const targetPaths = [];
  const seenPaths = new Set();
  let groupCount = 0;
  let fullDeleteGroupCount = 0;
  let reclaimableBytes = 0;

  if (Array.isArray(groups) && markSet.size > 0) {
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      if (!group || group.ignored === true) continue;
      const members = Array.isArray(group.members) ? group.members : [];
      if (members.length === 0) continue;

      let markedInGroup = 0;
      for (let j = 0; j < members.length; j++) {
        const m = members[j];
        if (!m || !m.path || !markSet.has(m.path)) continue;
        if (seenPaths.has(m.path)) continue;
        seenPaths.add(m.path);
        targetPaths.push(m.path);
        markedInGroup += 1;
        const memberSize = (typeof m.size === 'number' && m.size > 0)
          ? m.size
          : (typeof group.size === 'number' && group.size > 0 ? group.size : 0);
        reclaimableBytes += memberSize;
      }

      if (markedInGroup > 0) {
        groupCount += 1;
        if (markedInGroup >= members.length) {
          fullDeleteGroupCount += 1;
        }
      }
    }
  }

  const effectiveLimit = typeof sampleLimit === 'number' && sampleLimit > 0
    ? Math.floor(sampleLimit)
    : BULK_DELETE_PREVIEW_SAMPLE_LIMIT;
  const samplePaths = targetPaths.slice(0, effectiveLimit);
  const remainingCount = Math.max(0, targetPaths.length - samplePaths.length);

  return {
    fileCount: targetPaths.length,
    groupCount,
    reclaimableBytes,
    samplePaths,
    remainingCount,
    targetPaths,
    fullDeleteGroupCount
  };
}

/**
 * 一括削除前の確認ダイアログを表示し、実行可否を返す。
 * キャンセル・Escape・閉じるボタン・オーバーレイ背景クリック時は false を返し何も削除しない。
 * @param {{ fileCount: number, groupCount: number, reclaimableBytes: number, samplePaths: string[], remainingCount: number, fullDeleteGroupCount?: number }} preview
 * @returns {Promise<boolean>}
 */
export function showBulkDeletePreviewDialog(preview) {
  return new Promise((resolve) => {
    const { overlay, dialog, cleanup, bindEscape, bindOverlayClick } = createDialogShell();
    dialog.classList.add('duplicates-bulk-preview-dialog');
    overlay.dataset.dialogType = 'duplicates-bulk-preview';

    let settled = false;
    const finish = (confirmed) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(confirmed);
    };

    const header = document.createElement('div');
    header.className = 'dialog-header';

    const title = document.createElement('h2');
    title.textContent = '一括削除の確認';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'dialog-close-btn';
    closeBtn.setAttribute('aria-label', '閉じる');
    closeBtn.innerHTML = CLOSE_ICON_SVG;
    closeBtn.addEventListener('click', () => finish(false));

    header.appendChild(title);
    header.appendChild(closeBtn);
    dialog.appendChild(header);

    const lead = document.createElement('div');
    lead.className = 'duplicates-preview-lead';
    lead.textContent = '削除対象として選択されたファイルをゴミ箱へ移動します。実行前に内容を確認してください。';
    dialog.appendChild(lead);

    const statsGrid = document.createElement('div');
    statsGrid.className = 'duplicates-preview-stats';

    const statItems = [
      { key: 'file-count', label: '削除対象ファイル数', value: `${preview.fileCount.toLocaleString()} 件` },
      { key: 'group-count', label: '対象グループ数', value: `${preview.groupCount.toLocaleString()} グループ` },
      { key: 'reclaimable-bytes', label: '回収可能容量の合計', value: formatBytesHuman(preview.reclaimableBytes) }
    ];

    for (let i = 0; i < statItems.length; i++) {
      const item = statItems[i];
      const box = document.createElement('div');
      box.className = 'duplicates-preview-stat';
      const labelEl = document.createElement('div');
      labelEl.className = 'duplicates-preview-stat-label';
      labelEl.textContent = item.label;
      const valEl = document.createElement('div');
      valEl.className = 'duplicates-preview-stat-value';
      valEl.dataset.previewStat = item.key;
      valEl.textContent = item.value;
      box.appendChild(labelEl);
      box.appendChild(valEl);
      statsGrid.appendChild(box);
    }
    dialog.appendChild(statsGrid);

    if (preview.fullDeleteGroupCount > 0) {
      const warnEl = document.createElement('div');
      warnEl.className = 'duplicates-preview-warning';
      warnEl.textContent = `注意: グループ内の全ファイルが削除対象になっているグループが ${preview.fullDeleteGroupCount.toLocaleString()} 件あります。`;
      dialog.appendChild(warnEl);
    }

    const pathsSection = document.createElement('div');
    pathsSection.className = 'duplicates-preview-paths-section';

    const pathsHeading = document.createElement('div');
    pathsHeading.className = 'duplicates-preview-paths-heading';
    pathsHeading.textContent = `削除対象パス（先頭 ${preview.samplePaths.length.toLocaleString()} 件）`;
    pathsSection.appendChild(pathsHeading);

    const pathList = document.createElement('ul');
    pathList.className = 'duplicates-preview-path-list';
    for (let i = 0; i < preview.samplePaths.length; i++) {
      const li = document.createElement('li');
      li.className = 'duplicates-preview-path-item';
      li.textContent = preview.samplePaths[i];
      pathList.appendChild(li);
    }
    pathsSection.appendChild(pathList);

    if (preview.remainingCount > 0) {
      const moreEl = document.createElement('div');
      moreEl.className = 'duplicates-preview-more';
      moreEl.textContent = `ほか ${preview.remainingCount.toLocaleString()} 件`;
      pathsSection.appendChild(moreEl);
    }
    dialog.appendChild(pathsSection);

    const buttonsDiv = document.createElement('div');
    buttonsDiv.className = 'dialog-buttons';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'dialog-btn cancel';
    cancelBtn.dataset.action = 'preview-cancel';
    cancelBtn.textContent = 'キャンセル';
    cancelBtn.addEventListener('click', () => finish(false));

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'dialog-btn danger';
    confirmBtn.dataset.action = 'preview-confirm';
    confirmBtn.textContent = 'ゴミ箱へ移動';
    confirmBtn.disabled = preview.fileCount === 0;
    confirmBtn.addEventListener('click', () => {
      if (confirmBtn.disabled) return;
      finish(true);
    });

    buttonsDiv.appendChild(cancelBtn);
    buttonsDiv.appendChild(confirmBtn);
    dialog.appendChild(buttonsDiv);

    bindEscape(() => finish(false), false);
    bindOverlayClick(() => finish(false), false);

    document.body.appendChild(overlay);
    cancelBtn.focus();
    requestAnimationFrame(() => {
      overlay.classList.add('show');
    });
  });
}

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
 * @param {() => Promise<string|null>} [options.pickPriorityFolder]
 * @param {(preview: Object) => Promise<boolean>} [options.confirmBulkDelete]
 * @returns {Object}
 */
export function createDuplicatesController(options = {}) {
  const getCenterPane = options.getCenterPane || (() => document.getElementById('center-pane'));
  const getContainer = options.getContainer || (() => document.getElementById('duplicates-view'));
  const showNotification = options.showNotification || (() => {});
  const onSelectMember = options.onSelectMember || null;
  const onGroupCountChanged = options.onGroupCountChanged || updateDuplicatesSmartFolderCountUI;
  const pickPriorityFolder = options.pickPriorityFolder || (async () => {
    if (window.veloceAPI && typeof window.veloceAPI.openFolderDialog === 'function') {
      return window.veloceAPI.openFolderDialog();
    }
    return null;
  });
  const confirmBulkDelete = options.confirmBulkDelete || showBulkDeletePreviewDialog;

  function loadPriorityFolders() {
    return parsePriorityFolders(getSetting(DUPLICATE_KEEP_PRIORITY_FOLDERS_KEY, '[]'));
  }

  function savePriorityFolders(folders) {
    setSetting(DUPLICATE_KEEP_PRIORITY_FOLDERS_KEY, JSON.stringify(folders));
  }

  const state = {
    active: false,
    scanning: false,
    deleting: false,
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
    selectedPath: null,
    priorityFolders: loadPriorityFolders(),
    markedForDelete: new Set(),
    ignoredSignatures: new Set(),
    lastFailureReport: null
  };

  let progressSubscribed = false;
  let boundContainer = null;

  // 進捗表示および一括操作バーの O(1) 差分更新用 DOM 参照
  let progressTextEl = null;
  let progressFillEl = null;
  let summaryEl = null;
  let rescanBtnEl = null;
  let autoSelectBtnEl = null;
  let clearMarksBtnEl = null;
  let bulkTrashBtnEl = null;
  let bulkTrashLabelEl = null;
  let priorityListEl = null;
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
      reclaimableBytes += computeGroupReclaimableBytes(g);
    }
    return {
      groupCount: state.groups.length,
      totalFiles,
      reclaimableBytes
    };
  }

  function updateBulkActionControls() {
    const markedCount = state.markedForDelete.size;
    const busy = state.scanning || state.deleting;

    if (autoSelectBtnEl) {
      autoSelectBtnEl.disabled = busy || state.groups.length === 0;
    }
    if (clearMarksBtnEl) {
      clearMarksBtnEl.disabled = busy || markedCount === 0;
    }
    if (bulkTrashBtnEl) {
      bulkTrashBtnEl.disabled = busy || markedCount === 0;
    }
    if (bulkTrashLabelEl) {
      const nextLabel = markedCount > 0
        ? `選択項目をゴミ箱へ移動 (${markedCount.toLocaleString()})`
        : '選択項目をゴミ箱へ移動';
      if (bulkTrashLabelEl.textContent !== nextLabel) {
        bulkTrashLabelEl.textContent = nextLabel;
      }
    }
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
      rescanBtnEl.disabled = state.scanning || state.deleting;
    }
    updateBulkActionControls();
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

  function syncMemberRowMarkUI(rowEl, isMarked) {
    if (!rowEl) return;
    rowEl.classList.toggle('marked-for-delete', isMarked);
    const toggleBtn = rowEl.querySelector('.duplicate-mark-toggle');
    if (toggleBtn) {
      toggleBtn.classList.toggle('is-marked', isMarked);
      toggleBtn.setAttribute('aria-pressed', isMarked ? 'true' : 'false');
      toggleBtn.dataset.tooltip = isMarked
        ? 'クリックして残す対象に戻す'
        : 'クリックして削除対象に選択';
      const iconEl = toggleBtn.children[0];
      const labelEl = toggleBtn.children[1];
      if (iconEl) {
        const nextSvg = isMarked ? CHECK_MARK_ICON_SVG : UNCHECKED_BOX_ICON_SVG;
        if (iconEl.dataset.state !== (isMarked ? 'checked' : 'unchecked')) {
          iconEl.innerHTML = nextSvg;
          iconEl.dataset.state = isMarked ? 'checked' : 'unchecked';
        }
      }
      if (labelEl) {
        const nextLabel = isMarked ? '削除対象' : '残す';
        if (labelEl.textContent !== nextLabel) {
          labelEl.textContent = nextLabel;
        }
      }
    }
  }

  function syncAllRenderedRowsMarkUI() {
    if (!groupListEl) return;
    const rows = groupListEl.querySelectorAll('.duplicate-member-row');
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const path = row.dataset.memberPath;
      syncMemberRowMarkUI(row, Boolean(path && state.markedForDelete.has(path)));
    }
  }

  function createMemberRowElement(group, member, memberIndex) {
    const isMarked = state.markedForDelete.has(member.path);
    const row = document.createElement('div');
    row.className = 'duplicate-member-row';
    if (state.selectedPath && state.selectedPath === member.path) {
      row.classList.add('selected');
    }
    if (isMarked) {
      row.classList.add('marked-for-delete');
    }
    row.dataset.groupSignature = group.groupSignature;
    row.dataset.memberPath = member.path;
    row.dataset.memberIndex = String(memberIndex);
    row.dataset.tooltip = 'ダブルクリックでビューアを開く';

    const markBtn = document.createElement('button');
    markBtn.type = 'button';
    markBtn.className = isMarked ? 'duplicate-mark-toggle is-marked' : 'duplicate-mark-toggle';
    markBtn.dataset.action = 'toggle-delete-mark';
    markBtn.dataset.groupSignature = group.groupSignature;
    markBtn.dataset.memberPath = member.path;
    markBtn.setAttribute('aria-pressed', isMarked ? 'true' : 'false');
    markBtn.dataset.tooltip = isMarked
      ? 'クリックして残す対象に戻す'
      : 'クリックして削除対象に選択';

    const markIcon = document.createElement('span');
    markIcon.className = 'duplicate-btn-icon';
    markIcon.dataset.state = isMarked ? 'checked' : 'unchecked';
    markIcon.innerHTML = isMarked ? CHECK_MARK_ICON_SVG : UNCHECKED_BOX_ICON_SVG;

    const markLabel = document.createElement('span');
    markLabel.className = 'duplicate-mark-label';
    markLabel.textContent = isMarked ? '削除対象' : '残す';

    markBtn.appendChild(markIcon);
    markBtn.appendChild(markLabel);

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

    if (typeof member.ctime === 'number' && Number.isFinite(member.ctime) && member.ctime > 0) {
      const ctimeEl = document.createElement('span');
      ctimeEl.className = 'duplicate-member-ctime';
      ctimeEl.textContent = `作成日時: ${formatDate(member.ctime)}`;
      metaEl.appendChild(ctimeEl);
    }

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

    row.appendChild(markBtn);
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
    const reclaimBytes = computeGroupReclaimableBytes(group);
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

  function renderPriorityFoldersList(targetEl) {
    if (!targetEl) return;
    const frag = document.createDocumentFragment();
    if (state.priorityFolders.length === 0) {
      const emptyHint = document.createElement('span');
      emptyHint.className = 'duplicates-priority-empty';
      emptyHint.textContent = '未設定（形式・日付・パス順で判定）';
      frag.appendChild(emptyHint);
    } else {
      for (let i = 0; i < state.priorityFolders.length; i++) {
        const folder = state.priorityFolders[i];
        const chip = document.createElement('span');
        chip.className = 'duplicates-priority-chip';
        chip.dataset.folderPath = folder;

        const rank = document.createElement('span');
        rank.className = 'duplicates-priority-rank';
        rank.textContent = String(i + 1);

        const text = document.createElement('span');
        text.className = 'duplicates-priority-path';
        text.textContent = folder;
        text.dataset.tooltip = folder;

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'duplicates-priority-remove';
        removeBtn.dataset.action = 'remove-priority-folder';
        removeBtn.dataset.folderIndex = String(i);
        removeBtn.dataset.tooltip = '優先フォルダから削除';
        removeBtn.setAttribute('aria-label', '優先フォルダから削除');
        removeBtn.innerHTML = CLOSE_ICON_SVG;

        chip.appendChild(rank);
        chip.appendChild(text);
        chip.appendChild(removeBtn);
        frag.appendChild(chip);
      }
    }
    targetEl.replaceChildren(frag);
  }

  function createFailureBannerElement(report) {
    const banner = document.createElement('div');
    banner.className = 'duplicates-failure-banner';

    const headerRow = document.createElement('div');
    headerRow.className = 'duplicates-failure-header';

    const heading = document.createElement('div');
    heading.className = 'duplicates-failure-heading';
    heading.textContent = report.succeededCount > 0
      ? `${report.succeededCount.toLocaleString()} 件をゴミ箱へ移動しましたが、${report.failed.length.toLocaleString()} 件の移動に失敗しました。`
      : `${report.failed.length.toLocaleString()} 件のゴミ箱移動に失敗しました。`;

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'duplicates-failure-dismiss';
    dismissBtn.dataset.action = 'dismiss-failure-report';
    dismissBtn.dataset.tooltip = 'エラー表示を閉じる';
    dismissBtn.setAttribute('aria-label', 'エラー表示を閉じる');
    dismissBtn.innerHTML = CLOSE_ICON_SVG;

    headerRow.appendChild(heading);
    headerRow.appendChild(dismissBtn);
    banner.appendChild(headerRow);

    const list = document.createElement('ul');
    list.className = 'duplicates-failure-list';
    const maxItems = Math.min(report.failed.length, BULK_DELETE_PREVIEW_SAMPLE_LIMIT);
    for (let i = 0; i < maxItems; i++) {
      const item = report.failed[i];
      const li = document.createElement('li');
      li.className = 'duplicates-failure-item';
      li.textContent = `${item.path}: ${item.reason}`;
      list.appendChild(li);
    }
    banner.appendChild(list);

    if (report.failed.length > maxItems) {
      const more = document.createElement('div');
      more.className = 'duplicates-failure-more';
      more.textContent = `ほか ${(report.failed.length - maxItems).toLocaleString()} 件の失敗があります`;
      banner.appendChild(more);
    }

    return banner;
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
    rescanBtnEl.disabled = state.scanning || state.deleting;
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

    // keep ルール設定 & 一括操作バー
    const rulesBar = document.createElement('div');
    rulesBar.className = 'duplicates-rules-bar';

    const actionsRow = document.createElement('div');
    actionsRow.className = 'duplicates-rules-actions';

    const ruleHint = document.createElement('div');
    ruleHint.className = 'duplicates-rule-hint';
    ruleHint.textContent = '残すルール: 優先フォルダ > 形式 (PNG > JPEG > その他) > 最古（作成日時/更新日時） > パス順';

    const bulkActions = document.createElement('div');
    bulkActions.className = 'duplicates-bulk-actions';

    autoSelectBtnEl = document.createElement('button');
    autoSelectBtnEl.type = 'button';
    autoSelectBtnEl.className = 'duplicate-action-btn duplicate-auto-select-btn';
    autoSelectBtnEl.dataset.action = 'auto-select-keep';
    autoSelectBtnEl.dataset.tooltip = '表示中の全グループに keep ルールを適用して削除対象を自動選択';

    const autoIcon = document.createElement('span');
    autoIcon.className = 'duplicate-btn-icon';
    autoIcon.innerHTML = AUTO_SELECT_ICON_SVG;
    const autoLabel = document.createElement('span');
    autoLabel.textContent = 'ルールで自動選択';
    autoSelectBtnEl.appendChild(autoIcon);
    autoSelectBtnEl.appendChild(autoLabel);

    clearMarksBtnEl = document.createElement('button');
    clearMarksBtnEl.type = 'button';
    clearMarksBtnEl.className = 'duplicate-action-btn duplicate-clear-marks-btn';
    clearMarksBtnEl.dataset.action = 'clear-delete-marks';
    clearMarksBtnEl.dataset.tooltip = '削除対象の選択をすべて解除';
    clearMarksBtnEl.textContent = '選択解除';

    bulkTrashBtnEl = document.createElement('button');
    bulkTrashBtnEl.type = 'button';
    bulkTrashBtnEl.className = 'duplicate-action-btn duplicate-bulk-trash-btn';
    bulkTrashBtnEl.dataset.action = 'open-bulk-trash-preview';
    bulkTrashBtnEl.dataset.tooltip = '削除対象の確認画面を開き、ゴミ箱へ一括移動';

    const bulkTrashIcon = document.createElement('span');
    bulkTrashIcon.className = 'duplicate-btn-icon';
    bulkTrashIcon.innerHTML = UIManager.ICONS.TRASH;
    bulkTrashLabelEl = document.createElement('span');
    bulkTrashLabelEl.textContent = '選択項目をゴミ箱へ移動';
    bulkTrashBtnEl.appendChild(bulkTrashIcon);
    bulkTrashBtnEl.appendChild(bulkTrashLabelEl);

    bulkActions.appendChild(autoSelectBtnEl);
    bulkActions.appendChild(clearMarksBtnEl);
    bulkActions.appendChild(bulkTrashBtnEl);

    actionsRow.appendChild(ruleHint);
    actionsRow.appendChild(bulkActions);
    rulesBar.appendChild(actionsRow);

    const priorityRow = document.createElement('div');
    priorityRow.className = 'duplicates-priority-row';

    const priorityLabel = document.createElement('span');
    priorityLabel.className = 'duplicates-priority-label';
    priorityLabel.textContent = '優先フォルダ:';

    priorityListEl = document.createElement('div');
    priorityListEl.className = 'duplicates-priority-list';
    renderPriorityFoldersList(priorityListEl);

    const addFolderBtn = document.createElement('button');
    addFolderBtn.type = 'button';
    addFolderBtn.className = 'duplicate-action-btn duplicates-add-priority-btn';
    addFolderBtn.dataset.action = 'add-priority-folder';
    addFolderBtn.dataset.tooltip = '残す対象として優先するフォルダを追加';

    const addFolderIcon = document.createElement('span');
    addFolderIcon.className = 'duplicate-btn-icon';
    addFolderIcon.innerHTML = UIManager.ICONS.FOLDER_PLUS;
    const addFolderLabel = document.createElement('span');
    addFolderLabel.textContent = '優先フォルダを追加';
    addFolderBtn.appendChild(addFolderIcon);
    addFolderBtn.appendChild(addFolderLabel);

    priorityRow.appendChild(priorityLabel);
    priorityRow.appendChild(priorityListEl);
    priorityRow.appendChild(addFolderBtn);
    rulesBar.appendChild(priorityRow);

    rootFragment.appendChild(rulesBar);

    // 本体スクロール領域
    bodyEl = document.createElement('div');
    bodyEl.className = 'duplicates-body';

    progressTextEl = null;
    progressFillEl = null;
    groupListEl = null;
    loadMoreEl = null;
    state.renderedGroupCount = 0;

    if (state.lastFailureReport && state.lastFailureReport.failed.length > 0) {
      bodyEl.appendChild(createFailureBannerElement(state.lastFailureReport));
    }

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

  function addPriorityFolder(folderPath) {
    const normalized = normalizePriorityFolderPath(folderPath);
    if (!normalized) return false;
    const lower = normalized.toLowerCase();
    if (state.priorityFolders.some((f) => f.toLowerCase() === lower)) {
      showNotification('その優先フォルダは既に登録されています', 'info');
      return false;
    }
    state.priorityFolders.push(normalized);
    savePriorityFolders(state.priorityFolders);
    renderPriorityFoldersList(priorityListEl);
    return true;
  }

  function removePriorityFolder(indexOrPath) {
    let idx = -1;
    if (typeof indexOrPath === 'number') {
      idx = indexOrPath;
    } else if (typeof indexOrPath === 'string') {
      const lower = normalizePriorityFolderPath(indexOrPath).toLowerCase();
      idx = state.priorityFolders.findIndex((f) => f.toLowerCase() === lower);
    }
    if (idx < 0 || idx >= state.priorityFolders.length) return false;
    state.priorityFolders.splice(idx, 1);
    savePriorityFolders(state.priorityFolders);
    renderPriorityFoldersList(priorityListEl);
    return true;
  }

  async function handleAddPriorityFolder() {
    if (state.deleting) return false;
    try {
      const picked = await pickPriorityFolder();
      if (!picked) return false;
      return addPriorityFolder(picked);
    } catch (err) {
      console.error('Failed to pick priority folder:', err);
      showNotification('フォルダの選択に失敗しました', 'warning');
      return false;
    }
  }

  function toggleMemberDeleteMark(memberPath, rowEl = null) {
    if (!memberPath || state.scanning || state.deleting) return false;
    const nextMarked = !state.markedForDelete.has(memberPath);
    if (nextMarked) {
      state.markedForDelete.add(memberPath);
    } else {
      state.markedForDelete.delete(memberPath);
    }
    if (rowEl) {
      syncMemberRowMarkUI(rowEl, nextMarked);
    } else {
      syncAllRenderedRowsMarkUI();
    }
    updateBulkActionControls();
    return nextMarked;
  }

  function clearDeleteMarks() {
    if (state.markedForDelete.size === 0) return;
    state.markedForDelete.clear();
    syncAllRenderedRowsMarkUI();
    updateBulkActionControls();
  }

  function autoSelectByKeepRules() {
    if (state.scanning || state.deleting) return 0;
    const nextMarks = applyKeepRulesToGroups(
      state.groups,
      state.priorityFolders,
      state.ignoredSignatures
    );
    state.markedForDelete = nextMarks;
    syncAllRenderedRowsMarkUI();
    updateBulkActionControls();

    const activeGroupCount = state.groups.filter(
      (g) => g && g.ignored !== true && !state.ignoredSignatures.has(g.groupSignature) && Array.isArray(g.members) && g.members.length > 1
    ).length;
    if (nextMarks.size > 0) {
      showNotification(`${activeGroupCount.toLocaleString()} グループから ${nextMarks.size.toLocaleString()} 件を削除対象に選択しました`, 'info');
    } else {
      showNotification('自動選択の対象となる重複グループがありません', 'info');
    }
    return nextMarks.size;
  }

  async function trashPathsWithDetails(paths) {
    if (!Array.isArray(paths) || paths.length === 0) {
      return { succeeded: [], failed: [] };
    }
    const api = window.veloceAPI || {};

    if (typeof api.trashFilesBatchDetailed === 'function') {
      try {
        const res = await api.trashFilesBatchDetailed(paths);
        const succeeded = Array.isArray(res && res.succeeded) ? res.succeeded : [];
        const failed = Array.isArray(res && res.failed)
          ? res.failed.map((item) => ({
              path: String((item && item.path) || ''),
              reason: String((item && item.reason) || 'ゴミ箱への移動に失敗しました')
            }))
          : [];
        return { succeeded, failed };
      } catch (err) {
        const reason = (err && err.message) ? err.message : String(err);
        return {
          succeeded: [],
          failed: paths.map((p) => ({ path: p, reason }))
        };
      }
    }

    if (typeof api.trashFilesBatch === 'function') {
      try {
        const succeededRaw = await api.trashFilesBatch(paths);
        const succeeded = Array.isArray(succeededRaw) ? succeededRaw : [];
        const okSet = new Set(succeeded);
        const failed = paths
          .filter((p) => !okSet.has(p))
          .map((p) => ({ path: p, reason: 'ゴミ箱への移動に失敗しました' }));
        return { succeeded, failed };
      } catch (err) {
        const reason = (err && err.message) ? err.message : String(err);
        return {
          succeeded: [],
          failed: paths.map((p) => ({ path: p, reason }))
        };
      }
    }

    if (typeof api.trashFile === 'function') {
      const succeeded = [];
      const failed = [];
      for (let i = 0; i < paths.length; i++) {
        const p = paths[i];
        try {
          const ok = Boolean(await api.trashFile(p));
          if (ok) {
            succeeded.push(p);
          } else {
            failed.push({ path: p, reason: 'ゴミ箱への移動に失敗しました' });
          }
        } catch (err) {
          failed.push({
            path: p,
            reason: (err && err.message) ? err.message : String(err)
          });
        }
      }
      return { succeeded, failed };
    }

    return {
      succeeded: [],
      failed: paths.map((p) => ({ path: p, reason: 'ゴミ箱移動 API が利用できません' }))
    };
  }

  async function requestBulkTrash() {
    if (state.scanning || state.deleting) {
      return { cancelled: true, succeeded: [], failed: [] };
    }

    const preview = buildBulkDeletePreview(state.groups, state.markedForDelete);
    if (preview.fileCount === 0) {
      return { cancelled: true, succeeded: [], failed: [] };
    }

    const confirmed = await confirmBulkDelete(preview);
    if (!confirmed) {
      return { cancelled: true, succeeded: [], failed: [] };
    }

    state.deleting = true;
    state.lastFailureReport = null;
    updateSummaryText();

    let result = { succeeded: [], failed: [] };
    try {
      result = await trashPathsWithDetails(preview.targetPaths);
    } finally {
      state.deleting = false;
    }

    const { succeeded, failed } = result;

    if (succeeded.length > 0 && window.veloceAPI) {
      if (typeof window.veloceAPI.notifyFilesBatch === 'function') {
        try {
          await window.veloceAPI.notifyFilesBatch([], succeeded);
        } catch (_) {}
      } else if (typeof window.veloceAPI.notifyFileRemoved === 'function') {
        for (let i = 0; i < succeeded.length; i++) {
          try {
            await window.veloceAPI.notifyFileRemoved(succeeded[i]);
          } catch (_) {}
        }
      }
    }

    const succeededSet = new Set(succeeded);
    for (let i = 0; i < succeeded.length; i++) {
      state.markedForDelete.delete(succeeded[i]);
    }

    const nextGroups = [];
    for (let i = 0; i < state.groups.length; i++) {
      const g = state.groups[i];
      const remainingMembers = Array.isArray(g.members)
        ? g.members.filter((m) => !succeededSet.has(m.path))
        : [];
      if (remainingMembers.length <= 1) {
        // 残り 1 件以下になったグループは解消し、残存メンバーの削除マークも解除
        for (let j = 0; j < remainingMembers.length; j++) {
          state.markedForDelete.delete(remainingMembers[j].path);
        }
      } else {
        g.members = remainingMembers;
        nextGroups.push(g);
      }
    }
    state.groups = nextGroups;

    if (failed.length > 0) {
      state.lastFailureReport = {
        succeededCount: succeeded.length,
        failed
      };
      const uniqueReasons = [];
      const seenReasons = new Set();
      for (let i = 0; i < failed.length; i++) {
        const r = failed[i].reason || '不明なエラー';
        if (!seenReasons.has(r)) {
          seenReasons.add(r);
          uniqueReasons.push(r);
        }
      }
      const reasonSummary = uniqueReasons.slice(0, 2).join(' / ');
      showNotification(
        `${failed.length.toLocaleString()} 件のゴミ箱移動に失敗しました（${reasonSummary}）`,
        'warning'
      );
    } else if (succeeded.length > 0) {
      showNotification(`${succeeded.length.toLocaleString()} 件をゴミ箱に移動しました`, 'success');
    }

    if (typeof onGroupCountChanged === 'function') {
      onGroupCountChanged(state.groups.length);
    }
    render();
    return { cancelled: false, succeeded, failed };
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
    state.markedForDelete.delete(memberPath);
    group.members = group.members.filter((m) => m.path !== memberPath);

    const container = getContainer();
    const card = container
      ? Array.from(container.querySelectorAll('.duplicate-group-card')).find(
          (el) => el.dataset.groupSignature === groupSignature
        )
      : null;

    if (group.members.length <= 1) {
      // 残り1件以下になったグループは一覧から消滅させ、残存メンバーの削除マークも解除
      for (let i = 0; i < group.members.length; i++) {
        state.markedForDelete.delete(group.members[i].path);
      }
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
        const reclaimBytes = computeGroupReclaimableBytes(group);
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

    state.ignoredSignatures.add(groupSignature);
    for (let i = 0; i < memberPaths.length; i++) {
      state.markedForDelete.delete(memberPaths[i]);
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
        } else if (action === 'toggle-delete-mark') {
          toggleMemberDeleteMark(actionBtn.dataset.memberPath, actionBtn.closest('.duplicate-member-row'));
        } else if (action === 'auto-select-keep') {
          autoSelectByKeepRules();
        } else if (action === 'clear-delete-marks') {
          clearDeleteMarks();
        } else if (action === 'open-bulk-trash-preview') {
          requestBulkTrash();
        } else if (action === 'add-priority-folder') {
          handleAddPriorityFolder();
        } else if (action === 'remove-priority-folder') {
          const idx = parseInt(actionBtn.dataset.folderIndex, 10);
          if (!Number.isNaN(idx)) {
            removePriorityFolder(idx);
          }
        } else if (action === 'dismiss-failure-report') {
          state.lastFailureReport = null;
          render();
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
    state.markedForDelete.clear();
    state.ignoredSignatures.clear();
    state.lastFailureReport = null;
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
    state.priorityFolders = loadPriorityFolders();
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
    getState: () => ({
      ...state,
      priorityFolders: state.priorityFolders.slice(),
      markedForDelete: new Set(state.markedForDelete),
      ignoredSignatures: new Set(state.ignoredSignatures),
      groups: state.groups.map((g) => ({ ...g, members: g.members.slice() }))
    }),
    enter,
    leave,
    runScan,
    handleProgress,
    openMemberInViewer,
    trashMember,
    ignoreGroup,
    addPriorityFolder,
    removePriorityFolder,
    toggleMemberDeleteMark,
    clearDeleteMarks,
    autoSelectByKeepRules,
    requestBulkTrash,
    render
  };
}
