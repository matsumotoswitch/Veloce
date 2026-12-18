/**
 * @file settings-store.js
 * @description
 * アプリケーション設定（タブ状態、最後に開いたフォルダ、お気に入り、ウィンドウサイズ等）を
 * SQLite (`veloce_settings.db`) を Single Source of Truth として一元管理するストア。
 * 
 * ## アーキテクチャ
 * - 起動時に SQLite (`veloce_settings.db`) から全設定をメモリ内キャッシュ (`_cache`) へ一括展開し、
 *   UI側からの読み込みを同期的かつ O(1) で即座に提供。
 * - 変更時は即座にメモリ内キャッシュおよび localStorage を更新し、100msデバウンスにより
 *   SQLite への書き込みトランザクションをバッチ処理してディスクI/O負荷を最小化。
 * - 起動時の調停仕様（4条件）:
 *   1. localStorage なし & DBなし: 新規作成・空設定で初期化
 *   2. localStorage あり & DBなし: 新規作成・localStorage の設定をDBへ移行して採用
 *   3. localStorage なし & DBあり: DBの設定に従って起動
 *   4. localStorage あり & DBあり: DBの設定に従って起動（DB優先、localStorage をDB内容で同期）
 */

(function (global) {
  'use strict';

  class SettingsStoreClass {
    constructor() {
      this._cache = {};
      this._initialized = false;
      this._initFailed = false;
      this._initPromise = null;
      this._pendingWrites = new Map();
      this._debounceTimer = null;
      this._api = null;
    }

    /**
     * 設定ストアの初期化が完了しているかを返す。
     * @returns {boolean}
     */
    isInitialized() {
      return this._initialized === true;
    }

    /**
     * 設定ストアの DB 読み込みが失敗したかを返す。
     * @returns {boolean}
     */
    didInitFail() {
      return this._initFailed === true;
    }

    /**
     * 設定ストアの初期化
     * 起動時に localStorage 内のエントリを収集し、Rust側の initSettings を通じて
     * 4条件に基づく調停・移行・ロードを行い、メモリ内キャッシュと localStorage を最新化します。
     * 同時呼び出し時は同一の Promise を共有し、初期化競合を防止します。
     * @param {Object} [api] - veloceAPI オブジェクト（省略時は window.veloceAPI を使用）
     * @returns {Promise<Object<string, string>>}
     */
    async init(api) {
      if (this._initialized) {
        return this._cache;
      }
      if (this._initPromise) {
        return this._initPromise;
      }
      this._initPromise = this._performInit(api);
      try {
        return await this._initPromise;
      } finally {
        this._initPromise = null;
      }
    }

    /**
     * 設定ストア初期化の実体処理。
     * @private
     * @param {Object} [api]
     * @returns {Promise<Object<string, string>>}
     */
    async _performInit(api) {
      this._initFailed = false;
      this._api = api || (typeof window !== 'undefined' ? window.veloceAPI : null);

      // 1. localStorage からプロセス間通信用の一時キーを除外した全設定を収集
      const localEntries = {};
      try {
        const storage = typeof window !== 'undefined' && window.localStorage ? window.localStorage : (global.localStorage || null);
        if (storage) {
          const len = storage.length || 0;
          for (let i = 0; i < len; i++) {
            const k = storage.key(i);
            if (k && !k.startsWith('viewerPaths') && !k.startsWith('viewerStartIndex') && !k.startsWith('viewerInitialData')) {
              const v = storage.getItem(k);
              if (v !== null && v !== undefined) {
                localEntries[k] = String(v);
              }
            }
          }
        }
      } catch (e) {
        console.warn('[SettingsStore] Failed to read localStorage:', e);
      }

      // 2. Rust側の init_settings を呼び出して4条件の調停を実施
      let loadedSettings = {};
      try {
        if (this._api && typeof this._api.initSettings === 'function') {
          loadedSettings = await this._api.initSettings(localEntries);
        } else if (typeof window !== 'undefined' && window.__TAURI__ && window.__TAURI__.invoke) {
          loadedSettings = await window.__TAURI__.invoke('init_settings', { entriesFromLocalstorage: localEntries });
        } else {
          // テスト環境やTauri外でのフォールバック
          loadedSettings = localEntries;
        }
      } catch (e) {
        console.error('[SettingsStore] Failed to init settings from DB, falling back to local entries:', e);
        this._initFailed = true;
        loadedSettings = localEntries;
      }

      // 3. メモリ内キャッシュへ格納
      this._cache = Object.assign({}, loadedSettings);
      this._initialized = true;

      // 4. localStorage も DB の内容で最新化（ケース3・4で DB 優先の差分同期を行い、一致キーの冗長な同期書込を回避）
      try {
        const storage = typeof window !== 'undefined' && window.localStorage ? window.localStorage : (global.localStorage || null);
        if (storage) {
          const isTempKey = (k) => k === 'viewerPaths' || k === 'viewerStartIndex' || k === 'viewerInitialData';
          const cacheKeys = Object.keys(this._cache);

          // localStorage にのみ残存する不要キーを削除（一時キーは保持）
          const keysToRemove = [];
          const len = storage.length || 0;
          for (let i = 0; i < len; i++) {
            const k = storage.key(i);
            if (k && !isTempKey(k) && !Object.prototype.hasOwnProperty.call(this._cache, k)) {
              keysToRemove.push(k);
            }
          }
          for (let i = 0; i < keysToRemove.length; i++) {
            storage.removeItem(keysToRemove[i]);
          }

          // 値が異なる、または未存在のキーのみ書き込む
          for (let i = 0; i < cacheKeys.length; i++) {
            const k = cacheKeys[i];
            const nextVal = String(this._cache[k]);
            if (storage.getItem(k) !== nextVal) {
              storage.setItem(k, nextVal);
            }
          }
        }
      } catch (e) {
        console.warn('[SettingsStore] Failed to sync localStorage with DB settings:', e);
      }

      return this._cache;
    }

    /**
     * 設定値の同期的取得 (O(1))
     * @param {string} key - 設定キー
     * @param {string|null} [defaultValue=null] - 未設定時のデフォルト値
     * @returns {string|null}
     */
    getItem(key, defaultValue = null) {
      if (Object.prototype.hasOwnProperty.call(this._cache, key)) {
        return this._cache[key];
      }
      // 初期化前などの安全策として localStorage をフォールバック参照
      try {
        const storage = typeof window !== 'undefined' && window.localStorage ? window.localStorage : (global.localStorage || null);
        if (storage) {
          const v = storage.getItem(key);
          if (v !== null && v !== undefined) {
            return v;
          }
        }
      } catch (_) {}
      return defaultValue;
    }

    /**
     * 設定値の同期的書き込みおよび非同期永続化
     * @param {string} key - 設定キー
     * @param {any} value - 保存する値（内部で文字列化）
     */
    setItem(key, value) {
      // 初期化完了前に tabsState / tabsStateBackup が空状態等で上書きされるのをストレージ層でも遮断する
      if (!this._initialized && (key === 'tabsState' || key === 'tabsStateBackup')) {
        return;
      }
      const strVal = String(value);
      this._cache[key] = strVal;

      try {
        const storage = typeof window !== 'undefined' && window.localStorage ? window.localStorage : (global.localStorage || null);
        if (storage) {
          storage.setItem(key, strVal);
        }
      } catch (_) {}

      this._queueSave(key, strVal);
    }

    /**
     * 設定項目の削除
     * @param {string} key - 設定キー
     */
    removeItem(key) {
      delete this._cache[key];
      this._pendingWrites.delete(key);

      try {
        const storage = typeof window !== 'undefined' && window.localStorage ? window.localStorage : (global.localStorage || null);
        if (storage) {
          storage.removeItem(key);
        }
      } catch (_) {}

      if (this._api && typeof this._api.deleteSetting === 'function') {
        this._api.deleteSetting(key).catch(err => console.error('[SettingsStore] deleteSetting failed:', err));
      } else if (typeof window !== 'undefined' && window.__TAURI__ && window.__TAURI__.invoke) {
        window.__TAURI__.invoke('delete_setting', { key }).catch(err => console.error('[SettingsStore] deleteSetting failed:', err));
      }
    }

    /**
     * 非同期バッチ保存のキューイング（100msデバウンス）
     * @private
     */
    _queueSave(key, value) {
      this._pendingWrites.set(key, value);
      if (this._debounceTimer) {
        clearTimeout(this._debounceTimer);
      }
      this._debounceTimer = setTimeout(() => {
        this.flush();
      }, 100);
    }

    /**
     * 保留中の保存キューを即座に SQLite に書き込む
     * @returns {Promise<void>}
     */
    async flush() {
      if (this._debounceTimer) {
        clearTimeout(this._debounceTimer);
        this._debounceTimer = null;
      }
      if (this._pendingWrites.size === 0) {
        return;
      }

      const entries = {};
      this._pendingWrites.forEach((v, k) => {
        entries[k] = v;
      });
      this._pendingWrites.clear();

      try {
        if (this._api && typeof this._api.setSettingsBatch === 'function') {
          await this._api.setSettingsBatch(entries);
        } else if (typeof window !== 'undefined' && window.__TAURI__ && window.__TAURI__.invoke) {
          await window.__TAURI__.invoke('set_settings_batch', { settings: entries });
        }
      } catch (e) {
        console.error('[SettingsStore] Failed to save settings batch to DB:', e);
      }
    }

    /**
     * 現在の全設定のスナップショットを取得
     * @returns {Object<string, string>}
     */
    getAll() {
      return Object.assign({}, this._cache);
    }

    /**
     * テスト環境等で内部状態をリセットする
     */
    resetForTesting() {
      if (this._debounceTimer) {
        clearTimeout(this._debounceTimer);
        this._debounceTimer = null;
      }
      this._cache = {};
      this._pendingWrites.clear();
      this._initialized = false;
      this._initFailed = false;
      this._initPromise = null;
      this._api = null;
    }
  }

  const SettingsStore = new SettingsStoreClass();

  /**
   * 設定値を取得する（SettingsStore優先、フォールバックとしてlocalStorage）
   * @param {string} key
   * @param {string|null} [defaultValue=null]
   * @returns {string|null}
   */
  function getSetting(key, defaultValue = null) {
    if (SettingsStore) {
      return SettingsStore.getItem(key, defaultValue);
    }
    if (typeof localStorage !== 'undefined') {
      const v = localStorage.getItem(key);
      return v !== null ? v : defaultValue;
    }
    return defaultValue;
  }

  /**
   * 設定値を保存する（SettingsStore経由でSQLite永続化およびlocalStorage同期）
   * @param {string} key
   * @param {any} value
   */
  function setSetting(key, value) {
    if (SettingsStore) {
      SettingsStore.setItem(key, value);
    } else if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, String(value));
    }
  }

  /**
   * フォルダパスまたはスマートフォルダURIを正規化します。
   * @param {string} folderPath
   * @returns {string}
   */
  function normalizeFolderPath(folderPath) {
    if (!folderPath || typeof folderPath !== 'string') return '';
    const trimmed = folderPath.trim();
    if (trimmed.startsWith('smart://')) {
      return trimmed;
    }
    if (/^[a-zA-Z]:[\\/]?$/.test(trimmed)) {
      return trimmed.replace(/\//g, '\\').toUpperCase().replace(/([a-zA-Z]:)$/, '$1\\');
    }
    return trimmed.replace(/[\\/]+$/, '').replace(/\//g, '\\');
  }

  /**
   * 指定したフォルダまたはスマートフォルダに保存されたソート設定を取得します。
   * @param {string} folderPath - フォルダパスまたはスマートフォルダURI
   * @returns {{ key: string, asc: boolean } | null}
   */
  function getFolderSort(folderPath) {
    const norm = normalizeFolderPath(folderPath);
    if (!norm) return null;
    const raw = getSetting(`folder_sort:${norm}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.key === 'string' && typeof parsed.asc === 'boolean') {
        return { key: parsed.key, asc: parsed.asc };
      }
    } catch (e) {
      console.warn('[SettingsStore] Failed to parse folder sort for', folderPath, e);
    }
    return null;
  }

  /**
   * 指定したフォルダまたはスマートフォルダのソート設定を保存します。
   * @param {string} folderPath - フォルダパスまたはスマートフォルダURI
   * @param {{ key: string, asc: boolean }} sortConfig - ソート設定
   */
  function setFolderSort(folderPath, sortConfig) {
    const norm = normalizeFolderPath(folderPath);
    if (!norm || !sortConfig || typeof sortConfig.key !== 'string') return;
    const value = JSON.stringify({
      key: sortConfig.key,
      asc: Boolean(sortConfig.asc)
    });
    setSetting(`folder_sort:${norm}`, value);
  }

  // グローバルおよびモジュールへの公開
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      SettingsStore,
      SettingsStoreClass,
      getSetting,
      setSetting,
      normalizeFolderPath,
      getFolderSort,
      setFolderSort
    };
  }
  if (typeof window !== 'undefined') {
    window.SettingsStore = SettingsStore;
    window.getSetting = getSetting;
    window.setSetting = setSetting;
    window.normalizeFolderPath = normalizeFolderPath;
    window.getFolderSort = getFolderSort;
    window.setFolderSort = setFolderSort;
  }
  if (typeof global !== 'undefined') {
    global.SettingsStore = SettingsStore;
    global.getSetting = getSetting;
    global.setSetting = setSetting;
    global.normalizeFolderPath = normalizeFolderPath;
    global.getFolderSort = getFolderSort;
    global.setFolderSort = setFolderSort;
  }
})(typeof window !== 'undefined' ? window : globalThis);

export const SettingsStore = typeof window !== 'undefined' && window.SettingsStore ? window.SettingsStore : (typeof global !== 'undefined' && global.SettingsStore ? global.SettingsStore : null);
export const SettingsStoreClass = typeof window !== 'undefined' && window.SettingsStoreClass ? window.SettingsStoreClass : (typeof global !== 'undefined' && global.SettingsStoreClass ? global.SettingsStoreClass : null);
export const getSetting = typeof window !== 'undefined' && window.getSetting ? window.getSetting : (typeof global !== 'undefined' && global.getSetting ? global.getSetting : function(k, d = null) { return d; });
export const setSetting = typeof window !== 'undefined' && window.setSetting ? window.setSetting : (typeof global !== 'undefined' && global.setSetting ? global.setSetting : function() {});
export const normalizeFolderPath = typeof window !== 'undefined' && window.normalizeFolderPath ? window.normalizeFolderPath : (typeof global !== 'undefined' && global.normalizeFolderPath ? global.normalizeFolderPath : function(p) { return p || ''; });
export const getFolderSort = typeof window !== 'undefined' && window.getFolderSort ? window.getFolderSort : (typeof global !== 'undefined' && global.getFolderSort ? global.getFolderSort : function() { return null; });
export const setFolderSort = typeof window !== 'undefined' && window.setFolderSort ? window.setFolderSort : (typeof global !== 'undefined' && global.setFolderSort ? global.setFolderSort : function() {});
