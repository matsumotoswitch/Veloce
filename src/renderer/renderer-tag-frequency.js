// ============================================================================
// Veloce - Tag Frequency Panel Controller (renderer-tag-frequency.js)
// ============================================================================
// 左ペイン3段目の「タグ頻度」セクションの表示と操作を管理するモジュール。
//
// 主な責務:
// - 現在表示中の結果集合（アクティブタブのフォルダ＋現在の検索・レーティング条件）の
//   タグ別件数を Rust バックエンド（SQLite キャッシュDB基盤）から取得して描画する。
// - DOM Pool パターンとイベント委譲（Event Delegation）により、検索条件変更や
//   フォルダ監視更新時の不要な DOM 生成・破棄（GC圧）を抑制する。
// - タグ行のクリックはインスペクターのタグチップ Shift+クリックと同一の
//   検索クエリトグル処理へ委譲し、パネル独自の絞り込み状態を持たない。
// ============================================================================

import { normalizeTagForMatch } from './renderer-toolbar.js';

export const TAG_FREQUENCY_INITIAL_LIMIT = 30;

/**
 * 検索クエリ文字列から有効な包含語（`-` 接頭辞の除外語を除く）を抽出し、
 * 表記ゆれ吸収済みの Set を返す。
 * @param {string|null|undefined} query - 検索ボックスのクエリ文字列
 * @returns {Set<string>} 正規化済み包含タグの集合
 */
export function parseActiveIncludeTags(query) {
  const active = new Set();
  if (typeof query !== 'string' || !query.trim()) {
    return active;
  }
  const terms = query.split(',');
  for (let i = 0; i < terms.length; i++) {
    const trimmed = terms[i].trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('-')) {
      continue;
    }
    const norm = normalizeTagForMatch(trimmed);
    if (norm) {
      active.add(norm);
    }
  }
  return active;
}

/**
 * パネルの集計全件から、正規化済みタグ文字列の集合を構築する。
 * @param {Array<{tag: string, count?: number}>|null|undefined} items
 * @returns {Set<string>}
 */
function buildNormalizedTagSet(items) {
  const known = new Set();
  if (!Array.isArray(items) || items.length === 0) {
    return known;
  }
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const tag = item && typeof item.tag === 'string' ? item.tag : '';
    const norm = normalizeTagForMatch(tag);
    if (norm) {
      known.add(norm);
    }
  }
  return known;
}

/**
 * 検索クエリ文字列の包含語のうち、パネル集計全件（items）に正規化一致するタグ条件が
 * 1つ以上含まれているかを判定する純粋関数。
 * 除外語（`-タグ`）およびパネルに存在しない語は対象外とする。
 * @param {string|null|undefined} query - 現在の検索クエリ文字列
 * @param {Array<{tag: string, count?: number}>|null|undefined} items - パネルの集計全件
 * @returns {boolean}
 */
export function hasMatchingTagsInQuery(query, items) {
  const activeSet = parseActiveIncludeTags(query);
  if (activeSet.size === 0 || !Array.isArray(items) || items.length === 0) {
    return false;
  }
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const tag = item && typeof item.tag === 'string' ? item.tag : '';
    const norm = normalizeTagForMatch(tag);
    if (norm && activeSet.has(norm)) {
      return true;
    }
  }
  return false;
}

/**
 * 検索クエリ文字列の包含語のうち、パネル集計全件（items）に正規化一致する語のみを取り除く純粋関数。
 * - 除外語（`-タグ`）およびタグ一覧に一致しない語（ファイル名部分一致等）は表記・順序を保持して残す。
 * - 一致する語が1つもない場合は元のクエリ文字列を変更せずにそのまま返す。
 *
 * @param {string|null|undefined} query - 現在の検索クエリ文字列
 * @param {Array<{tag: string, count?: number}>|null|undefined} items - パネルの集計全件
 * @returns {{ nextQuery: string, removedCount: number }}
 */
export function removeMatchingTagsFromQuery(query, items) {
  const safeQuery = typeof query === 'string' ? query : '';
  if (!safeQuery.trim()) {
    return { nextQuery: safeQuery, removedCount: 0 };
  }

  const knownTags = buildNormalizedTagSet(items);
  if (knownTags.size === 0) {
    return { nextQuery: safeQuery, removedCount: 0 };
  }

  const rawTerms = safeQuery
    .split(',')
    .map(t => t.trim())
    .filter(Boolean);

  const remaining = [];
  let removedCount = 0;

  for (let i = 0; i < rawTerms.length; i++) {
    const term = rawTerms[i];
    const isExclude = term.startsWith('-') && term.slice(1).trim() !== '';
    if (!isExclude && knownTags.has(normalizeTagForMatch(term))) {
      removedCount++;
      continue;
    }
    remaining.push(term);
  }

  if (removedCount === 0) {
    return { nextQuery: safeQuery, removedCount: 0 };
  }

  return {
    nextQuery: remaining.join(', '),
    removedCount
  };
}

/**
 * タグ頻度配列を件数降順、同数時はタグ名昇順（大文字小文字非依存→辞書順）で安定ソートした新配列を返す。
 * @param {Array<{tag: string, count: number}>} items
 * @returns {Array<{tag: string, count: number}>}
 */
export function sortTagFrequencies(items) {
  if (!Array.isArray(items) || items.length === 0) return [];
  return items.slice().sort((a, b) => {
    const countDiff = (b.count || 0) - (a.count || 0);
    if (countDiff !== 0) return countDiff;
    const tagA = String(a.tag || '');
    const tagB = String(b.tag || '');
    const lowerA = tagA.toLowerCase();
    const lowerB = tagB.toLowerCase();
    if (lowerA < lowerB) return -1;
    if (lowerA > lowerB) return 1;
    if (tagA < tagB) return -1;
    if (tagA > tagB) return 1;
    return 0;
  });
}

/**
 * タグ件数を3桁カンマ区切り文字列へフォーマットする。
 * @param {number} count
 * @returns {string}
 */
export function formatTagCount(count) {
  const num = Number(count);
  if (!Number.isFinite(num) || num < 0) return '0';
  return Math.floor(num).toLocaleString();
}

/**
 * タグ頻度パネルの描画・DOM Pool・イベント委譲を制御するコントローラを生成する。
 * @param {Object} options
 * @param {HTMLElement|null} options.listEl - `#tag-frequency-list` コンテナ要素
 * @param {HTMLButtonElement|null} [options.clearBtn=null] - `#tag-frequency-clear-btn` 選択解除ボタン要素
 * @param {() => string} options.getSearchQuery - 現在の検索クエリ取得関数
 * @param {() => Promise<Array<{tag: string, count: number}>>} options.fetchTagFrequencies - 集計結果取得関数
 * @param {(tag: string, rowEl: HTMLElement) => void} options.onToggleTag - タグ行クリック時のトグルハンドラ
 * @param {(nextQuery: string, removedCount: number, btnEl: HTMLButtonElement|null) => void} [options.onClearTags] - タグ選択一括解除ハンドラ
 * @param {number} [options.initialLimit=30] - 初期表示件数上限
 * @returns {{
 *   render: (items: Array<{tag: string, count: number}>, searchQuery?: string) => void,
 *   refresh: (opts?: {resetExpand?: boolean}) => Promise<void>,
 *   updateSelectionHighlight: (searchQuery?: string) => void,
 *   getState: () => { items: Array<{tag: string, count: number}>, showAll: boolean },
 *   destroy: () => void
 * }}
 */
export function createTagFrequencyController(options = {}) {
  const {
    listEl,
    clearBtn = null,
    getSearchQuery = () => '',
    fetchTagFrequencies = async () => [],
    onToggleTag = () => {},
    onClearTags = () => {},
    initialLimit = TAG_FREQUENCY_INITIAL_LIMIT
  } = options;

  /** @type {HTMLElement[]} */
  const rowPool = [];
  /** @type {HTMLButtonElement|null} */
  let moreBtn = null;
  /** @type {HTMLDivElement|null} */
  let emptyEl = null;

  /** @type {Array<{tag: string, count: number}>} */
  let currentItems = [];
  let showAll = false;
  let requestSeq = 0;

  function ensureStaticNodes() {
    if (!listEl) return;
    if (!emptyEl) {
      emptyEl = document.createElement('div');
      emptyEl.className = 'tag-frequency-empty';
      emptyEl.textContent = 'タグはありません';
      emptyEl.style.display = 'none';
      listEl.appendChild(emptyEl);
    }
    if (!moreBtn) {
      moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'tag-frequency-more-btn';
      moreBtn.style.display = 'none';
      listEl.appendChild(moreBtn);
    }
  }

  function createRowNode() {
    const row = document.createElement('div');
    row.className = 'tag-frequency-item';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'tag-frequency-name';

    const countSpan = document.createElement('span');
    countSpan.className = 'tag-frequency-count';

    row.appendChild(nameSpan);
    row.appendChild(countSpan);
    return row;
  }

  function updateClearButtonState(searchQuery) {
    if (!clearBtn) return;
    const queryStr = typeof searchQuery === 'string' ? searchQuery : getSearchQuery();
    const shouldDisable = !hasMatchingTagsInQuery(queryStr, currentItems);
    if (clearBtn.disabled !== shouldDisable) {
      clearBtn.disabled = shouldDisable;
    }
  }

  /**
   * タグ頻度配列を DOM Pool を用いて差分描画する。
   * 外部由来のタグ文字列はすべて textContent で描画し、HTML 解釈による XSS を防止する。
   * @param {Array<{tag: string, count: number}>} items
   * @param {string} [searchQuery]
   */
  function render(items, searchQuery) {
    currentItems = Array.isArray(items) ? items : [];
    const queryStr = typeof searchQuery === 'string' ? searchQuery : getSearchQuery();
    updateClearButtonState(queryStr);
    if (!listEl) return;

    ensureStaticNodes();

    const activeSet = parseActiveIncludeTags(queryStr);

    if (currentItems.length === 0) {
      for (let i = 0; i < rowPool.length; i++) {
        if (rowPool[i].style.display !== 'none') {
          rowPool[i].style.display = 'none';
        }
      }
      if (moreBtn && moreBtn.style.display !== 'none') {
        moreBtn.style.display = 'none';
      }
      if (emptyEl && emptyEl.style.display !== '') {
        emptyEl.style.display = '';
      }
      return;
    }

    if (emptyEl && emptyEl.style.display !== 'none') {
      emptyEl.style.display = 'none';
    }

    const displayCount = showAll
      ? currentItems.length
      : Math.min(currentItems.length, initialLimit);

    if (rowPool.length < displayCount) {
      const frag = document.createDocumentFragment();
      for (let i = rowPool.length; i < displayCount; i++) {
        const row = createRowNode();
        rowPool.push(row);
        frag.appendChild(row);
      }
      listEl.insertBefore(frag, moreBtn);
    }

    for (let i = 0; i < displayCount; i++) {
      const item = currentItems[i];
      const row = rowPool[i];
      const tag = String(item.tag || '');
      const countText = formatTagCount(item.count);
      const isSelected = activeSet.has(normalizeTagForMatch(tag));

      if (row.style.display !== '') {
        row.style.display = '';
      }
      if (row.dataset.tag !== tag) {
        row.dataset.tag = tag;
        row.title = tag;
      }
      const nameSpan = row.children[0];
      if (nameSpan && nameSpan.textContent !== tag) {
        nameSpan.textContent = tag;
      }
      const countSpan = row.children[1];
      if (countSpan && countSpan.textContent !== countText) {
        countSpan.textContent = countText;
      }
      const hasSelected = row.classList.contains('selected');
      if (isSelected && !hasSelected) {
        row.classList.add('selected');
      } else if (!isSelected && hasSelected) {
        row.classList.remove('selected');
      }
    }

    for (let i = displayCount; i < rowPool.length; i++) {
      if (rowPool[i].style.display !== 'none') {
        rowPool[i].style.display = 'none';
      }
    }

    const remaining = currentItems.length - displayCount;
    if (!showAll && remaining > 0) {
      const label = `もっと見る (+${remaining.toLocaleString()}件)`;
      if (moreBtn.textContent !== label) {
        moreBtn.textContent = label;
      }
      if (moreBtn.style.display !== '') {
        moreBtn.style.display = '';
      }
    } else if (moreBtn && moreBtn.style.display !== 'none') {
      moreBtn.style.display = 'none';
    }
  }

  /**
   * 現在の検索クエリに合わせて表示中タグ行の選択状態クラスのみを同期更新する。
   * @param {string} [searchQuery]
   */
  function updateSelectionHighlight(searchQuery) {
    const queryStr = typeof searchQuery === 'string' ? searchQuery : getSearchQuery();
    updateClearButtonState(queryStr);
    if (!listEl) return;
    const activeSet = parseActiveIncludeTags(queryStr);
    for (let i = 0; i < rowPool.length; i++) {
      const row = rowPool[i];
      if (row.style.display === 'none') continue;
      const tag = row.dataset.tag || '';
      const isSelected = activeSet.has(normalizeTagForMatch(tag));
      const hasSelected = row.classList.contains('selected');
      if (isSelected && !hasSelected) {
        row.classList.add('selected');
      } else if (!isSelected && hasSelected) {
        row.classList.remove('selected');
      }
    }
  }

  /**
   * バックエンドから最新のタグ頻度を取得し、世代整合を確認した上で再描画する。
   * @param {{resetExpand?: boolean}} [opts={}]
   * @returns {Promise<void>}
   */
  async function refresh(opts = {}) {
    if (opts && opts.resetExpand) {
      showAll = false;
    }
    const seq = ++requestSeq;
    let items = [];
    try {
      const fetched = await fetchTagFrequencies();
      if (Array.isArray(fetched)) {
        items = fetched;
      }
    } catch (e) {
      console.error('Failed to fetch tag frequencies:', e);
      return;
    }
    if (seq !== requestSeq) {
      return;
    }
    render(items, getSearchQuery());
  }

  const handleClick = (e) => {
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;

    const btn = target.closest('.tag-frequency-more-btn');
    if (btn && listEl && listEl.contains(btn)) {
      e.preventDefault();
      showAll = true;
      render(currentItems, getSearchQuery());
      return;
    }

    const row = target.closest('.tag-frequency-item');
    if (row && listEl && listEl.contains(row)) {
      e.preventDefault();
      const tag = row.dataset.tag;
      if (tag) {
        onToggleTag(tag, row);
      }
    }
  };

  const handleClearClick = (e) => {
    e.preventDefault();
    if (clearBtn && clearBtn.disabled) return;
    const currentQuery = getSearchQuery();
    const { nextQuery, removedCount } = removeMatchingTagsFromQuery(currentQuery, currentItems);
    if (removedCount === 0) {
      updateClearButtonState(currentQuery);
      return;
    }
    onClearTags(nextQuery, removedCount, clearBtn);
  };

  if (listEl) {
    listEl.addEventListener('click', handleClick);
  }
  if (clearBtn) {
    updateClearButtonState(getSearchQuery());
    clearBtn.addEventListener('click', handleClearClick);
  }

  return {
    render,
    refresh,
    updateSelectionHighlight,
    getState: () => ({ items: currentItems, showAll }),
    destroy: () => {
      if (listEl) {
        listEl.removeEventListener('click', handleClick);
      }
      if (clearBtn) {
        clearBtn.removeEventListener('click', handleClearClick);
      }
    }
  };
}
