import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getFullCssContent } from './helpers/css-helper.js';

describe('Viewer UI Visibility', () => {
  let controlsContainer, filenameDisplay, infoContainer, ratingDisplay, scaleDisplay;

  beforeEach(() => {
    // ResizeObserver mock
    global.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };

    // DOM モック
    document.body.innerHTML = '';
    
    controlsContainer = document.createElement('div');
    controlsContainer.id = 'window-controls';

    filenameDisplay = document.createElement('div');
    filenameDisplay.id = 'window-filename-display';
    filenameDisplay.className = 'window-filename';

    infoContainer = document.createElement('div');
    infoContainer.id = 'window-info-container';
    infoContainer.style.display = 'none';

    ratingDisplay = document.createElement('div');
    ratingDisplay.id = 'viewer-rating-display';
    ratingDisplay.style.display = 'none';

    scaleDisplay = document.createElement('div');
    scaleDisplay.id = 'window-scale-display';
    scaleDisplay.className = 'window-scale-display';
    scaleDisplay.style.display = 'none';

    infoContainer.appendChild(ratingDisplay);
    infoContainer.appendChild(scaleDisplay);
    
    controlsContainer.appendChild(filenameDisplay);
    controlsContainer.appendChild(infoContainer);
    document.body.appendChild(controlsContainer);
  });

  it('should display filename when showViewerFilename is true', () => {
    // updateFilenameVisibility のシミュレート
    const show = true;
    if (filenameDisplay) {
      filenameDisplay.style.display = show ? 'flex' : 'none';
    }
    
    expect(filenameDisplay.style.display).toBe('flex');
    
    // loadImage 内でのファイル名設定のシミュレート
    const path = 'C:\\images\\test_image.png';
    const name = path.split(/[/\\]/).pop();
    filenameDisplay.textContent = name;
    
    expect(filenameDisplay.textContent).toBe('test_image.png');
  });

  it('should toggle scale display and update infoContainer visibility correctly', () => {
    // updateScaleDisplay のシミュレート
    const updateInfoContainerVisibility = () => {
      const hasScale = scaleDisplay.style.display !== 'none';
      const hasRating = ratingDisplay.style.display !== 'none';
      if (hasScale || hasRating) {
        infoContainer.style.display = 'flex';
        controlsContainer.classList.add('showing-scale');
      } else {
        infoContainer.style.display = 'none';
        controlsContainer.classList.remove('showing-scale');
      }
    };

    // 1. ズーム時 (100% 以外)
    let percent = 150;
    if (percent !== 100) {
      scaleDisplay.textContent = `${percent}%`;
      scaleDisplay.style.display = 'flex';
    } else {
      scaleDisplay.style.display = 'none';
    }
    updateInfoContainerVisibility();

    expect(scaleDisplay.style.display).toBe('flex');
    expect(scaleDisplay.textContent).toBe('150%');
    expect(infoContainer.style.display).toBe('flex');
    expect(controlsContainer.classList.contains('showing-scale')).toBe(true);

    // 2. 100% の時
    percent = 100;
    if (percent !== 100) {
      scaleDisplay.textContent = `${percent}%`;
      scaleDisplay.style.display = 'flex';
    } else {
      scaleDisplay.style.display = 'none';
    }
    updateInfoContainerVisibility();

    // rating も非表示と仮定しているので infoContainer も none になるはず
    expect(scaleDisplay.style.display).toBe('none');
    expect(infoContainer.style.display).toBe('none');
    expect(controlsContainer.classList.contains('showing-scale')).toBe(false);
  });
  
  it('should show infoContainer when rating is visible even if scale is 100%', () => {
    const updateInfoContainerVisibility = () => {
      const hasScale = scaleDisplay.style.display !== 'none';
      const hasRating = ratingDisplay.style.display !== 'none';
      if (hasScale || hasRating) {
        infoContainer.style.display = 'flex';
      } else {
        infoContainer.style.display = 'none';
      }
    };
    
    // スケールは 100% なので非表示
    scaleDisplay.style.display = 'none';
    
    // レーティングがあるので表示
    ratingDisplay.style.display = 'flex';
    
    updateInfoContainerVisibility();
    
    expect(infoContainer.style.display).toBe('flex');
  });

  it('should export updateScaleDisplay to window object', async () => {
    // viewer.js をインポートして、window.updateScaleDisplay が定義されているか確認
    // 動的インポートを使用して、実際のモジュールロードをシミュレート
    await import('../src/viewer/viewer.js');
    expect(typeof window.updateScaleDisplay).toBe('function');
  });

  it('should unify font-size and baseline height with window control buttons (40px) in style.css', () => {
    const fs = require('fs');
    const path = require('path');
    const cssContent = getFullCssContent();
    const viewerJsContent = fs.readFileSync(path.resolve(__dirname, '../src/viewer/viewer.js'), 'utf-8');

    // CSSで window-filename と window-scale-display の font-size が同一（var(--font-size-base)）であること
    expect(cssContent).toMatch(/\.window-filename\s*\{[^}]*font-size:\s*var\(--font-size-base\);/);
    expect(cssContent).toMatch(/\.window-scale-display\s*\{[^}]*font-size:\s*var\(--font-size-base\);/);

    // 高さ（height）と行の高さ（line-height）がコントロールボタン（40px）に合わせて統一されていること
    expect(cssContent).toMatch(/\.window-filename\s*\{[^}]*height:\s*40px;/);
    expect(cssContent).toMatch(/\.window-scale-display\s*\{[^}]*height:\s*40px;/);
    expect(cssContent).toMatch(/\.window-info-container\s*\{[^}]*height:\s*40px;/);
    expect(cssContent).toMatch(/\.viewer-rating-display\s*\{[^}]*height:\s*40px;/);
    expect(cssContent).toMatch(/\.viewer-metadata-title\s*\{[^}]*height:\s*40px;/);

    // #window-controls で中央揃え（align-items: center）され、30pxのインライン直書きが存在しないこと
    expect(cssContent).toMatch(/\.viewer-body #window-controls\s*\{[^}]*align-items:\s*center;/);
    expect(viewerJsContent).not.toContain("infoContainer.style.height = '30px'");
  });

  it('should use CSS transition token for #viewer-flash-effect and avoid inline cubic-bezier in viewer.js', () => {
    const fs = require('fs');
    const path = require('path');
    const viewerJsContent = fs.readFileSync(path.resolve(__dirname, '../src/viewer/viewer.js'), 'utf-8');
    const cssContent = getFullCssContent();

    expect(cssContent).toMatch(/#viewer-flash-effect\s*\{[^}]*transition:\s*opacity\s+0\.6s\s+var\(--transition-glow\);/);
    expect(viewerJsContent).not.toMatch(/flash\.style\.transition\s*=\s*['"][^'"]*cubic-bezier/);
    expect(viewerJsContent).toContain("flash.style.transition = '';");
  });

  it('should ensure viewer #border-overlay is displayed by default and hidden when border-hidden class is present', () => {
    const cssContent = getFullCssContent();

    // ビューアー画面で #border-overlay が display: block に設定されていること
    expect(cssContent).toMatch(/\.viewer-body #border-overlay\s*\{[^}]*display:\s*block;/);

    // border-hidden クラス付与時は border: none !important となること
    expect(cssContent).toMatch(/\.viewer-body #border-overlay\.border-hidden\s*\{[^}]*border:\s*none\s*!important;/);
  });

  it('should restore border overlay and window controls classes on viewer-init-session reopen after fullscreen and keep single B-key toggle working', async () => {
    vi.resetModules();
    const originalVeloceAPI = window.veloceAPI;
    const originalTauri = window.__TAURI__;
    const originalScrollTo = window.scrollTo;

    try {
      let initSessionCallback = null;
      window.scrollTo = vi.fn();
      window.__TAURI__ = {
        event: {
          listen: vi.fn((eventName, cb) => {
            if (eventName === 'viewer-init-session') {
              initSessionCallback = cb;
            }
            return Promise.resolve(() => {});
          })
        }
      };
      window.veloceAPI = {
        convertFileSrc: (p) => `asset://localhost/${encodeURIComponent(p)}`,
        showWindow: vi.fn().mockResolvedValue(true),
        isViewerMaximized: vi.fn().mockResolvedValue(false),
        getAllRatings: vi.fn().mockResolvedValue({}),
        getViewerImage: vi.fn().mockResolvedValue(null),
        getVideoServerPort: vi.fn().mockResolvedValue(1234),
        getVideoServerToken: vi.fn().mockResolvedValue('test'),
        notifyViewerPoolReady: vi.fn().mockResolvedValue(undefined)
      };

      document.body.innerHTML = `
        <img id="viewer-img" decoding="async" src="" alt="">
        <div id="border-overlay"></div>
        <div id="window-controls"></div>
      `;

      const { viewerState } = await import('../src/viewer/viewer-state.js');
      const { handleCloseViewer } = await import('../src/viewer/viewer.js');

      window.dispatchEvent(new Event('DOMContentLoaded'));
      await vi.waitFor(() => {
        expect(typeof initSessionCallback).toBe('function');
      });
      await new Promise((r) => setTimeout(r, 30));

      const borderOverlay = document.getElementById('border-overlay');
      const windowControls = document.getElementById('window-controls');

      // 1. フルスクリーン突入時と同等の DOM 状態（isBorderVisible は true のままクラスだけ付与された状態）を再現
      viewerState.isBorderVisible = true;
      viewerState.isFullscreen = true;
      borderOverlay.classList.add('border-hidden');
      windowControls.classList.add('fs-hidden');

      // 2. プール再利用時の viewer-init-session を実行（Step 1）
      await initSessionCallback({
        payload: {
          index: 0,
          path: 'C:\\images\\reopen.png',
          total: 1,
          chunkStart: 0,
          chunk: ['C:\\images\\reopen.png']
        }
      });

      // 再オープン後に残存クラスが除去され、ボーダー表示が復帰していること
      expect(viewerState.isFullscreen).toBe(false);
      expect(borderOverlay.classList.contains('border-hidden')).toBe(false);
      expect(windowControls.classList.contains('fs-hidden')).toBe(false);
      expect(windowControls.classList.contains('controls-hidden')).toBe(false);

      // 3. B キー1回で非表示、もう1回で表示へ1回ずつ切り替わること
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true }));
      expect(viewerState.isBorderVisible).toBe(false);
      expect(borderOverlay.classList.contains('border-hidden')).toBe(true);
      expect(windowControls.classList.contains('controls-hidden')).toBe(true);

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true }));
      expect(viewerState.isBorderVisible).toBe(true);
      expect(borderOverlay.classList.contains('border-hidden')).toBe(false);
      expect(windowControls.classList.contains('controls-hidden')).toBe(false);

      // 4. フルスクリーン状態のままクローズした場合でも handleCloseViewer がクラスを除去すること（Step 2）
      viewerState.isFullscreen = true;
      borderOverlay.classList.add('border-hidden');
      windowControls.classList.add('fs-hidden');

      handleCloseViewer();

      expect(viewerState.isFullscreen).toBe(false);
      expect(borderOverlay.classList.contains('border-hidden')).toBe(false);
      expect(windowControls.classList.contains('fs-hidden')).toBe(false);
      expect(windowControls.classList.contains('controls-hidden')).toBe(false);

      await new Promise((r) => setTimeout(r, 20));
    } finally {
      window.veloceAPI = originalVeloceAPI;
      window.__TAURI__ = originalTauri;
      window.scrollTo = originalScrollTo;
    }
  });
});
