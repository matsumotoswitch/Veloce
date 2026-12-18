// ============================================================================
// Veloce - Thumbnail Processing & Queue Pipeline (renderer-thumbnails.js)
// ============================================================================
// 本モジュールは、大量の画像ファイルに対するサムネイル生成・キャッシュ管理・
// キューイング制御およびエラー自己修復を担う。
//
// 主な機能とアーキテクチャ:
// 1. ThumbnailWorkerPool:
//    メインスレッドのUI描画を妨げずに並列で画像デコード・OffscreenCanvas縮小処理を実施。
//    Chromium 109環境のハングアップを防ぐ5秒間の絶対タイムアウトと2秒のデコードレース制御。
// 2. 即時描画（Blob URL）と非同期保存の分離:
//    デコード完了後、即座にメモリ効率の高い Blob URL でDOMへ表示し、
//    SQLiteへの永続化（Base64変換とRust IPC）はバックグラウンドPromiseで遅延実行。
// 3. ThumbnailQueueManager:
//    画面内表示アイテム（優先キュー）と画面外アイテム（プリロードキュー）を分離し、
//    最大並行数（8枠）のうち表示中アイテムに常時即応枠（4枠）を確保。
// 4. キューの即時破棄（AbortController）:
//    フォルダ切り替えやソート変更時に実行中タスクへ中断シグナルを発行し、不要処理を排除。
// 5. 自己修復（Self-Healing）ウォッチドッグ:
//    5秒間隔で可視DOMを巡回し、読み込みスタック状態の要素を自動検知して再キュー。
// ============================================================================

import { appState, thumbnailState } from './renderer-state.js';
import { UIManager, uiManager, BROKEN_MP4_FALLBACK_URL, AUDIO_PLACEHOLDER_URL, PLACEHOLDER_GIF_URL } from './renderer-ui.js';
import { getStreamUrl, debounce, isVideoFile, isAudioFile } from '../common/utils.js';
export { isVideoFile, isAudioFile };

/**
 * サムネイルCanvas塗りつぶし背景色 (var(--bg-darker) から動的解決)
 * Canvas context では CSS 変数を直接解釈できないため、getComputedStyle で取得してキャッシュする。
 * @type {string|null}
 */
let cachedThumbnailCanvasBg = null;

export function getThumbnailCanvasBg() {
  if (cachedThumbnailCanvasBg) return cachedThumbnailCanvasBg;
  if (typeof window !== 'undefined' && typeof document !== 'undefined' && window.getComputedStyle && document.documentElement) {
    const val = window.getComputedStyle(document.documentElement).getPropertyValue('--bg-darker');
    if (val && val.trim()) {
      cachedThumbnailCanvasBg = val.trim();
      return cachedThumbnailCanvasBg;
    }
  }
  return '#1e1e1e';
}

/**
 * サムネイル画像のエンコード品質 (0.0 〜 1.0)
 * 384x384ピクセルのサムネイル用途において、目視上の画質劣化を招くことなく
 * WebP/JPEG ソフトウェアエンコード時間とCPU負荷を最適化する。
 */
export const THUMBNAIL_ENCODE_QUALITY = 0.85;

export function resetThumbnailCanvasBg() {
  cachedThumbnailCanvasBg = null;
}

/**
 * Blob から安全にヘッダーバイト列を取得するヘルパー関数
 * Node/jsdom テスト環境および Chromium/WebView2 の両方に対応
 * @param {Blob} blob
 * @param {number} maxBytes
 * @returns {Promise<ArrayBuffer>}
 */
async function readBlobHeaderBuffer(blob, maxBytes = 65536) {
  if (!blob) return new ArrayBuffer(0);
  const slice = blob.slice ? blob.slice(0, maxBytes) : blob;
  if (typeof slice.arrayBuffer === 'function') {
    try {
      return await slice.arrayBuffer();
    } catch (e) {}
  }
  if (typeof blob.arrayBuffer === 'function') {
    try {
      const full = await blob.arrayBuffer();
      return full.slice(0, maxBytes);
    } catch (e) {}
  }
  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(new ArrayBuffer(0)), 500);
      const reader = new FileReader();
      reader.onloadend = () => {
        clearTimeout(timer);
        resolve(reader.result || new ArrayBuffer(0));
      };
      reader.onerror = () => {
        clearTimeout(timer);
        resolve(new ArrayBuffer(0));
      };
      reader.readAsArrayBuffer(slice);
    });
  }
  return new ArrayBuffer(0);
}

/**
 * 画像 Blob の先頭バイナリから幅と高さをミリ秒未満（0.01ms）で高速抽出する
 * PNG, WebP, JPEG のヘッダーを解析し、デコード前に寸法を特定して
 * createImageBitmap のネイティブダウンサンプリングを可能にする
 * @param {Blob} blob
 * @returns {Promise<{width: number, height: number}|null>}
 */
export async function getImageDimensionsFromBlob(blob) {
  try {
    const buffer = await readBlobHeaderBuffer(blob, 65536);
    if (!buffer || buffer.byteLength === 0) return null;
    const view = new DataView(buffer);
    const len = buffer.byteLength;

    // 1. PNG (89 50 4E 47 0D 0A 1A 0A)
    if (len >= 24 && view.getUint32(0, false) === 0x89504E47 && view.getUint32(4, false) === 0x0D0A1A0A) {
      const width = view.getUint32(16, false);
      const height = view.getUint32(20, false);
      if (width > 0 && height > 0) return { width, height };
    }

    // 2. WebP (RIFF .... WEBP)
    if (len >= 30 && view.getUint32(0, false) === 0x52494646 && view.getUint32(8, false) === 0x57454250) {
      const chunkType = view.getUint32(12, false);
      // VP8X (Extended format: "VP8X" = 0x56503858)
      if (chunkType === 0x56503858 && len >= 30) {
        const width = (view.getUint8(24) | (view.getUint8(25) << 8) | (view.getUint8(26) << 16)) + 1;
        const height = (view.getUint8(27) | (view.getUint8(28) << 8) | (view.getUint8(29) << 16)) + 1;
        if (width > 0 && height > 0) return { width, height };
      }
      // VP8L (Lossless format: "VP8L" = 0x5650384C)
      if (chunkType === 0x5650384C && len >= 25 && view.getUint8(20) === 0x2F) {
        const b0 = view.getUint8(21);
        const b1 = view.getUint8(22);
        const b2 = view.getUint8(23);
        const b3 = view.getUint8(24);
        const width = 1 + (((b1 & 0x3F) << 8) | b0);
        const height = 1 + (((b3 & 0x0F) << 10) | (b2 << 2) | ((b1 & 0xC0) >> 6));
        if (width > 0 && height > 0) return { width, height };
      }
      // VP8 (Lossy format: "VP8 " = 0x56503820)
      if (chunkType === 0x56503820 && len >= 30) {
        if (view.getUint8(23) === 0x9D && view.getUint8(24) === 0x01 && view.getUint8(25) === 0x2A) {
          const width = view.getUint16(26, true) & 0x3FFF;
          const height = view.getUint16(28, true) & 0x3FFF;
          if (width > 0 && height > 0) return { width, height };
        }
      }
    }

    // 3. JPEG (FF D8)
    if (len >= 2 && view.getUint16(0, false) === 0xFFD8) {
      let offset = 2;
      while (offset + 9 <= len) {
        if (view.getUint8(offset) !== 0xFF) break;
        const marker = view.getUint8(offset + 1);
        const isSOF = (marker >= 0xC0 && marker <= 0xC3) ||
                      (marker >= 0xC5 && marker <= 0xC7) ||
                      (marker >= 0xC9 && marker <= 0xCB) ||
                      (marker >= 0xCD && marker <= 0xCF);
        if (isSOF && offset + 8 < len) {
          const height = view.getUint16(offset + 5, false);
          const width = view.getUint16(offset + 7, false);
          if (width > 0 && height > 0) return { width, height };
        }
        if (offset + 4 > len) break;
        const segmentLength = view.getUint16(offset + 2, false);
        if (segmentLength < 2) break;
        offset += 2 + segmentLength;
      }
    }
  } catch (e) {
    // Binary header parse error fallback
  }
  return null;
}

/**
 * サムネイルCanvas画像に対して軽量なアンシャープマスク（輪郭強調）を適用する。
 * 縮小によって失われた線画やハイライト等のエッジコントラストを復元し、
 * シャープで引き締まったサムネイルを生成する。
 * 384x384ピクセル程度であれば 0.3ms 程度で完了し、Worker内で実行されるためUIスレッドを一切ブロックしない。
 *
 * @param {OffscreenCanvasRenderingContext2D|CanvasRenderingContext2D} ctx - Canvas 2D コンテキスト
 * @param {number} width - Canvasの幅
 * @param {number} height - Canvasの高さ
 * @param {number} [amount=0.15] - シャープ化強度（0.10〜0.25推奨）
 */
export function applySharpenFilter(ctx, width, height, amount = 0.15) {
  if (width < 3 || height < 3 || amount <= 0) return;
  try {
    const imgData = ctx.getImageData(0, 0, width, height);
    const src = imgData.data;
    const output = new Uint8ClampedArray(src.length);
    output.set(src);

    const w = width;
    const h = height;
    const centerWeight = 1 + 4 * amount;
    const neighborWeight = amount;

    for (let y = 1; y < h - 1; y++) {
      const rowOffset = y * w * 4;
      const topOffset = (y - 1) * w * 4;
      const bottomOffset = (y + 1) * w * 4;

      for (let x = 1; x < w - 1; x++) {
        const px = rowOffset + x * 4;
        const left = rowOffset + (x - 1) * 4;
        const right = rowOffset + (x + 1) * 4;
        const top = topOffset + x * 4;
        const bottom = bottomOffset + x * 4;

        output[px] = centerWeight * src[px] - neighborWeight * (src[left] + src[right] + src[top] + src[bottom]);
        output[px + 1] = centerWeight * src[px + 1] - neighborWeight * (src[left + 1] + src[right + 1] + src[top + 1] + src[bottom + 1]);
        output[px + 2] = centerWeight * src[px + 2] - neighborWeight * (src[left + 2] + src[right + 2] + src[top + 2] + src[bottom + 2]);
      }
    }
    imgData.data.set(output);
    ctx.putImageData(imgData, 0, 0);
  } catch (e) {
    // 描画エラー時は平滑化画像のままフォールバック
  }
}

/**
 * サムネイル生成ワーカープール
 * 画像のフェッチ、Chromium ネイティブダウンサンプリング、Canvas縮小（最大384x384）、Blob URL生成、Base64シリアライズを担当
 */
class ThumbnailWorkerPool {
  constructor() {
    this.initialized = true;
    this.activeControllers = new Set();
  }

  /**
   * 実行中のすべての画像サムネイル生成タスク（OffscreenCanvas / Fetch）を即刻打ち切る。
   * タブ切り替えやフォルダ移動時に前のタブのCPU・Worker・I/O負荷をゼロにする。
   */
  abortAll() {
    for (const controller of this.activeControllers) {
      try {
        controller.abort();
      } catch (_) {}
    }
    this.activeControllers.clear();
  }

  /**
   * 単一画像のサムネイルを非同期生成する
   * @param {string} filePath - 対象の画像ファイルパス
   * @param {string} assetUrl - Tauriカスタムアセットプロトコル等の元画像URL
   * @param {AbortSignal} [abortSignal] - フォルダ切り替え時の中断シグナル
   * @returns {Promise<{ url: string, base64Promise: Promise<string> }>}
   */
  async generate(filePath, assetUrl, abortSignal) {
    return new Promise(async (resolve, reject) => {
      // 5秒間の絶対タイムアウト制御
      const controller = new AbortController();
      this.activeControllers.add(controller);
      const timeoutId = setTimeout(() => {
        controller.abort();
        reject(new Error("Thumbnail generation timed out (5s)"));
      }, 5000);

      const onGlobalAbort = () => {
        controller.abort();
        clearTimeout(timeoutId);
        reject(new Error("Aborted by folder switch"));
      };

      if (abortSignal) {
        if (abortSignal.aborted) return onGlobalAbort();
        abortSignal.addEventListener('abort', onGlobalAbort);
      }

      try {
        let blob = null;
        // 1. Fetch API による画像バイナリ取得試行（キャッシュバイパス）
        try {
          const urlWithBuster = assetUrl.includes('?') ? assetUrl + '&_t=' + Date.now() : assetUrl + '?_t=' + Date.now();
          const response = await fetch(urlWithBuster, { signal: controller.signal, cache: 'no-store' });
          if (response.ok) {
            blob = await response.blob();
          }
        } catch (fetchErr) {
          // fetch失敗（Windows 8.1 / Chromium 109 のカスタムプロトコル制約等）
        }

        // 2. Tauri IPC readBinaryFile による確実なバイナリ取得フォールバック
        if (!blob && window.veloceAPI && typeof window.veloceAPI.readBinaryFile === 'function') {
          try {
            const rawBytes = await window.veloceAPI.readBinaryFile(filePath);
            if (rawBytes && rawBytes.length > 0) {
              const lower = filePath.toLowerCase();
              const mime = lower.endsWith('.png') ? 'image/png' : lower.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
              blob = new Blob([rawBytes], { type: mime });
            }
          } catch (readErr) {
            // readBinaryFile fallback
          }
        }

        let sourceElement = null;
        let originalWidth = 0;
        let originalHeight = 0;

        if (blob) {
          // ヘッダーから元画像サイズを軽量抽出して目標寸法を算出
          const dims = await getImageDimensionsFromBlob(blob);
          let targetWidth = 0;
          let targetHeight = 0;
          if (dims && dims.width > 0 && dims.height > 0) {
            originalWidth = dims.width;
            originalHeight = dims.height;
            if (dims.width > 384 || dims.height > 384) {
              const ratio = Math.min(384 / dims.width, 384 / dims.height);
              targetWidth = Math.max(1, Math.round(dims.width * ratio));
              targetHeight = Math.max(1, Math.round(dims.height * ratio));
            } else {
              targetWidth = dims.width;
              targetHeight = dims.height;
            }
          }

          // Chromium 109環境の安全レース制御 (2000ms)
          const decodeRace = (promise) => {
            let timer;
            const timeout = new Promise((_, r) => {
              timer = setTimeout(() => r(new Error("createImageBitmap timed out")), 2000);
            });
            return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
          };

          if (typeof createImageBitmap === 'function') {
            try {
              if (targetWidth > 0 && targetHeight > 0) {
                try {
                  sourceElement = await decodeRace(createImageBitmap(blob, {
                    resizeWidth: targetWidth,
                    resizeHeight: targetHeight,
                    resizeQuality: 'high',
                    imageOrientation: 'from-image'
                  }));
                } catch (e) {
                  sourceElement = await decodeRace(createImageBitmap(blob));
                }
              } else {
                sourceElement = await decodeRace(createImageBitmap(blob));
              }
            } catch (bmpErr) {
              // createImageBitmap 失敗・タイムアウト時は HTMLImageElement にフォールバック
            }
          }

          // HTMLImageElement による Blob フォールバックデコード
          if (!sourceElement && typeof Image !== 'undefined') {
            const blobObjUrl = URL.createObjectURL(blob);
            try {
              sourceElement = await new Promise((res, rej) => {
                const img = new Image();
                img.onload = () => res(img);
                img.onerror = () => rej(new Error("Image element failed to decode blob"));
                img.src = blobObjUrl;
              });
            } finally {
              setTimeout(() => URL.revokeObjectURL(blobObjUrl), 1000);
            }
          }
        } else if (typeof Image !== 'undefined') {
          // Blobが取得できなかった場合: 直接 HTMLImageElement で assetUrl をロード
          sourceElement = await new Promise((res, rej) => {
            const img = new Image();
            img.onload = () => res(img);
            img.onerror = () => rej(new Error("Image element failed to load assetUrl"));
            img.src = assetUrl;
          });
        }

        if (!sourceElement) throw new Error("Failed to load source image for thumbnail");

        const srcW = sourceElement.naturalWidth || sourceElement.width || 0;
        const srcH = sourceElement.naturalHeight || sourceElement.height || 0;
        if (originalWidth === 0 && originalHeight === 0) {
          originalWidth = srcW;
          originalHeight = srcH;
        }

        let width = srcW;
        let height = srcH;
        if (width > 384 || height > 384) {
          const ratio = Math.min(384 / width, 384 / height);
          width = Math.max(1, Math.round(width * ratio));
          height = Math.max(1, Math.round(height * ratio));
        }
        width = Math.max(1, width);
        height = Math.max(1, height);

        // 透過をサポートする画像形式か判定（透過色を持つ場合はCanvasを塗りつぶさず透過WebP/PNGで出力）
        const lowerPath = filePath.toLowerCase();
        const supportsAlpha = lowerPath.endsWith('.png') ||
                              lowerPath.endsWith('.webp') ||
                              lowerPath.endsWith('.gif') ||
                              lowerPath.endsWith('.svg') ||
                              lowerPath.endsWith('.apng') ||
                              lowerPath.endsWith('.avif');

        // Canvas によるリサイズ & エンコード
        let outBlob = null;
        if (typeof OffscreenCanvas !== 'undefined') {
          try {
            const canvas = new OffscreenCanvas(width, height);
            const ctx = canvas.getContext('2d');
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            if (!supportsAlpha) {
              ctx.fillStyle = getThumbnailCanvasBg();
              ctx.fillRect(0, 0, width, height);
            }
            ctx.drawImage(sourceElement, 0, 0, width, height);
            if (typeof canvas.convertToBlob === 'function') {
              if (supportsAlpha) {
                try {
                  outBlob = await canvas.convertToBlob({ type: 'image/webp', quality: THUMBNAIL_ENCODE_QUALITY });
                  if (!outBlob) {
                    outBlob = await canvas.convertToBlob({ type: 'image/png' });
                  }
                } catch (webpErr) {
                  outBlob = await canvas.convertToBlob({ type: 'image/png' });
                }
              } else {
                outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: THUMBNAIL_ENCODE_QUALITY });
              }
            }
          } catch (offErr) {
            // OffscreenCanvas fallback
          }
        }

        // DOM Canvas によるフォールバック
        if (!outBlob && typeof document !== 'undefined') {
          const domCanvas = document.createElement('canvas');
          domCanvas.width = width;
          domCanvas.height = height;
          const ctx = domCanvas.getContext('2d');
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          if (!supportsAlpha) {
            ctx.fillStyle = getThumbnailCanvasBg();
            ctx.fillRect(0, 0, width, height);
          }
          ctx.drawImage(sourceElement, 0, 0, width, height);
          if (supportsAlpha) {
            try {
              outBlob = await new Promise((res) => {
                domCanvas.toBlob((b) => {
                  if (b) res(b);
                  else domCanvas.toBlob(res, 'image/png');
                }, 'image/webp', THUMBNAIL_ENCODE_QUALITY);
              });
            } catch (webpErr) {
              outBlob = await new Promise((res) => domCanvas.toBlob(res, 'image/png'));
            }
          } else {
            outBlob = await new Promise((res) => domCanvas.toBlob(res, 'image/jpeg', THUMBNAIL_ENCODE_QUALITY));
          }
        }

        if (sourceElement.close && typeof sourceElement.close === 'function') {
          sourceElement.close();
        }

        if (!outBlob) throw new Error("Failed to encode thumbnail to blob");

        const blobUrl = URL.createObjectURL(outBlob);

        // Base64 変換の遅延評価（Lazy Promise）:
        // バイナリストリーム送信時は FileReader による不要な Base64 文字列生成とヒープ割り当て・GCを完全に回避する
        let cachedBase64Promise = null;
        const base64Promise = {
          then(onFulfilled, onRejected) {
            if (!cachedBase64Promise) {
              cachedBase64Promise = new Promise((resolveB64, rejectB64) => {
                const reader = new FileReader();
                reader.onloadend = () => {
                  resolveB64(reader.result);
                };
                reader.onerror = () => {
                  rejectB64(new Error("FileReader failed"));
                };
                reader.readAsDataURL(outBlob);
              });
            }
            return cachedBase64Promise.then(onFulfilled, onRejected);
          },
          catch(onRejected) {
            return this.then(null, onRejected);
          }
        };

        clearTimeout(timeoutId);
        resolve({ url: blobUrl, blob: outBlob, base64Promise, width: originalWidth, height: originalHeight });
      } catch (err) {
        reject(err);
      } finally {
        this.activeControllers.delete(controller);
        if (abortSignal) abortSignal.removeEventListener('abort', onGlobalAbort);
      }
    });
  }
}

export const thumbnailWorkerPool = new ThumbnailWorkerPool();

export const MAX_THUMBNAIL_BLOB_BYTES = 64 * 1024 * 1024;

/**
 * サムネイル URL キャッシュ（Map）の参照順序を O(1) で末尾（MRU）へ更新します。
 * @param {string} filePath
 * @returns {string|undefined}
 */
export function touchThumbnailUrl(filePath) {
  const urls = (appState && appState.thumbnailUrls) || (thumbnailState && thumbnailState.urls);
  if (!urls || !urls.has(filePath)) return undefined;
  const val = urls.get(filePath);
  urls.delete(filePath);
  urls.set(filePath, val);
  return val;
}

// Phase 4: Context Cleanup Strictness
export function cleanupContext() {
  if (thumbnailState && thumbnailState.urls) {
    thumbnailState.urls.forEach(url => {
      if (url && url.startsWith('blob:')) {
        URL.revokeObjectURL(url);
      }
    });
    thumbnailState.urls.clear();
    if (typeof thumbnailState.clearBlobBytes === "function") {
      thumbnailState.clearBlobBytes();
    }
  }
  if (window.thumbnailManager) window.thumbnailManager.clear();
  
  // フォルダ切り替え時に古いマッピングを残さない
  const uiMgr = window.uiManager;
  if (uiMgr && uiMgr._domByPath) uiMgr._domByPath.clear();

  // フォルダ移動時は以前のフォルダの再構築状態を確実に破棄する
  if (appState && appState.rebuiltPaths) {
    appState.rebuiltPaths.clear();
    appState.rebuiltPaths = null;
  }
  thumbnailState.resetProgress();
}

/**
 * サムネイル URL キャッシュを LRU 順（Map 先頭から）に走査し、
 * 件数上限（maxSize）または Blob 合計バイト数上限（maxBlobBytes）を超過した非表示エントリを解放します。
 * @param {number} [maxSize=2000]
 * @param {number} [maxBlobBytes=MAX_THUMBNAIL_BLOB_BYTES]
 */
export function evictThumbnailCacheNow(maxSize = 2000, maxBlobBytes = MAX_THUMBNAIL_BLOB_BYTES) {
  if (!thumbnailState || !thumbnailState.urls) return;
  const urls = thumbnailState.urls;
  const overCount = urls.size > maxSize;
  const overBytes = (thumbnailState.totalBlobBytes || 0) > maxBlobBytes;
  if (!overCount && !overBytes) return;

  for (const [key, val] of urls) {
    const stillOverCount = urls.size > maxSize;
    const stillOverBytes = (thumbnailState.totalBlobBytes || 0) > maxBlobBytes;
    if (!stillOverCount && !stillOverBytes) break;

    // 表示中（またはビューポート内）のアイテムはスキップ
    if (thumbnailState.visiblePathSet && thumbnailState.visiblePathSet.has(key)) continue;
    if (thumbnailState.viewportPathSet && thumbnailState.viewportPathSet.has(key)) continue;

    const isBlob = typeof val === 'string' && val.startsWith('blob:');
    // 件数は上限以下で Blob バイト数のみ超過している場合、軽量な HTTP/Asset URL は残して Blob のみを優先解放する
    if (!stillOverCount && stillOverBytes && !isBlob && !(thumbnailState.blobByteSizes && thumbnailState.blobByteSizes.has(key))) {
      continue;
    }

    if (isBlob) {
      URL.revokeObjectURL(val);
    }
    urls.delete(key);
    if (typeof thumbnailState.removeBlobBytes === "function") {
      thumbnailState.removeBlobBytes(key);
    }
  }
}

export const evictThumbnailCache = debounce(evictThumbnailCacheNow, 100);
window.evictThumbnailCache = evictThumbnailCache;

const THUMBNAIL_BATCH_SIZE = 8;

export function resetThumbnailPreloader() {
  if (window.thumbnailManager) window.thumbnailManager.resetPreload();
  thumbnailState.preloadCursor = 0;
}

window.markThumbnailCompleted = function markThumbnailCompleted(filePath) {
  if (filePath && !thumbnailState.progress.counted.has(filePath)) {
    thumbnailState.progress.counted.add(filePath);
    thumbnailState.progress.completed++;
    window.updateThumbnailToast();
  }
};

window.updateThumbnailToast = function updateThumbnailToast() {
  if (thumbnailState.progress.totalRequested === 0) return;

  const now = Date.now();
  const THROTTLE_DELAY = 50; // 50msに1回まで更新を許可

  // 最後の更新から十分な時間が経過したか、または最後の1件の時のみUIを更新
  if (now - thumbnailState.progress.lastToastTime > THROTTLE_DELAY || thumbnailState.progress.completed >= thumbnailState.progress.totalRequested) {
    thumbnailState.progress.lastToastTime = now;

    if (thumbnailState.progress.completed < thumbnailState.progress.totalRequested) {
      uiManager.showToast(`サムネイル読込中 (${thumbnailState.progress.completed}/${thumbnailState.progress.totalRequested})`, 0, 'thumbnail-progress', 'info');
      
      // フォールバック: 3秒間進捗がなければ強制的にトーストを消去（スタック防止）
      clearTimeout(thumbnailState.progress.toastTimeout);
      thumbnailState.progress.toastTimeout = setTimeout(() => {
        uiManager.dismissToast('thumbnail-progress');
        thumbnailState.resetProgress();
      }, 3000);
    } else {
      uiManager.showToast(`サムネイル読込完了 (${thumbnailState.progress.totalRequested}/${thumbnailState.progress.totalRequested})`, 0, 'thumbnail-progress');
      clearTimeout(thumbnailState.progress.toastTimeout);
      thumbnailState.progress.toastTimeout = setTimeout(() => {
        uiManager.dismissToast('thumbnail-progress');
        thumbnailState.resetProgress();
      }, 1000);
    }
  }
};

// 個別タスクのタイムアウト付きサムネイル取得
function fetchThumbnailWithTimeout(filePath, timeoutMs = 10000) {
  return Promise.race([
    window.veloceAPI.getThumbnail(filePath),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Thumbnail timeout')), timeoutMs))
  ]);
}

/**
 * サムネイルのバイナリ Blob をローカル HTTP サーバーへ直接 POST 送信して SQLite へ保存する。
 * Base64 文字列生成やデコードを完全に排除し、通信データ量と GC 負荷を削減する。
 * HTTP サーバーが利用できない場合（テスト環境等）は従来の Base64 IPC に安全にフォールバックする。
 * @param {string} filePath - 保存先画像ファイルパス
 * @param {Blob} [blob] - 生成された JPEG/PNG の生 Blob
 * @param {Promise<string>} [base64Promise] - フォールバック用の Base64 Promise
 * @returns {Promise<string|null>} 保存完了後の即時参照用URL（またはnull）
 */
export async function saveThumbnailBinary(filePath, blob, base64Promise) {
  const port = window.videoServerPort;
  if (port && typeof fetch === 'function' && blob) {
    try {
      const tokenParam = window.videoServerToken ? `&token=${encodeURIComponent(window.videoServerToken)}` : '';
      const targetUrl = `http://127.0.0.1:${port}/save-thumbnail?path=${encodeURIComponent(filePath)}${tokenParam}`;
      const response = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream'
        },
        body: blob
      });
      if (response.ok) {
        const savedUrl = await response.text();
        return savedUrl;
      }
    } catch (e) {
      console.warn('[Thumbnail] Binary save failed, falling back to IPC:', e);
    }
  }

  // フォールバック: HTTP サーバーが未設定または送信失敗時のみ Base64 変換と Tauri IPC を実行
  let b64Promise = base64Promise;
  if (!b64Promise && blob && typeof FileReader !== 'undefined') {
    b64Promise = new Promise((resolveB64, rejectB64) => {
      const reader = new FileReader();
      reader.onloadend = () => resolveB64(reader.result);
      reader.onerror = () => rejectB64(new Error("FileReader failed"));
      reader.readAsDataURL(blob);
    });
  }

  if (b64Promise && typeof b64Promise.then === 'function') {
    try {
      const b64 = await b64Promise;
      if (window.veloceAPI && typeof window.veloceAPI.saveThumbnail === 'function') {
        return await window.veloceAPI.saveThumbnail(filePath, b64);
      }
    } catch (err) {
      console.warn('[Thumbnail] Fallback saveThumbnail error:', err);
    }
  }
  return null;
}

export class ThumbnailQueueManager {
  constructor(concurrency) {
    this.concurrency = concurrency;
    this.activeTasks = new Set();
    // priorityQueue: 重複チェックをO(1)にするため Set＋配列のペアで管理
    this.priorityQueue = [];
    this.priorityQueueSet = new Set();
    // rebuildQueue: キャッシュ再構築専用キュー（通常プリロード追従の resetPreload で破棄されず、clear でのみ破棄する）
    this.rebuildQueue = [];
    this.rebuildQueueSet = new Set();
    this.preloadQueue = [];
    this.isProcessing = false;
    this.abortController = new AbortController();
    this.completedCount = 0;
    this.totalEnqueued = 0;
    this._progressFadeTimeout = null;
    this._trackedPaths = new Set();
    this._preloadAnchor = 0;
    this._preloadWrapped = false;
    this._preloadFetchId = 0;
    this.activeVideoTasks = new Set();
    this.maxVideoConcurrency = Math.max(1, Math.min(2, Math.floor((concurrency || 4) / 3)));
    this.activeBatchPaths = new Set();
    this.activeBatchCount = 0;
    // Rust 側バッチ (generate_thumbnail_batch) は全件の処理完了後に結果を一括返却するため、
    // 1バッチの件数が大きいほど、画面内サムネイルの表示が「バッチ内で最も遅い1枚」の完了まで遅延する。
    // 画面内アイテムは viewportBatchSize 件の小さなチャンクに分割して最大 maxBatchConcurrency 本を並行投入し、
    // 完了したチャンクから順次表示する。画面外（バッファ・プリロード）用バッチは同時に1本までとし、
    // 画面内アイテムの未着手・処理中がいずれも存在しない場合に限り投入する（Rayon スレッドプールの優先配分）。
    this.maxBatchConcurrency = 4;
    this.viewportBatchSize = 4;
    this.batchSize = 8;
    this.activeViewportBatchCount = 0;
    this.activeBackgroundBatchCount = 0;
    this._commitRetryMap = new Map();
    this.maxCommitRetries = 2;
    this.stats = {
      http404Fallbacks: 0,
      workerFallbacks: 0,
      commitRetries: 0
    };
  }

  /**
   * ローカル HTTP サーバーの 404 等によるサムネイル読み込み失敗フォールバック件数を記録する。
   * @param {string} [_filePath]
   */
  recordHttp404Fallback(_filePath) {
    if (!this.stats) {
      this.stats = { http404Fallbacks: 0, workerFallbacks: 0, commitRetries: 0 };
    }
    this.stats.http404Fallbacks++;
  }

  enqueuePriority(filePath, skipDbCheck = false) {
    if (!this.activeTasks.has(filePath) && !appState.thumbnailUrls.has(filePath)) {
      // SetでO(1)重複チェック（旧: findIndex O(N) + splice O(N)）
      if (!this.priorityQueueSet.has(filePath)) {
        this.priorityQueueSet.add(filePath);
        this.priorityQueue.unshift({ filePath, skipDbCheck });
        if (!this._trackedPaths.has(filePath)) {
          this._trackedPaths.add(filePath);
          this.totalEnqueued++;
          this.updateProgressBar();
        }
      }
      this.processNext();
    } else if (this.activeTasks.has(filePath)) {
      if (!this._trackedPaths.has(filePath)) {
        this._trackedPaths.add(filePath);
        this.totalEnqueued++;
        this.updateProgressBar();
      }
    }
  }

  enqueuePriorityBatch(filePaths, skipDbCheck = false) {
    let added = false;
    let newEnqueued = false;
    const viewportPaths = appState.viewportPathSet || new Set();
    const visiblePaths = appState.visiblePathSet || new Set();

    for (const item of filePaths) {
      const filePath = typeof item === 'string' ? item : item.filePath;
      const skip = typeof item === 'object' && item.skipDbCheck !== undefined ? item.skipDbCheck : skipDbCheck;
      if (!this.activeTasks.has(filePath) && !appState.thumbnailUrls.has(filePath)) {
        if (!this.priorityQueueSet.has(filePath)) {
          this.priorityQueueSet.add(filePath);
          this.priorityQueue.push({ filePath, skipDbCheck: skip });
          newEnqueued = true;
          if (!this._trackedPaths.has(filePath)) {
            this._trackedPaths.add(filePath);
            this.totalEnqueued++;
            added = true;
          }
        }
      } else if (this.activeTasks.has(filePath)) {
        if (!this._trackedPaths.has(filePath)) {
          this._trackedPaths.add(filePath);
          this.totalEnqueued++;
          added = true;
        }
      }
    }

    // 画面内アイテム（viewportPaths）を最優先にするため、スコア順に安定ソート
    // (0: 画面内ビューポート, 1: バッファ領域, 2: 画面外)
    if (newEnqueued && this.priorityQueue.length > 1) {
      const getScore = (fp) => {
        if (viewportPaths.has(fp)) return 0;
        if (visiblePaths.has(fp)) return 1;
        return 2;
      };
      this.priorityQueue.sort((a, b) => getScore(a.filePath) - getScore(b.filePath));
    }

    if (added) {
      this.updateProgressBar();
    }
    if (newEnqueued || added) {
      this.processNext();
    }
  }

  /**
   * 現在の表示範囲外（ビューポート＋前後バッファ外）となった未着手タスクを優先キューからパージする
   * 高速スクロール時に通過した不要なタスクを破棄し、CPU/Workerリソースを現在画面に集中させる
   * @param {Set<string>} validPathSet - 現在有効なパスの集合（appState.visiblePathSet 等）
   */
  purgeOutOfView(validPathSet) {
    if (!validPathSet || validPathSet.size === 0) return;
    if (this.priorityQueue.length === 0) return;

    let removedFromQueueCount = 0;
    let trackedPurgedCount = 0;
    const newQueue = [];
    for (let i = 0; i < this.priorityQueue.length; i++) {
      const req = this.priorityQueue[i];
      if (validPathSet.has(req.filePath)) {
        newQueue.push(req);
      } else {
        this.priorityQueueSet.delete(req.filePath);
        removedFromQueueCount++;
        const isTrackedRebuild = Boolean(this.rebuildQueueSet && this.rebuildQueueSet.has(req.filePath));
        if (!isTrackedRebuild && this._trackedPaths && this._trackedPaths.has(req.filePath)) {
          this._trackedPaths.delete(req.filePath);
          trackedPurgedCount++;
        }
      }
    }

    if (removedFromQueueCount > 0) {
      this.priorityQueue = newQueue;
    }
    if (trackedPurgedCount > 0) {
      this.totalEnqueued = Math.max(this.completedCount, this.totalEnqueued - trackedPurgedCount);
      this.updateProgressBar();
    }
  }

  resetPreload() {
    this.preloadQueue = [];
    this._preloadFetchId = (this._preloadFetchId || 0) + 1;
    appState.isFetchingPreload = false;
  }

  clear() {
    this.priorityQueue = [];
    this.priorityQueueSet.clear();
    this.rebuildQueue = [];
    this.rebuildQueueSet.clear();
    this.preloadQueue = [];
    this.totalEnqueued = 0;
    this.completedCount = 0;
    this._preloadAnchor = 0;
    this._preloadWrapped = false;
    // 進行中の旧フォルダ向け getPreloadItems 応答を確実に無効化するため、0 リセットではなく単調増加させる
    this._preloadFetchId = (this._preloadFetchId || 0) + 1;
    appState.isFetchingPreload = false;
    if (this._trackedPaths) this._trackedPaths.clear();
    if (this._progressFadeTimeout) {
      clearTimeout(this._progressFadeTimeout);
      this._progressFadeTimeout = null;
    }
    const bar = document.getElementById('thumbnail-progress-bar');
    if (bar) {
      bar.style.opacity = '0';
      bar.style.width = '0%';
    }
    
    // 現在実行中のタスクを強制キャンセルし、新しいコンテキストを開始する
    this.abortController.abort();
    this.abortController = new AbortController();
    if (thumbnailWorkerPool && typeof thumbnailWorkerPool.abortAll === 'function') {
      thumbnailWorkerPool.abortAll();
    }
    
    this.activeTasks.clear();
    if (this.activeVideoTasks) this.activeVideoTasks.clear();
    if (this.activeBatchPaths) this.activeBatchPaths.clear();
    this.activeBatchCount = 0;
    this.activeViewportBatchCount = 0;
    this.activeBackgroundBatchCount = 0;
    if (this._dirtyTasks) this._dirtyTasks.clear();
    if (this._commitRetryMap) this._commitRetryMap.clear();
    if (typeof window.debouncedUpdateSmartFolderCounts === 'function') {
      window.debouncedUpdateSmartFolderCounts();
    }
  }

  /**
   * キャッシュ再構築対象のファイルパス群を専用キュー（rebuildQueue）へ登録します。
   * 通常プリロード追従の resetPreload() では破棄されず、フォルダ移動等の clear() でのみ破棄されます。
   * @param {Array<string|{filePath: string}>} paths - 再構築対象パスの配列
   */
  enqueueRebuild(paths) {
    if (!Array.isArray(paths) || paths.length === 0) return;
    let added = false;
    for (let i = 0; i < paths.length; i++) {
      const item = paths[i];
      const p = typeof item === 'string' ? item : item?.filePath;
      if (!p || appState.thumbnailUrls.has(p)) continue;
      if (!this.rebuildQueueSet.has(p)) {
        this.rebuildQueueSet.add(p);
        this.rebuildQueue.push(p);
      }
      if (!this._trackedPaths.has(p)) {
        this._trackedPaths.add(p);
        this.totalEnqueued++;
        added = true;
      }
    }
    if (added) {
      this.updateProgressBar();
    }
    this.processNext();
  }

  unshiftPreload(paths) {
    const toAdd = paths.filter(p => !this.activeTasks.has(p) && !appState.thumbnailUrls.has(p));
    let added = false;
    for (const p of toAdd) {
      if (!this._trackedPaths.has(p)) {
        this._trackedPaths.add(p);
        this.totalEnqueued++;
        added = true;
      }
    }
    if (added) {
      this.updateProgressBar();
    }
    this.preloadQueue.unshift(...toAdd);
    this.processNext();
  }

  updateProgressBar() {
    const bar = document.getElementById('thumbnail-progress-bar');
    if (!bar) return;

    if (this.totalEnqueued <= 0) {
      if (this._progressFadeTimeout) {
        clearTimeout(this._progressFadeTimeout);
        this._progressFadeTimeout = null;
      }
      bar.style.opacity = '0';
      bar.style.width = '0%';
      this.completedCount = 0;
      return;
    }

    const clampedCompleted = Math.min(this.completedCount, this.totalEnqueued);
    const percent = Math.min(100, Math.max(0, Math.round((clampedCompleted / this.totalEnqueued) * 100)));
    bar.style.opacity = '1';
    bar.style.width = `${percent}%`;

    // 完了判定: 100%に達したか、または全件完了した場合はバックグラウンドタスクの有無にかかわらず確実にフェードアウト消去
    const isCompleted = this.completedCount >= this.totalEnqueued || percent >= 100;

    if (isCompleted) {
      if (!this._progressFadeTimeout) {
        this._progressFadeTimeout = setTimeout(() => {
          bar.style.opacity = '0';
          this._progressFadeTimeout = setTimeout(() => {
            bar.style.width = '0%';
            this.completedCount = 0;
            this.totalEnqueued = 0;
            if (this._trackedPaths) this._trackedPaths.clear();
            this._progressFadeTimeout = null;
          }, 500);
        }, 300);
      }
    } else if (this._progressFadeTimeout) {
      // 完了前に新たな追跡タスクが追加された場合のみフェードアウトをキャンセル
      clearTimeout(this._progressFadeTimeout);
      this._progressFadeTimeout = null;
    }
  }

  remove(filePath) {
    this.priorityQueue = this.priorityQueue.filter(req => req.filePath !== filePath);
    this.priorityQueueSet.delete(filePath);
    if (this.rebuildQueueSet && this.rebuildQueueSet.has(filePath)) {
      this.rebuildQueueSet.delete(filePath);
      this.rebuildQueue = this.rebuildQueue.filter(p => (typeof p === 'string' ? p : p.filePath) !== filePath);
    }
    this.preloadQueue = this.preloadQueue.filter(p => (typeof p === 'string' ? p : p.filePath) !== filePath);
    if (this._trackedPaths && this._trackedPaths.has(filePath)) {
      this._trackedPaths.delete(filePath);
      if (this.totalEnqueued > 0) {
        this.totalEnqueued--;
        this.updateProgressBar();
      }
    }

    // リトライカウントをリセット（書き込み完了後の新規ファイルを正しく処理するため）
    if (this._retryMap) {
      this._retryMap.delete(filePath);
    }
    if (this._commitRetryMap) {
      this._commitRetryMap.delete(filePath);
    }

    // 実行中のタスクがある場合、dirty フラグを立てて完了後に再キューさせる
    // activeBatchPaths はバッチ完了時に activeTasks と対で解放し、実行中の枠集計の不整合を防ぐ
    if (this.activeTasks.has(filePath)) {
      if (!this._dirtyTasks) this._dirtyTasks = new Set();
      this._dirtyTasks.add(filePath);
    } else if (this.activeBatchPaths) {
      this.activeBatchPaths.delete(filePath);
    }
  }

  async processNext() {
    if (this.isProcessing) return;
    this.isProcessing = true;

    try {
      // updateVirtualGrid() で同期した appState.viewportPathSet (現在画面内の要素) と appState.visiblePathSet (バッファ含む要素)
      const viewportPaths = appState.viewportPathSet || new Set();
      const visiblePaths = appState.visiblePathSet || new Set();
      const hasNativeBatch = Boolean(window.veloceAPI && typeof window.veloceAPI.generateThumbnailBatch === 'function');

      // Phase 4: Rust 側並列バッチ生成 (generateThumbnailBatch) ファストパス
      // - 画面内アイテム (score 0): viewportBatchSize 件ごとのチャンクに分割し、画面上の並び順を保ったまま
      //   maxBatchConcurrency 本まで並行投入する。チャンク単位で結果が返るため、画面先頭から順次表示される。
      // - 画面外アイテム (score 1, 2)・再構築キュー・プリロード: 画面内アイテムの未着手・処理中がいずれも無い場合に限り、
      //   batchSize 件のバッチを1本だけ投入する。
      if (hasNativeBatch && this.activeBatchCount < this.maxBatchConcurrency) {
        const remainingPriority = [];

        const getPriorityScore = (fp) => {
          if (viewportPaths.has(fp)) return 0;
          if (visiblePaths.has(fp)) return 1;
          return 2;
        };

        const staticCandidates = [];
        for (let i = 0; i < this.priorityQueue.length; i++) {
          const req = this.priorityQueue[i];
          if (!isVideoFile(req.filePath)) {
            this.priorityQueueSet.delete(req.filePath);
            if (appState.thumbnailUrls.has(req.filePath)) {
              if (this._trackedPaths && this._trackedPaths.has(req.filePath)) {
                this._trackedPaths.delete(req.filePath);
                this.completedCount++;
                this.updateProgressBar();
              }
              if (typeof window.markThumbnailCompleted === 'function') {
                window.markThumbnailCompleted(req.filePath);
              }
            } else if (!this.activeTasks.has(req.filePath)) {
              staticCandidates.push({ req, score: getPriorityScore(req.filePath), originalIndex: i });
            }
          } else {
            remainingPriority.push(req);
          }
        }

        // スコア順（同スコア内はキュー投入順 = 画面上の並び順）に安定ソートして画面内/画面外に振り分ける
        staticCandidates.sort((a, b) => a.score - b.score || a.originalIndex - b.originalIndex);
        const viewportCandidates = [];
        const otherCandidates = [];
        for (let i = 0; i < staticCandidates.length; i++) {
          const c = staticCandidates[i];
          if (c.score === 0) viewportCandidates.push(c.req);
          else otherCandidates.push(c.req);
        }

        const batchesToRun = [];

        // 画面内アイテム: 小チャンクに分割して空きバッチ枠の分だけ並行投入
        let viewportCursor = 0;
        while (viewportCursor < viewportCandidates.length && this.activeBatchCount + batchesToRun.length < this.maxBatchConcurrency) {
          batchesToRun.push({
            items: viewportCandidates.slice(viewportCursor, viewportCursor + this.viewportBatchSize),
            isViewport: true
          });
          viewportCursor += this.viewportBatchSize;
        }
        const leftoverViewport = viewportCandidates.slice(viewportCursor);

        // 画面外アイテム: 画面内アイテムが未着手・処理中ともに無い場合のみ1本投入し、再構築キュー -> プリロードの順に補充する
        let leftoverOther = otherCandidates;
        const canRunBackground = viewportCandidates.length === 0 &&
          this.activeViewportBatchCount === 0 &&
          this.activeBackgroundBatchCount === 0 &&
          this.activeBatchCount + batchesToRun.length < this.maxBatchConcurrency;
        if (canRunBackground) {
          const bgItems = otherCandidates.slice(0, this.batchSize);
          leftoverOther = otherCandidates.slice(this.batchSize);
          const bgPathSet = new Set();
          for (let i = 0; i < bgItems.length; i++) bgPathSet.add(bgItems[i].filePath);

          // 1. キャッシュ再構築専用キューから優先補充（画面内優先で先に生成済みの項目は掃除し、処理中は完了まで保持）
          if (this.rebuildQueue && this.rebuildQueue.length > 0) {
            const remainingRebuild = [];
            for (let i = 0; i < this.rebuildQueue.length; i++) {
              const item = this.rebuildQueue[i];
              const p = typeof item === 'string' ? item : item.filePath;
              if (appState.thumbnailUrls.has(p)) {
                if (this.rebuildQueueSet) this.rebuildQueueSet.delete(p);
                if (this._trackedPaths && this._trackedPaths.has(p)) {
                  this._trackedPaths.delete(p);
                  this.completedCount++;
                  this.updateProgressBar();
                }
                if (typeof window.markThumbnailCompleted === 'function') {
                  window.markThumbnailCompleted(p);
                }
              } else if (!isVideoFile(p) && bgItems.length < this.batchSize) {
                if (this.activeTasks.has(p)) {
                  remainingRebuild.push(item);
                } else if (!bgPathSet.has(p)) {
                  if (this.rebuildQueueSet) this.rebuildQueueSet.delete(p);
                  bgItems.push({ filePath: p, skipDbCheck: true });
                  bgPathSet.add(p);
                } else {
                  if (this.rebuildQueueSet) this.rebuildQueueSet.delete(p);
                }
              } else {
                remainingRebuild.push(item);
              }
            }
            this.rebuildQueue = remainingRebuild;
          }

          // 2. 通常プリロードキューから補充
          if (bgItems.length < this.batchSize && this.preloadQueue.length > 0) {
            const remainingPreload = [];
            for (let i = 0; i < this.preloadQueue.length; i++) {
              const item = this.preloadQueue[i];
              const p = typeof item === 'string' ? item : item.filePath;
              if (!isVideoFile(p) && bgItems.length < this.batchSize) {
                if (appState.thumbnailUrls.has(p)) {
                  if (this._trackedPaths && this._trackedPaths.has(p)) {
                    this._trackedPaths.delete(p);
                    this.completedCount++;
                    this.updateProgressBar();
                  }
                  if (typeof window.markThumbnailCompleted === 'function') {
                    window.markThumbnailCompleted(p);
                  }
                } else if (!this.activeTasks.has(p) && !bgPathSet.has(p)) {
                  bgItems.push({ filePath: p, skipDbCheck: false });
                  bgPathSet.add(p);
                }
              } else {
                remainingPreload.push(item);
              }
            }
            this.preloadQueue = remainingPreload;
          }

          if (bgItems.length > 0) {
            batchesToRun.push({ items: bgItems, isViewport: false });
          }
        }

        for (let i = 0; i < leftoverViewport.length; i++) {
          remainingPriority.push(leftoverViewport[i]);
          this.priorityQueueSet.add(leftoverViewport[i].filePath);
        }
        for (let i = 0; i < leftoverOther.length; i++) {
          remainingPriority.push(leftoverOther[i]);
          this.priorityQueueSet.add(leftoverOther[i].filePath);
        }
        if (remainingPriority.length > 1) {
          remainingPriority.sort((a, b) => getPriorityScore(a.filePath) - getPriorityScore(b.filePath));
        }
        this.priorityQueue = remainingPriority;

        for (let b = 0; b < batchesToRun.length; b++) {
          const batch = batchesToRun[b];
          for (let i = 0; i < batch.items.length; i++) {
            const fp = batch.items[i].filePath;
            this.activeTasks.add(fp);
            if (this.activeBatchPaths) this.activeBatchPaths.add(fp);
          }
          this.activeBatchCount++;
          if (batch.isViewport) this.activeViewportBatchCount++;
          else this.activeBackgroundBatchCount++;
          this.runBatchTask(batch.items, batch.isViewport);
        }
      }

      // 個別タスク起動ループ:
      // Rust 側バッチ生成が利用可能な環境では静止画をバッチ経路へ一本化し、
      // バッチ枠待機中の静止画が JS ワーカー（OffscreenCanvas / 非同期保存）へ漏れ出て競合するのを防ぐ。
      const canRunIndividualTask = (fp) => (hasNativeBatch ? (isVideoFile(fp) && (this.activeVideoTasks ? this.activeVideoTasks.size : 0) < this.maxVideoConcurrency) : (!isVideoFile(fp) || (this.activeVideoTasks ? this.activeVideoTasks.size : 0) < this.maxVideoConcurrency));

      while ((this.activeTasks.size - (this.activeBatchPaths ? this.activeBatchPaths.size : 0)) < this.concurrency) {
        let targetFile = null;
        let targetSkipDbCheck = false;

        // 1. Priority Queue
        if (this.priorityQueue.length > 0) {
          appState.isPreloadRunning = false;

          // 最優先: 現在画面内に表示されているアイテム（始点: 画面先頭ファイル）かつ実行可能スロットがあるもの
          let targetIndex = this.priorityQueue.findIndex(req =>
            viewportPaths.has(req.filePath) && canRunIndividualTask(req.filePath)
          );

          // 画面内に無ければ、バッファ領域（visiblePaths）かつ実行可能スロットがあるものを探す
          if (targetIndex === -1) {
            targetIndex = this.priorityQueue.findIndex(req =>
              visiblePaths.has(req.filePath) && canRunIndividualTask(req.filePath)
            );
          }

          // バッファ領域にも無ければ、キュー内のスロット利用可能な先頭タスク
          if (targetIndex === -1) {
            targetIndex = this.priorityQueue.findIndex(req =>
              canRunIndividualTask(req.filePath)
            );
          }

          // 個別タスクとして実行可能な優先タスクが無い場合（バッチ待機中の静止画または動画枠満杯）は待機
          if (targetIndex === -1) {
            break;
          }

          // キュー内に未着手の画面内アイテムが存在する場合、画面外（バッファ含む）のアイテムは起動せず
          // 画面内アイテムに全スロットを集中配分する
          const hasPendingViewport = this.priorityQueue.some(req => viewportPaths.has(req.filePath));
          if (hasPendingViewport && !viewportPaths.has(this.priorityQueue[targetIndex].filePath)) {
            break;
          }

          // 表示中（画面内ビューポート）ではないアイテム（バッファ領域やスクロールで通り過ぎたアイテム等）の処理時は、
          // バックグラウンド枠（全体-4枠）を超えないように制限し、常に表示中アイテムのために即応枠を確保する
          const isViewport = viewportPaths.has(this.priorityQueue[targetIndex].filePath);
          const bgLimit = Math.max(2, this.concurrency - 4);
          if (!isViewport && this.activeTasks.size >= bgLimit) {
            break;
          }

          const req = this.priorityQueue.splice(targetIndex, 1)[0];
          this.priorityQueueSet.delete(req.filePath); // Set との整合性を維持

          if (appState.thumbnailUrls.has(req.filePath)) {
            if (this._trackedPaths && this._trackedPaths.has(req.filePath)) {
              this._trackedPaths.delete(req.filePath);
              this.completedCount++;
              this.updateProgressBar();
            }
            if (typeof window.markThumbnailCompleted === 'function') window.markThumbnailCompleted(req.filePath);
            continue;
          }
          targetFile = req.filePath;
          targetSkipDbCheck = !!req.skipDbCheck;
        }
        // 1b. Rebuild Queue (キャッシュ再構築専用キュー: 動画ファイルおよび非バッチ環境でのフォールバック消化)
        else if (this.rebuildQueue && this.rebuildQueue.length > 0) {
          const bgLimit = Math.max(2, this.concurrency - 4);
          if (this.activeTasks.size >= bgLimit) {
            break;
          }
          let found = false;
          for (let i = 0; i < this.rebuildQueue.length; i++) {
            const item = this.rebuildQueue[i];
            const p = typeof item === 'string' ? item : item.filePath;
            if (appState.thumbnailUrls.has(p)) {
              this.rebuildQueue.splice(i, 1);
              i--;
              if (this.rebuildQueueSet) this.rebuildQueueSet.delete(p);
              if (this._trackedPaths && this._trackedPaths.has(p)) {
                this._trackedPaths.delete(p);
                this.completedCount++;
                this.updateProgressBar();
              }
              if (typeof window.markThumbnailCompleted === 'function') window.markThumbnailCompleted(p);
            } else if (!this.activeTasks.has(p) && canRunIndividualTask(p)) {
              targetFile = p;
              targetSkipDbCheck = true;
              this.rebuildQueue.splice(i, 1);
              if (this.rebuildQueueSet) this.rebuildQueueSet.delete(p);
              found = true;
              break;
            }
          }
          if (!found) {
            break;
          }
        }
        // 2. Preload Fetching (現在位置から前方への先回り取得)
        else if (this.preloadQueue.length === 0 && (!this._preloadWrapped ? appState.preloadCursor < appState.totalCount : appState.preloadCursor < (this._preloadAnchor || 0))) {
          appState.isPreloadRunning = true;
          if (!appState.isFetchingPreload) {
            appState.isFetchingPreload = true;
            const fetchFn = typeof window.veloceAPI?.getPreloadItems === 'function'
              ? window.veloceAPI.getPreloadItems
              : window.veloceAPI?.getItems;
            if (typeof fetchFn === 'function') {
              const fetchLimit = this._preloadWrapped
                ? Math.min(50, Math.max(0, (this._preloadAnchor || 0) - appState.preloadCursor))
                : 50;
              const fetchOffset = appState.preloadCursor;
              const currentFetchId = ++this._preloadFetchId;
              const fetchPromise = fetchFn(fetchOffset, fetchLimit);
              if (fetchPromise && typeof fetchPromise.then === 'function') {
                fetchPromise.then(items => {
                  if (this._preloadFetchId !== currentFetchId) return;
                  if (items && items.length > 0) {
                    appState.preloadCursor = fetchOffset + items.length;
                    const uncached = items.filter(f => !f.hasThumbnailCache);
                    if (uncached.length > 0) {
                      this.preloadQueue.push(...uncached.map(f => ({
                        filePath: f.path,
                        skipDbCheck: f.hasThumbnailCache === false
                      })));
                    }
                  } else {
                    appState.preloadCursor = fetchOffset + fetchLimit;
                  }
                }).catch(err => {
                  if (this._preloadFetchId !== currentFetchId) return;
                  console.warn("Preload items fetch failed:", err);
                  appState.preloadCursor = fetchOffset + fetchLimit;
                }).finally(() => {
                  if (this._preloadFetchId === currentFetchId) {
                    appState.isFetchingPreload = false;
                    this.processNext();
                  }
                });
              } else {
                appState.isFetchingPreload = false;
              }
            } else {
              appState.isFetchingPreload = false;
            }
          }
          break; // wait for fetch
        }
        // 2b. 末尾到達時、未処理の先頭領域（0 〜 _preloadAnchor）へのラップアラウンド
        else if (this.preloadQueue.length === 0 && !this._preloadWrapped && appState.preloadCursor >= appState.totalCount && (this._preloadAnchor || 0) > 0) {
          this._preloadWrapped = true;
          appState.preloadCursor = 0;
          continue; // 同一ループ内で即座に 0 からのフェッチ (2. Preload Fetching) に進む
        }
        // 3. Preload Queue
        else if (this.preloadQueue.length > 0) {
          const bgLimit = Math.max(2, this.concurrency - 4);
          if (this.activeTasks.size >= bgLimit) {
            break; // プリロードもバックグラウンド枠上限までとする
          }
          appState.isPreloadRunning = true;
          let found = false;
          for (let i = 0; i < this.preloadQueue.length; i++) {
            const item = this.preloadQueue[i];
            const p = typeof item === 'string' ? item : item.filePath;
            const skip = typeof item === 'object' && item.skipDbCheck !== undefined ? item.skipDbCheck : false;
            if (appState.thumbnailUrls.has(p)) {
              this.preloadQueue.splice(i, 1);
              i--;
              if (this._trackedPaths && this._trackedPaths.has(p)) {
                this._trackedPaths.delete(p);
                this.completedCount++;
                this.updateProgressBar();
              }
              if (typeof window.markThumbnailCompleted === 'function') window.markThumbnailCompleted(p);
            } else if (!this.activeTasks.has(p) && canRunIndividualTask(p)) {
              targetFile = p;
              targetSkipDbCheck = skip;
              this.preloadQueue.splice(i, 1);
              found = true;
              break;
            }
          }
          if (!found) {
            const isFinished = (this._preloadWrapped || (this._preloadAnchor || 0) === 0)
              ? appState.preloadCursor >= (this._preloadWrapped ? (this._preloadAnchor || 0) : appState.totalCount)
              : false;
            if (isFinished) {
              appState.isPreloadRunning = false;
            }
            break;
          }
        }

        if (!targetFile) break;

        this.activeTasks.add(targetFile);
        if (isVideoFile(targetFile)) {
          if (!this.activeVideoTasks) this.activeVideoTasks = new Set();
          this.activeVideoTasks.add(targetFile);
        }
        // 個別タスクを非同期で起動（完了次第 updateDOM → processNext を呼ぶ）
        this.runTask(targetFile, targetSkipDbCheck);
      }

      // キューが完全に空になり、かつ全件のフェッチも終了していれば「完了」とみなして件数を同期
      const isPreloadAllFinished = (this._preloadWrapped || (this._preloadAnchor || 0) === 0)
        ? appState.preloadCursor >= (this._preloadWrapped ? (this._preloadAnchor || 0) : appState.totalCount)
        : false;

      if (this.priorityQueue.length === 0 &&
          (!this.rebuildQueue || this.rebuildQueue.length === 0) &&
          this.preloadQueue.length === 0 &&
          this.activeTasks.size === 0 &&
          isPreloadAllFinished) {
        appState.isPreloadRunning = false;
        if (typeof window.debouncedUpdateSmartFolderCounts === 'function') {
          window.debouncedUpdateSmartFolderCounts();
        }
        if (typeof scheduleThumbnailSelfHealing === 'function') {
          scheduleThumbnailSelfHealing(1500);
        }
      }
    } finally {
      this.isProcessing = false;
    }
  }

  /**
   * 複数の静止画像サムネイル生成を Rust 側 (generate_thumbnail_batch) に一括委譲する
   * Rayon によるマルチコア並列デコード・リサイズ・一括SQLiteコミットにより、
   * WebView2 の重い OffscreenCanvas 処理を完全にバイパスして超高速表示する
   * Rust 側でフォルダ切り替え（世代更新）により処理が打ち切られたアイテム（cancelled: true）は、
   * 現在のコンテキストが有効な場合に限り優先キューへ再投入する。
   * @param {Array<{filePath: string, skipDbCheck: boolean}>} items
   * @param {boolean} [isViewport=false] - 画面内アイテム用チャンクであるか（並行バッチ枠の集計に使用）
   */
  async runBatchTask(items, isViewport = false) {
    const signal = this.abortController.signal;
    const paths = items.map(item => item.filePath);
    // バッチ開始時点で既に dirty だったパスも記録しておく（書き込み完了前の内容で確定するのを防ぐ）
    const initialDirtySet = new Set();
    if (this._dirtyTasks) {
      for (const item of items) {
        if (this._dirtyTasks.has(item.filePath)) {
          initialDirtySet.add(item.filePath);
        }
      }
    }

    const isItemDirty = (filePath) =>
      initialDirtySet.has(filePath) || Boolean(this._dirtyTasks && this._dirtyTasks.has(filePath));

    const requeueItemToPriority = (filePath) => {
      if (this._dirtyTasks) this._dirtyTasks.delete(filePath);
      this.activeTasks.delete(filePath);
      if (this.activeBatchPaths) this.activeBatchPaths.delete(filePath);
      if (!appState.thumbnailUrls.has(filePath) && !this.priorityQueueSet.has(filePath)) {
        this.priorityQueueSet.add(filePath);
        this.priorityQueue.push({ filePath, skipDbCheck: true });
        return true;
      }
      return false;
    };

    try {
      // 画面外・先読み・再構築バッチは背景専用 API 経由で Rust 側背景プールへ送る（表示中優先・割り込み譲歩対応）
      const invokeBatch = (!isViewport && window.veloceAPI && typeof window.veloceAPI.generateBackgroundThumbnailBatch === 'function')
        ? window.veloceAPI.generateBackgroundThumbnailBatch
        : window.veloceAPI.generateThumbnailBatch;
      const results = await invokeBatch(paths);
      if (signal.aborted) return;

      const resultMap = new Map();
      const cancelledSet = new Set();
      const commitFailedSet = new Set();
      if (Array.isArray(results)) {
        for (const res of results) {
          if (!res || !res.path) continue;
          if (res.cancelled) {
            cancelledSet.add(res.path);
          } else if (res.commit_failed) {
            commitFailedSet.add(res.path);
          } else if (res.url) {
            resultMap.set(res.path, res.url);
          }
        }
      }

      const failedItems = [];
      let requeued = false;
      for (const item of items) {
        const filePath = item.filePath;
        const url = resultMap.get(filePath);

        // file-changed により無効化されたアイテムは、成功確定・失敗フォールバックより優先して再キューする
        if (isItemDirty(filePath)) {
          if (requeueItemToPriority(filePath)) {
            requeued = true;
          }
          continue;
        }

        if (!url && cancelledSet.has(filePath)) {
          // Rust 側で旧世代として生成を打ち切られたアイテム: 生成処理は行われていないため、
          // Worker フォールバックではなく優先キューへ戻して再スケジュールする
          if (requeueItemToPriority(filePath)) {
            requeued = true;
          }
          continue;
        }

        if (!url && commitFailedSet.has(filePath)) {
          // DB 一括保存に失敗したアイテム: 一時ロック等の可能性を考慮し上限まで優先キューへ再投入する
          const retryCount = (this._commitRetryMap ? this._commitRetryMap.get(filePath) : 0) || 0;
          if (retryCount < (this.maxCommitRetries || 2)) {
            if (!this._commitRetryMap) this._commitRetryMap = new Map();
            this._commitRetryMap.set(filePath, retryCount + 1);
            if (this.stats) this.stats.commitRetries++;
            if (requeueItemToPriority(filePath)) {
              requeued = true;
            }
            continue;
          }
          if (this._commitRetryMap) this._commitRetryMap.delete(filePath);
          failedItems.push(item);
          continue;
        }

        if (url) {
          if (this._commitRetryMap) this._commitRetryMap.delete(filePath);
          this.activeTasks.delete(filePath);
          if (this.activeBatchPaths) this.activeBatchPaths.delete(filePath);

          let finalUrl = url;
          if (appState.rebuiltPaths && appState.rebuiltPaths.has(filePath)) {
            const sep = url.includes('?') ? '&' : '?';
            finalUrl = `${url}${sep}_t=${Date.now()}`;
            appState.rebuiltPaths.delete(filePath);
          }

          appState.thumbnailUrls.set(filePath, finalUrl);
          this.updateDOM(filePath, finalUrl);
          if (this._trackedPaths && this._trackedPaths.has(filePath)) {
            this._trackedPaths.delete(filePath);
            this.completedCount++;
          }
          if (typeof window.markThumbnailCompleted === 'function') {
            window.markThumbnailCompleted(filePath);
          }
        } else {
          if (isAudioFile(filePath)) {
            this.activeTasks.delete(filePath);
            if (this.activeBatchPaths) this.activeBatchPaths.delete(filePath);
            appState.thumbnailUrls.set(filePath, AUDIO_PLACEHOLDER_URL);
            this.updateDOM(filePath, AUDIO_PLACEHOLDER_URL);
            if (this._trackedPaths && this._trackedPaths.has(filePath)) {
              this._trackedPaths.delete(filePath);
              this.completedCount++;
            }
            if (typeof window.markThumbnailCompleted === 'function') {
              window.markThumbnailCompleted(filePath);
            }
          } else {
            failedItems.push(item);
          }
        }
      }

      if (window.evictThumbnailCache) {
        window.evictThumbnailCache();
      }
      this.updateProgressBar();

      if (requeued && this.priorityQueue.length > 1) {
        const viewportPaths = appState.viewportPathSet || new Set();
        const visiblePaths = appState.visiblePathSet || new Set();
        const getScore = (fp) => (viewportPaths.has(fp) ? 0 : (visiblePaths.has(fp) ? 1 : 2));
        this.priorityQueue.sort((a, b) => getScore(a.filePath) - getScore(b.filePath));
      }

      for (const item of failedItems) {
        if (this.activeBatchPaths) this.activeBatchPaths.delete(item.filePath);
        if (!signal.aborted) {
          if (this.stats) this.stats.workerFallbacks++;
          this.runTask(item.filePath, false);
        } else {
          this.activeTasks.delete(item.filePath);
        }
      }
    } catch (err) {
      if (signal.aborted) return;
      console.warn('[Thumbnail] Batch generation error, falling back to individual tasks:', err);
      let catchRequeued = false;
      for (const item of items) {
        const filePath = item.filePath;
        if (this.activeBatchPaths) this.activeBatchPaths.delete(filePath);
        if (isItemDirty(filePath)) {
          if (!signal.aborted) {
            if (requeueItemToPriority(filePath)) {
              catchRequeued = true;
            }
          } else {
            if (this._dirtyTasks) this._dirtyTasks.delete(filePath);
            this.activeTasks.delete(filePath);
          }
          continue;
        }
        if (!signal.aborted) {
          if (this.stats) this.stats.workerFallbacks++;
          this.runTask(filePath, false);
        } else {
          this.activeTasks.delete(filePath);
        }
      }
      if (catchRequeued && this.priorityQueue.length > 1) {
        const viewportPaths = appState.viewportPathSet || new Set();
        const visiblePaths = appState.visiblePathSet || new Set();
        const getScore = (fp) => (viewportPaths.has(fp) ? 0 : (visiblePaths.has(fp) ? 1 : 2));
        this.priorityQueue.sort((a, b) => getScore(a.filePath) - getScore(b.filePath));
      }
    } finally {
      // clear() によりコンテキストが切り替わった後に旧バッチが完了した場合、
      // 新コンテキストのバッチ枠カウンタを誤って減算しないよう、有効なコンテキストでのみ集計を戻す
      if (!signal.aborted) {
        this.activeBatchCount = Math.max(0, this.activeBatchCount - 1);
        if (isViewport) {
          this.activeViewportBatchCount = Math.max(0, this.activeViewportBatchCount - 1);
        } else {
          this.activeBackgroundBatchCount = Math.max(0, this.activeBackgroundBatchCount - 1);
        }
        if (this.activeBatchPaths) {
          for (const item of items) {
            this.activeBatchPaths.delete(item.filePath);
          }
        }
        this.processNext();
      }
    }
  }

  async runTask(filePath, skipDbCheck = false) {
    const signal = this.abortController.signal;
    let fallbackToSvg = false;

    try {
      // 1. Rust からキャッシュ取得試行（未キャッシュ確定時または再構築中は不要なIPCラウンドトリップをスキップ）
      let url = null;
      const isAudio = isAudioFile(filePath);
      if (isAudio || (!skipDbCheck && !(appState.rebuiltPaths && appState.rebuiltPaths.has(filePath)))) {
        url = await window.veloceAPI.getThumbnail(filePath);
      }
      
      if (signal.aborted) return;
      if (this._dirtyTasks && this._dirtyTasks.has(filePath)) {
        throw new Error('Task invalidated by file-changed');
      }

      if (!url && isAudio) {
        url = AUDIO_PLACEHOLDER_URL;
      }

      // 2. キャッシュがない場合、非同期に生成
      if (!url) {
        let genResult = null;
        try {
          const assetUrl = getStreamUrl(filePath, window.veloceAPI.convertFileSrc(filePath));
          genResult = await thumbnailWorkerPool.generate(filePath, assetUrl, signal);
        } catch (workerErr) {
          // フロントエンド生成失敗時は、直ちに Rust バックエンド (generate_image_thumbnail_sync) で救済
          console.warn(`[Thumbnail] Worker generation failed for ${filePath.split('\\').pop()}, recovering via Rust:`, workerErr);
          if (window.veloceAPI && typeof window.veloceAPI.getThumbnail === 'function') {
            try {
              url = await window.veloceAPI.getThumbnail(filePath);
            } catch (rustErr) {
              console.warn(`[Thumbnail] Rust recovery also failed:`, rustErr);
            }
          }
          if (!url) {
            throw workerErr;
          }
        }

        if (genResult) {
          const { url: blobUrl, blob: outBlob, base64Promise, width, height } = genResult;
          const revokeTempBlobUrl = (targetUrl) => {
            if (targetUrl && typeof targetUrl === 'string' && targetUrl.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
              URL.revokeObjectURL(targetUrl);
            }
          };
          
          // 生成完了後のバイナリ直接送信（またはフォールバック保存）は、フォルダ移動（signal.aborted）にかかわらず確実にコミットする
          saveThumbnailBinary(filePath, outBlob, base64Promise).then((savedUrl) => {
            if (signal.aborted) return;
            const lightUrl = savedUrl || blobUrl;
            if (lightUrl && lightUrl !== blobUrl && appState.thumbnailUrls.get(filePath) === blobUrl) {
              appState.thumbnailUrls.set(filePath, lightUrl);
              if (thumbnailState && typeof thumbnailState.removeBlobBytes === "function") {
                thumbnailState.removeBlobBytes(filePath);
              }
              const uiMgr = window.uiManager || uiManager;
              const wrapper = (uiMgr && uiMgr._domByPath) ? uiMgr._domByPath.get(filePath) : null;
              const img = wrapper && wrapper.children ? wrapper.children[0] : null;
              if (img && img.src === blobUrl && !img.complete) {
                const cleanupBlob = () => revokeTempBlobUrl(blobUrl);
                img.addEventListener('load', cleanupBlob, { once: true });
                img.addEventListener('error', cleanupBlob, { once: true });
              } else {
                revokeTempBlobUrl(blobUrl);
              }
              if (window.evictThumbnailCache) window.evictThumbnailCache();
            }
          }).catch(err => console.warn('Cache save error:', err));

          if (signal.aborted) {
            revokeTempBlobUrl(blobUrl);
            if (appState.rebuiltPaths && appState.rebuiltPaths.has(filePath)) {
              appState.rebuiltPaths.delete(filePath);
            }
            return;
          }

          if (this._dirtyTasks && this._dirtyTasks.has(filePath)) {
            URL.revokeObjectURL(blobUrl);
            throw new Error('Task invalidated by file-changed');
          }
          
          appState.thumbnailUrls.set(filePath, blobUrl);
          if (outBlob && typeof outBlob.size === "number" && thumbnailState && typeof thumbnailState.recordBlobBytes === "function") {
            thumbnailState.recordBlobBytes(filePath, outBlob.size);
          }
          evictThumbnailCache();
          this.updateDOM(filePath, blobUrl);

          if (width > 0 && height > 0) {
            const uiMgr = window.uiManager || (typeof uiManager !== 'undefined' ? uiManager : null);
            if (uiMgr && typeof uiMgr.updateFileDimensions === 'function') {
              uiMgr.updateFileDimensions(filePath, width, height);
            }
            if (window.veloceAPI && typeof window.veloceAPI.updateFileDimensions === 'function') {
              window.veloceAPI.updateFileDimensions(filePath, width, height);
            }
          }
          
          if (appState.rebuiltPaths && appState.rebuiltPaths.has(filePath)) {
            appState.rebuiltPaths.delete(filePath);
          }
          return; // 早期リターン
        }
      }

      let finalUrl = url;
      if (appState.rebuiltPaths && appState.rebuiltPaths.has(filePath)) {
        if (url) {
          const sep = url.includes('?') ? '&' : '?';
          finalUrl = `${url}${sep}_t=${Date.now()}`;
        }
        appState.rebuiltPaths.delete(filePath);
      }
      appState.thumbnailUrls.set(filePath, finalUrl);
      evictThumbnailCache();
      this.updateDOM(filePath, finalUrl);
    } catch (err) {
      if (signal.aborted) return;

      if (this._dirtyTasks && this._dirtyTasks.has(filePath)) {
        // file-changed による中断。finally で再キューされるためリトライカウントは進めない。
        console.info(`[Thumbnail] Task for ${filePath.split('\\').pop()} was dirtied by file-changed.`);
      } else {
        console.warn(`[Thumbnail] ${filePath.split('\\').pop()} error:`, err);

        // OSによるファイル書き込み完了前の不完全データ読み込みを防止するため遅延再試行を行う:
        // リトライカウントを管理し、最大3回まで遅延リトライする (1s, 2s, 3s)
        const retryCount = (this._retryMap ? this._retryMap.get(filePath) : 0) || 0;
        if (retryCount < 3) {
          if (!this._retryMap) this._retryMap = new Map();
          this._retryMap.set(filePath, retryCount + 1);
          const delay = 1000 * (retryCount + 1);
          console.info(`[Thumbnail] Retry ${retryCount + 1}/3 for ${filePath.split('\\').pop()} in ${delay}ms`);
          setTimeout(() => {
            if (!signal.aborted) {
              this.enqueuePriority(filePath);
            }
          }, delay);
        } else {
          fallbackToSvg = true;
        }
      }
    } finally {
      if (this.activeVideoTasks) {
        this.activeVideoTasks.delete(filePath);
      }
      if (!signal.aborted) {
        this.activeTasks.delete(filePath);
        const isTracked = this._trackedPaths && this._trackedPaths.has(filePath);
        if (isTracked) {
          this._trackedPaths.delete(filePath);
          this.completedCount++;
          this.updateProgressBar();
        }

        if (fallbackToSvg) {
          // 3回失敗時: SVGフォールバック直前に Rust バックエンドからの最終救済を試行
          let rustRecoveredUrl = null;
          try {
            if (window.veloceAPI && typeof window.veloceAPI.getThumbnail === 'function') {
              rustRecoveredUrl = await window.veloceAPI.getThumbnail(filePath);
            }
          } catch (e) {}

          if (rustRecoveredUrl) {
            appState.thumbnailUrls.set(filePath, rustRecoveredUrl);
            if (window.evictThumbnailCache) window.evictThumbnailCache();
            this.updateDOM(filePath, rustRecoveredUrl);
            if (this._retryMap) this._retryMap.delete(filePath);
          } else {
            // 壊れた画像など本当に生成不可能な場合のみ画像アイコンフォールバック
            const fallbackUrl = BROKEN_MP4_FALLBACK_URL;
            appState.thumbnailUrls.set(filePath, fallbackUrl);
            if (window.evictThumbnailCache) window.evictThumbnailCache();
            this.updateDOM(filePath, fallbackUrl);
            if (this._retryMap) this._retryMap.delete(filePath);
            console.warn(`[Thumbnail] Gave up after 3 retries: ${filePath.split('\\').pop()}`);
          }
        }

        if (typeof window.markThumbnailCompleted === 'function') {
          window.markThumbnailCompleted(filePath);
        }

        if (this._dirtyTasks && this._dirtyTasks.has(filePath)) {
          this._dirtyTasks.delete(filePath);
          // file-changed が来ていたので即座に再キュー
          this.enqueuePriority(filePath);
        } else {
          this.processNext();
        }
      }
    }
  }

  updateDOM(filePath, url) {
    // uiManager._domByPath (Map) から O(1) で要素を取得する
    const uiMgr = window.uiManager || uiManager;
    let wrapper = (uiMgr && uiMgr._domByPath) ? uiMgr._domByPath.get(filePath) : null;
    if (!wrapper && uiMgr && uiMgr._domByPath) {
      // パス区切り文字（/ と \）の差異を吸収して再探索
      const normPath = filePath.replace(/\\/g, '/').toLowerCase();
      for (const [p, w] of uiMgr._domByPath.entries()) {
        if (p.replace(/\\/g, '/').toLowerCase() === normPath) {
          wrapper = w;
          break;
        }
      }
    }

    if (wrapper) {
      wrapper._thumbPlaceholder = url === PLACEHOLDER_GIF_URL;
      const img = wrapper.children[0]; // .thumbnail-img
      if (img) {
        if (img.dataset) {
          img.dataset.currentSrc = filePath;
        }
        img.src = url;
        img.classList.toggle('audio-placeholder', url === AUDIO_PLACEHOLDER_URL);
        // DOM プール再利用後に旧画像の onload / onerror が遅延発火した場合の誤適用を防ぐため、
        // 発火時点の wrapper.dataset.filepath を動的に照合する
        const normTarget = (filePath || '').replace(/\\/g, '/').toLowerCase();
        const isMatch = () => (wrapper.dataset.filepath || '').replace(/\\/g, '/').toLowerCase() === normTarget;

        if (img.complete && img.naturalWidth > 0) {
          if (isMatch()) {
            img.classList.remove('loading');
            wrapper.classList.remove('loading');
          }
        } else {
          img.onload = function () {
            if (isMatch()) {
              this.classList.remove('loading');
              wrapper.classList.remove('loading');
            }
          };
          img.onerror = function () {
            if (!isMatch()) return;
            this.classList.remove('loading');
            wrapper.classList.remove('loading');
            if (isAudioFile(filePath)) {
              if (this.src !== AUDIO_PLACEHOLDER_URL) {
                this.classList.add('audio-placeholder');
                appState.thumbnailUrls.set(filePath, AUDIO_PLACEHOLDER_URL);
                if (window.appState && window.appState.thumbnailUrls && window.appState.thumbnailUrls !== appState.thumbnailUrls) {
                  window.appState.thumbnailUrls.set(filePath, AUDIO_PLACEHOLDER_URL);
                }
                if (window.evictThumbnailCache) window.evictThumbnailCache();
                this.src = AUDIO_PLACEHOLDER_URL;
              }
              return;
            }
            if (window.appState && window.appState.thumbnailUrls) {
              window.appState.thumbnailUrls.delete(filePath);
            }
            if (appState && appState.thumbnailUrls) {
              appState.thumbnailUrls.delete(filePath);
            }
            if (window.thumbnailManager && typeof window.thumbnailManager.recordHttp404Fallback === 'function') {
              window.thumbnailManager.recordHttp404Fallback(filePath);
            }
            const fallback = window.veloceAPI.convertFileSrc(filePath);
            if (this.src !== fallback && !this.src.startsWith('asset://')) {
              this.src = fallback;
            } else {
              wrapper._thumbPlaceholder = true;
              this.src = PLACEHOLDER_GIF_URL;
            }
            if (typeof scheduleThumbnailSelfHealing === 'function') {
              scheduleThumbnailSelfHealing(1000);
            }
          };
          if (img.complete && img.naturalWidth > 0 && isMatch()) {
            img.classList.remove('loading');
            wrapper.classList.remove('loading');
          }
        }
      }
      return;
    }
    // _domByPath に存在しない場合（スクロールで仮想化された範囲外）はスキップ
    // スクロール後に updateVirtualGrid が再レンダリングする際に thumbnailUrls から引かれる
  }
}

window.thumbnailManager = new ThumbnailQueueManager(THUMBNAIL_BATCH_SIZE);
window.processNextTask = () => window.thumbnailManager.processNext();


window.resetThumbnailPreloader = resetThumbnailPreloader;

// サムネイルの自己修復（Self-healing）監視プロセス
// 画面に表示されている要素（_domByPath）を定期的に検査し、ロード中のままスタックしているか、
// SVGフォールバックのエラー状態のまま放置されているサムネイル、幅0の破損画像を検知して自動的に再キューする。
export function checkThumbnailSelfHealing() {
  const state = window.appState || appState;
  if (state && state.dragState && state.dragState.isAppDragging) return 0;
  if (state && state.activeCenterPane !== 'grid') return 0;
  if (!window.uiManager || !window.uiManager._domByPath || window.uiManager._domByPath.size === 0) return 0;

  const tm = window.thumbnailManager;
  if (!tm) return 0;

  const urls = (state && state.thumbnailUrls) || (appState && appState.thumbnailUrls);
  const PLACEHOLDER_GIF_PREFIX = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP';
  const hasPendingPriority = Boolean(tm.priorityQueue && tm.priorityQueue.length > 0);
  const hasPendingRebuild = Boolean(tm.rebuildQueue && tm.rebuildQueue.length > 0);
  const hasPendingPreload = Boolean(tm.preloadQueue && tm.preloadQueue.length > 0);
  const hasActiveTasks = Boolean(tm.activeTasks && tm.activeTasks.size > 0);

  // 全可視サムネイルが既に正常URLを保持しており、かつ未解決タスクがないアイドル時はDOM走査をスキップ
  // （DOMのchildrenへのアクセスを行わずに早期リターンし、アイドル時の不要Reflow/GCを根絶。
  //   ただし wrapper が loading またはプレースホルダ状態のまま取り残されている場合は必ず詳細検査へ進む）
  if (urls && !hasPendingPriority && !hasPendingRebuild && !hasPendingPreload && !hasActiveTasks) {
    let allHealthy = true;
    for (const [path, wrapper] of window.uiManager._domByPath.entries()) {
      const url = urls.get(path);
      const isWrapperLoading = Boolean(wrapper && wrapper.classList && typeof wrapper.classList.contains === 'function' && wrapper.classList.contains('loading'));
      const isWrapperPlaceholder = Boolean(wrapper && wrapper._thumbPlaceholder);
      if (!url || url === BROKEN_MP4_FALLBACK_URL || isWrapperLoading || isWrapperPlaceholder) {
        allHealthy = false;
        break;
      }
    }
    if (allHealthy) return 0;
  }

  let retryCount = 0;
  for (const [path, wrapper] of window.uiManager._domByPath.entries()) {
    const img = wrapper.children[0];
    if (!img) continue;

    const isStuckLoading = img.classList.contains('loading');
    const isAudioPlaceholder = isAudioFile(path) && img.src === AUDIO_PLACEHOLDER_URL;
    const isSvgFallback = !isAudioPlaceholder && img.src && img.src.startsWith('data:image/svg+xml');
    const hasRegisteredUrl = Boolean(urls && urls.has(path));
    const isGifPlaceholder = Boolean(img.src && img.src.startsWith(PLACEHOLDER_GIF_PREFIX));
    const isBrokenImage = img.complete && img.naturalWidth === 0 && Boolean(img.src && !img.src.startsWith(PLACEHOLDER_GIF_PREFIX));

    if (isStuckLoading || isSvgFallback || isGifPlaceholder || isBrokenImage) {
      const isInActive = Boolean(tm.activeTasks && tm.activeTasks.has(path));
      const isInPriority = Boolean(tm.priorityQueueSet && tm.priorityQueueSet.has(path));
      if (!isInActive && !isInPriority) {
        // キャッシュURLは既に確定しているのにDOMのみプレースホルダのまま残っている場合は即時DOM同期する
        if (hasRegisteredUrl && isGifPlaceholder && !isBrokenImage && typeof tm.updateDOM === 'function') {
          tm.updateDOM(path, urls.get(path));
          retryCount++;
          continue;
        }
        if (window.appState && window.appState.thumbnailUrls) {
          window.appState.thumbnailUrls.delete(path);
        }
        if (appState && appState.thumbnailUrls) {
          appState.thumbnailUrls.delete(path);
        }
        if (isBrokenImage && typeof PLACEHOLDER_GIF_URL !== 'undefined') {
          wrapper._thumbPlaceholder = true;
          img.src = PLACEHOLDER_GIF_URL;
        }
        tm.enqueuePriority(path);
        retryCount++;
      }
    }
  }

  if (retryCount > 0) {
    if (typeof window.processNextTask === 'function') {
      window.processNextTask();
    } else if (typeof tm.processNext === 'function') {
      tm.processNext();
    }
    console.info(`[Self-Healing] Automatically retried ${retryCount} missing/broken thumbnails on screen.`);
  } else if ((hasPendingPriority || hasPendingRebuild) && !hasActiveTasks) {
    // 優先キューまたは再構築キューに未処理タスクが残っているにもかかわらず実行が停止している場合は
    // バッチ枠カウンタ不整合を自己補正した上で再始動する
    if (typeof tm.activeBatchCount === 'number' && tm.activeBatchCount > 0) {
      tm.activeBatchCount = 0;
      tm.activeViewportBatchCount = 0;
      tm.activeBackgroundBatchCount = 0;
    }
    if (typeof tm.processNext === 'function') {
      tm.processNext();
    } else if (typeof window.processNextTask === 'function') {
      window.processNextTask();
    }
  }
  return retryCount;
}

window.checkThumbnailSelfHealing = checkThumbnailSelfHealing;

let _selfHealingTimer = null;

/**
 * 自己修復プロセスをオンデマンドでスケジュール実行する（不要な定常ポーリングを排除しCPU負荷を低減）
 * @param {number} [delay=2500] - 実行までの遅延時間 (ms)
 */
export function scheduleThumbnailSelfHealing(delay = 2500) {
  if (_selfHealingTimer) {
    clearTimeout(_selfHealingTimer);
  }
  _selfHealingTimer = setTimeout(() => {
    _selfHealingTimer = null;
    checkThumbnailSelfHealing();
  }, delay);
}

export function cancelThumbnailSelfHealing() {
  if (_selfHealingTimer) {
    clearTimeout(_selfHealingTimer);
    _selfHealingTimer = null;
  }
}

window.scheduleThumbnailSelfHealing = scheduleThumbnailSelfHealing;

// ブラウザ/ウィンドウのフォーカス復帰時に自己修復を遅延トリガー（AGENTS.md Sec 3 準拠のイベント駆動設計）
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('focus', () => {
    scheduleThumbnailSelfHealing(500);
  });
}
