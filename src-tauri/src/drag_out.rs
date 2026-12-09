//! # Veloce - Native External Drag-Out Module (drag_out.rs)
//!
//! サムネイルおよびファイル一覧の通常ドラッグから、Windows のネイティブ OLE ドラッグ
//! （`CF_HDROP` / `DROPEFFECT_COPY`）を開始して外部アプリケーション（Chrome のファイル
//! アップロード欄や Explorer 等）へ実ファイルを渡す処理を担当する。
//!
//! ## 設計上の責務
//! - `filtered_files` から選択インデックス順に実在する通常ファイルのみを同期解決し、
//!   重複除去および絶対パス化を行う。
//! - 掴んだアイテムのキャッシュ済みサムネイル BLOB を SQLite キャッシュから短時間で取得し、
//!   最大 128x128 へ縮小して GDI `HBITMAP`（Premultiplied BGRA32）のプレビュー画像とする
//!   （未キャッシュや失敗時は新規生成せず組み込みアプリアイコンへフォールバック）。
//! - `SHDoDragDrop` へ渡す許容効果は `DROPEFFECT_COPY` のみとし、外部アプリ（Explorer 等）へ
//!   ドロップしても元ファイルが移動しない安全性を OS レベルで保証する。
//! - カスタム `IDropSource::GiveFeedback` により、カーソルが Veloce ウィンドウ内のフォルダツリー上で
//!   移動判定（同ドライブ通常、または別ドライブ + Shift、かつ Ctrl 非押下）となっている間のみ
//!   システム標準の移動カーソルを表示し、カーソル表示・ツールチップ・実動作を一致させる。
//! - 同時二重開始を `AtomicBool` の RAII ガードで防止し、終了・失敗・キャンセルの全経路で
//!   実行中フラグおよびホバー状態を確実にリセットする。
//! - `SHDoDragDrop` はメインスレッド（`AppHandle::run_on_main_thread`）で実行し、
//!   `tokio::sync::oneshot` 経由で非同期ワーカーをブロックせずに完了を待機する。

use std::collections::HashSet;
use std::io::Cursor;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;

use crate::models::ImageFile;
use crate::state::AppState;
use crate::utils::{hash_path_mtime_hex, normalize_unc_path, strip_unc_prefix};

/// ドラッグプレビュー画像の長辺上限（px）
pub(crate) const DRAG_PREVIEW_MAX_EDGE: u32 = 128;

/// サムネイル未キャッシュ・デコード失敗時に用いる組み込みアプリアイコン（PNG）
pub(crate) const FALLBACK_DRAG_ICON_PNG: &[u8] = include_bytes!("../icons/32x32.png");

/// プレビュー用キャッシュ参照時の DB プール接続待機上限
const PREVIEW_DB_TIMEOUT: Duration = Duration::from_millis(50);

/// Veloce 内フォルダツリーへのホバー状態（`GiveFeedback` のカーソル出し分けに使用）
pub(crate) const HOVER_MODE_NONE: u8 = 0;
pub(crate) const HOVER_MODE_SAME_DRIVE: u8 = 1;
pub(crate) const HOVER_MODE_DIFF_DRIVE: u8 = 2;

/// フォルダツリー上のホバー種別（JS から差分通知され、ドラッグ終了時に自動リセットされる）
static INTERNAL_HOVER_MODE: AtomicU8 = AtomicU8::new(HOVER_MODE_NONE);

/// ネイティブドラッグの同時二重開始を防止するためのプロセス全体フラグ
#[cfg(windows)]
static EXTERNAL_DRAG_ACTIVE: AtomicBool = AtomicBool::new(false);

/// ネイティブドラッグコマンドの完了結果
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalDragResult {
    /// `"dropped"` または `"cancelled"`
    pub status: String,
    /// ドラッグ対象として渡した有効ファイル数
    pub count: usize,
}

/// 選択インデックス群から解決されたドラッグ対象とプレビュー元ファイル
#[derive(Debug, Clone)]
pub(crate) struct ResolvedDragTarget {
    pub paths: Vec<PathBuf>,
    pub preview_file: Option<Arc<ImageFile>>,
}

/// ネイティブドラッグ実行中フラグをスコープ終了時に必ず解除する RAII ガード
pub(crate) struct DragActiveGuard<'a> {
    flag: &'a AtomicBool,
}

impl<'a> DragActiveGuard<'a> {
    /// フラグを `false -> true` へ原子的遷移できた場合のみガードを返す。
    pub(crate) fn try_acquire(flag: &'a AtomicBool) -> Result<Self, String> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self { flag })
            .map_err(|_| "別のドラッグ操作が進行中です".to_string())
    }
}

impl Drop for DragActiveGuard<'_> {
    fn drop(&mut self) {
        INTERNAL_HOVER_MODE.store(HOVER_MODE_NONE, Ordering::Release);
        self.flag.store(false, Ordering::Release);
    }
}

/// JS 側から通知されたホバーモード文字列を内部定数へ変換する。
pub(crate) fn parse_internal_hover_mode(mode: &str) -> u8 {
    match mode {
        "same_drive" => HOVER_MODE_SAME_DRIVE,
        "diff_drive" => HOVER_MODE_DIFF_DRIVE,
        _ => HOVER_MODE_NONE,
    }
}

/// `IDropSource::GiveFeedback` において、Veloce 内の移動カーソルを表示すべきかを判定する純粋関数。
/// - 外部ウィンドウ上やドロップ不可効果（`DROPEFFECT_NONE`）、フォルダツリー外では常に `false` とし、
///   OS 標準カーソル（外部コピー／禁止）へ委ねる。
/// - Veloce 内のフォルダツリー上では、既存の内部ドロップ判定（Ctrl=コピー優先、Shift=移動、
///   修飾キーなし時は同ドライブ=移動・別ドライブ=コピー）と完全に一致させる。
pub(crate) fn should_show_internal_move_cursor(
    hover_mode: u8,
    effect_is_none: bool,
    cursor_in_self_window: bool,
    ctrl_pressed: bool,
    shift_pressed: bool,
) -> bool {
    if effect_is_none || !cursor_in_self_window || hover_mode == HOVER_MODE_NONE {
        return false;
    }
    if ctrl_pressed {
        return false;
    }
    if shift_pressed {
        return true;
    }
    hover_mode == HOVER_MODE_SAME_DRIVE
}

/// ドラッグ中に `AllowSetForegroundWindow(ASFW_ANY)` を再実行すべきかを判定する純粋関数。
/// ドラッグ継続中（キャンセル／ドロップ終了前）は `QueryContinueDrag` / `GiveFeedback` のたびに
/// 再許可し、Veloce 内移動中に許可が失効・上書きされる隙間をなくす。
pub(crate) fn should_refresh_foreground_allowance(drag_continuing: bool) -> bool {
    drag_continuing
}

/// ドラッグ終了後に退避していたフォーカス（WebView2 側）を復元すべきかを判定する純粋関数。
/// 外部アプリへドロップしてフォアグラウンドが移った場合は復元せず、Veloce が引き続き
/// フォアグラウンドのときのみ復元する。
pub(crate) fn should_restore_focus_after_drag(
    main_hwnd: isize,
    fg_after_hwnd: isize,
    prev_focus_hwnd: isize,
) -> bool {
    main_hwnd != 0
        && prev_focus_hwnd != 0
        && fg_after_hwnd == main_hwnd
        && prev_focus_hwnd != main_hwnd
}

/// `SHDoDragDrop` の完了時にドロップ成立（`true`）かキャンセル（`false`）かを判定する純粋関数。
pub(crate) fn is_sh_drag_dropped(out_effect_bits: u32, ended_with_drop: bool) -> bool {
    ended_with_drop && out_effect_bits != 0
}

/// パス比較用の重複除去キーを生成する（Windows では大文字小文字および区切り差を吸収）。
fn dedup_path_key(path: &std::path::Path) -> String {
    let text = path.to_string_lossy();
    #[cfg(windows)]
    {
        text.replace('/', "\\").to_lowercase()
    }
    #[cfg(not(windows))]
    {
        text.into_owned()
    }
}

/// ファイルパスが実在する通常ファイルであることを検証し、相対パスであれば絶対パスへ解決して返す。
fn resolve_valid_absolute_file(raw_path: &str) -> Option<PathBuf> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return None;
    }

    let cleaned = strip_unc_prefix(trimmed).unwrap_or(trimmed);
    let candidate = PathBuf::from(cleaned);

    let meta = std::fs::metadata(&candidate)
        .or_else(|_| std::fs::metadata(trimmed))
        .ok()?;
    if !meta.is_file() {
        return None;
    }

    let abs_path = if candidate.is_absolute() {
        candidate
    } else {
        let canonical = std::fs::canonicalize(&candidate).ok()?;
        let canonical_str = canonical.to_string_lossy();
        PathBuf::from(strip_unc_prefix(&canonical_str).unwrap_or(&canonical_str))
    };

    if abs_path.is_absolute() {
        Some(abs_path)
    } else {
        None
    }
}

/// `filtered_files` と選択インデックス配列から、順序を保持しつつ重複を除いた有効な絶対パス一覧と
/// プレビュー参照対象ファイルを同期解決する。
pub(crate) fn resolve_drag_files_from_filtered(
    filtered_files: &[Arc<ImageFile>],
    indices: &[usize],
    dragged_index: Option<usize>,
) -> Result<ResolvedDragTarget, String> {
    let mut paths: Vec<PathBuf> = Vec::with_capacity(indices.len());
    let mut seen_indices: HashSet<usize> = HashSet::with_capacity(indices.len());
    let mut seen_paths: HashSet<String> = HashSet::with_capacity(indices.len());
    let mut preview_file: Option<Arc<ImageFile>> = None;
    let mut first_valid_file: Option<Arc<ImageFile>> = None;

    for &idx in indices {
        if !seen_indices.insert(idx) {
            continue;
        }
        let Some(file) = filtered_files.get(idx) else {
            continue;
        };
        let Some(abs_path) = resolve_valid_absolute_file(&file.path) else {
            continue;
        };
        let key = dedup_path_key(&abs_path);
        if !seen_paths.insert(key) {
            continue;
        }

        if first_valid_file.is_none() {
            first_valid_file = Some(Arc::clone(file));
        }
        if dragged_index == Some(idx) {
            preview_file = Some(Arc::clone(file));
        }
        paths.push(abs_path);
    }

    if paths.is_empty() {
        return Err("ドラッグできる有効なファイルがありません".to_string());
    }

    if preview_file.is_none() {
        preview_file = first_valid_file;
    }

    Ok(ResolvedDragTarget {
        paths,
        preview_file,
    })
}

/// SQLite の `cache` テーブルからキャッシュ済みサムネイル BLOB のみを短時間で参照する。
/// キャッシュが存在しない場合やプール取得がタイムアウトした場合は新規生成せず `None` を返す。
pub(crate) fn lookup_cached_thumbnail_blob(
    db_conn: &r2d2::Pool<r2d2_sqlite::SqliteConnectionManager>,
    file: &ImageFile,
) -> Option<Vec<u8>> {
    let conn = db_conn.get_timeout(PREVIEW_DB_TIMEOUT).ok()?;

    if !file.hash_key.is_empty() {
        if let Ok(mut stmt) = conn.prepare_cached(
            "SELECT thumbnail FROM cache WHERE hash_key = ? AND thumbnail IS NOT NULL AND length(thumbnail) > 0",
        ) {
            if let Ok(blob) = stmt.query_row([file.hash_key.as_str()], |row| row.get::<_, Vec<u8>>(0)) {
                if !blob.is_empty() {
                    return Some(blob);
                }
            }
        }
    }

    if file.mtime > 0 && !file.path.is_empty() {
        let norm = normalize_unc_path(&file.path);
        let stripped = strip_unc_prefix(&file.path).unwrap_or(&file.path);
        let hash_norm = hash_path_mtime_hex(&norm, file.mtime);
        let hash_strip = hash_path_mtime_hex(stripped, file.mtime);
        let hash_raw = hash_path_mtime_hex(&file.path, file.mtime);

        if let Ok(mut stmt) = conn.prepare_cached(
            "SELECT thumbnail FROM cache WHERE (hash_key = ? OR hash_key = ? OR hash_key = ?) AND thumbnail IS NOT NULL AND length(thumbnail) > 0 LIMIT 1",
        ) {
            if let Ok(blob) = stmt.query_row([&hash_norm, &hash_strip, &hash_raw], |row| {
                row.get::<_, Vec<u8>>(0)
            }) {
                if !blob.is_empty() {
                    return Some(blob);
                }
            }
        }
    }

    None
}

/// RGBA8 ピクセル配列を Windows GDI / `IDragSourceHelper` 向けの
/// Premultiplied BGRA32（32bppPBGRA）バイト列へ変換する。
pub(crate) fn rgba_to_premultiplied_bgra(rgba: &[u8]) -> Vec<u8> {
    let mut bgra = Vec::with_capacity(rgba.len());
    for px in rgba.chunks_exact(4) {
        let a = px[3] as u16;
        let r = ((px[0] as u16) * a / 255) as u8;
        let g = ((px[1] as u16) * a / 255) as u8;
        let b = ((px[2] as u16) * a / 255) as u8;
        bgra.push(b);
        bgra.push(g);
        bgra.push(r);
        bgra.push(px[3]);
    }
    bgra
}

/// エンコード済み画像バイト列をデコードし、長辺 `max_edge` px 以内に縮小した
/// Premultiplied BGRA32 ビットマップデータ `(width, height, pbgra_bytes)` を生成する。
pub(crate) fn decode_drag_preview_pbgra(
    raw_bytes: &[u8],
    max_edge: u32,
) -> Option<(u32, u32, Vec<u8>)> {
    if raw_bytes.is_empty() || max_edge == 0 {
        return None;
    }

    let img = image::load_from_memory(raw_bytes).ok()?;
    let (w, h) = (img.width(), img.height());
    if w == 0 || h == 0 {
        return None;
    }

    let resized = if w > max_edge || h > max_edge {
        img.thumbnail(max_edge, max_edge)
    } else {
        img
    };

    let rgba = resized.to_rgba8();
    let (rw, rh) = rgba.dimensions();
    if rw == 0 || rh == 0 {
        return None;
    }

    Some((rw, rh, rgba_to_premultiplied_bgra(rgba.as_raw())))
}

/// キャッシュ済みサムネイル BLOB からプレビュー用 Premultiplied BGRA32 を生成し、
/// 未キャッシュ・破損時は組み込みアプリアイコン PNG へフォールバックする。
pub(crate) fn build_drag_preview_pbgra_or_fallback(
    cached_blob: Option<&[u8]>,
) -> Option<(u32, u32, Vec<u8>)> {
    if let Some(bytes) = cached_blob {
        if let Some(decoded) = decode_drag_preview_pbgra(bytes, DRAG_PREVIEW_MAX_EDGE) {
            return Some(decoded);
        }
    }
    decode_drag_preview_pbgra(FALLBACK_DRAG_ICON_PNG, DRAG_PREVIEW_MAX_EDGE)
}

/// エンコード済みサムネイルバイト列をデコードし、アスペクト比を維持したまま長辺 `max_edge` px 以内に
/// 縮小した PNG バイト列へ変換する。デコードやエンコードに失敗した場合は `None` を返す。
#[allow(dead_code)]
pub(crate) fn encode_drag_preview_png(raw_bytes: &[u8], max_edge: u32) -> Option<Vec<u8>> {
    if raw_bytes.is_empty() || max_edge == 0 {
        return None;
    }

    let img = image::load_from_memory(raw_bytes).ok()?;
    let (w, h) = (img.width(), img.height());
    if w == 0 || h == 0 {
        return None;
    }

    let resized = if w > max_edge || h > max_edge {
        img.thumbnail(max_edge, max_edge)
    } else {
        img
    };

    let mut out = Vec::new();
    resized
        .write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
        .ok()?;
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// キャッシュ済みサムネイル BLOB からドラッグプレビュー用 PNG を生成する。
/// 未キャッシュ・空データ・デコード失敗時は組み込みアプリアイコン PNG へフォールバックする。
#[allow(dead_code)]
pub(crate) fn build_drag_preview_png_or_fallback(cached_blob: Option<&[u8]>) -> Vec<u8> {
    if let Some(bytes) = cached_blob {
        if let Some(png) = encode_drag_preview_png(bytes, DRAG_PREVIEW_MAX_EDGE) {
            return png;
        }
    }
    FALLBACK_DRAG_ICON_PNG.to_vec()
}

/// フォルダツリーへのホバー種別（`"same_drive"` / `"diff_drive"` / `"none"`）を
/// Rust 側の `GiveFeedback` カーソル判定へ同期する Tauri コマンド。
#[tauri::command]
pub(crate) fn set_external_drag_hover_mode(mode: String) {
    INTERNAL_HOVER_MODE.store(parse_internal_hover_mode(&mode), Ordering::Release);
}

/// ネイティブドラッグ中にタスクバーのアプリアイコンへホバーした際、Explorer（タスクバー）による
/// 対象アプリの前面化が Windows のフォアグラウンドロックで拒否（オレンジ点滅）されないよう、
/// 他プロセスへのフォアグラウンド切替権を解放する。
#[cfg(windows)]
pub(crate) fn allow_external_foreground_switch_result() -> Result<(), String> {
    use windows::Win32::UI::WindowsAndMessaging::{AllowSetForegroundWindow, ASFW_ANY};
    unsafe { AllowSetForegroundWindow(ASFW_ANY).map_err(|e| format!("{:?}", e)) }
}

#[cfg(windows)]
#[allow(dead_code)]
pub(crate) fn allow_external_foreground_switch() -> bool {
    allow_external_foreground_switch_result().is_ok()
}

#[cfg(windows)]
mod win_ole {
    use std::cell::Cell;
    use std::ffi::c_void;
    use std::iter::once;
    use std::os::windows::ffi::OsStrExt;
    use std::path::PathBuf;
    use std::sync::atomic::Ordering;
    use std::sync::Once;

    use windows::Win32::Foundation::{
        COLORREF, DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, HINSTANCE,
        HWND, POINT, SIZE, S_OK,
    };
    use windows::Win32::Graphics::Gdi::{CreateBitmap, DeleteObject, HBITMAP, HGDIOBJ};
    use windows::Win32::System::Com::{CoCreateInstance, IDataObject, CLSCTX_ALL};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Ole::{
        IDropSource, IDropSource_Impl, OleInitialize, DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_NONE,
    };
    use windows::Win32::System::SystemServices::{
        MK_CONTROL, MK_LBUTTON, MK_SHIFT, MODIFIERKEYS_FLAGS,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{ReleaseCapture, SetFocus};
    use windows::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows::Win32::UI::Shell::{
        BHID_DataObject, CLSID_DragDropHelper, IDragSourceHelper, ILCreateFromPathW, ILFree,
        SHCreateShellItemArrayFromIDLists, SHDoDragDrop, SHDRAGIMAGE,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, GetAncestor, GetCursorPos, GetForegroundWindow,
        LoadCursorW, SetCursor, WindowFromPoint, GA_ROOT, HCURSOR, IDC_ARROW, WINDOW_EX_STYLE,
        WINDOW_STYLE, WS_CHILD, WS_VISIBLE,
    };
    use windows_core::{implement, BOOL, HRESULT, HSTRING, PCWSTR};

    use super::{
        allow_external_foreground_switch_result, is_sh_drag_dropped,
        should_refresh_foreground_allowance, should_restore_focus_after_drag,
        should_show_internal_move_cursor, HOVER_MODE_NONE, INTERNAL_HOVER_MODE,
    };

    static OLE_INIT_ONCE: Once = Once::new();

    fn ensure_ole_initialized() -> Result<(), String> {
        let mut init_err: Option<String> = None;
        OLE_INIT_ONCE.call_once(|| unsafe {
            if let Err(err) = OleInitialize(None) {
                init_err = Some(format!("OLE の初期化に失敗しました: {}", err));
            }
        });
        match init_err {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    /// Windows OLE 標準の移動ドラッグカーソル（`ole32.dll` リソース ID 2）を取得する。
    /// 取得できない環境では標準矢印カーソル（`IDC_ARROW`）へフォールバックする。
    fn load_move_drag_cursor() -> isize {
        unsafe {
            let ole_name = HSTRING::from("ole32.dll");
            if let Ok(hmod) = GetModuleHandleW(&ole_name) {
                let hinst = HINSTANCE(hmod.0);
                // ole32.dll リソース ID 2: Windows OLE 標準の移動ドラッグカーソル（＋記号なし）
                if let Ok(cursor) = LoadCursorW(Some(hinst), PCWSTR(2usize as *const u16)) {
                    if !cursor.is_invalid() {
                        return cursor.0 as isize;
                    }
                }
            }
            if let Ok(arrow) = LoadCursorW(None, IDC_ARROW) {
                if !arrow.is_invalid() {
                    return arrow.0 as isize;
                }
            }
            0
        }
    }

    /// 確保した PIDL 配列をスコープ終了時に確実に `ILFree` で解放する RAII ラッパー
    struct PidlList(Vec<*mut ITEMIDLIST>);

    impl Drop for PidlList {
        fn drop(&mut self) {
            for pidl in &self.0 {
                if !pidl.is_null() {
                    unsafe {
                        ILFree(Some(*pidl as *const ITEMIDLIST));
                    }
                }
            }
        }
    }

    /// ドラッグ中のみ `veloce.exe` 所有の 0x0 子ウィンドウへキーボードフォーカスを保持する RAII ガード。
    /// `main_hwnd` へ直接 `SetFocus` すると `wry` の `WM_SETFOCUS` サブクラスが同期的に
    /// `ICoreWebView2Controller::MoveFocus` で別プロセス（`msedgewebview2.exe`）へフォーカスを戻してしまうため、
    /// 親の `WM_SETFOCUS` を発火させない不可視サイズの子ウィンドウでフォーカスを保持する。
    /// 終了時は Veloce が引き続きフォアグラウンドである場合のみ `main_hwnd` へ `SetFocus` し、
    /// `wry` の正規経路で WebView2 へフォーカスを復元した上で子ウィンドウを破棄する。
    pub(super) struct DragFocusGuard {
        main_hwnd: HWND,
        pub(super) focus_sink: Option<HWND>,
        #[allow(dead_code)]
        pub(super) prev_focus: Option<HWND>,
    }

    impl DragFocusGuard {
        pub(super) fn acquire(main_hwnd: HWND) -> Self {
            if main_hwnd.is_invalid() {
                return Self {
                    main_hwnd,
                    focus_sink: None,
                    prev_focus: None,
                };
            }
            unsafe {
                let _ = ReleaseCapture();
                let class_name = HSTRING::from("STATIC");
                let empty_title = HSTRING::from("");
                let hinst = GetModuleHandleW(None).ok().map(|m| HINSTANCE(m.0));
                let focus_sink = CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    &class_name,
                    &empty_title,
                    WINDOW_STYLE(WS_CHILD.0 | WS_VISIBLE.0),
                    -1,
                    -1,
                    0,
                    0,
                    Some(main_hwnd),
                    None,
                    hinst,
                    None,
                )
                .ok();
                let prev_focus = focus_sink.and_then(|sink| SetFocus(Some(sink)).ok());
                Self {
                    main_hwnd,
                    focus_sink,
                    prev_focus,
                }
            }
        }
    }

    impl Drop for DragFocusGuard {
        fn drop(&mut self) {
            if let Some(sink) = self.focus_sink.take() {
                unsafe {
                    if !self.main_hwnd.is_invalid() {
                        let fg_after = GetForegroundWindow();
                        if should_restore_focus_after_drag(
                            self.main_hwnd.0 as isize,
                            fg_after.0 as isize,
                            sink.0 as isize,
                        ) {
                            // main_hwnd への SetFocus により wry の WM_SETFOCUS 経由で WebView2 へフォーカスが戻る
                            let _ = SetFocus(Some(self.main_hwnd));
                        }
                    }
                    let _ = DestroyWindow(sink);
                }
            }
        }
    }

    fn create_shell_file_data_object(paths: &[PathBuf]) -> Result<IDataObject, String> {
        let mut raw_pidls: Vec<*mut ITEMIDLIST> = Vec::with_capacity(paths.len());
        for path in paths {
            let wide: Vec<u16> = path.as_os_str().encode_wide().chain(once(0)).collect();
            let pidl = unsafe { ILCreateFromPathW(PCWSTR::from_raw(wide.as_ptr())) };
            if !pidl.is_null() {
                raw_pidls.push(pidl);
            }
        }

        let pidl_guard = PidlList(raw_pidls);
        if pidl_guard.0.is_empty() {
            return Err("ドラッグ対象のシェル項目を生成できませんでした".to_string());
        }

        let const_ptrs: Vec<*const ITEMIDLIST> =
            pidl_guard.0.iter().map(|p| *p as *const ITEMIDLIST).collect();

        unsafe {
            let item_array = SHCreateShellItemArrayFromIDLists(&const_ptrs)
                .map_err(|e| format!("SHCreateShellItemArrayFromIDLists に失敗しました: {}", e))?;
            item_array
                .BindToHandler::<_, IDataObject>(None, &BHID_DataObject)
                .map_err(|e| format!("IDataObject の生成に失敗しました: {}", e))
        }
    }

    fn attach_drag_preview_bitmap(
        data_object: &IDataObject,
        preview: Option<(u32, u32, Vec<u8>)>,
    ) {
        let Some((width, height, pbgra)) = preview else {
            return;
        };
        if width == 0 || height == 0 || pbgra.len() < (width as usize) * (height as usize) * 4 {
            return;
        }

        unsafe {
            let hbitmap: HBITMAP = CreateBitmap(
                width as i32,
                height as i32,
                1,
                32,
                Some(pbgra.as_ptr() as *const c_void),
            );
            if hbitmap.is_invalid() {
                return;
            }

            let drag_image = SHDRAGIMAGE {
                sizeDragImage: SIZE {
                    cx: width as i32,
                    cy: height as i32,
                },
                ptOffset: POINT { x: 0, y: 0 },
                hbmpDragImage: hbitmap,
                crColorKey: COLORREF(0x00000000),
            };

            let attached = CoCreateInstance::<_, IDragSourceHelper>(
                &CLSID_DragDropHelper,
                None,
                CLSCTX_ALL,
            )
            .and_then(|helper| helper.InitializeFromBitmap(&drag_image, data_object))
            .is_ok();

            // InitializeFromBitmap 成功時は IDragSourceHelper が HBITMAP の所有権を引き取るため、
            // 失敗時のみ呼び出し側で DeleteObject を実行する。
            if !attached {
                let _ = DeleteObject(HGDIOBJ(hbitmap.0));
            }
        }
    }

    #[implement(IDropSource)]
    struct VeloceDropSource {
        main_hwnd: isize,
        move_cursor: isize,
        last_key_state: Cell<u32>,
        ended_with_drop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    }

    impl VeloceDropSource {
        fn new(
            main_hwnd: isize,
            move_cursor: isize,
            ended_with_drop: std::sync::Arc<std::sync::atomic::AtomicBool>,
        ) -> Self {
            Self {
                main_hwnd,
                move_cursor,
                last_key_state: Cell::new(0),
                ended_with_drop,
            }
        }

        fn is_cursor_in_self_window(&self) -> bool {
            if self.main_hwnd == 0 {
                return false;
            }
            unsafe {
                let mut pt = POINT { x: 0, y: 0 };
                if GetCursorPos(&mut pt).is_err() {
                    return false;
                }
                let under_cursor = WindowFromPoint(pt);
                if under_cursor.is_invalid() {
                    return false;
                }
                let root = GetAncestor(under_cursor, GA_ROOT);
                root == HWND(self.main_hwnd as *mut c_void)
            }
        }
    }

    #[allow(non_snake_case)]
    impl IDropSource_Impl for VeloceDropSource_Impl {
        fn QueryContinueDrag(
            &self,
            fescapepressed: BOOL,
            grfkeystate: MODIFIERKEYS_FLAGS,
        ) -> HRESULT {
            self.last_key_state.set(grfkeystate.0);
            if fescapepressed.as_bool() {
                self.ended_with_drop.store(false, Ordering::Release);
                DRAGDROP_S_CANCEL
            } else if (grfkeystate & MK_LBUTTON) == MODIFIERKEYS_FLAGS(0) {
                self.ended_with_drop.store(true, Ordering::Release);
                DRAGDROP_S_DROP
            } else {
                // ターゲットの DragEnter/DragOver より先に ASFW_ANY を再許可しておく
                if should_refresh_foreground_allowance(true) {
                    let _ = allow_external_foreground_switch_result();
                }
                S_OK
            }
        }

        fn GiveFeedback(&self, dweffect: DROPEFFECT) -> HRESULT {
            let cursor_in_self = self.is_cursor_in_self_window();
            // ドラッグ中は Veloce ウィンドウ内外を問わず ASFW_ANY を継続再許可し、許可の失効・上書きを防ぐ
            if should_refresh_foreground_allowance(true) {
                let _ = allow_external_foreground_switch_result();
            }

            let hover_mode = INTERNAL_HOVER_MODE.load(Ordering::Acquire);
            let effect_is_none = dweffect == DROPEFFECT_NONE;

            if effect_is_none
                || hover_mode == HOVER_MODE_NONE
                || self.move_cursor == 0
                || !cursor_in_self
            {
                return DRAGDROP_S_USEDEFAULTCURSORS;
            }

            let key_state = self.last_key_state.get();
            let ctrl_pressed = (key_state & MK_CONTROL.0) != 0;
            let shift_pressed = (key_state & MK_SHIFT.0) != 0;

            if should_show_internal_move_cursor(
                hover_mode,
                effect_is_none,
                cursor_in_self,
                ctrl_pressed,
                shift_pressed,
            ) {
                unsafe {
                    SetCursor(Some(HCURSOR(self.move_cursor as *mut c_void)));
                }
                S_OK
            } else {
                DRAGDROP_S_USEDEFAULTCURSORS
            }
        }
    }

    /// メインスレッド上で Windows シェルの `SHDoDragDrop`（コピー許可のみ）を実行し、
    /// ドロップ成否を返す。
    pub(super) fn run_ole_file_drag(
        main_hwnd: isize,
        paths: &[PathBuf],
        preview_pbgra: Option<(u32, u32, Vec<u8>)>,
    ) -> Result<bool, String> {
        ensure_ole_initialized()?;

        let data_object = create_shell_file_data_object(paths)?;
        attach_drag_preview_bitmap(&data_object, preview_pbgra);

        let move_cursor = load_move_drag_cursor();
        let ended_with_drop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ok_effects = DROPEFFECT_COPY;

        let main_hwnd_w = HWND(main_hwnd as *mut c_void);
        let focus_guard = DragFocusGuard::acquire(main_hwnd_w);

        let _ = allow_external_foreground_switch_result();

        let drop_source: IDropSource = VeloceDropSource::new(
            main_hwnd,
            move_cursor,
            std::sync::Arc::clone(&ended_with_drop),
        )
        .into();

        // hwnd には None を渡し、InitializeFromBitmap で埋め込んだカスタムプレビュー画像を維持したまま
        // Windows シェル（shell32.dll）経由のドラッグセッションを開始する。
        let sh_result = unsafe { SHDoDragDrop(None, &data_object, &drop_source, ok_effects) };

        // ドラッグ終了直後にフォーカス復元と一時子ウィンドウ破棄を完了する
        drop(focus_guard);

        let out_effect = sh_result.map_err(|e| format!("SHDoDragDrop に失敗しました: {}", e))?;

        let dropped = is_sh_drag_dropped(out_effect.0, ended_with_drop.load(Ordering::Acquire));

        Ok(dropped)
    }
}

/// Windows 向けにネイティブ OLE ドラッグ（`CF_HDROP` / コピー効果）を開始し、
/// ドロップまたはキャンセルの完了結果を返す Tauri コマンド。
#[cfg(windows)]
#[tauri::command]
pub(crate) async fn start_external_drag(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: tauri::State<'_, AppState>,
    indices: Vec<usize>,
    dragged_index: Option<usize>,
) -> Result<ExternalDragResult, String> {
    // 同時二重開始を防止する RAII ガード。完了・失敗・キャンセルの全経路で Drop 時に自動解除される。
    let _active_guard = DragActiveGuard::try_acquire(&EXTERNAL_DRAG_ACTIVE)?;
    INTERNAL_HOVER_MODE.store(HOVER_MODE_NONE, Ordering::Release);

    // filtered_files から同期的にパスとプレビュー対象を解決し、read ロックを即座に解放する。
    let resolved = {
        let lock = state.filtered_files.read();
        resolve_drag_files_from_filtered(&lock, &indices, dragged_index)?
    };

    let count = resolved.paths.len();
    let db_conn = state.db_conn.clone();
    let preview_file = resolved.preview_file;
    let main_hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);

    // キャッシュ済みサムネイル BLOB の参照と Premultiplied BGRA32 縮小をブロッキングスレッドで実施
    let preview_pbgra = tokio::task::spawn_blocking(move || {
        let blob = preview_file
            .as_deref()
            .and_then(|f| lookup_cached_thumbnail_blob(&db_conn, f));
        build_drag_preview_pbgra_or_fallback(blob.as_deref())
    })
    .await
    .ok()
    .flatten();

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<ExternalDragResult, String>>();
    let paths = resolved.paths;

    app.run_on_main_thread(move || {
        let reply = match win_ole::run_ole_file_drag(main_hwnd, &paths, preview_pbgra) {
            Ok(dropped) => Ok(ExternalDragResult {
                status: if dropped {
                    "dropped".to_string()
                } else {
                    "cancelled".to_string()
                },
                count,
            }),
            Err(err) => Err(format!("外部ドラッグの開始に失敗しました: {}", err)),
        };

        let _ = tx.send(reply);
    })
    .map_err(|err| format!("メインスレッドでのドラッグ開始に失敗しました: {}", err))?;

    rx.await
        .map_err(|_| "外部ドラッグの完了通知を受信できませんでした".to_string())?
}

/// 非 Windows 環境向けのスタブコマンド。
#[cfg(not(windows))]
#[tauri::command]
pub(crate) async fn start_external_drag(
    _app: tauri::AppHandle,
    _window: tauri::Window,
    _state: tauri::State<'_, AppState>,
    _indices: Vec<usize>,
    _dragged_index: Option<usize>,
) -> Result<ExternalDragResult, String> {
    Err("外部ドラッグはこのOSでは未対応です".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgba};

    fn make_test_image_file(name: &str, path: String, hash_key: &str, mtime: u64) -> Arc<ImageFile> {
        Arc::new(ImageFile {
            name: name.to_string(),
            ext: compact_str::CompactString::new(".png"),
            path,
            size: 128,
            mtime,
            ctime: mtime,
            has_thumbnail_cache: false,
            width: 512,
            height: 512,
            prompt: String::new(),
            negative_prompt: String::new(),
            source: String::new(),
            meta_loaded: false,
            search_text: String::new(),
            unified_search_text: String::new(),
            hash_key: compact_str::CompactString::new(hash_key),
        })
    }

    fn make_encoded_image(width: u32, height: u32, format: image::ImageFormat) -> Vec<u8> {
        let mut bytes = Vec::new();
        if format == image::ImageFormat::Jpeg {
            let img = ImageBuffer::from_fn(width, height, |x, y| {
                image::Rgb([(x % 256) as u8, (y % 256) as u8, 128])
            });
            image::DynamicImage::ImageRgb8(img)
                .write_to(&mut Cursor::new(&mut bytes), format)
                .unwrap();
        } else {
            let img = ImageBuffer::from_fn(width, height, |x, y| {
                Rgba([(x % 256) as u8, (y % 256) as u8, 128, 255])
            });
            image::DynamicImage::ImageRgba8(img)
                .write_to(&mut Cursor::new(&mut bytes), format)
                .unwrap();
        }
        bytes
    }

    #[test]
    fn test_resolve_drag_files_preserves_order_deduplicates_and_filters_invalid() {
        let tmp = tempfile::tempdir().unwrap();
        let file_a = tmp.path().join("a.png");
        let file_b = tmp.path().join("b.png");
        let sub_dir = tmp.path().join("folder");
        let missing = tmp.path().join("missing.png");

        std::fs::write(&file_a, b"dummy-a").unwrap();
        std::fs::write(&file_b, b"dummy-b").unwrap();
        std::fs::create_dir_all(&sub_dir).unwrap();

        let filtered = vec![
            make_test_image_file("a.png", file_a.to_string_lossy().into_owned(), "ha", 100),
            make_test_image_file("b.png", file_b.to_string_lossy().into_owned(), "hb", 100),
            make_test_image_file("folder", sub_dir.to_string_lossy().into_owned(), "hd", 100),
            make_test_image_file("missing.png", missing.to_string_lossy().into_owned(), "hm", 100),
            // 同一ファイルへの別インデックス（重複パスとして除外されること）
            make_test_image_file("a_dup.png", file_a.to_string_lossy().into_owned(), "ha2", 100),
        ];

        // 順序保持（1 -> 0）、重複インデックス（1, 0）、ディレクトリ（2）、不存在（3）、範囲外（99）、重複パス（4）
        let resolved = resolve_drag_files_from_filtered(&filtered, &[99, 1, 2, 3, 1, 0, 4, 0], Some(0)).unwrap();
        assert_eq!(resolved.paths.len(), 2);
        assert_eq!(resolved.paths[0], file_b);
        assert_eq!(resolved.paths[1], file_a);
        assert!(resolved.paths.iter().all(|p| p.is_absolute()));
        assert_eq!(
            resolved.preview_file.as_ref().map(|f| f.name.as_str()),
            Some("a.png"),
            "dragged_index で指定された有効ファイルがプレビュー対象になること"
        );

        // dragged_index が無効な場合は解決済み先頭ファイルへフォールバックすること
        let fallback_resolved = resolve_drag_files_from_filtered(&filtered, &[1, 0], Some(99)).unwrap();
        assert_eq!(
            fallback_resolved.preview_file.as_ref().map(|f| f.name.as_str()),
            Some("b.png")
        );
    }

    #[test]
    fn test_resolve_drag_files_returns_error_when_empty_or_all_invalid() {
        let tmp = tempfile::tempdir().unwrap();
        let sub_dir = tmp.path().join("only_dir");
        let missing = tmp.path().join("does_not_exist.png");
        std::fs::create_dir_all(&sub_dir).unwrap();

        let filtered = vec![
            make_test_image_file("only_dir", sub_dir.to_string_lossy().into_owned(), "h1", 1),
            make_test_image_file("missing", missing.to_string_lossy().into_owned(), "h2", 1),
        ];

        assert!(resolve_drag_files_from_filtered(&filtered, &[], None).is_err());
        assert!(resolve_drag_files_from_filtered(&filtered, &[0, 1, 5], Some(0)).is_err());
    }

    #[test]
    fn test_resolve_drag_files_converts_relative_path_to_absolute() {
        let candidate_rel = if std::path::Path::new("Cargo.toml").is_file() {
            "Cargo.toml"
        } else {
            "src-tauri/Cargo.toml"
        };
        let filtered = vec![make_test_image_file("Cargo.toml", candidate_rel.to_string(), "hc", 1)];
        let resolved = resolve_drag_files_from_filtered(&filtered, &[0], Some(0)).unwrap();
        assert_eq!(resolved.paths.len(), 1);
        assert!(
            resolved.paths[0].is_absolute(),
            "相対パス入力は絶対パスへ変換されること: {:?}",
            resolved.paths[0]
        );
    }

    #[test]
    fn test_encode_drag_preview_png_resizes_large_image_and_preserves_small_image() {
        let large_webp = make_encoded_image(320, 160, image::ImageFormat::WebP);
        let resized_webp_png = encode_drag_preview_png(&large_webp, DRAG_PREVIEW_MAX_EDGE).unwrap();
        let decoded_webp =
            image::load_from_memory_with_format(&resized_webp_png, image::ImageFormat::Png).unwrap();
        assert_eq!(decoded_webp.width(), 128);
        assert_eq!(decoded_webp.height(), 64);

        let large_jpeg = make_encoded_image(160, 320, image::ImageFormat::Jpeg);
        let resized_png = encode_drag_preview_png(&large_jpeg, DRAG_PREVIEW_MAX_EDGE).unwrap();
        let decoded = image::load_from_memory_with_format(&resized_png, image::ImageFormat::Png).unwrap();
        assert!(decoded.width() <= DRAG_PREVIEW_MAX_EDGE);
        assert!(decoded.height() <= DRAG_PREVIEW_MAX_EDGE);
        assert_eq!(decoded.width(), 64);
        assert_eq!(decoded.height(), 128);

        let small_png = make_encoded_image(64, 48, image::ImageFormat::Png);
        let preserved = encode_drag_preview_png(&small_png, DRAG_PREVIEW_MAX_EDGE).unwrap();
        let decoded_small = image::load_from_memory_with_format(&preserved, image::ImageFormat::Png).unwrap();
        assert_eq!(decoded_small.width(), 64);
        assert_eq!(decoded_small.height(), 48);
    }

    #[test]
    fn test_build_drag_preview_png_or_fallback_uses_app_icon_on_missing_or_corrupt_blob() {
        let from_none = build_drag_preview_png_or_fallback(None);
        assert_eq!(from_none, FALLBACK_DRAG_ICON_PNG);

        let from_empty = build_drag_preview_png_or_fallback(Some(&[]));
        assert_eq!(from_empty, FALLBACK_DRAG_ICON_PNG);

        let from_corrupt = build_drag_preview_png_or_fallback(Some(b"not-a-valid-image-blob"));
        assert_eq!(from_corrupt, FALLBACK_DRAG_ICON_PNG);

        let decoded_fallback =
            image::load_from_memory_with_format(&from_corrupt, image::ImageFormat::Png).unwrap();
        assert!(decoded_fallback.width() > 0 && decoded_fallback.height() > 0);
    }

    #[test]
    fn test_decode_drag_preview_pbgra_and_fallback() {
        // RGBA -> Premultiplied BGRA 変換の正確性（半透明 50% の赤 [200, 100, 50, 128]）
        let pbgra = rgba_to_premultiplied_bgra(&[200, 100, 50, 128]);
        assert_eq!(pbgra, vec![25, 50, 100, 128]);

        // 320x160 WebP -> 128x64 PBGRA
        let large_webp = make_encoded_image(320, 160, image::ImageFormat::WebP);
        let (w, h, bytes) = build_drag_preview_pbgra_or_fallback(Some(&large_webp)).unwrap();
        assert_eq!((w, h), (128, 64));
        assert_eq!(bytes.len(), 128 * 64 * 4);

        // 未指定・破損時は 32x32 組み込みアイコンへフォールバックすること
        let (fw, fh, fbytes) = build_drag_preview_pbgra_or_fallback(None).unwrap();
        assert_eq!((fw, fh), (32, 32));
        assert_eq!(fbytes.len(), 32 * 32 * 4);

        let (cw, ch, _) = build_drag_preview_pbgra_or_fallback(Some(b"corrupt")).unwrap();
        assert_eq!((cw, ch), (32, 32));
    }

    #[test]
    fn test_should_show_internal_move_cursor_matches_drive_and_modifier_rules() {
        assert_eq!(parse_internal_hover_mode("same_drive"), HOVER_MODE_SAME_DRIVE);
        assert_eq!(parse_internal_hover_mode("diff_drive"), HOVER_MODE_DIFF_DRIVE);
        assert_eq!(parse_internal_hover_mode("none"), HOVER_MODE_NONE);
        assert_eq!(parse_internal_hover_mode("unknown"), HOVER_MODE_NONE);

        // 同ドライブ: 通常=移動、Ctrl=コピー、Shift=移動、Ctrl+Shift=コピー優先
        assert!(should_show_internal_move_cursor(HOVER_MODE_SAME_DRIVE, false, true, false, false));
        assert!(!should_show_internal_move_cursor(HOVER_MODE_SAME_DRIVE, false, true, true, false));
        assert!(should_show_internal_move_cursor(HOVER_MODE_SAME_DRIVE, false, true, false, true));
        assert!(!should_show_internal_move_cursor(HOVER_MODE_SAME_DRIVE, false, true, true, true));

        // 別ドライブ: 通常=コピー、Ctrl=コピー、Shift=移動
        assert!(!should_show_internal_move_cursor(HOVER_MODE_DIFF_DRIVE, false, true, false, false));
        assert!(!should_show_internal_move_cursor(HOVER_MODE_DIFF_DRIVE, false, true, true, false));
        assert!(should_show_internal_move_cursor(HOVER_MODE_DIFF_DRIVE, false, true, false, true));

        // フォルダツリー外・DROPEFFECT_NONE・自ウィンドウ外（外部アプリ上）では常に false（OS標準カーソルへ委ねる）
        assert!(!should_show_internal_move_cursor(HOVER_MODE_NONE, false, true, false, true));
        assert!(!should_show_internal_move_cursor(HOVER_MODE_SAME_DRIVE, true, true, false, false));
        assert!(!should_show_internal_move_cursor(HOVER_MODE_SAME_DRIVE, false, false, false, false));
        assert!(!should_show_internal_move_cursor(HOVER_MODE_DIFF_DRIVE, false, false, false, true));
    }

    #[test]
    fn test_lookup_cached_thumbnail_blob_hits_cache_without_generating() {
        let state = crate::create_test_app_state("C:\\test");
        let cached_png = make_encoded_image(80, 60, image::ImageFormat::Png);

        {
            let conn = state.db_conn.get().unwrap();
            conn.execute(
                "INSERT INTO cache (hash_key, path, mtime, thumbnail) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params!["hit_hash", "C:\\test\\hit.png", 12345i64, &cached_png],
            )
            .unwrap();
        }

        let hit_file = make_test_image_file("hit.png", "C:\\test\\hit.png".to_string(), "hit_hash", 12345);
        let found = lookup_cached_thumbnail_blob(&state.db_conn, &hit_file).unwrap();
        assert_eq!(found, cached_png);

        let miss_file = make_test_image_file("miss.png", "C:\\test\\miss.png".to_string(), "miss_hash", 99999);
        assert!(lookup_cached_thumbnail_blob(&state.db_conn, &miss_file).is_none());

        let conn = state.db_conn.get().unwrap();
        let row_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM cache", [], |r| r.get(0))
            .unwrap();
        assert_eq!(row_count, 1);
    }

    #[test]
    fn test_drag_active_guard_prevents_reentry_and_releases_on_drop() {
        let flag = AtomicBool::new(false);
        INTERNAL_HOVER_MODE.store(HOVER_MODE_SAME_DRIVE, Ordering::Release);
        {
            let _guard = DragActiveGuard::try_acquire(&flag).expect("1回目は獲得できること");
            assert!(flag.load(Ordering::Acquire));
            assert!(
                DragActiveGuard::try_acquire(&flag).is_err(),
                "実行中の二重獲得はエラーになること"
            );
        }
        assert!(!flag.load(Ordering::Acquire), "Drop 後にフラグが解放されること");
        assert_eq!(
            INTERNAL_HOVER_MODE.load(Ordering::Acquire),
            HOVER_MODE_NONE,
            "Drop 後にホバー状態も自動リセットされること"
        );
        assert!(
            DragActiveGuard::try_acquire(&flag).is_ok(),
            "解放後は再獲得できること"
        );
    }

    #[cfg(windows)]
    #[test]
    fn test_allow_external_foreground_switch_does_not_panic() {
        let _ = allow_external_foreground_switch();
        let _ = allow_external_foreground_switch_result();

        let guard = win_ole::DragFocusGuard::acquire(windows::Win32::Foundation::HWND::default());
        assert!(guard.focus_sink.is_none());
        assert!(guard.prev_focus.is_none());
        drop(guard);
    }

    #[test]
    fn test_should_refresh_foreground_allowance_and_sh_drop_status() {
        // ドラッグ継続中は毎回再実行し、終了時（false）は実行しないこと
        assert!(should_refresh_foreground_allowance(true));
        assert!(!should_refresh_foreground_allowance(false));

        // SHDoDragDrop のドロップ／キャンセル判定
        assert!(is_sh_drag_dropped(1, true));
        assert!(!is_sh_drag_dropped(0, true));
        assert!(!is_sh_drag_dropped(1, false));
        assert!(!is_sh_drag_dropped(0, false));

        // ドラッグ終了後のフォーカス復元判定
        assert!(should_restore_focus_after_drag(100, 100, 200));
        assert!(!should_restore_focus_after_drag(100, 300, 200));
        assert!(!should_restore_focus_after_drag(100, 100, 100));
        assert!(!should_restore_focus_after_drag(100, 100, 0));
        assert!(!should_restore_focus_after_drag(0, 0, 200));
    }
}
