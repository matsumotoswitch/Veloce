import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  TAG_FREQUENCY_INITIAL_LIMIT,
  parseActiveIncludeTags,
  hasMatchingTagsInQuery,
  removeMatchingTagsFromQuery,
  sortTagFrequencies,
  formatTagCount,
  createTagFrequencyController
} from '../src/renderer/renderer-tag-frequency.js';
import { toggleTagInQuery } from '../src/renderer/renderer-toolbar.js';

describe('Tag Frequency Panel (renderer-tag-frequency.js)', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="tag-frequency-list"></div>';
  });

  describe('Pure helpers', () => {
    it('parseActiveIncludeTags should extract positive normalized tags and ignore exclude terms', () => {
      const active = parseActiveIncludeTags('1girl, Long_Hair, -lowres,  大淀 , -bad hands, -');
      expect(active.has('1girl')).toBe(true);
      expect(active.has('long hair')).toBe(true);
      expect(active.has('大淀')).toBe(true);
      expect(active.has('lowres')).toBe(false);
      expect(active.has('bad hands')).toBe(false);
      expect(active.size).toBe(3);
    });

    it('sortTagFrequencies should sort by count descending then tag name ascending', () => {
      const sorted = sortTagFrequencies([
        { tag: '明石', count: 5 },
        { tag: '1girl', count: 10 },
        { tag: '大淀', count: 5 },
        { tag: 'blue sky', count: 5 },
        { tag: 'Alpha', count: 5 }
      ]);
      expect(sorted).toEqual([
        { tag: '1girl', count: 10 },
        { tag: 'Alpha', count: 5 },
        { tag: 'blue sky', count: 5 },
        { tag: '大淀', count: 5 },
        { tag: '明石', count: 5 }
      ]);
    });

    it('formatTagCount should format integers with comma separators', () => {
      expect(formatTagCount(0)).toBe('0');
      expect(formatTagCount(1234)).toBe((1234).toLocaleString());
      expect(formatTagCount(1000000)).toBe((1000000).toLocaleString());
    });

    it('removeMatchingTagsFromQuery should remove only matching include tags and preserve exclude and non-tag terms', () => {
      const items = [
        { tag: '1girl', count: 10 },
        { tag: 'long hair', count: 8 },
        { tag: '大淀', count: 5 },
        { tag: 'lowres', count: 2 }
      ];

      // 一致する包含語のみ除かれ、除外語（-lowres）と非タグ語（IMG_001）が順序を保って残ること
      const res = removeMatchingTagsFromQuery('IMG_001, 1girl, -lowres, 大淀, custom_file', items);
      expect(res).toEqual({
        nextQuery: 'IMG_001, -lowres, custom_file',
        removedCount: 2
      });
    });

    it('removeMatchingTagsFromQuery should normalize case, underscores, and whitespace when matching', () => {
      const items = [
        { tag: 'long_hair', count: 4 },
        { tag: 'Blue Sky', count: 3 }
      ];

      const res = removeMatchingTagsFromQuery('LONG  HAIR, blue_sky, -Long_Hair, portrait.png', items);
      expect(res).toEqual({
        nextQuery: '-Long_Hair, portrait.png',
        removedCount: 2
      });
    });

    it('removeMatchingTagsFromQuery should return the original query unchanged when no tags match', () => {
      const items = [
        { tag: '1girl', count: 10 },
        { tag: 'solo', count: 7 }
      ];

      // 除外語のみ・非タグ語のみの場合は元の表記のまま変わらないこと
      const original = '  IMG_2026 , -1girl ,  -solo ';
      expect(removeMatchingTagsFromQuery(original, items)).toEqual({
        nextQuery: original,
        removedCount: 0
      });

      // 結果が空（items が空）の場合も変わらないこと
      expect(removeMatchingTagsFromQuery('nonexistent_tag', [])).toEqual({
        nextQuery: 'nonexistent_tag',
        removedCount: 0
      });

      // 空文字の場合
      expect(removeMatchingTagsFromQuery('', items)).toEqual({
        nextQuery: '',
        removedCount: 0
      });
    });

    it('hasMatchingTagsInQuery should reflect whether any include term matches the full items list', () => {
      const items = [
        { tag: '1girl', count: 10 },
        { tag: 'long_hair', count: 4 }
      ];

      expect(hasMatchingTagsInQuery('Long Hair, -1girl', items)).toBe(true);
      expect(hasMatchingTagsInQuery('-1girl, IMG_001', items)).toBe(false);
      expect(hasMatchingTagsInQuery('nonexistent', items)).toBe(false);
      expect(hasMatchingTagsInQuery('', items)).toBe(false);
      expect(hasMatchingTagsInQuery('1girl', [])).toBe(false);
    });
  });

  describe('createTagFrequencyController DOM Pool, paging, facet toggle & XSS safety', () => {
    it('should cap initial display to 30 items and expand all on clicking もっと見る without extra IPC', async () => {
      const listEl = document.getElementById('tag-frequency-list');
      const items = Array.from({ length: 45 }, (_, idx) => ({
        tag: `tag_${String(idx + 1).padStart(2, '0')}`,
        count: 100 - idx
      }));
      const fetchSpy = vi.fn().mockResolvedValue(items);

      const ctrl = createTagFrequencyController({
        listEl,
        getSearchQuery: () => '',
        fetchTagFrequencies: fetchSpy
      });

      await ctrl.refresh({ resetExpand: true });

      const visibleRows = Array.from(listEl.querySelectorAll('.tag-frequency-item'))
        .filter(el => el.style.display !== 'none');
      expect(visibleRows.length).toBe(TAG_FREQUENCY_INITIAL_LIMIT);
      expect(visibleRows[0].children[0].textContent).toBe('tag_01');
      expect(visibleRows[0].children[1].textContent).toBe('100');

      const moreBtn = listEl.querySelector('.tag-frequency-more-btn');
      expect(moreBtn).not.toBeNull();
      expect(moreBtn.style.display).not.toBe('none');
      expect(moreBtn.textContent).toContain('もっと見る');
      expect(moreBtn.textContent).toContain('15');

      // クリックで全件展開（追加の IPC は走らない）
      moreBtn.click();
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      const allVisibleRows = Array.from(listEl.querySelectorAll('.tag-frequency-item'))
        .filter(el => el.style.display !== 'none');
      expect(allVisibleRows.length).toBe(45);
      expect(moreBtn.style.display).toBe('none');

      // フォルダ／タブ切替時の resetExpand: true で再び 30 件上限に戻る
      await ctrl.refresh({ resetExpand: true });
      const resetVisibleRows = Array.from(listEl.querySelectorAll('.tag-frequency-item'))
        .filter(el => el.style.display !== 'none');
      expect(resetVisibleRows.length).toBe(TAG_FREQUENCY_INITIAL_LIMIT);
      expect(moreBtn.style.display).not.toBe('none');

      ctrl.destroy();
    });

    it('should highlight active search tags, toggle query on click, and recalculate counts on narrowed set', async () => {
      const listEl = document.getElementById('tag-frequency-list');
      const dataset = [
        { tags: ['1girl', '大淀'] },
        { tags: ['1girl', '明石'] },
        { tags: ['1girl', '大淀', '明石'] }
      ];
      let currentQuery = '';

      const computeMockFreq = () => {
        const terms = currentQuery
          .split(',')
          .map(t => t.trim().toLowerCase())
          .filter(Boolean);
        const filtered = dataset.filter(file => {
          const joined = file.tags.join(', ').toLowerCase();
          return terms.every(term => joined.includes(term));
        });
        const counts = new Map();
        for (const file of filtered) {
          for (const tag of file.tags) {
            counts.set(tag, (counts.get(tag) || 0) + 1);
          }
        }
        return sortTagFrequencies(
          Array.from(counts.entries()).map(([tag, count]) => ({ tag, count }))
        );
      };

      const ctrl = createTagFrequencyController({
        listEl,
        getSearchQuery: () => currentQuery,
        fetchTagFrequencies: async () => computeMockFreq(),
        onToggleTag: (tag) => {
          currentQuery = toggleTagInQuery(currentQuery, tag, 'include');
        }
      });

      await ctrl.refresh({ resetExpand: true });
      let rows = Array.from(listEl.querySelectorAll('.tag-frequency-item'))
        .filter(el => el.style.display !== 'none');
      expect(rows.map(r => [r.dataset.tag, r.children[1].textContent, r.classList.contains('selected')])).toEqual([
        ['1girl', '3', false],
        ['大淀', '2', false],
        ['明石', '2', false]
      ]);

      // 「大淀」行をクリック -> クエリ追加＆再集計
      rows[1].click();
      expect(currentQuery).toBe('大淀');
      await ctrl.refresh();

      rows = Array.from(listEl.querySelectorAll('.tag-frequency-item'))
        .filter(el => el.style.display !== 'none');
      expect(rows.map(r => [r.dataset.tag, r.children[1].textContent, r.classList.contains('selected')])).toEqual([
        ['1girl', '2', false],
        ['大淀', '2', true],
        ['明石', '1', false]
      ]);

      // 「大淀」行を再クリック -> クエリ解除＆元の件数へ復帰
      rows[1].click();
      expect(currentQuery).toBe('');
      await ctrl.refresh();

      rows = Array.from(listEl.querySelectorAll('.tag-frequency-item'))
        .filter(el => el.style.display !== 'none');
      expect(rows.map(r => [r.dataset.tag, r.children[1].textContent, r.classList.contains('selected')])).toEqual([
        ['1girl', '3', false],
        ['大淀', '2', false],
        ['明石', '2', false]
      ]);

      ctrl.destroy();
    });

    it('should display empty state when no tags exist and reuse pooled DOM rows on re-render', async () => {
      const listEl = document.getElementById('tag-frequency-list');
      const ctrl = createTagFrequencyController({
        listEl,
        getSearchQuery: () => ''
      });

      ctrl.render([{ tag: '1girl', count: 5 }, { tag: 'solo', count: 3 }], '');
      const firstRowRef = listEl.querySelector('.tag-frequency-item');
      const emptyEl = listEl.querySelector('.tag-frequency-empty');
      expect(emptyEl.style.display).toBe('none');

      // 空集合を描画
      ctrl.render([], '');
      expect(emptyEl.style.display).toBe('');
      expect(emptyEl.textContent).toBe('タグはありません');
      expect(firstRowRef.style.display).toBe('none');

      // 再描画時に同じ DOM ノードが再利用されること
      ctrl.render([{ tag: 'new_tag', count: 1200 }], '');
      expect(emptyEl.style.display).toBe('none');
      expect(listEl.querySelector('.tag-frequency-item')).toBe(firstRowRef);
      expect(firstRowRef.children[0].textContent).toBe('new_tag');
      expect(firstRowRef.children[1].textContent).toBe((1200).toLocaleString());

      ctrl.destroy();
    });

    it('should sanitize untrusted tag names via textContent and prevent XSS injection', () => {
      const listEl = document.getElementById('tag-frequency-list');
      const ctrl = createTagFrequencyController({ listEl });
      const payload = '<img src=x onerror="alert(1)">';

      ctrl.render([{ tag: payload, count: 1 }], '');
      expect(listEl.querySelector('img')).toBeNull();
      const row = listEl.querySelector('.tag-frequency-item');
      expect(row.children[0].textContent).toBe(payload);

      ctrl.destroy();
    });

    it('should discard stale async refresh results when a newer refresh is triggered', async () => {
      const listEl = document.getElementById('tag-frequency-list');
      let resolveFirst;
      let resolveSecond;
      const fetchSpy = vi
        .fn()
        .mockImplementationOnce(() => new Promise(res => { resolveFirst = res; }))
        .mockImplementationOnce(() => new Promise(res => { resolveSecond = res; }));

      const ctrl = createTagFrequencyController({
        listEl,
        fetchTagFrequencies: fetchSpy
      });

      const p1 = ctrl.refresh();
      const p2 = ctrl.refresh();

      resolveSecond([{ tag: 'fresh', count: 7 }]);
      await p2;
      resolveFirst([{ tag: 'stale', count: 99 }]);
      await p1;

      const visibleRows = Array.from(listEl.querySelectorAll('.tag-frequency-item'))
        .filter(el => el.style.display !== 'none');
      expect(visibleRows.length).toBe(1);
      expect(visibleRows[0].dataset.tag).toBe('fresh');

      ctrl.destroy();
    });

    it('should enable clearBtn only when matching tags exist across all items (including beyond top 30) and clear only matching tags', async () => {
      document.body.innerHTML = `
        <button type="button" id="tag-frequency-clear-btn" class="icon-btn" disabled></button>
        <div id="tag-frequency-list"></div>
      `;
      const listEl = document.getElementById('tag-frequency-list');
      const clearBtn = document.getElementById('tag-frequency-clear-btn');

      // 35件のタグを用意（35番目の tag_35 は初期表示30件の外側）
      const fullItems = Array.from({ length: 35 }, (_, idx) => ({
        tag: `tag_${String(idx + 1).padStart(2, '0')}`,
        count: 50 - idx
      }));
      let currentQuery = '';
      const onClearSpy = vi.fn((nextQuery) => {
        currentQuery = nextQuery;
      });

      const ctrl = createTagFrequencyController({
        listEl,
        clearBtn,
        getSearchQuery: () => currentQuery,
        fetchTagFrequencies: async () => fullItems,
        onClearTags: onClearSpy
      });

      // 初期状態は無効
      expect(clearBtn.disabled).toBe(true);

      await ctrl.refresh({ resetExpand: true });
      expect(clearBtn.disabled).toBe(true);

      // 除外語やファイル名語のみの場合は無効のまま
      currentQuery = 'IMG_001, -tag_01';
      ctrl.updateSelectionHighlight(currentQuery);
      expect(clearBtn.disabled).toBe(true);

      // 初期30件の外側（35番目: tag_35）のタグを正規化一致（大文字＋スペース）で指定すると有効になる
      currentQuery = 'IMG_001, TAG 35, -tag_01';
      ctrl.updateSelectionHighlight(currentQuery);
      expect(clearBtn.disabled).toBe(false);

      // クリアボタン押下で tag_35 のみ除かれ、IMG_001 と -tag_01 は残る
      clearBtn.click();
      expect(onClearSpy).toHaveBeenCalledTimes(1);
      expect(onClearSpy).toHaveBeenCalledWith('IMG_001, -tag_01', 1, clearBtn);
      expect(currentQuery).toBe('IMG_001, -tag_01');

      // 再評価後は再び無効になる
      ctrl.updateSelectionHighlight(currentQuery);
      expect(clearBtn.disabled).toBe(true);

      // 空集合（フォルダ移動後など）では必ず無効になる
      currentQuery = 'tag_01';
      ctrl.render([], currentQuery);
      expect(clearBtn.disabled).toBe(true);

      ctrl.destroy();
    });
  });

  describe('HTML & CSS structure integration', () => {
    it('should declare tag-frequency section, clear button, and resizer-left-bottom in index.html and layout.css', () => {
      const html = fs.readFileSync(path.resolve(__dirname, '../src/index.html'), 'utf-8');
      const layoutCss = fs.readFileSync(path.resolve(__dirname, '../src/renderer/css/layout.css'), 'utf-8');

      expect(html).toContain('id="resizer-left-bottom"');
      expect(html).toContain('id="tag-frequency-section"');
      expect(html).toContain('<span class="pane-header-title">タグ頻度</span>');
      expect(html).toContain('id="tag-frequency-clear-btn"');
      expect(html).toContain('id="tag-frequency-list"');

      expect(layoutCss).toContain('#tag-frequency-section');
      expect(layoutCss).toContain('#tag-frequency-clear-btn');
      expect(layoutCss).toContain('justify-content: space-between');
      expect(layoutCss).toContain('--left-bottom-height');
      expect(layoutCss).toContain(':root[data-theme="light"] .tag-frequency-item.selected');
      expect(layoutCss).toContain(':root[data-theme="light"] .tag-frequency-item:hover:not(.selected)');
    });
  });
});
