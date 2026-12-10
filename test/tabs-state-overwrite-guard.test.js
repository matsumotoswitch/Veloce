import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SettingsStore } from '../src/common/settings-store.js';
import {
  TABS_STATE_KEY,
  TABS_STATE_BACKUP_KEY,
  parseTabsStatePayload,
  restoreTabsState,
  saveTabsState,
  resetTabPersistenceState,
  getTabPersistenceState,
  isTabsRestored,
  isTabsOverwriteBlocked
} from '../src/renderer/renderer-tabs.js';

function createMockStorage(initialEntries = {}) {
  const map = new Map(Object.entries(initialEntries));
  return {
    get length() {
      return map.size;
    },
    getItem: vi.fn((k) => (map.has(k) ? map.get(k) : null)),
    setItem: vi.fn((k, v) => {
      map.set(k, String(v));
    }),
    removeItem: vi.fn((k) => {
      map.delete(k);
    }),
    clear: vi.fn(() => {
      map.clear();
    }),
    key: vi.fn((idx) => Array.from(map.keys())[idx] || null),
    _map: map
  };
}

function createMockAppState(overrides = {}) {
  return {
    tabs: [],
    activeTabIndex: -1,
    currentDirectory: '',
    searchQuery: '',
    sortConfig: { key: 'name', asc: true },
    favorites: [],
    ...overrides
  };
}

function createMockUiManager() {
  return {
    elements: {
      thumbnailGrid: { scrollTop: 0 }
    }
  };
}

describe('Tabs State Overwrite Guard & Backup Recovery', () => {
  let mockStorage;
  let mockApi;

  beforeEach(() => {
    vi.clearAllMocks();
    mockStorage = createMockStorage();
    global.localStorage = mockStorage;
    window.SettingsStore = SettingsStore;
    SettingsStore.resetForTesting();
    resetTabPersistenceState();

    mockApi = {
      initSettings: vi.fn().mockResolvedValue({}),
      setSettingsBatch: vi.fn().mockResolvedValue(undefined),
      deleteSetting: vi.fn().mockResolvedValue(undefined)
    };
  });

  afterEach(() => {
    SettingsStore.resetForTesting();
    resetTabPersistenceState();
    vi.restoreAllMocks();
  });

  it('blocks saveTabsState before tab restoration completes (prevents empty beforeunload overwrite)', async () => {
    const existingTabsJson = JSON.stringify({
      tabs: [
        { id: 1, path: 'C:\\Art\\2025', name: '2025' },
        { id: 2, path: 'D:\\Photos\\Trip', name: 'Trip' },
        { id: 3, path: 'E:\\Refs', name: 'Refs' }
      ],
      activeTabIndex: 1
    });

    mockApi.initSettings.mockResolvedValue({
      [TABS_STATE_KEY]: existingTabsJson
    });
    await SettingsStore.init(mockApi);

    // 復元完了前は appState.tabs が空でも非空でも保存が無効化されること
    expect(isTabsRestored()).toBe(false);
    const appState = createMockAppState({ tabs: [], activeTabIndex: -1 });
    expect(saveTabsState(appState, createMockUiManager())).toBe(false);

    // 仮に1件の初期タブが入っていても復元完了前なら上書きされないこと
    appState.tabs = [{ id: 99, path: 'PC', name: 'PC' }];
    appState.activeTabIndex = 0;
    expect(saveTabsState(appState, createMockUiManager())).toBe(false);

    // 保存済み tabsState は一切変更されていないこと
    expect(SettingsStore.getItem(TABS_STATE_KEY)).toBe(existingTabsJson);
    await SettingsStore.flush();
    expect(mockApi.setSettingsBatch).not.toHaveBeenCalled();
  });

  it('blocks restore persistence and saveTabsState while SettingsStore is uninitialized or failed to load DB', async () => {
    const storedRaw = JSON.stringify({
      tabs: [
        { id: 1, path: 'C:\\Keep1', name: 'Keep1' },
        { id: 2, path: 'C:\\Keep2', name: 'Keep2' }
      ],
      activeTabIndex: 0
    });
    mockStorage.setItem(TABS_STATE_KEY, storedRaw);

    // 1. SettingsStore.init() 完了前
    expect(SettingsStore.isInitialized()).toBe(false);
    const appState1 = createMockAppState();
    const res1 = restoreTabsState(appState1);
    expect(res1.restored).toBe(false);
    expect(res1.source).toBe('uninitialized');
    expect(res1.overwriteBlocked).toBe(true);
    expect(appState1.tabs.length).toBe(1); // 表示用フォールバックタブのみ用意

    // 保存呼び出しおよび直接 setItem('tabsState', ...) も抑止されること
    expect(saveTabsState(appState1, createMockUiManager())).toBe(false);
    SettingsStore.setItem(TABS_STATE_KEY, '{"tabs":[]}');
    expect(mockStorage.getItem(TABS_STATE_KEY)).toBe(storedRaw);

    // 2. SettingsStore.init() が DB エラーで失敗した場合
    SettingsStore.resetForTesting();
    resetTabPersistenceState();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockApi.initSettings.mockRejectedValue(new Error('SQLite busy'));
    await SettingsStore.init(mockApi);
    errorSpy.mockRestore();

    expect(SettingsStore.didInitFail()).toBe(true);
    const appState2 = createMockAppState();
    const res2 = restoreTabsState(appState2);
    expect(res2.restored).toBe(false);
    expect(res2.overwriteBlocked).toBe(true);
    expect(saveTabsState(appState2, createMockUiManager())).toBe(false);
    await SettingsStore.flush();
    expect(mockApi.setSettingsBatch).not.toHaveBeenCalled();
  });

  it('preserves existing stored tabsState and blocks overwrite when stored tabsState is corrupted or empty without backup', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // ケース A: 不正な JSON
    const brokenRaw = '{"tabs":[{"id":1,"path":';
    mockApi.initSettings.mockResolvedValue({
      [TABS_STATE_KEY]: brokenRaw,
      currentDirectory: 'C:\\FallbackDir'
    });
    await SettingsStore.init(mockApi);

    const appStateA = createMockAppState();
    const resA = restoreTabsState(appStateA);
    expect(resA.restored).toBe(false);
    expect(resA.source).toBe('fallback_blocked');
    expect(resA.overwriteBlocked).toBe(true);
    expect(isTabsOverwriteBlocked()).toBe(true);
    // 表示用初期タブは生成される
    expect(appStateA.tabs).toHaveLength(1);
    expect(appStateA.tabs[0].path).toBe('C:\\FallbackDir');
    // しかし永続化は禁止され、既存の brokenRaw が保持されること
    expect(saveTabsState(appStateA, createMockUiManager())).toBe(false);
    expect(SettingsStore.getItem(TABS_STATE_KEY)).toBe(brokenRaw);
    await SettingsStore.flush();
    expect(mockApi.setSettingsBatch).not.toHaveBeenCalled();

    // ケース B: JSON としては有効だが tabs が空配列
    SettingsStore.resetForTesting();
    resetTabPersistenceState();
    const emptyTabsRaw = JSON.stringify({ tabs: [], activeTabIndex: -1 });
    mockApi.initSettings.mockResolvedValue({
      [TABS_STATE_KEY]: emptyTabsRaw,
      currentDirectory: 'C:\\Pictures'
    });
    await SettingsStore.init(mockApi);

    const appStateB = createMockAppState();
    const resB = restoreTabsState(appStateB);
    expect(resB.restored).toBe(false);
    expect(resB.overwriteBlocked).toBe(true);
    expect(appStateB.tabs).toHaveLength(1);
    expect(saveTabsState(appStateB, createMockUiManager())).toBe(false);
    expect(SettingsStore.getItem(TABS_STATE_KEY)).toBe(emptyTabsRaw);

    warnSpy.mockRestore();
  });

  it('retains previous valid tabsState in tabsStateBackup on save and restores from backup when primary is broken', async () => {
    const initialTabs = {
      tabs: [
        { id: 1, path: 'C:\\Folder1', name: 'Folder1', searchQuery: '', sortConfig: { key: 'name', asc: true }, scrollTop: 0, history: ['C:\\Folder1'], historyIndex: 0 },
        { id: 2, path: 'C:\\Folder2', name: 'Folder2', searchQuery: '', sortConfig: { key: 'name', asc: true }, scrollTop: 120, history: ['C:\\Folder2'], historyIndex: 0 }
      ],
      activeTabIndex: 1
    };
    const initialJson = JSON.stringify(initialTabs);

    mockApi.initSettings.mockResolvedValue({
      [TABS_STATE_KEY]: initialJson
    });
    await SettingsStore.init(mockApi);

    const appState = createMockAppState();
    const restoreRes = restoreTabsState(appState);
    expect(restoreRes).toEqual({ restored: true, source: 'primary', overwriteBlocked: false });
    expect(appState.tabs).toHaveLength(2);
    expect(appState.activeTabIndex).toBe(1);

    // 3つ目のタブを追加して保存 -> 前回の2タブ構成が tabsStateBackup に退避されること
    appState.tabs.push({
      id: 3,
      path: 'D:\\Folder3',
      name: 'Folder3',
      searchQuery: '',
      sortConfig: { key: 'name', asc: true },
      scrollTop: 0,
      history: ['D:\\Folder3'],
      historyIndex: 0
    });
    appState.activeTabIndex = 2;

    expect(saveTabsState(appState, createMockUiManager())).toBe(true);
    expect(SettingsStore.getItem(TABS_STATE_BACKUP_KEY)).toBe(initialJson);
    const savedPrimary = JSON.parse(SettingsStore.getItem(TABS_STATE_KEY));
    expect(savedPrimary.tabs.map((t) => t.path)).toEqual(['C:\\Folder1', 'C:\\Folder2', 'D:\\Folder3']);
    expect(savedPrimary.activeTabIndex).toBe(2);

    // 次回起動時に tabsState が壊れていても tabsStateBackup から復旧できること
    const savedBackup = SettingsStore.getItem(TABS_STATE_BACKUP_KEY);
    SettingsStore.resetForTesting();
    resetTabPersistenceState();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    mockApi.initSettings.mockResolvedValue({
      [TABS_STATE_KEY]: '{corrupted-json',
      [TABS_STATE_BACKUP_KEY]: savedBackup
    });
    await SettingsStore.init(mockApi);

    const recoveredState = createMockAppState();
    const recoveryRes = restoreTabsState(recoveredState);
    warnSpy.mockRestore();

    expect(recoveryRes).toEqual({ restored: true, source: 'backup', overwriteBlocked: false });
    expect(recoveredState.tabs.map((t) => t.path)).toEqual(['C:\\Folder1', 'C:\\Folder2']);
    expect(recoveredState.activeTabIndex).toBe(1);

    // 復旧後に保存しても、破損文字列 '{corrupted-json' で tabsStateBackup が上書きされないこと
    expect(saveTabsState(recoveredState, createMockUiManager())).toBe(true);
    expect(parseTabsStatePayload(SettingsStore.getItem(TABS_STATE_BACKUP_KEY))).not.toBeNull();
    expect(SettingsStore.getItem(TABS_STATE_BACKUP_KEY)).toBe(savedBackup);
  });

  it('applies restore, backup, and overwrite guards consistently for tab lists containing duplicates:// virtual tabs', async () => {
    const tabsWithDuplicates = JSON.stringify({
      tabs: [
        { id: 10, path: 'C:\\Main', name: 'Main', history: ['C:\\Main'], historyIndex: 0 },
        { id: 11, path: 'duplicates://exact', name: '重複ファイル', history: ['C:\\Main', 'duplicates://exact'], historyIndex: 1 },
        { id: 12, path: 'D:\\Archive', name: 'Archive', history: ['D:\\Archive'], historyIndex: 0 }
      ],
      activeTabIndex: 1
    });

    // 1. 復元完了前に duplicates://exact 単独で saveTabsState を呼んでも既存一覧は上書きされない
    mockApi.initSettings.mockResolvedValue({
      [TABS_STATE_KEY]: tabsWithDuplicates
    });
    await SettingsStore.init(mockApi);

    const preRestoreState = createMockAppState({
      tabs: [{ id: 999, path: 'duplicates://exact', name: '重複ファイル' }],
      activeTabIndex: 0
    });
    expect(saveTabsState(preRestoreState, createMockUiManager())).toBe(false);
    expect(SettingsStore.getItem(TABS_STATE_KEY)).toBe(tabsWithDuplicates);

    // 2. 復元すると duplicates://exact を含む全3タブが維持され、更新時にバックアップも生成される
    const restoredState = createMockAppState();
    const res = restoreTabsState(restoredState);
    expect(res).toEqual({ restored: true, source: 'primary', overwriteBlocked: false });
    expect(restoredState.tabs.map((t) => t.path)).toEqual(['C:\\Main', 'duplicates://exact', 'D:\\Archive']);
    expect(restoredState.activeTabIndex).toBe(1);

    restoredState.activeTabIndex = 2;
    expect(saveTabsState(restoredState, createMockUiManager())).toBe(true);
    expect(SettingsStore.getItem(TABS_STATE_BACKUP_KEY)).toBe(tabsWithDuplicates);

    // 3. duplicates://exact を含むバックアップからの復旧も正常動作すること
    SettingsStore.resetForTesting();
    resetTabPersistenceState();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockApi.initSettings.mockResolvedValue({
      [TABS_STATE_KEY]: '',
      [TABS_STATE_BACKUP_KEY]: tabsWithDuplicates
    });
    await SettingsStore.init(mockApi);

    const recoveredState = createMockAppState();
    const recRes = restoreTabsState(recoveredState);
    warnSpy.mockRestore();

    expect(recRes).toEqual({ restored: true, source: 'backup', overwriteBlocked: false });
    expect(recoveredState.tabs.map((t) => t.path)).toEqual(['C:\\Main', 'duplicates://exact', 'D:\\Archive']);
    expect(recoveredState.tabs[1].name).toBe('重複ファイル');
    expect(recoveredState.activeTabIndex).toBe(1);
    expect(getTabPersistenceState().overwriteBlocked).toBe(false);
  });

  it('enforces SettingsStore.init -> restoreTabsState -> refreshTree ordering in renderer.js', () => {
    const rendererPath = path.resolve(__dirname, '../src/renderer/renderer.js');
    const content = fs.readFileSync(rendererPath, 'utf-8');

    const domReadyStart = content.indexOf("window.addEventListener('DOMContentLoaded'");
    expect(domReadyStart).toBeGreaterThan(-1);
    const domReadySection = content.slice(domReadyStart);

    const initIdx = domReadySection.indexOf('await window.SettingsStore.init(window.veloceAPI)');
    const restoreIdx = domReadySection.indexOf('restoreTabsState(appState');
    const refreshTreeIdx = domReadySection.indexOf('await refreshTree()');

    expect(initIdx).toBeGreaterThan(-1);
    expect(restoreIdx).toBeGreaterThan(initIdx);
    expect(refreshTreeIdx).toBeGreaterThan(restoreIdx);
  });
});
