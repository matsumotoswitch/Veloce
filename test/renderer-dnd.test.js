import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  initDragTooltip,
  updateDragTooltip,
  hideDragTooltip,
  getPathsFromDragEventAsync,
  handleItemDragStart,
  initGlobalDndHandlers,
  initDirTreeDnd,
  initFavoritesDnd
} from '../src/renderer/renderer-dnd.js';
import { appState } from '../src/renderer/renderer-state.js';

describe('renderer-dnd.js - Drag and Drop Management', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div id="dir-tree">
        <div class="tree-item" data-path="C:/Photos" data-name="Photos" data-is-root="false">Photos</div>
        <div class="tree-item" data-path="C:/" data-name="C:" data-is-root="true">C:</div>
      </div>
      <div id="favorites-list">
        <div class="bookmark-item" data-id="fav_1" data-path="C:/Fav1">Fav 1</div>
        <div class="bookmark-item" data-id="fav_2" data-path="C:/Fav2">Fav 2</div>
      </div>
      <div id="grid-container">
        <div class="thumbnail-item" data-index="0" data-filepath="C:/Photos/img1.png"></div>
        <div class="thumbnail-item" data-index="1" data-filepath="C:/Photos/img2.png"></div>
      </div>
    `;

    appState.selection = new Set();
    appState.selectedIndex = -1;
    appState.favorites = [
      { id: 'fav_1', name: 'Fav 1', path: 'C:/Fav1' },
      { id: 'fav_2', name: 'Fav 2', path: 'C:/Fav2' }
    ];
    appState.dragState = {
      isAppDragging: false,
      isExternalDragging: false,
      paths: [],
      indices: [],
      cachedRoot: null,
      pendingRefresh: false
    };

    window.veloceAPI = {
      getFilesByIndices: vi.fn(),
      moveOrCopyFile: vi.fn(),
      checkConflicts: vi.fn(),
      startExternalDrag: vi.fn().mockResolvedValue({ status: 'cancelled', count: 1 }),
      setExternalDragHoverMode: vi.fn().mockResolvedValue(undefined)
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Drag Tooltip', () => {
    it('initializes and updates drag tooltip DOM with coordinates', () => {
      initDragTooltip();
      const tooltip = document.getElementById('drag-tooltip');
      expect(tooltip).not.toBeNull();
      expect(tooltip.style.pointerEvents).toBe('none');

      updateDragTooltip('3 個のアイテム', 100, 200);
      expect(tooltip.classList.contains('show')).toBe(true);
      expect(tooltip.textContent).toContain('3 個のアイテム');
      expect(tooltip.style.left).toBe('115px');
      expect(tooltip.style.top).toBe('215px');

      hideDragTooltip();
      expect(tooltip.classList.contains('show')).toBe(false);
    });

    it('positions drag tooltip above cursor during native external drag and avoids top-edge clipping', () => {
      initDragTooltip();
      const tooltip = document.getElementById('drag-tooltip');
      appState.dragState.isExternalDragging = true;

      // 通常位置ではカーソル(100, 200)の上側に配置され、右下の OS ドラッグ画像と重ならないこと
      updateDragTooltip('2 個のアイテム', 100, 200);
      expect(tooltip.style.left).toBe('110px');
      expect(parseInt(tooltip.style.top, 10)).toBeLessThan(200);
      expect(tooltip.style.top).toBe('162px');

      // 画面最上端付近（y=10）ではプレビュー画像（幅最大128px）の右側へ退避すること
      updateDragTooltip('2 個のアイテム', 100, 10);
      expect(tooltip.style.left).toBe('236px');
      expect(tooltip.style.top).toBe('10px');
    });
  });

  describe('getPathsFromDragEventAsync', () => {
    it('returns appState.dragState.paths if available', async () => {
      appState.dragState.paths = ['C:/test/a.png', 'C:/test/b.png'];
      const mockEvent = { dataTransfer: { getData: vi.fn() } };

      const paths = await getPathsFromDragEventAsync(mockEvent);
      expect(paths).toEqual(['C:/test/a.png', 'C:/test/b.png']);
      expect(mockEvent.dataTransfer.getData).not.toHaveBeenCalled();
    });

    it('extracts folder path from application/json-folder', async () => {
      const folderData = JSON.stringify({ path: 'C:/Images', name: 'Images' });
      const mockEvent = {
        dataTransfer: {
          getData: vi.fn((type) => (type === 'application/json-folder' ? folderData : ''))
        }
      };

      const paths = await getPathsFromDragEventAsync(mockEvent);
      expect(paths).toEqual(['C:/Images']);
    });

    it('extracts paths from JSON array', async () => {
      const jsonData = JSON.stringify(['C:/img1.png', 'C:/img2.png']);
      const mockEvent = {
        dataTransfer: {
          getData: vi.fn((type) => (type === 'application/json' ? jsonData : ''))
        }
      };

      const paths = await getPathsFromDragEventAsync(mockEvent);
      expect(paths).toEqual(['C:/img1.png', 'C:/img2.png']);
    });

    it('extracts and cleans file URL from text/plain', async () => {
      const mockEvent = {
        dataTransfer: {
          getData: vi.fn((type) => (type === 'text/plain' ? 'file:///C:/Photos/my%20image.png' : ''))
        }
      };

      const paths = await getPathsFromDragEventAsync(mockEvent);
      expect(paths).toEqual(['C:/Photos/my image.png']);
    });
  });

  describe('handleItemDragStart', () => {
    it('selects item if not currently selected, prevents HTML5 drag, and starts native external drag', async () => {
      const item = document.querySelector('.thumbnail-item[data-index="0"]');
      let resolveDrag;
      window.veloceAPI.startExternalDrag = vi.fn(
        () => new Promise((resolve) => { resolveDrag = resolve; })
      );
      const preventDefaultMock = vi.fn();
      const setDataMock = vi.fn();

      const mockEvent = {
        target: item,
        clientX: 50,
        clientY: 50,
        preventDefault: preventDefaultMock,
        dataTransfer: {
          setData: setDataMock,
          setDragImage: vi.fn(),
          effectAllowed: ''
        }
      };

      const dragDone = handleItemDragStart(mockEvent, true);

      expect(preventDefaultMock).toHaveBeenCalledTimes(1);
      expect(setDataMock).not.toHaveBeenCalled();
      expect(appState.selection.has(0)).toBe(true);
      expect(appState.selection.size).toBe(1);
      expect(appState.selectedIndex).toBe(0);
      expect(appState.dragState.isAppDragging).toBe(true);
      expect(appState.dragState.isExternalDragging).toBe(true);
      expect(appState.dragState.indices).toEqual([0]);
      expect(appState.dragState.paths).toEqual([]);
      expect(appState.dragState.cachedRoot).toBe('c:');
      expect(window.veloceAPI.startExternalDrag).toHaveBeenCalledWith([0], 0);

      resolveDrag({ status: 'cancelled', count: 1 });
      await dragDone;
      expect(appState.dragState.isAppDragging).toBe(false);
      expect(appState.dragState.isExternalDragging).toBe(false);
    });

    it('passes all selected indices when dragging an already-selected item in multi-selection', async () => {
      appState.selection = new Set([0, 1]);
      appState.selectedIndex = 1;
      const item1 = document.querySelector('.thumbnail-item[data-index="1"]');
      const updateSelectionSpy = vi.fn();

      let resolveDrag;
      window.veloceAPI.startExternalDrag = vi.fn(
        () => new Promise((resolve) => { resolveDrag = resolve; })
      );

      const mockEvent = {
        target: item1,
        clientX: 80,
        clientY: 90,
        preventDefault: vi.fn(),
        dataTransfer: { setData: vi.fn() }
      };

      const dragDone = handleItemDragStart(mockEvent, true, { updateSelectionUI: updateSelectionSpy });

      expect(updateSelectionSpy).not.toHaveBeenCalled();
      expect(window.veloceAPI.startExternalDrag).toHaveBeenCalledWith([0, 1], 1);
      expect(appState.dragState.indices).toEqual([0, 1]);
      expect(appState.dragState.paths).toEqual([]);
      expect(document.getElementById('drag-tooltip').textContent).toContain('2 個のアイテム');

      resolveDrag({ status: 'dropped', count: 2 });
      await dragDone;
      expect(appState.dragState.isAppDragging).toBe(false);
    });

    it('keeps drag state across blur and Escape during native external drag and resets on completion', async () => {
      initGlobalDndHandlers();
      initDragTooltip();

      const item = document.querySelector('.thumbnail-item[data-index="0"]');
      let resolveDrag;
      window.veloceAPI.startExternalDrag = vi.fn(
        () => new Promise((resolve) => { resolveDrag = resolve; })
      );

      const dragDone = handleItemDragStart(
        { target: item, clientX: 20, clientY: 20, preventDefault: vi.fn(), dataTransfer: {} },
        true
      );

      expect(appState.dragState.isAppDragging).toBe(true);
      expect(appState.dragState.isExternalDragging).toBe(true);

      // 外部アプリへドラッグしてフォーカスを失っても、ネイティブドラッグ中は状態を消さないこと
      window.dispatchEvent(new Event('blur'));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(appState.dragState.isAppDragging).toBe(true);
      expect(appState.dragState.isExternalDragging).toBe(true);
      expect(appState.dragState.indices).toEqual([0]);

      // Escape は OLE 側に任せるため、JS のフェイルセーフで先に消さないこと
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(appState.dragState.isAppDragging).toBe(true);
      expect(appState.dragState.indices).toEqual([0]);

      // ネイティブドラッグ完了後に状態とツールチップがリセットされること
      resolveDrag({ status: 'cancelled', count: 1 });
      await dragDone;
      expect(appState.dragState.isAppDragging).toBe(false);
      expect(appState.dragState.isExternalDragging).toBe(false);
      expect(appState.dragState.indices).toEqual([]);
      expect(appState.dragState.cachedRoot).toBeNull();
      expect(document.getElementById('drag-tooltip').classList.contains('show')).toBe(false);
    });

    it('prevents stale drag completion from clearing a newer drag session', async () => {
      const item0 = document.querySelector('.thumbnail-item[data-index="0"]');
      const item1 = document.querySelector('.thumbnail-item[data-index="1"]');

      let resolveFirst;
      let resolveSecond;
      window.veloceAPI.startExternalDrag = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
        .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));

      const firstDone = handleItemDragStart(
        { target: item0, clientX: 10, clientY: 10, preventDefault: vi.fn(), dataTransfer: {} },
        true
      );

      // 新しいドラッグセッションが開始された後に、古い完了通知が遅れて到着した場合
      const secondDone = handleItemDragStart(
        { target: item1, clientX: 30, clientY: 30, preventDefault: vi.fn(), dataTransfer: {} },
        true
      );

      expect(appState.dragState.indices).toEqual([1]);

      resolveFirst({ status: 'cancelled', count: 1 });
      await firstDone;

      // 新しいセッションの状態が破壊されていないこと
      expect(appState.dragState.isAppDragging).toBe(true);
      expect(appState.dragState.isExternalDragging).toBe(true);
      expect(appState.dragState.indices).toEqual([1]);

      resolveSecond({ status: 'dropped', count: 1 });
      await secondDone;
      expect(appState.dragState.isAppDragging).toBe(false);
      expect(appState.dragState.indices).toEqual([]);
    });

    it('resets drag state and notifies error when startExternalDrag fails', async () => {
      const item = document.querySelector('.thumbnail-item[data-index="0"]');
      const showNotificationSpy = vi.fn();
      window.veloceAPI.startExternalDrag = vi.fn().mockRejectedValue(new Error('有効なファイルがありません'));

      await handleItemDragStart(
        { target: item, clientX: 15, clientY: 15, preventDefault: vi.fn(), dataTransfer: {} },
        true,
        { showNotification: showNotificationSpy }
      );

      expect(appState.dragState.isAppDragging).toBe(false);
      expect(appState.dragState.isExternalDragging).toBe(false);
      expect(appState.dragState.indices).toEqual([]);
      expect(document.getElementById('drag-tooltip').classList.contains('show')).toBe(false);
      expect(showNotificationSpy).toHaveBeenCalledWith('有効なファイルがありません', 'error');
    });

    it('resolves all selected files via indices on internal dir-tree drop during native drag and uses copy dropEffect', async () => {
      const dirTree = document.getElementById('dir-tree');
      initDirTreeDnd(dirTree);

      appState.selection = new Set([0, 1]);
      appState.selectedIndex = 0;
      const item0 = document.querySelector('.thumbnail-item[data-index="0"]');

      let resolveDrag;
      window.veloceAPI.startExternalDrag = vi.fn(
        () => new Promise((resolve) => { resolveDrag = resolve; })
      );
      window.veloceAPI.getFilesByIndices = vi.fn().mockResolvedValue([
        { path: 'C:/Photos/img1.png' },
        { path: 'C:/Photos/img2.png' }
      ]);
      window.veloceAPI.moveOrCopyFile = vi.fn().mockResolvedValue({
        success: true,
        action: 'move',
        targetPath: 'C:/Photos/moved.png'
      });

      const dragDone = handleItemDragStart(
        { target: item0, clientX: 10, clientY: 10, preventDefault: vi.fn(), dataTransfer: {} },
        true
      );

      // フォルダツリーへの dragover で OLE 互換のため dropEffect='copy' を返すこと
      const folderItem = dirTree.querySelector('.tree-item[data-path="C:/Photos"]');
      const dragOverEvent = new Event('dragover', { bubbles: true, cancelable: true });
      dragOverEvent.dataTransfer = { dropEffect: '' };
      folderItem.dispatchEvent(dragOverEvent);
      expect(dragOverEvent.dataTransfer.dropEffect).toBe('copy');
      expect(window.veloceAPI.setExternalDragHoverMode).toHaveBeenCalledWith('same_drive');

      // 内部ドロップ（DataTransfer に独自 MIME なし）でも indices から全件解決され移動処理が走ること
      const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
      dropEvent.dataTransfer = { types: ['Files'], getData: vi.fn(() => '') };
      folderItem.dispatchEvent(dropEvent);

      resolveDrag({ status: 'dropped', count: 2 });
      await dragDone;
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(window.veloceAPI.getFilesByIndices).toHaveBeenCalledWith([0, 1]);
      expect(window.veloceAPI.moveOrCopyFile).toHaveBeenCalledTimes(2);
      expect(window.veloceAPI.moveOrCopyFile).toHaveBeenNthCalledWith(1, 'C:/Photos/img1.png', 'C:/Photos', 'auto');
      expect(window.veloceAPI.moveOrCopyFile).toHaveBeenNthCalledWith(2, 'C:/Photos/img2.png', 'C:/Photos', 'auto');
    });

    it('suppresses a single immediate post-drag ghost click but allows normal click after mousedown', async () => {
      const item = document.querySelector('.thumbnail-item[data-index="0"]');
      const clickListener = vi.fn();
      item.addEventListener('click', clickListener);

      await handleItemDragStart(
        { target: item, clientX: 10, clientY: 10, preventDefault: vi.fn(), dataTransfer: {} },
        true
      );

      // ドラッグ終了直後に mousedown を伴わず発火するゴースト click は 1 回抑止されること
      item.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      expect(clickListener).not.toHaveBeenCalled();

      // 次の通常クリック（mousedown -> click）は正常に通ること
      item.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      item.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      expect(clickListener).toHaveBeenCalledTimes(1);
    });

    it('exposes startExternalDrag in preload.js forwarding indices and draggedIndex to invoke', async () => {
      const invokeMock = vi.fn().mockResolvedValue({ status: 'dropped', count: 2 });
      const origTauri = window.__TAURI__;
      const origVeloceAPI = window.veloceAPI;

      try {
        window.__TAURI__ = {
          invoke: invokeMock,
          convertFileSrc: vi.fn((p) => p),
          event: { listen: vi.fn(), emit: vi.fn() },
          window: { appWindow: {} }
        };
        const preloadCode = fs.readFileSync(path.resolve(__dirname, '../src/common/preload.js'), 'utf-8');
        new Function(preloadCode)();

        const res = await window.veloceAPI.startExternalDrag([2, 5], 2);
        expect(invokeMock).toHaveBeenCalledWith('start_external_drag', { indices: [2, 5], draggedIndex: 2 });
        expect(res).toEqual({ status: 'dropped', count: 2 });

        await window.veloceAPI.setExternalDragHoverMode('same_drive');
        expect(invokeMock).toHaveBeenCalledWith('set_external_drag_hover_mode', { mode: 'same_drive' });
      } finally {
        window.__TAURI__ = origTauri;
        window.veloceAPI = origVeloceAPI;
      }
    });
  });

  describe('initDirTreeDnd', () => {
    it('adds and removes drop-target class on dragenter and dragleave', () => {
      const dirTree = document.getElementById('dir-tree');
      initDirTreeDnd(dirTree);

      const item = dirTree.querySelector('.tree-item');
      item.dispatchEvent(new Event('dragenter', { bubbles: true }));
      expect(item.classList.contains('drop-target')).toBe(true);

      item.dispatchEvent(new Event('dragleave', { bubbles: true }));
      expect(item.classList.contains('drop-target')).toBe(false);
    });

    it('moves file and transfers rating to targetPath in appState.ratings', async () => {
      const dirTree = document.getElementById('dir-tree');
      initDirTreeDnd(dirTree);

      appState.ratings = { 'C:/Photos/img1.png': 5 };
      appState.dragState.paths = ['C:/Photos/img1.png'];
      appState.dragState.isAppDragging = true;

      window.veloceAPI.moveOrCopyFile.mockResolvedValue({
        success: true,
        action: 'move',
        targetPath: 'C:/Dest/img1.png'
      });

      const item = dirTree.querySelector('.tree-item[data-path="C:/Photos"]');
      const dropEvent = new Event('drop', { bubbles: true });
      dropEvent.dataTransfer = {
        types: ['text/plain'],
        getData: vi.fn(() => 'C:/Photos/img1.png')
      };
      item.dispatchEvent(dropEvent);

      // drop ハンドラー内の非同期 getPathsFromDragEventAsync と setTimeout を待機
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(window.veloceAPI.moveOrCopyFile).toHaveBeenCalledWith('C:/Photos/img1.png', 'C:/Photos', 'auto');
      expect(appState.ratings['C:/Dest/img1.png']).toBe(5);
      expect(appState.ratings['C:/Photos/img1.png']).toBeUndefined();
      // drop 完了時のフェイルセーフにより dragend なしでも isAppDragging が false に戻ること
      expect(appState.dragState.isAppDragging).toBe(false);
    });

    it('batches syncFilesMoveBatch once for multiple moved files and skips it for copy', async () => {
      const dirTree = document.getElementById('dir-tree');
      const refreshSpy = vi.fn().mockResolvedValue(undefined);
      initDirTreeDnd(dirTree, { refreshFileList: refreshSpy });

      window.veloceAPI.syncFilesMoveBatch = vi.fn().mockResolvedValue(undefined);
      window.veloceAPI.moveOrCopyFile.mockImplementation(async (srcPath, destDir, intent) => {
        const name = srcPath.split('/').pop();
        return {
          success: true,
          action: intent === 'copy' ? 'copy' : 'move',
          targetPath: `${destDir}/${name}`,
          syncDeferred: intent !== 'copy'
        };
      });

      const movePaths = ['C:/Src/a.png', 'C:/Src/b.png', 'C:/Src/c.png'];
      appState.dragState.paths = [...movePaths];
      appState.dragState.isAppDragging = true;

      const item = dirTree.querySelector('.tree-item[data-path="C:/Photos"]');
      const moveDropEvent = new Event('drop', { bubbles: true });
      moveDropEvent.dataTransfer = {
        types: ['application/json'],
        getData: vi.fn(() => JSON.stringify(movePaths))
      };
      item.dispatchEvent(moveDropEvent);

      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(window.veloceAPI.moveOrCopyFile).toHaveBeenCalledTimes(3);
      expect(window.veloceAPI.moveOrCopyFile).toHaveBeenNthCalledWith(1, 'C:/Src/a.png', 'C:/Photos', 'auto', { deferSync: true });
      expect(window.veloceAPI.moveOrCopyFile).toHaveBeenNthCalledWith(2, 'C:/Src/b.png', 'C:/Photos', 'auto', { deferSync: true });
      expect(window.veloceAPI.moveOrCopyFile).toHaveBeenNthCalledWith(3, 'C:/Src/c.png', 'C:/Photos', 'auto', { deferSync: true });
      expect(window.veloceAPI.syncFilesMoveBatch).toHaveBeenCalledTimes(1);
      expect(window.veloceAPI.syncFilesMoveBatch).toHaveBeenCalledWith([
        { oldPath: 'C:/Src/a.png', newPath: 'C:/Photos/a.png' },
        { oldPath: 'C:/Src/b.png', newPath: 'C:/Photos/b.png' },
        { oldPath: 'C:/Src/c.png', newPath: 'C:/Photos/c.png' }
      ]);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(appState.dragState.isAppDragging).toBe(false);

      // コピー操作（ctrlKey: true）では syncFilesMoveBatch が呼ばれないこと
      window.veloceAPI.syncFilesMoveBatch.mockClear();
      window.veloceAPI.moveOrCopyFile.mockClear();
      appState.dragState.paths = ['C:/Src/d.png', 'C:/Src/e.png'];
      appState.dragState.isAppDragging = true;

      const copyDropEvent = new Event('drop', { bubbles: true });
      copyDropEvent.ctrlKey = true;
      copyDropEvent.dataTransfer = {
        types: ['application/json'],
        getData: vi.fn(() => JSON.stringify(['C:/Src/d.png', 'C:/Src/e.png']))
      };
      item.dispatchEvent(copyDropEvent);

      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(window.veloceAPI.moveOrCopyFile).toHaveBeenCalledTimes(2);
      expect(window.veloceAPI.syncFilesMoveBatch).not.toHaveBeenCalled();
      expect(appState.dragState.isAppDragging).toBe(false);
    });
  });

  describe('initGlobalDndHandlers - isAppDragging failsafe reset', () => {
    it('resets isAppDragging on window blur and remains idempotent with subsequent dragend', async () => {
      const refreshSpy = vi.fn().mockResolvedValue(undefined);
      initGlobalDndHandlers({ refreshFileList: refreshSpy });
      initDragTooltip();
      updateDragTooltip('2 個のアイテム', 10, 20);

      appState.dragState.isAppDragging = true;
      appState.dragState.paths = ['C:/Photos/img1.png', 'C:/Photos/img2.png'];
      appState.dragState.indices = [0, 1];
      appState.dragState.cachedRoot = 'c:';
      appState.dragState.pendingRefresh = true;

      window.dispatchEvent(new Event('blur'));
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(appState.dragState.isAppDragging).toBe(false);
      expect(appState.dragState.paths).toEqual([]);
      expect(appState.dragState.indices).toEqual([]);
      expect(appState.dragState.cachedRoot).toBeNull();
      expect(document.getElementById('drag-tooltip').classList.contains('show')).toBe(false);
      expect(refreshSpy).toHaveBeenCalledTimes(1);

      // 後続で dragend が遅れて到着しても冪等に動作し、refreshFileList が二重実行されないこと
      document.dispatchEvent(new Event('dragend', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(refreshSpy).toHaveBeenCalledTimes(1);
    });

    it('resets isAppDragging on Escape keydown while dragging and ignores Escape when idle', async () => {
      const refreshSpy = vi.fn().mockResolvedValue(undefined);
      initGlobalDndHandlers({ refreshFileList: refreshSpy });

      // アイドル時の Escape では何もしないこと
      appState.dragState.isAppDragging = false;
      appState.dragState.pendingRefresh = true;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(refreshSpy).not.toHaveBeenCalled();

      // ドラッグ中の Escape で状態がリセットされること
      appState.dragState.isAppDragging = true;
      appState.dragState.paths = ['C:/Photos/img1.png'];
      appState.dragState.indices = [0];
      appState.dragState.cachedRoot = 'c:';
      appState.dragState.pendingRefresh = true;

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(appState.dragState.isAppDragging).toBe(false);
      expect(appState.dragState.paths).toEqual([]);
      expect(appState.dragState.indices).toEqual([]);
      expect(appState.dragState.cachedRoot).toBeNull();
      expect(refreshSpy).toHaveBeenCalledTimes(1);
    });

    it('prevents default browser file-open on unhandled dragover/drop in thumbnail area while preserving dir-tree dropEffect', () => {
      initGlobalDndHandlers();
      const dirTree = document.getElementById('dir-tree');
      initDirTreeDnd(dirTree);

      // サムネイル領域（有効ドロップ先ではない）への dragover は preventDefault + dropEffect='none' になること
      const gridItem = document.querySelector('.thumbnail-item[data-index="0"]');
      const gridDragOver = new Event('dragover', { bubbles: true, cancelable: true });
      gridDragOver.dataTransfer = { dropEffect: 'copy' };
      gridItem.dispatchEvent(gridDragOver);
      expect(gridDragOver.defaultPrevented).toBe(true);
      expect(gridDragOver.dataTransfer.dropEffect).toBe('none');

      // サムネイル領域への drop も preventDefault され、WebView2 の既定ファイル起動を抑止すること
      const gridDrop = new Event('drop', { bubbles: true, cancelable: true });
      gridDrop.dataTransfer = { types: ['Files'], getData: vi.fn(() => '') };
      gridItem.dispatchEvent(gridDrop);
      expect(gridDrop.defaultPrevented).toBe(true);

      // 有効ドロップ先（フォルダツリー）への dragover では initDirTreeDnd の dropEffect が 'none' で上書きされないこと
      appState.dragState.isAppDragging = true;
      appState.dragState.isExternalDragging = true;
      appState.dragState.indices = [0];
      appState.dragState.cachedRoot = 'c:';
      const folderItem = dirTree.querySelector('.tree-item[data-path="C:/Photos"]');
      const treeDragOver = new Event('dragover', { bubbles: true, cancelable: true });
      treeDragOver.dataTransfer = { dropEffect: '' };
      folderItem.dispatchEvent(treeDragOver);
      expect(treeDragOver.defaultPrevented).toBe(true);
      expect(treeDragOver.dataTransfer.dropEffect).toBe('copy');
    });

    it('deduplicates setExternalDragHoverMode updates across same_drive, diff_drive, and none transitions', async () => {
      initGlobalDndHandlers();
      const dirTree = document.getElementById('dir-tree');
      const otherDriveEl = document.createElement('div');
      otherDriveEl.className = 'tree-item';
      otherDriveEl.dataset.path = 'D:/Archive';
      otherDriveEl.dataset.name = 'Archive';
      otherDriveEl.dataset.isRoot = 'false';
      dirTree.appendChild(otherDriveEl);
      initDirTreeDnd(dirTree);

      const item = document.querySelector('.thumbnail-item[data-index="0"]');
      let resolveDrag;
      window.veloceAPI.startExternalDrag = vi.fn(
        () => new Promise((resolve) => { resolveDrag = resolve; })
      );
      window.veloceAPI.setExternalDragHoverMode.mockClear();

      const dragDone = handleItemDragStart(
        { target: item, clientX: 50, clientY: 150, preventDefault: vi.fn(), dataTransfer: {} },
        true
      );

      // 同ドライブ（C:/Photos）への連続 dragover では 'same_drive' を 1 回だけ通知すること
      const sameDriveEl = dirTree.querySelector('.tree-item[data-path="C:/Photos"]');
      for (let i = 0; i < 3; i++) {
        const ev = new Event('dragover', { bubbles: true, cancelable: true });
        ev.dataTransfer = { dropEffect: '' };
        sameDriveEl.dispatchEvent(ev);
      }
      expect(window.veloceAPI.setExternalDragHoverMode).toHaveBeenCalledTimes(1);
      expect(window.veloceAPI.setExternalDragHoverMode).toHaveBeenLastCalledWith('same_drive');

      // 別ドライブ（D:/Archive）へ移ると 'diff_drive' を通知すること
      const diffEv = new Event('dragover', { bubbles: true, cancelable: true });
      diffEv.dataTransfer = { dropEffect: '' };
      otherDriveEl.dispatchEvent(diffEv);
      expect(window.veloceAPI.setExternalDragHoverMode).toHaveBeenCalledTimes(2);
      expect(window.veloceAPI.setExternalDragHoverMode).toHaveBeenLastCalledWith('diff_drive');

      // フォルダツリー外（サムネイル領域）へ移ると 'none' に戻ること
      const outsideEv = new Event('dragover', { bubbles: true, cancelable: true });
      outsideEv.dataTransfer = { dropEffect: '' };
      item.dispatchEvent(outsideEv);
      expect(window.veloceAPI.setExternalDragHoverMode).toHaveBeenCalledTimes(3);
      expect(window.veloceAPI.setExternalDragHoverMode).toHaveBeenLastCalledWith('none');

      resolveDrag({ status: 'cancelled', count: 1 });
      await dragDone;
    });
  });

  describe('initFavoritesDnd', () => {
    it('reorders favorites when dropping an existing favorite item', () => {
      const favList = document.getElementById('favorites-list');
      const renderFavoritesSpy = vi.fn();
      initFavoritesDnd(favList, { renderFavorites: renderFavoritesSpy });

      const item1 = favList.querySelector('.bookmark-item[data-id="fav_1"]');
      const item2 = favList.querySelector('.bookmark-item[data-id="fav_2"]');

      // Start drag fav_1
      const dragStartEvent = new Event('dragstart', { bubbles: true });
      dragStartEvent.dataTransfer = {
        effectAllowed: '',
        setDragImage: vi.fn()
      };
      item1.dispatchEvent(dragStartEvent);

      // Drop on fav_2
      const dropEvent = new Event('drop', { bubbles: true });
      dropEvent.dataTransfer = {
        types: ['text/plain'],
        getData: vi.fn()
      };
      dropEvent.clientX = 500; // insertAfter
      item2.getBoundingClientRect = () => ({ left: 400, width: 100 });
      item2.dispatchEvent(dropEvent);

      expect(appState.favorites[0].id).toBe('fav_2');
      expect(appState.favorites[1].id).toBe('fav_1');
      expect(renderFavoritesSpy).toHaveBeenCalled();
    });
  });
});
