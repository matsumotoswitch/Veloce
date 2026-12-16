/**
 * Veloce - Browser Built-in Shortcut Blocker (src/common/browser-shortcuts.js)
 *
 * Chromium / WebView2 組み込みの不要なブラウザショートカット（ページ内検索・印刷・
 * 保存・キャレットブラウジング・開発者ツール・ズーム等）を capture フェーズで抑止する
 * メインウィンドウ／独立ビューア共通モジュール。
 *
 * 設計方針:
 * - capture フェーズの keydown で不要なブラウザ機能のみ preventDefault + stopPropagation し、
 *   Veloce 独自のアプリショートカット（F1/F2/F5/F11, Ctrl+F/A/C/Z/L, Alt+矢印, Ctrl+Tab 等）および
 *   OS ウィンドウ操作（Alt+F4）は一切妨げない。
 * - テキスト入力中（input / textarea）でも F3 / F7 / F12 / Ctrl+P 等のブラウザ機能は抑止する一方、
 *   編集系ショートカット（Ctrl+A/C/V/X/Z/Y, Ctrl+Shift+Z, Home/End, 矢印, Ctrl+Delete 等）は保護する。
 * - Ctrl+ホイールによるブラウザページズームは capture フェーズの wheel で preventDefault のみ行い、
 *   stopPropagation は行わないことで独立ビューア側の画像ズーム（handleWheel）を阻害しない。
 */

/** 常に抑止するブラウザ専用ハードウェアキー／UI キー（ContextMenu キーは許可） */
const BLOCKED_BROWSER_KEYS = new Set([
  'BrowserBack',
  'BrowserForward',
  'BrowserRefresh',
  'BrowserHome',
  'BrowserSearch',
  'BrowserFavorites',
  'BrowserStop'
]);

/** Ctrl（または Meta）単独・Ctrl+Shift で抑止するブラウザ機能キー（小文字） */
const BLOCKED_CTRL_LETTERS = new Set([
  'g', // 次/前を検索
  'p', // 印刷
  's', // ページ保存 / Web キャプチャ
  'o', // ファイルを開く / ブックマーク管理
  'n', // 新規ウィンドウ / シークレットウィンドウ
  't', // 新規タブ / 閉じたタブを復元
  'w', // タブ・ウィンドウを閉じる
  'r', // ブラウザ再読み込み / スーパーリロード
  'u', // ソース表示
  'j', // ダウンロード / 開発者ツールコンソール
  'h', // 履歴
  'd', // ブックマーク登録
  'e', // アドレスバー検索
  'k'  // アドレスバー検索
]);

/** Ctrl+KeyX 判定用の物理キーコード集合（IME・キーボード配列差を吸収） */
const BLOCKED_CTRL_CODES = new Set([
  'KeyG',
  'KeyP',
  'KeyS',
  'KeyO',
  'KeyN',
  'KeyT',
  'KeyW',
  'KeyR',
  'KeyU',
  'KeyJ',
  'KeyH',
  'KeyD',
  'KeyE',
  'KeyK'
]);

/** Ctrl+Shift 組み合わせのみで抑止する開発者ツール・ブラウザUIキー（小文字） */
const BLOCKED_CTRL_SHIFT_LETTERS = new Set([
  'i', // 開発者ツール
  'c', // 要素の検証（Ctrl+C 単体は保護）
  'b'  // ブックマークバー切替
]);

/** Ctrl+Shift 判定用の物理キーコード集合 */
const BLOCKED_CTRL_SHIFT_CODES = new Set([
  'KeyI',
  'KeyC',
  'KeyB'
]);

/** Alt 単体で抑止するブラウザメニュー／アドレスバー系キー（小文字） */
const BLOCKED_ALT_LETTERS = new Set([
  'd', // アドレスバーフォーカス
  'e', // ブラウザメニュー
  'f'  // ブラウザメニュー
]);

/** Alt 単体判定用の物理キーコード集合 */
const BLOCKED_ALT_CODES = new Set([
  'KeyD',
  'KeyE',
  'KeyF'
]);

/** Ctrl+数字（0: ズームリセット, 1〜9: タブ切替）の物理コード集合 */
const BLOCKED_CTRL_DIGIT_CODES = new Set([
  'Digit0', 'Digit1', 'Digit2', 'Digit3', 'Digit4',
  'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
  'Numpad0', 'Numpad1', 'Numpad2', 'Numpad3', 'Numpad4',
  'Numpad5', 'Numpad6', 'Numpad7', 'Numpad8', 'Numpad9'
]);

/** Ctrl+ズーム増減キーの物理コード集合 */
const BLOCKED_CTRL_ZOOM_CODES = new Set([
  'Equal',
  'Minus',
  'NumpadAdd',
  'NumpadSubtract'
]);

/** ウィンドウごとの二重登録を防止する WeakMap */
const installedDisposers = new WeakMap();

/**
 * KeyboardEvent が無効化対象のブラウザ組み込みショートカットかを判定する。
 * @param {KeyboardEvent} e - 判定対象のキーイベント
 * @returns {boolean} ブラウザ組み込みショートカットとして抑止すべき場合 true
 */
export function shouldBlockBrowserShortcut(e) {
  if (!e || typeof e.key !== 'string') return false;

  const key = e.key;
  const lowerKey = key.toLowerCase();
  const code = typeof e.code === 'string' ? e.code : '';
  const ctrl = !!(e.ctrlKey || e.metaKey);
  const alt = !!e.altKey;
  const shift = !!e.shiftKey;

  // 1. ブラウザ専用ハードウェアキー
  if (BLOCKED_BROWSER_KEYS.has(key) || BLOCKED_BROWSER_KEYS.has(code)) {
    return true;
  }

  // 2. ファンクションキー（F1/F2/単独F5/F11/Shift+F10 および OS 終了の Alt+F4 は除外）
  if (
    key === 'F3' || code === 'F3' ||
    key === 'F6' || code === 'F6' ||
    key === 'F7' || code === 'F7' ||
    key === 'F8' || code === 'F8' ||
    key === 'F9' || code === 'F9' ||
    key === 'F12' || code === 'F12'
  ) {
    return true;
  }
  if ((key === 'F4' || code === 'F4') && !alt) {
    return true;
  }
  if (key === 'F10' || code === 'F10') {
    // Shift+F10 はコンテキストメニュー起動用として許可し、F10 単体や Alt+F10 等は抑止を維持する
    if (shift && !ctrl && !alt && !e.metaKey) {
      return false;
    }
    return true;
  }
  // 単独 F5 は Veloce の最新情報更新として維持し、Ctrl+F5 / Shift+F5 のハードリロードのみ抑止
  if ((key === 'F5' || code === 'F5') && (ctrl || shift)) {
    return true;
  }

  // 3. Ctrl 系ブラウザショートカット（AltGr = Ctrl+Alt 入力との競合を避けるため !alt を要求）
  if (ctrl && !alt) {
    if (BLOCKED_CTRL_LETTERS.has(lowerKey) || BLOCKED_CTRL_CODES.has(code)) {
      return true;
    }

    if (shift) {
      if (BLOCKED_CTRL_SHIFT_LETTERS.has(lowerKey) || BLOCKED_CTRL_SHIFT_CODES.has(code)) {
        return true;
      }
      // Ctrl+Shift+Delete（閲覧履歴削除）のみ抑止。Ctrl+Delete（単語削除）は維持
      if (key === 'Delete' || code === 'Delete') {
        return true;
      }
    }

    // Ctrl+0〜9（ズームリセット・ブラウザタブ切替）
    if ((key.length === 1 && key >= '0' && key <= '9') || BLOCKED_CTRL_DIGIT_CODES.has(code)) {
      return true;
    }

    // Ctrl++ / Ctrl+= / Ctrl+- / Ctrl+_ / テンキー加減算（ブラウザズーム）
    if (
      key === '+' || key === '=' || key === '-' || key === '_' ||
      BLOCKED_CTRL_ZOOM_CODES.has(code)
    ) {
      return true;
    }
  }

  // 4. Alt 系ブラウザナビゲーション・メニュー（Alt+矢印の履歴操作と Alt+F4 は維持）
  if (alt && !ctrl) {
    if (key === 'Home' || code === 'Home') {
      return true;
    }
    if (BLOCKED_ALT_LETTERS.has(lowerKey) || BLOCKED_ALT_CODES.has(code)) {
      return true;
    }
  }

  return false;
}

/**
 * 指定ウィンドウの capture フェーズへブラウザショートカット抑止リスナーを登録する。
 * 同一ウィンドウへ既に登録済みの場合は既存の解除関数を返す（冪等）。
 * @param {Window} [targetWindow=window] - 登録先ウィンドウ
 * @returns {() => void} リスナーを解除する dispose 関数
 */
export function installBrowserShortcutBlocker(targetWindow = typeof window !== 'undefined' ? window : null) {
  if (!targetWindow || typeof targetWindow.addEventListener !== 'function') {
    return () => {};
  }

  const existing = installedDisposers.get(targetWindow);
  if (existing) {
    return existing;
  }

  const onKeydownCapture = (e) => {
    if (shouldBlockBrowserShortcut(e)) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  // Ctrl+ホイールによるブラウザページズームのみ既定動作を抑止する。
  // 独立ビューア側の画像ズーム（handleWheel）を阻害しないため stopPropagation は呼ばない。
  const onWheelCapture = (e) => {
    if (e && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
    }
  };

  targetWindow.addEventListener('keydown', onKeydownCapture, { capture: true });
  targetWindow.addEventListener('wheel', onWheelCapture, { capture: true, passive: false });

  const dispose = () => {
    targetWindow.removeEventListener('keydown', onKeydownCapture, { capture: true });
    targetWindow.removeEventListener('wheel', onWheelCapture, { capture: true });
    if (installedDisposers.get(targetWindow) === dispose) {
      installedDisposers.delete(targetWindow);
    }
  };

  installedDisposers.set(targetWindow, dispose);
  return dispose;
}

/**
 * コンテキストメニューを起動するキーボード操作（ContextMenu キーまたは Shift+F10）かを判定する。
 * @param {KeyboardEvent} e - 判定対象のキーイベント
 * @returns {boolean} メニュー起動ショートカットである場合 true
 */
export function isContextMenuShortcutKey(e) {
  if (!e || typeof e.key !== 'string') return false;
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  if (e.key === 'ContextMenu' || e.code === 'ContextMenu') {
    return true;
  }
  return Boolean(e.shiftKey && (e.key === 'F10' || e.code === 'F10'));
}
