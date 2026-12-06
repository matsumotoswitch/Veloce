// ============================================================================
// Veloce - Window Pane Resizer Controller (renderer-resizer.js)
// ============================================================================
// 本モジュールは、各ペイン境界のリサイズバー（左右・上下）のドラッグ操作、
// 折りたたみトグルスイッチの生成・クリック制御、およびリサイズイベントの
// アニメーションフレーム同期（requestAnimationFrame）を管理する。
// ============================================================================

import { layoutState } from './renderer-state.js';
import { UIManager, uiManager } from './renderer-ui.js';
import { getSetting, setSetting } from '../common/settings-store.js';

export const resizingState = {
  left: false,
  right: false,
  center: false,
  leftTop: false,
  leftBottom: false,
  rightTop: false
};

let resizerRafId = null;

/**
 * リサイズバースイッチ要素を生成してアタッチします。
 * @param {HTMLElement} resizer
 * @param {string} type
 */
export function createResizerToggle(resizer, type) {
  const isHorizontal = type === 'center' || type === 'leftTop' || type === 'leftBottom' || type === 'rightTop';
  const btn = document.createElement('div');
  btn.className = `resizer-toggle ${isHorizontal ? 'resizer-toggle-horizontal' : 'resizer-toggle-vertical'}`;

  let openIcon;
  if (type === 'left') openIcon = UIManager.ICONS.CHEVRON_LEFT;
  else if (type === 'right') openIcon = UIManager.ICONS.CHEVRON_RIGHT;
  else if (type === 'leftBottom') openIcon = UIManager.ICONS.CHEVRON_DOWN;
  else openIcon = UIManager.ICONS.CHEVRON_UP;

  btn.innerHTML = openIcon;
  let isVisible = true;
  if (type === 'left') isVisible = layoutState.leftVisible;
  else if (type === 'right') isVisible = layoutState.rightVisible;
  else if (type === 'leftTop') isVisible = layoutState.leftTopVisible;
  else if (type === 'leftBottom') isVisible = layoutState.leftBottomVisible !== false;
  else if (type === 'center') isVisible = !document.documentElement.getAttribute('data-center-collapsed');

  if (!isVisible) {
    btn.classList.add('expanded');
  }

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (type === 'left') {
      layoutState.leftVisible = !layoutState.leftVisible;
      if (layoutState.leftVisible) btn.classList.remove('expanded'); else btn.classList.add('expanded');
      setSetting('leftVisible', layoutState.leftVisible);
      uiManager.applyLayout();
    } else if (type === 'right') {
      layoutState.rightVisible = !layoutState.rightVisible;
      if (layoutState.rightVisible) btn.classList.remove('expanded'); else btn.classList.add('expanded');
      setSetting('rightVisible', layoutState.rightVisible);
      uiManager.applyLayout();
    } else if (type === 'center') {
      const root = document.documentElement;
      const isCollapsed = root.style.getPropertyValue('--top-height') === '0px';
      if (isCollapsed) {
        const restoreHeight = getSetting('prevTopHeight') || '250px';
        root.style.setProperty('--top-height', restoreHeight);
        root.removeAttribute('data-center-collapsed');
        setSetting('topHeight', restoreHeight);
        btn.classList.remove('expanded');
      } else {
        const currentHeight = root.style.getPropertyValue('--top-height') || '250px';
        setSetting('prevTopHeight', currentHeight);
        root.style.setProperty('--top-height', '0px');
        root.setAttribute('data-center-collapsed', 'true');
        setSetting('topHeight', '0px');
        btn.classList.add('expanded');
      }
    } else if (type === 'leftTop') {
      const root = document.documentElement;
      const isCollapsed = root.style.getPropertyValue('--left-top-height') === '0px';
      if (isCollapsed) {
        const restoreHeight = getSetting('prevLeftTopHeight') || '150px';
        root.style.setProperty('--left-top-height', restoreHeight);
        root.removeAttribute('data-left-top-collapsed');
        setSetting('leftTopHeight', restoreHeight);
        layoutState.leftTopVisible = true;
        setSetting('leftTopVisible', 'true');
        btn.classList.remove('expanded');
      } else {
        const currentHeight = root.style.getPropertyValue('--left-top-height') || '150px';
        setSetting('prevLeftTopHeight', currentHeight);
        root.style.setProperty('--left-top-height', '0px');
        root.setAttribute('data-left-top-collapsed', 'true');
        setSetting('leftTopHeight', '0px');
        layoutState.leftTopVisible = false;
        setSetting('leftTopVisible', 'false');
        btn.classList.add('expanded');
      }
    } else if (type === 'leftBottom') {
      const root = document.documentElement;
      const isCollapsed = root.style.getPropertyValue('--left-bottom-height') === '0px';
      if (isCollapsed) {
        const restoreHeight = getSetting('prevLeftBottomHeight') || '180px';
        root.style.setProperty('--left-bottom-height', restoreHeight);
        root.removeAttribute('data-left-bottom-collapsed');
        setSetting('leftBottomHeight', restoreHeight);
        layoutState.leftBottomVisible = true;
        setSetting('leftBottomVisible', 'true');
        btn.classList.remove('expanded');
      } else {
        const currentHeight = root.style.getPropertyValue('--left-bottom-height') || '180px';
        setSetting('prevLeftBottomHeight', currentHeight);
        root.style.setProperty('--left-bottom-height', '0px');
        root.setAttribute('data-left-bottom-collapsed', 'true');
        setSetting('leftBottomHeight', '0px');
        layoutState.leftBottomVisible = false;
        setSetting('leftBottomVisible', 'false');
        btn.classList.add('expanded');
      }
    } else if (type === 'rightTop') {
      const root = document.documentElement;
      const isCollapsed = root.style.getPropertyValue('--right-top-height') === '0px';
      if (isCollapsed) {
        const restoreHeight = getSetting('prevRightTopHeight') || '200px';
        root.style.setProperty('--right-top-height', restoreHeight);
        setSetting('rightTopHeight', restoreHeight);
        layoutState.rightTopVisible = true;
        setSetting('rightTopVisible', 'true');
        btn.classList.remove('expanded');
      } else {
        const currentHeight = root.style.getPropertyValue('--right-top-height') || '200px';
        setSetting('prevRightTopHeight', currentHeight);
        root.style.setProperty('--right-top-height', '0px');
        setSetting('rightTopHeight', '0px');
        layoutState.rightTopVisible = false;
        setSetting('rightTopVisible', 'false');
        btn.classList.add('expanded');
      }
    }
  });

  btn.addEventListener('mousedown', (e) => e.stopPropagation());

  resizer.appendChild(btn);
}

/**
 * リサイザー要素のマウスダウン操作とトグルスイッチを初期化します。
 * @param {HTMLElement} resizer
 * @param {string} type
 * @param {string} cursor
 */
export function setupResizer(resizer, type, cursor) {
  if (!resizer) return;
  resizer.addEventListener('mousedown', () => {
    resizingState[type] = true;
    resizer.classList.add('resizing');
    document.body.style.cursor = cursor;
    document.body.classList.add('is-resizing');
  });
  createResizerToggle(resizer, type);
}

/**
 * グローバルなリサイズ追従イベント（mousemove, mouseup）を登録します。
 */
export function initResizerGlobalEvents() {
  window.addEventListener('mousemove', (e) => {
    if (!resizingState.left && !resizingState.right && !resizingState.center && !resizingState.leftTop && !resizingState.leftBottom && !resizingState.rightTop) return;

    if (resizerRafId) cancelAnimationFrame(resizerRafId);
    resizerRafId = requestAnimationFrame(() => {
      if (resizingState.left) {
        let newWidth = e.clientX;
        if (newWidth < 50) {
          if (layoutState.leftVisible) {
            layoutState.leftVisible = false;
            setSetting('leftVisible', 'false');
            const btn = uiManager.elements.resizerLeft?.querySelector('.resizer-toggle');
            if (btn) btn.classList.add('expanded');
            uiManager.applyLayout();
          }
        } else {
          newWidth = Math.max(100, Math.min(newWidth, window.innerWidth - 400));
          layoutState.leftWidth = newWidth;
          if (!layoutState.leftVisible) {
            layoutState.leftVisible = true;
            setSetting('leftVisible', 'true');
            const btn = uiManager.elements.resizerLeft?.querySelector('.resizer-toggle');
            if (btn) btn.classList.remove('expanded');
          }
          uiManager.applyLayout();
        }
      } else if (resizingState.right) {
        let newWidth = window.innerWidth - e.clientX;
        if (newWidth < 50) {
          if (layoutState.rightVisible) {
            layoutState.rightVisible = false;
            setSetting('rightVisible', 'false');
            const btn = uiManager.elements.resizerRight?.querySelector('.resizer-toggle');
            if (btn) btn.classList.add('expanded');
            uiManager.applyLayout();
          }
        } else {
          newWidth = Math.max(150, Math.min(newWidth, window.innerWidth - 400));
          layoutState.rightWidth = newWidth;
          if (!layoutState.rightVisible) {
            layoutState.rightVisible = true;
            setSetting('rightVisible', 'true');
            const btn = uiManager.elements.resizerRight?.querySelector('.resizer-toggle');
            if (btn) btn.classList.remove('expanded');
          }
          uiManager.applyLayout();
        }
      } else if (resizingState.center) {
        const centerPane = document.getElementById('center-pane');
        const rect = centerPane ? centerPane.getBoundingClientRect() : { top: 0, height: window.innerHeight };
        let newHeight = e.clientY - rect.top;

        if (newHeight < 50) {
          const root = document.documentElement;
          if (root.style.getPropertyValue('--top-height') !== '0px') {
            const currentHeight = root.style.getPropertyValue('--top-height') || '250px';
            setSetting('prevTopHeight', currentHeight);
            root.style.setProperty('--top-height', '0px');
            root.setAttribute('data-center-collapsed', 'true');
            setSetting('topHeight', '0px');
            const btn = uiManager.elements.resizerCenter?.querySelector('.resizer-toggle');
            if (btn) btn.classList.add('expanded');
          }
        } else {
          newHeight = Math.max(50, Math.min(newHeight, rect.height - 50));
          const root = document.documentElement;
          root.style.setProperty('--top-height', `${newHeight}px`);
          root.removeAttribute('data-center-collapsed');

          const btn = uiManager.elements.resizerCenter?.querySelector('.resizer-toggle');
          if (btn && btn.classList.contains('expanded')) {
            btn.classList.remove('expanded');
          }
        }
      } else if (resizingState.leftTop) {
        const leftPane = document.getElementById('left-pane');
        const rect = leftPane ? leftPane.getBoundingClientRect() : { top: 0, height: window.innerHeight };
        let newHeight = e.clientY - rect.top;

        if (newHeight < 30) {
          const root = document.documentElement;
          if (root.style.getPropertyValue('--left-top-height') !== '0px') {
            const currentHeight = root.style.getPropertyValue('--left-top-height') || '150px';
            setSetting('prevLeftTopHeight', currentHeight);
            root.style.setProperty('--left-top-height', '0px');
            root.setAttribute('data-left-top-collapsed', 'true');
            setSetting('leftTopHeight', '0px');
            layoutState.leftTopVisible = false;
            setSetting('leftTopVisible', 'false');
            const btn = document.getElementById('resizer-left-pane')?.querySelector('.resizer-toggle');
            if (btn) btn.classList.add('expanded');
          }
        } else {
          newHeight = Math.max(30, Math.min(newHeight, rect.height - 30));
          const root = document.documentElement;
          root.style.setProperty('--left-top-height', `${newHeight}px`);
          root.removeAttribute('data-left-top-collapsed');
          layoutState.leftTopHeight = newHeight;
          layoutState.leftTopVisible = true;
          setSetting('leftTopVisible', 'true');

          const btn = document.getElementById('resizer-left-pane')?.querySelector('.resizer-toggle');
          if (btn && btn.classList.contains('expanded')) {
            btn.classList.remove('expanded');
          }
        }
      } else if (resizingState.leftBottom) {
        const leftPane = document.getElementById('left-pane');
        const rect = leftPane ? leftPane.getBoundingClientRect() : { top: 0, bottom: window.innerHeight, height: window.innerHeight };
        let newHeight = rect.bottom - e.clientY;

        if (newHeight < 30) {
          const root = document.documentElement;
          if (root.style.getPropertyValue('--left-bottom-height') !== '0px') {
            const currentHeight = root.style.getPropertyValue('--left-bottom-height') || '180px';
            setSetting('prevLeftBottomHeight', currentHeight);
            root.style.setProperty('--left-bottom-height', '0px');
            root.setAttribute('data-left-bottom-collapsed', 'true');
            setSetting('leftBottomHeight', '0px');
            layoutState.leftBottomVisible = false;
            setSetting('leftBottomVisible', 'false');
            const btn = document.getElementById('resizer-left-bottom')?.querySelector('.resizer-toggle');
            if (btn) btn.classList.add('expanded');
          }
        } else {
          newHeight = Math.max(30, Math.min(newHeight, rect.height - 60));
          const root = document.documentElement;
          root.style.setProperty('--left-bottom-height', `${newHeight}px`);
          root.removeAttribute('data-left-bottom-collapsed');
          layoutState.leftBottomHeight = newHeight;
          layoutState.leftBottomVisible = true;
          setSetting('leftBottomVisible', 'true');

          const btn = document.getElementById('resizer-left-bottom')?.querySelector('.resizer-toggle');
          if (btn && btn.classList.contains('expanded')) {
            btn.classList.remove('expanded');
          }
        }
      } else if (resizingState.rightTop) {
        const rightPane = document.getElementById('right-pane');
        const rect = rightPane ? rightPane.getBoundingClientRect() : { top: 0, height: window.innerHeight };
        let newHeight = e.clientY - rect.top;

        if (newHeight < 30) {
          const root = document.documentElement;
          if (root.style.getPropertyValue('--right-top-height') !== '0px') {
            const currentHeight = root.style.getPropertyValue('--right-top-height') || '200px';
            setSetting('prevRightTopHeight', currentHeight);
            root.style.setProperty('--right-top-height', '0px');
            setSetting('rightTopHeight', '0px');
            layoutState.rightTopVisible = false;
            setSetting('rightTopVisible', 'false');
            const btn = document.getElementById('resizer-right-pane')?.querySelector('.resizer-toggle');
            if (btn) btn.classList.add('expanded');
          }
        } else {
          newHeight = Math.max(30, Math.min(newHeight, rect.height - 30));
          const root = document.documentElement;
          root.style.setProperty('--right-top-height', `${newHeight}px`);
          layoutState.rightTopHeight = newHeight;
          layoutState.rightTopVisible = true;
          setSetting('rightTopVisible', 'true');

          const btn = document.getElementById('resizer-right-pane')?.querySelector('.resizer-toggle');
          if (btn && btn.classList.contains('expanded')) {
            btn.classList.remove('expanded');
          }
        }
      }
    });
  });

  window.addEventListener('mouseup', () => {
    if (resizingState.left) {
      setSetting('leftWidth', layoutState.leftWidth);
      setSetting('leftVisible', layoutState.leftVisible);
      resizingState.left = false;
      if (uiManager.elements.resizerLeft) uiManager.elements.resizerLeft.classList.remove('resizing');
    }
    if (resizingState.right) {
      setSetting('rightWidth', layoutState.rightWidth);
      setSetting('rightVisible', layoutState.rightVisible);
      resizingState.right = false;
      if (uiManager.elements.resizerRight) uiManager.elements.resizerRight.classList.remove('resizing');
    }
    if (resizingState.center) {
      const curTopH = document.documentElement.style.getPropertyValue('--top-height');
      setSetting('topHeight', curTopH);
      if (curTopH && curTopH !== '0px') {
        setSetting('prevTopHeight', curTopH);
      }
      resizingState.center = false;
      if (uiManager.elements.resizerCenter) uiManager.elements.resizerCenter.classList.remove('resizing');
    }
    if (resizingState.leftTop) {
      const curLeftTopH = document.documentElement.style.getPropertyValue('--left-top-height');
      setSetting('leftTopHeight', curLeftTopH);
      if (curLeftTopH && curLeftTopH !== '0px') {
        setSetting('prevLeftTopHeight', curLeftTopH);
      }
      setSetting('leftTopVisible', layoutState.leftTopVisible);
      resizingState.leftTop = false;
      const el = document.getElementById('resizer-left-pane');
      if (el) el.classList.remove('resizing');
    }
    if (resizingState.leftBottom) {
      const curLeftBottomH = document.documentElement.style.getPropertyValue('--left-bottom-height');
      setSetting('leftBottomHeight', curLeftBottomH);
      if (curLeftBottomH && curLeftBottomH !== '0px') {
        setSetting('prevLeftBottomHeight', curLeftBottomH);
      }
      setSetting('leftBottomVisible', layoutState.leftBottomVisible);
      resizingState.leftBottom = false;
      const el = document.getElementById('resizer-left-bottom');
      if (el) el.classList.remove('resizing');
    }
    if (resizingState.rightTop) {
      const curRightTopH = document.documentElement.style.getPropertyValue('--right-top-height');
      setSetting('rightTopHeight', curRightTopH);
      if (curRightTopH && curRightTopH !== '0px') {
        setSetting('prevRightTopHeight', curRightTopH);
      }
      setSetting('rightTopVisible', layoutState.rightTopVisible);
      resizingState.rightTop = false;
      const el = document.getElementById('resizer-right-pane');
      if (el) el.classList.remove('resizing');
    }
    document.body.style.cursor = 'default';
    document.body.classList.remove('is-resizing');
  });
}

/**
 * すべてのペイン境界リサイザーの初期設定を行います。
 */
export function initResizers() {
  setupResizer(uiManager.elements.resizerLeft, 'left', 'col-resize');
  setupResizer(uiManager.elements.resizerRight, 'right', 'col-resize');
  setupResizer(uiManager.elements.resizerCenter, 'center', 'row-resize');
  setupResizer(document.getElementById('resizer-left-pane'), 'leftTop', 'row-resize');
  setupResizer(document.getElementById('resizer-left-bottom'), 'leftBottom', 'row-resize');
  setupResizer(document.getElementById('resizer-right-pane'), 'rightTop', 'row-resize');
  initResizerGlobalEvents();
}

/**
 * 現在の layoutState および DOM 状態に合わせてすべてのリサイザートグルボタンの表示状態（矢印）を同期します。
 */
export function updateResizerToggleStates() {
  // 左ペイン
  const leftBtn = uiManager.elements.resizerLeft?.querySelector('.resizer-toggle');
  if (leftBtn) {
    if (!layoutState.leftVisible) leftBtn.classList.add('expanded');
    else leftBtn.classList.remove('expanded');
  }

  // 右ペイン
  const rightBtn = uiManager.elements.resizerRight?.querySelector('.resizer-toggle');
  if (rightBtn) {
    if (!layoutState.rightVisible) rightBtn.classList.add('expanded');
    else rightBtn.classList.remove('expanded');
  }

  // 中央ペイン
  const centerBtn = uiManager.elements.resizerCenter?.querySelector('.resizer-toggle');
  if (centerBtn) {
    const isCenterCollapsed = document.documentElement.getAttribute('data-center-collapsed') === 'true' ||
      document.documentElement.style.getPropertyValue('--top-height') === '0px';
    if (isCenterCollapsed) centerBtn.classList.add('expanded');
    else centerBtn.classList.remove('expanded');
  }

  // 左ペイン上部（スマートフォルダ）
  const leftTopBtn = document.getElementById('resizer-left-pane')?.querySelector('.resizer-toggle');
  if (leftTopBtn) {
    const isLeftTopCollapsed = document.documentElement.getAttribute('data-left-top-collapsed') === 'true' ||
      !layoutState.leftTopVisible ||
      document.documentElement.style.getPropertyValue('--left-top-height') === '0px';
    if (isLeftTopCollapsed) leftTopBtn.classList.add('expanded');
    else leftTopBtn.classList.remove('expanded');
  }

  // 左ペイン下部（タグ頻度）
  const leftBottomBtn = document.getElementById('resizer-left-bottom')?.querySelector('.resizer-toggle');
  if (leftBottomBtn) {
    const isLeftBottomCollapsed = document.documentElement.getAttribute('data-left-bottom-collapsed') === 'true' ||
      layoutState.leftBottomVisible === false ||
      document.documentElement.style.getPropertyValue('--left-bottom-height') === '0px';
    if (isLeftBottomCollapsed) leftBottomBtn.classList.add('expanded');
    else leftBottomBtn.classList.remove('expanded');
  }

  // 右ペイン上部
  const rightTopBtn = document.getElementById('resizer-right-pane')?.querySelector('.resizer-toggle');
  if (rightTopBtn) {
    const isRightTopCollapsed = !layoutState.rightTopVisible ||
      document.documentElement.style.getPropertyValue('--right-top-height') === '0px';
    if (isRightTopCollapsed) rightTopBtn.classList.add('expanded');
    else rightTopBtn.classList.remove('expanded');
  }
}
