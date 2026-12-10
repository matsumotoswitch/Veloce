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

/// 比較・署名生成用にファイルパスを正規化する（UNC 接頭辞除去・区切り文字統一・小文字化）。
pub fn normalize_duplicate_path_key(path: &str) -> String {
    let stripped = strip_unc_prefix(path).unwrap_or(path);
    stripped.replace('/', "\\").to_lowercase()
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

/// ディスク上の通常ファイルの `(size, mtime_ms)` を取得する。
/// 存在しない・ディレクトリ・メタデータ取得失敗時は `None` を返す。
fn read_disk_file_stat(path: &str) -> Option<(u64, u64)> {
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
    Some((size, mtime))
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

    // 同一ファイルに対する旧 mtime 行と最新 mtime 行が混在する場合に自己重複を防ぐため、
    // 正規化パス単位で最新行（ORDER BY 先頭）のみを採用する。
    let mut seen_paths: HashSet<String> = HashSet::with_capacity(raw_candidates.len());
    let mut deduped: Vec<CandidateRow> = Vec::with_capacity(raw_candidates.len());
    for cand in raw_candidates {
        let key = normalize_duplicate_path_key(&cand.path);
        if key.is_empty() || !seen_paths.insert(key) {
            continue;
        }
        deduped.push(cand);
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
    let mut surviving: Vec<StattedCandidate> = Vec::with_capacity(total_candidates);
    let mut skipped_missing_count: usize = 0;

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
                let (disk_size, disk_mtime) = read_disk_file_stat(&cand.path)?;
                if disk_size == 0 {
                    return None;
                }
                Some(StattedCandidate {
                    cand: cand.clone(),
                    disk_size,
                    disk_mtime,
                })
            })
            .collect();

        for item in stat_results {
            match item {
                Some(statted) => surviving.push(statted),
                None => skipped_missing_count += 1,
            }
        }
    }

    // 実ファイルサイズ単位の出現件数を集計（片割れが欠損して単独サイズになった未変更行の不要な読み込みを防ぐ）
    let mut disk_size_counts: HashMap<u64, usize> = HashMap::with_capacity(surviving.len());
    for item in &surviving {
        *disk_size_counts.entry(item.disk_size).or_insert(0) += 1;
    }

    let mut processed = skipped_missing_count;
    if skipped_missing_count > 0 {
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
                let drifted =
                    item.disk_size != item.cand.size || item.disk_mtime != item.cand.mtime;
                let has_peer_size = disk_size_counts.get(&item.disk_size).copied().unwrap_or(0) >= 2;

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
        if members.len() < 2 {
            continue;
        }
        members.sort_by(|a, b| {
            normalize_duplicate_path_key(&a.path).cmp(&normalize_duplicate_path_key(&b.path))
        });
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
        let (size, mtime) = read_disk_file_stat(&path_str).unwrap();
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
}
