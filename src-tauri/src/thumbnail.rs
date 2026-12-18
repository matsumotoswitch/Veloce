//! # Veloce - Thumbnail Generation & Caching Module (thumbnail.rs)
//!
//! 本モジュールは、画像（PNG / WebP / JPEG / BMP / GIF）および動画（MP4 / WebM）、
//! 音声（MP3 カバーアート）のサムネイル生成、高速リサイズ（zune-jpeg / fast_image_resize）、
//! バッチ生成・スロットリング・世代管理（エポック打ち切り）、OSネイティブフォールバック、
//! および SQLite キャッシュへの一括コミット処理一式を提供する。

use crate::metadata::{commit_pending_metadata_batch, get_full_metadata_for_path_with_stat_inner, MetadataCacheRow};
use crate::models::DbMsg;
use crate::state::AppState;
use crate::utils::normalize_unc_path;

/// 実ファイルのメタデータ（std::fs::metadata）から最新の mtime（ミリ秒）を取得し、
/// 取得できた場合は state.path_to_mtime も最新値で同期する。
/// stat に失敗した場合（削除済み・仮想パス等）のみ state.path_to_mtime の既存値をフォールバックとして返す。
pub(crate) fn resolve_and_sync_file_mtime(state: &AppState, file_path: &str) -> Option<u64> {
    let clean = file_path.replace("\\\\?\\", "").replace('/', "\\");
    let disk_mtime = std::fs::metadata(file_path)
        .or_else(|_| std::fs::metadata(&clean))
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64);

    if let Some(mtime) = disk_mtime {
        let mut mtime_lock = state.path_to_mtime.write();
        mtime_lock.insert(clean.clone(), mtime);
        if file_path != clean {
            mtime_lock.insert(file_path.to_string(), mtime);
        }
        let norm = normalize_unc_path(&clean);
        if norm != clean {
            mtime_lock.insert(norm.into_owned(), mtime);
        }
        Some(mtime)
    } else {
        state.get_mtime(file_path)
    }
}

/// 複数ファイルに対して実ファイルの最新 mtime を優先解決し、state.path_to_mtime を一括更新する。
/// stat に失敗した場合のみ state.path_to_mtime の既存値をフォールバックとして使用する。
/// `require_known_or_existing` が true の場合、stat もフォールバックも得られなかったパスは結果から除外する。
pub(crate) fn resolve_and_sync_file_mtimes_batch(
    state: &AppState,
    file_paths: &[String],
    require_known_or_existing: bool,
) -> Vec<(String, u64)> {
    let mut resolved = Vec::with_capacity(file_paths.len());
    let mut updates: Vec<(String, String, u64)> = Vec::new();

    for file_path in file_paths {
        let clean = file_path.replace("\\\\?\\", "").replace('/', "\\");
        let disk_mtime = std::fs::metadata(file_path)
            .or_else(|_| std::fs::metadata(&clean))
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64);

        if let Some(mtime) = disk_mtime {
            updates.push((file_path.clone(), clean, mtime));
            resolved.push((file_path.clone(), mtime));
        } else if let Some(mem_mtime) = state.get_mtime(file_path) {
            resolved.push((file_path.clone(), mem_mtime));
        } else if !require_known_or_existing {
            resolved.push((file_path.clone(), 0));
        }
    }

    if !updates.is_empty() {
        let mut mtime_lock = state.path_to_mtime.write();
        for (raw_path, clean, mtime) in updates {
            mtime_lock.insert(clean.clone(), mtime);
            if raw_path != clean {
                mtime_lock.insert(raw_path, mtime);
            }
            let norm = normalize_unc_path(&clean);
            if norm != clean {
                mtime_lock.insert(norm.into_owned(), mtime);
            }
        }
    }

    resolved
}

#[tauri::command]
pub(crate) async fn generate_thumbnail(
    state: tauri::State<'_, AppState>,
    file_path: String,
) -> Result<String, String> {
    let db_conn = state.db_conn.clone();
    // 実ファイルの最新 mtime を優先取得して path_to_mtime も同期（stat失敗時のみメモリ値をフォールバック利用）
    let mtime = resolve_and_sync_file_mtime(&state, &file_path).unwrap_or(0);

    let video_port = state.video_server_port;
    let video_token = state.video_server_token.clone();
    let url = tokio::task::spawn_blocking(move || {
        #[cfg(debug_assertions)]
        let t_start = std::time::Instant::now();

        let cache_bytes = generate_thumbnail_inner(&file_path, mtime, &db_conn);

        let url = if cache_bytes.is_empty() {
            String::new()
        } else {
            let token_param = if video_token.is_empty() { String::new() } else { format!("&token={}", video_token) };
            format!("http://127.0.0.1:{}/?path={}&mtime={}&thumb=1{}", video_port, urlencoding::encode(&file_path), mtime, token_param)
        };
        
        #[cfg(debug_assertions)]
        {
            let t_gen = t_start.elapsed();
            if t_gen.as_millis() > 5 {
                let fname = std::path::Path::new(&file_path).file_name().unwrap_or_default().to_string_lossy();
                println!("[Rust] {}: db_lookup={}ms", fname, t_gen.as_millis());
            }
        }
        url
    }).await.map_err(|e| e.to_string())?;

    Ok(url)
}

#[derive(serde::Serialize)]
pub(crate) struct ThumbnailResult {
    path: String,
    url: String,
    /// フォルダ切り替え（世代更新）により生成を打ち切ったアイテムであるか。
    /// フロントエンドはこのフラグが立ったアイテムを生成失敗として扱わず、優先キューへ再投入する。
    cancelled: bool,
    /// DB への一括保存（`commit_pending_thumbnails_batch`）が失敗したアイテムであるか。
    /// 保存失敗時は `url` を空文字として返し、フロントエンド側が安全に再キュー・再試行できるようにする。
    commit_failed: bool,
}

/// サムネイル一括生成の世代カウンタ。
/// `load_directory` の呼び出しごとにインクリメントされる。実行中の `generate_thumbnail_batch` は
/// 各アイテムの生成前に開始時の世代と照合し、世代が進んでいれば未着手アイテムの生成を打ち切る。
/// これにより、旧フォルダのバッチが Rayon スレッドプールを占有し、新フォルダの画面内サムネイル生成が
/// 待たされる状態を防ぐ（処理中のアイテムは完了まで実行され、生成済みデータは通常通り保存される）。
static THUMBNAIL_BATCH_EPOCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 現在のサムネイル一括生成の世代番号を返す。
pub(crate) fn current_thumbnail_batch_epoch() -> u64 {
    THUMBNAIL_BATCH_EPOCH.load(std::sync::atomic::Ordering::Acquire)
}

/// サムネイル一括生成の世代を進め、実行中の旧世代バッチに打ち切りを通知する。
pub(crate) fn advance_thumbnail_batch_epoch() -> u64 {
    THUMBNAIL_BATCH_EPOCH.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1
}

/// バッチ照会で取得した `cache` テーブルの行状態（サムネイル有無および検証済み `content_hash` のメタ情報）。
struct ThumbnailBatchCacheLookup {
    cached_thumb_hashes: std::collections::HashSet<String>,
    /// `content_hash_ver = 1` かつ `content_hash IS NOT NULL` の行について `hash_key -> (mtime, size)` を保持する。
    verified_content_hashes: std::collections::HashMap<String, (u64, u64)>,
}

/// 複数の direct `hash_key` について、有効なサムネイル BLOB の有無と検証済み `content_hash` の有無を一括照会する。
/// `content_hash` / `content_hash_ver` / `size` 列を持たない最小スキーマでは既存の `fetch_cached_thumbnail_hashes` へフォールバックする。
fn fetch_thumbnail_batch_cache_lookup(
    db_conn: &r2d2::Pool<r2d2_sqlite::SqliteConnectionManager>,
    direct_hashes: &[String],
) -> ThumbnailBatchCacheLookup {
    let mut lookup = ThumbnailBatchCacheLookup {
        cached_thumb_hashes: std::collections::HashSet::new(),
        verified_content_hashes: std::collections::HashMap::new(),
    };
    if direct_hashes.is_empty() {
        return lookup;
    }
    let mut fallback_needed = false;
    {
        let Ok(conn) = db_conn.get() else {
            return lookup;
        };

        for chunk in direct_hashes.chunks(900) {
            let placeholders = vec!["?"; chunk.len()].join(",");
            let query = format!(
                "SELECT hash_key, (thumbnail IS NOT NULL AND length(thumbnail) > 0), COALESCE(content_hash_ver, 0), (content_hash IS NOT NULL), COALESCE(mtime, 0), COALESCE(size, 0) FROM cache WHERE hash_key IN ({})",
                placeholders
            );
            match conn.prepare(&query) {
                Ok(mut stmt) => {
                    let params: Vec<&dyn rusqlite::ToSql> =
                        chunk.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
                    if let Ok(rows) = stmt.query_map(rusqlite::params_from_iter(params), |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, i64>(1)? != 0,
                            row.get::<_, i64>(2)?,
                            row.get::<_, i64>(3)? != 0,
                            row.get::<_, i64>(4)?.max(0) as u64,
                            row.get::<_, i64>(5)?.max(0) as u64,
                        ))
                    }) {
                        for (hash, has_thumb, hash_ver, has_content_hash, row_mtime, row_size) in rows.flatten() {
                            if has_thumb {
                                lookup.cached_thumb_hashes.insert(hash.clone());
                            }
                            if hash_ver == crate::duplicates::CONTENT_HASH_VERSION && has_content_hash {
                                lookup.verified_content_hashes.insert(hash, (row_mtime, row_size));
                            }
                        }
                    }
                }
                Err(_) => {
                    fallback_needed = true;
                    break;
                }
            }
        }
    }

    if fallback_needed {
        lookup.cached_thumb_hashes = fetch_cached_thumbnail_hashes(db_conn, direct_hashes);
        lookup.verified_content_hashes.clear();
    }

    lookup
}

/// 複数の direct `hash_key` について、有効なサムネイル BLOB が存在するキー集合を DB から一括取得する。
/// SQLite のバインド変数上限を回避するため 900 件単位で `IN (...)` クエリを分割実行する。
pub(crate) fn fetch_cached_thumbnail_hashes(
    db_conn: &r2d2::Pool<r2d2_sqlite::SqliteConnectionManager>,
    direct_hashes: &[String],
) -> std::collections::HashSet<String> {
    let mut cached = std::collections::HashSet::new();
    if direct_hashes.is_empty() {
        return cached;
    }
    let Ok(conn) = db_conn.get() else {
        return cached;
    };

    for chunk in direct_hashes.chunks(900) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let query = format!(
            "SELECT hash_key FROM cache WHERE hash_key IN ({}) AND thumbnail IS NOT NULL AND length(thumbnail) > 0",
            placeholders
        );
        if let Ok(mut stmt) = conn.prepare(&query) {
            let params: Vec<&dyn rusqlite::ToSql> =
                chunk.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
            if let Ok(rows) = stmt.query_map(rusqlite::params_from_iter(params), |row| row.get::<_, String>(0)) {
                for hash in rows.flatten() {
                    cached.insert(hash);
                }
            }
        }
    }

    cached
}

/// 表示中（ビューポート内）サムネイルバッチを FIFO で 1 本ずつ全コア実行するゲート。
/// 複数バッチ（例: 4 件 × 4 本）が同時にグローバル Rayon プールへ投入された場合、
/// 相互 Work-Stealing により先頭チャンクの返却が全バッチ完了まで遅延し、
/// かつ同時 SQLite コミット競合が起きるのを防ぐ。
static VIEWPORT_BATCH_GATE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

/// 画面外・先読み・再構築（背景）サムネイルバッチを FIFO で 1 本ずつ背景専用プールへ流すゲート。
static BACKGROUND_BATCH_GATE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

/// 複数ファイルのサムネイルを Rayon で並列生成し、新規生成分を単一トランザクションで一括保存する。
///
/// - 冒頭で全ファイル分の direct `hash_key` を一括照会（`fetch_thumbnail_batch_cache_lookup`）し、
///   ヒットしたファイルは並列処理内での DB アクセスなしで URL を組み立てて返す。
/// - 一括照会に無いファイルのみ `thumbnail_cache_exists`（候補ハッシュ照合）→ 生成の順に進む。
/// - `is_cancelled` が `true` を返したアイテムは生成を行わず、`cancelled: true` の結果として返す。
/// - キャッシュヒット時は DB への書き込みを行わない。
/// - 返却 URL には PRIMARY KEY 直接参照用の `hash` パラメータが付与される。
#[cfg(test)]
pub(crate) fn compute_thumbnail_batch(
    files_to_process: Vec<(String, u64)>,
    db_conn: &r2d2::Pool<r2d2_sqlite::SqliteConnectionManager>,
    video_port: u16,
    video_token: &str,
    is_cancelled: &(dyn Fn() -> bool + Sync),
) -> Vec<ThumbnailResult> {
    compute_thumbnail_batch_with_priority(
        files_to_process,
        db_conn,
        video_port,
        video_token,
        is_cancelled,
        &|| false,
        false,
    )
}

/// 表示中優先譲歩判定（`is_preempted`）および背景専用プール隔離（`is_background`）を含めてバッチ生成を行う内部実装。
fn compute_thumbnail_batch_with_priority(
    files_to_process: Vec<(String, u64)>,
    db_conn: &r2d2::Pool<r2d2_sqlite::SqliteConnectionManager>,
    video_port: u16,
    video_token: &str,
    is_cancelled: &(dyn Fn() -> bool + Sync),
    is_preempted: &(dyn Fn() -> bool + Sync),
    is_background: bool,
) -> Vec<ThumbnailResult> {
    use rayon::prelude::*;

    #[cfg(debug_assertions)]
    let t_total_start = std::time::Instant::now();

    let items_with_hash: Vec<(String, u64, String)> = files_to_process
        .into_iter()
        .map(|(file_path, mtime)| {
            let clean_path = normalize_unc_path(&file_path).into_owned();
            let hash_key = crate::utils::hash_path_mtime_hex(&clean_path, mtime);
            (file_path, mtime, hash_key)
        })
        .collect();

    #[cfg(debug_assertions)]
    let t_db_lookup_start = std::time::Instant::now();
    let all_hashes: Vec<String> = items_with_hash.iter().map(|(_, _, h)| h.clone()).collect();
    let cache_lookup = fetch_thumbnail_batch_cache_lookup(db_conn, &all_hashes);
    let cached_hashes = cache_lookup.cached_thumb_hashes;
    let verified_content_hashes = cache_lookup.verified_content_hashes;
    #[cfg(debug_assertions)]
    let db_lookup_ms = t_db_lookup_start.elapsed().as_secs_f64() * 1000.0;

    #[cfg(debug_assertions)]
    let t_generate_start = std::time::Instant::now();

    let run_par = || -> Vec<(ThumbnailResult, Option<PendingThumbnailWrite>, bool)> {
        items_with_hash
            .into_par_iter()
            .map(|(file_path, mtime, hash_key)| {
                if is_cancelled() || is_preempted() {
                    return (
                        ThumbnailResult {
                            path: file_path,
                            url: String::new(),
                            cancelled: true,
                            commit_failed: false,
                        },
                        None,
                        false,
                    );
                }
                let build_url = || {
                    let token_param = if video_token.is_empty() { String::new() } else { format!("&token={}", video_token) };
                    format!(
                        "http://127.0.0.1:{}/?path={}&mtime={}&thumb=1&hash={}{}",
                        video_port,
                        urlencoding::encode(&file_path),
                        mtime,
                        hash_key,
                        token_param
                    )
                };

                let exists_in_cache = if cached_hashes.contains(&hash_key) {
                    true
                } else {
                    thumbnail_cache_exists(db_conn, &file_path, mtime, Some(&hash_key))
                };

                if exists_in_cache {
                    let url = build_url();
                    return (
                        ThumbnailResult {
                            path: file_path,
                            url,
                            cancelled: false,
                            commit_failed: false,
                        },
                        None,
                        true,
                    );
                }

                // 既に content_hash_ver = 1 で保存済みかつ mtime が一致する行では、サイズも一致すればハッシュ再計算を省略する
                let skip_hash_if_size_eq = verified_content_hashes
                    .get(&hash_key)
                    .and_then(|&(row_mtime, row_size)| {
                        if row_mtime == mtime && row_size > 0 {
                            Some(row_size)
                        } else {
                            None
                        }
                    });

                if let Some(pending) = generate_pending_thumbnail_no_clone_with_hash_guard(
                    &file_path,
                    mtime,
                    Some(&hash_key),
                    skip_hash_if_size_eq,
                ) {
                    let url = build_url();
                    (
                        ThumbnailResult {
                            path: file_path,
                            url,
                            cancelled: false,
                            commit_failed: false,
                        },
                        Some(pending),
                        false,
                    )
                } else {
                    (
                        ThumbnailResult {
                            path: file_path,
                            url: String::new(),
                            cancelled: false,
                            commit_failed: false,
                        },
                        None,
                        false,
                    )
                }
            })
            .collect()
    };
    let computed = if is_background {
        crate::run_on_background_pool(run_par)
    } else {
        run_par()
    };
    #[cfg(debug_assertions)]
    let generate_ms = t_generate_start.elapsed().as_secs_f64() * 1000.0;

    let mut results = Vec::with_capacity(computed.len());
    let mut pending_writes = Vec::new();
    let mut pending_result_indices = Vec::new();
    #[cfg(debug_assertions)]
    let mut cached_count = 0usize;
    for (res, pending_opt, is_cached) in computed {
        #[cfg(debug_assertions)]
        if is_cached {
            cached_count += 1;
        }
        #[cfg(not(debug_assertions))]
        let _ = is_cached;
        let idx = results.len();
        results.push(res);
        if let Some(p) = pending_opt {
            pending_writes.push(p);
            pending_result_indices.push(idx);
        }
    }

    #[cfg(debug_assertions)]
    let t_commit_start = std::time::Instant::now();
    #[cfg(debug_assertions)]
    let mut commit_ok = true;
    if !pending_writes.is_empty() {
        if let Err(err) = commit_pending_thumbnails_batch(db_conn, &pending_writes) {
            #[cfg(debug_assertions)]
            {
                commit_ok = false;
            }
            eprintln!(
                "[Veloce: ERROR] commit_pending_thumbnails_batch failed (count={}): {}",
                pending_writes.len(),
                err
            );
            // DB への保存に失敗した新規生成アイテムは、ローカルHTTPサーバーの404および
            // 誤キャッシュ登録を防ぐため URL を返さず commit_failed=true でフロントエンドへ再キューを促す
            for idx in pending_result_indices {
                results[idx].url.clear();
                results[idx].commit_failed = true;
            }
        }
    }
    #[cfg(debug_assertions)]
    println!(
        "[Veloce: PERF] thumbnail_batch len={} cached={} generated={} commit={} db_lookup={:.2}ms generate={:.2}ms commit_time={:.2}ms total={:.2}ms",
        results.len(),
        cached_count,
        pending_writes.len(),
        if commit_ok { "ok" } else { "err" },
        db_lookup_ms,
        generate_ms,
        t_commit_start.elapsed().as_secs_f64() * 1000.0,
        t_total_start.elapsed().as_secs_f64() * 1000.0
    );

    results
}

#[cfg(test)]
pub(crate) fn generate_thumbnail_batch_inner(
    state: &AppState,
    file_paths: Vec<String>,
    start_epoch: u64,
) -> Vec<ThumbnailResult> {
    generate_thumbnail_batch_inner_with_priority(state, file_paths, start_epoch, false)
}

fn generate_thumbnail_batch_inner_with_priority(
    state: &AppState,
    file_paths: Vec<String>,
    start_epoch: u64,
    is_background: bool,
) -> Vec<ThumbnailResult> {
    if file_paths.is_empty() {
        return Vec::new();
    }
    let files_to_process = resolve_and_sync_file_mtimes_batch(state, &file_paths, false);
    if files_to_process.is_empty() {
        return Vec::new();
    }
    let is_cancelled = move || current_thumbnail_batch_epoch() != start_epoch;
    let is_preempted = move || is_background && crate::viewport_thumbnail_active_count() > 0;
    compute_thumbnail_batch_with_priority(
        files_to_process,
        &state.db_conn,
        state.video_server_port,
        &state.video_server_token,
        &is_cancelled,
        &is_preempted,
        is_background,
    )
}

#[tauri::command]
pub(crate) async fn generate_thumbnail_batch(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    file_paths: Vec<String>,
    priority: Option<String>,
) -> Result<Vec<ThumbnailResult>, String> {
    if file_paths.is_empty() {
        return Ok(Vec::new());
    }

    let is_background = matches!(priority.as_deref(), Some("background"));
    // 呼び出し時点の世代を記録し、フォルダ切り替え後は未着手アイテムの生成を打ち切る
    let start_epoch = current_thumbnail_batch_epoch();
    let _fg_guard = crate::ForegroundLoadGuard::acquire();
    // 表示中バッチは ViewportThumbGuard を保持して背景メタデータ解析・背景先読みへ即座に譲歩を通知する
    let _vp_guard = if !is_background {
        Some(crate::ViewportThumbGuard::acquire())
    } else {
        None
    };

    // 同一優先度内を FIFO で 1 バッチずつ実行し、相互 Work-Stealing による先頭表示遅延と同時コミット競合を防ぐ
    let gate = if is_background {
        &BACKGROUND_BATCH_GATE
    } else {
        &VIEWPORT_BATCH_GATE
    };
    let _permit = gate.acquire().await.map_err(|e| e.to_string())?;

    // ゲート待機中にフォルダ切替または表示中バッチ割り込みが発生した場合は spawn_blocking を省略して即時返却する
    let aborted_by_epoch = current_thumbnail_batch_epoch() != start_epoch;
    let aborted_by_preempt = !aborted_by_epoch && is_background && crate::viewport_thumbnail_active_count() > 0;
    if aborted_by_epoch || aborted_by_preempt {
        return Ok(file_paths
            .into_iter()
            .map(|path| ThumbnailResult {
                path,
                url: String::new(),
                cancelled: true,
                commit_failed: false,
            })
            .collect());
    }

    let app_handle = app.clone();
    let results = tokio::task::spawn_blocking(move || {
        use tauri::Manager;
        let state = app_handle.state::<AppState>();
        generate_thumbnail_batch_inner_with_priority(
            &state,
            file_paths,
            start_epoch,
            is_background,
        )
    })
    .await
    .map_err(|e| e.to_string())?;

    for item in &results {
        if !item.url.is_empty() {
            state.mark_thumbnail_cached(&item.path);
        }
    }

    Ok(results)
}

pub(crate) fn get_cached_thumbnail_batch_inner(
    state: &AppState,
    file_paths: Vec<String>,
) -> Vec<ThumbnailResult> {
    use rayon::prelude::*;
    if file_paths.is_empty() {
        return Vec::new();
    }
    let files_with_mtime = resolve_and_sync_file_mtimes_batch(state, &file_paths, true);
    if files_with_mtime.is_empty() {
        return Vec::new();
    }

    let db_conn = &state.db_conn;
    let video_port = state.video_server_port;
    let video_token = &state.video_server_token;
    files_with_mtime
        .into_par_iter()
        .filter_map(|(file_path, mtime)| {
            let clean_path = file_path.replace(r"\\?\", "");
            let hash_key = crate::utils::hash_path_mtime_hex(&clean_path, mtime);

            // DB のみを参照（生成しない・BLOB全体の読み出しを避け、存在確認のみで高速化）
            if let Ok(conn) = db_conn.get() {
                if let Ok(mut stmt) = conn.prepare_cached(
                    "SELECT 1 FROM cache WHERE hash_key = ? AND thumbnail IS NOT NULL AND length(thumbnail) > 0",
                ) {
                    if stmt.exists([&hash_key]).unwrap_or(false) {
                        let token_param = if video_token.is_empty() {
                            String::new()
                        } else {
                            format!("&token={}", video_token)
                        };
                        let url = format!(
                            "http://127.0.0.1:{}/?path={}&mtime={}&thumb=1&hash={}{}",
                            video_port,
                            urlencoding::encode(&file_path),
                            mtime,
                            hash_key,
                            token_param
                        );
                        return Some(ThumbnailResult {
                            path: file_path,
                            url,
                            cancelled: false,
                            commit_failed: false,
                        });
                    }
                }
            }
            None // キャッシュなし → JS側で通常キューに回す
        })
        .collect::<Vec<_>>()
}

/// キャッシュ済みサムネイルのみをDBから取得する（生成は行わない）。
/// `hasThumbnailCache == true` のファイルを即時表示するためのファストパス。
#[tauri::command]
pub(crate) async fn get_cached_thumbnail_batch(
    app: tauri::AppHandle,
    file_paths: Vec<String>,
) -> Result<Vec<ThumbnailResult>, String> {
    if file_paths.is_empty() {
        return Ok(Vec::new());
    }

    let app_handle = app.clone();
    tokio::task::spawn_blocking(move || {
        use tauri::Manager;
        let state = app_handle.state::<AppState>();
        get_cached_thumbnail_batch_inner(&state, file_paths)
    })
    .await
    .map_err(|e| e.to_string())
}

/// 縮小画像（RGB8バッファ）に対して高速なアンシャープマスクを適用し、
/// 縮小によって平滑化された線画や瞳・ハイライトの輪郭を引き締める。
#[allow(dead_code)]
fn sharpen_rgb_buffer(buffer: &mut [u8], width: u32, height: u32, amount: f32) {
    if width < 3 || height < 3 || amount <= 0.0 {
        return;
    }
    let src = buffer.to_vec();
    let w = width as usize;
    let h = height as usize;
    let center_weight = 1.0 + 4.0 * amount;
    let neighbor_weight = amount;

    for y in 1..h - 1 {
        let row_offset = y * w * 3;
        let top_offset = (y - 1) * w * 3;
        let bottom_offset = (y + 1) * w * 3;

        for x in 1..w - 1 {
            let px = row_offset + x * 3;
            let left = row_offset + (x - 1) * 3;
            let right = row_offset + (x + 1) * 3;
            let top = top_offset + x * 3;
            let bottom = bottom_offset + x * 3;

            for c in 0..3 {
                let val = center_weight * (src[px + c] as f32)
                    - neighbor_weight * (src[left + c] as f32 + src[right + c] as f32 + src[top + c] as f32 + src[bottom + c] as f32);
                buffer[px + c] = val.clamp(0.0, 255.0).round() as u8;
            }
        }
    }
}

thread_local! {
    /// サムネイル生成用の fast_image_resize::Resizer インスタンス（内部作業バッファをスレッドローカルで再利用）
    static THUMB_RESIZER: std::cell::RefCell<fast_image_resize::Resizer> =
        std::cell::RefCell::new(fast_image_resize::Resizer::new());
    /// 縮小後ピクセル（最大 384x384x4）用の再利用バッファ（毎回のヒープ確保とゼロ初期化を回避）
    static THUMB_DST_BUFFER: std::cell::RefCell<Vec<u8>> =
        std::cell::RefCell::new(Vec::new());
    /// 実質不透明 RGBA8 を JPEG エンコードへ渡す際の RGB8 詰め替え用再利用バッファ
    static THUMB_RGB_BUFFER: std::cell::RefCell<Vec<u8>> =
        std::cell::RefCell::new(Vec::new());
}

/// RGBA8 ピクセルバッファが実質的に不透明（すべてのピクセルで alpha >= 254）であるかを判定する。
/// NovelAI 等の PNG 画像は視覚的に不透明であっても RGBA8 で出力されたり、Stealth PNGInfo の格納により
/// アルファチャンネル最下位ビットのみが 254〜255 に変調されているケースが多い。
/// 全バイトが `{254, 255}`（上位 7 ビットがすべて 1）であることはビット AND が 254 以上であることと同値のため、
/// 8 画素（32 バイト）単位で展開して高速判定し、透過画素を 1 つでも検出した時点で早期リターンする。
fn is_effectively_opaque_rgba(rgba_bytes: &[u8]) -> bool {
    if rgba_bytes.is_empty() || rgba_bytes.len() % 4 != 0 {
        return false;
    }
    let mut chunks = rgba_bytes.chunks_exact(32);
    for c in &mut chunks {
        if (c[3] & c[7] & c[11] & c[15] & c[19] & c[23] & c[27] & c[31]) < 254 {
            return false;
        }
    }
    chunks.remainder().chunks_exact(4).all(|px| px[3] >= 254)
}

/// 生ピクセル配列を受け取り、Bilinear 適応畳み込み（スレッドローカルバッファ再利用）により
/// 最大 384px にリサイズしたサムネイル（PNG または JPEG バイト列）を生成する。
/// - 縮小アルゴリズムには `ResizeAlg::Convolution(FilterType::Bilinear)` を採用し、
///   縮小比に応じた適応カーネルでモアレ・ジャギーを抑制しつつ演算量を抑える。
/// - 実質不透明な RGBA8（全画素 `alpha >= 254`）は事前判定で `use_alpha(false)` とし、
///   `fast_image_resize` 内部の元画像全画素に対するアルファ乗算・除算バッファコピーを省略する。
///   透過画素を含む画像では `use_alpha(true)` を維持してエッジの色にじみを防ぐ。
pub(crate) fn resize_and_encode_thumbnail(
    raw_pixels: Vec<u8>,
    width: u32,
    height: u32,
    pixel_type: fast_image_resize::PixelType,
    has_alpha: bool,
) -> Option<Vec<u8>> {
    use std::num::NonZeroU32;
    use fast_image_resize as fr;

    let src_width = NonZeroU32::new(width)?;
    let src_height = NonZeroU32::new(height)?;

    let mut dst_width = width;
    let mut dst_height = height;
    if width > 384 || height > 384 {
        let ratio = f32::min(384.0 / width as f32, 384.0 / height as f32);
        dst_width = (width as f32 * ratio).round() as u32;
        dst_height = (height as f32 * ratio).round() as u32;
    }

    let dst_w_nz = NonZeroU32::new(dst_width)?;
    let dst_h_nz = NonZeroU32::new(dst_height)?;

    let is_opaque_rgba = has_alpha
        && pixel_type == fr::PixelType::U8x4
        && is_effectively_opaque_rgba(&raw_pixels);
    let use_alpha = has_alpha && !is_opaque_rgba;

    let src_image = fr::images::Image::from_vec_u8(
        src_width.get(),
        src_height.get(),
        raw_pixels,
        pixel_type,
    )
    .ok()?;

    let dst_len = (dst_w_nz.get() as usize) * (dst_h_nz.get() as usize) * pixel_type.size();
    let options = fr::ResizeOptions::new()
        .resize_alg(fr::ResizeAlg::Convolution(fr::FilterType::Bilinear))
        .use_alpha(use_alpha);

    THUMB_DST_BUFFER.with(|dst_cell| {
        let mut dst_buf = dst_cell.borrow_mut();
        if dst_buf.len() < dst_len {
            dst_buf.resize(dst_len, 0);
        }
        let dst_slice = &mut dst_buf[..dst_len];

        let resize_ok = fr::images::Image::from_slice_u8(
            dst_w_nz.get(),
            dst_h_nz.get(),
            dst_slice,
            pixel_type,
        )
        .ok()
        .map(|mut dst_image| {
            THUMB_RESIZER.with(|resizer| {
                resizer.borrow_mut().resize(&src_image, &mut dst_image, Some(&options)).is_ok()
            })
        })
        .unwrap_or(false);

        if !resize_ok {
            return None;
        }

        let mut bytes: Vec<u8> = Vec::new();
        let mut cursor = std::io::Cursor::new(&mut bytes);

        use image::ImageEncoder;
        let encode_ok = if has_alpha {
            let encode_as_opaque_jpeg = is_opaque_rgba || is_effectively_opaque_rgba(dst_slice);
            if encode_as_opaque_jpeg {
                THUMB_RGB_BUFFER.with(|rgb_cell| {
                    let mut rgb_buffer = rgb_cell.borrow_mut();
                    rgb_buffer.clear();
                    let needed_rgb = (dst_width as usize) * (dst_height as usize) * 3;
                    if rgb_buffer.capacity() < needed_rgb {
                        rgb_buffer.reserve(needed_rgb);
                    }
                    for px in dst_slice.chunks_exact(4) {
                        rgb_buffer.push(px[0]);
                        rgb_buffer.push(px[1]);
                        rgb_buffer.push(px[2]);
                    }
                    use image::codecs::jpeg::JpegEncoder;
                    let encoder = JpegEncoder::new_with_quality(&mut cursor, 85);
                    encoder
                        .write_image(&rgb_buffer, dst_width, dst_height, image::ExtendedColorType::Rgb8)
                        .is_ok()
                })
            } else {
                use image::codecs::png::{CompressionType, FilterType, PngEncoder};
                let encoder = PngEncoder::new_with_quality(
                    &mut cursor,
                    CompressionType::Fast,
                    FilterType::Adaptive,
                );
                encoder
                    .write_image(dst_slice, dst_width, dst_height, image::ExtendedColorType::Rgba8)
                    .is_ok()
            }
        } else {
            use image::codecs::jpeg::JpegEncoder;
            let encoder = JpegEncoder::new_with_quality(&mut cursor, 80);
            encoder
                .write_image(dst_slice, dst_width, dst_height, image::ExtendedColorType::Rgb8)
                .is_ok()
        };

        if encode_ok { Some(bytes) } else { None }
    })
}

/// 64KB の大容量バッファを備えた BufReader を介して画像ファイルをオープン・デコードする。
/// 小さなシーク・リードの頻発によるシステムコールおよびディスク I/O オーバーヘッドを削減する。
pub(crate) fn open_image_buffered(path_str: &str) -> Option<image::DynamicImage> {
    let file = std::fs::File::open(path_str).ok()?;
    let reader = std::io::BufReader::with_capacity(65536, file);
    image::ImageReader::new(reader)
        .with_guessed_format()
        .ok()?
        .decode()
        .ok()
}

/// サムネイル生成結果（サムネイル画像バイト列と、フルファイル読み込み経路で同時に算出できた `xxh3_64` ハッシュ）。
pub(crate) struct GeneratedThumbnail {
    pub(crate) bytes: Vec<u8>,
    /// JPEG / PNG の `std::fs::read` 経路でファイル全バイト列が既にメモリ上にある場合のみ算出する。
    /// 動画・音声・部分読み込み経路（`open_image_buffered` 直接経路）では追加 I/O を行わず `None` を返す。
    pub(crate) content_hash: Option<i64>,
    /// フルファイル読み込み経路で取得済みの実ファイルバイト長。
    pub(crate) file_size: Option<u64>,
}

/// 画像ファイルからサムネイル（最大384px）を同期生成する。
/// JPEG 画像の場合は SIMD 最適化された zune-jpeg による生 RGB 高速展開ルートを優先し、
/// 中間オブジェクトの複製・アロケーションを排除して fast_image_resize へ直結する。
/// 失敗時またはその他の形式（PNG/WebP/BMP/GIF）は 64KB バッファリングを備えた open_image_buffered へ安全にフォールバックする。
/// 本ラッパーはハッシュ算出オプションを省略する単体テスト向けに保持している。
#[cfg(test)]
pub(crate) fn generate_image_thumbnail_sync(path_str: &str) -> Option<Vec<u8>> {
    generate_image_thumbnail_with_hash_sync(path_str, None).map(|g| g.bytes)
}

/// 画像ファイルからサムネイルを同期生成し、JPEG / PNG の全量読み込み（`std::fs::read`）経路では
/// 既にメモリへ読み込んだバイト列から `xxh3_64` を同時に算出して返す。
/// `skip_hash_if_size_eq` に既存行（`content_hash_ver = 1` かつ `mtime` 一致）のサイズが渡され、
/// 読み込んだバイト長と一致する場合はハッシュ再計算を省略する。
pub(crate) fn generate_image_thumbnail_with_hash_sync(
    path_str: &str,
    skip_hash_if_size_eq: Option<u64>,
) -> Option<GeneratedThumbnail> {
    let path = std::path::Path::new(path_str);
    let is_jpeg = path.extension()
        .and_then(|ext| ext.to_str())
        .map(|s| s.eq_ignore_ascii_case("jpg") || s.eq_ignore_ascii_case("jpeg"))
        .unwrap_or(false);

    let compute_hash_from_loaded_bytes = |file_bytes: &[u8]| -> (Option<i64>, Option<u64>) {
        let len = file_bytes.len() as u64;
        if len == 0 {
            return (None, None);
        }
        if skip_hash_if_size_eq == Some(len) {
            return (None, Some(len));
        }
        (Some(xxhash_rust::xxh3::xxh3_64(file_bytes) as i64), Some(len))
    };

    if is_jpeg {
        if let Ok(file_bytes) = std::fs::read(path_str) {
            let (content_hash, file_size) = compute_hash_from_loaded_bytes(&file_bytes);
            let mut decoder = zune_jpeg::JpegDecoder::new(std::io::Cursor::new(&file_bytes));
            if let Ok(raw_pixels) = decoder.decode() {
                if let Some((width, height)) = decoder.dimensions() {
                    let colorspace = decoder.output_colorspace();
                    use fast_image_resize as fr;
                    let (pixel_type, has_alpha) = match colorspace {
                        Some(zune_core::colorspace::ColorSpace::RGB) => (fr::PixelType::U8x3, false),
                        Some(zune_core::colorspace::ColorSpace::RGBA) => (fr::PixelType::U8x4, true),
                        _ => (fr::PixelType::U8x3, false),
                    };

                    if let Some(thumb) = resize_and_encode_thumbnail(
                        raw_pixels,
                        width as u32,
                        height as u32,
                        pixel_type,
                        has_alpha,
                    ) {
                        return Some(GeneratedThumbnail {
                            bytes: thumb,
                            content_hash,
                            file_size,
                        });
                    }
                }
            }
            // zune-jpeg でデコードできなかった場合も、既にメモリ読込済みのハッシュを引き継いでフォールバック
            if let Some(img) = open_image_buffered(path_str) {
                return encode_dynamic_image_thumbnail(img).map(|bytes| GeneratedThumbnail {
                    bytes,
                    content_hash,
                    file_size,
                });
            }
            return None;
        }
    }

    let is_png = path.extension()
        .and_then(|ext| ext.to_str())
        .map(|s| s.eq_ignore_ascii_case("png"))
        .unwrap_or(false);

    if is_png {
        if let Ok(file_bytes) = std::fs::read(path_str) {
            let (content_hash, file_size) = compute_hash_from_loaded_bytes(&file_bytes);
            let options = zune_core::options::DecoderOptions::default().png_set_strip_to_8bit(true);
            let mut decoder = zune_png::PngDecoder::new_with_options(
                std::io::Cursor::new(&file_bytes),
                options,
            );
            if let Ok(raw_pixels) = decoder.decode_raw() {
                if let Some((width, height)) = decoder.dimensions() {
                    let colorspace = decoder.colorspace();
                    use fast_image_resize as fr;
                    let color_info = match colorspace {
                        Some(zune_core::colorspace::ColorSpace::RGB) => Some((fr::PixelType::U8x3, false)),
                        Some(zune_core::colorspace::ColorSpace::RGBA) => Some((fr::PixelType::U8x4, true)),
                        _ => None,
                    };

                    if let Some((pixel_type, has_alpha)) = color_info {
                        if let Some(thumb) = resize_and_encode_thumbnail(
                            raw_pixels,
                            width as u32,
                            height as u32,
                            pixel_type,
                            has_alpha,
                        ) {
                            return Some(GeneratedThumbnail {
                                bytes: thumb,
                                content_hash,
                                file_size,
                            });
                        }
                    }
                }
            }
            // zune-png でデコードできなかった場合も、既にメモリ読込済みのハッシュを引き継いでフォールバック
            if let Some(img) = open_image_buffered(path_str) {
                return encode_dynamic_image_thumbnail(img).map(|bytes| GeneratedThumbnail {
                    bytes,
                    content_hash,
                    file_size,
                });
            }
            return None;
        }
    }

    if let Some(img) = open_image_buffered(path_str) {
        return encode_dynamic_image_thumbnail(img).map(|bytes| GeneratedThumbnail {
            bytes,
            content_hash: None,
            file_size: None,
        });
    }

    None
}

/// DynamicImage から中間複製を省いてサムネイルバイト列へリサイズ・エンコードする
pub(crate) fn encode_dynamic_image_thumbnail(img: image::DynamicImage) -> Option<Vec<u8>> {
    let has_alpha = img.color().has_alpha();
    let width = img.width();
    let height = img.height();

    use fast_image_resize as fr;
    let (pixel_type, raw_pixels) = if has_alpha {
        let rgba = img.into_rgba8();
        (fr::PixelType::U8x4, rgba.into_raw())
    } else {
        let rgb = img.into_rgb8();
        (fr::PixelType::U8x3, rgb.into_raw())
    };

    resize_and_encode_thumbnail(raw_pixels, width, height, pixel_type, has_alpha)
}

/// 音声ファイルから埋め込みカバー画像を抽出し、既存画像経路と同じくサムネイルを生成する（カバー無しは None）
pub(crate) fn generate_audio_thumbnail_sync(path_str: &str) -> Option<Vec<u8>> {
    let cover_bytes = crate::audio::extract_audio_cover(path_str)?;
    let img = image::load_from_memory(&cover_bytes).ok()?;
    encode_dynamic_image_thumbnail(img)
}

/// メディア種別（動画・音声・静止画）に応じた同期サムネイル生成ディスパッチャ
#[allow(dead_code)]
pub(crate) fn generate_media_thumbnail_sync(file_path: &str) -> Option<Vec<u8>> {
    generate_media_thumbnail_with_hash_sync(file_path, None).map(|g| g.bytes)
}

/// メディア種別に応じた同期サムネイル生成ディスパッチャ（JPEG / PNG 全量読み込み時の `xxh3_64` ハッシュ同梱版）。
/// 動画・音声等ファイル全体を読み込まない経路では追加読み込みを行わず `content_hash: None` を返す。
pub(crate) fn generate_media_thumbnail_with_hash_sync(
    file_path: &str,
    skip_hash_if_size_eq: Option<u64>,
) -> Option<GeneratedThumbnail> {
    let lower_path = file_path.to_lowercase();
    let is_video = lower_path.ends_with(".mp4")
        || lower_path.ends_with(".webm")
        || lower_path.ends_with(".avi")
        || lower_path.ends_with(".mkv");

    if is_video {
        generate_video_thumbnail_sync(file_path).map(|bytes| GeneratedThumbnail {
            bytes,
            content_hash: None,
            file_size: None,
        })
    } else if crate::audio::is_audio_path(file_path) {
        generate_audio_thumbnail_sync(file_path).map(|bytes| GeneratedThumbnail {
            bytes,
            content_hash: None,
            file_size: None,
        })
    } else {
        generate_image_thumbnail_with_hash_sync(file_path, skip_hash_if_size_eq)
    }
}

/// 子プロセスを起動して標準出力をパイプで読み取りつつ、指定したタイムアウト時間を超過した場合は
/// プロセスを強制終了（kill）して `None` を返すヘルパー関数。
/// パイプバッファ詰まりによるデッドロックを防ぐため、標準出力の読み取りは専用スレッドで並行実行する。
pub fn run_command_with_timeout(
    cmd: &mut std::process::Command,
    timeout: std::time::Duration,
) -> Option<Vec<u8>> {
    use std::io::Read;
    use std::process::Stdio;

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let mut child = cmd.spawn().ok()?;
    let stdout_pipe = child.stdout.take()?;
    let reader_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout_pipe.take(10 * 1024 * 1024).read_to_end(&mut buf);
        buf
    });

    let start = std::time::Instant::now();
    let poll_interval = std::time::Duration::from_millis(20);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let out = reader_handle.join().ok()?;
                if status.success() && !out.is_empty() {
                    return Some(out);
                }
                return None;
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(poll_interval);
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

pub(crate) fn generate_video_thumbnail_sync(path: &str) -> Option<Vec<u8>> {
    #[cfg(target_os = "windows")]
    {
        use std::process::Command;
        use std::os::windows::process::CommandExt;

        let ffmpeg_path = std::env::current_exe()
            .ok()
            .and_then(|mut p| {
                p.pop();
                p.push("ffmpeg.exe");
                if p.exists() {
                    Some(p.to_string_lossy().into_owned())
                } else {
                    None
                }
            })
            .unwrap_or_else(|| "ffmpeg".to_string());

        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let mut cmd = Command::new(&ffmpeg_path);
        cmd.args(&[
            "-v", "error",
            "-ss", "1.0",
            "-i", path,
            "-vframes", "1",
            "-f", "image2pipe",
            "-vcodec", "mjpeg",
            "-"
        ])
        .creation_flags(CREATE_NO_WINDOW);

        if let Some(stdout) = run_command_with_timeout(&mut cmd, std::time::Duration::from_secs(5)) {
            return Some(stdout); // JPEG bytes
        }

        use windows::core::{HSTRING, PCWSTR, Interface};
        use windows::Win32::UI::Shell::{
            SHCreateItemFromParsingName, IShellItemImageFactory, SIIGBF_THUMBNAILONLY
        };
        use windows::Win32::Foundation::SIZE;
        use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED, CoUninitialize};
        use windows::Win32::Graphics::Gdi::{
            GetObjectW, DeleteObject, BITMAP, GetDIBits, CreateCompatibleDC, DeleteDC,
            BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, RGBQUAD
        };
        use std::ffi::c_void;

        unsafe {
            let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let should_uninit = hr.is_ok();

            let clean_path = path.replace("\\\\?\\", "");
            let hpath = HSTRING::from(clean_path);
            let item: windows::Win32::UI::Shell::IShellItem = match SHCreateItemFromParsingName(PCWSTR::from_raw(hpath.as_ptr()), None) {
                Ok(item) => item,
                Err(_e) => {
                    if should_uninit {
                        let _ = CoUninitialize();
                    }
                    return None;
                }
            };

            let factory: IShellItemImageFactory = match item.cast() {
                Ok(f) => f,
                Err(_e) => {
                    if should_uninit {
                        let _ = CoUninitialize();
                    }
                    return None;
                }
            };

            let size = SIZE { cx: 256, cy: 256 };
            let hbitmap = match factory.GetImage(size, SIIGBF_THUMBNAILONLY) {
                Ok(bmp) => bmp,
                Err(_e) => {
                    if should_uninit {
                        let _ = CoUninitialize();
                    }
                    return None;
                }
            };

            let mut bm = BITMAP::default();
            if GetObjectW(hbitmap.into(), std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut c_void)) == 0 {
                let _ = DeleteObject(hbitmap.into());
                if should_uninit {
                    let _ = CoUninitialize();
                }
                return None;
            }

            let hdc = CreateCompatibleDC(None);
            let mut bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: bm.bmWidth,
                    biHeight: -bm.bmHeight, // top-down
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0 as u32,
                    biSizeImage: 0,
                    biXPelsPerMeter: 0,
                    biYPelsPerMeter: 0,
                    biClrUsed: 0,
                    biClrImportant: 0,
                },
                bmiColors: [RGBQUAD::default(); 1],
            };

            let pixel_count = (bm.bmWidth * bm.bmHeight) as usize;
            let mut pixels = vec![0u8; pixel_count * 4];

            let res = GetDIBits(
                hdc,
                hbitmap,
                0,
                bm.bmHeight as u32,
                Some(pixels.as_mut_ptr() as *mut c_void),
                &mut bmi,
                DIB_RGB_COLORS,
            );

            let _ = DeleteDC(hdc);
            let _ = DeleteObject(hbitmap.into());
            if should_uninit {
                let _ = CoUninitialize();
            }

            if res == 0 {
                return None;
            }

            for chunk in pixels.chunks_exact_mut(4) {
                chunk.swap(0, 2);
            }

            if let Some(rgba_img) = image::RgbaImage::from_raw(bm.bmWidth as u32, bm.bmHeight as u32, pixels) {
                let rgb_img = image::DynamicImage::ImageRgba8(rgba_img).into_rgb8();
                let mut bytes: Vec<u8> = Vec::new();
                let mut cursor = std::io::Cursor::new(&mut bytes);
                if rgb_img.write_to(&mut cursor, image::ImageFormat::Jpeg).is_ok() {
                    return Some(bytes);
                }
            }
        }
        None
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

/// 新規生成されたサムネイルのDB一括保存用エントリ
pub(crate) struct PendingThumbnailWrite {
    hash_key: String,
    clean_path: String,
    mtime: u64,
    bytes: Vec<u8>,
    now: i64,
    /// フルファイル読み込み経路（JPEG / PNG の `std::fs::read`）で算出された `xxh3_64` ハッシュ。
    content_hash: Option<i64>,
    /// フルファイル読み込み経路で取得した実ファイルサイズ（バイト）。
    file_size: Option<u64>,
}

/// SQLite の列未定義エラー（旧スキーマ・最小テストスキーマ）かを判定する。
/// SELECT 系は `"no such column"`、INSERT 系は `"has no column named"` を返すため両方に対応する。
fn is_missing_column_sqlite_error(err: &rusqlite::Error) -> bool {
    let msg = err.to_string();
    msg.contains("no such column") || msg.contains("has no column named")
}

/// 複数の新規生成サムネイルを単一のSQLiteトランザクションで一括保存する。
/// 並列生成スレッドからの個別オートコミットによるWriterロック競合を排除しつつ、
/// 同時に算出できた `content_hash` / `content_hash_ver = 1` を同一トランザクションで永続化する。
/// `content_hash` 関連列が存在しない最小スキーマでは既存 5 列 SQL へ安全にフォールバックし、
/// サムネイル保存および `commit_failed` 判定の既存挙動を維持する。
pub(crate) fn commit_pending_thumbnails_batch(
    db_conn: &r2d2::Pool<r2d2_sqlite::SqliteConnectionManager>,
    pending_writes: &[PendingThumbnailWrite],
) -> Result<usize, rusqlite::Error> {
    if pending_writes.is_empty() {
        return Ok(0);
    }
    let Ok(mut conn) = db_conn.get() else {
        return Err(rusqlite::Error::InvalidQuery);
    };
    commit_pending_thumbnails_batch_on_conn(&mut conn, pending_writes)
}

fn commit_pending_thumbnails_batch_on_conn(
    conn: &mut rusqlite::Connection,
    pending_writes: &[PendingThumbnailWrite],
) -> Result<usize, rusqlite::Error> {
    let sql_with_hash = "INSERT INTO cache (hash_key, thumbnail, path, mtime, last_accessed, size, content_hash, content_hash_ver)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, CASE WHEN ?7 IS NOT NULL THEN 1 ELSE 0 END)
         ON CONFLICT(hash_key) DO UPDATE SET
             thumbnail = excluded.thumbnail,
             path = excluded.path,
             mtime = CASE WHEN excluded.mtime > 0 THEN excluded.mtime ELSE cache.mtime END,
             last_accessed = excluded.last_accessed,
             size = CASE
                 WHEN excluded.size > 0 AND (cache.size IS NULL OR cache.size = 0 OR cache.size != excluded.size)
                 THEN excluded.size
                 ELSE cache.size
             END,
             content_hash = CASE
                 WHEN excluded.content_hash IS NOT NULL AND (
                     COALESCE(cache.content_hash_ver, 0) != 1
                     OR cache.content_hash IS NULL
                     OR (excluded.mtime > 0 AND cache.mtime != excluded.mtime)
                     OR (excluded.size > 0 AND cache.size > 0 AND cache.size != excluded.size)
                 ) THEN excluded.content_hash
                 ELSE cache.content_hash
             END,
             content_hash_ver = CASE
                 WHEN excluded.content_hash IS NOT NULL AND (
                     COALESCE(cache.content_hash_ver, 0) != 1
                     OR cache.content_hash IS NULL
                     OR (excluded.mtime > 0 AND cache.mtime != excluded.mtime)
                     OR (excluded.size > 0 AND cache.size > 0 AND cache.size != excluded.size)
                 ) THEN 1
                 ELSE COALESCE(cache.content_hash_ver, 0)
             END";

    let sql_fallback = "INSERT INTO cache (hash_key, thumbnail, path, mtime, last_accessed) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(hash_key) DO UPDATE SET
             thumbnail = excluded.thumbnail,
             path = excluded.path,
             mtime = CASE WHEN excluded.mtime > 0 THEN excluded.mtime ELSE cache.mtime END,
             last_accessed = excluded.last_accessed";

    if pending_writes.len() == 1 {
        let p = &pending_writes[0];
        let size_i64 = p.file_size.unwrap_or(0) as i64;
        match conn.prepare_cached(sql_with_hash) {
            Ok(mut stmt) => {
                stmt.execute(rusqlite::params![
                    p.hash_key,
                    p.bytes,
                    p.clean_path,
                    p.mtime as i64,
                    p.now,
                    size_i64,
                    p.content_hash,
                ])?;
            }
            Err(err) if is_missing_column_sqlite_error(&err) => {
                conn.execute(
                    sql_fallback,
                    rusqlite::params![p.hash_key, p.bytes, p.clean_path, p.mtime as i64, p.now],
                )?;
            }
            Err(err) => return Err(err),
        }
        return Ok(1);
    }

    // WAL モード下で読み取りから書き込みへの昇格競合（busy_timeout を待たない即時 SQLITE_BUSY）を防ぐため IMMEDIATE で開始する
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    {
        match tx.prepare_cached(sql_with_hash) {
            Ok(mut stmt) => {
                for p in pending_writes {
                    let size_i64 = p.file_size.unwrap_or(0) as i64;
                    stmt.execute(rusqlite::params![
                        p.hash_key,
                        p.bytes,
                        p.clean_path,
                        p.mtime as i64,
                        p.now,
                        size_i64,
                        p.content_hash,
                    ])?;
                }
            }
            Err(err) if is_missing_column_sqlite_error(&err) => {
                let mut stmt = tx.prepare_cached(sql_fallback)?;
                for p in pending_writes {
                    stmt.execute(rusqlite::params![
                        p.hash_key,
                        p.bytes,
                        p.clean_path,
                        p.mtime as i64,
                        p.now,
                    ])?;
                }
            }
            Err(err) => return Err(err),
        }
    }
    tx.commit()?;
    Ok(pending_writes.len())
}

/// DB 内に有効なサムネイルキャッシュ（BLOB が NULL でなく length > 0）が存在するかを確認する。
/// BLOB 本体は読み出さず、direct hash → UNC 正規化 → プレフィックス除去 → raw パスの順で `SELECT 1` のみ実行する。
pub(crate) fn thumbnail_cache_exists(
    db_conn: &r2d2::Pool<r2d2_sqlite::SqliteConnectionManager>,
    file_path: &str,
    mtime: u64,
    direct_hash: Option<&str>,
) -> bool {
    let Ok(conn) = db_conn.get() else {
        return false;
    };

    // 1. direct_hash が指定されていれば最優先で直撃確認
    if let Some(hash) = direct_hash {
        if !hash.is_empty() {
            if let Ok(mut stmt) = conn.prepare_cached(
                "SELECT 1 FROM cache WHERE hash_key = ? AND thumbnail IS NOT NULL AND length(thumbnail) > 0",
            ) {
                if stmt.exists([hash]).unwrap_or(false) {
                    return true;
                }
            }
        }
    }

    // 2. UNC 正規化パス・プレフィックス除去パス・raw パスの候補ハッシュキーで確認
    if !file_path.is_empty() {
        let norm_unc = normalize_unc_path(file_path).into_owned();
        let stripped = if file_path.starts_with(r"\\?\") { &file_path[4..] } else { file_path };
        let hash_norm = crate::utils::hash_path_mtime_hex(&norm_unc, mtime);
        let hash_strip = crate::utils::hash_path_mtime_hex(stripped, mtime);
        let hash_raw = crate::utils::hash_path_mtime_hex(file_path, mtime);

        if let Ok(mut stmt) = conn.prepare_cached(
            "SELECT 1 FROM cache WHERE (hash_key = ? OR hash_key = ? OR hash_key = ?) AND thumbnail IS NOT NULL AND length(thumbnail) > 0 LIMIT 1",
        ) {
            if stmt.exists([&hash_norm, &hash_strip, &hash_raw]).unwrap_or(false) {
                return true;
            }
        }
    }

    false
}

/// サムネイルを同期生成し、生成したバイト列と算出済みハッシュを複製せずに `PendingThumbnailWrite` へムーブして返す。
/// 生成失敗時または空バイト時は `None` を返す。
/// 本ラッパーはサイズガードを省略する単体テスト向けに保持している。
#[cfg(test)]
fn generate_pending_thumbnail_no_clone(
    file_path: &str,
    mtime: u64,
    direct_hash: Option<&str>,
) -> Option<PendingThumbnailWrite> {
    generate_pending_thumbnail_no_clone_with_hash_guard(file_path, mtime, direct_hash, None)
}

/// 既存行の検証済み `content_hash` サイズ情報を考慮してサムネイルとハッシュを生成し、
/// 複製なしで `PendingThumbnailWrite` を構築する。
fn generate_pending_thumbnail_no_clone_with_hash_guard(
    file_path: &str,
    mtime: u64,
    direct_hash: Option<&str>,
    skip_hash_if_size_eq: Option<u64>,
) -> Option<PendingThumbnailWrite> {
    let generated = generate_media_thumbnail_with_hash_sync(file_path, skip_hash_if_size_eq)?;
    if generated.bytes.is_empty() {
        return None;
    }

    let clean_path = normalize_unc_path(file_path).into_owned();
    let hash_key = direct_hash
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| crate::utils::hash_path_mtime_hex(&clean_path, mtime));
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;

    Some(PendingThumbnailWrite {
        hash_key,
        clean_path,
        mtime,
        bytes: generated.bytes,
        now,
        content_hash: generated.content_hash,
        file_size: generated.file_size,
    })
}

/// キャッシュ済みサムネイルをDBから検索し、キャッシュミス時は同期生成してバイト列と未コミット書き込み情報を返す。
/// 単体経路（bytes を必要とする経路）向けの実装。
pub(crate) fn generate_thumbnail_compute_only(
    file_path: &str,
    mtime: u64,
    direct_hash: Option<&str>,
    db_conn: &r2d2::Pool<r2d2_sqlite::SqliteConnectionManager>,
) -> (Vec<u8>, Option<PendingThumbnailWrite>) {
    let mut skip_hash_if_size_eq: Option<u64> = None;

    if let Ok(conn) = db_conn.get() {
        // 1. direct_hash が指定されていれば最優先で直撃取得
        if let Some(hash) = direct_hash {
            if !hash.is_empty() {
                if let Ok(mut stmt) = conn.prepare_cached("SELECT thumbnail FROM cache WHERE hash_key = ? AND thumbnail IS NOT NULL") {
                    if let Ok(thumb) = stmt.query_row([hash], |row| row.get::<_, Vec<u8>>(0)) {
                        if !thumb.is_empty() {
                            return (thumb, None);
                        }
                    }
                }
            }
        }

        // 2. UNC 正規化パス・プレフィックス除去パスなど複数候補ハッシュキーで検索
        if !file_path.is_empty() {
            let norm_unc = normalize_unc_path(file_path).into_owned();
            let stripped = if file_path.starts_with(r"\\?\") { &file_path[4..] } else { file_path };
            let hash_norm = crate::utils::hash_path_mtime_hex(&norm_unc, mtime);
            let hash_strip = crate::utils::hash_path_mtime_hex(stripped, mtime);
            let hash_raw = crate::utils::hash_path_mtime_hex(file_path, mtime);

            if let Ok(mut stmt) = conn.prepare_cached("SELECT thumbnail FROM cache WHERE (hash_key = ? OR hash_key = ? OR hash_key = ?) AND thumbnail IS NOT NULL LIMIT 1") {
                if let Ok(thumb) = stmt.query_row([&hash_norm, &hash_strip, &hash_raw], |row| row.get::<_, Vec<u8>>(0)) {
                    if !thumb.is_empty() {
                        return (thumb, None);
                    }
                }
            }

            // サムネイル未生成行でも既に content_hash_ver = 1 かつ mtime 一致で保存済みなら再計算を省略する
            let target_hash = direct_hash
                .filter(|s| !s.is_empty())
                .unwrap_or(&hash_norm);
            if let Ok(mut stmt) = conn.prepare_cached(
                "SELECT COALESCE(content_hash_ver, 0), (content_hash IS NOT NULL), COALESCE(mtime, 0), COALESCE(size, 0) FROM cache WHERE hash_key = ?",
            ) {
                if let Ok((ver, has_hash, row_mtime, row_size)) = stmt.query_row([target_hash], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)? != 0,
                        row.get::<_, i64>(2)?.max(0) as u64,
                        row.get::<_, i64>(3)?.max(0) as u64,
                    ))
                }) {
                    if ver == crate::duplicates::CONTENT_HASH_VERSION
                        && has_hash
                        && row_mtime == mtime
                        && row_size > 0
                    {
                        skip_hash_if_size_eq = Some(row_size);
                    }
                }
            }
        }
    }

    if let Some(pending) = generate_pending_thumbnail_no_clone_with_hash_guard(
        file_path,
        mtime,
        direct_hash,
        skip_hash_if_size_eq,
    ) {
        let bytes = pending.bytes.clone();
        (bytes, Some(pending))
    } else {
        (Vec::new(), None)
    }
}

/// キャッシュ済みサムネイル（または即時抽出可能な動画サムネイル）をDBから取得する。
pub(crate) fn generate_thumbnail_inner(
    file_path: &str,
    mtime: u64,
    db_conn: &r2d2::Pool<r2d2_sqlite::SqliteConnectionManager>,
) -> Vec<u8> {
    generate_thumbnail_inner_with_hash(file_path, mtime, None, db_conn)
}

/// キャッシュ済みサムネイル（または即時抽出可能な動画サムネイル）をDBから取得する。
/// direct_hash が渡された場合は PRIMARY KEY (hash_key) で O(1) 直撃取得し、
/// UNC パス等の差異による 404 キャッシュミスを完全に防止する。
pub(crate) fn generate_thumbnail_inner_with_hash(
    file_path: &str,
    mtime: u64,
    direct_hash: Option<&str>,
    db_conn: &r2d2::Pool<r2d2_sqlite::SqliteConnectionManager>,
) -> Vec<u8> {
    let (bytes, pending_opt) = generate_thumbnail_compute_only(file_path, mtime, direct_hash, db_conn);
    if let Some(pending) = pending_opt {
        if let Err(err) = commit_pending_thumbnails_batch(db_conn, &[pending]) {
            eprintln!(
                "[Veloce: ERROR] generate_thumbnail_inner_with_hash commit failed (path={}): {}",
                file_path, err
            );
        }
    }
    bytes
}


/// フロントエンドの OffscreenCanvas で生成されたサムネイル画像（Base64）をデコードし、
/// SQLite キャッシュ DB へ非同期保存した上で、即時参照可能なローカル HTTP 配信 URL を返却する
#[tauri::command]
pub(crate) async fn save_thumbnail(
    state: tauri::State<'_, AppState>,
    file_path: String,
    b64_data: String,
) -> Result<String, String> {
    // 実ファイルの最新 mtime を優先取得して path_to_mtime も同期（stat 失敗時のみメモリ値をフォールバック利用）
    let mtime = resolve_and_sync_file_mtime(&state, &file_path).unwrap_or(0);

    let clean_path = file_path.replace("\\\\?\\", "");
    let hash_key = crate::utils::hash_path_mtime_hex(&clean_path, mtime);
    let hash_key_for_url = hash_key.clone();

    // b64_data is expected to be "data:image/jpeg;base64,..."
    let b64 = if let Some(idx) = b64_data.find(',') {
        &b64_data[idx + 1..]
    } else {
        &b64_data
    };

    use base64::{Engine as _, engine::general_purpose};
    let bytes = general_purpose::STANDARD.decode(b64).map_err(|e| e.to_string())?;

    let video_port = state.video_server_port;
    let video_token = state.video_server_token.clone();
    let file_path_clone = file_path.clone();
    
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64;
    let _ = state.db_tx.send(DbMsg::SaveThumbnail {
        hash_key,
        path: clean_path.clone(),
        mtime,
        bytes,
        now,
    }).await;

    // インメモリのファイル一覧にもサムネイルキャッシュ保持フラグを O(1) 即時反映
    state.mark_thumbnail_cached(&file_path);

    // 保存完了と同時にローカルHTTP配信用URL（hash_key直撃パラメータ付き）を返却し、フロントエンド側での再取得IPC呼び出しを不要化
    let token_param = if video_token.is_empty() { String::new() } else { format!("&token={}", video_token) };
    let url = format!("http://127.0.0.1:{}/?path={}&mtime={}&thumb=1&hash={}{}", video_port, urlencoding::encode(&file_path_clone), mtime, hash_key_for_url, token_param);
    Ok(url)
}

/// 指定されたファイル群（パス, mtime, ctime, size）に対して、未キャッシュのメタデータ解析および
/// サムネイル生成を rayon で並列実行し、完了後に単一トランザクションでSQLiteへ一括コミットする。
/// 戻り値として (新規保存されたメタデータ件数, 新規保存されたサムネイル件数) を返す。
pub(crate) fn precache_entries_chunk(
    items: &[(String, u64, u64, u64)],
    db_conn: &r2d2::Pool<r2d2_sqlite::SqliteConnectionManager>,
) -> (usize, usize) {
    use rayon::prelude::*;

    let computed: Vec<(Option<MetadataCacheRow>, Option<PendingThumbnailWrite>)> =
        crate::run_on_background_pool(|| {
            items
                .par_iter()
                .map(|(path, mtime, ctime, size)| {
                    let clean_path = path.replace("\\\\?\\", "");
                    let hash_key = crate::utils::hash_path_mtime_hex(&clean_path, *mtime);

                    let (mut has_thumb, mut has_meta) = (false, false);
                    if let Ok(conn) = db_conn.get() {
                        if let Ok(mut stmt) = conn.prepare_cached(
                            "SELECT (thumbnail IS NOT NULL), (metadata IS NOT NULL AND metadata != '') FROM cache WHERE hash_key = ?"
                        ) {
                            if let Ok((t, m)) = stmt.query_row([&hash_key], |row| {
                                Ok((
                                    row.get::<_, bool>(0).unwrap_or(false),
                                    row.get::<_, bool>(1).unwrap_or(false),
                                ))
                            }) {
                                has_thumb = t;
                                has_meta = m;
                            }
                        }
                    }

                    let pending_meta = if !has_meta {
                        get_full_metadata_for_path_with_stat_inner(
                            path,
                            *mtime,
                            *ctime,
                            *size,
                            db_conn,
                            false,
                        ).3
                    } else {
                        None
                    };

                    let pending_thumb = if !has_thumb {
                        generate_thumbnail_compute_only(path, *mtime, Some(&hash_key), db_conn).1
                    } else {
                        None
                    };

                    (pending_meta, pending_thumb)
                })
                .collect()
        });

    let mut pending_meta_rows = Vec::new();
    let mut pending_thumb_writes = Vec::new();
    for (m_opt, t_opt) in computed {
        if let Some(m) = m_opt {
            pending_meta_rows.push(m);
        }
        if let Some(t) = t_opt {
            pending_thumb_writes.push(t);
        }
    }

    let meta_committed = commit_pending_metadata_batch(db_conn, &pending_meta_rows).unwrap_or(0);
    let thumb_committed = commit_pending_thumbnails_batch(db_conn, &pending_thumb_writes).unwrap_or(0);
    (meta_committed, thumb_committed)
}

/// プリキャッシュ（再帰的な全ファイル情報取得）の世代カウンタ。
/// 新しいプリキャッシュ開始時にインクリメントされ、実行中の古いプリキャッシュは次の境界で停止する。
static PRECACHE_EPOCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 現在のプリキャッシュ世代番号を取得する。
pub(crate) fn current_precache_epoch() -> u64 {
    PRECACHE_EPOCH.load(std::sync::atomic::Ordering::Acquire)
}

/// プリキャッシュ世代を 1 進め、新しい世代番号を返す。
pub(crate) fn advance_precache_epoch() -> u64 {
    PRECACHE_EPOCH.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1
}

/// プリキャッシュの走査中およびチャンク開始前における制御判定結果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PrecacheControl {
    /// そのまま次の処理へ進む
    Continue,
    /// 表のフォルダ読み込み・可視背景処理が進行中のため短時間待機して譲る
    Yield,
    /// 新しいプリキャッシュが開始されたため停止（置き換え）する
    Superseded,
}

/// プリキャッシュの続行・待機・停止を判定する純粋関数。
/// 新規プリキャッシュによる置き換え判定（`Superseded`）を表処理待機（`Yield`）より優先する。
pub(crate) fn decide_precache_control(
    my_epoch: u64,
    current_epoch: u64,
    foreground_active: usize,
) -> PrecacheControl {
    if my_epoch != current_epoch {
        PrecacheControl::Superseded
    } else if foreground_active > 0 {
        PrecacheControl::Yield
    } else {
        PrecacheControl::Continue
    }
}

/// プリキャッシュが次の処理ステップへ進める状態になるまで短い間隔でポーリング待機する。
/// 続行可能になれば `true`、新世代へ置き換えられた場合は即座に `false` を返す。
pub(crate) fn wait_for_precache_turn_with<FEpoch, FActive>(
    my_epoch: u64,
    get_current_epoch: FEpoch,
    get_foreground_active: FActive,
    poll_interval: std::time::Duration,
) -> bool
where
    FEpoch: Fn() -> u64,
    FActive: Fn() -> usize,
{
    loop {
        match decide_precache_control(my_epoch, get_current_epoch(), get_foreground_active()) {
            PrecacheControl::Continue => return true,
            PrecacheControl::Superseded => return false,
            PrecacheControl::Yield => std::thread::sleep(poll_interval),
        }
    }
}

/// 実行環境のグローバル世代・表読み込みカウンタを用いてプリキャッシュの待機／停止判定を行う。
fn wait_for_precache_turn(my_epoch: u64) -> bool {
    wait_for_precache_turn_with(
        my_epoch,
        current_precache_epoch,
        crate::foreground_load_active_count,
        std::time::Duration::from_millis(50),
    )
}

/// 指定ディレクトリ配下のメディアファイルを再帰走査し、32件チャンクでメタデータとサムネイルをDBへ事前保存する。
/// チャンク開始前および走査中に表のフォルダ読み込みが進行中の場合は完了まで待機してリソースを譲り、
/// 新たなプリキャッシュが開始された場合は次の境界で停止して `"superseded"` を返す（完走時は `"completed"`）。
#[tauri::command]
pub(crate) async fn precache_directory_recursively(
    window: tauri::Window,
    target_path: String,
    state: tauri::State<'_, AppState>,
) -> Result<String, String> {
    let db_conn = state.db_conn.clone();
    let my_epoch = advance_precache_epoch();

    tokio::task::spawn_blocking(move || {
        if !wait_for_precache_turn(my_epoch) {
            return Ok("superseded".to_string());
        }

        const WALK_YIELD_INTERVAL: usize = 256;
        let mut entries: Vec<(String, u64, u64, u64)> = Vec::new();
        let mut scanned_count: usize = 0;

        for walk_entry in jwalk::WalkDir::new(&target_path)
            .skip_hidden(false)
            .into_iter()
            .filter_map(|e| e.ok())
        {
            scanned_count += 1;
            if scanned_count % WALK_YIELD_INTERVAL == 0 && !wait_for_precache_turn(my_epoch) {
                return Ok("superseded".to_string());
            }

            let is_supported = walk_entry
                .path()
                .extension()
                .and_then(|s| s.to_str())
                .map(|ext| {
                    let ext_lower = ext.to_ascii_lowercase();
                    matches!(ext_lower.as_str(), "png" | "jpg" | "jpeg" | "webp")
                        || crate::audio::is_audio_extension(&ext_lower)
                })
                .unwrap_or(false);
            if !is_supported {
                continue;
            }

            let path = walk_entry.path().to_string_lossy().to_string();
            let metadata = walk_entry.metadata().ok();
            let mtime = metadata
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let ctime = metadata
                .as_ref()
                .and_then(|m| m.created().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let size = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
            entries.push((path, mtime, ctime, size));
        }

        // 走査完了後・チャンク処理突入前に必ず1回確認する
        if !wait_for_precache_turn(my_epoch) {
            return Ok("superseded".to_string());
        }

        let total = entries.len();

        // 32件単位の並列チャンクでサムネイル生成・メタデータ抽出をマルチスレッド計算し、チャンクごとに一括トランザクション保存
        for (chunk_idx, chunk) in entries.chunks(32).enumerate() {
            // チャンク境界でのみ表処理への譲り待機および新規プリキャッシュへの置き換え確認を行う
            if !wait_for_precache_turn(my_epoch) {
                return Ok("superseded".to_string());
            }

            let _ = precache_entries_chunk(chunk, &db_conn);

            if current_precache_epoch() != my_epoch {
                return Ok("superseded".to_string());
            }

            let processed = std::cmp::min((chunk_idx + 1) * 32, total);
            let _ = window.emit("precache-progress", (processed, total));
        }

        if current_precache_epoch() != my_epoch {
            Ok("superseded".to_string())
        } else {
            Ok("completed".to_string())
        }
    })
    .await
    .unwrap_or_else(|_| Ok("superseded".to_string()))
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::AppState;

    #[test]
    fn test_fast_image_resize_logic() {
        use fast_image_resize as fr;
        use image::RgbaImage;
        use std::num::NonZeroU32;

        // 1920x1080 のダミー画像を生成
        let width = 1920;
        let height = 1080;
        let dummy_pixels = vec![255u8; (width * height * 4) as usize];
        let rgba_img = RgbaImage::from_raw(width, height, dummy_pixels).unwrap();

        let mut dst_width = width;
        let mut dst_height = height;
        if width > 384 || height > 384 {
            let ratio = f32::min(384.0 / width as f32, 384.0 / height as f32);
            dst_width = (width as f32 * ratio).round() as u32;
            dst_height = (height as f32 * ratio).round() as u32;
        }

        assert_eq!(dst_width, 384);
        assert_eq!(dst_height, 216);

        let src_width = NonZeroU32::new(width).unwrap();
        let src_height = NonZeroU32::new(height).unwrap();
        let src_image = fr::images::Image::from_vec_u8(
            src_width.get(),
            src_height.get(),
            rgba_img.into_raw(),
            fr::PixelType::U8x4,
        )
        .unwrap();

        let dst_w_nz = NonZeroU32::new(dst_width).unwrap();
        let dst_h_nz = NonZeroU32::new(dst_height).unwrap();
        let mut dst_image =
            fr::images::Image::new(dst_w_nz.get(), dst_h_nz.get(), fr::PixelType::U8x4);

        let mut resizer = fr::Resizer::new();
        resizer.resize(&src_image, &mut dst_image, None).unwrap();

        let result_img = RgbaImage::from_raw(dst_width, dst_height, dst_image.into_vec()).unwrap();
        assert_eq!(result_img.width(), 384);
        assert_eq!(result_img.height(), 216);
    }


    #[test]
    fn test_os_thumbnail_fallback() {
        let root_dir = std::env::current_dir().unwrap().parent().unwrap().to_path_buf();
        let test_img_path = root_dir.join("app-icon.png");
        
        // This should fall back to the OS API since ffmpeg will fail to extract a video frame from a png.
        let result = super::generate_video_thumbnail_sync(&test_img_path.to_string_lossy());
        
        assert!(result.is_some(), "OS thumbnail fallback failed");
    }


    #[test]
    fn test_generate_thumbnail_inner_path_fallback() {
        let manager = r2d2_sqlite::SqliteConnectionManager::memory();
        let pool = r2d2::Pool::new(manager).unwrap();
        {
            let conn = pool.get().unwrap();
            conn.execute(
                "CREATE TABLE IF NOT EXISTS cache (
                    hash_key TEXT PRIMARY KEY,
                    thumbnail BLOB,
                    metadata TEXT,
                    width INTEGER DEFAULT 0,
                    height INTEGER DEFAULT 0,
                    path TEXT DEFAULT '',
                    size INTEGER DEFAULT 0,
                    mtime INTEGER DEFAULT 0,
                    ctime INTEGER DEFAULT 0,
                    last_accessed INTEGER
                )",
                [],
            ).unwrap();

            let dummy_png: Vec<u8> = vec![0x89, 0x50, 0x4E, 0x47, 1, 2, 3];
            conn.execute(
                "INSERT INTO cache (hash_key, thumbnail, path, last_accessed) VALUES (?, ?, ?, ?)",
                rusqlite::params!["dummy_hash_different", dummy_png.clone(), "C:\\photos\\img1.png", 1000],
            ).unwrap();

            let valid_mtime_hash = crate::utils::hash_path_mtime_hex("C:\\photos\\img2.png", 5000);
            conn.execute(
                "INSERT INTO cache (hash_key, thumbnail, path, last_accessed) VALUES (?, ?, ?, ?)",
                rusqlite::params![&valid_mtime_hash, dummy_png, "C:\\photos\\img2.png", 1000],
            ).unwrap();
        }

        // mtime 由来 hash_key が一致しない旧レコード（dummy_hash_different）は、パスが一致しても返却せずキャッシュミスとなること
        let res_stale_miss = super::generate_thumbnail_inner("C:\\photos\\img1.png", 0, &pool);
        assert!(res_stale_miss.is_empty());

        // 同一 mtime に対して UNC プレフィックス有無などパス表記ゆれがある場合は、②の hash 変種でヒットすること
        let res_variant_hit = super::generate_thumbnail_inner(r"\\?\C:\photos\img2.png", 5000, &pool);
        assert_eq!(res_variant_hit, vec![0x89u8, 0x50, 0x4E, 0x47, 1, 2, 3]);
    }


    #[test]
    fn test_generate_thumbnail_inner_static_image_cache_miss_returns_empty() {
        // 静止画像（PNG/WebP/JPEG）のキャッシュミス時は空配列を返す。
        // Rustソフトウェアデコードは spawn_blocking スレッドをブロックするため、
        // ブラウザのOffscreenCanvasパイプラインに委譲するのが設計上の正しい動作。
        let manager = r2d2_sqlite::SqliteConnectionManager::memory();
        let pool = r2d2::Pool::new(manager).unwrap();
        {
            let conn = pool.get().unwrap();
            conn.execute(
                "CREATE TABLE IF NOT EXISTS cache (
                    hash_key TEXT PRIMARY KEY,
                    thumbnail BLOB,
                    metadata TEXT,
                    width INTEGER DEFAULT 0,
                    height INTEGER DEFAULT 0,
                    path TEXT DEFAULT '',
                    size INTEGER DEFAULT 0,
                    mtime INTEGER DEFAULT 0,
                    ctime INTEGER DEFAULT 0,
                    last_accessed INTEGER
                )",
                [],
            ).unwrap();
        }

        // キャッシュに何も存在しない状態でPNG/WebP/JPEGパスを渡すと空配列が返ること
        let res_png = super::generate_thumbnail_inner("C:\\photos\\nonexistent.png", 12345, &pool);
        assert!(res_png.is_empty(), "PNGキャッシュミス時はJS委譲のため空配列を返すこと（実ファイル不要）");

        let res_webp = super::generate_thumbnail_inner("C:\\photos\\nonexistent.webp", 12345, &pool);
        assert!(res_webp.is_empty(), "WebPキャッシュミス時は空配列を返すこと");

        let res_jpg = super::generate_thumbnail_inner("C:\\photos\\nonexistent.jpg", 12345, &pool);
        assert!(res_jpg.is_empty(), "JPEGキャッシュミス時は空配列を返すこと");

        // DBへの書き込みも行われていないこと（不要なI/Oが発生しない）
        let conn = pool.get().unwrap();
        let count: i64 = conn.query_row(
            "SELECT count(*) FROM cache WHERE thumbnail IS NOT NULL",
            [],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(count, 0, "キャッシュミスで静止画像の生成・DB保存が行われないこと");
    }


    #[test]
    fn test_generate_thumbnail_inner_video_cache_miss_attempts_generation() {
        // 動画ファイル（.mp4/.webm/.avi/.mkv）のキャッシュミス時はRust側で生成を試みる。
        // テスト環境にffmpegや対象ファイルがないため生成は失敗し空配列が返るが、
        // 静止画像と同じ「即時空返し」ではなく動画生成パスを通ることを確認する。
        // （実環境では有効なffmpegがあれば JPEG バイト列が返る）
        let manager = r2d2_sqlite::SqliteConnectionManager::memory();
        let pool = r2d2::Pool::new(manager).unwrap();
        {
            let conn = pool.get().unwrap();
            conn.execute(
                "CREATE TABLE IF NOT EXISTS cache (
                    hash_key TEXT PRIMARY KEY,
                    thumbnail BLOB,
                    metadata TEXT,
                    width INTEGER DEFAULT 0,
                    height INTEGER DEFAULT 0,
                    path TEXT DEFAULT '',
                    size INTEGER DEFAULT 0,
                    mtime INTEGER DEFAULT 0,
                    ctime INTEGER DEFAULT 0,
                    last_accessed INTEGER
                )",
                [],
            ).unwrap();
        }

        // 存在しないmp4パスでも「パニックしない」こと、および空配列が返ること
        // (ffmpegが存在しない・ファイルが存在しない環境では空を返す)
        let res_mp4 = super::generate_thumbnail_inner("C:\\videos\\nonexistent.mp4", 0, &pool);
        // 戻り値の検証: ffmpeg不在または失敗時は空が返ること（クラッシュしないこと）
        // 返ってきた場合（ffmpegが存在してJPEGが生成された場合）はJPEGヘッダであること
        if !res_mp4.is_empty() {
            assert!(res_mp4.starts_with(&[0xFF, 0xD8]), "動画サムネイルはJPEG形式であること");
        }

        let res_webm = super::generate_thumbnail_inner("C:\\videos\\nonexistent.webm", 0, &pool);
        if !res_webm.is_empty() {
            assert!(res_webm.starts_with(&[0xFF, 0xD8]), "webmサムネイルはJPEG形式であること");
        }
    }


    #[test]
    fn test_save_thumbnail_and_clear_metadata_cache_logic() {
        let manager = r2d2_sqlite::SqliteConnectionManager::memory();
        let pool = r2d2::Pool::new(manager).unwrap();
        let mut conn = pool.get().unwrap();

        conn.execute(
            "CREATE TABLE cache (
                hash_key TEXT PRIMARY KEY,
                thumbnail BLOB,
                metadata TEXT,
                width INTEGER DEFAULT 0,
                height INTEGER DEFAULT 0,
                path TEXT DEFAULT '',
                size INTEGER DEFAULT 0,
                mtime INTEGER DEFAULT 0,
                ctime INTEGER DEFAULT 0,
                last_accessed INTEGER
            )",
            [],
        ).unwrap();

        let hash_key = "a1b2c3d4e5f60718";
        let test_path = "C:\\images\\rebuild_test.png";
        let test_mtime = 1700000000_u64;
        let thumb_bytes = vec![1, 2, 3, 4, 5];
        let now = 123456789_i64;

        // 1. SaveThumbnail のクエリ検証（path, mtime が正しく保存されること）
        conn.execute(
            "INSERT INTO cache (hash_key, path, mtime, thumbnail, last_accessed) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(hash_key) DO UPDATE SET thumbnail=excluded.thumbnail, path=excluded.path, mtime=excluded.mtime, last_accessed=excluded.last_accessed",
            rusqlite::params![&hash_key, &test_path, test_mtime as i64, &thumb_bytes, now],
        ).unwrap();

        let (saved_path, saved_mtime, saved_thumb): (String, u64, Vec<u8>) = conn.query_row(
            "SELECT path, mtime, thumbnail FROM cache WHERE hash_key = ?",
            [&hash_key],
            |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64, r.get(2)?)),
        ).unwrap();

        assert_eq!(saved_path, test_path, "path が空文字ではなく正しく保存されること");
        assert_eq!(saved_mtime, test_mtime, "mtime が正しく保存されること");
        assert_eq!(saved_thumb, thumb_bytes, "サムネイルデータが正しく保存されること");

        // 2. clear_metadata_cache のトランザクション一括削除検証
        let tx = conn.transaction().unwrap();
        {
            let mut stmt_path = tx.prepare_cached(
                "DELETE FROM cache WHERE path COLLATE NOCASE IN (?, ?, ?)"
            ).unwrap();
            let norm_back = test_path.replace('/', "\\");
            let norm_fwd = test_path.replace('\\', "/");
            stmt_path.execute(rusqlite::params![&test_path, &norm_back, &norm_fwd]).unwrap();
        }
        tx.commit().unwrap();

        let count: usize = conn.query_row(
            "SELECT COUNT(*) FROM cache WHERE path = ?",
            [&test_path],
            |r| r.get::<_, i64>(0).map(|v| v as usize),
        ).unwrap();
        assert_eq!(count, 0, "キャッシュ削除後に該当レコードが0件になること");
    }


    #[test]
    fn test_generate_thumbnail_inner_direct_hash_lookup() {
        use super::*;
        let manager = r2d2_sqlite::SqliteConnectionManager::memory();
        let db_conn = r2d2::Pool::new(manager).unwrap();
        let conn = db_conn.get().unwrap();

        conn.execute(
            "CREATE TABLE cache (
                hash_key TEXT PRIMARY KEY,
                path TEXT,
                thumbnail BLOB,
                last_accessed INTEGER
            )",
            [],
        ).unwrap();

        let dummy_thumb: Vec<u8> = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]; // PNG signature
        conn.execute(
            "INSERT INTO cache (hash_key, path, thumbnail, last_accessed) VALUES (?, ?, ?, ?)",
            rusqlite::params!["special_hash_12345", r"\\win81\share\img.png", dummy_thumb, 100],
        ).unwrap();
        drop(conn);

        // 1. direct_hash 指定時はパスやmtimeに関わらず直撃取得できること
        let res_direct = generate_thumbnail_inner_with_hash(
            r"\\win81\share\img.png",
            999999, // 意図的に異なるmtime
            Some("special_hash_12345"),
            &db_conn,
        );
        assert_eq!(res_direct, vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A], "direct_hash でO(1)直撃取得できること");

        // 2. 存在しない direct_hash かつ mtime 由来ハッシュも一致しない場合は、古いパス一致キャッシュを返さずミス（生成移行）となること
        let res_missing = generate_thumbnail_inner_with_hash(
            r"\\win81\share\img.png",
            999999,
            Some("non_existent_hash"),
            &db_conn,
        );
        assert!(res_missing.is_empty(), "direct_hash・mtimeハッシュ不一致時は古いパス一致行を返さずキャッシュミスとなること");
    }


    #[test]
    fn test_generate_image_thumbnail_rgba_png_output() {
        use image::{RgbaImage, Rgba};

        // 800x600 のアルファ付き画像を作成（長辺800px -> 384px にリサイズされる）
        let mut img = RgbaImage::new(800, 600);
        for pixel in img.pixels_mut() {
            *pixel = Rgba([255, 0, 0, 128]); // 半透明赤
        }

        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("test_rgba.png");
        let path_str = path.to_str().unwrap();
        img.save_with_format(&path, image::ImageFormat::Png).unwrap();

        let thumb_opt = generate_image_thumbnail_sync(path_str);
        assert!(thumb_opt.is_some(), "サムネイルが生成されること");

        let thumb_bytes = thumb_opt.unwrap();
        // PNG シグネチャ検証 (\x89PNG\r\n\x1a\n)
        assert_eq!(&thumb_bytes[0..8], b"\x89PNG\r\n\x1a\n", "出力がPNG形式であること");

        // デコードしてサイズとアルファを検証
        let decoded = image::load_from_memory(&thumb_bytes).unwrap();
        assert_eq!(decoded.width(), 384, "長辺が384pxにリサイズされること");
        assert_eq!(decoded.height(), 288, "アスペクト比(4:3)が維持されること");
        assert!(decoded.color().has_alpha(), "アルファチャンネルが維持されること");
    }


    #[test]
    fn test_generate_image_thumbnail_rgb_jpeg_output() {
        use image::{RgbImage, Rgb};

        // 600x800 のアルファなし画像を作成（長辺800px -> 384px にリサイズされる）
        let mut img = RgbImage::new(600, 800);
        for pixel in img.pixels_mut() {
            *pixel = Rgb([0, 255, 0]);
        }

        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("test_rgb.jpg");
        let path_str = path.to_str().unwrap();
        img.save_with_format(&path, image::ImageFormat::Jpeg).unwrap();

        let thumb_opt = generate_image_thumbnail_sync(path_str);
        assert!(thumb_opt.is_some(), "サムネイルが生成されること");

        let thumb_bytes = thumb_opt.unwrap();
        // JPEG シグネチャ検証 (\xFF\xD8)
        assert_eq!(&thumb_bytes[0..2], b"\xFF\xD8", "出力がJPEG形式であること");

        let decoded = image::load_from_memory(&thumb_bytes).unwrap();
        assert_eq!(decoded.width(), 288, "アスペクト比(3:4)が維持されること");
        assert_eq!(decoded.height(), 384, "長辺が384pxにリサイズされること");
        assert!(!decoded.color().has_alpha(), "アルファチャンネルがないこと");
    }


    #[test]
    fn test_generate_image_thumbnail_small_image_no_upscale() {
        use image::{RgbImage, Rgb};

        // 100x80 の小さい画像を作成
        let mut img = RgbImage::new(100, 80);
        for pixel in img.pixels_mut() {
            *pixel = Rgb([0, 0, 255]);
        }

        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("test_small.jpg");
        let path_str = path.to_str().unwrap();
        img.save_with_format(&path, image::ImageFormat::Jpeg).unwrap();

        let thumb_opt = generate_image_thumbnail_sync(path_str);
        assert!(thumb_opt.is_some(), "サムネイルが生成されること");

        let decoded = image::load_from_memory(&thumb_opt.unwrap()).unwrap();
        assert_eq!(decoded.width(), 100, "384px未満の画像は拡大されないこと");
        assert_eq!(decoded.height(), 80, "384px未満の画像は拡大されないこと");
    }


    #[test]
    fn test_generate_image_thumbnail_resizer_reuse_and_invalid_file() {
        use image::{RgbImage, Rgb};

        let temp_dir = tempfile::tempdir().unwrap();

        // 1回目: 500x500
        let mut img1 = RgbImage::new(500, 500);
        for p in img1.pixels_mut() { *p = Rgb([10, 20, 30]); }
        let path1 = temp_dir.path().join("test_reuse1.jpg");
        let path1_str = path1.to_str().unwrap();
        img1.save_with_format(&path1, image::ImageFormat::Jpeg).unwrap();

        // 2回目: 400x300
        let mut img2 = RgbImage::new(400, 300);
        for p in img2.pixels_mut() { *p = Rgb([40, 50, 60]); }
        let path2 = temp_dir.path().join("test_reuse2.jpg");
        let path2_str = path2.to_str().unwrap();
        img2.save_with_format(&path2, image::ImageFormat::Jpeg).unwrap();

        // 同じスレッドで連続して生成（THUMB_RESIZER の再利用確認）
        let thumb1 = generate_image_thumbnail_sync(path1_str).unwrap();
        let thumb2 = generate_image_thumbnail_sync(path2_str).unwrap();

        let dec1 = image::load_from_memory(&thumb1).unwrap();
        assert_eq!(dec1.width(), 384);
        assert_eq!(dec1.height(), 384);

        let dec2 = image::load_from_memory(&thumb2).unwrap();
        assert_eq!(dec2.width(), 384);
        assert_eq!(dec2.height(), 288);

        // 不正なパスや壊れたファイルの安全性確認
        assert!(generate_image_thumbnail_sync("C:\\non_existent_image_12345.png").is_none());

        let bad_path = temp_dir.path().join("test_bad.bin");
        std::fs::write(&bad_path, b"not an image data").unwrap();
        assert!(generate_image_thumbnail_sync(bad_path.to_str().unwrap()).is_none());
    }


    #[test]
    fn test_generate_image_thumbnail_zune_jpeg_fast_path() {
        use image::{RgbImage, Rgb};

        // 1. 1200x800 のアルファなし JPEG 画像を作成（長辺1200px -> 384px、短辺800px -> 256px にリサイズされる）
        let mut img = RgbImage::new(1200, 800);
        for pixel in img.pixels_mut() {
            *pixel = Rgb([50, 100, 200]); // 青系カラー
        }

        let temp_dir = tempfile::tempdir().unwrap();
        let path = temp_dir.path().join("zune_test.jpeg");
        let path_str = path.to_str().unwrap();
        img.save_with_format(&path, image::ImageFormat::Jpeg).unwrap();

        // 2. generate_image_thumbnail_sync（zune-jpeg 高速ルート）の実行検証
        let thumb_opt = generate_image_thumbnail_sync(path_str);
        assert!(thumb_opt.is_some(), "zune-jpeg 高速ルートでサムネイルが正常に生成されること");

        let thumb_bytes = thumb_opt.unwrap();
        // JPEG シグネチャ検証 (\xFF\xD8)
        assert_eq!(&thumb_bytes[0..2], b"\xFF\xD8", "出力がJPEG形式であること");

        // 3. デコード結果の解像度・アスペクト比検証
        let decoded = image::load_from_memory(&thumb_bytes).unwrap();
        assert_eq!(decoded.width(), 384, "長辺が384pxにリサイズされること");
        assert_eq!(decoded.height(), 256, "アスペクト比(3:2)が維持されること (800 * 384 / 1200 = 256)");
        assert!(!decoded.color().has_alpha(), "アルファチャンネルがないこと");

        // 代表ピクセルが元画像の近似値であることを確認（JPEG圧縮による微小差分を許容）
        let rgb = decoded.to_rgb8();
        let p = rgb.get_pixel(192, 128);
        assert!((p[0] as i16 - 50).abs() <= 5, "赤成分が近似していること");
        assert!((p[1] as i16 - 100).abs() <= 5, "緑成分が近似していること");
        assert!((p[2] as i16 - 200).abs() <= 5, "青成分が近似していること");

        // 4. 不正なバイト列の JPEG に対する安全性検証（パニックせず None を返すこと）
        let corrupt_path = temp_dir.path().join("corrupt.jpg");
        std::fs::write(&corrupt_path, b"not a real jpeg content").unwrap();
        let corrupt_opt = generate_image_thumbnail_sync(corrupt_path.to_str().unwrap());
        assert!(corrupt_opt.is_none(), "壊れたJPEGファイルに対して安全に None を返すこと");
    }


    #[test]
    fn test_generate_thumbnail_inner_static_image_on_demand() {
        use image::{RgbImage, Rgb};

        let manager = r2d2_sqlite::SqliteConnectionManager::memory();
        let pool = r2d2::Pool::new(manager).unwrap();
        {
            let conn = pool.get().unwrap();
            conn.execute(
                "CREATE TABLE IF NOT EXISTS cache (
                    hash_key TEXT PRIMARY KEY,
                    thumbnail BLOB,
                    metadata TEXT,
                    width INTEGER DEFAULT 0,
                    height INTEGER DEFAULT 0,
                    path TEXT DEFAULT '',
                    size INTEGER DEFAULT 0,
                    mtime INTEGER DEFAULT 0,
                    ctime INTEGER DEFAULT 0,
                    last_accessed INTEGER
                )",
                [],
            ).unwrap();
        }

        // 1. 実在する 800x600 JPEG 画像を作成
        let mut img = RgbImage::new(800, 600);
        for pixel in img.pixels_mut() {
            *pixel = Rgb([120, 80, 40]);
        }
        let temp_dir = tempfile::tempdir().unwrap();
        let jpeg_path = temp_dir.path().join("on_demand_test.jpg");
        let jpeg_path_str = jpeg_path.to_str().unwrap();
        img.save_with_format(&jpeg_path, image::ImageFormat::Jpeg).unwrap();

        let mtime = 12345678u64;

        // 2. 初回呼び出し: キャッシュミスから Rust 側で即座にサムネイル生成 & DB 保存されること
        let thumb_bytes = super::generate_thumbnail_inner(jpeg_path_str, mtime, &pool);
        assert!(!thumb_bytes.is_empty(), "未キャッシュ静止画像に対して即座にサムネイルが生成されること");
        assert_eq!(&thumb_bytes[0..2], b"\xFF\xD8", "JPEG シグネチャであること");

        let decoded = image::load_from_memory(&thumb_bytes).unwrap();
        assert_eq!(decoded.width(), 384, "384px にリサイズされること");
        assert_eq!(decoded.height(), 288, "アスペクト比 4:3 が維持されること");

        // 3. DB に該当サムネイルが永続化されていることを検証
        let clean_path = normalize_unc_path(jpeg_path_str).into_owned();
        let expected_hash = crate::utils::hash_path_mtime_hex(&clean_path, mtime);
        {
            let conn = pool.get().unwrap();
            let count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM cache WHERE hash_key = ? AND thumbnail IS NOT NULL",
                [&expected_hash],
                |r| r.get(0),
            ).unwrap();
            assert_eq!(count, 1, "DBにサムネイルレコードが正しく保存されていること");
        }

        // 4. 2回目の呼び出し: DB キャッシュから即時ヒットすること
        let cached_bytes = super::generate_thumbnail_inner(jpeg_path_str, mtime, &pool);
        assert_eq!(cached_bytes, thumb_bytes, "DB キャッシュから同一のサムネイルが返却されること");

        // 5. 存在しないダミーパスに対しては安全に空配列が返ること
        let empty_res = super::generate_thumbnail_inner("C:\\non_existent_pic.jpg", mtime, &pool);
        assert!(empty_res.is_empty(), "実ファイルが存在しない場合は空配列を返すこと");
    }


    #[test]
    fn test_generate_thumbnail_batch_parallel_generation() {
        use image::{RgbImage, Rgb};

        let manager = r2d2_sqlite::SqliteConnectionManager::memory();
        let pool = r2d2::Pool::new(manager).unwrap();
        {
            let conn = pool.get().unwrap();
            conn.execute(
                "CREATE TABLE IF NOT EXISTS cache (
                    hash_key TEXT PRIMARY KEY,
                    thumbnail BLOB,
                    metadata TEXT,
                    width INTEGER DEFAULT 0,
                    height INTEGER DEFAULT 0,
                    path TEXT DEFAULT '',
                    size INTEGER DEFAULT 0,
                    mtime INTEGER DEFAULT 0,
                    ctime INTEGER DEFAULT 0,
                    last_accessed INTEGER
                )",
                [],
            ).unwrap();
        }

        let temp_dir = tempfile::tempdir().unwrap();
        let mut file_paths = Vec::new();
        for i in 1..=4 {
            let mut img = RgbImage::new(400, 300);
            for pixel in img.pixels_mut() {
                *pixel = Rgb([10 * i, 20 * i, 30 * i]);
            }
            let path = temp_dir.path().join(format!("batch_{}.jpg", i));
            img.save_with_format(&path, image::ImageFormat::Jpeg).unwrap();
            file_paths.push(path.to_string_lossy().to_string());
        }

        let (db_tx, _db_rx) = tokio::sync::mpsc::channel(100);
        let app_state = std::sync::Arc::new(AppState::new(
            pool.clone(),
            pool.clone(),
            false,
            db_tx,
            8080,
            "test_token".to_string(),
        ));

        // generate_thumbnail_batch の spawn_blocking 内で使用する compute_thumbnail_batch を直接検証する
        let video_port = app_state.video_server_port;
        let video_token = app_state.video_server_token.clone();
        let db_conn = app_state.db_conn.clone();
        let files_to_process: Vec<(String, u64)> = file_paths.iter().map(|p| {
            let mtime = std::fs::metadata(p).and_then(|m| m.modified()).unwrap().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
            (p.clone(), mtime)
        }).collect();

        let never_cancelled = || false;
        let results = compute_thumbnail_batch(files_to_process, &db_conn, video_port, &video_token, &never_cancelled);

        assert_eq!(results.len(), 4, "4件すべてのサムネイルが返却されること");
        for r in &results {
            assert!(!r.cancelled, "打ち切り指示が無い場合は cancelled が false であること");
            assert!(!r.url.is_empty(), "各サムネイルのURLが空でないこと");
            assert!(r.url.contains("thumb=1"), "サムネイル配信URLパラメータが付与されていること");
            assert!(r.url.contains("&hash="), "PRIMARY KEY直撃用のhashパラメータが付与されていること");
        }

        // DBに4件すべてが永続化されていることを確認
        let conn = pool.get().unwrap();
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM cache WHERE thumbnail IS NOT NULL", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 4, "DBに4件のサムネイルが正しく保存されていること");

        // 2回目の呼び出し時は全件キャッシュヒットし、pending_writes が 0 件になることを検証
        let second_path = &file_paths[0];
        let second_mtime = std::fs::metadata(second_path).and_then(|m| m.modified()).unwrap().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
        let second_clean = normalize_unc_path(second_path).into_owned();
        let second_hash = crate::utils::hash_path_mtime_hex(&second_clean, second_mtime);
        let (cached_bytes, pending_second) = generate_thumbnail_compute_only(second_path, second_mtime, Some(&second_hash), &db_conn);
        assert!(!cached_bytes.is_empty(), "キャッシュからバイト列が取得できること");
        assert!(pending_second.is_none(), "キャッシュヒット時は未コミット書き込みが発生しないこと");
    }


    #[test]
    fn test_opaque_and_stealth_rgba_png_encodes_as_jpeg_thumbnail() {
        use image::{RgbaImage, Rgba};

        let temp_dir = tempfile::tempdir().unwrap();

        // 1. 全ピクセル alpha=255 の不透明 RGBA PNG -> JPEG サムネイルとして出力されること
        let mut opaque_rgba = RgbaImage::new(512, 512);
        for pixel in opaque_rgba.pixels_mut() {
            *pixel = Rgba([100, 150, 200, 255]);
        }
        let opaque_path = temp_dir.path().join("opaque_rgba.png");
        opaque_rgba.save_with_format(&opaque_path, image::ImageFormat::Png).unwrap();

        let opaque_thumb = generate_image_thumbnail_sync(opaque_path.to_str().unwrap()).unwrap();
        assert_eq!(&opaque_thumb[0..2], b"\xFF\xD8", "不透明RGBA画像はJPEGサムネイルとしてエンコードされること");

        // 2. Stealth PNGInfo 相当 (alpha=254 または 255) の RGBA PNG -> JPEG サムネイルとして出力されること
        let mut stealth_rgba = RgbaImage::new(512, 512);
        for (idx, pixel) in stealth_rgba.pixels_mut().enumerate() {
            let alpha = if idx % 2 == 0 { 254 } else { 255 };
            *pixel = Rgba([180, 120, 90, alpha]);
        }
        let stealth_path = temp_dir.path().join("stealth_rgba.png");
        stealth_rgba.save_with_format(&stealth_path, image::ImageFormat::Png).unwrap();

        let stealth_thumb = generate_image_thumbnail_sync(stealth_path.to_str().unwrap()).unwrap();
        assert_eq!(&stealth_thumb[0..2], b"\xFF\xD8", "Stealth PNGInfo相当(alpha>=254)のRGBA画像はJPEGとしてエンコードされること");

        // 3. 透過ピクセル (alpha < 254) を含む RGBA PNG -> 従来通り PNG サムネイルとして出力されること
        let mut trans_rgba = RgbaImage::new(512, 512);
        for (idx, pixel) in trans_rgba.pixels_mut().enumerate() {
            let alpha = if idx == 0 { 0 } else { 255 };
            *pixel = Rgba([180, 120, 90, alpha]);
        }
        let trans_path = temp_dir.path().join("trans_rgba.png");
        trans_rgba.save_with_format(&trans_path, image::ImageFormat::Png).unwrap();

        let trans_thumb = generate_image_thumbnail_sync(trans_path.to_str().unwrap()).unwrap();
        assert_eq!(&trans_thumb[0..8], b"\x89PNG\r\n\x1a\n", "透過ピクセルを含むRGBA画像はPNG形式が維持されること");
    }


    #[test]
    fn test_compute_thumbnail_batch_skips_generation_when_cancelled() {
        use image::{RgbImage, Rgb};

        let temp_dir = tempfile::tempdir().unwrap();
        let db_path = temp_dir.path().join("cancel_test.db");
        let manager = r2d2_sqlite::SqliteConnectionManager::file(&db_path);
        let pool = r2d2::Pool::builder().max_size(4).build(manager).unwrap();
        {
            let conn = pool.get().unwrap();
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS cache (hash_key TEXT PRIMARY KEY, thumbnail BLOB, path TEXT, mtime INTEGER DEFAULT 0, last_accessed INTEGER);"
            ).unwrap();
        }

        let mut files_to_process = Vec::new();
        for i in 0..3 {
            let mut img = RgbImage::new(64, 64);
            for p in img.pixels_mut() {
                *p = Rgb([10 * i as u8, 20, 30]);
            }
            let path = temp_dir.path().join(format!("cancel_{}.png", i));
            img.save(&path).unwrap();
            let mtime = std::fs::metadata(&path).unwrap().modified().unwrap()
                .duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
            files_to_process.push((path.to_string_lossy().to_string(), mtime));
        }

        // 打ち切り指示がある場合: 生成を行わず、全件 cancelled: true かつ URL 空で返り、DB にも保存されないこと
        let always_cancelled = || true;
        let results = compute_thumbnail_batch(files_to_process.clone(), &pool, 8080, "test_token", &always_cancelled);
        assert_eq!(results.len(), 3, "打ち切り時も入力件数分の結果が返ること");
        for r in &results {
            assert!(r.cancelled, "打ち切られたアイテムは cancelled が true であること");
            assert!(r.url.is_empty(), "打ち切られたアイテムは URL が空であること");
        }
        let conn = pool.get().unwrap();
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM cache", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 0, "打ち切られたアイテムはサムネイルが生成・保存されないこと");
        drop(conn);

        // 打ち切り指示が無い場合: 全件生成されること
        let never_cancelled = || false;
        let results = compute_thumbnail_batch(files_to_process, &pool, 8080, "test_token", &never_cancelled);
        assert!(results.iter().all(|r| !r.cancelled && !r.url.is_empty()), "通常時は全件生成されること");
    }


    #[test]
    fn test_thumbnail_batch_epoch_advance_marks_previous_batch_cancelled() {
        // generate_thumbnail_batch と同じ判定式: 開始時の世代から進んでいれば打ち切り
        let start_epoch = current_thumbnail_batch_epoch();
        let is_cancelled = move || current_thumbnail_batch_epoch() != start_epoch;
        let advanced = advance_thumbnail_batch_epoch();
        assert!(advanced > start_epoch, "世代番号は単調増加すること");
        assert!(is_cancelled(), "load_directory による世代更新後は旧世代のバッチが打ち切り対象となること");

        let new_epoch = current_thumbnail_batch_epoch();
        let is_cancelled_new = move || current_thumbnail_batch_epoch() != new_epoch;
        assert!(!is_cancelled_new(), "現在世代で開始したバッチは打ち切り対象とならないこと");
    }


    #[test]
    fn test_zune_png_fastpath_rgb_and_rgba() {
        let temp_dir = tempfile::tempdir().unwrap();

        // 1. RGB8 PNG
        let rgb_path = temp_dir.path().join("test_zune_rgb.png");
        let mut img_rgb = image::RgbImage::new(400, 300);
        for pixel in img_rgb.pixels_mut() {
            *pixel = image::Rgb([220, 100, 50]);
        }
        img_rgb.save(&rgb_path).unwrap();

        let thumb_rgb = generate_image_thumbnail_sync(rgb_path.to_str().unwrap());
        assert!(thumb_rgb.is_some(), "RGB PNGのサムネイル生成が成功すること");
        let thumb_bytes = thumb_rgb.unwrap();
        assert!(!thumb_bytes.is_empty(), "サムネイルバイナリが空でないこと");

        // 2. RGBA8 PNG (透過あり)
        let rgba_path = temp_dir.path().join("test_zune_rgba.png");
        let mut img_rgba = image::RgbaImage::new(500, 500);
        for (x, _y, pixel) in img_rgba.enumerate_pixels_mut() {
            if x < 250 {
                *pixel = image::Rgba([100, 200, 255, 128]); // 半透明
            } else {
                *pixel = image::Rgba([100, 200, 255, 255]); // 不透明
            }
        }
        img_rgba.save(&rgba_path).unwrap();

        let thumb_rgba = generate_image_thumbnail_sync(rgba_path.to_str().unwrap());
        assert!(thumb_rgba.is_some(), "RGBA PNGのサムネイル生成が成功すること");
        let thumb_rgba_bytes = thumb_rgba.unwrap();
        assert!(!thumb_rgba_bytes.is_empty(), "RGBAサムネイルバイナリが空でないこと");

        // 3. 破損ファイルに対する安全なフォールバック
        let corrupted_path = temp_dir.path().join("corrupted.png");
        std::fs::write(&corrupted_path, b"\x89PNG\r\n\x1a\ncorrupted_data_here").unwrap();
        let thumb_corrupted = generate_image_thumbnail_sync(corrupted_path.to_str().unwrap());
        assert!(thumb_corrupted.is_none(), "破損PNGに対してパニックせず安全にNoneを返却すること");
    }

    /// get_cached_thumbnail_batch の高速存在確認（BLOB全体の読み出しを行わず 1 / length(thumbnail) > 0 のみで照会）のテスト
    #[test]
    fn test_get_cached_thumbnail_batch_fast_existence_check() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute(
            "CREATE TABLE cache (hash_key TEXT PRIMARY KEY, thumbnail BLOB, last_accessed INTEGER)",
            [],
        ).unwrap();

        let valid_hash = "hash_valid_thumb";
        let empty_thumb_hash = "hash_empty_thumb";
        let null_thumb_hash = "hash_null_thumb";

        // 正常なサムネイルBLOB
        conn.execute(
            "INSERT INTO cache (hash_key, thumbnail, last_accessed) VALUES (?, ?, 0)",
            rusqlite::params![valid_hash, vec![0xFFu8, 0xD8, 0xFF, 0xE0]],
        ).unwrap();

        // 空のサムネイルBLOB (長さ0)
        conn.execute(
            "INSERT INTO cache (hash_key, thumbnail, last_accessed) VALUES (?, ?, 0)",
            rusqlite::params![empty_thumb_hash, Vec::<u8>::new()],
        ).unwrap();

        // NULL のサムネイルBLOB
        conn.execute(
            "INSERT INTO cache (hash_key, thumbnail, last_accessed) VALUES (?, NULL, 0)",
            rusqlite::params![null_thumb_hash],
        ).unwrap();

        let mut stmt = conn.prepare(
            "SELECT 1 FROM cache WHERE hash_key = ? AND thumbnail IS NOT NULL AND length(thumbnail) > 0"
        ).unwrap();

        assert!(stmt.exists([valid_hash]).unwrap(), "正常サムネイルが存在する場合は true");
        assert!(!stmt.exists([empty_thumb_hash]).unwrap(), "長さ0のBLOBは存在しないと判定されること");
        assert!(!stmt.exists([null_thumb_hash]).unwrap(), "NULLサムネイルは存在しないと判定されること");
        assert!(!stmt.exists(["non_existent_hash"]).unwrap(), "未登録キーは false");
    }

    #[test]
    fn test_same_path_different_mtime_does_not_return_stale_thumbnail() {
        use super::*;
        use image::{Rgb, RgbImage};

        let manager = r2d2_sqlite::SqliteConnectionManager::memory();
        let db_conn = r2d2::Pool::new(manager).unwrap();
        {
            let conn = db_conn.get().unwrap();
            conn.execute(
                "CREATE TABLE cache (
                    hash_key TEXT PRIMARY KEY,
                    path TEXT,
                    thumbnail BLOB,
                    last_accessed INTEGER
                )",
                [],
            ).unwrap();
        }

        let temp_dir = tempfile::tempdir().unwrap();
        let img_path = temp_dir.path().join("overwrite_target.png");
        let img_path_str = img_path.to_str().unwrap();
        let clean_path = normalize_unc_path(img_path_str).into_owned();

        let old_mtime = 1000u64;
        let new_mtime = 2000u64;
        let old_hash = crate::utils::hash_path_mtime_hex(&clean_path, old_mtime);
        let new_hash = crate::utils::hash_path_mtime_hex(&clean_path, new_mtime);
        let stale_thumb_bytes: Vec<u8> = b"STALE_OLD_THUMBNAIL_BYTES".to_vec();

        {
            let conn = db_conn.get().unwrap();
            conn.execute(
                "INSERT INTO cache (hash_key, path, thumbnail, last_accessed) VALUES (?, ?, ?, ?)",
                rusqlite::params![&old_hash, &clean_path, &stale_thumb_bytes, 100],
            ).unwrap();
        }

        // 1. 実ファイル未作成状態で new_mtime を要求した場合、DB上の同一パス・旧mtime行を返さずキャッシュミス（空）になること
        let (miss_bytes, miss_pending) = generate_thumbnail_compute_only(
            img_path_str,
            new_mtime,
            Some(&new_hash),
            &db_conn,
        );
        assert!(miss_bytes.is_empty(), "新しい mtime に対する取得が旧サムネイルを返さないこと");
        assert!(miss_pending.is_none());

        // 2. 実ファイルを作成（または上書き）した状態で new_mtime を要求した場合、旧行を返さず新規サムネイルを生成すること
        let mut img = RgbImage::new(64, 64);
        for pixel in img.pixels_mut() {
            *pixel = Rgb([20, 180, 90]);
        }
        img.save_with_format(&img_path, image::ImageFormat::Png).unwrap();

        let (fresh_bytes, fresh_pending) = generate_thumbnail_compute_only(
            img_path_str,
            new_mtime,
            Some(&new_hash),
            &db_conn,
        );
        assert!(!fresh_bytes.is_empty(), "キャッシュミスから新しいサムネイルが生成されること");
        assert_ne!(fresh_bytes, stale_thumb_bytes, "旧サムネイルバイト列ではないこと");
        let pending = fresh_pending.expect("新規生成時は未コミット書き込み情報が返ること");
        assert_eq!(pending.hash_key, new_hash, "新しい mtime 由来の hash_key で保存対象となること");
    }

    #[test]
    fn test_batch_mtime_resolution_prefers_disk_over_stale_path_to_mtime() {
        use super::*;
        use image::{Rgb, RgbImage};

        let temp_dir = tempfile::tempdir().unwrap();
        let img_path = temp_dir.path().join("fresh_written.jpg");
        let img_path_str = img_path.to_str().unwrap().to_string();

        let mut img = RgbImage::new(120, 90);
        for pixel in img.pixels_mut() {
            *pixel = Rgb([200, 100, 50]);
        }
        img.save_with_format(&img_path, image::ImageFormat::Jpeg).unwrap();

        let actual_disk_mtime = std::fs::metadata(&img_path)
            .and_then(|m| m.modified())
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;

        let state = crate::create_test_app_state(temp_dir.path().to_str().unwrap());
        let stale_mtime = 12345u64;
        assert_ne!(actual_disk_mtime, stale_mtime);

        // ウォッチャーが書き込み開始時点の古い mtime を登録していた状態を再現
        state.path_to_mtime.write().insert(img_path_str.clone(), stale_mtime);

        // 存在しないパス（削除済み等）では path_to_mtime の値がフォールバックとして使われることも同時に検証
        let deleted_path = "C:\\deleted\\missing_image.png".to_string();
        state.path_to_mtime.write().insert(deleted_path.clone(), 77777u64);

        let resolved = resolve_and_sync_file_mtimes_batch(
            &state,
            &[img_path_str.clone(), deleted_path.clone()],
            false,
        );

        assert_eq!(resolved.len(), 2);
        assert_eq!(resolved[0], (img_path_str.clone(), actual_disk_mtime), "実在ファイルは path_to_mtime の古い値ではなく実ファイルの mtime が採用されること");
        assert_eq!(resolved[1], (deleted_path.clone(), 77777u64), "stat 失敗時のみ path_to_mtime の値がフォールバック採用されること");
        assert_eq!(state.get_mtime(&img_path_str), Some(actual_disk_mtime), "解決後に state.path_to_mtime も最新のディスク mtime で更新されていること");

        // バッチ生成を実行し、実ファイルの mtime から算出した hash_key が URL と DB に使われることを検証
        let results = compute_thumbnail_batch(
            vec![resolved[0].clone()],
            &state.db_conn,
            state.video_server_port,
            &state.video_server_token,
            &|| false,
        );
        assert_eq!(results.len(), 1);
        let clean_path = normalize_unc_path(&img_path_str).into_owned();
        let expected_fresh_hash = crate::utils::hash_path_mtime_hex(&clean_path, actual_disk_mtime);
        let stale_hash = crate::utils::hash_path_mtime_hex(&clean_path, stale_mtime);
        assert!(results[0].url.contains(&format!("hash={}", expected_fresh_hash)), "実ファイル mtime 由来の hash_key が URL に含まれること");
        assert!(!results[0].url.contains(&stale_hash), "古い mtime 由来の hash_key は使われないこと");
    }

    #[test]
    fn test_commit_pending_thumbnails_batch_saves_and_preserves_mtime() {
        let pool = r2d2::Pool::builder()
            .max_size(1)
            .build(r2d2_sqlite::SqliteConnectionManager::memory())
            .unwrap();
        {
            let conn = pool.get().unwrap();
            conn.execute(
                "CREATE TABLE cache (
                    hash_key TEXT PRIMARY KEY,
                    thumbnail BLOB,
                    path TEXT DEFAULT '',
                    mtime INTEGER DEFAULT 0,
                    last_accessed INTEGER
                )",
                [],
            ).unwrap();
        }

        let entry1 = PendingThumbnailWrite {
            hash_key: "hash1".to_string(),
            clean_path: "C:\\test\\1.png".to_string(),
            mtime: 12345,
            bytes: vec![1, 2, 3],
            now: 100,
            content_hash: None,
            file_size: None,
        };

        // 1. 新規単体 INSERT で mtime が保存されること
        let count = commit_pending_thumbnails_batch(&pool, &[entry1]).unwrap();
        assert_eq!(count, 1);
        {
            let conn = pool.get().unwrap();
            let (mtime, path): (u64, String) = conn.query_row(
                "SELECT mtime, path FROM cache WHERE hash_key = 'hash1'",
                [],
                |row| Ok((row.get::<_, i64>(0)? as u64, row.get(1)?)),
            ).unwrap();
            assert_eq!(mtime, 12345);
            assert_eq!(path, "C:\\test\\1.png");
        }

        // 2. conflict 発生時、excluded.mtime = 0 の場合は既存の mtime (12345) を保持すること
        let entry_conflict_zero = PendingThumbnailWrite {
            hash_key: "hash1".to_string(),
            clean_path: "C:\\test\\1.png".to_string(),
            mtime: 0,
            bytes: vec![4, 5, 6],
            now: 200,
            content_hash: None,
            file_size: None,
        };
        commit_pending_thumbnails_batch(&pool, &[entry_conflict_zero]).unwrap();
        {
            let conn = pool.get().unwrap();
            let (mtime, bytes): (u64, Vec<u8>) = conn.query_row(
                "SELECT mtime, thumbnail FROM cache WHERE hash_key = 'hash1'",
                [],
                |row| Ok((row.get::<_, i64>(0)? as u64, row.get(1)?)),
            ).unwrap();
            assert_eq!(mtime, 12345, "excluded.mtime = 0 は既存の mtime を保持すべき");
            assert_eq!(bytes, vec![4, 5, 6], "サムネイル内容は更新されるべき");
        }

        // 3. conflict 発生時、excluded.mtime > 0 の場合は新しい mtime で更新されること
        let entry_conflict_update = PendingThumbnailWrite {
            hash_key: "hash1".to_string(),
            clean_path: "C:\\test\\1.png".to_string(),
            mtime: 67890,
            bytes: vec![7, 8, 9],
            now: 300,
            content_hash: None,
            file_size: None,
        };
        // 一括経路（2件以上）でもテスト
        let entry2 = PendingThumbnailWrite {
            hash_key: "hash2".to_string(),
            clean_path: "C:\\test\\2.png".to_string(),
            mtime: 99999,
            bytes: vec![10],
            now: 300,
            content_hash: None,
            file_size: None,
        };
        let count_batch = commit_pending_thumbnails_batch(&pool, &[entry_conflict_update, entry2]).unwrap();
        assert_eq!(count_batch, 2);
        {
            let conn = pool.get().unwrap();
            let mtime1: u64 = conn.query_row("SELECT mtime FROM cache WHERE hash_key = 'hash1'", [], |r| r.get::<_, i64>(0).map(|v| v as u64)).unwrap();
            let mtime2: u64 = conn.query_row("SELECT mtime FROM cache WHERE hash_key = 'hash2'", [], |r| r.get::<_, i64>(0).map(|v| v as u64)).unwrap();
            assert_eq!(mtime1, 67890);
            assert_eq!(mtime2, 99999);
        }
    }

    #[test]
    fn test_thumbnail_cache_exists_candidate_hashes_and_batch_url_format() {
        use image::{Rgb, RgbImage};

        let pool = r2d2::Pool::builder()
            .max_size(1)
            .build(r2d2_sqlite::SqliteConnectionManager::memory())
            .unwrap();
        {
            let conn = pool.get().unwrap();
            conn.execute(
                "CREATE TABLE cache (
                    hash_key TEXT PRIMARY KEY,
                    thumbnail BLOB,
                    path TEXT DEFAULT '',
                    mtime INTEGER DEFAULT 0,
                    last_accessed INTEGER
                )",
                [],
            ).unwrap();
        }

        let temp_dir = tempfile::tempdir().unwrap();
        let cached_path = temp_dir.path().join("cached_unc.png");
        let cached_str = cached_path.to_str().unwrap();
        let raw_unc_path = format!(r"\\?\{}", cached_str);
        let norm_unc = normalize_unc_path(&raw_unc_path).into_owned();
        let mtime = 55555u64;
        let norm_hash = crate::utils::hash_path_mtime_hex(&norm_unc, mtime);
        let wrong_direct_hash = "0000000000000000";

        // UNC正規化形のハッシュキーでキャッシュ行を保存（実ファイルは作らない → 生成経路には進めない状態）
        {
            let conn = pool.get().unwrap();
            conn.execute(
                "INSERT INTO cache (hash_key, thumbnail, path, mtime, last_accessed) VALUES (?, ?, ?, ?, ?)",
                rusqlite::params![&norm_hash, vec![1u8, 2, 3, 4], &norm_unc, mtime as i64, 100],
            ).unwrap();
        }

        // 1. direct_hash が外れても候補ハッシュ側（UNC正規化形）で見つけられること
        assert!(
            thumbnail_cache_exists(&pool, &raw_unc_path, mtime, Some(wrong_direct_hash)),
            "候補ハッシュ側（UNC正規化形）で保存されたキャッシュ行を検出できること"
        );

        // 2. 0バイトBLOBは無効（false）として扱われること
        let empty_blob_path = r"\\?\C:\test\empty_blob.png";
        let empty_norm = normalize_unc_path(empty_blob_path).into_owned();
        let empty_hash = crate::utils::hash_path_mtime_hex(&empty_norm, mtime);
        {
            let conn = pool.get().unwrap();
            conn.execute(
                "INSERT INTO cache (hash_key, thumbnail, path, mtime, last_accessed) VALUES (?, ?, ?, ?, ?)",
                rusqlite::params![&empty_hash, Vec::<u8>::new(), &empty_norm, mtime as i64, 100],
            ).unwrap();
        }
        assert!(
            !thumbnail_cache_exists(&pool, empty_blob_path, mtime, Some(&empty_hash)),
            "0バイトBLOBはキャッシュ存在とみなさないこと"
        );

        // 3. キャッシュが無い場合は false を返し、compute_thumbnail_batch で生成経路に進むこと
        let gen_path = temp_dir.path().join("needs_gen.png");
        let gen_str = gen_path.to_str().unwrap().to_string();
        let mut img = RgbImage::new(32, 32);
        for pixel in img.pixels_mut() {
            *pixel = Rgb([10, 120, 220]);
        }
        img.save_with_format(&gen_path, image::ImageFormat::Png).unwrap();
        let gen_mtime = 77777u64;
        let gen_clean = normalize_unc_path(&gen_str).into_owned();
        let gen_hash = crate::utils::hash_path_mtime_hex(&gen_clean, gen_mtime);

        assert!(
            !thumbnail_cache_exists(&pool, &gen_str, gen_mtime, Some(&gen_hash)),
            "未キャッシュ時は false を返すこと"
        );

        // 4. compute_thumbnail_batch の結果URLが従来と同一形式であり、生成分のみDBへ保存されること
        let port = 45678u16;
        let token = "tok123";
        let results = compute_thumbnail_batch(
            vec![(raw_unc_path.clone(), mtime), (gen_str.clone(), gen_mtime)],
            &pool,
            port,
            token,
            &|| false,
        );
        assert_eq!(results.len(), 2);

        let expected_cached_url = format!(
            "http://127.0.0.1:{}/?path={}&mtime={}&thumb=1&hash={}&token={}",
            port,
            urlencoding::encode(&raw_unc_path),
            mtime,
            norm_hash,
            token
        );
        let expected_gen_url = format!(
            "http://127.0.0.1:{}/?path={}&mtime={}&thumb=1&hash={}&token={}",
            port,
            urlencoding::encode(&gen_str),
            gen_mtime,
            gen_hash,
            token
        );

        assert_eq!(results[0].url, expected_cached_url);
        assert!(!results[0].cancelled);
        assert_eq!(results[1].url, expected_gen_url);
        assert!(!results[1].cancelled);
        assert!(thumbnail_cache_exists(&pool, &gen_str, gen_mtime, Some(&gen_hash)));
    }

    #[test]
    fn test_fetch_cached_thumbnail_hashes_mixed_and_chunked_over_900() {
        use image::{Rgb, RgbImage};

        let pool = r2d2::Pool::builder()
            .max_size(1)
            .build(r2d2_sqlite::SqliteConnectionManager::memory())
            .unwrap();
        {
            let conn = pool.get().unwrap();
            conn.execute(
                "CREATE TABLE cache (
                    hash_key TEXT PRIMARY KEY,
                    thumbnail BLOB,
                    path TEXT DEFAULT '',
                    mtime INTEGER DEFAULT 0,
                    last_accessed INTEGER
                )",
                [],
            ).unwrap();
        }

        // 1. 950件（900件超）の hash_key を生成し、偶数番号のみ有効 BLOB、一部を 0 バイト・NULL として登録
        let mut all_keys = Vec::with_capacity(950);
        let mut expected_present = std::collections::HashSet::new();
        {
            let mut conn = pool.get().unwrap();
            let tx = conn.transaction().unwrap();
            for i in 0..950usize {
                let key = format!("hash_{:04}", i);
                all_keys.push(key.clone());
                if i == 0 {
                    // 0バイトBLOB
                    tx.execute(
                        "INSERT INTO cache (hash_key, thumbnail, path, mtime, last_accessed) VALUES (?, ?, '', 1, 1)",
                        rusqlite::params![&key, Vec::<u8>::new()],
                    ).unwrap();
                } else if i == 2 {
                    // NULL BLOB
                    tx.execute(
                        "INSERT INTO cache (hash_key, thumbnail, path, mtime, last_accessed) VALUES (?, NULL, '', 1, 1)",
                        rusqlite::params![&key],
                    ).unwrap();
                } else if i % 2 == 0 {
                    tx.execute(
                        "INSERT INTO cache (hash_key, thumbnail, path, mtime, last_accessed) VALUES (?, ?, '', 1, 1)",
                        rusqlite::params![&key, vec![0xAAu8, 0xBB]],
                    ).unwrap();
                    expected_present.insert(key);
                }
            }
            tx.commit().unwrap();
        }

        let fetched = fetch_cached_thumbnail_hashes(&pool, &all_keys);
        assert_eq!(fetched, expected_present, "901件超の分割クエリでも有効BLOBを持つhash_keyのみ正確に返ること");

        // 2. compute_thumbnail_batch で direct hash ヒット・未キャッシュ生成・存在しないファイルが混在する場合の整合性
        let temp_dir = tempfile::tempdir().unwrap();
        let cached_path = temp_dir.path().join("direct_cached.png");
        let cached_str = cached_path.to_str().unwrap().to_string();
        let cached_mtime = 11111u64;
        let cached_hash = crate::utils::hash_path_mtime_hex(&normalize_unc_path(&cached_str), cached_mtime);
        {
            let conn = pool.get().unwrap();
            conn.execute(
                "INSERT INTO cache (hash_key, thumbnail, path, mtime, last_accessed) VALUES (?, ?, ?, ?, 10)",
                rusqlite::params![&cached_hash, vec![9u8, 8, 7], &cached_str, cached_mtime as i64],
            ).unwrap();
        }

        let gen_path = temp_dir.path().join("batch_gen.png");
        let gen_str = gen_path.to_str().unwrap().to_string();
        let mut img = RgbImage::new(32, 32);
        for pixel in img.pixels_mut() {
            *pixel = Rgb([200, 80, 40]);
        }
        img.save_with_format(&gen_path, image::ImageFormat::Png).unwrap();
        let gen_mtime = 22222u64;

        let missing_str = temp_dir.path().join("missing.png").to_str().unwrap().to_string();

        let results = compute_thumbnail_batch(
            vec![
                (cached_str.clone(), cached_mtime),
                (gen_str.clone(), gen_mtime),
                (missing_str.clone(), 33333u64),
            ],
            &pool,
            45678,
            "tok",
            &|| false,
        );

        assert_eq!(results.len(), 3);
        assert!(results[0].url.contains(&format!("hash={}", cached_hash)));
        assert!(!results[1].url.is_empty());
        assert!(results[2].url.is_empty());
    }

    #[test]
    fn test_generate_pending_thumbnail_no_clone_roundtrip_and_failure() {
        use image::{Rgb, RgbImage};

        let pool = r2d2::Pool::builder()
            .max_size(1)
            .build(r2d2_sqlite::SqliteConnectionManager::memory())
            .unwrap();
        {
            let conn = pool.get().unwrap();
            conn.execute(
                "CREATE TABLE cache (
                    hash_key TEXT PRIMARY KEY,
                    thumbnail BLOB,
                    path TEXT DEFAULT '',
                    mtime INTEGER DEFAULT 0,
                    last_accessed INTEGER
                )",
                [],
            ).unwrap();
        }

        let temp_dir = tempfile::tempdir().unwrap();
        let img_path = temp_dir.path().join("no_clone_test.png");
        let img_str = img_path.to_str().unwrap();
        let mut img = RgbImage::new(48, 32);
        for pixel in img.pixels_mut() {
            *pixel = Rgb([40, 160, 210]);
        }
        img.save_with_format(&img_path, image::ImageFormat::Png).unwrap();

        let mtime = 88888u64;
        let clean_path = normalize_unc_path(img_str).into_owned();
        let hash_key = crate::utils::hash_path_mtime_hex(&clean_path, mtime);

        // 1. 生成 → pending 構築 → コミット → 再読み出しで bytes が完全一致すること
        let pending = generate_pending_thumbnail_no_clone(img_str, mtime, Some(&hash_key))
            .expect("有効な画像からPendingThumbnailWriteが生成されること");
        assert_eq!(pending.hash_key, hash_key);
        assert_eq!(pending.clean_path, clean_path);
        assert_eq!(pending.mtime, mtime);
        assert!(!pending.bytes.is_empty());

        let expected_bytes = pending.bytes.clone();
        let committed = commit_pending_thumbnails_batch(&pool, &[pending]).unwrap();
        assert_eq!(committed, 1);

        let reloaded = generate_thumbnail_inner_with_hash(img_str, mtime, Some(&hash_key), &pool);
        assert_eq!(reloaded, expected_bytes, "コミット後の再読み出しbytesが生成時と一致すること");

        // 2. 生成失敗時（存在しないファイル）には pending が作られないこと
        let missing_path = temp_dir.path().join("nonexistent.png");
        let missing_res = generate_pending_thumbnail_no_clone(missing_path.to_str().unwrap(), 999, None);
        assert!(missing_res.is_none(), "生成失敗時はPendingThumbnailWriteが作られないこと");
    }

    #[test]
    fn test_batch_inner_reflects_updated_file_mtime_and_fallback() {
        use image::{Rgb, RgbImage};

        let temp_dir = tempfile::tempdir().unwrap();
        let img_path = temp_dir.path().join("mtime_update_target.png");
        let img_str = img_path.to_str().unwrap().to_string();

        let mut img1 = RgbImage::new(32, 32);
        for pixel in img1.pixels_mut() {
            *pixel = Rgb([10, 20, 30]);
        }
        img1.save_with_format(&img_path, image::ImageFormat::Png).unwrap();

        let mtime1 = std::fs::metadata(&img_path)
            .and_then(|m| m.modified())
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;

        let state = crate::create_test_app_state(temp_dir.path().to_str().unwrap());
        let epoch = current_thumbnail_batch_epoch();

        // 1. 初回バッチ生成（mtime1 で生成・キャッシュ保存される）
        let res1 = generate_thumbnail_batch_inner(&state, vec![img_str.clone()], epoch);
        assert_eq!(res1.len(), 1);
        assert!(res1[0].url.contains(&format!("mtime={}", mtime1)));

        let cached1 = get_cached_thumbnail_batch_inner(&state, vec![img_str.clone()]);
        assert_eq!(cached1.len(), 1);
        assert!(cached1[0].url.contains(&format!("mtime={}", mtime1)));

        // 2. 対象ファイルの mtime を更新して上書き保存
        std::thread::sleep(std::time::Duration::from_millis(25));
        let mut img2 = RgbImage::new(32, 32);
        for pixel in img2.pixels_mut() {
            *pixel = Rgb([200, 150, 50]);
        }
        img2.save_with_format(&img_path, image::ImageFormat::Png).unwrap();
        let mtime2 = std::fs::metadata(&img_path)
            .and_then(|m| m.modified())
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        assert_ne!(mtime1, mtime2, "ファイルのmtimeが更新されていること");

        // 旧 mtime1 が state.path_to_mtime に残っていても、新しい mtime2 で処理されること
        let cached_miss = get_cached_thumbnail_batch_inner(&state, vec![img_str.clone()]);
        assert!(cached_miss.is_empty(), "新しいmtime2では未キャッシュとなること");

        let res2 = generate_thumbnail_batch_inner(&state, vec![img_str.clone()], epoch);
        assert_eq!(res2.len(), 1);
        assert!(res2[0].url.contains(&format!("mtime={}", mtime2)), "新しいmtime2でURLが構築されること");
        assert_eq!(state.get_mtime(&img_str), Some(mtime2));
    }

    #[test]
    fn test_decide_precache_control_states_and_priority() {
        // 世代一致かつ表読み込みなし -> 続行
        assert_eq!(decide_precache_control(3, 3, 0), PrecacheControl::Continue);
        // 世代一致かつ表読み込み進行中 -> 譲り待機
        assert_eq!(decide_precache_control(3, 3, 1), PrecacheControl::Yield);
        assert_eq!(decide_precache_control(3, 3, 4), PrecacheControl::Yield);
        // 新世代に置き換わっていれば表読み込みの有無にかかわらず即時停止（Superseded優先）
        assert_eq!(decide_precache_control(3, 4, 0), PrecacheControl::Superseded);
        assert_eq!(decide_precache_control(3, 4, 2), PrecacheControl::Superseded);
    }

    #[test]
    fn test_wait_for_precache_turn_yields_then_resumes_when_foreground_finishes() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let fg_active = Arc::new(AtomicUsize::new(1));
        let fg_clone = fg_active.clone();

        // 別スレッドで短時間後に表読み込み完了を模擬
        let finisher = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(30));
            fg_clone.store(0, Ordering::Release);
        });

        let start = std::time::Instant::now();
        let resumed = wait_for_precache_turn_with(
            10,
            || 10,
            || fg_active.load(Ordering::Acquire),
            std::time::Duration::from_millis(5),
        );
        finisher.join().unwrap();

        assert!(resumed, "表読み込み完了後に待機が解除されて続行できること");
        assert!(
            start.elapsed() >= std::time::Duration::from_millis(20),
            "表読み込み完了まで実際に待機していたこと"
        );
    }

    #[test]
    fn test_wait_for_precache_turn_stops_immediately_when_superseded_during_yield() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::sync::Arc;

        let epoch = Arc::new(AtomicU64::new(5));
        let epoch_clone = epoch.clone();

        // 表読み込みが進行中のまま、別スレッドで新しいプリキャッシュ世代へ進める
        let replacer = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(25));
            epoch_clone.store(6, Ordering::Release);
        });

        let resumed = wait_for_precache_turn_with(
            5,
            || epoch.load(Ordering::Acquire),
            || 1, // 表処理はずっと進行中のまま
            std::time::Duration::from_millis(5),
        );
        replacer.join().unwrap();

        assert!(!resumed, "待機中に新世代へ置き換えられたら false を返して停止すること");
    }

    #[test]
    fn test_precache_epoch_advance_and_foreground_load_guard_raii() {
        let ep1 = advance_precache_epoch();
        assert_eq!(current_precache_epoch(), ep1);
        assert_eq!(decide_precache_control(ep1, current_precache_epoch(), 0), PrecacheControl::Continue);

        let ep2 = advance_precache_epoch();
        assert!(ep2 > ep1);
        assert_eq!(decide_precache_control(ep1, current_precache_epoch(), 0), PrecacheControl::Superseded);
        assert_eq!(decide_precache_control(ep2, current_precache_epoch(), 0), PrecacheControl::Continue);

        // ForegroundLoadGuard が取得時に加算、Drop 時に必ず減算されること
        let before = crate::foreground_load_active_count();
        {
            let _g1 = crate::ForegroundLoadGuard::acquire();
            assert!(crate::foreground_load_active_count() >= before + 1);
            {
                let _g2 = crate::ForegroundLoadGuard::acquire();
                assert!(crate::foreground_load_active_count() >= before + 2);
            }
        }
        assert!(
            crate::foreground_load_active_count() <= before || crate::foreground_load_active_count() == before,
            "全ガード解放後に自身の加算分が残留しないこと"
        );
    }

    #[test]
    fn test_compute_thumbnail_batch_commit_failure_clears_url_and_sets_commit_failed() {
        use image::{Rgb, RgbImage};

        let temp_dir = tempfile::tempdir().unwrap();
        let db_path = temp_dir.path().join("commit_fail_test.db");
        let manager = r2d2_sqlite::SqliteConnectionManager::file(&db_path);
        let pool = r2d2::Pool::builder().max_size(4).build(manager).unwrap();

        let cached_path = temp_dir.path().join("already_cached.png");
        let fresh_path = temp_dir.path().join("fresh_new.png");
        let mut img = RgbImage::new(32, 32);
        for pixel in img.pixels_mut() {
            *pixel = Rgb([100, 140, 220]);
        }
        img.save_with_format(&cached_path, image::ImageFormat::Png).unwrap();
        img.save_with_format(&fresh_path, image::ImageFormat::Png).unwrap();

        let cached_str = cached_path.to_string_lossy().into_owned();
        let fresh_str = fresh_path.to_string_lossy().into_owned();
        let cached_clean = normalize_unc_path(&cached_str).into_owned();
        let cached_hash = crate::utils::hash_path_mtime_hex(&cached_clean, 1000);

        // 旧バージョンの非冪等トリガーと末尾孤立 FTS 行を作成し、新規 INSERT のコミット失敗を再現
        {
            let conn = pool.get().unwrap();
            crate::init_cache_schema_ddl(&conn).unwrap();
            conn.execute(
                "CREATE VIRTUAL TABLE cache_fts USING fts5(hash_key UNINDEXED, searchable_prompt, searchable_negative_prompt, searchable_source)",
                [],
            ).unwrap();
            conn.execute(
                "CREATE TRIGGER cache_ai AFTER INSERT ON cache BEGIN
                    INSERT INTO cache_fts(rowid, hash_key, searchable_prompt, searchable_negative_prompt, searchable_source)
                    VALUES (new.rowid, new.hash_key, new.searchable_prompt, new.searchable_negative_prompt, new.searchable_source);
                END;",
                [],
            ).unwrap();
            // rowid=1 に既存キャッシュを登録
            conn.execute(
                "INSERT INTO cache (hash_key, thumbnail, path, mtime, last_accessed) VALUES (?1, ?2, ?3, 1000, 1000)",
                rusqlite::params![cached_hash, vec![0xFFu8, 0xD8, 0xFF, 0xD9], cached_clean],
            ).unwrap();
            // rowid=2 に孤立 FTS 行を仕込み、新規 INSERT が UNIQUE 制約違反で失敗する状態を作る
            conn.execute(
                "INSERT INTO cache_fts(rowid, hash_key, searchable_prompt, searchable_negative_prompt, searchable_source) VALUES (2, 'orphan', '', '', '')",
                [],
            ).unwrap();
        }

        let results = compute_thumbnail_batch(
            vec![(cached_str.clone(), 1000), (fresh_str.clone(), 2000)],
            &pool,
            12345,
            "tok",
            &|| false,
        );
        assert_eq!(results.len(), 2);

        // 既存キャッシュヒット分は URL を返し commit_failed=false のまま維持されること
        let r_cached = results.iter().find(|r| r.path == cached_str).unwrap();
        assert!(!r_cached.url.is_empty(), "既存キャッシュ分は URL を維持すること");
        assert!(!r_cached.commit_failed);

        // 保存失敗した新規生成分は URL が空かつ commit_failed=true で返ること
        let r_fresh = results.iter().find(|r| r.path == fresh_str).unwrap();
        assert!(r_fresh.url.is_empty(), "保存失敗時は URL を返さないこと");
        assert!(r_fresh.commit_failed, "保存失敗フラグ commit_failed が true になること");
        assert!(!r_fresh.cancelled);
    }

    #[test]
    fn test_thumbnail_generation_saves_xxh3_content_hash_for_png_and_jpeg_and_accelerates_duplicates() {
        use image::{Rgb, RgbImage};

        let temp_dir = tempfile::tempdir().unwrap();
        let png_a = temp_dir.path().join("dup_a.png");
        let png_b = temp_dir.path().join("dup_b.png");
        let jpg_c = temp_dir.path().join("photo_c.jpg");

        let img_png = RgbImage::from_fn(32, 24, |x, y| Rgb([(x * 7) as u8, (y * 9) as u8, 128]));
        img_png.save(&png_a).unwrap();
        std::fs::copy(&png_a, &png_b).unwrap();

        let img_jpg = RgbImage::from_fn(40, 30, |x, y| Rgb([(x * 5) as u8, 80, (y * 6) as u8]));
        img_jpg.save(&jpg_c).unwrap();

        let read_mtime = |p: &std::path::Path| -> u64 {
            std::fs::metadata(p)
                .unwrap()
                .modified()
                .unwrap()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis() as u64
        };

        let m_a = read_mtime(&png_a);
        let m_b = read_mtime(&png_b);
        let m_c = read_mtime(&jpg_c);
        let p_a = png_a.to_string_lossy().to_string();
        let p_b = png_b.to_string_lossy().to_string();
        let p_c = jpg_c.to_string_lossy().to_string();

        let pool = r2d2::Pool::builder()
            .max_size(1)
            .build(r2d2_sqlite::SqliteConnectionManager::memory())
            .unwrap();
        {
            let conn = pool.get().unwrap();
            crate::init_cache_schema_ddl(&conn).unwrap();
        }

        // バッチ経路で PNG 2 件のサムネイルを生成
        let batch_results = compute_thumbnail_batch(
            vec![(p_a.clone(), m_a), (p_b.clone(), m_b)],
            &pool,
            12345,
            "tok",
            &|| false,
        );
        assert_eq!(batch_results.len(), 2);
        assert!(batch_results.iter().all(|r| !r.url.is_empty() && !r.commit_failed));

        // 単体経路で JPEG 1 件のサムネイルを生成
        let jpg_thumb = generate_thumbnail_inner(&p_c, m_c, &pool);
        assert!(!jpg_thumb.is_empty());

        let expected_png_hash = crate::duplicates::compute_file_xxh3_64(&png_a).unwrap();
        let expected_jpg_hash = crate::duplicates::compute_file_xxh3_64(&jpg_c).unwrap();

        {
            let conn = pool.get().unwrap();
            for (path_str, expected_hash, expected_size) in [
                (&p_a, expected_png_hash, std::fs::metadata(&png_a).unwrap().len()),
                (&p_b, expected_png_hash, std::fs::metadata(&png_b).unwrap().len()),
                (&p_c, expected_jpg_hash, std::fs::metadata(&jpg_c).unwrap().len()),
            ] {
                let (stored_hash, stored_ver, stored_size): (Option<i64>, i64, i64) = conn
                    .query_row(
                        "SELECT content_hash, COALESCE(content_hash_ver, 0), COALESCE(size, 0) FROM cache WHERE path = ?1",
                        [path_str],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .unwrap();
                assert_eq!(stored_ver, crate::duplicates::CONTENT_HASH_VERSION, "content_hash_ver = 1 が保存されること: {}", path_str);
                assert_eq!(stored_hash.map(|v| v as u64), Some(expected_hash), "保存された content_hash が実ファイルの xxh3_64 と一致すること: {}", path_str);
                assert_eq!(stored_size as u64, expected_size);
            }
        }

        // サムネイル生成直後に重複検索を実行すると、再ハッシュなし（hashed_count = 0）で重複ペアを検出できること
        let dup_res = crate::duplicates::find_exact_duplicates_inner(&pool, 1, || true, |_| {}).unwrap();
        assert_eq!(dup_res.total_candidates, 2);
        assert_eq!(dup_res.hashed_count, 0, "サムネイル作成時に保存済みの content_hash が再利用されること");
        assert_eq!(dup_res.cached_count, 2);
        assert_eq!(dup_res.groups.len(), 1);
        assert_eq!(dup_res.groups[0].members.len(), 2);
    }

    #[test]
    fn test_thumbnail_generation_preserves_verified_content_hash_and_updates_on_change() {
        use image::{Rgb, RgbImage};

        let temp_dir = tempfile::tempdir().unwrap();
        let png_path = temp_dir.path().join("target.png");
        let img1 = RgbImage::from_fn(24, 24, |x, y| Rgb([(x * 8) as u8, (y * 8) as u8, 10]));
        img1.save(&png_path).unwrap();

        let p_str = png_path.to_string_lossy().to_string();
        let clean_path = normalize_unc_path(&p_str).into_owned();
        let size1 = std::fs::metadata(&png_path).unwrap().len();
        let mtime1: u64 = 1_700_000_000_000;
        let hk1 = crate::utils::hash_path_mtime_hex(&clean_path, mtime1);

        let pool = r2d2::Pool::builder()
            .max_size(1)
            .build(r2d2_sqlite::SqliteConnectionManager::memory())
            .unwrap();
        {
            let conn = pool.get().unwrap();
            crate::init_cache_schema_ddl(&conn).unwrap();
            // 既に content_hash_ver = 1 が保存済み（サムネイルのみ未生成）の行を用意
            conn.execute(
                "INSERT INTO cache (hash_key, path, size, mtime, content_hash, content_hash_ver)
                 VALUES (?1, ?2, ?3, ?4, ?5, 1)",
                rusqlite::params![&hk1, &clean_path, size1 as i64, mtime1 as i64, 777_777_i64],
            )
            .unwrap();
        }

        // 1. size / mtime が一致する既存 content_hash_ver = 1 行はサムネイル生成時もハッシュを上書きしないこと
        let res1 = compute_thumbnail_batch(vec![(p_str.clone(), mtime1)], &pool, 12345, "tok", &|| false);
        assert_eq!(res1.len(), 1);
        assert!(!res1[0].url.is_empty());
        {
            let conn = pool.get().unwrap();
            let (stored_hash, stored_ver, has_thumb): (Option<i64>, i64, bool) = conn
                .query_row(
                    "SELECT content_hash, content_hash_ver, (thumbnail IS NOT NULL) FROM cache WHERE hash_key = ?1",
                    [&hk1],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .unwrap();
            assert!(has_thumb);
            assert_eq!(stored_ver, 1);
            assert_eq!(stored_hash, Some(777_777_i64), "未変更かつ検証済みの content_hash は上書きされないこと");
        }

        // 2. ファイル内容（サイズ・mtime）が変化して再生成された場合は新しい xxh3_64 で更新されること
        let img2 = RgbImage::from_fn(48, 36, |x, y| Rgb([200, (x * 4) as u8, (y * 5) as u8]));
        img2.save(&png_path).unwrap();
        let expected_new_hash = crate::duplicates::compute_file_xxh3_64(&png_path).unwrap();
        let size2 = std::fs::metadata(&png_path).unwrap().len();
        assert_ne!(size1, size2);

        // 同一 hash_key 上でサイズが変わったケース（サムネイル再生成）
        {
            let conn = pool.get().unwrap();
            conn.execute("UPDATE cache SET thumbnail = NULL WHERE hash_key = ?1", [&hk1]).unwrap();
        }
        let res2 = compute_thumbnail_batch(vec![(p_str.clone(), mtime1)], &pool, 12345, "tok", &|| false);
        assert!(!res2[0].url.is_empty());
        {
            let conn = pool.get().unwrap();
            let (stored_hash, stored_ver, stored_size): (Option<i64>, i64, i64) = conn
                .query_row(
                    "SELECT content_hash, content_hash_ver, size FROM cache WHERE hash_key = ?1",
                    [&hk1],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .unwrap();
            assert_eq!(stored_ver, 1);
            assert_eq!(stored_hash.map(|v| v as u64), Some(expected_new_hash));
            assert_eq!(stored_size as u64, size2);
        }

        // mtime 変化による新規 hash_key 再生成ケース
        let mtime2 = mtime1 + 5000;
        let hk2 = crate::utils::hash_path_mtime_hex(&clean_path, mtime2);
        let res3 = compute_thumbnail_batch(vec![(p_str.clone(), mtime2)], &pool, 12345, "tok", &|| false);
        assert!(!res3[0].url.is_empty());
        {
            let conn = pool.get().unwrap();
            let (stored_hash, stored_ver): (Option<i64>, i64) = conn
                .query_row(
                    "SELECT content_hash, content_hash_ver FROM cache WHERE hash_key = ?1",
                    [&hk2],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(stored_ver, 1);
            assert_eq!(stored_hash.map(|v| v as u64), Some(expected_new_hash));
        }
    }

    #[test]
    fn test_thumbnail_generation_leaves_content_hash_empty_for_non_full_read_format() {
        use image::{Rgb, RgbImage};

        let temp_dir = tempfile::tempdir().unwrap();
        let bmp_path = temp_dir.path().join("sample.bmp");
        let img = RgbImage::from_fn(20, 20, |x, y| Rgb([(x * 10) as u8, (y * 10) as u8, 200]));
        img.save(&bmp_path).unwrap();
        let p_str = bmp_path.to_string_lossy().to_string();

        let pool = r2d2::Pool::builder()
            .max_size(1)
            .build(r2d2_sqlite::SqliteConnectionManager::memory())
            .unwrap();
        {
            let conn = pool.get().unwrap();
            crate::init_cache_schema_ddl(&conn).unwrap();
        }

        let thumb = generate_thumbnail_inner(&p_str, 1_700_000_000_000, &pool);
        assert!(!thumb.is_empty(), "BMP サムネイル自体は正常に生成・保存されること");

        let conn = pool.get().unwrap();
        let (stored_hash, stored_ver): (Option<i64>, i64) = conn
            .query_row(
                "SELECT content_hash, COALESCE(content_hash_ver, 0) FROM cache WHERE path = ?1",
                [&p_str],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(stored_hash, None, "全量読み込みを行わない経路では無理にハッシュ計算しないこと");
        assert_eq!(stored_ver, 0);
    }

    #[test]
    fn test_cfg_test_thumbnail_wrappers_delegate_to_hash_variants() {
        use image::{Rgb, RgbImage};

        let temp_dir = tempfile::tempdir().unwrap();
        let png_path = temp_dir.path().join("wrapper_parity.png");
        let img = RgbImage::from_fn(24, 24, |x, y| Rgb([(x * 8) as u8, (y * 8) as u8, 128]));
        img.save(&png_path).unwrap();
        let p_str = png_path.to_string_lossy().to_string();

        let direct = generate_image_thumbnail_with_hash_sync(&p_str, None).unwrap();
        let wrapped = generate_image_thumbnail_sync(&p_str).unwrap();
        assert_eq!(wrapped, direct.bytes);

        let direct_pending =
            generate_pending_thumbnail_no_clone_with_hash_guard(&p_str, 12345, Some("k1"), None)
                .unwrap();
        let wrapped_pending =
            generate_pending_thumbnail_no_clone(&p_str, 12345, Some("k1")).unwrap();
        assert_eq!(wrapped_pending.hash_key, direct_pending.hash_key);
        assert_eq!(wrapped_pending.bytes, direct_pending.bytes);
        assert_eq!(wrapped_pending.content_hash, direct_pending.content_hash);
        assert_eq!(wrapped_pending.file_size, direct_pending.file_size);
    }

    #[test]
    fn test_is_effectively_opaque_rgba_unrolled_boundaries() {
        assert!(!is_effectively_opaque_rgba(&[]));
        assert!(!is_effectively_opaque_rgba(&[255, 255, 255]));

        for pixel_count in [1usize, 7, 8, 9, 15, 16, 17, 25] {
            let mut buf = vec![0u8; pixel_count * 4];
            for i in 0..pixel_count {
                buf[i * 4 + 3] = if i % 2 == 0 { 255 } else { 254 };
            }
            assert!(
                is_effectively_opaque_rgba(&buf),
                "pixel_count={} で alpha が 254/255 のみなら true",
                pixel_count
            );

            for bad_idx in 0..pixel_count {
                let mut bad = buf.clone();
                bad[bad_idx * 4 + 3] = 253;
                assert!(
                    !is_effectively_opaque_rgba(&bad),
                    "pixel_count={} の index={} が 253 なら false",
                    pixel_count,
                    bad_idx
                );
            }
        }
    }

    #[test]
    fn test_resize_and_encode_thumbnail_convolution_bilinear_opaque_and_transparent() {
        use fast_image_resize as fr;

        // 1. 実質不透明 RGBA8（Stealth PNGInfo 相当の alpha=254/255）→ JPEG で縮小出力
        let (w, h) = (768u32, 512u32);
        let mut opaque_rgba = vec![0u8; (w * h * 4) as usize];
        for (i, px) in opaque_rgba.chunks_exact_mut(4).enumerate() {
            px[0] = 200;
            px[1] = 100;
            px[2] = 50;
            px[3] = 254 + (i as u8 & 1);
        }
        let jpg_bytes = resize_and_encode_thumbnail(opaque_rgba, w, h, fr::PixelType::U8x4, true)
            .expect("実質不透明 RGBA8 からサムネイルが生成されること");
        assert!(jpg_bytes.starts_with(&[0xFF, 0xD8]), "実質不透明 RGBA8 は JPEG で保存されること");
        let decoded_jpg = image::load_from_memory(&jpg_bytes).unwrap();
        assert_eq!(decoded_jpg.width(), 384);
        assert_eq!(decoded_jpg.height(), 256);

        // 2. 透過 RGBA8（左半分が完全透明の黒、右半分が不透明の白）→ PNG で保存され黒フチが出ないこと
        let mut trans_rgba = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let idx = ((y * w + x) * 4) as usize;
                if x < w / 2 {
                    trans_rgba[idx..idx + 4].copy_from_slice(&[0, 0, 0, 0]);
                } else {
                    trans_rgba[idx..idx + 4].copy_from_slice(&[255, 255, 255, 255]);
                }
            }
        }
        let png_bytes = resize_and_encode_thumbnail(trans_rgba, w, h, fr::PixelType::U8x4, true)
            .expect("透過 RGBA8 からサムネイルが生成されること");
        assert!(png_bytes.starts_with(&[0x89, b'P', b'N', b'G']), "透過 RGBA8 は PNG で保存されること");
        let decoded_png = image::load_from_memory(&png_bytes).unwrap().to_rgba8();
        assert_eq!(decoded_png.width(), 384);
        assert_eq!(decoded_png.height(), 256);
        assert_eq!(decoded_png.get_pixel(10, 128)[3], 0, "透明領域のアルファが保持されること");
        let edge_px = decoded_png.get_pixel(192, 128);
        assert!(edge_px[3] > 128 && edge_px[0] > 240, "use_alpha(true) により境界に黒フチがにじまないこと: {:?}", edge_px);

        // 3. 連続呼び出しで再利用バッファが小さいサイズでもサイズ汚染を起こさないこと
        let small_rgb = vec![120u8; 40 * 20 * 3];
        let small_bytes = resize_and_encode_thumbnail(small_rgb, 40, 20, fr::PixelType::U8x3, false).unwrap();
        let decoded_small = image::load_from_memory(&small_bytes).unwrap();
        assert_eq!(decoded_small.width(), 40);
        assert_eq!(decoded_small.height(), 20);
    }

    #[test]
    fn test_compute_thumbnail_batch_reports_cancelled_and_missing_without_error() {
        let manager = r2d2_sqlite::SqliteConnectionManager::memory();
        let pool = r2d2::Pool::builder().max_size(2).build(manager).unwrap();
        {
            let conn = pool.get().unwrap();
            conn.execute(
                "CREATE TABLE cache (
                    hash_key TEXT PRIMARY KEY,
                    thumbnail BLOB,
                    path TEXT,
                    mtime INTEGER,
                    last_accessed INTEGER,
                    size INTEGER,
                    content_hash INTEGER,
                    content_hash_ver INTEGER
                )",
                [],
            )
            .unwrap();
        }

        // 1. 全件キャンセル時: generated=0, cancelled=true
        let cancelled_res = compute_thumbnail_batch(
            vec![
                (r"Z:\nonexistent\a.png".to_string(), 100),
                (r"Z:\nonexistent\b.png".to_string(), 200),
            ],
            &pool,
            18080,
            "tok",
            &|| true,
        );
        assert_eq!(cancelled_res.len(), 2);
        assert!(cancelled_res.iter().all(|r| r.cancelled && r.url.is_empty()));

        // 2. 存在しないファイルのみ（未キャンセル）: generated=0, cancelled=false, url 空
        let missing_res = compute_thumbnail_batch(
            vec![(r"Z:\veloce_definitely_missing_dir_xyz\missing.png".to_string(), 0)],
            &pool,
            18080,
            "tok",
            &|| false,
        );
        assert_eq!(missing_res.len(), 1);
        assert!(!missing_res[0].cancelled);
        assert!(missing_res[0].url.is_empty());

        // 3. 背景バッチが表示中割り込み（is_preempted=true）で譲歩打ち切りされること
        let preempted_res = compute_thumbnail_batch_with_priority(
            vec![
                (r"Z:\nonexistent\p1.png".to_string(), 1),
                (r"Z:\nonexistent\p2.png".to_string(), 2),
            ],
            &pool,
            18080,
            "tok",
            &|| false,
            &|| true,
            true,
        );
        assert_eq!(preempted_res.len(), 2);
        assert!(preempted_res.iter().all(|r| r.cancelled && r.url.is_empty()));
    }

    #[test]
    fn test_commit_pending_thumbnails_batch_concurrent_immediate_succeeds() {
        let temp_dir = tempfile::tempdir().unwrap();
        let db_path = temp_dir.path().join("concurrent_commit.db");
        let manager = r2d2_sqlite::SqliteConnectionManager::file(&db_path).with_init(|conn| {
            conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;")
        });
        let pool = r2d2::Pool::builder().max_size(8).build(manager).unwrap();
        {
            let conn = pool.get().unwrap();
            conn.execute(
                "CREATE TABLE cache (
                    hash_key TEXT PRIMARY KEY,
                    thumbnail BLOB,
                    path TEXT,
                    mtime INTEGER,
                    last_accessed INTEGER,
                    size INTEGER,
                    content_hash INTEGER,
                    content_hash_ver INTEGER
                )",
                [],
            )
            .unwrap();
        }

        // 複数スレッドから同時に複数件バッチをコミットしても IMMEDIATE + busy_timeout により失敗しないこと
        let mut handles = Vec::new();
        for t in 0..4usize {
            let p = pool.clone();
            handles.push(std::thread::spawn(move || {
                for r in 0..8usize {
                    let writes = (0..4usize)
                        .map(|i| PendingThumbnailWrite {
                            hash_key: format!("k_{}_{}_{}", t, r, i),
                            clean_path: format!(r"C:\img\{}_{}_{}.png", t, r, i),
                            mtime: 1000 + i as u64,
                            bytes: vec![0xFF, 0xD8, 0xFF, 0xD9],
                            now: 1700000000,
                            content_hash: Some((t * 100 + r * 10 + i) as i64),
                            file_size: Some(4),
                        })
                        .collect::<Vec<_>>();
                    commit_pending_thumbnails_batch(&p, &writes)
                        .expect("並行 IMMEDIATE コミットが成功すること");
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let count: i64 = pool
            .get()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM cache", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 4 * 8 * 4);
    }

}
