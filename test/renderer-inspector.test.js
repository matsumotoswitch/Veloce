/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { appState } from '../src/renderer/renderer-state.js';
import { uiManager } from '../src/renderer/renderer-ui.js';
import {
  getInspectorSection,
  getInspectorTag,
  resetInspectorPools,
  clearMetadataUI,
  renderMultipleSelectionSummary,
  renderMetadata,
  initInspectorDelegation,
  resetInspectorDelegationForTest
} from '../src/renderer/renderer-inspector.js';

describe('renderer-inspector.js', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div id="right-pane">
        <div id="inspector-header">
          <div id="inspector-header-path" class="open-folder-btn" style="display: none;"></div>
        </div>
        <div id="inspector-content">
          <div id="inspector-empty" class="show"></div>
        </div>
      </div>
      <div id="static-file-info-table" style="display: block;"></div>
      <div id="file-info-empty" style="display: none;"></div>
      <input type="text" id="search-bar" />
    `;

    uiManager.elements.searchBar = document.getElementById('search-bar');
    resetInspectorPools();

    appState.selection = new Set();
    appState.totalCount = 100;
  });

  afterEach(() => {
    resetInspectorPools();
    resetInspectorDelegationForTest();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  describe('DOM Pool', () => {
    it('should reuse inspector sections from pool', () => {
      const sec1 = getInspectorSection();
      const sec2 = getInspectorSection();
      expect(sec1).not.toBe(sec2);

      resetInspectorPools();
      expect(sec1.root.style.display).toBe('none');

      const sec1Reused = getInspectorSection();
      expect(sec1Reused).toBe(sec1);
      expect(sec1Reused.root.style.display).toBe('block');
    });

    it('should reuse inspector tags from pool', () => {
      const tag1 = getInspectorTag();
      const tag2 = getInspectorTag();
      expect(tag1).not.toBe(tag2);

      resetInspectorPools();

      const tag1Reused = getInspectorTag();
      expect(tag1Reused).toBe(tag1);
    });
  });

  describe('clearMetadataUI', () => {
    it('should switch file info table to empty and hide header path', () => {
      const staticTable = document.getElementById('static-file-info-table');
      const emptyMsg = document.getElementById('file-info-empty');
      const headerPath = document.getElementById('inspector-header-path');
      const emptyInspector = document.getElementById('inspector-empty');

      headerPath.style.display = 'block';
      emptyInspector.classList.remove('show');

      clearMetadataUI();

      expect(staticTable.style.display).toBe('none');
      expect(emptyMsg.style.display).toBe('flex');
      expect(headerPath.style.display).toBe('none');
      expect(emptyInspector.classList.contains('show')).toBe(true);
    });
  });

  describe('renderMultipleSelectionSummary', () => {
    it('should render summary with count and shortcuts guide', async () => {
      appState.selection = new Set([1, 2, 3]);
      appState.totalCount = 10;

      await renderMultipleSelectionSummary();

      const headerPath = document.getElementById('inspector-header-path');
      expect(headerPath.style.display).toBe('block');
      expect(headerPath.innerHTML).toContain('3 / 10 件選択中 (30.0%)');

      const container = document.getElementById('inspector-content');
      const text = container.textContent;
      expect(text).toContain('複数選択概要');
      expect(text).toContain('ショートカット操作');
      expect(text).toContain('1 〜 5 : 一括レーティング');
    });
  });

  describe('renderMetadata', () => {
    it('should parse and render metadata sections into inspector-content', async () => {
      window.veloceAPI = {
        parseMetadata: vi.fn().mockResolvedValue({
          prompt: 'masterpiece, 1girl',
          negativePrompt: 'worst quality',
          width: 512,
          height: 768
        })
      };

      const file = { path: 'C:\\test\\image.png', width: 0, height: 0 };
      await renderMetadata(file);

      const container = document.getElementById('inspector-content');
      const headerPath = document.getElementById('inspector-header-path');

      expect(headerPath.style.display).toBe('block');
      expect(headerPath.innerHTML).toContain('C:\\test');

      const text = container.textContent;
      expect(text).toContain('プロンプト');
      expect(text).toContain('masterpiece');
      expect(text).toContain('1girl');

      delete window.veloceAPI;
    });

    it('should render unsupported/raw metadata with prompt-look raw-box class and reset inline styles', async () => {
      window.veloceAPI = {
        parseMetadata: vi.fn().mockResolvedValue({
          unrecognized_format_key: 'debug payload value'
        })
      };

      const file = { path: 'C:\\test\\unknown.png', width: 0, height: 0 };
      await renderMetadata(file);

      const container = document.getElementById('inspector-content');
      const rawBox = container.querySelector('.prompt-look.raw-box');
      expect(rawBox).not.toBeNull();
      expect(rawBox.className).toBe('prompt-look raw-box');
      expect(rawBox.style.fontFamily).toBe('');
      expect(rawBox.style.whiteSpace).toBe('');
      expect(rawBox.style.maxHeight).toBe('');
      expect(rawBox.textContent).toContain('unrecognized_format_key');

      delete window.veloceAPI;
    });

    it('should show copy button only on prompt and negative prompt sections and hide it on other parameter sections', async () => {
      window.veloceAPI = {
        convertFileSrc: vi.fn(p => p),
        parseMetadata: vi.fn().mockResolvedValue({
          source: 'NovelAI',
          prompt: '1girl, smile',
          negativePrompt: 'lowres, bad anatomy',
          width: 512,
          height: 768,
          params: {
            seed: 12345,
            steps: 28,
            sampler: 'k_euler',
            characterPrompts: [
              { prompt: 'girl 1', uc: 'bad', centers: [{ x: 0.5, y: 0.5 }] }
            ]
          }
        })
      };

      const file = { path: 'C:\\test\\chara.png', width: 512, height: 768 };
      await renderMetadata(file);

      const container = document.getElementById('inspector-content');
      const sections = container.querySelectorAll('.inspector-section-block');
      expect(sections.length).toBeGreaterThan(0);

      let verifiedPrompt = false;
      let verifiedParam = false;

      sections.forEach(sec => {
        const titleText = sec.querySelector('.inspector-title-wrapper span')?.textContent || '';
        const copyWrapper = sec.querySelector('.inspector-copy-wrapper');
        const isCopyVisible = copyWrapper && copyWrapper.style.display !== 'none';

        if (
          titleText === 'プロンプト' ||
          titleText === '除外したい要素' ||
          titleText === 'キャラクター 1 プロンプト' ||
          titleText === 'キャラクター 1 除外したい要素'
        ) {
          expect(isCopyVisible, `Copy button should be visible for "${titleText}"`).toBe(true);
          // プロンプト項目は diff-tag で囲われていること
          const tags = sec.querySelectorAll('.diff-tag');
          expect(tags.length, `Prompt section "${titleText}" should have diff-tag`).toBeGreaterThan(0);
          verifiedPrompt = true;
        } else {
          expect(isCopyVisible, `Copy button should be hidden for "${titleText}"`).toBe(false);
          // パラメータ項目（param-box）は diff-tag で囲われず直接テキスト表示されること
          const paramBox = sec.querySelector('.prompt-look.param-box');
          if (paramBox) {
            const innerTag = paramBox.querySelector('.diff-tag');
            expect(innerTag, `Parameter section "${titleText}" should NOT have diff-tag`).toBeNull();
            expect(paramBox.textContent.trim().length).toBeGreaterThan(0);
          }
          verifiedParam = true;
        }
      });

      expect(verifiedPrompt).toBe(true);
      expect(verifiedParam).toBe(true);

      delete window.veloceAPI;
    });

    it('should render metadataSource sublabel beside prompt with special class for Alpha Channel', async () => {
      window.veloceAPI = {
        parseMetadata: vi.fn().mockResolvedValue({
          prompt: '1girl, smile',
          metadata_source: 'Alpha Channel'
        })
      };

      const file = { path: 'D:\\stealth.png', width: 512, height: 512 };
      await renderMetadata(file);

      const container = document.getElementById('inspector-content');
      const sections = Array.from(container.querySelectorAll('.inspector-section-block'));
      const promptSec = sections.find(
        sec => sec.querySelector('.inspector-title-wrapper > span')?.textContent === 'プロンプト'
      );
      expect(promptSec).toBeDefined();

      const alphaTag = promptSec.querySelector('.sublabel-tag.sublabel-tag--alpha-channel');
      expect(alphaTag).not.toBeNull();
      expect(alphaTag.textContent).toBe('[Alpha Channel]');

      delete window.veloceAPI;
    });

    it('should render metadataSource sublabel beside prompt for PNG Chunks without alpha-channel class', async () => {
      window.veloceAPI = {
        parseMetadata: vi.fn().mockResolvedValue({
          prompt: '1girl, smile',
          metadata_source: 'PNG Chunks'
        })
      };

      const file = { path: 'D:\\normal.png', width: 512, height: 512 };
      await renderMetadata(file);

      const container = document.getElementById('inspector-content');
      const sections = Array.from(container.querySelectorAll('.inspector-section-block'));
      const promptSec = sections.find(
        sec => sec.querySelector('.inspector-title-wrapper > span')?.textContent === 'プロンプト'
      );
      expect(promptSec).toBeDefined();

      const chunkTag = promptSec.querySelector('.sublabel-tag');
      expect(chunkTag).not.toBeNull();
      expect(chunkTag.classList.contains('sublabel-tag--alpha-channel')).toBe(false);
      expect(chunkTag.classList.contains('sublabel-tag--muted')).toBe(true);
      expect(chunkTag.textContent).toBe('[PNG Chunks]');

      delete window.veloceAPI;
    });

    it('should highlight chips matching exclude query terms (-tag) and show custom tooltip hints without native title across DOM Pool reuse', async () => {
      uiManager.elements.searchBar.value = '1girl, -lowres';
      const showTooltipSpy = vi.spyOn(uiManager, 'showCustomTooltip');
      const hideTooltipSpy = vi.spyOn(uiManager, 'hideCustomTooltip');
      window.veloceAPI = {
        parseMetadata: vi.fn().mockResolvedValue({
          prompt: '1girl, smile',
          negativePrompt: 'lowres, blurry'
        })
      };

      await renderMetadata({ path: 'C:\\test\\highlight.png', width: 512, height: 512 });

      const container = document.getElementById('inspector-content');
      const sections = Array.from(container.querySelectorAll('.inspector-section-block'));
      const promptSec = sections.find(
        sec => sec.querySelector('.inspector-title-wrapper > span')?.textContent === 'プロンプト'
      );
      const ucSec = sections.find(
        sec => sec.querySelector('.inspector-title-wrapper > span')?.textContent === '除外したい要素'
      );

      expect(promptSec).toBeDefined();
      expect(ucSec).toBeDefined();

      const promptChips = Array.from(promptSec.querySelectorAll('.diff-tag'));
      const ucChips = Array.from(ucSec.querySelectorAll('.diff-tag'));

      expect(promptChips[0].classList.contains('search-match')).toBe(true);
      expect(promptChips[0].hasAttribute('title')).toBe(false);
      expect(promptChips[0].dataset.tooltip).toBe('クリックでコピー / Shift+クリックでフィルタ切替');
      expect(promptChips[0].dataset.filterMode).toBe('include');

      // 除外語 (-lowres) に一致する UC チップもハイライト対象になること
      expect(ucChips[0].classList.contains('search-match')).toBe(true);
      expect(ucChips[0].innerHTML).toContain('<mark class="search-highlight">lowres</mark>');
      expect(ucChips[0].hasAttribute('title')).toBe(false);
      expect(ucChips[0].dataset.tooltip).toBe('クリックでコピー / Shift+クリックで除外切替');
      expect(ucChips[0].dataset.filterMode).toBe('exclude');

      // ホバー（mousemove）で Veloce 共通カスタムツールチップが表示されること
      promptChips[0].dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 120, clientY: 220 }));
      expect(showTooltipSpy).toHaveBeenCalledWith('クリックでコピー / Shift+クリックでフィルタ切替', 120, 220);

      ucChips[0].dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 140, clientY: 260 }));
      expect(showTooltipSpy).toHaveBeenCalledWith('クリックでコピー / Shift+クリックで除外切替', 140, 260);

      container.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 10, clientY: 10 }));
      expect(hideTooltipSpy).toHaveBeenCalled();

      // DOM Pool 再利用時に前のセクションのヒントが残留しないこと
      uiManager.elements.searchBar.value = '';
      window.veloceAPI.parseMetadata = vi.fn().mockResolvedValue({
        prompt: 'solo',
        negativePrompt: ''
      });
      await renderMetadata({ path: 'C:\\test\\reused.png', width: 512, height: 512 });

      const reusedPromptChip = container.querySelector('.inspector-section-block .diff-tag');
      expect(reusedPromptChip.textContent).toBe('solo');
      expect(reusedPromptChip.hasAttribute('title')).toBe(false);
      expect(reusedPromptChip.dataset.tooltip).toBe('クリックでコピー / Shift+クリックでフィルタ切替');
      expect(reusedPromptChip.dataset.filterMode).toBe('include');

      // 複数選択サマリー描画時はチップのヒントがクリアされていること
      appState.selection = new Set([0, 1]);
      await renderMultipleSelectionSummary();
      const summaryTags = container.querySelectorAll('.diff-tag');
      summaryTags.forEach(tag => {
        expect(tag.hasAttribute('title')).toBe(false);
        expect(tag.dataset.tooltip).toBeUndefined();
        expect(tag.dataset.nonFilterable).toBe('true');
      });

      delete window.veloceAPI;
    });

    it('should render 精密参照 section with structured items, costume checkboxes, strength bars, and dividers without copy button', async () => {
      window.veloceAPI = {
        parseMetadata: vi.fn().mockResolvedValue({
          prompt: '1girl',
          source: 'NovelAI Diffusion V5',
          params: {
            director_reference_descriptions: [
              { caption: { base_caption: 'character&style', char_captions: [] } },
              { caption: { base_caption: 'character&style_anyoutfit', char_captions: [] } },
              { caption: { base_caption: 'character_mainoutfit', char_captions: [] } },
              { caption: { base_caption: 'character', char_captions: [] } },
              { caption: { base_caption: 'style', char_captions: [] } },
              { caption: { base_caption: 'costume', char_captions: [] } },
              { caption: { base_caption: 'pose', char_captions: [] } }
            ],
            director_reference_strengths: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, null],
            director_reference_secondary_strengths: [0, 0, 0, 0, 0, 0, 0],
            director_reference_information_extracted: [1, 1, 1, 1, 1, 1, 1]
          }
        })
      };

      await renderMetadata({ path: 'C:\\test\\seed_780235799.png', width: 832, height: 1216 });

      const container = document.getElementById('inspector-content');
      const sections = Array.from(container.querySelectorAll('.inspector-section-block'));
      const prSec = sections.find(
        sec => sec.querySelector('.inspector-title-wrapper > span')?.textContent === '精密参照'
      );
      expect(prSec).toBeDefined();

      // コピーボタンは非表示、タグチップは含まれないこと
      const copyWrapper = prSec.querySelector('.inspector-copy-wrapper');
      expect(copyWrapper.style.display).toBe('none');
      const box = prSec.querySelector('.prompt-look.inspector-precise-ref-box');
      expect(box).not.toBeNull();
      expect(box.querySelector('.diff-tag')).toBeNull();

      // 参照7件に対し区切り線は件数-1（6本）であること
      const items = Array.from(box.querySelectorAll('.inspector-precise-ref-item'));
      const dividers = Array.from(box.querySelectorAll('.inspector-precise-ref-divider'));
      expect(items).toHaveLength(7);
      expect(dividers).toHaveLength(6);

      const expected = [
        { label: 'キャラクター&絵柄', costume: false, strength: '強度：0.1', width: '2%' },
        { label: 'キャラクター&絵柄', costume: true, strength: '強度：0.2', width: '4%' },
        { label: 'キャラクター', costume: true, strength: '強度：0.3', width: '6%' },
        { label: 'キャラクター', costume: false, strength: '強度：0.4', width: '8%' },
        { label: 'スタイル', costume: null, strength: '強度：0.5', width: '10%' },
        { label: 'コスチューム', costume: null, strength: '強度：0.6', width: '12%' },
        { label: 'pose', costume: null, strength: '強度：―', width: '0%' }
      ];

      items.forEach((item, idx) => {
        const exp = expected[idx];
        expect(item.querySelector('.inspector-precise-ref-heading')?.textContent).toBe(exp.label);

        const costumeRow = item.querySelector('.inspector-precise-ref-costume');
        if (exp.costume === null) {
          expect(costumeRow).toBeNull();
        } else {
          expect(costumeRow).not.toBeNull();
          expect(costumeRow.classList.contains('custom-checkbox-wrapper')).toBe(true);
          const cb = costumeRow.querySelector('input[type="checkbox"]');
          expect(cb).not.toBeNull();
          expect(cb.disabled).toBe(true);
          expect(cb.checked).toBe(exp.costume);
          expect(costumeRow.querySelector('.custom-checkbox')).not.toBeNull();
          expect(costumeRow.querySelector('.inspector-precise-ref-costume-label')?.textContent).toBe('衣装');
        }

        expect(item.querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe(exp.strength);
        expect(item.querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe(exp.width);
      });

      // 通常生成画像では「精密参照」セクションが表示されないこと
      window.veloceAPI.parseMetadata = vi.fn().mockResolvedValue({
        prompt: '1girl',
        source: 'NovelAI Diffusion V5',
        params: {
          director_reference_descriptions: null,
          director_reference_strengths: null
        }
      });
      await renderMetadata({ path: 'C:\\test\\normal.png', width: 832, height: 1216 });
      const normalSections = Array.from(container.querySelectorAll('.inspector-section-block'))
        .filter(sec => sec.style.display !== 'none');
      expect(
        normalSections.some(sec => sec.querySelector('.inspector-title-wrapper > span')?.textContent === '精密参照')
      ).toBe(false);

      delete window.veloceAPI;
    });

    it('should render Vibe Transfer structured box with strength/info bars, conditional subheadings, and dividers', async () => {
      // 1件のみ・情報抽出量空配列（seed 3900526869 形状）
      window.veloceAPI = {
        parseMetadata: vi.fn().mockResolvedValue({
          prompt: '1girl',
          source: 'NovelAI Diffusion V4.5',
          params: {
            request_type: 'PromptGenerateRequest',
            reference_strength_multiple: [0.6],
            reference_information_extracted_multiple: []
          }
        })
      };

      await renderMetadata({ path: 'C:\\test\\seed_3900526869.png', width: 832, height: 1216 });

      const container = document.getElementById('inspector-content');
      const getVisibleSection = (title) => Array.from(container.querySelectorAll('.inspector-section-block'))
        .filter(sec => sec.style.display !== 'none')
        .find(sec => sec.querySelector('.inspector-title-wrapper > span')?.textContent === title);

      const singleVibeSec = getVisibleSection('Vibe Transfer');
      expect(singleVibeSec).toBeDefined();
      expect(singleVibeSec.querySelector('.inspector-copy-wrapper').style.display).toBe('none');
      const singleBox = singleVibeSec.querySelector('.prompt-look.inspector-vibe-transfer-box');
      expect(singleBox).not.toBeNull();
      expect(singleBox.querySelectorAll('.inspector-precise-ref-item')).toHaveLength(1);
      expect(singleBox.querySelectorAll('.inspector-precise-ref-divider')).toHaveLength(0);
      expect(singleBox.querySelector('.inspector-precise-ref-heading')).toBeNull();
      const singleRows = Array.from(singleBox.querySelectorAll('.inspector-precise-ref-strength-row'));
      expect(singleRows).toHaveLength(1);
      expect(singleRows[0].querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('強さ：0.6');
      expect(singleRows[0].querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('60%');

      // 複数件・情報抽出量あり
      window.veloceAPI.parseMetadata = vi.fn().mockResolvedValue({
        prompt: '1girl',
        source: 'NovelAI Diffusion V4.5',
        params: {
          request_type: 'PromptGenerateRequest',
          reference_strength_multiple: [0.6, 0.3],
          reference_information_extracted_multiple: [1, 0.5]
        }
      });

      await renderMetadata({ path: 'C:\\test\\vibe_multi.png', width: 832, height: 1216 });

      const multiVibeSec = getVisibleSection('Vibe Transfer');
      const multiBox = multiVibeSec.querySelector('.prompt-look.inspector-vibe-transfer-box.has-info-extracted');
      expect(multiBox).not.toBeNull();
      const items = Array.from(multiBox.querySelectorAll('.inspector-precise-ref-item'));
      expect(items).toHaveLength(2);
      expect(multiBox.querySelectorAll('.inspector-precise-ref-divider')).toHaveLength(1);

      expect(items[0].querySelector('.inspector-precise-ref-heading')?.textContent).toBe('参照 1');
      const rows0 = Array.from(items[0].querySelectorAll('.inspector-precise-ref-strength-row'));
      expect(rows0).toHaveLength(2);
      expect(rows0[0].querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('強さ：0.6');
      expect(rows0[0].querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('60%');
      expect(rows0[1].querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('情報抽出量：1');
      expect(rows0[1].querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('100%');

      expect(items[1].querySelector('.inspector-precise-ref-heading')?.textContent).toBe('参照 2');
      const rows1 = Array.from(items[1].querySelectorAll('.inspector-precise-ref-strength-row'));
      expect(rows1).toHaveLength(2);
      expect(rows1[0].querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('強さ：0.3');
      expect(rows1[0].querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('30%');
      expect(rows1[1].querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('情報抽出量：0.5');
      expect(rows1[1].querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('50%');

      delete window.veloceAPI;
    });

    it('should render Img2Img structured box with strength/noise bars and seed row, omitting null rows and legacy param rows', async () => {
      window.veloceAPI = {
        parseMetadata: vi.fn().mockResolvedValue({
          prompt: '1girl',
          source: 'NovelAI Diffusion V4.5',
          params: {
            request_type: 'Img2ImgRequest',
            strength: 0.7,
            noise: 0.05,
            extra_noise_seed: 1993016503
          }
        })
      };

      await renderMetadata({ path: 'C:\\test\\seed_1993016504.png', width: 832, height: 1216 });

      const container = document.getElementById('inspector-content');
      const getVisibleSections = () => Array.from(container.querySelectorAll('.inspector-section-block'))
        .filter(sec => sec.style.display !== 'none');

      const visibleSections = getVisibleSections();
      const titles = visibleSections.map(sec => sec.querySelector('.inspector-title-wrapper > span')?.textContent);
      expect(titles).toContain('Img2Img');
      expect(titles).not.toContain('強度');
      expect(titles).not.toContain('ノイズ');
      expect(titles).not.toContain('追加ノイズシード');

      const img2imgSec = visibleSections.find(
        sec => sec.querySelector('.inspector-title-wrapper > span')?.textContent === 'Img2Img'
      );
      expect(img2imgSec.querySelector('.inspector-copy-wrapper').style.display).toBe('none');
      const box = img2imgSec.querySelector('.prompt-look.inspector-img2img-box');
      expect(box).not.toBeNull();

      const barRows = Array.from(box.querySelectorAll('.inspector-precise-ref-strength-row'));
      expect(barRows).toHaveLength(2);
      expect(barRows[0].querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('強度：0.7');
      expect(barRows[0].querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('70%');
      expect(barRows[1].querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('ノイズ：0.05');
      expect(barRows[1].querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('5%');
      expect(box.querySelector('.inspector-img2img-seed-row')?.textContent).toBe('追加ノイズシード：1993016503');

      // null 項目は行自体を省略すること
      window.veloceAPI.parseMetadata = vi.fn().mockResolvedValue({
        prompt: '1girl',
        source: 'NovelAI Diffusion V4.5',
        params: {
          request_type: 'Img2ImgRequest',
          strength: 0.4,
          noise: null,
          extra_noise_seed: null
        }
      });

      await renderMetadata({ path: 'C:\\test\\img2img_partial.png', width: 832, height: 1216 });
      const partialSec = getVisibleSections().find(
        sec => sec.querySelector('.inspector-title-wrapper > span')?.textContent === 'Img2Img'
      );
      const partialBox = partialSec.querySelector('.prompt-look.inspector-img2img-box');
      expect(partialBox.querySelectorAll('.inspector-precise-ref-strength-row')).toHaveLength(1);
      expect(partialBox.querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('強度：0.4');
      expect(partialBox.querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('40%');
      expect(partialBox.querySelector('.inspector-img2img-seed-row')).toBeNull();

      delete window.veloceAPI;
    });

    it('should show collapsed RAWメタデータ section only when embedded text exists, lazily render entries on expand, copy fullText, and hide section when empty', async () => {
      resetInspectorDelegationForTest();
      const longEncoded = 'X'.repeat(260);
      const commentJson = JSON.stringify({ prompt: '1girl', reference_image_multiple: [longEncoded] });
      const getRawMetadata = vi.fn().mockResolvedValue({
        format: 'PNG',
        entries: [
          { label: 'Title', kind: 'tEXt', text: 'AI generated image' },
          { label: 'Comment', kind: 'tEXt', text: commentJson }
        ]
      });

      window.veloceAPI = {
        parseMetadata: vi.fn().mockResolvedValue({
          prompt: '1girl',
          source: 'NovelAI Diffusion V5',
          params: {}
        }),
        getRawMetadata
      };

      await renderMetadata({ path: 'C:\\test\\raw_sample.png', width: 832, height: 1216 });

      // 埋め込みテキストがある画像では末尾（スペーサー直前）に折りたたみ状態で追加されること
      await vi.waitFor(() => {
        expect(document.getElementById('inspector-raw-metadata-section')).not.toBeNull();
      });
      const rawSec = document.getElementById('inspector-raw-metadata-section');
      const spacer = document.getElementById('inspector-bottom-spacer');
      expect(rawSec.nextElementSibling).toBe(spacer);

      const toggleBtn = rawSec.querySelector('.inspector-raw-meta-toggle');
      const bodyEl = rawSec.querySelector('.inspector-raw-meta-body');
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
      expect(bodyEl.classList.contains('is-hidden')).toBe(true);
      // 折りたたみ時点では本文 DOM は未構築であること（遅延描画）
      expect(bodyEl.children.length).toBe(0);

      // 展開で2エントリが描画され、長い値は省略表示・コピーは全文であること
      toggleBtn.click();
      expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
      expect(bodyEl.classList.contains('is-hidden')).toBe(false);

      const entries = Array.from(bodyEl.querySelectorAll('.inspector-raw-meta-entry'));
      expect(entries).toHaveLength(2);
      expect(entries[0].querySelector('.inspector-raw-meta-entry-label')?.textContent).toBe('Title');
      expect(entries[0].querySelector('.inspector-raw-meta-entry-kind')?.textContent).toBe('tEXt');
      expect(entries[0].querySelector('.inspector-raw-meta-pre')?.textContent).toBe('AI generated image');

      const commentPre = entries[1].querySelector('.inspector-raw-meta-pre');
      const commentCopyBtn = entries[1].querySelector('.diff-copy-btn');
      expect(commentPre.textContent).toContain(`${'X'.repeat(80)}…（全260文字）`);
      expect(commentPre.textContent).not.toContain(longEncoded);
      expect(commentCopyBtn.getAttribute('data-copy-text')).toContain(longEncoded);

      // 同じ画像を再描画してもキャッシュが使われ、IPC は再呼び出しされず折りたたみに戻ること
      await renderMetadata({ path: 'C:\\test\\raw_sample.png', width: 832, height: 1216 });
      expect(getRawMetadata).toHaveBeenCalledTimes(1);
      const cachedRawSec = document.getElementById('inspector-raw-metadata-section');
      expect(cachedRawSec).not.toBeNull();
      expect(cachedRawSec.querySelector('.inspector-raw-meta-toggle')?.getAttribute('aria-expanded')).toBe('false');

      // 埋め込みテキストが無い画像（entries: []）では RAWメタデータ セクション自体が表示されないこと
      getRawMetadata.mockResolvedValueOnce({ format: 'JPEG', entries: [] });
      await renderMetadata({ path: 'C:\\test\\photo_no_meta.jpg', width: 1000, height: 800 });
      await vi.waitFor(() => {
        expect(getRawMetadata).toHaveBeenCalledWith('C:\\test\\photo_no_meta.jpg');
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(document.getElementById('inspector-raw-metadata-section')).toBeNull();

      // 非対象拡張子（MP4 等）では IPC も呼ばずセクションも出ないこと
      await renderMetadata({ path: 'C:\\test\\movie.mp4', width: 1280, height: 720 });
      expect(getRawMetadata).toHaveBeenCalledTimes(2);
      expect(document.getElementById('inspector-raw-metadata-section')).toBeNull();

      // clearMetadataUI で RAW セクションが確実に除去されること
      await renderMetadata({ path: 'C:\\test\\raw_sample.png', width: 832, height: 1216 });
      expect(document.getElementById('inspector-raw-metadata-section')).not.toBeNull();
      clearMetadataUI();
      expect(document.getElementById('inspector-raw-metadata-section')).toBeNull();

      delete window.veloceAPI;
    });

    it('should restore prompt copy button after renderMultipleSelectionSummary reuses pooled sections', async () => {
      resetInspectorDelegationForTest();
      const writeText = vi.fn().mockResolvedValue(undefined);
      const origClipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true
      });

      const container = document.getElementById('inspector-content');
      const findVisibleSection = (title) => Array.from(container.querySelectorAll('.inspector-section-block'))
        .filter(sec => sec.style.display !== 'none')
        .find(sec => sec.querySelector('.inspector-title-wrapper > span')?.textContent === title);

      try {
        // 1. 単一メタデータを描画して DOM Pool にコピーボタン付きセクションを生成
        window.veloceAPI = {
          parseMetadata: vi.fn().mockResolvedValue({
            source: 'NovelAI',
            prompt: 'masterpiece, 1girl, blue eyes',
            negativePrompt: 'lowres, bad anatomy',
            width: 512,
            height: 768
          })
        };
        await renderMetadata({ path: 'C:\\test\\first.png', width: 512, height: 768 });

        const initialPromptSec = findVisibleSection('プロンプト');
        expect(initialPromptSec).toBeDefined();
        expect(initialPromptSec.querySelector('.inspector-copy-wrapper .diff-copy-btn')).not.toBeNull();

        // 2. 複数選択概要を経由（DOM Pool 先頭2セクションの copyWrapper がクリアされる）
        appState.selection = new Set([0, 1, 2]);
        appState.totalCount = 10;
        await renderMultipleSelectionSummary();
        expect(findVisibleSection('複数選択概要')).toBeDefined();
        expect(findVisibleSection('ショートカット操作')).toBeDefined();

        // 3. 単一メタデータへ戻した際、プロンプト欄のコピーボタンが再生成され全文コピーできること
        window.veloceAPI.parseMetadata = vi.fn().mockResolvedValue({
          source: 'NovelAI',
          prompt: 'solo, smile, outdoors',
          negativePrompt: 'worst quality',
          width: 512,
          height: 768
        });
        await renderMetadata({ path: 'C:\\test\\second.png', width: 512, height: 768 });

        const restoredPromptSec = findVisibleSection('プロンプト');
        expect(restoredPromptSec).toBeDefined();
        const promptCopyWrapper = restoredPromptSec.querySelector('.inspector-copy-wrapper');
        expect(promptCopyWrapper.style.display).toBe('flex');
        const promptCopyBtn = promptCopyWrapper.querySelector('.diff-copy-btn');
        expect(promptCopyBtn).not.toBeNull();
        expect(promptCopyBtn.getAttribute('data-copy-text')).toBe('solo, smile, outdoors');

        const restoredUcSec = findVisibleSection('除外したい要素');
        expect(restoredUcSec).toBeDefined();
        const ucCopyBtn = restoredUcSec.querySelector('.inspector-copy-wrapper .diff-copy-btn');
        expect(ucCopyBtn).not.toBeNull();
        expect(ucCopyBtn.getAttribute('data-copy-text')).toBe('worst quality');

        // ボタンクリックでプロンプト全文がクリップボードへ書き込まれること
        promptCopyBtn.click();
        await vi.waitFor(() => {
          expect(writeText).toHaveBeenCalledWith('solo, smile, outdoors');
        });
      } finally {
        if (origClipboardDesc) {
          Object.defineProperty(navigator, 'clipboard', origClipboardDesc);
        } else {
          delete navigator.clipboard;
        }
        delete window.veloceAPI;
      }
    });

    it('should restore prompt copy button after unsupported metadata format reuses pooled section', async () => {
      const container = document.getElementById('inspector-content');
      const findVisibleSection = (title) => Array.from(container.querySelectorAll('.inspector-section-block'))
        .filter(sec => sec.style.display !== 'none')
        .find(sec => sec.querySelector('.inspector-title-wrapper > span')?.textContent === title);

      try {
        window.veloceAPI = {
          parseMetadata: vi.fn().mockResolvedValue({
            prompt: '1girl, standing',
            width: 512,
            height: 768
          })
        };
        await renderMetadata({ path: 'C:\\test\\normal1.png', width: 512, height: 768 });
        expect(findVisibleSection('プロンプト')?.querySelector('.inspector-copy-wrapper .diff-copy-btn')).not.toBeNull();

        // 未対応メタデータ形式セクションを経由
        window.veloceAPI.parseMetadata = vi.fn().mockResolvedValue({
          unrecognized_format_key: 'raw payload'
        });
        await renderMetadata({ path: 'C:\\test\\unknown.png', width: 0, height: 0 });
        expect(findVisibleSection('未対応のメタデータ形式')).toBeDefined();

        // 通常の単一メタデータへ戻した際、コピーボタンが復元されること
        window.veloceAPI.parseMetadata = vi.fn().mockResolvedValue({
          prompt: '1girl, sitting, hat',
          width: 512,
          height: 768
        });
        await renderMetadata({ path: 'C:\\test\\normal2.png', width: 512, height: 768 });

        const restoredPromptSec = findVisibleSection('プロンプト');
        expect(restoredPromptSec).toBeDefined();
        const promptCopyWrapper = restoredPromptSec.querySelector('.inspector-copy-wrapper');
        expect(promptCopyWrapper.style.display).toBe('flex');
        const promptCopyBtn = promptCopyWrapper.querySelector('.diff-copy-btn');
        expect(promptCopyBtn).not.toBeNull();
        expect(promptCopyBtn.getAttribute('data-copy-text')).toBe('1girl, sitting, hat');
      } finally {
        delete window.veloceAPI;
      }
    });
  });

  describe('initInspectorDelegation & Header Path Context Menu', () => {
    it('should trigger contextMenuManager.show when right-clicking header path after renderMetadata', async () => {
      resetInspectorDelegationForTest();
      const mockCmm = { show: vi.fn() };
      window.contextMenuManager = mockCmm;

      window.veloceAPI = {
        parseMetadata: vi.fn().mockResolvedValue({})
      };

      const file = { path: 'D:\\Photos\\Landscape\\mountain.png', width: 100, height: 100 };
      await renderMetadata(file);

      const headerPath = document.getElementById('inspector-header-path');
      expect(headerPath.getAttribute('data-path')).toBe('D:\\Photos\\Landscape\\mountain.png');

      const event = new MouseEvent('contextmenu', { bubbles: true, clientX: 200, clientY: 300 });
      headerPath.dispatchEvent(event);

      expect(mockCmm.show).toHaveBeenCalledWith(
        'inspector-header',
        { targetFolder: { path: 'D:\\Photos\\Landscape', name: 'Landscape' }, isRoot: false },
        200,
        300
      );

      delete window.contextMenuManager;
      delete window.veloceAPI;
    });
  });

  describe('Async Race Condition Sequence Guard (Phase 3)', () => {
    it('should discard stale async metadata responses when rapid file selection occurs', async () => {
      let resolveFirstCall;
      const firstCallPromise = new Promise((resolve) => {
        resolveFirstCall = resolve;
      });

      window.veloceAPI = {
        parseMetadata: vi.fn((path) => {
          if (path.includes('fileA')) {
            // fileA は非同期で遅延解決する
            return firstCallPromise;
          }
          // fileB は即時解決する
          return Promise.resolve({
            prompt: 'Prompt for file B',
            source: 'NovelAI'
          });
        })
      };

      const fileA = { path: 'C:\\images\\fileA.png', width: 512, height: 512 };
      const fileB = { path: 'C:\\images\\fileB.png', width: 512, height: 512 };

      // 1. fileA をリクエスト（非同期待機中）
      const p1 = renderMetadata(fileA);

      // 2. 直後に fileB をリクエスト（即時完了）
      const p2 = renderMetadata(fileB);
      await p2;

      const headerPath = document.getElementById('inspector-header-path');
      expect(headerPath.getAttribute('data-path')).toBe('C:\\images\\fileB.png');

      const container = document.getElementById('inspector-content');
      const getPromptText = () => {
        const sections = Array.from(container.querySelectorAll('.inspector-section-block'));
        const promptSec = sections.find(
          sec => sec.querySelector('.inspector-title-wrapper > span')?.textContent === 'プロンプト'
        );
        return promptSec ? promptSec.querySelector('.prompt-look')?.textContent : null;
      };

      expect(getPromptText()).toBe('Prompt for file B');

      // 3. 遅れて fileA のレスポンスを解決
      resolveFirstCall({
        prompt: 'Old Prompt for file A',
        source: 'NovelAI'
      });
      await p1;

      // 4. fileA の遅延結果によって fileB の表示が上書きされていないこと
      expect(headerPath.getAttribute('data-path')).toBe('C:\\images\\fileB.png');
      expect(getPromptText()).toBe('Prompt for file B');

      delete window.veloceAPI;
    });
  });
});
