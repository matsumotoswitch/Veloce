//! # Veloce - Utilities (utils.rs)
//!
//! 本モジュールは、自然順ソート (Natural Sort)、UNC パス正規化、
//! メタデータ文字列抽出、および汎用 Tauri コマンドを提供する。

use std::borrow::Cow;
use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use serde::{Deserialize, Serialize};
use crate::models::{DataFolderStatus, FullMetadata};

/// 数値を解釈する自然なソート（Natural Sort）の比較関数
pub fn natural_cmp(s1: &str, s2: &str) -> Ordering {
    let mut it1 = s1.chars().peekable();
    let mut it2 = s2.chars().peekable();

    loop {
        match (it1.peek(), it2.peek()) {
            (Some(&c1), Some(&c2)) => {
                if c1.is_ascii_digit() && c2.is_ascii_digit() {
                    let mut n1 = 0u64;
                    let mut n2 = 0u64;
                    while let Some(&c) = it1.peek() {
                        if c.is_ascii_digit() {
                            n1 = n1
                                .saturating_mul(10)
                                .saturating_add((c as u8 - b'0') as u64);
                            it1.next();
                        } else {
                            break;
                        }
                    }
                    while let Some(&c) = it2.peek() {
                        if c.is_ascii_digit() {
                            n2 = n2
                                .saturating_mul(10)
                                .saturating_add((c as u8 - b'0') as u64);
                            it2.next();
                        } else {
                            break;
                        }
                    }
                    if n1 != n2 {
                        return n1.cmp(&n2);
                    }
                } else {
                    let cmp = c1.to_ascii_lowercase().cmp(&c2.to_ascii_lowercase());
                    if cmp != Ordering::Equal {
                        return cmp;
                    }
                    it1.next();
                    it2.next();
                }
            }
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (None, None) => return Ordering::Equal,
        }
    }
}

/// 文字列から最初に出現する連続した数値シーケンスを抽出し u64 として返却する
/// （オーバーフロー時は u64::MAX に飽和）
pub fn extract_first_number(s: &str) -> Option<u64> {
    let mut num_str = String::new();
    let mut in_number = false;
    for c in s.chars() {
        if c.is_ascii_digit() {
            in_number = true;
            num_str.push(c);
        } else if in_number {
            break;
        }
    }
    if num_str.is_empty() {
        None
    } else {
        match num_str.parse::<u64>() {
            Ok(n) => Some(n),
            Err(_) => Some(u64::MAX),
        }
    }
}

/// UNC プレフィックス (`\\?\`) を除去したスライスを返却する
#[inline]
pub fn strip_unc_prefix(path: &str) -> Option<&str> {
    if path.starts_with(r"\\?\") {
        Some(&path[4..])
    } else {
        None
    }
}

/// UNC パス表記の一貫性を正規化する
#[inline]
pub fn normalize_unc_path(p: &str) -> Cow<'_, str> {
    if p.starts_with(r"\\?\UNC\") {
        let mut s = String::with_capacity(p.len() - 6);
        s.push_str(r"\\");
        s.push_str(&p[8..]);
        Cow::Owned(s)
    } else if p.starts_with(r"\\?\") {
        Cow::Borrowed(&p[4..])
    } else {
        Cow::Borrowed(p)
    }
}

/// JSON 値から全文検索用のテキストを抽出する
pub fn extract_searchable_text(val: &serde_json::Value) -> String {
    let mut text = String::new();
    match val {
        serde_json::Value::String(s) => {
            if s.len() < 10000 {
                text.push_str(s);
                text.push(' ');
            }
        }
        serde_json::Value::Array(arr) => {
            for v in arr {
                text.push_str(&extract_searchable_text(v));
            }
        }
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                if k == "reference_image_multiple" || k == "reference_image" || k == "image" {
                    continue;
                }
                text.push_str(&extract_searchable_text(v));
            }
        }
        serde_json::Value::Number(n) => {
            text.push_str(&n.to_string());
            text.push(' ');
        }
        _ => {}
    }
    text
}

/// メタデータから検索対象文字列（prompt, negative_prompt, source）を抽出する
pub fn extract_searchable_strings(meta: &FullMetadata) -> (String, String, String) {
    let mut p = meta.prompt.clone();
    let mut np = meta.negative_prompt.clone();

    if p.is_empty() {
        if let Some(raw) = meta.params.get("rawParameters").and_then(|v| v.as_str()) {
            p = raw.to_string();
        }
    }

    if let Some(chars) = meta.params.get("characterPrompts").and_then(|v| v.as_array()) {
        for c in chars {
            if let Some(cp) = c.get("prompt").and_then(|v| v.as_str()) {
                p.push_str(" ");
                p.push_str(cp);
            }
            if let Some(adopted_cp) = c.get("adoptedPrompt").or_else(|| c.get("adopted_prompt")).and_then(|v| v.as_str()) {
                p.push_str(" ");
                p.push_str(adopted_cp);
            }
            if let Some(ucp) = c.get("uc").and_then(|v| v.as_str()) {
                np.push_str(" ");
                np.push_str(ucp);
            }
            if let Some(adopted_ucp) = c.get("adoptedUc").or_else(|| c.get("adopted_uc")).and_then(|v| v.as_str()) {
                np.push_str(" ");
                np.push_str(adopted_ucp);
            }
        }
    }

    if let Some(adopted) = meta.params.get("adoptedPrompt")
        .or_else(|| meta.params.get("adopted_prompt"))
        .or_else(|| meta.params.get("prompt"))
        .and_then(|v| v.as_str())
    {
        let trimmed = adopted.trim();
        if !trimmed.is_empty() && trimmed != meta.prompt.trim() {
            p.push_str(" ");
            p.push_str(trimmed);
        }
    }

    if let Some(adopted_np) = meta.params.get("adoptedNegativePrompt")
        .or_else(|| meta.params.get("adopted_negative_prompt"))
        .and_then(|v| v.as_str())
    {
        let trimmed = adopted_np.trim();
        if !trimmed.is_empty() && trimmed != meta.negative_prompt.trim() {
            np.push_str(" ");
            np.push_str(trimmed);
        }
    }

    let mut s = meta.source.clone();
    if let Some(title) = meta.params.get("title").and_then(|v| v.as_str()) {
        let trimmed = title.trim();
        if !trimmed.is_empty() {
            if !p.is_empty() {
                p.push(' ');
            }
            p.push_str(trimmed);
        }
    }
    if let Some(artist) = meta.params.get("artist").and_then(|v| v.as_str()) {
        let trimmed = artist.trim();
        if !trimmed.is_empty() {
            if !p.is_empty() {
                p.push(' ');
            }
            p.push_str(trimmed);
            if s.is_empty() {
                s = trimmed.to_string();
            } else if !s.to_lowercase().contains(&trimmed.to_lowercase()) {
                s.push(' ');
                s.push_str(trimmed);
            }
        }
    }

    (p.to_lowercase(), np.to_lowercase(), s.to_lowercase())
}

/// データフォルダ変更ポインタのファイル名（既定データフォルダ直下に配置）
pub const DATA_FOLDER_POINTER_FILE: &str = "data_folder.json";

/// ポインタ JSON のスキーマ
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct DataFolderPointer {
    pub data_dir: String,
}

/// 起動時に1回だけ解決されるデータフォルダ情報
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedDataDir {
    pub effective_path: PathBuf,
    pub default_path: PathBuf,
    pub is_custom: bool,
    pub fell_back: bool,
}

static RESOLVED_DATA_DIR: OnceLock<Option<ResolvedDataDir>> = OnceLock::new();

/// 既定のアプリケーションローカルデータディレクトリを取得する (`%LOCALAPPDATA%\Veloce`)
pub fn get_default_data_dir() -> Option<PathBuf> {
    tauri::api::path::local_data_dir().map(|mut p| {
        p.push("Veloce");
        p
    })
}

/// 比較用にパス文字列を正規化する（UNCプレフィックス除去・区切り文字統一・末尾区切り除去・Windows大文字小文字吸収）
pub fn normalize_path_for_compare(path: &Path) -> String {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let raw = canonical.to_string_lossy();
    let stripped = normalize_unc_path(&raw);
    let mut s = stripped.replace('/', "\\");
    while s.len() > 3 && s.ends_with('\\') {
        s.pop();
    }
    #[cfg(windows)]
    {
        s = s.to_lowercase();
    }
    s
}

/// 2つのパスが同一ディレクトリを指すかを比較する
pub fn paths_equal_normalized(a: &Path, b: &Path) -> bool {
    normalize_path_for_compare(a) == normalize_path_for_compare(b)
}

/// 指定ディレクトリを作成（未存在時）し、一時プローブファイルの作成と削除で書き込み可能か検証する
pub fn verify_dir_writable(dir: &Path) -> Result<(), String> {
    if dir.exists() && !dir.is_dir() {
        return Err("指定されたパスはフォルダではありません".to_string());
    }
    std::fs::create_dir_all(dir)
        .map_err(|e| format!("フォルダを作成できませんでした: {}", e))?;

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let probe_name = format!(".veloce_write_probe_{}_{}", std::process::id(), nanos);
    let probe_path = dir.join(probe_name);

    let write_res = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&probe_path)?;
        f.write_all(b"veloce")?;
        f.flush()?;
        Ok(())
    })();

    let _ = std::fs::remove_file(&probe_path);

    write_res.map_err(|e| format!("指定されたフォルダに書き込みできませんでした: {}", e))
}

/// 既定フォルダ内のポインタ JSON (`data_folder.json`) を読み取り、有効なデータフォルダを解決する（テスト可能な純粋関数）
pub fn resolve_data_dir_from_default(default_dir: &Path) -> ResolvedDataDir {
    let pointer_path = default_dir.join(DATA_FOLDER_POINTER_FILE);
    if !pointer_path.exists() {
        return ResolvedDataDir {
            effective_path: default_dir.to_path_buf(),
            default_path: default_dir.to_path_buf(),
            is_custom: false,
            fell_back: false,
        };
    }

    let content = match std::fs::read_to_string(&pointer_path) {
        Ok(c) => c,
        Err(_) => {
            return ResolvedDataDir {
                effective_path: default_dir.to_path_buf(),
                default_path: default_dir.to_path_buf(),
                is_custom: false,
                fell_back: true,
            };
        }
    };

    let parsed: DataFolderPointer = match serde_json::from_str(&content) {
        Ok(p) => p,
        Err(_) => {
            return ResolvedDataDir {
                effective_path: default_dir.to_path_buf(),
                default_path: default_dir.to_path_buf(),
                is_custom: false,
                fell_back: true,
            };
        }
    };

    let trimmed = parsed.data_dir.trim();
    if trimmed.is_empty() {
        return ResolvedDataDir {
            effective_path: default_dir.to_path_buf(),
            default_path: default_dir.to_path_buf(),
            is_custom: false,
            fell_back: true,
        };
    }

    let target = PathBuf::from(trimmed);
    if !target.is_absolute() {
        return ResolvedDataDir {
            effective_path: default_dir.to_path_buf(),
            default_path: default_dir.to_path_buf(),
            is_custom: false,
            fell_back: true,
        };
    }

    if paths_equal_normalized(&target, default_dir) {
        return ResolvedDataDir {
            effective_path: default_dir.to_path_buf(),
            default_path: default_dir.to_path_buf(),
            is_custom: false,
            fell_back: false,
        };
    }

    match verify_dir_writable(&target) {
        Ok(()) => ResolvedDataDir {
            effective_path: target,
            default_path: default_dir.to_path_buf(),
            is_custom: true,
            fell_back: false,
        },
        Err(_) => ResolvedDataDir {
            effective_path: default_dir.to_path_buf(),
            default_path: default_dir.to_path_buf(),
            is_custom: false,
            fell_back: true,
        },
    }
}

/// 既定フォルダへポインタ JSON (`data_folder.json`) を書き込む
pub fn write_data_folder_pointer(default_dir: &Path, target_dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(default_dir)
        .map_err(|e| format!("既定データフォルダの作成に失敗しました: {}", e))?;
    let pointer = DataFolderPointer {
        data_dir: target_dir.to_string_lossy().to_string(),
    };
    let json = serde_json::to_string_pretty(&pointer)
        .map_err(|e| format!("ポインタ設定のシリアライズに失敗しました: {}", e))?;
    let pointer_path = default_dir.join(DATA_FOLDER_POINTER_FILE);
    std::fs::write(&pointer_path, json)
        .map_err(|e| format!("ポインタ設定の保存に失敗しました: {}", e))
}

/// 既定フォルダのポインタ JSON (`data_folder.json`) を削除する（未存在時は正常終了）
pub fn remove_data_folder_pointer(default_dir: &Path) -> Result<(), String> {
    let pointer_path = default_dir.join(DATA_FOLDER_POINTER_FILE);
    if pointer_path.exists() {
        std::fs::remove_file(&pointer_path)
            .map_err(|e| format!("ポインタ設定の削除に失敗しました: {}", e))?;
    }
    Ok(())
}

/// 起動時に1回だけ解決・キャッシュされたデータフォルダ情報を取得する
pub fn get_resolved_data_dir() -> Option<&'static ResolvedDataDir> {
    RESOLVED_DATA_DIR
        .get_or_init(|| get_default_data_dir().map(|d| resolve_data_dir_from_default(&d)))
        .as_ref()
}

/// 有効なアプリケーションデータディレクトリを取得する（ポインタ解決済みのキャッシュを返却）
pub fn get_veloce_data_dir() -> Option<PathBuf> {
    get_resolved_data_dir().map(|r| r.effective_path.clone())
}

/// 現在のデータフォルダ解決状態（有効パス・既定パス・カスタム使用有無・フォールバック有無）を返却する
#[tauri::command]
pub fn get_data_folder_status() -> DataFolderStatus {
    if let Some(resolved) = get_resolved_data_dir() {
        DataFolderStatus {
            effective_path: resolved.effective_path.to_string_lossy().to_string(),
            default_path: resolved.default_path.to_string_lossy().to_string(),
            is_custom: resolved.is_custom,
            fell_back: resolved.fell_back,
        }
    } else {
        DataFolderStatus {
            effective_path: ".veloce_cache".to_string(),
            default_path: ".veloce_cache".to_string(),
            is_custom: false,
            fell_back: false,
        }
    }
}

/// フロントエンドからのデバッグログを出力する
#[tauri::command]
pub fn debug_log(msg: String) {
    println!("[JS DEBUG] {}", msg);
}

/// アプリケーションのライセンステキストを取得する
#[tauri::command]
pub fn get_license_text() -> String {
    include_str!("../../LICENSE.md").to_string()
}

/// パス文字列と mtime (更新日時) から xxHash (xxh3_64) を中間ヒープアロケーションなしで高速計算する
///
/// 入力バイト列: `"{path}_{mtime}"` の UTF-8 バイト列（旧実装と 100% 互換）
/// スタック上の固定バッファに mtime をフォーマットし、ストリーミングハッシャーに逐次投入することで
/// `format!("{}_{}", path, mtime)` によるヒープアロケーション（String割り当て）を排除する。
pub fn hash_path_mtime<T: std::fmt::Display>(path: &str, mtime: T) -> u64 {
    use std::io::Write;
    let mut hasher = xxhash_rust::xxh3::Xxh3::new();
    hasher.update(path.as_bytes());
    hasher.update(b"_");
    let mut num_buf = [0u8; 32];
    let mut cursor = std::io::Cursor::new(&mut num_buf[..]);
    let _ = write!(cursor, "{}", mtime);
    let written = cursor.position() as usize;
    hasher.update(&num_buf[..written]);
    hasher.digest()
}

/// パスと mtime から 16文字の16進数キャッシュキー (`{:016x}`) を生成する
pub fn hash_path_mtime_hex<T: std::fmt::Display>(path: &str, mtime: T) -> String {
    format!("{:016x}", hash_path_mtime(path, mtime))
}

/// OSのCSPRNGが使用できない環境向けのフォールバックトークン生成。
/// 標準ライブラリの `RandomState`（OS乱数シードで初期化される独立したハッシャー状態）を
/// 前半64bit・後半64bitそれぞれに別個に混合し、128ビット全体が独立したエントロピーを持つようにする。
fn generate_fallback_token(seed_addr: usize) -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let pid = std::process::id();

    let mut hasher1 = RandomState::new().build_hasher();
    hasher1.write_u128(nanos);
    hasher1.write_u32(pid);
    hasher1.write_usize(seed_addr);
    let r1 = hasher1.finish();

    let mut hasher2 = RandomState::new().build_hasher();
    hasher2.write_u64(r1);
    hasher2.write_u128(nanos.wrapping_add(1));
    hasher2.write_usize(seed_addr.wrapping_mul(0x9E37_79B9_7F4A_7C15));
    let r2 = hasher2.finish();

    let mut mix1 = [0u8; 24];
    mix1[..16].copy_from_slice(&nanos.to_le_bytes());
    mix1[16..].copy_from_slice(&r1.to_le_bytes());
    let h1 = xxhash_rust::xxh3::xxh3_64(&mix1);

    let mut mix2 = [0u8; 24];
    mix2[..8].copy_from_slice(&h1.to_le_bytes());
    mix2[8..16].copy_from_slice(&r2.to_le_bytes());
    mix2[16..].copy_from_slice(&(seed_addr as u64).to_le_bytes());
    let h2 = xxhash_rust::xxh3::xxh3_64(&mix2);

    format!("{:016x}{:016x}", h1, h2)
}

/// 暗号学的に安全な疑似乱数生成器（CSPRNG）を用いて128ビット（32文字hex）のセッショントークンを生成します。
pub fn generate_secure_token() -> String {
    let mut random_bytes = [0u8; 16];
    #[cfg(target_os = "windows")]
    {
        #[link(name = "advapi32")]
        extern "system" {
            #[link_name = "SystemFunction036"]
            fn RtlGenRandom(pb_buffer: *mut u8, cb_buffer: u32) -> u8;
        }
        let success = unsafe { RtlGenRandom(random_bytes.as_mut_ptr(), random_bytes.len() as u32) != 0 };
        if success {
            return random_bytes.iter().map(|b| format!("{:02x}", b)).collect();
        }
    }
    // 非Windows環境または万が一のOS乱数生成失敗時のフォールバック
    generate_fallback_token(random_bytes.as_ptr() as usize)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_generate_secure_token_length_and_uniqueness() {
        let token1 = generate_secure_token();
        let token2 = generate_secure_token();
        assert_eq!(token1.len(), 32);
        assert_eq!(token2.len(), 32);
        assert_ne!(token1, token2, "2回生成したトークンが一意であること");
        assert!(token1.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn test_generate_fallback_token_independent_entropy() {
        let fb1 = generate_fallback_token(0x12345678);
        let fb2 = generate_fallback_token(0x12345678);
        assert_eq!(fb1.len(), 32);
        assert_eq!(fb2.len(), 32);
        assert_ne!(fb1, fb2, "同一アドレス引数でも RandomState により異なるトークンが生成されること");

        let h1 = u64::from_str_radix(&fb1[..16], 16).unwrap();
        let deterministic_h2 = format!("{:016x}", xxhash_rust::xxh3::xxh3_64(&h1.to_le_bytes()));
        assert_ne!(
            &fb1[16..],
            deterministic_h2,
            "後半64bitが前半64bitからの単純な決定論的ハッシュではないこと"
        );
    }

    #[test]
    fn test_hash_path_mtime_matches_legacy_format() {
        let u64_cases = [
            ("C:\\images\\photo.png", 1700000000u64),
            ("D:/novelai/generation_001.webp", 1712345678901u64),
            ("\\\\?\\UNC\\server\\share\\art.png", 0u64),
            ("日本語パス/テスト_画像.png", 999999999999u64),
        ];

        for (path, mtime) in u64_cases {
            let legacy_digest = xxhash_rust::xxh3::xxh3_64(format!("{}_{}", path, mtime).as_bytes());
            let optimized_digest = hash_path_mtime(path, mtime);
            assert_eq!(
                legacy_digest, optimized_digest,
                "Hash mismatch for path '{}' and mtime '{}'",
                path, mtime
            );

            let legacy_hex = format!("{:016x}", legacy_digest);
            let optimized_hex = hash_path_mtime_hex(path, mtime);
            assert_eq!(legacy_hex, optimized_hex);
        }

        let i64_cases = [
            ("C:\\images\\photo.png", 1700000000i64),
            ("D:/novelai/generation_001.webp", 1712345678901i64),
            ("\\\\?\\UNC\\server\\share\\art.png", 0i64),
            ("日本語パス/テスト_画像.png", 999999999999i64),
        ];

        for (path, mtime) in i64_cases {
            let legacy_digest = xxhash_rust::xxh3::xxh3_64(format!("{}_{}", path, mtime).as_bytes());
            let optimized_digest = hash_path_mtime(path, mtime);
            assert_eq!(legacy_digest, optimized_digest);

            let legacy_hex = format!("{:016x}", legacy_digest);
            let optimized_hex = hash_path_mtime_hex(path, mtime);
            assert_eq!(legacy_hex, optimized_hex);
        }
    }

    #[test]
    fn test_resolve_data_dir_no_pointer_uses_default() {
        let tmp = tempfile::tempdir().unwrap();
        let default_dir = tmp.path().join("Veloce");
        std::fs::create_dir_all(&default_dir).unwrap();

        let resolved = resolve_data_dir_from_default(&default_dir);
        assert_eq!(resolved.effective_path, default_dir);
        assert_eq!(resolved.default_path, default_dir);
        assert!(!resolved.is_custom);
        assert!(!resolved.fell_back);
    }

    #[test]
    fn test_resolve_data_dir_valid_pointer_uses_custom() {
        let tmp = tempfile::tempdir().unwrap();
        let default_dir = tmp.path().join("Veloce");
        let custom_dir = tmp.path().join("CustomData");
        std::fs::create_dir_all(&default_dir).unwrap();

        write_data_folder_pointer(&default_dir, &custom_dir).unwrap();

        let resolved = resolve_data_dir_from_default(&default_dir);
        assert_eq!(resolved.effective_path, custom_dir);
        assert_eq!(resolved.default_path, default_dir);
        assert!(resolved.is_custom);
        assert!(!resolved.fell_back);
        assert!(custom_dir.is_dir(), "カスタムフォルダが自動作成されること");
    }

    #[test]
    fn test_resolve_data_dir_unwritable_target_falls_back_with_flag() {
        let tmp = tempfile::tempdir().unwrap();
        let default_dir = tmp.path().join("Veloce");
        std::fs::create_dir_all(&default_dir).unwrap();

        // 通常ファイルを親パスとして指定し、ディレクトリ作成・書き込みが確実に失敗する状況を作る
        let blocker_file = tmp.path().join("not_a_dir");
        std::fs::write(&blocker_file, b"file").unwrap();
        let invalid_target = blocker_file.join("sub");

        write_data_folder_pointer(&default_dir, &invalid_target).unwrap();

        let resolved = resolve_data_dir_from_default(&default_dir);
        assert_eq!(resolved.effective_path, default_dir);
        assert_eq!(resolved.default_path, default_dir);
        assert!(!resolved.is_custom);
        assert!(resolved.fell_back);
    }

    #[test]
    fn test_resolve_data_dir_broken_json_falls_back_with_flag() {
        let tmp = tempfile::tempdir().unwrap();
        let default_dir = tmp.path().join("Veloce");
        std::fs::create_dir_all(&default_dir).unwrap();

        std::fs::write(default_dir.join(DATA_FOLDER_POINTER_FILE), "{ broken json").unwrap();

        let resolved = resolve_data_dir_from_default(&default_dir);
        assert_eq!(resolved.effective_path, default_dir);
        assert_eq!(resolved.default_path, default_dir);
        assert!(!resolved.is_custom);
        assert!(resolved.fell_back);
    }

    #[test]
    fn test_resolve_data_dir_relative_path_falls_back_with_flag() {
        let tmp = tempfile::tempdir().unwrap();
        let default_dir = tmp.path().join("Veloce");
        std::fs::create_dir_all(&default_dir).unwrap();

        std::fs::write(
            default_dir.join(DATA_FOLDER_POINTER_FILE),
            r#"{"data_dir": "relative/path"}"#,
        )
        .unwrap();

        let resolved = resolve_data_dir_from_default(&default_dir);
        assert_eq!(resolved.effective_path, default_dir);
        assert!(!resolved.is_custom);
        assert!(resolved.fell_back);
    }
}
