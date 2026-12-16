//! # Veloce - Exact Duplicate File Detection (duplicates.rs)
//!
//! ライブラリ全体（SQLite `cache` テーブル）を対象とした完全一致ベースの重複ファイル検出モジュール。
//!
//! ## 処理パイプライン
//! 1. **サイズ事前絞り込み**: `cache` から `size > 0` かつ同一サイズが2件以上存在する候補行のみを抽出する（全件ハッシュ走査を行わない）。
//! 2. **パス重複排除と実ファイル確認**: 正規化パス単位で最新行へ集約し、ディスク上に存在しないファイルはキャッシュ行を削除せずスキップする。
//! 3. **ストリーミング `xxh3_64` ハッシュ計算とキャッシュ再利用**:
//!    - `content_hash_ver == 1` かつディスク上の `size` / `mtime` が DB 行と一致する場合は保存済み `content_hash` を再利用する。
//!    - 未検証行（旧実装の `content_hash` を含む）または `size` / `mtime` 食い違い時は実ファイルを正として 64KiB チャンクで `xxh3_64` を計算し、`hash_key` を破壊せずに DB 行へ保存する。
//! 4. **Rayon 並列処理とフォアグラウンド譲り**: チャンク境界で `foreground_load_active_count()` を監視し、表のフォルダ読み込み中はプリキャッシュと同一の方式で待機する。
//! 5. **グループ化と無視除外**: `(size, content_hash)` で2件以上のグループを構築し、メンバー集合から決定的に算出した `group_signature` が `dup_ignored` (`mode = 'exact'`) に登録済みのグループを除外する。

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::state::AppState;
use crate::utils::{hash_path_mtime_hex, strip_unc_prefix};

/// 現在の `content_hash` 算出アルゴリズム世代番号（`xxh3_64` ストリーミングハッシュ）。
/// 旧実装が書き込んだ算出方式不明の `content_hash`（`content_hash_ver = 0` または `NULL`）と区別する。
pub const CONTENT_HASH_VERSION: i64 = 1;

/// 完全一致重複検出の `dup_ignored.mode` 識別子。
pub const EXACT_DUPLICATE_MODE: &str = "exact";

/// `stat` パスの並列チャンクサイズ。
const STAT_CHUNK_SIZE: usize = 256;

/// ハッシュ計算および DB バッチコミットの並列チャンクサイズ。
const HASH_CHUNK_SIZE: usize = 64;

/// ファイル内容のストリーミング読み取りバッファ長（64 KiB）。
const HASH_READ_BUFFER_SIZE: usize = 64 * 1024;

/// 重複スキャンの最新世代番号。新規実行またはキャンセル時にインクリメントする。
static DUPLICATE_SCAN_EPOCH: AtomicU64 = AtomicU64::new(0);

/// 現在の重複スキャン世代番号を返す。
pub(crate) fn current_duplicate_scan_epoch() -> u64 {
    DUPLICATE_SCAN_EPOCH.load(Ordering::Acquire)
}

/// 重複スキャン世代番号を1つ進め、進行中の旧スキャンへ停止を通知する。
pub(crate) fn advance_duplicate_scan_epoch() -> u64 {
    DUPLICATE_SCAN_EPOCH.fetch_add(1, Ordering::AcqRel) + 1
}

/// チャンク境界でフォアグラウンド読み込みへの譲り待機と世代キャンセル確認を行う。
fn wait_for_duplicate_scan_turn(my_epoch: u64) -> bool {
    crate::thumbnail::wait_for_precache_turn_with(
        my_epoch,
        current_duplicate_scan_epoch,
        crate::foreground_load_active_count,
        Duration::from_millis(50),
    )
}

/// UI へ通知する重複検出の進捗ペイロード。
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateScanProgress {
    pub scan_id: u64,
    pub processed: usize,
    pub total: usize,
    pub phase: String,
}

/// 重複グループに属する個別ファイル情報。
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateMember {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub mtime: u64,
    #[serde(default)]
    pub ctime: Option<u64>,
    pub width: u32,
    pub height: u32,
    pub has_thumbnail_cache: bool,
    pub hash_key: String,
}

/// 同一内容（`(size, content_hash)` 一致）を持つファイル群の重複グループ。
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroup {
    pub group_signature: String,
    pub content_hash: String,
    pub size: u64,
    pub members: Vec<DuplicateMember>,
}

/// 完全一致重複検出コマンドの実行結果。
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateScanResult {
    pub scan_id: u64,
    pub cancelled: bool,
    pub total_candidates: usize,
    pub hashed_count: usize,
    pub cached_count: usize,
    pub skipped_missing_count: usize,
    pub ignored_group_count: usize,
    pub groups: Vec<DuplicateGroup>,
}

#[derive(Clone, Debug)]
struct CandidateRow {
    hash_key: String,
    path: String,
    size: u64,
    mtime: u64,
    width: u32,
    height: u32,
    has_thumbnail_cache: bool,
    content_hash: Option<i64>,
    content_hash_ver: i64,
}

#[derive(Clone, Debug)]
struct StattedCandidate {
    cand: CandidateRow,
    disk_size: u64,
    disk_mtime: u64,
    disk_ctime: Option<u64>,
    canonical_key: String,
}

#[derive(Clone, Debug)]
struct HashDbUpdate {
    old_hash_key: String,
    new_hash_key: String,
    disk_size: u64,
    disk_mtime: u64,
    content_hash: i64,
    drifted: bool,
}

#[derive(Debug)]
enum ChunkItemOutcome {
    Missing,
    LoneSurvivor,
    Cached {
        member: DuplicateMember,
        content_hash: u64,
    },
    Hashed {
        member: DuplicateMember,
        content_hash: u64,
        db_update: HashDbUpdate,
    },
}

/// 先頭の `\\?\UNC\`（大文字・小文字非区別）または `\\?\` 接頭辞を安全に除去する。
/// バイト位置決め打ちのスライスを行わず `strip_prefix` と `chars()` のみで処理するため、
/// 日本語や 4 バイト UTF-8 文字を含むパスでも文字境界違反による panic を起こさない。
fn strip_extended_unc_prefix(unified: &str) -> (Cow<'_, str>, bool) {
    if let Some(after_ext) = unified.strip_prefix(r"\\?\") {
        let mut chars = after_ext.chars();
        let is_unc = matches!(chars.next(), Some('u' | 'U'))
            && matches!(chars.next(), Some('n' | 'N'))
            && matches!(chars.next(), Some('c' | 'C'))
            && matches!(chars.next(), Some('\\'));
        if is_unc {
            return (Cow::Owned(format!("\\\\{}", chars.as_str())), true);
        }
        return (Cow::Borrowed(after_ext), true);
    }
    (Cow::Borrowed(unified), false)
}

/// 比較・署名生成用にファイルパスを正規化する。
/// - `\\?\UNC\` / `\\?\` 接頭辞の安全な除去（`strip_prefix` / `chars()` ベース）
/// - `/` を `\` へ統一し、連続区切り文字を 1 つに圧縮
/// - `\\?\E:\...`、`\\?\E\...`、`E:\...`、`E:...` の各形式を `e:\...` へ統一（`E:` / `E:\` 等は `e:\`）
/// - `.` および `..` セグメントをルート境界を超えない範囲で畳み込み
/// - 全体を小文字化（Windows の大文字・小文字非区別比較に対応）
pub fn normalize_duplicate_path_key(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let unified = trimmed.replace('/', "\\");
    let (stripped, had_extended_prefix) = strip_extended_unc_prefix(&unified);

    let mut head_chars = stripped.chars();
    let first = head_chars.next();
    let second = head_chars.next();
    let drive_and_rest: Option<(char, &str)> = match (first, second) {
        // 通常ドライブ形式: `E:\...`, `E:...`, `E:`
        (Some(d), Some(':')) if d.is_ascii_alphabetic() => {
            Some((d.to_ascii_lowercase(), head_chars.as_str()))
        }
        // `\\?\E\...` のように拡張接頭辞直後にコロンが欠落したドライブ形式
        (Some(d), Some('\\')) if had_extended_prefix && d.is_ascii_alphabetic() => {
            Some((d.to_ascii_lowercase(), head_chars.as_str()))
        }
        // `\\?\E` のように拡張接頭辞直後にドライブ文字単体のみがある形式
        (Some(d), None) if had_extended_prefix && d.is_ascii_alphabetic() => {
            Some((d.to_ascii_lowercase(), ""))
        }
        _ => None,
    };

    // Windows ドライブパス (`d:7.mp4`, `d:\7.mp4`, `\\?\E\...`, `d:`, `d:\`)
    if let Some((drive, rest)) = drive_and_rest {
        let mut segments: Vec<String> = Vec::new();
        for seg in rest.split('\\') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." {
                segments.pop();
            } else {
                segments.push(seg.to_lowercase());
            }
        }
        if segments.is_empty() {
            return format!("{}:\\", drive);
        }
        return format!("{}:\\{}", drive, segments.join("\\"));
    }

    // UNC ネットワークパス (`\\server\share\...`)
    if stripped.starts_with(r"\\") {
        let rest = stripped.trim_start_matches('\\');
        let mut iter = rest.split('\\').filter(|s| !s.is_empty());
        let server = match iter.next() {
            Some(s) => s.to_lowercase(),
            None => return String::new(),
        };
        let share = match iter.next() {
            Some(s) => s.to_lowercase(),
            None => return format!("\\\\{}", server),
        };
        let mut segments: Vec<String> = Vec::new();
        for seg in iter {
            if seg == "." {
                continue;
            }
            if seg == ".." {
                segments.pop();
            } else {
                segments.push(seg.to_lowercase());
            }
        }
        if segments.is_empty() {
            return format!("\\\\{}\\{}", server, share);
        }
        return format!("\\\\{}\\{}\\{}", server, share, segments.join("\\"));
    }

    // その他のパス（ルート相対 `\a\b` または相対パス）
    let is_rooted = stripped.starts_with('\\');
    let mut segments: Vec<String> = Vec::new();
    for seg in stripped.split('\\') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if !segments.is_empty() && segments.last().map(|s| s.as_str()) != Some("..") {
                segments.pop();
            } else if !is_rooted {
                segments.push("..".to_string());
            }
        } else {
            segments.push(seg.to_lowercase());
        }
    }
    if is_rooted {
        if segments.is_empty() {
            "\\".to_string()
        } else {
            format!("\\{}", segments.join("\\"))
        }
    } else {
        segments.join("\\")
    }
}

/// パスがドライブ相対表記（`d:foo`）、`\\?\` 拡張接頭辞、`/` 混在、連続区切り文字、
/// または `.` / `..` セグメント等の非正規表記を含むか判定する。
/// 重複排除時にクリーンな通常絶対パスを優先採用するために使用する。
fn is_non_canonical_path_form(path: &str) -> bool {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.starts_with(r"\\?\") || trimmed.contains('/') {
        return true;
    }
    let mut chars = trimmed.chars();
    if let (Some(d), Some(':')) = (chars.next(), chars.next()) {
        if d.is_ascii_alphabetic() {
            let after_colon = chars.as_str();
            let rest = if after_colon.is_empty() {
                ""
            } else if let Some(after_slash) = after_colon.strip_prefix('\\') {
                after_slash
            } else {
                return true;
            };
            if rest.contains("\\\\") {
                return true;
            }
            return rest.split('\\').any(|seg| seg == "." || seg == "..");
        }
    }
    if let Some(rest) = trimmed.strip_prefix(r"\\") {
        if rest.contains("\\\\") {
            return true;
        }
        return rest.split('\\').any(|seg| seg == "." || seg == "..");
    }
    true
}

/// 実ファイルが存在する場合は `std::fs::canonicalize` を通した実体パスで同一判定キーを返す。
/// 存在しない・アクセス不可等で canonicalize に失敗した場合は安全に `normalize_duplicate_path_key` へフォールバックする。
fn resolve_canonical_identity_key(path: &str) -> String {
    if let Ok(canon) = std::fs::canonicalize(path) {
        if let Some(s) = canon.to_str() {
            let key = normalize_duplicate_path_key(s);
            if !key.is_empty() {
                return key;
            }
        }
    }
    normalize_duplicate_path_key(path)
}

/// 重複グループのメンバー集合から安定した署名文字列を算出する。
/// パスの並び順・区切り文字・大文字小文字の違いに影響されず、メンバー集合が一致すれば常に同一値を返す。
pub fn compute_group_signature(member_paths: &[String]) -> String {
    let mut normalized: Vec<String> = member_paths
        .iter()
        .map(|p| normalize_duplicate_path_key(p))
        .filter(|p| !p.is_empty())
        .collect();
    normalized.sort();
    normalized.dedup();
    let joined = normalized.join("\n");
    let digest = xxhash_rust::xxh3::xxh3_64(joined.as_bytes());
    format!("v1:{}:{:016x}", normalized.len(), digest)
}

/// 指定ファイルの内容を 64KiB バッファでストリーミング読み込みし、`xxh3_64` ダイジェストを算出する。
pub fn compute_file_xxh3_64<P: AsRef<std::path::Path>>(path: P) -> std::io::Result<u64> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = xxhash_rust::xxh3::Xxh3::new();
    let mut buf = vec![0u8; HASH_READ_BUFFER_SIZE];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.digest())
}

/// パスからファイル名部分を抽出する。
fn extract_file_name(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| path.to_string())
}

/// ディスク上の通常ファイルの `(size, mtime_ms, ctime_ms)` を取得する。
/// 作成日時が取得できないファイルシステムでは `ctime_ms` は `None` とする。
/// 存在しない・ディレクトリ・メタデータ取得失敗時は `None` を返す。
fn read_disk_file_stat(path: &str) -> Option<(u64, u64, Option<u64>)> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let size = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let ctime = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .filter(|&ms| ms > 0);
    Some((size, mtime, ctime))
}

/// `cache` テーブルからサイズ事前絞り込み済みの候補行と、無視済みグループ署名集合を読み込む。
fn load_candidates_and_ignored(
    conn: &rusqlite::Connection,
) -> Result<(Vec<CandidateRow>, HashSet<String>), String> {
    let mut stmt = conn
        .prepare(
            "SELECT
                hash_key,
                path,
                size,
                mtime,
                width,
                height,
                (thumbnail IS NOT NULL) AS has_thumb,
                content_hash,
                COALESCE(content_hash_ver, 0) AS content_hash_ver
             FROM cache
             WHERE size > 0
               AND path IS NOT NULL
               AND path != ''
               AND size IN (
                 SELECT size
                 FROM cache
                 WHERE size > 0 AND path IS NOT NULL AND path != ''
                 GROUP BY size
                 HAVING COUNT(*) >= 2
               )
             ORDER BY size DESC, mtime DESC, (thumbnail IS NOT NULL) DESC, COALESCE(content_hash_ver, 0) DESC",
        )
        .map_err(|e| format!("Failed to prepare duplicate candidates query: {}", e))?;

    let mut raw_candidates = Vec::new();
    let rows = stmt
        .query_map([], |row| {
            let size_i64: i64 = row.get(2)?;
            let mtime_i64: i64 = row.get(3)?;
            let width_i64: i64 = row.get::<_, Option<i64>>(4)?.unwrap_or(0);
            let height_i64: i64 = row.get::<_, Option<i64>>(5)?.unwrap_or(0);
            let has_thumb_i64: i64 = row.get(6)?;
            Ok(CandidateRow {
                hash_key: row.get(0)?,
                path: row.get(1)?,
                size: size_i64.max(0) as u64,
                mtime: mtime_i64.max(0) as u64,
                width: width_i64.max(0) as u32,
                height: height_i64.max(0) as u32,
                has_thumbnail_cache: has_thumb_i64 != 0,
                content_hash: row.get(7)?,
                content_hash_ver: row.get(8)?,
            })
        })
        .map_err(|e| format!("Failed to query duplicate candidates: {}", e))?;

    for row in rows {
        match row {
            Ok(cand) => raw_candidates.push(cand),
            Err(e) => {
                eprintln!("[Veloce: WARN] skipping unreadable cache candidate row: {}", e);
            }
        }
    }

    // 同一ファイルに対する旧 mtime 行・最新 mtime 行や表記揺れ（d:foo と d:\foo 等）が
    // 混在する場合に自己重複を防ぐため、正規化パス単位で代表行（通常は ORDER BY 先頭の最新行、
    // 非正規表記と正規絶対パスが混在する場合は正規絶対パス側）のみを採用する。
    // 1 件の異常パスで候補抽出全体が失敗しないよう、パス単位で保護してスキップ件数を記録する。
    let mut seen_paths: HashMap<String, usize> = HashMap::with_capacity(raw_candidates.len());
    let mut deduped: Vec<CandidateRow> = Vec::with_capacity(raw_candidates.len());
    let mut skipped_abnormal_paths: usize = 0;
    for cand in raw_candidates {
        let key = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            normalize_duplicate_path_key(&cand.path)
        })) {
            Ok(k) if !k.is_empty() => k,
            Ok(_) => {
                skipped_abnormal_paths += 1;
                eprintln!(
                    "[Veloce: WARN] duplicate scan skipped empty/invalid candidate path: {:?}",
                    cand.path
                );
                continue;
            }
            Err(_) => {
                skipped_abnormal_paths += 1;
                eprintln!(
                    "[Veloce: WARN] duplicate scan skipped candidate path after normalization panic: {:?}",
                    cand.path
                );
                continue;
            }
        };
        if let Some(&existing_idx) = seen_paths.get(&key) {
            if is_non_canonical_path_form(&deduped[existing_idx].path)
                && !is_non_canonical_path_form(&cand.path)
            {
                deduped[existing_idx] = cand;
            }
            continue;
        }
        let idx = deduped.len();
        seen_paths.insert(key, idx);
        deduped.push(cand);
    }
    if skipped_abnormal_paths > 0 {
        eprintln!(
            "[Veloce: WARN] duplicate scan skipped {} abnormal candidate path(s) during normalization",
            skipped_abnormal_paths
        );
    }

    // パス重複排除後に同一サイズが1件のみになった行は重複候補から除外する。
    let mut size_counts: HashMap<u64, usize> = HashMap::new();
    for cand in &deduped {
        *size_counts.entry(cand.size).or_insert(0) += 1;
    }
    deduped.retain(|cand| size_counts.get(&cand.size).copied().unwrap_or(0) >= 2);

    // 無視済みグループ署名を読み込む。
    let mut ignored: HashSet<String> = HashSet::new();
    let mut ign_stmt = conn
        .prepare("SELECT group_signature FROM dup_ignored WHERE mode = ?1")
        .map_err(|e| format!("Failed to prepare dup_ignored query: {}", e))?;
    let ign_rows = ign_stmt
        .query_map([EXACT_DUPLICATE_MODE], |row| row.get::<_, String>(0))
        .map_err(|e| format!("Failed to query dup_ignored: {}", e))?;
    for sig in ign_rows {
        if let Ok(s) = sig {
            ignored.insert(s);
        }
    }

    Ok((deduped, ignored))
}

/// 算出済みハッシュ更新群を単一トランザクションで `cache` テーブルへ反映する。
/// `hash_key` 列自体は一切変更せず、`content_hash` / `content_hash_ver` / `size` / `mtime` のみ更新することで
/// `hash_key` ベースのメタデータ・サムネイルキャッシュ参照および FTS5 トリガ負荷への悪影響を避ける。
fn persist_hash_updates(
    conn: &mut rusqlite::Connection,
    updates: &[HashDbUpdate],
) -> Result<(), String> {
    if updates.is_empty() {
        return Ok(());
    }

    let tx = conn
        .transaction()
        .map_err(|e| format!("Failed to begin duplicate hash update transaction: {}", e))?;
    {
        let mut stmt = tx
            .prepare_cached(
                "UPDATE cache
                 SET content_hash = ?1, content_hash_ver = ?2, size = ?3, mtime = ?4
                 WHERE hash_key = ?5",
            )
            .map_err(|e| format!("Failed to prepare duplicate hash update statement: {}", e))?;

        for upd in updates {
            stmt.execute(rusqlite::params![
                upd.content_hash,
                CONTENT_HASH_VERSION,
                upd.disk_size as i64,
                upd.disk_mtime as i64,
                &upd.old_hash_key,
            ])
            .map_err(|e| format!("Failed to update content_hash for {}: {}", upd.old_hash_key, e))?;

            // 実ファイルの mtime 変化後の新 hash_key 行が既に DB に存在する場合はそちらも同期する。
            if upd.drifted && upd.new_hash_key != upd.old_hash_key {
                stmt.execute(rusqlite::params![
                    upd.content_hash,
                    CONTENT_HASH_VERSION,
                    upd.disk_size as i64,
                    upd.disk_mtime as i64,
                    &upd.new_hash_key,
                ])
                .map_err(|e| {
                    format!(
                        "Failed to sync drifted content_hash for {}: {}",
                        upd.new_hash_key, e
                    )
                })?;
            }
        }
    }
    tx.commit()
        .map_err(|e| format!("Failed to commit duplicate hash updates: {}", e))?;
    Ok(())
}

/// 完全一致重複検出のコア実装（ユニットテストから直接呼び出し可能）。
pub(crate) fn find_exact_duplicates_inner<FWait, FProgress>(
    db_conn: &r2d2::Pool<r2d2_sqlite::SqliteConnectionManager>,
    scan_id: u64,
    mut wait_turn: FWait,
    mut on_progress: FProgress,
) -> Result<DuplicateScanResult, String>
where
    FWait: FnMut() -> bool,
    FProgress: FnMut(DuplicateScanProgress),
{
    if !wait_turn() {
        return Ok(DuplicateScanResult {
            scan_id,
            cancelled: true,
            total_candidates: 0,
            hashed_count: 0,
            cached_count: 0,
            skipped_missing_count: 0,
            ignored_group_count: 0,
            groups: Vec::new(),
        });
    }

    let (candidates, ignored_signatures) = {
        let conn = db_conn.get().map_err(|e| e.to_string())?;
        load_candidates_and_ignored(&conn)?
    };

    let total_candidates = candidates.len();
    on_progress(DuplicateScanProgress {
        scan_id,
        processed: 0,
        total: total_candidates,
        phase: "hashing".to_string(),
    });

    if total_candidates == 0 {
        on_progress(DuplicateScanProgress {
            scan_id,
            processed: 0,
            total: 0,
            phase: "done".to_string(),
        });
        return Ok(DuplicateScanResult {
            scan_id,
            cancelled: false,
            total_candidates: 0,
            hashed_count: 0,
            cached_count: 0,
            skipped_missing_count: 0,
            ignored_group_count: 0,
            groups: Vec::new(),
        });
    }

    // 第1段階: 実ファイルの存在確認と現在の size/mtime 取得（チャンク境界でフォアグラウンド読み込みへ譲る）
    // あわせて実体パス（canonicalize）単位で同一ファイルの別名表記（8.3短縮名・ジャンクション等）を重複排除する。
    let mut surviving: Vec<StattedCandidate> = Vec::with_capacity(total_candidates);
    let mut seen_canonical_keys: HashMap<String, usize> = HashMap::with_capacity(total_candidates);
    let mut skipped_missing_count: usize = 0;
    let mut deduped_canonical_count: usize = 0;

    for chunk in candidates.chunks(STAT_CHUNK_SIZE) {
        if !wait_turn() {
            return Ok(DuplicateScanResult {
                scan_id,
                cancelled: true,
                total_candidates,
                hashed_count: 0,
                cached_count: 0,
                skipped_missing_count,
                ignored_group_count: 0,
                groups: Vec::new(),
            });
        }

        let stat_results: Vec<Option<StattedCandidate>> = chunk
            .par_iter()
            .map(|cand| {
                match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let (disk_size, disk_mtime, disk_ctime) = read_disk_file_stat(&cand.path)?;
                    if disk_size == 0 {
                        return None;
                    }
                    let canonical_key = resolve_canonical_identity_key(&cand.path);
                    if canonical_key.is_empty() {
                        return None;
                    }
                    Some(StattedCandidate {
                        cand: cand.clone(),
                        disk_size,
                        disk_mtime,
                        disk_ctime,
                        canonical_key,
                    })
                })) {
                    Ok(res) => res,
                    Err(_) => {
                        eprintln!(
                            "[Veloce: WARN] duplicate scan skipped abnormal path during stat: {:?}",
                            cand.path
                        );
                        None
                    }
                }
            })
            .collect();

        for item in stat_results {
            match item {
                Some(statted) => {
                    if let Some(&existing_idx) = seen_canonical_keys.get(&statted.canonical_key) {
                        if is_non_canonical_path_form(&surviving[existing_idx].cand.path)
                            && !is_non_canonical_path_form(&statted.cand.path)
                        {
                            surviving[existing_idx] = statted;
                        }
                        deduped_canonical_count += 1;
                    } else {
                        let idx = surviving.len();
                        seen_canonical_keys.insert(statted.canonical_key.clone(), idx);
                        surviving.push(statted);
                    }
                }
                None => skipped_missing_count += 1,
            }
        }
    }

    // 実ファイルサイズ単位の出現件数を集計（片割れが欠損して単独サイズになった未変更行の不要な読み込みを防ぐ）
    let mut disk_size_counts: HashMap<u64, usize> = HashMap::with_capacity(surviving.len());
    for item in &surviving {
        *disk_size_counts.entry(item.disk_size).or_insert(0) += 1;
    }

    let mut processed = skipped_missing_count + deduped_canonical_count;
    if processed > 0 {
        on_progress(DuplicateScanProgress {
            scan_id,
            processed,
            total: total_candidates,
            phase: "hashing".to_string(),
        });
    }

    // 第2段階: Rayon 並列ハッシュ計算・キャッシュ再利用・チャンク単位の SQLite 永続化
    let mut hashed_count: usize = 0;
    let mut cached_count: usize = 0;
    let mut grouped_members: HashMap<(u64, u64), Vec<DuplicateMember>> = HashMap::new();

    for chunk in surviving.chunks(HASH_CHUNK_SIZE) {
        if !wait_turn() {
            return Ok(DuplicateScanResult {
                scan_id,
                cancelled: true,
                total_candidates,
                hashed_count,
                cached_count,
                skipped_missing_count,
                ignored_group_count: 0,
                groups: Vec::new(),
            });
        }

        let outcomes: Vec<ChunkItemOutcome> = chunk
            .par_iter()
            .map(|item| {
                match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let drifted =
                        item.disk_size != item.cand.size || item.disk_mtime != item.cand.mtime;
                    let has_peer_size =
                        disk_size_counts.get(&item.disk_size).copied().unwrap_or(0) >= 2;

                    if !drifted && !has_peer_size {
                        return ChunkItemOutcome::LoneSurvivor;
                    }

                    if !drifted && item.cand.content_hash_ver == CONTENT_HASH_VERSION {
                        if let Some(stored_hash) = item.cand.content_hash {
                            let member = DuplicateMember {
                                path: item.cand.path.clone(),
                                name: extract_file_name(&item.cand.path),
                                size: item.disk_size,
                                mtime: item.disk_mtime,
                                ctime: item.disk_ctime,
                                width: item.cand.width,
                                height: item.cand.height,
                                has_thumbnail_cache: item.cand.has_thumbnail_cache,
                                hash_key: item.cand.hash_key.clone(),
                            };
                            return ChunkItemOutcome::Cached {
                                member,
                                content_hash: stored_hash as u64,
                            };
                        }
                    }

                    match compute_file_xxh3_64(&item.cand.path) {
                        Ok(digest) => {
                            let clean_path =
                                strip_unc_prefix(&item.cand.path).unwrap_or(&item.cand.path);
                            let new_hash_key = hash_path_mtime_hex(clean_path, item.disk_mtime);
                            let member = DuplicateMember {
                                path: item.cand.path.clone(),
                                name: extract_file_name(&item.cand.path),
                                size: item.disk_size,
                                mtime: item.disk_mtime,
                                ctime: item.disk_ctime,
                                width: item.cand.width,
                                height: item.cand.height,
                                has_thumbnail_cache: item.cand.has_thumbnail_cache,
                                hash_key: item.cand.hash_key.clone(),
                            };
                            ChunkItemOutcome::Hashed {
                                member,
                                content_hash: digest,
                                db_update: HashDbUpdate {
                                    old_hash_key: item.cand.hash_key.clone(),
                                    new_hash_key,
                                    disk_size: item.disk_size,
                                    disk_mtime: item.disk_mtime,
                                    content_hash: digest as i64,
                                    drifted,
                                },
                            }
                        }
                        Err(e) => {
                            eprintln!(
                                "[Veloce: WARN] duplicate scan skipped unreadable file {}: {}",
                                item.cand.path, e
                            );
                            ChunkItemOutcome::Missing
                        }
                    }
                })) {
                    Ok(outcome) => outcome,
                    Err(_) => {
                        eprintln!(
                            "[Veloce: WARN] duplicate scan skipped abnormal path during hash: {:?}",
                            item.cand.path
                        );
                        ChunkItemOutcome::Missing
                    }
                }
            })
            .collect();

        let mut chunk_updates: Vec<HashDbUpdate> = Vec::new();
        for outcome in outcomes {
            match outcome {
                ChunkItemOutcome::Missing => {
                    skipped_missing_count += 1;
                }
                ChunkItemOutcome::LoneSurvivor => {}
                ChunkItemOutcome::Cached {
                    member,
                    content_hash,
                } => {
                    cached_count += 1;
                    grouped_members
                        .entry((member.size, content_hash))
                        .or_default()
                        .push(member);
                }
                ChunkItemOutcome::Hashed {
                    member,
                    content_hash,
                    db_update,
                } => {
                    hashed_count += 1;
                    chunk_updates.push(db_update);
                    grouped_members
                        .entry((member.size, content_hash))
                        .or_default()
                        .push(member);
                }
            }
        }

        if !chunk_updates.is_empty() {
            let mut conn = db_conn.get().map_err(|e| e.to_string())?;
            if let Err(e) = persist_hash_updates(&mut conn, &chunk_updates) {
                eprintln!("[Veloce: ERROR] {}", e);
                return Err(e);
            }
        }

        processed = std::cmp::min(processed + chunk.len(), total_candidates);
        on_progress(DuplicateScanProgress {
            scan_id,
            processed,
            total: total_candidates,
            phase: "hashing".to_string(),
        });
    }

    // 第3段階: `(size, content_hash)` 単位の2件以上グループ化と `dup_ignored` 除外
    let mut groups: Vec<DuplicateGroup> = Vec::new();
    let mut ignored_group_count: usize = 0;

    for ((size, content_hash), mut members) in grouped_members {
        members.sort_by(|a, b| {
            normalize_duplicate_path_key(&a.path).cmp(&normalize_duplicate_path_key(&b.path))
        });
        members.dedup_by(|a, b| {
            normalize_duplicate_path_key(&a.path) == normalize_duplicate_path_key(&b.path)
        });
        if members.len() < 2 {
            continue;
        }
        let member_paths: Vec<String> = members.iter().map(|m| m.path.clone()).collect();
        let group_signature = compute_group_signature(&member_paths);
        if ignored_signatures.contains(&group_signature) {
            ignored_group_count += 1;
            continue;
        }
        groups.push(DuplicateGroup {
            group_signature,
            content_hash: format!("{:016x}", content_hash),
            size,
            members,
        });
    }

    // 削減可能サイズ（(件数 - 1) * ファイルサイズ）降順、次いでファイルサイズ降順で整列
    groups.sort_by(|a, b| {
        let reclaim_a = (a.members.len().saturating_sub(1) as u64).saturating_mul(a.size);
        let reclaim_b = (b.members.len().saturating_sub(1) as u64).saturating_mul(b.size);
        reclaim_b
            .cmp(&reclaim_a)
            .then_with(|| b.size.cmp(&a.size))
            .then_with(|| a.group_signature.cmp(&b.group_signature))
    });

    if skipped_missing_count > 0 {
        eprintln!(
            "[Veloce: INFO] duplicate scan completed with {} skipped missing/abnormal path(s)",
            skipped_missing_count
        );
    }

    on_progress(DuplicateScanProgress {
        scan_id,
        processed: total_candidates,
        total: total_candidates,
        phase: "done".to_string(),
    });

    Ok(DuplicateScanResult {
        scan_id,
        cancelled: false,
        total_candidates,
        hashed_count,
        cached_count,
        skipped_missing_count,
        ignored_group_count,
        groups,
    })
}

/// 指定グループを `dup_ignored` テーブルへ登録するコア実装。
/// `member_paths` が渡された場合は現在のメンバー集合から署名を再計算し、メンバー削除後の無視登録でも整合性を保証する。
pub(crate) fn ignore_duplicate_group_inner(
    db_conn: &r2d2::Pool<r2d2_sqlite::SqliteConnectionManager>,
    mode: &str,
    group_signature: Option<&str>,
    member_paths: Option<&[String]>,
) -> Result<String, String> {
    let effective_mode = if mode.trim().is_empty() {
        EXACT_DUPLICATE_MODE
    } else {
        mode.trim()
    };

    let effective_signature = match member_paths {
        Some(paths) if !paths.is_empty() => compute_group_signature(paths),
        _ => match group_signature {
            Some(sig) if !sig.trim().is_empty() => sig.trim().to_string(),
            _ => return Err("group_signature or member_paths is required".to_string()),
        },
    };

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;

    let mut conn = db_conn.get().map_err(|e| e.to_string())?;
    let tx = conn
        .transaction()
        .map_err(|e| format!("Failed to begin dup_ignored transaction: {}", e))?;
    {
        tx.execute(
            "DELETE FROM dup_ignored WHERE mode = ?1 AND group_signature = ?2",
            rusqlite::params![effective_mode, &effective_signature],
        )
        .map_err(|e| format!("Failed to clean existing dup_ignored row: {}", e))?;

        tx.execute(
            "INSERT INTO dup_ignored (mode, group_signature, created_at) VALUES (?1, ?2, ?3)",
            rusqlite::params![effective_mode, &effective_signature, now_secs],
        )
        .map_err(|e| format!("Failed to insert dup_ignored row: {}", e))?;
    }
    tx.commit()
        .map_err(|e| format!("Failed to commit dup_ignored insert: {}", e))?;

    Ok(effective_signature)
}

/// ライブラリ全体（`cache` テーブル）から完全一致の重複ファイルを検出する Tauri コマンド。
/// 進捗は `duplicate-scan-progress` イベントで送信される。
#[tauri::command]
pub async fn find_exact_duplicates(
    window: tauri::Window,
    state: tauri::State<'_, AppState>,
) -> Result<DuplicateScanResult, String> {
    let db_conn = state.db_conn.clone();
    let my_epoch = advance_duplicate_scan_epoch();

    tokio::task::spawn_blocking(move || {
        find_exact_duplicates_inner(
            &db_conn,
            my_epoch,
            || wait_for_duplicate_scan_turn(my_epoch),
            |progress| {
                let _ = window.emit("duplicate-scan-progress", progress);
            },
        )
    })
    .await
    .map_err(|e| format!("Duplicate scan worker failed: {}", e))?
}

/// 進行中の重複ファイル検出を次のチャンク境界でキャンセルする Tauri コマンド。
#[tauri::command]
pub fn cancel_duplicate_scan() {
    advance_duplicate_scan_epoch();
}

/// 指定した重複グループを `dup_ignored` へ登録し、次回以降の検出結果から除外する Tauri コマンド。
#[tauri::command]
pub async fn ignore_duplicate_group(
    state: tauri::State<'_, AppState>,
    mode: Option<String>,
    group_signature: Option<String>,
    member_paths: Option<Vec<String>>,
) -> Result<String, String> {
    let db_conn = state.db_conn.clone();
    let mode_str = mode.unwrap_or_else(|| EXACT_DUPLICATE_MODE.to_string());

    tokio::task::spawn_blocking(move || {
        ignore_duplicate_group_inner(
            &db_conn,
            &mode_str,
            group_signature.as_deref(),
            member_paths.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("Failed to run ignore_duplicate_group task: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicUsize;

    fn make_temp_test_dir(suffix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "veloce_dup_test_{}_{}_{}",
            suffix,
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_test_db_pool() -> r2d2::Pool<r2d2_sqlite::SqliteConnectionManager> {
        let manager = r2d2_sqlite::SqliteConnectionManager::memory();
        let pool = r2d2::Pool::builder().max_size(1).build(manager).unwrap();
        let conn = pool.get().unwrap();
        crate::init_cache_schema_ddl(&conn).unwrap();
        pool
    }

    fn insert_cache_row(
        conn: &rusqlite::Connection,
        path: &str,
        size: u64,
        mtime: u64,
        metadata: Option<&str>,
        content_hash: Option<i64>,
        content_hash_ver: i64,
    ) -> String {
        let clean = strip_unc_prefix(path).unwrap_or(path);
        let hash_key = hash_path_mtime_hex(clean, mtime);
        conn.execute(
            "INSERT INTO cache (hash_key, path, size, mtime, ctime, width, height, metadata, content_hash, content_hash_ver)
             VALUES (?1, ?2, ?3, ?4, ?4, 800, 600, ?5, ?6, ?7)",
            rusqlite::params![
                &hash_key,
                path,
                size as i64,
                mtime as i64,
                metadata,
                content_hash,
                content_hash_ver,
            ],
        )
        .unwrap();
        hash_key
    }

    fn write_file_and_stat(dir: &std::path::Path, name: &str, bytes: &[u8]) -> (String, u64, u64) {
        let file_path = dir.join(name);
        if let Some(parent) = file_path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&file_path, bytes).unwrap();
        let path_str = file_path.to_string_lossy().to_string();
        let (size, mtime, _ctime) = read_disk_file_stat(&path_str).unwrap();
        (path_str, size, mtime)
    }

    #[test]
    fn test_size_prefilter_skips_unique_size_files() {
        let dir = make_temp_test_dir("prefilter");
        let pool = make_test_db_pool();

        let (dup1, s_dup, m_dup1) = write_file_and_stat(&dir, "folder_a/same1.png", b"identical-payload-12345");
        let (dup2, _, m_dup2) = write_file_and_stat(&dir, "folder_b/same2.png", b"identical-payload-12345");
        let (unique_path, s_unique, m_unique) = write_file_and_stat(&dir, "folder_c/unique.png", b"unique-size-payload-999999999");

        {
            let conn = pool.get().unwrap();
            insert_cache_row(&conn, &dup1, s_dup, m_dup1, None, None, 0);
            insert_cache_row(&conn, &dup2, s_dup, m_dup2, None, None, 0);
            insert_cache_row(&conn, &unique_path, s_unique, m_unique, None, None, 0);
        }

        let mut progress_events = Vec::new();
        let res = find_exact_duplicates_inner(
            &pool,
            1,
            || true,
            |p| progress_events.push(p),
        )
        .unwrap();

        assert!(!res.cancelled);
        assert_eq!(res.total_candidates, 2, "単独サイズのファイルは候補抽出に含まれないこと");
        assert_eq!(res.hashed_count, 2);
        assert_eq!(res.groups.len(), 1);
        assert_eq!(res.groups[0].members.len(), 2);
        assert_eq!(res.groups[0].size, s_dup);

        // 単独サイズ行は走査・ハッシュ保存されていないこと
        let conn = pool.get().unwrap();
        let (unique_hash, unique_ver): (Option<i64>, i64) = conn
            .query_row(
                "SELECT content_hash, COALESCE(content_hash_ver, 0) FROM cache WHERE path = ?1",
                [&unique_path],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(unique_hash, None, "単独サイズ行の content_hash は未計算のままであること");
        assert_eq!(unique_ver, 0);

        // 進捗イベントが通知され末尾が完了値になっていること
        assert!(!progress_events.is_empty());
        let last = progress_events.last().unwrap();
        assert_eq!(last.processed, 2);
        assert_eq!(last.total, 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_identical_vs_different_content_same_size_and_rerun_cache_reuse() {
        let dir = make_temp_test_dir("content_match");
        let pool = make_test_db_pool();

        // すべて同一バイト長（16バイト）だが、a/b は同一内容、c/d はそれぞれ別内容
        let (p_a, sz, m_a) = write_file_and_stat(&dir, "sub1/a.png", b"AAAAAAAAAAAAAAAA");
        let (p_b, _, m_b) = write_file_and_stat(&dir, "sub2/b.png", b"AAAAAAAAAAAAAAAA");
        let (p_c, _, m_c) = write_file_and_stat(&dir, "sub3/c.png", b"BBBBBBBBBBBBBBBB");
        let (p_d, _, m_d) = write_file_and_stat(&dir, "sub4/d.png", b"CCCCCCCCCCCCCCCC");

        {
            let conn = pool.get().unwrap();
            // 旧実装の不正な content_hash (ver=0) が入っていても信用せず再計算すること
            insert_cache_row(&conn, &p_a, sz, m_a, None, Some(111111), 0);
            insert_cache_row(&conn, &p_b, sz, m_b, None, Some(222222), 0);
            insert_cache_row(&conn, &p_c, sz, m_c, None, Some(111111), 0);
            insert_cache_row(&conn, &p_d, sz, m_d, None, Some(111111), 0);
        }

        // 初回実行: 旧値(ver=0)を信用せず4件すべて再計算され、a/b のみ重複判定されること
        let res1 = find_exact_duplicates_inner(&pool, 1, || true, |_| {}).unwrap();
        assert_eq!(res1.total_candidates, 4);
        assert_eq!(res1.hashed_count, 4);
        assert_eq!(res1.cached_count, 0);
        assert_eq!(res1.groups.len(), 1);
        assert_eq!(res1.groups[0].members.len(), 2);
        let member_paths: Vec<&str> = res1.groups[0].members.iter().map(|m| m.path.as_str()).collect();
        assert!(member_paths.contains(&p_a.as_str()));
        assert!(member_paths.contains(&p_b.as_str()));

        // 2回目実行: 未変更行は保存済み content_hash (ver=1) を再利用し再計算しないこと
        let res2 = find_exact_duplicates_inner(&pool, 2, || true, |_| {}).unwrap();
        assert_eq!(res2.total_candidates, 4);
        assert_eq!(res2.hashed_count, 0, "未変更行は再実行時に再ハッシュされないこと");
        assert_eq!(res2.cached_count, 4);
        assert_eq!(res2.groups.len(), 1);
        assert_eq!(res2.groups[0].group_signature, res1.groups[0].group_signature);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_missing_files_are_skipped_without_deleting_cache_rows() {
        let dir = make_temp_test_dir("missing_skip");
        let pool = make_test_db_pool();

        let (p_exists1, sz, m1) = write_file_and_stat(&dir, "exists1.png", b"same-bytes-content");
        let (p_exists2, _, m2) = write_file_and_stat(&dir, "exists2.png", b"same-bytes-content");
        let missing_path = dir.join("deleted_on_disk.png").to_string_lossy().to_string();

        {
            let conn = pool.get().unwrap();
            insert_cache_row(&conn, &p_exists1, sz, m1, None, None, 0);
            insert_cache_row(&conn, &p_exists2, sz, m2, None, None, 0);
            insert_cache_row(&conn, &missing_path, sz, m1, None, None, 0);
        }

        let res = find_exact_duplicates_inner(&pool, 1, || true, |_| {}).unwrap();
        assert_eq!(res.total_candidates, 3);
        assert_eq!(res.skipped_missing_count, 1);
        assert_eq!(res.groups.len(), 1);
        assert_eq!(res.groups[0].members.len(), 2);

        // キャッシュ行が自動削除されていないことを検証
        let conn = pool.get().unwrap();
        let row_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM cache WHERE path = ?1",
                [&missing_path],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(row_count, 1, "存在しないファイルのキャッシュ行を自動削除してはならないこと");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_disk_size_mtime_drift_updates_row_without_corrupting_hash_key_metadata() {
        let dir = make_temp_test_dir("drift");
        let pool = make_test_db_pool();

        let (p_a, real_sz, real_m_a) = write_file_and_stat(&dir, "a.png", b"updated-content-payload");
        let (p_b, _, real_m_b) = write_file_and_stat(&dir, "b.png", b"updated-content-payload");

        let stale_mtime_a = real_m_a.saturating_sub(5000);
        let stale_size_a = real_sz + 100;
        let expected_metadata = r#"{"prompt":"1girl, solo"}"#;

        let old_hash_key_a = {
            let conn = pool.get().unwrap();
            let hk = insert_cache_row(
                &conn,
                &p_a,
                stale_size_a,
                stale_mtime_a,
                Some(expected_metadata),
                Some(99999),
                CONTENT_HASH_VERSION,
            );
            // 同サイズ候補として抽出されるよう b も古いサイズを登録
            insert_cache_row(&conn, &p_b, stale_size_a, real_m_b, None, None, 0);
            hk
        };

        let res = find_exact_duplicates_inner(&pool, 1, || true, |_| {}).unwrap();
        assert_eq!(res.groups.len(), 1);
        assert_eq!(res.groups[0].size, real_sz, "実ファイルのサイズを正として判定すること");
        assert_eq!(res.groups[0].members.len(), 2);

        // 旧 hash_key でメタデータキャッシュがそのまま引けること＆size/mtime/content_hash が追随していること
        {
            let conn = pool.get().unwrap();
            let (meta, db_size, db_mtime, db_ver): (Option<String>, i64, i64, i64) = conn
                .query_row(
                    "SELECT metadata, size, mtime, content_hash_ver FROM cache WHERE hash_key = ?1",
                    [&old_hash_key_a],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .unwrap();
            assert_eq!(meta.as_deref(), Some(expected_metadata), "hash_key で引くメタデータキャッシュが壊れていないこと");
            assert_eq!(db_size as u64, real_sz);
            assert_eq!(db_mtime as u64, real_m_a);
            assert_eq!(db_ver, CONTENT_HASH_VERSION);
        }

        // 2回目は追随済みの size/mtime が一致するため再ハッシュされないこと
        let res2 = find_exact_duplicates_inner(&pool, 2, || true, |_| {}).unwrap();
        assert_eq!(res2.hashed_count, 0);
        assert_eq!(res2.cached_count, 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_ignored_group_is_excluded_on_subsequent_scans() {
        let dir = make_temp_test_dir("ignored");
        let pool = make_test_db_pool();

        let (p1, sz1, m1) = write_file_and_stat(&dir, "g1/a.png", b"group-one-bytes");
        let (p2, _, m2) = write_file_and_stat(&dir, "g1/b.png", b"group-one-bytes");
        let (p3, sz2, m3) = write_file_and_stat(&dir, "g2/c.png", b"group-two-bytes-longer");
        let (p4, _, m4) = write_file_and_stat(&dir, "g2/d.png", b"group-two-bytes-longer");

        {
            let conn = pool.get().unwrap();
            insert_cache_row(&conn, &p1, sz1, m1, None, None, 0);
            insert_cache_row(&conn, &p2, sz1, m2, None, None, 0);
            insert_cache_row(&conn, &p3, sz2, m3, None, None, 0);
            insert_cache_row(&conn, &p4, sz2, m4, None, None, 0);
        }

        let res1 = find_exact_duplicates_inner(&pool, 1, || true, |_| {}).unwrap();
        assert_eq!(res1.groups.len(), 2);

        // グループ1（p1, p2）を逆順かつスラッシュ表記混在で無視登録しても同一署名で除外されること
        let reversed_paths = vec![p2.replace('\\', "/"), p1.to_uppercase()];
        let saved_sig = ignore_duplicate_group_inner(
            &pool,
            EXACT_DUPLICATE_MODE,
            None,
            Some(&reversed_paths),
        )
        .unwrap();
        assert_eq!(saved_sig, compute_group_signature(&[p1.clone(), p2.clone()]));

        // 再実行時は無視したグループが除外され、残りの1グループのみ返ること
        let res2 = find_exact_duplicates_inner(&pool, 2, || true, |_| {}).unwrap();
        assert_eq!(res2.ignored_group_count, 1);
        assert_eq!(res2.groups.len(), 1);
        let remaining_paths: Vec<&str> = res2.groups[0].members.iter().map(|m| m.path.as_str()).collect();
        assert!(remaining_paths.contains(&p3.as_str()));
        assert!(remaining_paths.contains(&p4.as_str()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_group_signature_is_order_and_case_independent() {
        let sig1 = compute_group_signature(&[
            r"C:\Photos\Sub\ImgA.png".to_string(),
            r"D:\Backup\ImgB.png".to_string(),
        ]);
        let sig2 = compute_group_signature(&[
            r"\\?\d:/backup/imgb.png".to_string(),
            r"c:/photos/sub/imga.png".to_string(),
        ]);
        let sig3 = compute_group_signature(&[
            r"C:\Photos\Sub\ImgA.png".to_string(),
            r"D:\Backup\ImgB.png".to_string(),
            r"E:\Extra\ImgC.png".to_string(),
        ]);

        assert_eq!(sig1, sig2);
        assert_ne!(sig1, sig3, "メンバー追加時は新しい署名になること");
    }

    #[test]
    fn test_duplicate_scan_stops_cleanly_when_cancelled_at_chunk_boundary() {
        let dir = make_temp_test_dir("cancel");
        let pool = make_test_db_pool();

        let (p1, sz, m1) = write_file_and_stat(&dir, "a.png", b"cancel-test-payload");
        let (p2, _, m2) = write_file_and_stat(&dir, "b.png", b"cancel-test-payload");
        {
            let conn = pool.get().unwrap();
            insert_cache_row(&conn, &p1, sz, m1, None, None, 0);
            insert_cache_row(&conn, &p2, sz, m2, None, None, 0);
        }

        // 初回チェック（抽出前）は通過し、第1チャンク境界でキャンセルを模擬
        let calls = AtomicUsize::new(0);
        let res = find_exact_duplicates_inner(
            &pool,
            99,
            || calls.fetch_add(1, Ordering::Relaxed) < 1,
            |_| {},
        )
        .unwrap();

        assert!(res.cancelled);
        assert!(res.groups.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_duplicate_member_includes_creation_time_and_fallback_serde() {
        let dir = make_temp_test_dir("ctime");
        let pool = make_test_db_pool();

        let (p1, sz, m1) = write_file_and_stat(&dir, "old.png", b"same-ctime-payload");
        let (p2, _, m2) = write_file_and_stat(&dir, "new.png", b"same-ctime-payload");
        {
            let conn = pool.get().unwrap();
            insert_cache_row(&conn, &p1, sz, m1, None, None, 0);
            insert_cache_row(&conn, &p2, sz, m2, None, None, 0);
        }

        let res = find_exact_duplicates_inner(&pool, 1, || true, |_| {}).unwrap();
        assert_eq!(res.groups.len(), 1);
        for member in &res.groups[0].members {
            // Windows NTFS では作成日時が正のミリ秒タイムスタンプとして取得できること
            assert!(
                member.ctime.map(|v| v > 0).unwrap_or(false),
                "実ファイルの ctime が返却されること: {:?}",
                member
            );
        }

        // ctime フィールドが存在しない JSON でも None にデシリアライズできること
        let legacy_json = r#"{
            "path": "C:\\test\\a.png",
            "name": "a.png",
            "size": 100,
            "mtime": 1700000000000,
            "width": 640,
            "height": 480,
            "hasThumbnailCache": false,
            "hashKey": "abc"
        }"#;
        let parsed: DuplicateMember = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(parsed.ctime, None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_normalize_duplicate_path_key_drive_relative_dots_and_separators() {
        // ドライブ相対パスとドライブ絶対パスが同一キーになること
        assert_eq!(
            normalize_duplicate_path_key(r"d:7.mp4"),
            normalize_duplicate_path_key(r"d:\7.mp4")
        );
        assert_eq!(normalize_duplicate_path_key(r"d:7.mp4"), r"d:\7.mp4");
        assert_eq!(normalize_duplicate_path_key(r"D:/7.MP4"), r"d:\7.mp4");
        assert_eq!(normalize_duplicate_path_key(r"\\?\D:\7.mp4"), r"d:\7.mp4");

        // d: 単体・d:\・連続区切り文字の扱いを壊さないこと
        assert_eq!(normalize_duplicate_path_key("d:"), r"d:\");
        assert_eq!(normalize_duplicate_path_key(r"d:\"), r"d:\");
        assert_eq!(normalize_duplicate_path_key(r"D:///"), r"d:\");
        assert_eq!(normalize_duplicate_path_key(r"d:\\foo\\\bar.png"), r"d:\foo\bar.png");

        // . および .. を含むパスをルート境界内で正規化すること
        assert_eq!(normalize_duplicate_path_key(r"d:\a\.\b\..\7.mp4"), r"d:\a\7.mp4");
        assert_eq!(normalize_duplicate_path_key(r"d:sub\..\7.mp4"), r"d:\7.mp4");
        assert_eq!(normalize_duplicate_path_key(r"d:\..\..\7.mp4"), r"d:\7.mp4");

        // UNC パス（\\?\UNC\ 含む）も同一視できること
        assert_eq!(
            normalize_duplicate_path_key(r"\\?\UNC\Server\Share\a\..\b.png"),
            normalize_duplicate_path_key(r"\\server\share\\.\b.png")
        );
        assert_eq!(
            normalize_duplicate_path_key(r"\\server\share\..\b.png"),
            r"\\server\share\b.png"
        );

        // 空文字や空白のみは空文字を返すこと
        assert_eq!(normalize_duplicate_path_key(""), "");
        assert_eq!(normalize_duplicate_path_key("   "), "");

        // グループ署名も同じ正規化を通ること
        let sig_rel = compute_group_signature(&[
            r"d:7.mp4".to_string(),
            r"E:\Backup\7.mp4".to_string(),
        ]);
        let sig_abs = compute_group_signature(&[
            r"d:\7.mp4".to_string(),
            r"e:/backup//.\7.mp4".to_string(),
        ]);
        assert_eq!(sig_rel, sig_abs);
    }

    #[test]
    fn test_same_file_drive_relative_and_alias_rows_do_not_self_duplicate() {
        let dir = make_temp_test_dir("self_dup_norm");
        let pool = make_test_db_pool();

        // 1. DB の候補抽出段階で d:7.mp4 と d:\7.mp4 の2行のみの場合は自己重複として候補0件に落ちること
        {
            let conn = pool.get().unwrap();
            insert_cache_row(&conn, r"d:7.mp4", 4096, 2000, None, None, 0);
            insert_cache_row(&conn, r"d:\7.mp4", 4096, 1000, None, None, 0);
            let (cands, _) = load_candidates_and_ignored(&conn).unwrap();
            assert!(
                cands.is_empty(),
                "d:7.mp4 と d:\\7.mp4 のみでは自己重複候補になってはならない: {:?}",
                cands
            );

            // 本来の別ファイルが存在する場合は、非正規の d:7.mp4 ではなく正規の d:\7.mp4 が代表として残ること
            insert_cache_row(&conn, r"e:\backup\7.mp4", 4096, 1500, None, None, 0);
            let (cands2, _) = load_candidates_and_ignored(&conn).unwrap();
            assert_eq!(cands2.len(), 2);
            let cand_paths: Vec<&str> = cands2.iter().map(|c| c.path.as_str()).collect();
            assert!(cand_paths.contains(&r"d:\7.mp4"));
            assert!(cand_paths.contains(&r"e:\backup\7.mp4"));
            assert!(!cand_paths.contains(&r"d:7.mp4"));
        }

        // 2. 実ファイルを使ったエンドツーエンド検証:
        //    同一ファイルへの別表記（.. / . / 連続区切り文字 / \\?\ 接頭辞）が cache に複数行あっても
        //    重複グループにならず、本来の重複ファイルが追加された場合のみ1グループ(2件)として検出されること
        let pool2 = make_test_db_pool();
        let (real_path, sz, mtime) = write_file_and_stat(&dir, r"sub\7.mp4", b"same-video-payload-123456");
        let alias_dots = format!("{}\\sub\\.\\..\\sub\\\\7.mp4", dir.to_string_lossy());
        let alias_unc = format!(r"\\?\{}", real_path);
        {
            let conn = pool2.get().unwrap();
            insert_cache_row(&conn, &alias_dots, sz, mtime + 100, None, None, 0);
            insert_cache_row(&conn, &alias_unc, sz, mtime + 50, None, None, 0);
            insert_cache_row(&conn, &real_path, sz, mtime, None, None, 0);
        }

        let res_single = find_exact_duplicates_inner(&pool2, 1, || true, |_| {}).unwrap();
        assert!(
            res_single.groups.is_empty(),
            "同一ファイルの表記揺れ行のみで重複グループが生成されてはならない: {:?}",
            res_single.groups
        );

        // 本来の重複コピーを別パスに作成すると、2件の重複グループとして正しく検出されること
        let (copy_path, _, copy_mtime) = write_file_and_stat(&dir, r"backup\7.mp4", b"same-video-payload-123456");
        {
            let conn = pool2.get().unwrap();
            insert_cache_row(&conn, &copy_path, sz, copy_mtime, None, None, 0);
        }

        let res_pair = find_exact_duplicates_inner(&pool2, 2, || true, |_| {}).unwrap();
        assert_eq!(res_pair.groups.len(), 1);
        assert_eq!(res_pair.groups[0].members.len(), 2);
        let paths: Vec<&str> = res_pair.groups[0].members.iter().map(|m| m.path.as_str()).collect();
        assert!(paths.contains(&real_path.as_str()));
        assert!(paths.contains(&copy_path.as_str()));

        // 存在しないパスでも resolve_canonical_identity_key が落ちずに正規化キーを返すこと
        let missing_alias = r"Z:\NonExistent\a\..\7.mp4";
        assert_eq!(resolve_canonical_identity_key(missing_alias), r"z:\nonexistent\7.mp4");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_multibyte_unc_paths_without_colon_do_not_panic_and_normalize_identically() {
        // 実機で panic を引き起こした \\?\E\艦これ素材\... 形式を含む 4 形式が同一キーに正規化されること
        let unc_no_colon = r"\\?\E\艦これ素材\画像\速吸改\速吸改_アイコン(中破)_0260b_04.png";
        let unc_with_colon = r"\\?\E:\艦これ素材\画像\速吸改\速吸改_アイコン(中破)_0260b_04.png";
        let drive_abs = r"E:\艦これ素材\画像\速吸改\速吸改_アイコン(中破)_0260b_04.png";
        let drive_rel = r"E:艦これ素材\画像\速吸改\速吸改_アイコン(中破)_0260b_04.png";
        let expected = r"e:\艦これ素材\画像\速吸改\速吸改_アイコン(中破)_0260b_04.png";

        assert_eq!(normalize_duplicate_path_key(unc_no_colon), expected);
        assert_eq!(normalize_duplicate_path_key(unc_with_colon), expected);
        assert_eq!(normalize_duplicate_path_key(drive_abs), expected);
        assert_eq!(normalize_duplicate_path_key(drive_rel), expected);

        // ドライブ単体・短い多バイト文字・4 バイト UTF-8 文字でも文字境界 panic しないこと
        assert_eq!(normalize_duplicate_path_key(r"\\?\E"), r"e:\");
        assert_eq!(normalize_duplicate_path_key(r"\\?\E\"), r"e:\");
        assert_eq!(normalize_duplicate_path_key(r"\\?\艦"), "艦");
        let four_byte_path = format!(r"\\?\E\{}\テスト.png", "\u{1F3A8}");
        let four_byte_expected = format!(r"e:\{}\テスト.png", "\u{1F3A8}");
        assert_eq!(normalize_duplicate_path_key(&four_byte_path), four_byte_expected);
        assert!(is_non_canonical_path_form(unc_no_colon));
        assert!(!is_non_canonical_path_form(drive_abs));

        // 異常パス行がキャッシュに混在してもスキャン全体が失敗せず、正常な重複グループを検出継続すること
        let dir = make_temp_test_dir("unc_multibyte_scan");
        let pool = make_test_db_pool();
        let (p1, sz, m1) = write_file_and_stat(&dir, r"a\艦.png", b"valid-duplicate-bytes-xyz");
        let (p2, _, m2) = write_file_and_stat(&dir, r"b\艦.png", b"valid-duplicate-bytes-xyz");
        {
            let conn = pool.get().unwrap();
            insert_cache_row(&conn, unc_no_colon, sz, m1, None, None, 0);
            insert_cache_row(&conn, &p1, sz, m1, None, None, 0);
            insert_cache_row(&conn, &p2, sz, m2, None, None, 0);
        }

        let res = find_exact_duplicates_inner(&pool, 1, || true, |_| {}).unwrap();
        assert!(!res.cancelled);
        assert_eq!(res.skipped_missing_count, 1, "存在しない異常パス行がスキップ件数として記録されること");
        assert_eq!(res.groups.len(), 1);
        assert_eq!(res.groups[0].members.len(), 2);

        let _ = fs::remove_dir_all(&dir);
    }
}
