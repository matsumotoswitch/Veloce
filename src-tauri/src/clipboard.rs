//! # Veloce - Image Clipboard & NovelAI Metadata Preservation Module (clipboard.rs)
//!
//! メイン画面および独立ビューアからの `Ctrl+C`（`copy_image_to_clipboard`）において、
//! 対象画像に NovelAI メタデータ（PNG `tEXt`/`zTXt`/`iTXt`、JPEG COM、EXIF `UserComment`、
//! XMP、WebP EXIF、Stealth PNGInfo、Photoshop 8BIM/IPTC 等）が含まれる場合に、
//! メモリ上で `tEXt`/`iTXt` チャンク入りの PNG バイト列を生成して Windows クリップボードへ設定する。
//!
//! ## 設計上の責務
//! - 元ファイルは読み取り専用で扱い、一切変更せず一時ファイルも作成しない。
//! - 直接取得できた `Comment` JSON はパースによる再シリアライズを行わず、元のバイト列をそのまま
//!   PNG テキストチャンク（ASCII は `tEXt`、非 ASCII バイトを含む場合は非圧縮 UTF-8 `iTXt`）へ
//!   格納する（`request_type` 等のフィールド欠落やキー順変化を防止）。
//! - `Title` / `Description` / `Software` / `Source` / `Generation time` 等のテキストチャンクは、
//!   Latin-1 で表せる場合は `tEXt`、日本語等の非 Latin-1 文字を含む場合は非圧縮 UTF-8 `iTXt` で書き込む。
//! - Photoshop 8BIM Slices や IPTC 等、生 JSON を直接持たない NAI 画像は既存メタデータ抽出結果から
//!   最小限の Comment JSON を再構成する（再構成不能な場合はエラーにせずピクセルのみコピーへフォールバック）。
//! - Windows クリップボードへは単一の `OpenClipboard` / `EmptyClipboard` セッション内で、
//!   登録形式 `"PNG"`（メタデータチャンク入り PNG バイト列）と `CF_DIBV5`（従来互換のピクセル形式）の両方を
//!   設定する。`CF_HDROP` は設定しない。
//! - NAI メタデータを持たない通常画像は従来の `arboard` 経路（ピクセルのみコピー）をそのまま維持する。

use std::borrow::Cow;
use std::path::Path;

use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{DynamicImage, ExtendedColorType, ImageEncoder, RgbaImage};

/// クリップボード用 PNG の `tEXt`/`iTXt` チャンクへ埋め込む NovelAI メタデータ。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NaiClipboardMetadata {
    /// キーワード `Title` へ書き込むタイトル（元画像にある場合のみ保持）。
    pub(crate) title: Option<String>,
    /// キーワード `Description` へ書き込むプロンプト文字列
    /// （元画像の `Description` を優先保持し、未設定時は `Comment` JSON の `prompt` から補完）。
    pub(crate) description: Option<String>,
    /// キーワード `Source` へ書き込むモデル名（取得できた場合のみ）。
    pub(crate) source: Option<String>,
    /// 生成時刻の `(キーワード表記, 値)`（元画像が `Generation time` または `Generation_time` の表記をそのまま保持）。
    pub(crate) generation_time: Option<(String, String)>,
    /// キーワード `Comment` へ書き込む JSON バイト列（直接取得時は元バイト列をそのまま保持）。
    pub(crate) comment_json: Vec<u8>,
}

/// 元画像のコンテナ外側（PNG テキストチャンク / EXIF 等）から得られた補助メタデータ群。
#[derive(Debug, Default, Clone, Copy)]
struct OuterNaiHints<'a> {
    title: Option<&'a str>,
    description: Option<&'a str>,
    software: Option<&'a str>,
    source: Option<&'a str>,
    generation_time: Option<(&'a str, &'a str)>,
}

/// PNG テキストチャンクへ安全に格納できる非空文字列として元値をそのまま保持する（NUL のみ除去）。
fn preserve_optional_text(raw: Option<&str>) -> Option<String> {
    let cleaned = raw?.replace('\0', "");
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// `(キーワード, 値)` ペアの値を NUL 除去のうえ非空で保持する。
fn preserve_optional_kv(raw: Option<(&str, &str)>) -> Option<(String, String)> {
    let (key, val) = raw?;
    let cleaned_key = preserve_optional_text(Some(key))?;
    let cleaned_val = preserve_optional_text(Some(val))?;
    Some((cleaned_key, cleaned_val))
}

/// クリップボード PNG の `Description` 値を解決する。
/// 元画像側に `Description` がある場合はその値をそのまま優先保持し、
/// 存在しない場合は `Comment` JSON 内の `prompt`（または `v4_prompt.caption.base_caption`）を補完する。
fn resolve_description(
    map: &serde_json::Map<String, serde_json::Value>,
    outer_description: Option<&str>,
) -> Option<String> {
    if let Some(desc) = preserve_optional_text(outer_description) {
        return Some(desc);
    }
    if let Some(prompt) = preserve_optional_text(map.get("prompt").and_then(|v| v.as_str())) {
        return Some(prompt);
    }
    let v4_base = map
        .get("v4_prompt")
        .and_then(|v| v.get("caption"))
        .and_then(|v| v.get("base_caption"))
        .and_then(|v| v.as_str());
    preserve_optional_text(v4_base)
}

/// 文字列に `"novelai"`（ASCII 大文字小文字非区別）が含まれるかを判定する。
fn contains_novelai_ascii(s: &str) -> bool {
    s.to_ascii_lowercase().contains("novelai")
}

/// `Source` 値として妥当なモデル名（空文字・単体 `"NovelAI"`・Photoshop 固定値でない）かを判定する。
fn normalize_model_source(raw: Option<&str>) -> Option<String> {
    let s = raw?.replace('\0', "");
    let trimmed = s.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("novelai")
        || trimmed.starts_with("Adobe Photoshop")
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// JSON オブジェクトが ComfyUI のワークフロー／ノードグラフ形式かを判定する。
fn is_comfyui_json_object(map: &serde_json::Map<String, serde_json::Value>) -> bool {
    if map.contains_key("nodes") && map.contains_key("links") {
        return true;
    }
    if !map.is_empty()
        && map.values().all(|v| {
            v.as_object()
                .map_or(false, |o| o.contains_key("class_type"))
        })
    {
        return true;
    }
    false
}

/// JSON オブジェクトが NovelAI 生成メタデータであるかを判定する。
fn is_nai_json_object(
    map: &serde_json::Map<String, serde_json::Value>,
    outer_hint_is_nai: bool,
) -> bool {
    if map.is_empty() || is_comfyui_json_object(map) {
        return false;
    }

    if outer_hint_is_nai {
        return true;
    }

    for key in ["Software", "Source", "model_name", "model"] {
        if let Some(s) = map.get(key).and_then(|v| v.as_str()) {
            if contains_novelai_ascii(s) {
                return true;
            }
        }
    }

    const NAI_DISTINCTIVE_KEYS: &[&str] = &[
        "v4_prompt",
        "v4_negative_prompt",
        "signed_hash",
        "request_type",
        "actual_prompts",
        "sm",
        "sm_dyn",
        "cfg_rescale",
        "noise_schedule",
        "legacy_v3_extend",
        "uncond_scale",
        "dynamic_thresholding",
    ];
    if NAI_DISTINCTIVE_KEYS.iter().any(|k| map.contains_key(*k)) {
        return true;
    }

    // NovelAI V1/V2/V3 互換（文字列 prompt に加え uc / sampler / steps / seed のいずれかを保持）
    if map.get("prompt").and_then(|v| v.as_str()).is_some()
        && (map.contains_key("uc")
            || map.contains_key("sampler")
            || map.contains_key("steps")
            || map.contains_key("seed"))
    {
        return true;
    }

    false
}

/// JSON 本体および外側メタデータヒントから `Source`（モデル名）を優先順で解決する。
fn resolve_source_model_name(
    map: &serde_json::Map<String, serde_json::Value>,
    outer_source: Option<&str>,
    outer_software: Option<&str>,
) -> Option<String> {
    if let Some(s) = normalize_model_source(outer_source) {
        return Some(s);
    }
    for key in ["model_name", "Source", "model"] {
        if let Some(s) = normalize_model_source(map.get(key).and_then(|v| v.as_str())) {
            return Some(s);
        }
    }
    if let Some(sw) = outer_software {
        if contains_novelai_ascii(sw) {
            if let Some(s) = normalize_model_source(Some(sw)) {
                return Some(s);
            }
        }
    }
    None
}

/// EXIF `UserComment` 等の先頭文字コードプレフィックスを剥がし、可能な限り元 UTF-8 バイト列を保持した文字列へ変換する。
fn decode_candidate_text<'a>(raw_bytes: &'a [u8], strip_exif_prefix: bool) -> Cow<'a, str> {
    let mut slice = raw_bytes;
    let mut force_decode = false;
    if strip_exif_prefix && slice.len() >= 8 {
        if slice.starts_with(b"ASCII\0\0\0") || slice.starts_with(b"\0\0\0\0\0\0\0\0") {
            slice = &slice[8..];
        } else if slice.starts_with(b"UNICODE\0") {
            slice = &slice[8..];
            force_decode = true;
        }
    }

    if !force_decode {
        if let Ok(s) = std::str::from_utf8(slice) {
            return Cow::Borrowed(s);
        }
    }
    Cow::Owned(crate::metadata::decode_metadata_string(slice))
}

/// `generation_data` 単一ラップ JSON（`{"generation_data": {...}}`）から内側 `{...}` の生スライスを切り出す。
fn slice_inner_generation_data_raw(raw_outer: &str) -> Option<&str> {
    let key_pos = raw_outer.find("\"generation_data\"")?;
    let after_key = &raw_outer[key_pos + "\"generation_data\"".len()..];
    let colon_pos = after_key.find(':')?;
    let after_colon = after_key[colon_pos + 1..].trim_start();
    if !after_colon.starts_with('{') {
        return None;
    }
    let mut iter =
        serde_json::Deserializer::from_str(after_colon).into_iter::<serde_json::Value>();
    match iter.next() {
        Some(Ok(serde_json::Value::Object(_))) => Some(&after_colon[..iter.byte_offset()]),
        _ => None,
    }
}

/// 候補バイト列から NovelAI の生 `Comment` JSON を再シリアライズせずに抽出する。
fn try_extract_raw_nai_json(
    raw_bytes: &[u8],
    strip_exif_prefix: bool,
    hints: OuterNaiHints<'_>,
) -> Option<NaiClipboardMetadata> {
    if raw_bytes.is_empty() {
        return None;
    }

    let decoded = decode_candidate_text(raw_bytes, strip_exif_prefix);
    let trimmed = decoded.trim_matches(|c: char| c == '\0' || c.is_ascii_whitespace());
    if !trimmed.contains('{') {
        return None;
    }

    let mut idx = 0usize;
    while idx < trimmed.len() {
        let Some(rel_start) = trimmed[idx..].find('{') else {
            break;
        };
        let start = idx + rel_start;
        let candidate = &trimmed[start..];
        let mut iter =
            serde_json::Deserializer::from_str(candidate).into_iter::<serde_json::Value>();
        if let Some(Ok(serde_json::Value::Object(obj))) = iter.next() {
            let end_offset = iter.byte_offset();
            let raw_obj_str = &candidate[..end_offset];

            // パターン 1: WebP EXIF / Stealth の二重エンコードラッパー
            // {"Title": "...", "Description": "...", "Software": "NovelAI", "Source": "...", "Generation_time": "...", "Comment": "{\"prompt\": ...}"}
            if let Some(inner_comment_str) = obj.get("Comment").and_then(|v| v.as_str()) {
                let inner_trimmed =
                    inner_comment_str.trim_matches(|c: char| c == '\0' || c.is_ascii_whitespace());
                if inner_trimmed.starts_with('{') && !inner_trimmed.as_bytes().contains(&0) {
                    if let Ok(serde_json::Value::Object(inner_map)) =
                        serde_json::from_str::<serde_json::Value>(inner_trimmed)
                    {
                        let wrap_title = obj
                            .get("Title")
                            .and_then(|v| v.as_str())
                            .or(hints.title);
                        let wrap_sw = obj
                            .get("Software")
                            .and_then(|v| v.as_str())
                            .or(hints.software);
                        let wrap_src = obj
                            .get("Source")
                            .and_then(|v| v.as_str())
                            .or(hints.source);
                        let wrap_desc = obj
                            .get("Description")
                            .and_then(|v| v.as_str())
                            .or(hints.description);
                        let wrap_gen_time = obj
                            .get("Generation time")
                            .and_then(|v| v.as_str())
                            .map(|s| ("Generation time", s))
                            .or_else(|| {
                                obj.get("Generation_time")
                                    .and_then(|v| v.as_str())
                                    .map(|s| ("Generation_time", s))
                            })
                            .or(hints.generation_time);
                        let hint_nai = wrap_sw.map_or(false, contains_novelai_ascii)
                            || wrap_src.map_or(false, contains_novelai_ascii);

                        if is_nai_json_object(&inner_map, hint_nai) {
                            let source = resolve_source_model_name(&inner_map, wrap_src, wrap_sw);
                            let description = resolve_description(&inner_map, wrap_desc);
                            return Some(NaiClipboardMetadata {
                                title: preserve_optional_text(wrap_title),
                                description,
                                source,
                                generation_time: preserve_optional_kv(wrap_gen_time),
                                comment_json: inner_trimmed.as_bytes().to_vec(),
                            });
                        }
                    }
                }
            }

            // パターン 2: {"generation_data": {...}} 単一ラッパー
            if obj.len() == 1 {
                if let Some(serde_json::Value::Object(gen_map)) = obj.get("generation_data") {
                    let hint_nai = hints.software.map_or(false, contains_novelai_ascii)
                        || hints.source.map_or(false, contains_novelai_ascii);
                    if is_nai_json_object(gen_map, hint_nai) {
                        if let Some(inner_raw) = slice_inner_generation_data_raw(raw_obj_str) {
                            if !inner_raw.as_bytes().contains(&0) {
                                let source = resolve_source_model_name(
                                    gen_map,
                                    hints.source,
                                    hints.software,
                                );
                                let description = resolve_description(gen_map, hints.description);
                                return Some(NaiClipboardMetadata {
                                    title: preserve_optional_text(hints.title),
                                    description,
                                    source,
                                    generation_time: preserve_optional_kv(hints.generation_time),
                                    comment_json: inner_raw.as_bytes().to_vec(),
                                });
                            }
                        }
                    }
                }
            }

            // パターン 3: 直接 NAI Comment JSON（元のバイト列をそのまま保持）
            let hint_nai = hints.software.map_or(false, contains_novelai_ascii)
                || hints.source.map_or(false, contains_novelai_ascii);
            if is_nai_json_object(&obj, hint_nai) && !raw_obj_str.as_bytes().contains(&0) {
                let source = resolve_source_model_name(&obj, hints.source, hints.software);
                let description = resolve_description(&obj, hints.description);
                return Some(NaiClipboardMetadata {
                    title: preserve_optional_text(hints.title),
                    description,
                    source,
                    generation_time: preserve_optional_kv(hints.generation_time),
                    comment_json: raw_obj_str.as_bytes().to_vec(),
                });
            }

            idx = start + end_offset.max(1);
            continue;
        }

        idx = start + 1;
    }

    None
}

/// 生 Comment JSON が直接取得できない NAI 画像（Photoshop 8BIM Slices / IPTC 等）向けに、
/// 抽出済みのプロンプト・除外要素・モデル名・解像度から最小限の Comment JSON を再構成する。
fn reconstruct_nai_comment_json(
    prompt: &str,
    negative_prompt: &str,
    source: Option<&str>,
    width: u32,
    height: u32,
) -> Option<Vec<u8>> {
    let prompt_clean = prompt.replace('\0', "");
    let prompt_trimmed = prompt_clean.trim();
    if prompt_trimmed.is_empty() || prompt_trimmed.contains("Steps: ") {
        return None;
    }

    let neg_clean = negative_prompt.replace('\0', "");
    let neg_trimmed = neg_clean.trim();

    let mut map = serde_json::Map::new();
    map.insert(
        "prompt".to_string(),
        serde_json::Value::String(prompt_trimmed.to_string()),
    );
    map.insert(
        "uc".to_string(),
        serde_json::Value::String(neg_trimmed.to_string()),
    );
    if width > 0 {
        map.insert("width".to_string(), serde_json::json!(width));
    }
    if height > 0 {
        map.insert("height".to_string(), serde_json::json!(height));
    }

    let is_v4_or_v5 = source.map_or(false, |s| {
        let u = s.to_ascii_uppercase();
        u.contains("V4") || u.contains("V5")
    });
    if is_v4_or_v5 {
        map.insert(
            "v4_prompt".to_string(),
            serde_json::json!({
                "caption": {
                    "base_caption": prompt_trimmed,
                    "char_captions": []
                },
                "use_coords": false,
                "use_order": true
            }),
        );
        map.insert(
            "v4_negative_prompt".to_string(),
            serde_json::json!({
                "caption": {
                    "base_caption": neg_trimmed,
                    "char_captions": []
                },
                "use_coords": false,
                "use_order": false
            }),
        );
    }

    if let Some(model_name) = normalize_model_source(source) {
        map.insert(
            "model_name".to_string(),
            serde_json::Value::String(model_name),
        );
    }

    let bytes = serde_json::to_vec(&serde_json::Value::Object(map)).ok()?;
    if bytes.contains(&0) {
        return None;
    }
    Some(bytes)
}

/// 対象画像ファイルからクリップボード埋め込み用の NovelAI メタデータを抽出する。
/// NovelAI 以外の画像（通常写真・A1111・ComfyUI 等）や再構成不能な場合は `None` を返す。
pub(crate) fn extract_nai_clipboard_metadata(
    file_path: &str,
    decoded_width: u32,
    decoded_height: u32,
) -> Option<NaiClipboardMetadata> {
    let lower_path = file_path.to_lowercase();
    let container = crate::metadata::detect_image_container(file_path, &lower_path);

    if container == "png" {
        let (chunks, _chunk_types, _w, _h, color_type) =
            crate::metadata::parse_png_chunks_with_dimensions_and_types(file_path);
        let outer_title = chunks.get("Title").map(|s| s.as_str());
        let outer_software = chunks.get("Software").map(|s| s.as_str());
        let outer_source = chunks.get("Source").map(|s| s.as_str());
        let outer_desc = chunks
            .get("Description")
            .or_else(|| chunks.get("ImageDescription"))
            .map(|s| s.as_str());
        let outer_generation_time = chunks
            .get("Generation time")
            .map(|s| ("Generation time", s.as_str()))
            .or_else(|| {
                chunks
                    .get("Generation_time")
                    .map(|s| ("Generation_time", s.as_str()))
            });
        let png_hints = OuterNaiHints {
            title: outer_title,
            description: outer_desc,
            software: outer_software,
            source: outer_source,
            generation_time: outer_generation_time,
        };

        if let Some(comment) = chunks.get("Comment") {
            if let Some(meta) = try_extract_raw_nai_json(comment.as_bytes(), false, png_hints) {
                return Some(meta);
            }
        }

        // アルファチャンネルを持つ PNG のみ Stealth PNGInfo をフォールバック試行
        if color_type == 6 || color_type == 4 {
            if let Some((stealth, _)) = crate::metadata::extract_stealth_pnginfo_with_type(file_path)
            {
                if let Some(meta) = try_extract_raw_nai_json(stealth.as_bytes(), false, png_hints) {
                    return Some(meta);
                }
            }
        }

        // Comment JSON がないが Software/Source が明確に NovelAI かつ Description プロンプトがある場合のみ再構成
        let is_explicit_nai = outer_software.map_or(false, contains_novelai_ascii)
            || outer_source.map_or(false, contains_novelai_ascii);
        if is_explicit_nai {
            if let Some(desc) = outer_desc {
                let source = normalize_model_source(outer_source)
                    .or_else(|| normalize_model_source(outer_software));
                if let Some(comment_json) = reconstruct_nai_comment_json(
                    desc,
                    "",
                    source.as_deref(),
                    decoded_width,
                    decoded_height,
                ) {
                    return Some(NaiClipboardMetadata {
                        title: preserve_optional_text(outer_title),
                        description: preserve_optional_text(Some(desc)),
                        source,
                        generation_time: preserve_optional_kv(outer_generation_time),
                        comment_json,
                    });
                }
            }
        }

        return None;
    }

    if container == "jpeg" || container == "webp" {
        let exif_data = if container == "webp" {
            crate::metadata::parse_webp_exif(file_path)
        } else {
            crate::metadata::parse_jpeg_exif(file_path)
        };

        let outer_software_owned = exif_data.get("Software").map(|b| {
            crate::metadata::decode_metadata_string(b)
                .trim_end_matches('\0')
                .trim()
                .to_string()
        });
        let outer_software = outer_software_owned
            .as_deref()
            .filter(|s| !s.is_empty());

        let outer_desc_owned = exif_data.get("ImageDescription").map(|b| {
            crate::metadata::decode_metadata_string(b)
                .trim_end_matches('\0')
                .trim()
                .to_string()
        });
        let outer_desc = outer_desc_owned.as_deref().filter(|s| !s.is_empty());

        let exif_hints = OuterNaiHints {
            description: outer_desc,
            software: outer_software,
            ..OuterNaiHints::default()
        };

        // 1. 直接 JSON 取得候補（元バイト列を最優先で保持）
        let raw_candidates: &[(&str, bool)] = &[
            ("Comment", false),
            ("UserComment", true),
            ("ImageDescription", false),
            ("Make", false),
        ];
        for &(key, strip_exif_prefix) in raw_candidates {
            if let Some(bytes) = exif_data.get(key) {
                // ImageDescription 自体が JSON 候補である場合は生 JSON を Description に流用せず、
                // JSON 内の Description または prompt から解決する
                let candidate_hints = if key == "ImageDescription" {
                    OuterNaiHints {
                        software: outer_software,
                        ..OuterNaiHints::default()
                    }
                } else {
                    exif_hints
                };
                if let Some(meta) =
                    try_extract_raw_nai_json(bytes, strip_exif_prefix, candidate_hints)
                {
                    return Some(meta);
                }
            }
        }

        // 2. JPEG 生ストリームフォールバック（metadata.rs と同じ先頭 2MB スキャン）
        if container == "jpeg" {
            if let Ok(file) = std::fs::File::open(file_path) {
                if let Ok(mmap) = unsafe { memmap2::MmapOptions::new().map(&file) } {
                    let buf = &mmap[..];
                    let search_limit = std::cmp::min(buf.len(), 2 * 1024 * 1024);
                    let search_buf = &buf[..search_limit];
                    if let Some(pos) = search_buf
                        .windows(9)
                        .position(|w| w == b"{\"prompt\"" || w == b"{\"v4_pro")
                    {
                        if let Some(meta) =
                            try_extract_raw_nai_json(&search_buf[pos..], false, exif_hints)
                        {
                            return Some(meta);
                        }
                    }
                }
            }
        }

        // 3. WebP の Stealth PNGInfo フォールバック
        if container == "webp" {
            if let Some((stealth, _)) = crate::metadata::extract_stealth_pnginfo_with_type(file_path)
            {
                if let Some(meta) =
                    try_extract_raw_nai_json(stealth.as_bytes(), false, exif_hints)
                {
                    return Some(meta);
                }
            }
        }

        // 4. Photoshop 8BIM Slices / IPTC 等の非 JSON NAI メタデータからの Comment JSON 再構成
        let is_explicit_nai = outer_software.map_or(false, contains_novelai_ascii);
        if is_explicit_nai {
            let decoded_comment = exif_data
                .get("Comment")
                .map(|b| decode_candidate_text(b, false).into_owned())
                .or_else(|| {
                    exif_data
                        .get("UserComment")
                        .map(|b| decode_candidate_text(b, true).into_owned())
                })
                .map(|s| s.trim_matches(|c: char| c == '\0' || c.is_ascii_whitespace()).to_string())
                .unwrap_or_default();

            let (prompt, negative_prompt) = if let Some(desc) = outer_desc {
                let neg = if !decoded_comment.is_empty()
                    && !decoded_comment.contains("Steps: ")
                    && !decoded_comment.starts_with("from image/")
                {
                    decoded_comment.as_str()
                } else {
                    ""
                };
                (desc, neg)
            } else {
                (decoded_comment.as_str(), "")
            };

            let source = normalize_model_source(outer_software);
            if let Some(comment_json) = reconstruct_nai_comment_json(
                prompt,
                negative_prompt,
                source.as_deref(),
                decoded_width,
                decoded_height,
            ) {
                return Some(NaiClipboardMetadata {
                    title: None,
                    description: preserve_optional_text(Some(prompt.trim())),
                    source,
                    generation_time: None,
                    comment_json,
                });
            }
        }
    }

    None
}

/// 文字列が ISO-8859-1 (Latin-1) で表現可能かを判定し、
/// 表現可能な場合は 1文字=1バイト の Latin-1 バイト列を返す。
fn encode_latin1_if_possible(s: &str) -> Option<Vec<u8>> {
    if s.is_ascii() {
        return Some(s.as_bytes().to_vec());
    }
    if s.chars().all(|c| (c as u32) <= 0xFF) {
        return Some(s.chars().map(|c| c as u8).collect());
    }
    None
}

/// PNG の `tEXt` チャンク（4byte 長 + `"tEXt"` + `keyword\0value` + IEEE CRC-32）を追記する。
fn append_png_text_chunk(out: &mut Vec<u8>, keyword: &str, value: &[u8]) {
    let kw = keyword.as_bytes();
    let data_len = kw.len() + 1 + value.len();
    out.extend_from_slice(&(data_len as u32).to_be_bytes());
    out.extend_from_slice(b"tEXt");
    out.extend_from_slice(kw);
    out.push(0u8);
    out.extend_from_slice(value);

    let mut crc = flate2::Crc::new();
    crc.update(b"tEXt");
    crc.update(kw);
    crc.update(&[0u8]);
    crc.update(value);
    out.extend_from_slice(&crc.sum().to_be_bytes());
}

/// PNG の非圧縮 UTF-8 `iTXt` チャンク（言語タグ・翻訳キーワード空）を追記する。
/// チャンクデータ構造: `keyword\0` + `comp_flag(0)` + `comp_method(0)` + `\0` + `\0` + `utf8_value`
fn append_png_itxt_chunk(out: &mut Vec<u8>, keyword: &str, utf8_value: &[u8]) {
    const ITXT_EMPTY_META: [u8; 5] = [0, 0, 0, 0, 0];
    let kw = keyword.as_bytes();
    let data_len = kw.len() + ITXT_EMPTY_META.len() + utf8_value.len();
    out.extend_from_slice(&(data_len as u32).to_be_bytes());
    out.extend_from_slice(b"iTXt");
    out.extend_from_slice(kw);
    out.extend_from_slice(&ITXT_EMPTY_META);
    out.extend_from_slice(utf8_value);

    let mut crc = flate2::Crc::new();
    crc.update(b"iTXt");
    crc.update(kw);
    crc.update(&ITXT_EMPTY_META);
    crc.update(utf8_value);
    out.extend_from_slice(&crc.sum().to_be_bytes());
}

/// テキスト値を PNG テキストチャンクとして追記する。
/// Latin-1 で表せる場合は `tEXt`（Latin-1）、表せない文字（日本語等）を含む場合は非圧縮 UTF-8 `iTXt` で書き込む。
fn append_png_text_or_itxt(out: &mut Vec<u8>, keyword: &str, value: &str) {
    if keyword.is_empty()
        || keyword.as_bytes().contains(&0)
        || value.is_empty()
        || value.as_bytes().contains(&0)
    {
        return;
    }
    if let Some(latin1) = encode_latin1_if_possible(value) {
        append_png_text_chunk(out, keyword, &latin1);
    } else {
        append_png_itxt_chunk(out, keyword, value.as_bytes());
    }
}

/// 生バイト列（`Comment` JSON 等）を再シリアライズせずに PNG テキストチャンクとして追記する。
/// ASCII のみであれば `tEXt`、非 ASCII バイトを含む場合は UTF-8 `iTXt`（元バイト列そのまま）で書き込む。
fn append_png_raw_bytes_chunk(out: &mut Vec<u8>, keyword: &str, raw_bytes: &[u8]) {
    if keyword.is_empty()
        || keyword.as_bytes().contains(&0)
        || raw_bytes.is_empty()
        || raw_bytes.contains(&0)
    {
        return;
    }
    if raw_bytes.is_ascii() {
        append_png_text_chunk(out, keyword, raw_bytes);
    } else {
        append_png_itxt_chunk(out, keyword, raw_bytes);
    }
}

/// デコード済み画像と NovelAI メタデータから、メモリ上で `tEXt`/`iTXt` チャンク入り PNG バイト列を生成する。
/// アルファチャンネルを持つ元画像は RGBA8（Stealth 情報を含むアルファ値を保持）、
/// 不透明画像（JPEG 等）は RGB8 として高速にエンコードし、IHDR 直後に
/// `Title` / `Description` / `Software` / `Source` / `Generation time` / `Comment` を挿入する。
pub(crate) fn encode_png_with_nai_metadata(
    img: &DynamicImage,
    rgba: &RgbaImage,
    meta: &NaiClipboardMetadata,
) -> Result<Vec<u8>, String> {
    let (width, height) = rgba.dimensions();
    let mut base_png = Vec::new();
    let encoder =
        PngEncoder::new_with_quality(&mut base_png, CompressionType::Fast, FilterType::Sub);

    if img.color().has_alpha() {
        encoder
            .write_image(rgba.as_raw(), width, height, ExtendedColorType::Rgba8)
            .map_err(|e| format!("PNG encode (RGBA8) failed: {e}"))?;
    } else {
        let rgb = img.to_rgb8();
        encoder
            .write_image(rgb.as_raw(), width, height, ExtendedColorType::Rgb8)
            .map_err(|e| format!("PNG encode (RGB8) failed: {e}"))?;
    }

    const PNG_SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    if base_png.len() < 33 || base_png[0..8] != PNG_SIG || &base_png[12..16] != b"IHDR" {
        return Err("Generated PNG header/IHDR is invalid".to_string());
    }
    let ihdr_len = u32::from_be_bytes([base_png[8], base_png[9], base_png[10], base_png[11]]) as usize;
    let ihdr_end = 8 + 4 + 4 + ihdr_len + 4;
    if ihdr_end > base_png.len() {
        return Err("Generated PNG IHDR length exceeds buffer".to_string());
    }

    let extra_cap = 96
        + meta.comment_json.len()
        + meta.title.as_ref().map_or(0, |s| s.len() + 32)
        + meta.description.as_ref().map_or(0, |s| s.len() + 32)
        + meta.source.as_ref().map_or(0, |s| s.len() + 32)
        + meta
            .generation_time
            .as_ref()
            .map_or(0, |(k, v)| k.len() + v.len() + 32);
    let mut out = Vec::with_capacity(base_png.len() + extra_cap);

    // 1. PNG シグネチャ + IHDR
    out.extend_from_slice(&base_png[..ihdr_end]);

    // 2. NovelAI テキストチャンク群（NAI 生成 PNG と同一順序: Title / Description / Software / Source / Generation time / Comment）
    if let Some(ref title) = meta.title {
        append_png_text_or_itxt(&mut out, "Title", title);
    }
    if let Some(ref desc) = meta.description {
        append_png_text_or_itxt(&mut out, "Description", desc);
    }
    append_png_text_or_itxt(&mut out, "Software", "NovelAI");
    if let Some(ref src) = meta.source {
        append_png_text_or_itxt(&mut out, "Source", src);
    }
    if let Some((ref gen_key, ref gen_time)) = meta.generation_time {
        append_png_text_or_itxt(&mut out, gen_key, gen_time);
    }
    append_png_raw_bytes_chunk(&mut out, "Comment", &meta.comment_json);

    // 3. 残りのチャンク（IDAT..IEND）
    out.extend_from_slice(&base_png[ihdr_end..]);
    Ok(out)
}

/// RGBA8 ピクセルから Windows `CF_DIBV5`（`BITMAPV5HEADER` + ボトムアップ BGRA32）バイト列を構築する。
/// MS Paint や Office 等の従来アプリ向け互換形式として Windows が `CF_DIB` / `CF_BITMAP` を自動合成できる構造を返す。
#[cfg(any(windows, test))]
pub(crate) fn build_cf_dibv5_bytes(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
    let expected_pixels = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| "Image dimensions overflow CF_DIBV5 buffer size".to_string())?;
    if rgba.len() != expected_pixels || width == 0 || height == 0 {
        return Err("Invalid RGBA buffer length for CF_DIBV5".to_string());
    }
    let image_size_u32 = u32::try_from(expected_pixels)
        .map_err(|_| "Image buffer exceeds u32 size for BITMAPV5HEADER".to_string())?;
    let width_i32 =
        i32::try_from(width).map_err(|_| "Image width exceeds i32 for BITMAPV5HEADER".to_string())?;
    let height_i32 = i32::try_from(height)
        .map_err(|_| "Image height exceeds i32 for BITMAPV5HEADER".to_string())?;

    // BITMAPV5HEADER (124 bytes, little-endian)
    const HEADER_SIZE: usize = 124;
    const BI_BITFIELDS_U32: u32 = 3;
    const LCS_SRGB: u32 = 0x7352_4742;
    const LCS_GM_IMAGES_U32: u32 = 4;

    let mut out = Vec::with_capacity(HEADER_SIZE + expected_pixels);
    out.extend_from_slice(&(HEADER_SIZE as u32).to_le_bytes()); // bV5Size
    out.extend_from_slice(&width_i32.to_le_bytes()); // bV5Width
    out.extend_from_slice(&height_i32.to_le_bytes()); // bV5Height (positive = bottom-up)
    out.extend_from_slice(&1u16.to_le_bytes()); // bV5Planes
    out.extend_from_slice(&32u16.to_le_bytes()); // bV5BitCount
    out.extend_from_slice(&BI_BITFIELDS_U32.to_le_bytes()); // bV5Compression
    out.extend_from_slice(&image_size_u32.to_le_bytes()); // bV5SizeImage
    out.extend_from_slice(&0i32.to_le_bytes()); // bV5XPelsPerMeter
    out.extend_from_slice(&0i32.to_le_bytes()); // bV5YPelsPerMeter
    out.extend_from_slice(&0u32.to_le_bytes()); // bV5ClrUsed
    out.extend_from_slice(&0u32.to_le_bytes()); // bV5ClrImportant
    out.extend_from_slice(&0x00ff_0000u32.to_le_bytes()); // bV5RedMask
    out.extend_from_slice(&0x0000_ff00u32.to_le_bytes()); // bV5GreenMask
    out.extend_from_slice(&0x0000_00ffu32.to_le_bytes()); // bV5BlueMask
    out.extend_from_slice(&0xff00_0000u32.to_le_bytes()); // bV5AlphaMask
    out.extend_from_slice(&LCS_SRGB.to_le_bytes()); // bV5CSType
    out.extend_from_slice(&[0u8; 36]); // bV5Endpoints (CIEXYZTRIPLE)
    out.extend_from_slice(&0u32.to_le_bytes()); // bV5GammaRed
    out.extend_from_slice(&0u32.to_le_bytes()); // bV5GammaGreen
    out.extend_from_slice(&0u32.to_le_bytes()); // bV5GammaBlue
    out.extend_from_slice(&LCS_GM_IMAGES_U32.to_le_bytes()); // bV5Intent
    out.extend_from_slice(&0u32.to_le_bytes()); // bV5ProfileData
    out.extend_from_slice(&0u32.to_le_bytes()); // bV5ProfileSize
    out.extend_from_slice(&0u32.to_le_bytes()); // bV5Reserved
    debug_assert_eq!(out.len(), HEADER_SIZE);

    let row_bytes = (width as usize) * 4;
    for y in (0..height as usize).rev() {
        let row = &rgba[y * row_bytes..(y + 1) * row_bytes];
        for px in row.chunks_exact(4) {
            // BGRA little-endian matching Red/Green/Blue/Alpha masks above
            out.push(px[2]);
            out.push(px[1]);
            out.push(px[0]);
            out.push(px[3]);
        }
    }

    Ok(out)
}

/// 拡張子誤認（例: 実体が JPEG の `.png` ファイル）を含め安全に画像をデコードする。
fn decode_image_for_clipboard(file_path: &str) -> Result<DynamicImage, String> {
    if !Path::new(file_path).is_file() {
        return Err(format!("Image file not found: {file_path}"));
    }
    if let Ok(reader) = image::ImageReader::open(file_path) {
        if let Ok(guessed) = reader.with_guessed_format() {
            if let Ok(img) = guessed.decode() {
                return Ok(img);
            }
        }
    }
    image::open(file_path).map_err(|e| format!("Failed to decode image for clipboard: {e}"))
}

/// 従来経路（`arboard`）でデコード済み RGBA ピクセルのみをクリップボードへ書き込む。
fn copy_pixels_via_arboard(width: u32, height: u32, rgba_raw: &[u8]) -> Result<(), String> {
    let image_data = arboard::ImageData {
        width: width as usize,
        height: height as usize,
        bytes: Cow::Borrowed(rgba_raw),
    };
    let mut clipboard =
        arboard::Clipboard::new().map_err(|e| format!("Failed to initialize clipboard: {e}"))?;
    clipboard
        .set_image(image_data)
        .map_err(|e| format!("Failed to set clipboard image: {e}"))
}

#[cfg(windows)]
mod win32_clipboard {
    use std::thread;
    use std::time::Duration;

    use windows::core::w;
    use windows::Win32::Foundation::{GlobalFree, HANDLE};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GHND};
    use windows::Win32::System::Ole::CF_DIBV5;

    /// `OpenClipboard` 成功後にスコープ終了で必ず `CloseClipboard` を呼ぶ RAII ガード。
    struct ClipboardOpenGuard;

    impl Drop for ClipboardOpenGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    /// 他プロセスの一時ロックを考慮し、短いバックオフ付きでクリップボードを開く。
    fn open_clipboard_with_retry() -> Result<ClipboardOpenGuard, String> {
        const MAX_ATTEMPTS: usize = 6;
        let mut last_err = String::new();
        for attempt in 0..MAX_ATTEMPTS {
            match unsafe { OpenClipboard(None) } {
                Ok(()) => return Ok(ClipboardOpenGuard),
                Err(e) => {
                    last_err = e.to_string();
                    if attempt + 1 < MAX_ATTEMPTS {
                        thread::sleep(Duration::from_millis(5));
                    }
                }
            }
        }
        Err(format!("OpenClipboard failed after retries: {last_err}"))
    }

    /// 既に開いているクリップボードへ `GlobalAlloc` 経由で指定形式のバイト列を設定する。
    /// `SetClipboardData` 成功時は OS へ所有権が移るため解放せず、失敗時のみ `GlobalFree` する。
    unsafe fn set_clipboard_format_bytes(format_id: u32, data: &[u8]) -> Result<(), String> {
        let hglobal = GlobalAlloc(GHND, data.len())
            .map_err(|e| format!("GlobalAlloc failed (len={}): {e}", data.len()))?;
        let ptr = GlobalLock(hglobal);
        if ptr.is_null() {
            let _ = GlobalFree(Some(hglobal));
            return Err("GlobalLock returned null".to_string());
        }
        std::ptr::copy_nonoverlapping(data.as_ptr(), ptr as *mut u8, data.len());
        let _ = GlobalUnlock(hglobal);

        if let Err(e) = SetClipboardData(format_id, Some(HANDLE(hglobal.0))) {
            let _ = GlobalFree(Some(hglobal));
            return Err(format!("SetClipboardData(format={format_id}) failed: {e}"));
        }
        Ok(())
    }

    /// 単一の Win32 クリップボードセッション（`EmptyClipboard` は最初の 1 回のみ）で、
    /// 登録形式 `"PNG"`（`tEXt` 入り PNG バイト列）と `CF_DIBV5`（ピクセル互換形式）を同時設定する。
    /// `CF_HDROP` は設定しない。
    pub(super) fn write_png_and_dibv5(png_bytes: &[u8], dibv5_bytes: &[u8]) -> Result<(), String> {
        let png_format = unsafe { RegisterClipboardFormatW(w!("PNG")) };
        if png_format == 0 {
            return Err("RegisterClipboardFormatW(\"PNG\") returned 0".to_string());
        }

        let _guard = open_clipboard_with_retry()?;
        unsafe {
            EmptyClipboard().map_err(|e| format!("EmptyClipboard failed: {e}"))?;
            // Chrome / NovelAI 等が優先参照する登録形式 "PNG" を先頭に配置し、
            // 同一セッション内でペイント等互換の CF_DIBV5 も併せて書き込む
            set_clipboard_format_bytes(png_format, png_bytes)?;
            set_clipboard_format_bytes(CF_DIBV5.0 as u32, dibv5_bytes)?;
        }
        Ok(())
    }
}

/// 画像ファイルをデコードし、NovelAI メタデータがある場合は `tEXt` 入り `"PNG"` + `CF_DIBV5` を
/// クリップボードへ設定する。NAI メタデータがない場合または拡張コピー失敗時は従来通りピクセルのみを書き込む。
pub(crate) fn copy_image_file_to_clipboard(file_path: &str) -> Result<(), String> {
    let img = decode_image_for_clipboard(file_path)?;
    let rgba = img.to_rgba8();
    let (width, height) = rgba.dimensions();

    if let Some(nai_meta) = extract_nai_clipboard_metadata(file_path, width, height) {
        match encode_png_with_nai_metadata(&img, &rgba, &nai_meta) {
            Ok(png_bytes) => {
                #[cfg(windows)]
                {
                    match build_cf_dibv5_bytes(width, height, rgba.as_raw()).and_then(|dibv5| {
                        win32_clipboard::write_png_and_dibv5(&png_bytes, &dibv5)
                    }) {
                        Ok(()) => return Ok(()),
                        Err(err) => {
                            eprintln!(
                                "[Clipboard] Multi-format NAI copy failed, falling back to pixel copy: {err}"
                            );
                        }
                    }
                }
                #[cfg(not(windows))]
                {
                    let _ = png_bytes;
                }
            }
            Err(err) => {
                eprintln!(
                    "[Clipboard] In-memory NAI PNG encode failed, falling back to pixel copy: {err}"
                );
            }
        }
    }

    copy_pixels_via_arboard(width, height, rgba.as_raw())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use image::{ImageFormat, Rgb, RgbImage, Rgba, RgbaImage};

    /// 実デコード可能な JPEG バイト列を生成し、SOI 直後に任意の JPEG セグメント列を挿入するヘルパー。
    fn build_decodable_jpeg_with_segments(width: u32, height: u32, segments: &[u8]) -> Vec<u8> {
        let img = RgbImage::from_fn(width, height, |x, y| {
            Rgb([((x * 17) & 0xFF) as u8, ((y * 31) & 0xFF) as u8, 120])
        });
        let mut raw_jpg = Vec::new();
        DynamicImage::ImageRgb8(img)
            .write_to(&mut Cursor::new(&mut raw_jpg), ImageFormat::Jpeg)
            .unwrap();
        assert!(raw_jpg.len() >= 2 && raw_jpg[0] == 0xFF && raw_jpg[1] == 0xD8);

        let mut out = Vec::with_capacity(raw_jpg.len() + segments.len());
        out.extend_from_slice(&raw_jpg[0..2]); // SOI
        out.extend_from_slice(segments);
        out.extend_from_slice(&raw_jpg[2..]);
        out
    }

    /// JPEG COM (0xFF 0xFE) セグメントを構築するヘルパー。
    fn make_jpeg_com_segment(payload: &[u8]) -> Vec<u8> {
        let seg_len = (payload.len() + 2) as u16;
        let mut seg = Vec::with_capacity(payload.len() + 4);
        seg.extend_from_slice(&[0xFF, 0xFE]);
        seg.extend_from_slice(&seg_len.to_be_bytes());
        seg.extend_from_slice(payload);
        seg
    }

    /// PNG バイト列からすべての `tEXt` / `iTXt` チャンクを順序・種別付きで取り出し、
    /// CRC および `iTXt` ヘッダ（非圧縮・空言語タグ・空翻訳キーワード）を厳密検証するヘルパー。
    fn parse_and_verify_png_text_chunks_with_kind(
        png_bytes: &[u8],
    ) -> Vec<(&'static str, String, Vec<u8>)> {
        assert!(png_bytes.len() >= 8);
        assert_eq!(&png_bytes[0..8], &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        let mut offset = 8usize;
        let mut chunks = Vec::new();
        while offset + 12 <= png_bytes.len() {
            let len = u32::from_be_bytes(png_bytes[offset..offset + 4].try_into().unwrap()) as usize;
            let chunk_type = &png_bytes[offset + 4..offset + 8];
            let data = &png_bytes[offset + 8..offset + 8 + len];
            let stored_crc = u32::from_be_bytes(
                png_bytes[offset + 8 + len..offset + 12 + len]
                    .try_into()
                    .unwrap(),
            );
            let mut crc = flate2::Crc::new();
            crc.update(chunk_type);
            crc.update(data);
            assert_eq!(
                stored_crc,
                crc.sum(),
                "PNG chunk {:?} CRC mismatch",
                String::from_utf8_lossy(chunk_type)
            );

            if chunk_type == b"tEXt" {
                let nul = data.iter().position(|&b| b == 0).unwrap();
                let kw = String::from_utf8(data[..nul].to_vec()).unwrap();
                let val = data[nul + 1..].to_vec();
                chunks.push(("tEXt", kw, val));
            } else if chunk_type == b"iTXt" {
                let nul = data.iter().position(|&b| b == 0).unwrap();
                let kw = String::from_utf8(data[..nul].to_vec()).unwrap();
                let rest = &data[nul + 1..];
                assert!(rest.len() >= 4, "iTXt header too short");
                assert_eq!(rest[0], 0, "iTXt compression flag must be 0 (uncompressed)");
                assert_eq!(rest[1], 0, "iTXt compression method must be 0");
                let lang_end = rest[2..].iter().position(|&b| b == 0).unwrap();
                assert_eq!(lang_end, 0, "iTXt language tag must be empty");
                let trans_start = 2 + lang_end + 1;
                let trans_end = rest[trans_start..].iter().position(|&b| b == 0).unwrap();
                assert_eq!(trans_end, 0, "iTXt translated keyword must be empty");
                let text_start = trans_start + trans_end + 1;
                let val = rest[text_start..].to_vec();
                assert!(
                    std::str::from_utf8(&val).is_ok(),
                    "iTXt text payload must be valid UTF-8"
                );
                chunks.push(("iTXt", kw, val));
            }
            if chunk_type == b"IEND" {
                break;
            }
            offset += 12 + len;
        }
        chunks
    }

    /// PNG バイト列からすべての `tEXt` / `iTXt` チャンクを順序付きで取り出し、CRC も厳密検証するヘルパー。
    fn parse_and_verify_png_text_chunks(png_bytes: &[u8]) -> Vec<(String, Vec<u8>)> {
        parse_and_verify_png_text_chunks_with_kind(png_bytes)
            .into_iter()
            .map(|(_, k, v)| (k, v))
            .collect()
    }

    #[test]
    fn test_jpeg_com_nai_json_generates_valid_png_with_exact_comment_bytes() {
        let temp_dir = tempfile::tempdir().unwrap();
        let jpg_path = temp_dir.path().join("img2img_com.jpg");

        // キー順序・浮動小数点表現 (6.0)・request_type: Img2ImgRequest・日本語文字を含む生 JSON
        let raw_json = r#"{"request_type": "Img2ImgRequest", "prompt": "1girl, 日本語テスト, best quality", "steps": 28, "scale": 6.0, "seed": 424242, "sampler": "k_euler_ancestral", "uc": "lowres, blurry", "strength": 0.65, "noise": 0.1, "model_name": "NovelAI Diffusion V4.5 Full", "signed_hash": "abc123=="}"#;
        let com_seg = make_jpeg_com_segment(raw_json.as_bytes());
        let original_jpg_bytes = build_decodable_jpeg_with_segments(24, 16, &com_seg);
        std::fs::write(&jpg_path, &original_jpg_bytes).unwrap();
        let jpg_str = jpg_path.to_str().unwrap();

        let img = decode_image_for_clipboard(jpg_str).unwrap();
        let rgba = img.to_rgba8();
        let (w, h) = rgba.dimensions();
        assert_eq!((w, h), (24, 16));

        let nai_meta = extract_nai_clipboard_metadata(jpg_str, w, h)
            .expect("JPEG COM の NAI JSON が検出されること");
        assert_eq!(nai_meta.source.as_deref(), Some("NovelAI Diffusion V4.5 Full"));
        assert_eq!(
            nai_meta.description.as_deref(),
            Some("1girl, 日本語テスト, best quality")
        );
        assert_eq!(
            nai_meta.comment_json,
            raw_json.as_bytes(),
            "Comment JSON は再シリアライズされず元バイト列がそのまま保持されること"
        );

        let png_bytes = encode_png_with_nai_metadata(&img, &rgba, &nai_meta).unwrap();

        // 1. 生成 PNG 自体がデコード可能で寸法が一致すること
        let decoded = image::load_from_memory_with_format(&png_bytes, ImageFormat::Png).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (24, 16));

        // 2. チャンク種別・内容・CRC が完全一致すること（日本語を含む Description / Comment は iTXt）
        let text_chunks = parse_and_verify_png_text_chunks_with_kind(&png_bytes);
        assert_eq!(
            text_chunks,
            vec![
                ("iTXt", "Description".to_string(), "1girl, 日本語テスト, best quality".as_bytes().to_vec()),
                ("tEXt", "Software".to_string(), b"NovelAI".to_vec()),
                ("tEXt", "Source".to_string(), b"NovelAI Diffusion V4.5 Full".to_vec()),
                ("iTXt", "Comment".to_string(), raw_json.as_bytes().to_vec()),
            ]
        );

        // 3. 元ファイルが一切変更されていないこと
        let after_bytes = std::fs::read(&jpg_path).unwrap();
        assert_eq!(after_bytes, original_jpg_bytes);
    }

    #[test]
    fn test_png_text_and_webp_double_encoded_json_preserve_raw_comment_and_alpha() {
        let temp_dir = tempfile::tempdir().unwrap();

        // Case 1: tEXt のみ残った（またはアルファ値を持つ）NAI PNG
        let src_png_path = temp_dir.path().join("nai_source.png");
        let raw_json = r#"{"prompt": "1girl, starlight", "uc": "bad hands", "steps": 23, "scale": 5.0, "request_type": "PromptGenerateRequest"}"#;
        let rgba_img = RgbaImage::from_fn(8, 6, |x, y| {
            Rgba([(x * 20) as u8, (y * 30) as u8, 180, if (x + y) % 2 == 0 { 255 } else { 254 }])
        });
        let dyn_rgba = DynamicImage::ImageRgba8(rgba_img.clone());
        let seed_meta = NaiClipboardMetadata {
            title: None,
            description: None,
            source: Some("NovelAI Diffusion V5".to_string()),
            generation_time: None,
            comment_json: raw_json.as_bytes().to_vec(),
        };
        let seed_png_bytes = encode_png_with_nai_metadata(&dyn_rgba, &rgba_img, &seed_meta).unwrap();
        std::fs::write(&src_png_path, &seed_png_bytes).unwrap();

        let src_str = src_png_path.to_str().unwrap();
        let decoded_in = decode_image_for_clipboard(src_str).unwrap();
        let decoded_rgba = decoded_in.to_rgba8();
        let extracted = extract_nai_clipboard_metadata(src_str, 8, 6).unwrap();
        assert_eq!(extracted.comment_json, raw_json.as_bytes());
        assert_eq!(extracted.source.as_deref(), Some("NovelAI Diffusion V5"));

        let out_png = encode_png_with_nai_metadata(&decoded_in, &decoded_rgba, &extracted).unwrap();
        let out_decoded = image::load_from_memory(&out_png).unwrap().to_rgba8();
        assert_eq!(
            out_decoded.as_raw(),
            rgba_img.as_raw(),
            "RGBA PNG のアルファ最下位ビット（ステルス領域含む）が維持されること"
        );
        let text_chunks = parse_and_verify_png_text_chunks(&out_png);
        assert!(text_chunks.iter().any(|(k, v)| k == "Software" && v == b"NovelAI"));
        assert!(text_chunks.iter().any(|(k, v)| k == "Source" && v == b"NovelAI Diffusion V5"));
        assert!(text_chunks.iter().any(|(k, v)| k == "Comment" && v == raw_json.as_bytes()));

        // Case 2: WebP EXIF / Stealth の二重エンコードラッパー JSON（内側 Comment の生文字列をそのまま維持）
        let inner_json = r#"{"request_type": "Img2ImgRequest", "prompt": "forest", "scale": 7.0, "uc": "blurry"}"#;
        let wrapper_json = serde_json::json!({
            "Description": "forest",
            "Software": "NovelAI",
            "Source": "NovelAI Diffusion V4.5 Curated",
            "Comment": inner_json
        })
        .to_string();
        let wrapped_meta = try_extract_raw_nai_json(
            wrapper_json.as_bytes(),
            false,
            OuterNaiHints::default(),
        )
        .unwrap();
        assert_eq!(wrapped_meta.comment_json, inner_json.as_bytes());
        assert_eq!(
            wrapped_meta.source.as_deref(),
            Some("NovelAI Diffusion V4.5 Curated")
        );
        assert_eq!(wrapped_meta.description.as_deref(), Some("forest"));

        // Case 3: EXIF UserComment の ASCII\0\0\0 プレフィックス除去で生 JSON がそのまま取れること
        let mut exif_uc = b"ASCII\0\0\0".to_vec();
        exif_uc.extend_from_slice(inner_json.as_bytes());
        exif_uc.push(0);
        let exif_meta = try_extract_raw_nai_json(
            &exif_uc,
            true,
            OuterNaiHints {
                software: Some("NovelAI"),
                ..OuterNaiHints::default()
            },
        )
        .unwrap();
        assert_eq!(exif_meta.comment_json, inner_json.as_bytes());
        assert_eq!(exif_meta.description.as_deref(), Some("forest"));
    }

    #[test]
    fn test_png_with_description_title_and_generation_time_preserves_all_chunks_and_raw_comment() {
        let temp_dir = tempfile::tempdir().unwrap();
        let src_png_path = temp_dir.path().join("nai_full_chunks.png");

        let raw_json = r#"{"request_type": "PromptGenerateRequest", "prompt": "1girl, fallback prompt, best quality", "steps": 28, "scale": 5.0, "seed": 999888, "uc": "lowres", "signed_hash": "xyz=="}"#;
        let original_title = "AI generated image";
        let original_desc = "1girl, original description prompt, best quality";
        let original_source = "NovelAI Diffusion V4.5 Full 4BDE2A90";
        let original_gen_time = "2026-12-12 15:00:00";

        let rgba_img = RgbaImage::from_fn(12, 10, |x, y| Rgba([(x * 15) as u8, (y * 20) as u8, 128, 255]));
        let dyn_rgba = DynamicImage::ImageRgba8(rgba_img.clone());
        let seed_meta = NaiClipboardMetadata {
            title: Some(original_title.to_string()),
            description: Some(original_desc.to_string()),
            source: Some(original_source.to_string()),
            generation_time: Some(("Generation_time".to_string(), original_gen_time.to_string())),
            comment_json: raw_json.as_bytes().to_vec(),
        };
        let seed_png_bytes = encode_png_with_nai_metadata(&dyn_rgba, &rgba_img, &seed_meta).unwrap();
        std::fs::write(&src_png_path, &seed_png_bytes).unwrap();

        let src_str = src_png_path.to_str().unwrap();
        let decoded_in = decode_image_for_clipboard(src_str).unwrap();
        let decoded_rgba = decoded_in.to_rgba8();
        let extracted = extract_nai_clipboard_metadata(src_str, 12, 10)
            .expect("NAI PNG のメタデータが抽出されること");

        assert_eq!(extracted.title.as_deref(), Some(original_title));
        assert_eq!(
            extracted.description.as_deref(),
            Some(original_desc),
            "元画像の Description tEXt が Comment.prompt で上書きされずそのまま保持されること"
        );
        assert_eq!(extracted.source.as_deref(), Some(original_source));
        assert_eq!(
            extracted.generation_time,
            Some(("Generation_time".to_string(), original_gen_time.to_string()))
        );
        assert_eq!(
            extracted.comment_json,
            raw_json.as_bytes(),
            "Comment JSON は再シリアライズされず元バイト列のまま保持されること"
        );

        let out_png = encode_png_with_nai_metadata(&decoded_in, &decoded_rgba, &extracted).unwrap();
        let out_decoded = image::load_from_memory_with_format(&out_png, ImageFormat::Png).unwrap();
        assert_eq!((out_decoded.width(), out_decoded.height()), (12, 10));

        let text_chunks = parse_and_verify_png_text_chunks(&out_png);
        assert_eq!(
            text_chunks,
            vec![
                ("Title".to_string(), original_title.as_bytes().to_vec()),
                ("Description".to_string(), original_desc.as_bytes().to_vec()),
                ("Software".to_string(), b"NovelAI".to_vec()),
                ("Source".to_string(), original_source.as_bytes().to_vec()),
                ("Generation_time".to_string(), original_gen_time.as_bytes().to_vec()),
                ("Comment".to_string(), raw_json.as_bytes().to_vec()),
            ]
        );
    }

    #[test]
    fn test_japanese_itxt_description_and_generation_time_space_preserved_as_utf8_itxt() {
        let temp_dir = tempfile::tempdir().unwrap();
        let src_png_path = temp_dir.path().join("nai_japanese_itxt.png");
        let out_png_path = temp_dir.path().join("nai_japanese_itxt_out.png");

        // 実際の NAI 生成 PNG と同じく、日本語 Description は iTXt (UTF-8)、
        // Comment JSON は \uXXXX エスケープ済み ASCII tEXt、生成時刻は "Generation time"（スペース表記）
        let jp_title = "AI生成画像";
        let jp_desc = "1girl, 桜の花びら, 青空, best quality";
        let source_name = "NovelAI Diffusion V4.5 Full 4BDE2A90";
        let gen_time = "2026-12-12 17:00:00";
        let raw_ascii_comment = r#"{"prompt": "1girl, \u685c\u306e\u82b1\u3073\u3089, \u9752\u7a7a, best quality", "steps": 28, "scale": 5.0, "seed": 123456, "request_type": "PromptGenerateRequest"}"#;

        let rgba_img = RgbaImage::from_fn(10, 8, |x, y| Rgba([(x * 20) as u8, (y * 25) as u8, 200, 255]));
        let mut base_png = Vec::new();
        DynamicImage::ImageRgba8(rgba_img)
            .write_to(&mut Cursor::new(&mut base_png), ImageFormat::Png)
            .unwrap();
        let ihdr_end = 33usize;
        let mut src_png_bytes = Vec::new();
        src_png_bytes.extend_from_slice(&base_png[..ihdr_end]);
        append_png_itxt_chunk(&mut src_png_bytes, "Title", jp_title.as_bytes());
        append_png_itxt_chunk(&mut src_png_bytes, "Description", jp_desc.as_bytes());
        append_png_text_chunk(&mut src_png_bytes, "Software", b"NovelAI");
        append_png_text_chunk(&mut src_png_bytes, "Source", source_name.as_bytes());
        append_png_text_chunk(&mut src_png_bytes, "Generation time", gen_time.as_bytes());
        append_png_text_chunk(&mut src_png_bytes, "Comment", raw_ascii_comment.as_bytes());
        src_png_bytes.extend_from_slice(&base_png[ihdr_end..]);
        std::fs::write(&src_png_path, &src_png_bytes).unwrap();

        let src_str = src_png_path.to_str().unwrap();
        let decoded_in = decode_image_for_clipboard(src_str).unwrap();
        let decoded_rgba = decoded_in.to_rgba8();
        let extracted = extract_nai_clipboard_metadata(src_str, 10, 8)
            .expect("日本語 iTXt Description を持つ NAI PNG が抽出されること");

        assert_eq!(extracted.title.as_deref(), Some(jp_title));
        assert_eq!(extracted.description.as_deref(), Some(jp_desc));
        assert_eq!(extracted.source.as_deref(), Some(source_name));
        assert_eq!(
            extracted.generation_time,
            Some(("Generation time".to_string(), gen_time.to_string())),
            "Generation time（スペース表記）がそのまま保持されること"
        );
        assert_eq!(extracted.comment_json, raw_ascii_comment.as_bytes());

        let out_png = encode_png_with_nai_metadata(&decoded_in, &decoded_rgba, &extracted).unwrap();
        let chunks = parse_and_verify_png_text_chunks_with_kind(&out_png);
        assert_eq!(
            chunks,
            vec![
                ("iTXt", "Title".to_string(), jp_title.as_bytes().to_vec()),
                ("iTXt", "Description".to_string(), jp_desc.as_bytes().to_vec()),
                ("tEXt", "Software".to_string(), b"NovelAI".to_vec()),
                ("tEXt", "Source".to_string(), source_name.as_bytes().to_vec()),
                ("tEXt", "Generation time".to_string(), gen_time.as_bytes().to_vec()),
                ("tEXt", "Comment".to_string(), raw_ascii_comment.as_bytes().to_vec()),
            ]
        );

        // 生成 PNG をパーサで読み戻し、UTF-8 日本語が文字化けせず復元されること
        std::fs::write(&out_png_path, &out_png).unwrap();
        let (parsed_chunks, parsed_types, w, h, _) =
            crate::metadata::parse_png_chunks_with_dimensions_and_types(out_png_path.to_str().unwrap());
        assert_eq!((w, h), (10, 8));
        assert_eq!(parsed_chunks.get("Title").map(|s| s.as_str()), Some(jp_title));
        assert_eq!(parsed_types.get("Title"), Some(&"iTXt"));
        assert_eq!(parsed_chunks.get("Description").map(|s| s.as_str()), Some(jp_desc));
        assert_eq!(parsed_types.get("Description"), Some(&"iTXt"));
        assert_eq!(parsed_chunks.get("Generation time").map(|s| s.as_str()), Some(gen_time));
        assert_eq!(parsed_types.get("Generation time"), Some(&"tEXt"));
        assert_eq!(parsed_chunks.get("Comment").map(|s| s.as_str()), Some(raw_ascii_comment));
        assert_eq!(parsed_types.get("Comment"), Some(&"tEXt"));
    }

    #[test]
    fn test_ascii_only_description_written_as_text_chunk_and_readable() {
        let temp_dir = tempfile::tempdir().unwrap();
        let src_png_path = temp_dir.path().join("nai_ascii_text.png");
        let out_png_path = temp_dir.path().join("nai_ascii_text_out.png");

        let title = "AI generated image";
        let ascii_desc = "1girl, silver hair, starry night, masterpiece";
        let source_name = "NovelAI Diffusion V4.5 Full 4BDE2A90";
        let gen_time = "2026-12-12 17:05:00";
        let raw_comment = r#"{"prompt": "1girl, silver hair, starry night, masterpiece", "uc": "lowres", "steps": 28, "scale": 5.0, "request_type": "PromptGenerateRequest"}"#;

        let rgba_img = RgbaImage::from_fn(8, 8, |x, y| Rgba([(x * 16) as u8, (y * 16) as u8, 100, 255]));
        let dyn_rgba = DynamicImage::ImageRgba8(rgba_img.clone());
        let seed_meta = NaiClipboardMetadata {
            title: Some(title.to_string()),
            description: Some(ascii_desc.to_string()),
            source: Some(source_name.to_string()),
            generation_time: Some(("Generation time".to_string(), gen_time.to_string())),
            comment_json: raw_comment.as_bytes().to_vec(),
        };
        let seed_png_bytes = encode_png_with_nai_metadata(&dyn_rgba, &rgba_img, &seed_meta).unwrap();
        std::fs::write(&src_png_path, &seed_png_bytes).unwrap();

        let src_str = src_png_path.to_str().unwrap();
        let decoded_in = decode_image_for_clipboard(src_str).unwrap();
        let decoded_rgba = decoded_in.to_rgba8();
        let extracted = extract_nai_clipboard_metadata(src_str, 8, 8)
            .expect("ASCII Description の NAI PNG が抽出されること");

        let out_png = encode_png_with_nai_metadata(&decoded_in, &decoded_rgba, &extracted).unwrap();
        let chunks = parse_and_verify_png_text_chunks_with_kind(&out_png);
        assert_eq!(
            chunks,
            vec![
                ("tEXt", "Title".to_string(), title.as_bytes().to_vec()),
                ("tEXt", "Description".to_string(), ascii_desc.as_bytes().to_vec()),
                ("tEXt", "Software".to_string(), b"NovelAI".to_vec()),
                ("tEXt", "Source".to_string(), source_name.as_bytes().to_vec()),
                ("tEXt", "Generation time".to_string(), gen_time.as_bytes().to_vec()),
                ("tEXt", "Comment".to_string(), raw_comment.as_bytes().to_vec()),
            ]
        );

        std::fs::write(&out_png_path, &out_png).unwrap();
        let (parsed_chunks, parsed_types, _, _, _) =
            crate::metadata::parse_png_chunks_with_dimensions_and_types(out_png_path.to_str().unwrap());
        assert_eq!(parsed_chunks.get("Description").map(|s| s.as_str()), Some(ascii_desc));
        assert_eq!(parsed_types.get("Description"), Some(&"tEXt"));
        assert_eq!(parsed_chunks.get("Generation time").map(|s| s.as_str()), Some(gen_time));
        assert_eq!(parsed_chunks.get("Comment").map(|s| s.as_str()), Some(raw_comment));
    }

    #[test]
    fn test_jpeg_com_without_description_synthesizes_description_from_comment_prompt() {
        let temp_dir = tempfile::tempdir().unwrap();
        let jpg_path = temp_dir.path().join("com_only_prompt.jpg");

        let raw_json = r#"{"prompt": "1girl, starry sky, masterpiece", "uc": "worst quality", "steps": 23, "scale": 5.5, "seed": 777111, "request_type": "PromptGenerateRequest", "model_name": "NovelAI Diffusion V5"}"#;
        let com_seg = make_jpeg_com_segment(raw_json.as_bytes());
        let jpg_bytes = build_decodable_jpeg_with_segments(16, 16, &com_seg);
        std::fs::write(&jpg_path, &jpg_bytes).unwrap();
        let jpg_str = jpg_path.to_str().unwrap();

        let img = decode_image_for_clipboard(jpg_str).unwrap();
        let rgba = img.to_rgba8();
        let meta = extract_nai_clipboard_metadata(jpg_str, 16, 16)
            .expect("Description なし JPEG COM からメタデータが抽出されること");

        assert_eq!(meta.title, None);
        assert_eq!(meta.generation_time, None);
        assert_eq!(
            meta.description.as_deref(),
            Some("1girl, starry sky, masterpiece"),
            "Description がない形式でも Comment JSON の prompt から Description が補完されること"
        );
        assert_eq!(meta.source.as_deref(), Some("NovelAI Diffusion V5"));
        assert_eq!(meta.comment_json, raw_json.as_bytes());

        let out_png = encode_png_with_nai_metadata(&img, &rgba, &meta).unwrap();
        let text_chunks = parse_and_verify_png_text_chunks(&out_png);
        assert_eq!(
            text_chunks,
            vec![
                ("Description".to_string(), b"1girl, starry sky, masterpiece".to_vec()),
                ("Software".to_string(), b"NovelAI".to_vec()),
                ("Source".to_string(), b"NovelAI Diffusion V5".to_vec()),
                ("Comment".to_string(), raw_json.as_bytes().to_vec()),
            ]
        );
    }

    #[test]
    fn test_photoshop_8bim_slices_reconstructs_nai_comment_json() {
        let temp_dir = tempfile::tempdir().unwrap();
        let jpg_path = temp_dir.path().join("photoshop_8bim_nai.jpg");

        let group_name = "11-22_01-33-01__V5 Full Medium【1girl, silver short hair, portrait】";
        let u16_chars: Vec<u16> = group_name.encode_utf16().collect();
        let mut slices_payload = Vec::new();
        slices_payload.extend_from_slice(&6u32.to_be_bytes());
        slices_payload.extend_from_slice(&0i32.to_be_bytes());
        slices_payload.extend_from_slice(&0i32.to_be_bytes());
        slices_payload.extend_from_slice(&32i32.to_be_bytes());
        slices_payload.extend_from_slice(&20i32.to_be_bytes());
        slices_payload.extend_from_slice(&(u16_chars.len() as u32).to_be_bytes());
        for c in u16_chars {
            slices_payload.extend_from_slice(&c.to_be_bytes());
        }

        let mut bim_slices = Vec::new();
        bim_slices.extend_from_slice(b"8BIM");
        bim_slices.extend_from_slice(&0x041Au16.to_be_bytes());
        bim_slices.extend_from_slice(&[0x00, 0x00]);
        bim_slices.extend_from_slice(&(slices_payload.len() as u32).to_be_bytes());
        bim_slices.extend_from_slice(&slices_payload);
        if slices_payload.len() % 2 != 0 {
            bim_slices.push(0);
        }

        let mut app13_data = Vec::new();
        app13_data.extend_from_slice(b"Photoshop 3.0\0");
        app13_data.extend_from_slice(&bim_slices);
        let app13_len = (app13_data.len() + 2) as u16;
        let mut app13_seg = Vec::new();
        app13_seg.extend_from_slice(&[0xFF, 0xED]);
        app13_seg.extend_from_slice(&app13_len.to_be_bytes());
        app13_seg.extend_from_slice(&app13_data);

        let jpg_bytes = build_decodable_jpeg_with_segments(20, 32, &app13_seg);
        std::fs::write(&jpg_path, &jpg_bytes).unwrap();
        let jpg_str = jpg_path.to_str().unwrap();

        let img = decode_image_for_clipboard(jpg_str).unwrap();
        let rgba = img.to_rgba8();
        let meta = extract_nai_clipboard_metadata(jpg_str, 20, 32)
            .expect("8BIM Slices の NAI プロンプトから Comment JSON が再構成されること");
        assert_eq!(meta.source.as_deref(), Some("NovelAI Diffusion V5"));

        let parsed: serde_json::Value = serde_json::from_slice(&meta.comment_json).unwrap();
        assert_eq!(parsed["prompt"], "1girl, silver short hair, portrait");
        assert_eq!(parsed["width"], 20);
        assert_eq!(parsed["height"], 32);
        assert_eq!(parsed["model_name"], "NovelAI Diffusion V5");
        assert_eq!(
            parsed["v4_prompt"]["caption"]["base_caption"],
            "1girl, silver short hair, portrait"
        );

        let png_bytes = encode_png_with_nai_metadata(&img, &rgba, &meta).unwrap();
        let chunks = parse_and_verify_png_text_chunks(&png_bytes);
        assert!(chunks.iter().any(|(k, v)| k == "Description" && v == b"1girl, silver short hair, portrait"));
        assert!(chunks.iter().any(|(k, v)| k == "Software" && v == b"NovelAI"));
        assert!(chunks.iter().any(|(k, v)| k == "Source" && v == b"NovelAI Diffusion V5"));
        assert!(chunks.iter().any(|(k, v)| k == "Comment" && v == &meta.comment_json));
    }

    #[test]
    fn test_non_nai_images_skip_nai_metadata_and_keep_pixel_only_path() {
        let temp_dir = tempfile::tempdir().unwrap();

        // 1. メタデータなし通常 JPEG
        let plain_jpg = temp_dir.path().join("plain.jpg");
        let plain_bytes = build_decodable_jpeg_with_segments(12, 12, &[]);
        std::fs::write(&plain_jpg, &plain_bytes).unwrap();
        assert!(extract_nai_clipboard_metadata(plain_jpg.to_str().unwrap(), 12, 12).is_none());

        // 2. A1111 パラメータのみを持つ PNG
        let a1111_png = temp_dir.path().join("a1111.png");
        let rgb = RgbImage::from_fn(8, 8, |_, _| Rgb([10, 20, 30]));
        let mut base = Vec::new();
        DynamicImage::ImageRgb8(rgb)
            .write_to(&mut Cursor::new(&mut base), ImageFormat::Png)
            .unwrap();
        let ihdr_end = 33usize;
        let mut a1111_bytes = Vec::new();
        a1111_bytes.extend_from_slice(&base[..ihdr_end]);
        append_png_text_chunk(
            &mut a1111_bytes,
            "parameters",
            b"1girl, masterpiece\nNegative prompt: lowres\nSteps: 20, Sampler: Euler a, CFG scale: 7",
        );
        a1111_bytes.extend_from_slice(&base[ihdr_end..]);
        std::fs::write(&a1111_png, &a1111_bytes).unwrap();
        assert!(extract_nai_clipboard_metadata(a1111_png.to_str().unwrap(), 8, 8).is_none());

        // 3. ComfyUI ノードグラフ JSON のみを持つ PNG
        let comfy_json = r#"{"1": {"class_type": "KSampler", "inputs": {"seed": 1}}, "2": {"class_type": "CLIPTextEncode", "inputs": {"text": "cat"}}}"#;
        assert!(try_extract_raw_nai_json(
            comfy_json.as_bytes(),
            false,
            OuterNaiHints::default()
        )
        .is_none());
        let comfy_workflow = r#"{"nodes": [{"id": 1}], "links": []}"#;
        assert!(try_extract_raw_nai_json(
            comfy_workflow.as_bytes(),
            false,
            OuterNaiHints {
                software: Some("NovelAI"),
                ..OuterNaiHints::default()
            }
        )
        .is_none());

        // 4. 再構成不能（プロンプト空）の場合はエラーにせず None を返す
        assert!(reconstruct_nai_comment_json("   ", "", Some("NovelAI Diffusion V5"), 64, 64).is_none());
    }

    #[test]
    fn test_build_cf_dibv5_bytes_roundtrips_pixels_accurately() {
        let rgba: Vec<u8> = vec![
            // row 0 (top)
            255, 0, 0, 255,   0, 255, 0, 200,   0, 0, 255, 128,
            // row 1 (bottom)
            10, 20, 30, 255,  40, 50, 60, 180,  70, 80, 90, 64,
        ];
        let dibv5 = build_cf_dibv5_bytes(3, 2, &rgba).unwrap();
        assert_eq!(dibv5.len(), 124 + 3 * 2 * 4);

        // BITMAPV5HEADER 先頭サイズ・幅・高さ・ビット深度・圧縮形式を直接検証
        assert_eq!(u32::from_le_bytes(dibv5[0..4].try_into().unwrap()), 124);
        assert_eq!(i32::from_le_bytes(dibv5[4..8].try_into().unwrap()), 3);
        assert_eq!(i32::from_le_bytes(dibv5[8..12].try_into().unwrap()), 2);
        assert_eq!(u16::from_le_bytes(dibv5[14..16].try_into().unwrap()), 32);
        assert_eq!(u32::from_le_bytes(dibv5[16..20].try_into().unwrap()), 3);

        // 14 バイトの BITMAPFILEHEADER (bfOffBits = 14 + 124 = 138) を前置して BMP デコーダで全画素 RGBA 一致を検証
        let file_size = (14 + dibv5.len()) as u32;
        let mut bmp_file = Vec::with_capacity(file_size as usize);
        bmp_file.extend_from_slice(b"BM");
        bmp_file.extend_from_slice(&file_size.to_le_bytes());
        bmp_file.extend_from_slice(&0u32.to_le_bytes());
        bmp_file.extend_from_slice(&138u32.to_le_bytes());
        bmp_file.extend_from_slice(&dibv5);

        let decoded = image::load_from_memory_with_format(&bmp_file, ImageFormat::Bmp)
            .unwrap()
            .to_rgba8();
        assert_eq!((decoded.width(), decoded.height()), (3, 2));
        assert_eq!(decoded.as_raw(), &rgba);
    }

    #[cfg(windows)]
    #[test]
    fn test_register_clipboard_format_png_returns_nonzero() {
        use windows::core::w;
        use windows::Win32::System::DataExchange::RegisterClipboardFormatW;
        let fmt = unsafe { RegisterClipboardFormatW(w!("PNG")) };
        assert_ne!(fmt, 0, "Win32 登録形式 \"PNG\" の ID が取得できること");
    }
}
