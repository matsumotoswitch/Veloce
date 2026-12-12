import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getFullCssContent } from './helpers/css-helper.js';
import { viewerState } from '../src/viewer/viewer-state.js';
import {
  createMetadataOverlay,
  toggleMetadataOverlay,
  updateMetadataOverlay,
  applyViewerTheme
} from '../src/viewer/viewer.js';

describe('Viewer Metadata Overlay (A-4)', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <img id="viewer-img" src="asset://test.png" />
      <div id="window-filename-display"></div>
    `;

    viewerState.currentIndex = 0;
    viewerState.totalImages = 1;
    viewerState.currentImagePath = 'C:\\images\\test_character.png';
    viewerState.isMetadataVisible = false;

    window.veloceAPI = {
      parseMetadata: vi.fn(async (filePath) => {
        if (filePath.includes('empty')) {
          return null;
        }
        return {
          prompt: '1girl, masterpiece, solo, smile',
          negativePrompt: 'lowres, bad anatomy',
          params: {
            steps: 28,
            sampler: 'k_euler',
            scale: 7.0,
            seed: 123456789,
            width: 832,
            height: 1216
          }
        };
      }),
      closeWindow: vi.fn()
    };
  });

  afterEach(() => {
    const overlay = document.getElementById('viewer-metadata-overlay');
    if (overlay) overlay.remove();
    viewerState.isMetadataVisible = false;
    vi.restoreAllMocks();
  });

  it('createMetadataOverlay で DOM 要素が正しく構築され、重複する閉じるボタンが存在しないこと', () => {
    const overlay = createMetadataOverlay();
    expect(overlay).not.toBeNull();
    expect(overlay.id).toBe('viewer-metadata-overlay');

    const content = document.getElementById('viewer-metadata-content');
    expect(content).not.toBeNull();

    // ウィンドウコントロールとの重複を防ぐため個別閉じるボタンは存在しないこと
    const closeBtn = document.getElementById('viewer-metadata-close-btn');
    expect(closeBtn).toBeNull();

    const title = overlay.querySelector('.viewer-metadata-title');
    expect(title).not.toBeNull();
    expect(title.textContent).toBe('メタデータ');

    // 2回呼んでも多重生成されないこと
    const overlay2 = createMetadataOverlay();
    expect(overlay).toBe(overlay2);
  });

  it('オーバーレイ内のクリックイベントの伝播が停止されること', () => {
    const overlay = createMetadataOverlay();
    let bodyClicked = false;
    document.body.addEventListener('click', () => { bodyClicked = true; });

    const clickEvent = new MouseEvent('click', { bubbles: true });
    overlay.dispatchEvent(clickEvent);
    expect(bodyClicked).toBe(false);
  });

  it('toggleMetadataOverlay で表示状態がトグルされること', () => {
    expect(viewerState.isMetadataVisible).toBe(false);

    toggleMetadataOverlay();
    expect(viewerState.isMetadataVisible).toBe(true);
    const overlay = document.getElementById('viewer-metadata-overlay');
    expect(overlay.classList.contains('show')).toBe(true);

    toggleMetadataOverlay();
    expect(viewerState.isMetadataVisible).toBe(false);
    expect(overlay.classList.contains('show')).toBe(false);
  });

  it('toggleMetadataOverlay(false) で明示的に非表示にできること', () => {
    toggleMetadataOverlay(true);
    expect(viewerState.isMetadataVisible).toBe(true);

    toggleMetadataOverlay(false);
    expect(viewerState.isMetadataVisible).toBe(false);
  });

  it('updateMetadataOverlay でプロンプトタグやパラメータが正しく描画されること', async () => {
    viewerState.isMetadataVisible = true;
    toggleMetadataOverlay(true);

    await updateMetadataOverlay();

    const content = document.getElementById('viewer-metadata-content');
    expect(window.veloceAPI.parseMetadata).toHaveBeenCalledWith('C:\\images\\test_character.png');

    // ファイル名が表示されていること
    expect(content.textContent).toContain('test_character.png');

    // プロンプトタグがメイン画面と同一の .diff-tag で表示されていること
    const tags = content.querySelectorAll('.diff-tag');
    expect(tags.length).toBeGreaterThan(0);
    const tagTexts = Array.from(tags).map(t => t.textContent);
    expect(tagTexts).toContain('1girl');
    expect(tagTexts).toContain('masterpiece');

    // メイン画面と同一の prompt-look ボックスが使われていること
    const boxes = content.querySelectorAll('.prompt-look');
    expect(boxes.length).toBeGreaterThan(0);

    // コピーボタンがプロンプトセクションにのみ配置され、パラメータ等には存在しないこと
    const copyBtns = content.querySelectorAll('.diff-copy-btn');
    expect(copyBtns.length).toBeGreaterThan(0);

    const sections = content.querySelectorAll('.inspector-section-block');
    sections.forEach(sec => {
      const titleSpan = sec.querySelector('.inspector-title-wrapper span');
      const title = titleSpan ? titleSpan.textContent : '';
      const hasCopy = !!sec.querySelector('.diff-copy-btn');
      if (title === 'プロンプト' || title === '除外したい要素') {
        expect(hasCopy, `Copy button should exist for ${title}`).toBe(true);
      } else {
        expect(hasCopy, `Copy button should NOT exist for ${title}`).toBe(false);
      }
    });

    // パラメータ（Seed, Steps 等）が表示されていること
    expect(content.textContent).toContain('123456789');
    expect(content.textContent).toContain('k_euler');
    expect(content.textContent).toContain('28');

    // パラメータ項目（param-box）には四角い diff-tag が付いていないこと
    const paramBoxes = content.querySelectorAll('.prompt-look.param-box');
    expect(paramBoxes.length).toBeGreaterThan(0);
    paramBoxes.forEach(box => {
      expect(box.querySelector('.diff-tag')).toBeNull();
    });
  });

  it('コピーボタンをクリックしたときにセクション内容がクリップボードにコピーされること', async () => {
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn().mockResolvedValue(undefined)
      }
    });

    toggleMetadataOverlay(true);
    await updateMetadataOverlay();

    const copyBtn = document.querySelector('.diff-copy-btn');
    expect(copyBtn).not.toBeNull();

    const textToCopy = copyBtn.getAttribute('data-copy-text');
    expect(textToCopy).toBeTruthy();

    copyBtn.click();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(textToCopy);
  });

  it('タグチップをクリックしたときにそのタグがクリップボードにコピーされること', async () => {
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn().mockResolvedValue(undefined)
      }
    });

    toggleMetadataOverlay(true);
    await updateMetadataOverlay();

    const tag = document.querySelector('.diff-tag');
    expect(tag).not.toBeNull();

    const tagText = tag.textContent;
    tag.click();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(tagText);
  });

  it('メタデータが存在しない画像の場合は「メタデータが見つかりません」が表示されること', async () => {
    viewerState.currentImagePath = 'C:\\images\\empty.png';
    viewerState.isMetadataVisible = true;
    toggleMetadataOverlay(true);

    await updateMetadataOverlay();

    const content = document.getElementById('viewer-metadata-content');
    expect(content.textContent).toContain('メタデータが見つかりません');
  });

  it('I キー押下でオーバーレイの開閉がトグルされること', () => {
    expect(viewerState.isMetadataVisible).toBe(false);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i' }));
    expect(viewerState.isMetadataVisible).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'I' }));
    expect(viewerState.isMetadataVisible).toBe(false);
  });

  it('P キー押下ではオーバーレイの開閉がトグルされないこと（Iキーのみに統一）', () => {
    expect(viewerState.isMetadataVisible).toBe(false);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p' }));
    expect(viewerState.isMetadataVisible).toBe(false);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'P' }));
    expect(viewerState.isMetadataVisible).toBe(false);
  });

  it('オーバーレイ表示中であっても Escape キーを押すと closeWindow が呼ばれてビューア画面が閉じること', () => {
    toggleMetadataOverlay(true);
    expect(viewerState.isMetadataVisible).toBe(true);

    // Escape キー押下で常に closeWindow が呼ばれること
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(window.veloceAPI.closeWindow).toHaveBeenCalled();
  });

  it('オーバーレイヘッダーに重複する閉じるボタンが生成されないこと', () => {
    toggleMetadataOverlay(true);
    expect(viewerState.isMetadataVisible).toBe(true);

    // ウィンドウ右上の閉じるボタンと競合するため、オーバーレイヘッダー右上のボタンは廃止されていること
    const closeBtn = document.getElementById('viewer-metadata-close-btn');
    expect(closeBtn).toBeNull();
  });

  it('画像パスが切り替わった際に updateMetadataOverlay で新しい画像のメタデータが表示されること', async () => {
    toggleMetadataOverlay(true);
    await updateMetadataOverlay();

    const content = document.getElementById('viewer-metadata-content');
    expect(content.textContent).toContain('test_character.png');

    // 新しい画像に切り替え
    viewerState.currentImagePath = 'C:\\images\\second_character.png';
    window.veloceAPI.parseMetadata.mockResolvedValueOnce({
      prompt: 'scenery, sunset, sky',
      params: { steps: 30, sampler: 'ddim', seed: 99999 }
    });

    await updateMetadataOverlay();

    expect(window.veloceAPI.parseMetadata).toHaveBeenCalledWith('C:\\images\\second_character.png');
    expect(content.textContent).toContain('second_character.png');
    expect(content.textContent).toContain('sunset');
    expect(content.textContent).toContain('ddim');
    expect(content.textContent).toContain('99999');
  });

  it('style.css で #viewer-metadata-overlay, .viewer-metadata-content, .prompt-look に user-select: text が指定されていること', () => {
    const cssContent = getFullCssContent();

    // テキスト選択許可エリアに #viewer-metadata-overlay, .viewer-metadata-content, .prompt-look が含まれていること
    const textSelectMatch = cssContent.match(/\/\* --- テキスト選択・コピーを明示的に許可するエリア --- \*\/\s*([^\{]+)\{([^}]+)\}/);
    expect(textSelectMatch).not.toBeNull();
    const selectors = textSelectMatch[1];
    const styles = textSelectMatch[2];

    expect(selectors).toContain('#viewer-metadata-overlay');
    expect(selectors).toContain('.viewer-metadata-content');
    expect(selectors).toContain('.prompt-look');
    expect(styles).toContain('user-select: text');
    expect(styles).toContain('-webkit-user-select: text');

    // .prompt-look 単体にも user-select: text が指定されていること
    const promptLookMatch = cssContent.match(/\.prompt-look\s*\{([^}]+)\}/);
    expect(promptLookMatch).not.toBeNull();
    expect(promptLookMatch[1]).toContain('user-select: text');
  });

  it('ドラッグ等でテキスト選択が行われている状態では、個別タグのクリックコピーが抑制されること', async () => {
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn().mockResolvedValue(undefined)
      }
    });

    toggleMetadataOverlay(true);
    await updateMetadataOverlay();

    const tag = document.querySelector('.diff-tag');
    expect(tag).not.toBeNull();

    // テキスト選択状態をモック (non-collapsed, 文字列あり)
    const mockSelection = {
      isCollapsed: false,
      toString: () => '1girl, masterpiece'
    };
    vi.spyOn(window, 'getSelection').mockReturnValue(mockSelection);

    tag.click();
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();

    // 選択が解除された状態（collapsed）では正常にコピーされること
    window.getSelection.mockReturnValue({
      isCollapsed: true,
      toString: () => ''
    });

    tag.click();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(tag.textContent);
  });

  it('プロンプトボックス内のドラッグ選択コピー時に、タグがカンマ区切りでクリップボードに格納されること', async () => {
    toggleMetadataOverlay(true);
    await updateMetadataOverlay();

    const overlay = document.getElementById('viewer-metadata-overlay');
    const promptLook = Array.from(overlay.querySelectorAll('.prompt-look')).find(b => b.querySelectorAll('.diff-tag').length > 1);
    expect(promptLook).not.toBeNull();

    const tags = promptLook.querySelectorAll('.diff-tag');
    expect(tags.length).toBeGreaterThan(1);

    // 複数タグを含むクローンフラグメントを作成してモック
    const fragment = document.createDocumentFragment();
    const tag1 = document.createElement('span');
    tag1.className = 'diff-tag common';
    tag1.textContent = tags[0].textContent;
    const tag2 = document.createElement('span');
    tag2.className = 'diff-tag common';
    tag2.textContent = tags[1].textContent;
    fragment.appendChild(tag1);
    fragment.appendChild(tag2);

    const mockRange = {
      cloneContents: () => fragment
    };
    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      getRangeAt: () => mockRange
    });

    const clipboardDataMock = {
      setData: vi.fn()
    };
    const copyEvent = new Event('copy', { bubbles: true, cancelable: true });
    Object.assign(copyEvent, { clipboardData: clipboardDataMock });

    promptLook.dispatchEvent(copyEvent);

    expect(clipboardDataMock.setData).toHaveBeenCalledWith(
      'text/plain',
      `${tags[0].textContent}, ${tags[1].textContent}`
    );
    expect(copyEvent.defaultPrevented).toBe(true);
  });

  it('オーバーレイ上のマウス・ポインターイベントの伝播が停止されること', () => {
    toggleMetadataOverlay(true);
    const overlay = document.getElementById('viewer-metadata-overlay');

    for (const evtName of ['mousedown', 'mouseup', 'pointerdown', 'dblclick']) {
      const evt = new MouseEvent(evtName, { bubbles: true, cancelable: true });
      const stopSpy = vi.spyOn(evt, 'stopPropagation');
      overlay.dispatchEvent(evt);
      expect(stopSpy).toHaveBeenCalled();
    }
  });

  it('テキスト選択中に Ctrl+C を押したときは画像コピーをスキップし、テキストコピー通知が表示されること', () => {
    viewerState.currentImagePath = 'C:\\images\\test_character.png';
    window.veloceAPI.copyImageToClipboard = vi.fn();

    // テキスト選択がある状態
    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      toString: () => '1girl, masterpiece'
    });

    const keyEvent = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(keyEvent);

    // 画像のコピーAPIは呼ばれないこと
    expect(window.veloceAPI.copyImageToClipboard).not.toHaveBeenCalled();

    // トーストコンテナに「テキストをクリップボードにコピーしました」が表示されること
    const toastContainer = document.getElementById('toast-container');
    expect(toastContainer).not.toBeNull();
    expect(toastContainer.textContent).toContain('テキストをクリップボードにコピーしました');

    // 選択がない状態では画像コピーが実行されること
    window.getSelection.mockReturnValue({
      isCollapsed: true,
      toString: () => ''
    });

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(window.veloceAPI.copyImageToClipboard).toHaveBeenCalledWith('C:\\images\\test_character.png');
  });

  it('ビューアで copyImageToClipboard が失敗したときはエラートーストが表示されること', async () => {
    viewerState.currentImagePath = 'C:\\images\\broken_copy.jpg';
    window.veloceAPI.copyImageToClipboard = vi.fn().mockRejectedValue(new Error('decode error'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: true,
      toString: () => ''
    });

    try {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 0));

      const toastContainer = document.getElementById('toast-container');
      expect(toastContainer).not.toBeNull();
      const errorToast = toastContainer.querySelector('.toast-message.error');
      expect(errorToast).not.toBeNull();
      expect(errorToast.textContent).toContain('画像のコピーに失敗しました');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('キャラクター位置情報を持つ画像のメタデータオーバーレイをエラーなく正常に描画できること', async () => {
    window.veloceAPI.parseMetadata = vi.fn().mockResolvedValue({
      source: 'NovelAI',
      prompt: '2girls, high quality',
      negativePrompt: 'low quality',
      params: {
        use_coords: true,
        characterPrompts: [
          { prompt: 'girl 1', uc: '', centers: [{ x: 0.3, y: 0.5 }] },
          { prompt: 'girl 2', uc: '', centers: [{ x: 0.7, y: 0.5 }] }
        ]
      }
    });

    toggleMetadataOverlay(true);
    await updateMetadataOverlay();

    const content = document.getElementById('viewer-metadata-content');
    // 「メタデータの読み込みに失敗しました」が表示されていないこと
    expect(content.textContent).not.toContain('メタデータの読み込みに失敗しました');

    // 「位置」セクションが正常にレンダリングされていること
    const positionBlock = content.querySelector('.inspector-position-block');
    expect(positionBlock).not.toBeNull();

    // モードテキストが四角い diff-tag ではなく inspector-position-mode-text で表示されていること
    const modeTag = positionBlock.querySelector('.inspector-position-mode-text');
    expect(modeTag).not.toBeNull();
    expect(modeTag.textContent).toBe('カスタム');
    expect(positionBlock.querySelector('.inspector-position-mode-row .diff-tag')).toBeNull();

    // 座標リストが正常に存在すること
    const coords = positionBlock.querySelector('.inspector-position-coords');
    expect(coords).not.toBeNull();
    expect(coords.children.length).toBe(2);
  });

  it('should only show mode text and hide map and coordinates when position mode is "AIにおまかせ"', async () => {
    window.veloceAPI.parseMetadata = vi.fn().mockResolvedValue({
      source: 'NovelAI',
      prompt: '2girls, high quality',
      negativePrompt: 'low quality',
      params: {
        use_coords: false,
        characterPrompts: [
          { prompt: 'girl 1', uc: '', centers: [{ x: 0.3, y: 0.5 }] },
          { prompt: 'girl 2', uc: '', centers: [{ x: 0.7, y: 0.5 }] }
        ]
      }
    });

    toggleMetadataOverlay(true);
    await updateMetadataOverlay();

    const content = document.getElementById('viewer-metadata-content');
    const positionBlock = content.querySelector('.inspector-position-block');
    expect(positionBlock).not.toBeNull();

    // モードテキストが「AIにおまかせ」であること
    const modeTag = positionBlock.querySelector('.inspector-position-mode-text');
    expect(modeTag).not.toBeNull();
    expect(modeTag.textContent).toBe('AIにおまかせ');
    expect(modeTag.classList.contains('inspector-position-mode--auto')).toBe(true);

    // 画像マップや座標リストが存在しないこと
    expect(positionBlock.querySelector('.inspector-position-map-wrapper')).toBeNull();
    expect(positionBlock.querySelector('.inspector-position-coords')).toBeNull();
  });

  it('applyViewerTheme should toggle light theme and dark theme on documentElement', () => {
    applyViewerTheme('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');

    applyViewerTheme('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBeNull();
  });

  it('updateMetadataOverlay should render prompt sections properly under dark theme', async () => {
    applyViewerTheme('dark');
    viewerState.isMetadataVisible = true;
    toggleMetadataOverlay(true);
    await updateMetadataOverlay();

    const content = document.getElementById('viewer-metadata-content');
    expect(content).not.toBeNull();

    // diff-tag が生成されていること
    const tags = content.querySelectorAll('.diff-tag');
    expect(tags.length).toBeGreaterThan(0);
    const tagTexts = Array.from(tags).map(t => t.textContent);
    expect(tagTexts).toContain('1girl');

    applyViewerTheme('dark');
  });

  it('ビューアのメタデータオーバーレイに「精密参照」ボックスがカスタムチェックボックス付きで描画されること', async () => {
    window.veloceAPI.parseMetadata = vi.fn().mockResolvedValue({
      prompt: '1girl',
      source: 'NovelAI Diffusion V5',
      params: {
        director_reference_descriptions: [
          { caption: { base_caption: 'character_mainoutfit', char_captions: [] } },
          { caption: { base_caption: 'character&style', char_captions: [] } },
          { caption: { base_caption: 'costume', char_captions: [] } }
        ],
        director_reference_strengths: [0.3, 1, 5],
        director_reference_secondary_strengths: [0, 0, 0],
        director_reference_information_extracted: [1, 1, 1]
      }
    });

    toggleMetadataOverlay(true);
    await updateMetadataOverlay();

    const content = document.getElementById('viewer-metadata-content');
    const sections = Array.from(content.querySelectorAll('.inspector-section-block'));
    const prSec = sections.find(
      sec => sec.querySelector('.inspector-title-wrapper > span')?.textContent === '精密参照'
    );
    expect(prSec).toBeDefined();
    expect(prSec.querySelector('.diff-copy-btn')).toBeNull();

    const box = prSec.querySelector('.prompt-look.inspector-precise-ref-box');
    expect(box).not.toBeNull();

    const items = Array.from(box.querySelectorAll('.inspector-precise-ref-item'));
    const dividers = Array.from(box.querySelectorAll('.inspector-precise-ref-divider'));
    expect(items).toHaveLength(3);
    expect(dividers).toHaveLength(2);

    // 1件目: character_mainoutfit -> キャラクター / 衣装チェック済み / カスタムチェックボックス使用 / 強度 0.3 (最大5で6%)
    expect(items[0].querySelector('.inspector-precise-ref-heading')?.textContent).toBe('キャラクター');
    const row0 = items[0].querySelector('.custom-checkbox-wrapper.inspector-precise-ref-costume');
    expect(row0).not.toBeNull();
    expect(row0.querySelector('.custom-checkbox')).not.toBeNull();
    const cb0 = row0.querySelector('input[type="checkbox"]');
    expect(cb0.disabled).toBe(true);
    expect(cb0.checked).toBe(true);
    expect(items[0].querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('強度：0.3');
    expect(items[0].querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('6%');

    // 2件目: character&style -> キャラクター&絵柄 / 衣装未チェック / 強度 1 (最大5で20%)
    expect(items[1].querySelector('.inspector-precise-ref-heading')?.textContent).toBe('キャラクター&絵柄');
    const cb1 = items[1].querySelector('.custom-checkbox-wrapper input[type="checkbox"]');
    expect(cb1.disabled).toBe(true);
    expect(cb1.checked).toBe(false);
    expect(items[1].querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('強度：1');
    expect(items[1].querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('20%');

    // 3件目: costume -> コスチューム / 衣装行なし / 強度 5 (最大5で100%)
    expect(items[2].querySelector('.inspector-precise-ref-heading')?.textContent).toBe('コスチューム');
    expect(items[2].querySelector('.inspector-precise-ref-costume')).toBeNull();
    expect(items[2].querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('強度：5');
    expect(items[2].querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('100%');
  });

  it('ビューアのメタデータオーバーレイに Vibe Transfer および Img2Img の構造化ボックスが描画されること', async () => {
    window.veloceAPI.parseMetadata = vi.fn().mockResolvedValue({
      prompt: '1girl',
      source: 'NovelAI Diffusion V4.5',
      params: {
        request_type: 'Img2ImgRequest',
        strength: 0.7,
        noise: 0.05,
        extra_noise_seed: 1993016503,
        reference_strength_multiple: [0.6, 0.3],
        reference_information_extracted_multiple: [1]
      }
    });

    toggleMetadataOverlay(true);
    await updateMetadataOverlay();

    const content = document.getElementById('viewer-metadata-content');
    const sections = Array.from(content.querySelectorAll('.inspector-section-block'));
    const findSection = (title) => sections.find(
      sec => sec.querySelector('.inspector-title-wrapper > span')?.textContent === title
    );

    // Vibe Transfer ボックス（2件、2件目は情報抽出量なし）
    const vibeSec = findSection('Vibe Transfer');
    expect(vibeSec).toBeDefined();
    expect(vibeSec.querySelector('.diff-copy-btn')).toBeNull();
    const vibeBox = vibeSec.querySelector('.prompt-look.inspector-vibe-transfer-box');
    expect(vibeBox).not.toBeNull();
    const vibeItems = Array.from(vibeBox.querySelectorAll('.inspector-precise-ref-item'));
    expect(vibeItems).toHaveLength(2);
    expect(vibeBox.querySelectorAll('.inspector-precise-ref-divider')).toHaveLength(1);
    expect(vibeItems[0].querySelector('.inspector-precise-ref-heading')?.textContent).toBe('参照 1');
    const vibeRows0 = Array.from(vibeItems[0].querySelectorAll('.inspector-precise-ref-strength-row'));
    expect(vibeRows0).toHaveLength(2);
    expect(vibeRows0[0].querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('強さ：0.6');
    expect(vibeRows0[0].querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('60%');
    expect(vibeRows0[1].querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('情報抽出量：1');
    expect(vibeRows0[1].querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('100%');
    expect(vibeItems[1].querySelector('.inspector-precise-ref-heading')?.textContent).toBe('参照 2');
    const vibeRows1 = Array.from(vibeItems[1].querySelectorAll('.inspector-precise-ref-strength-row'));
    expect(vibeRows1).toHaveLength(1);
    expect(vibeRows1[0].querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('強さ：0.3');
    expect(vibeRows1[0].querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('30%');

    // Img2Img ボックス（強度 70% / ノイズ 5% / 追加ノイズシード、旧パラメータ3行は無し）
    const img2imgSec = findSection('Img2Img');
    expect(img2imgSec).toBeDefined();
    expect(img2imgSec.querySelector('.diff-copy-btn')).toBeNull();
    const img2imgBox = img2imgSec.querySelector('.prompt-look.inspector-img2img-box');
    expect(img2imgBox).not.toBeNull();
    const img2imgRows = Array.from(img2imgBox.querySelectorAll('.inspector-precise-ref-strength-row'));
    expect(img2imgRows).toHaveLength(2);
    expect(img2imgRows[0].querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('強度：0.7');
    expect(img2imgRows[0].querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('70%');
    expect(img2imgRows[1].querySelector('.inspector-precise-ref-strength-label')?.textContent).toBe('ノイズ：0.05');
    expect(img2imgRows[1].querySelector('.inspector-precise-ref-bar-fill')?.style.width).toBe('5%');
    expect(img2imgBox.querySelector('.inspector-img2img-seed-row')?.textContent).toBe('追加ノイズシード：1993016503');

    expect(findSection('強度')).toBeUndefined();
    expect(findSection('ノイズ')).toBeUndefined();
    expect(findSection('追加ノイズシード')).toBeUndefined();
  });
});
