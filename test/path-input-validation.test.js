/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  checkPathBeforeSave,
  confirmOrBlockPathSave,
  confirmSmartFolderPathConditions,
  openSendToAppsModal,
  closeSendToAppsModal,
  showEditFavoriteModal,
  showEditSmartFolderModal
} from '../src/renderer/renderer-dialogs.js';
import {
  SEND_TO_APPS_SETTING_KEY,
  parseSendToApps
} from '../src/renderer/renderer-file-ops.js';
import { appState, SmartFolderStore } from '../src/renderer/renderer-state.js';
import { uiManager } from '../src/renderer/renderer-ui.js';
import { SettingsStore, getSetting } from '../src/common/settings-store.js';

const INDEX_HTML = fs.readFileSync(path.resolve(__dirname, '../src/index.html'), 'utf-8');

function mountDialogsDom() {
  const parser = new DOMParser();
  const doc = parser.parseFromString(INDEX_HTML, 'text/html');
  document.body.innerHTML = '';
  const sendToModal = doc.getElementById('send-to-apps-modal');
  const favModal = doc.getElementById('edit-favorite-modal');
  const sfModal = doc.getElementById('edit-smart-folder-modal');
  const sfTemplate = doc.getElementById('sf-condition-template');
  if (sendToModal) document.body.appendChild(sendToModal);
  if (favModal) document.body.appendChild(favModal);
  if (sfModal) document.body.appendChild(sfModal);
  if (sfTemplate) document.body.appendChild(sfTemplate);
}

function resetSendToSetting() {
  if (SettingsStore && SettingsStore._cache) {
    delete SettingsStore._cache[SEND_TO_APPS_SETTING_KEY];
  }
  localStorage.removeItem(SEND_TO_APPS_SETTING_KEY);
}

async function flushAsync() {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Path Input Validation - Step 2: Common Helpers', () => {
  it('checkPathBeforeSave returns ok / blocked / missing according to expect', async () => {
    const mockFile = vi.fn().mockResolvedValue('file');
    const mockDir = vi.fn().mockResolvedValue('directory');
    const mockMissing = vi.fn().mockResolvedValue('missing');

    expect(await checkPathBeforeSave('C:\\app.exe', 'file', { getPathType: mockFile })).toBe('ok');
    expect(await checkPathBeforeSave('C:\\folder', 'file', { getPathType: mockDir })).toBe('blocked');
    expect(await checkPathBeforeSave('C:\\none.exe', 'file', { getPathType: mockMissing })).toBe('missing');

    expect(await checkPathBeforeSave('C:\\folder', 'directory', { getPathType: mockDir })).toBe('ok');
    expect(await checkPathBeforeSave('C:\\app.exe', 'directory', { getPathType: mockFile })).toBe('blocked');
    expect(await checkPathBeforeSave('C:\\none', 'directory', { getPathType: mockMissing })).toBe('missing');
  });

  it('confirmOrBlockPathSave handles ok, blocked (error dialog), and missing (confirm / cancel)', async () => {
    const showConfirmAccept = vi.fn().mockResolvedValue(true);
    const showConfirmReject = vi.fn().mockResolvedValue(false);
    const showAlert = vi.fn().mockResolvedValue(undefined);

    // ok: 確認・エラーなしで許可
    const okRes = await confirmOrBlockPathSave('C:\\app.exe', 'file', {
      getPathType: vi.fn().mockResolvedValue('file'),
      showConfirm: showConfirmAccept,
      showAlert
    });
    expect(okRes).toEqual({ status: 'ok', allowed: true, reason: '' });
    expect(showConfirmAccept).not.toHaveBeenCalled();
    expect(showAlert).not.toHaveBeenCalled();

    // blocked (file expected, directory given): エラーダイアログを出してブロック
    const blockedFileRes = await confirmOrBlockPathSave('C:\\Windows', 'file', {
      getPathType: vi.fn().mockResolvedValue('directory'),
      showConfirm: showConfirmAccept,
      showAlert
    });
    expect(blockedFileRes.status).toBe('blocked');
    expect(blockedFileRes.allowed).toBe(false);
    expect(blockedFileRes.reason).toBe('プログラムにはファイルを指定してください');
    expect(showConfirmAccept).not.toHaveBeenCalled();
    expect(showAlert).toHaveBeenCalledWith('プログラムにはファイルを指定してください');

    // blocked (directory expected, file given): エラーダイアログを出してブロック
    showAlert.mockClear();
    const blockedDirRes = await confirmOrBlockPathSave('C:\\file.png', 'directory', {
      getPathType: vi.fn().mockResolvedValue('file'),
      showConfirm: showConfirmAccept,
      showAlert
    });
    expect(blockedDirRes.status).toBe('blocked');
    expect(blockedDirRes.allowed).toBe(false);
    expect(blockedDirRes.reason).toBe('パスにはフォルダを指定してください');
    expect(showAlert).toHaveBeenCalledWith('パスにはフォルダを指定してください');

    // missing + 承諾
    showAlert.mockClear();
    const missingAcceptRes = await confirmOrBlockPathSave('C:\\missing.exe', 'file', {
      getPathType: vi.fn().mockResolvedValue('missing'),
      showConfirm: showConfirmAccept,
      showAlert
    });
    expect(missingAcceptRes).toEqual({ status: 'missing', allowed: true, reason: '' });
    expect(showAlert).not.toHaveBeenCalled();
    expect(showConfirmAccept).toHaveBeenCalledTimes(1);
    expect(showConfirmAccept.mock.calls[0][0]).toContain('指定されたパスは存在しません');
    expect(showConfirmAccept.mock.calls[0][1]).toMatchObject({ confirmLabel: '保存する' });

    // missing + 拒否
    const missingRejectRes = await confirmOrBlockPathSave('C:\\missing.exe', 'file', {
      getPathType: vi.fn().mockResolvedValue('missing'),
      showConfirm: showConfirmReject,
      showAlert
    });
    expect(missingRejectRes).toEqual({ status: 'missing', allowed: false, reason: '' });
    expect(showConfirmReject).toHaveBeenCalledTimes(1);
  });

  it('confirmSmartFolderPathConditions aggregates multiple invalid paths into one confirm dialog', async () => {
    const getPathType = vi.fn(async (p) => {
      if (p === 'C:\\ValidDir') return 'directory';
      if (p === 'C:\\SomeFile.png') return 'file';
      return 'missing';
    });
    const showConfirm = vi.fn().mockResolvedValue(true);

    const rules = [
      { type: 'prompt', operator: 'contains', value: 'cat' },
      { type: 'path', operator: 'contains', value: '' },
      { type: 'path', operator: 'contains', value: 'C:\\ValidDir' },
      { type: 'path', operator: 'contains', value: 'C:\\MissingA' },
      { type: 'path', operator: 'contains', value: 'C:\\SomeFile.png' }
    ];

    const proceed = await confirmSmartFolderPathConditions(rules, { getPathType, showConfirm });
    expect(proceed).toBe(true);
    expect(showConfirm).toHaveBeenCalledTimes(1);
    const msg = showConfirm.mock.calls[0][0];
    expect(msg).toContain('C:\\MissingA');
    expect(msg).toContain('C:\\SomeFile.png');
    expect(msg).not.toContain('C:\\ValidDir');
  });
});

describe('Path Input Validation - Step 3: Send-To Registration Dialog', () => {
  beforeEach(() => {
    resetSendToSetting();
    mountDialogsDom();
  });

  afterEach(() => {
    closeSendToAppsModal();
    resetSendToSetting();
    vi.restoreAllMocks();
    delete window.veloceAPI;
  });

  it('prompts confirmation for missing program path and skips saving when cancelled, saves when confirmed', async () => {
    window.veloceAPI = {
      getPathType: vi.fn().mockResolvedValue('missing')
    };
    const confirmSpy = vi.spyOn(uiManager, 'showConfirm').mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    openSendToAppsModal();
    document.getElementById('send-to-name-input').value = 'ExternalApp';
    document.getElementById('send-to-path-input').value = 'Z:\\Tools\\missing.exe';

    // 1回目: 拒否 → 保存されない
    document.getElementById('send-to-submit-btn').click();
    await flushAsync();

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(parseSendToApps(getSetting(SEND_TO_APPS_SETTING_KEY, '[]'))).toEqual([]);

    // 2回目: 承諾 → 保存される
    document.getElementById('send-to-submit-btn').click();
    await flushAsync();

    expect(confirmSpy).toHaveBeenCalledTimes(2);
    const saved = parseSendToApps(getSetting(SEND_TO_APPS_SETTING_KEY, '[]'));
    expect(saved).toHaveLength(1);
    expect(saved[0].path).toBe('Z:\\Tools\\missing.exe');
  });

  it('shows error dialog and blocks saving when a directory path is entered in Send-To dialog', async () => {
    window.veloceAPI = {
      getPathType: vi.fn().mockResolvedValue('directory')
    };
    const confirmSpy = vi.spyOn(uiManager, 'showConfirm').mockResolvedValue(true);
    const alertSpy = vi.spyOn(uiManager, 'showAlert').mockResolvedValue(undefined);

    openSendToAppsModal();
    document.getElementById('send-to-name-input').value = 'FolderWrong';
    document.getElementById('send-to-path-input').value = 'C:\\Windows';

    document.getElementById('send-to-submit-btn').click();
    await flushAsync();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledWith('プログラムにはファイルを指定してください');
    expect(parseSendToApps(getSetting(SEND_TO_APPS_SETTING_KEY, '[]'))).toEqual([]);
  });

  it('saves immediately without confirmation when program path is an existing file', async () => {
    window.veloceAPI = {
      getPathType: vi.fn().mockResolvedValue('file')
    };
    const confirmSpy = vi.spyOn(uiManager, 'showConfirm').mockResolvedValue(true);

    openSendToAppsModal();
    document.getElementById('send-to-name-input').value = 'Paint';
    document.getElementById('send-to-path-input').value = 'C:\\Windows\\System32\\mspaint.exe';

    document.getElementById('send-to-submit-btn').click();
    await flushAsync();

    expect(confirmSpy).not.toHaveBeenCalled();
    const saved = parseSendToApps(getSetting(SEND_TO_APPS_SETTING_KEY, '[]'));
    expect(saved).toHaveLength(1);
    expect(saved[0].name).toBe('Paint');
  });
});

describe('Path Input Validation - Step 4: Favorite Dialog & Browse Button', () => {
  beforeEach(() => {
    mountDialogsDom();
    appState.favorites = [];
    appState.tabs = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete window.veloceAPI;
  });

  it('fills fav-path-input with folder chosen via browse button', async () => {
    window.veloceAPI = {
      openFolderDialog: vi.fn().mockResolvedValue('D:\\Pictures\\Picked'),
      getPathType: vi.fn().mockResolvedValue('directory')
    };
    const fav = { id: 'f1', name: 'Photos', path: 'C:\\Old', icon: 'FAV_STAR', color: 'default' };
    appState.favorites = [fav];

    showEditFavoriteModal(fav);
    document.getElementById('fav-browse-btn').click();
    await flushAsync();

    expect(window.veloceAPI.openFolderDialog).toHaveBeenCalledTimes(1);
    expect(document.getElementById('fav-path-input').value).toBe('D:\\Pictures\\Picked');
  });

  it('prompts confirmation for missing folder path and respects confirm / cancel', async () => {
    window.veloceAPI = {
      getPathType: vi.fn().mockResolvedValue('missing')
    };
    const confirmSpy = vi.spyOn(uiManager, 'showConfirm').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const renderFavoritesSpy = vi.fn();

    const fav = { id: 'f2', name: 'ExtDrive', path: 'C:\\Old', icon: 'FAV_STAR', color: 'default' };
    appState.favorites = [fav];

    showEditFavoriteModal(fav, { renderFavorites: renderFavoritesSpy });
    document.getElementById('fav-path-input').value = 'Z:\\OfflineFolder';

    // キャンセル時は保存されずモーダルも開いたまま
    document.getElementById('fav-save-btn').click();
    await flushAsync();

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(fav.path).toBe('C:\\Old');
    expect(renderFavoritesSpy).not.toHaveBeenCalled();
    expect(document.getElementById('edit-favorite-modal').classList.contains('show')).toBe(true);

    // 保存するを選んだ場合は保存されモーダルが閉じる
    document.getElementById('fav-save-btn').click();
    await flushAsync();

    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(fav.path).toBe('Z:\\OfflineFolder');
    expect(renderFavoritesSpy).toHaveBeenCalledTimes(1);
    expect(document.getElementById('edit-favorite-modal').classList.contains('show')).toBe(false);
  });

  it('shows error dialog and blocks saving when a file path is entered in Favorite dialog', async () => {
    window.veloceAPI = {
      getPathType: vi.fn().mockResolvedValue('file')
    };
    const confirmSpy = vi.spyOn(uiManager, 'showConfirm').mockResolvedValue(true);
    const alertSpy = vi.spyOn(uiManager, 'showAlert').mockResolvedValue(undefined);
    const renderFavoritesSpy = vi.fn();

    const fav = { id: 'f3', name: 'BadFav', path: 'C:\\ValidDir', icon: 'FAV_STAR', color: 'default' };
    appState.favorites = [fav];

    showEditFavoriteModal(fav, { renderFavorites: renderFavoritesSpy });
    document.getElementById('fav-path-input').value = 'C:\\ValidDir\\image.png';

    document.getElementById('fav-save-btn').click();
    await flushAsync();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledWith('パスにはフォルダを指定してください');
    expect(fav.path).toBe('C:\\ValidDir');
    expect(renderFavoritesSpy).not.toHaveBeenCalled();
    expect(document.getElementById('edit-favorite-modal').classList.contains('show')).toBe(true);
  });

  it('saves immediately without confirmation when folder exists', async () => {
    window.veloceAPI = {
      getPathType: vi.fn().mockResolvedValue('directory')
    };
    const confirmSpy = vi.spyOn(uiManager, 'showConfirm').mockResolvedValue(true);
    const renderFavoritesSpy = vi.fn();

    const fav = { id: 'f4', name: 'OK', path: 'C:\\Old', icon: 'FAV_STAR', color: 'default' };
    appState.favorites = [fav];

    showEditFavoriteModal(fav, { renderFavorites: renderFavoritesSpy });
    document.getElementById('fav-path-input').value = 'C:\\ExistingDir';

    document.getElementById('fav-save-btn').click();
    await flushAsync();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(fav.path).toBe('C:\\ExistingDir');
    expect(renderFavoritesSpy).toHaveBeenCalledTimes(1);
    expect(document.getElementById('edit-favorite-modal').classList.contains('show')).toBe(false);
  });
});

describe('Path Input Validation - Step 5: Smart Folder Dialog', () => {
  beforeEach(() => {
    mountDialogsDom();
    appState.smartFolders = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete window.veloceAPI;
  });

  it('prompts confirmation for missing folder path condition and aborts save when cancelled', async () => {
    window.veloceAPI = {
      getPathType: vi.fn().mockResolvedValue('missing')
    };
    const confirmSpy = vi.spyOn(uiManager, 'showConfirm').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const upsertSpy = vi.spyOn(SmartFolderStore, 'upsertFolder').mockResolvedValue([]);

    const sf = {
      id: 'sf_1',
      name: 'PathFilter',
      icon: 'FAV_STAR',
      color: 'orange',
      conditions: [{ type: 'path', operator: 'starts_with', value: 'Z:\\MissingFolder' }]
    };

    showEditSmartFolderModal(sf, false);

    // 1回目: キャンセル → 保存されない
    document.getElementById('smart-save-btn').click();
    await flushAsync();

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0][0]).toContain('Z:\\MissingFolder');
    expect(upsertSpy).not.toHaveBeenCalled();
    expect(document.getElementById('edit-smart-folder-modal').classList.contains('show')).toBe(true);

    // 2回目: 保存する → 保存される
    document.getElementById('smart-save-btn').click();
    await flushAsync();

    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    expect(document.getElementById('edit-smart-folder-modal').classList.contains('show')).toBe(false);
  });

  it('saves smart folder without confirmation when all path conditions are valid directories', async () => {
    window.veloceAPI = {
      getPathType: vi.fn().mockResolvedValue('directory')
    };
    const confirmSpy = vi.spyOn(uiManager, 'showConfirm').mockResolvedValue(true);
    const upsertSpy = vi.spyOn(SmartFolderStore, 'upsertFolder').mockResolvedValue([]);

    const sf = {
      id: 'sf_2',
      name: 'ValidPathFilter',
      icon: 'FAV_STAR',
      color: 'orange',
      conditions: [{ type: 'path', operator: 'starts_with', value: 'C:\\Photos' }]
    };

    showEditSmartFolderModal(sf, false);
    document.getElementById('smart-save-btn').click();
    await flushAsync();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    expect(document.getElementById('edit-smart-folder-modal').classList.contains('show')).toBe(false);
  });
});
