import { formatDurationSeconds } from './utils.js';

/**
 * メタデータの数値を表示用にフォーマットします。
 * @param {number|string|null|undefined} num
 * @returns {string|null}
 */
export function formatMetadataNumber(num) {
  if (num === null || num === undefined) return null;
  const n = Number(num);
  return !isNaN(n) ? n.toLocaleString() : num;
}

/**
 * 録音日時文字列を「yyyy/mm/dd hh:mm:ss」形式に整形します。
 * タイムゾーン指定がない文字列（ID3v2 TDRC 等）は記載値のまま整形し、
 * 年のみ等（月日情報がない形式）は元の値を維持します。
 * @param {string|null|undefined} raw
 * @returns {string|null}
 */
export function formatRecordingDate(raw) {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      const yyyy = parsed.getFullYear();
      const mm = String(parsed.getMonth() + 1).padStart(2, '0');
      const dd = String(parsed.getDate()).padStart(2, '0');
      const hh = String(parsed.getHours()).padStart(2, '0');
      const mi = String(parsed.getMinutes()).padStart(2, '0');
      const ss = String(parsed.getSeconds()).padStart(2, '0');
      return `${yyyy}/${mm}/${dd} ${hh}:${mi}:${ss}`;
    }
  }

  const m = trimmed.match(
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s](\d{1,2})(?::(\d{1,2})(?::(\d{1,2}))?)?)?/
  );
  if (m) {
    const yyyy = m[1];
    const mm = m[2].padStart(2, '0');
    const dd = m[3].padStart(2, '0');
    const hh = (m[4] || '0').padStart(2, '0');
    const mi = (m[5] || '0').padStart(2, '0');
    const ss = (m[6] || '0').padStart(2, '0');
    return `${yyyy}/${mm}/${dd} ${hh}:${mi}:${ss}`;
  }

  return trimmed;
}

export function formatRequestType(reqType) {
  if (!reqType) return null;
  const types = {
    'PromptGenerateRequest': 'Text to Image',
    'NativeInfillingRequest': 'Inpainting',
    'ImageToImageRequest': 'Image to Image',
    'Img2ImgRequest': 'Image to Image',
    'VibeTransferRequest': 'Vibe Transfer',
    'VibeTransfer': 'Vibe Transfer',
    'CharacterReference': 'Character Reference',
    'ImageToImage': 'Image to Image'
  };

  if (reqType.includes('+')) {
    return reqType.split('+').map(t => types[t] || t).join(' + ');
  }

  return types[reqType] || reqType;
}

/**
 * キャラクター配置座標リスト（centers / center / coords）を正規化して抽出します。
 * @param {Object} cp
 * @returns {Array<{x: number, y: number}>}
 */
export function parseCharacterCenters(cp) {
  if (!cp || typeof cp !== 'object') return [];
  const rawList = Array.isArray(cp.centers)
    ? cp.centers
    : (cp.center
      ? [cp.center]
      : (cp.coords
        ? (Array.isArray(cp.coords) ? cp.coords : [cp.coords])
        : []));

  const results = [];
  for (const item of rawList) {
    if (!item) continue;
    if (typeof item === 'object') {
      const x = Number(item.x !== undefined ? item.x : item[0]);
      const y = Number(item.y !== undefined ? item.y : item[1]);
      if (!isNaN(x) && !isNaN(y)) {
        results.push({ x, y });
      }
    }
  }
  return results;
}

const DIRECTOR_REFERENCE_TYPE_LABELS = {
  character: 'キャラクター',
  style: 'スタイル',
  costume: 'コスチューム'
};

const DIRECTOR_REFERENCE_PRESENTATION = {
  character: { label: 'キャラクター', costume: false },
  'character&style': { label: 'キャラクター&絵柄', costume: false },
  character_mainoutfit: { label: 'キャラクター', costume: true },
  'character&style_anyoutfit': { label: 'キャラクター&絵柄', costume: true },
  style: { label: 'スタイル', costume: null },
  costume: { label: 'コスチューム', costume: null }
};

export const DIRECTOR_REFERENCE_MAX_STRENGTH = 5;
export const VIBE_TRANSFER_MAX_STRENGTH = 1;
export const IMG2IMG_MAX_VALUE = 1;
export const RAW_JSON_STRING_TRUNCATE_LENGTH = 200;
export const RAW_TEXT_TRUNCATE_LENGTH = 4000;

/**
 * JSON パース済みオブジェクト内の長い文字列値を表示用に省略する再帰ヘルパー。
 * @param {unknown} value
 * @returns {unknown}
 */
function truncateJsonStringValues(value) {
  if (typeof value === 'string') {
    if (value.length > RAW_JSON_STRING_TRUNCATE_LENGTH) {
      return `${value.slice(0, 80)}…（全${value.length}文字）`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(truncateJsonStringValues);
  }
  if (value && typeof value === 'object') {
    const out = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      out[k] = truncateJsonStringValues(value[k]);
    }
    return out;
  }
  return value;
}

/**
 * 生メタデータテキストをインスペクター表示用（displayText）とコピー用全文（fullText）に整形します。
 * JSON として解釈できる場合はインデント2で整形し、長い文字列値のみ表示用に省略します。
 * 非 JSON テキストは長さが RAW_TEXT_TRUNCATE_LENGTH を超える場合のみ表示用に省略します。
 * @param {unknown} text
 * @returns {{ isJson: boolean, displayText: string, fullText: string }}
 */
export function formatRawMetadataText(text) {
  const raw = (text === null || text === undefined) ? '' : String(text);
  try {
    const parsed = JSON.parse(raw);
    const fullText = JSON.stringify(parsed, null, 2);
    const displayText = JSON.stringify(truncateJsonStringValues(parsed), null, 2);
    return { isJson: true, displayText, fullText };
  } catch (e) {
    const displayText = raw.length > RAW_TEXT_TRUNCATE_LENGTH
      ? `${raw.slice(0, RAW_TEXT_TRUNCATE_LENGTH)}…（全${raw.length}文字）`
      : raw;
    return { isJson: false, displayText, fullText: raw };
  }
}

/**
 * 数値と上限値からバー表示用の割合（0〜100%）を算出します。
 * null・非数値は 0 を返し、範囲外は 0〜100 にクランプします。
 * @param {unknown} value
 * @param {number} maxValue
 * @returns {number}
 */
function calculateBarPercent(value, maxValue) {
  if (typeof value !== 'number' || !Number.isFinite(value) || typeof maxValue !== 'number' || maxValue <= 0) {
    return 0;
  }
  const clamped = Math.max(0, Math.min(maxValue, value));
  return Math.round((clamped / maxValue) * 10000) / 100;
}

/**
 * Precise Reference の強度（0〜5）をバー表示用の割合（0〜100%）に変換します。
 * null・非数値は 0 を返し、範囲外は 0〜100 にクランプします。
 * @param {unknown} strength
 * @returns {number}
 */
export function getDirectorReferenceStrengthPercent(strength) {
  return calculateBarPercent(strength, DIRECTOR_REFERENCE_MAX_STRENGTH);
}

/**
 * Vibe Transfer の強さ・情報抽出量（0〜1）をバー表示用の割合（0〜100%）に変換します。
 * null・非数値は 0 を返し、範囲外は 0〜100 にクランプします。
 * @param {unknown} value
 * @returns {number}
 */
export function getVibeTransferStrengthPercent(value) {
  return calculateBarPercent(value, VIBE_TRANSFER_MAX_STRENGTH);
}

/**
 * Img2Img の強度・ノイズ（0〜1）をバー表示用の割合（0〜100%）に変換します。
 * null・非数値は 0 を返し、範囲外は 0〜100 にクランプします。
 * @param {unknown} value
 * @returns {number}
 */
export function getImg2ImgValuePercent(value) {
  return calculateBarPercent(value, IMG2IMG_MAX_VALUE);
}

/**
 * Precise Reference の種類文字列（base_caption）をインスペクター表示用の見出しと衣装チェック状態へ変換します。
 * 衣装チェック状態は チェックあり=true、未チェック=false、チェックボックス行なし=null を返します。
 * @param {unknown} type
 * @returns {{ label: string, costume: boolean|null }}
 */
export function getDirectorReferencePresentation(type) {
  const rawType = (typeof type === 'string' && type.trim()) ? type.trim() : 'unknown';
  const entry = DIRECTOR_REFERENCE_PRESENTATION[rawType.toLowerCase()];
  if (entry) {
    return { label: entry.label, costume: entry.costume };
  }
  return { label: rawType, costume: null };
}

/**
 * 値が有限数値であればそのまま返し、それ以外は null を返します。
 * @param {unknown} val
 * @returns {number|null}
 */
function getFiniteNumber(val) {
  return (typeof val === 'number' && Number.isFinite(val)) ? val : null;
}

/**
 * 配列の指定インデックスから有限数値を取り出します。欠損・範囲外・非数値の場合は null を返します。
 * @param {unknown} arr
 * @param {number} index
 * @returns {number|null}
 */
function getFiniteNumberAt(arr, index) {
  if (!Array.isArray(arr) || index < 0 || index >= arr.length) return null;
  return getFiniteNumber(arr[index]);
}

/**
 * NovelAI V5 Precise Reference の並行配列から参照情報の要約配列を抽出します。
 * director_reference_descriptions が非空配列のときのみ配列を返し、それ以外は null を返します。
 * @param {object} params
 * @returns {Array<{type: string, strength: number|null, secondaryStrength: number|null, informationExtracted: number|null}>|null}
 */
function extractDirectorReferences(params) {
  if (!params || !Array.isArray(params.director_reference_descriptions) || params.director_reference_descriptions.length === 0) {
    return null;
  }

  const descriptions = params.director_reference_descriptions;
  const strengths = params.director_reference_strengths;
  const secondaryStrengths = params.director_reference_secondary_strengths;
  const infoExtracted = params.director_reference_information_extracted;

  const refs = [];
  for (let i = 0; i < descriptions.length; i++) {
    const desc = descriptions[i];
    const rawCaption = (desc && typeof desc === 'object' && desc.caption && typeof desc.caption.base_caption === 'string')
      ? desc.caption.base_caption.trim()
      : '';
    refs.push({
      type: rawCaption || 'unknown',
      strength: getFiniteNumberAt(strengths, i),
      secondaryStrength: getFiniteNumberAt(secondaryStrengths, i),
      informationExtracted: getFiniteNumberAt(infoExtracted, i)
    });
  }
  return refs;
}

/**
 * Precise Reference の抽出結果を表示用の複数行要約テキストに整形します。
 * 1件につき1行とし、種類（日本語名＋原語、未知の値は原語のみ）と null でない数値のみを並べます。
 * @param {Array<{type: string, strength: number|null, secondaryStrength: number|null, informationExtracted: number|null}>|null|undefined} directorReferences
 * @returns {string|null}
 */
export function formatDirectorReferencesSummary(directorReferences) {
  if (!Array.isArray(directorReferences) || directorReferences.length === 0) {
    return null;
  }

  const lines = [];
  for (let i = 0; i < directorReferences.length; i++) {
    const ref = directorReferences[i];
    if (!ref || typeof ref !== 'object') continue;

    const rawType = (typeof ref.type === 'string' && ref.type.trim()) ? ref.type.trim() : 'unknown';
    const jaLabel = DIRECTOR_REFERENCE_TYPE_LABELS[rawType.toLowerCase()];
    const typeLabel = jaLabel ? `${jaLabel}（${rawType}）` : rawType;

    const metrics = [];
    if (typeof ref.strength === 'number' && Number.isFinite(ref.strength)) {
      metrics.push(`強さ ${formatMetadataNumber(ref.strength)}`);
    }
    if (typeof ref.secondaryStrength === 'number' && Number.isFinite(ref.secondaryStrength)) {
      metrics.push(`第2強さ ${formatMetadataNumber(ref.secondaryStrength)}`);
    }
    if (typeof ref.informationExtracted === 'number' && Number.isFinite(ref.informationExtracted)) {
      metrics.push(`情報抽出量 ${formatMetadataNumber(ref.informationExtracted)}`);
    }

    lines.push(metrics.length > 0 ? `${typeLabel}: ${metrics.join(' / ')}` : typeLabel);
  }

  return lines.length > 0 ? lines.join('\n') : null;
}

/**
 * NovelAI Vibe Transfer の並行配列から参照強さの要約配列を抽出します。
 * reference_strength_multiple が非空配列のときのみ配列を返し、それ以外は null を返します。
 * @param {object} params
 * @returns {Array<{strength: number|null, informationExtracted: number|null}>|null}
 */
function extractVibeTransfers(params) {
  if (!params || !Array.isArray(params.reference_strength_multiple) || params.reference_strength_multiple.length === 0) {
    return null;
  }

  const strengths = params.reference_strength_multiple;
  const infoExtracted = params.reference_information_extracted_multiple;

  const transfers = [];
  for (let i = 0; i < strengths.length; i++) {
    transfers.push({
      strength: getFiniteNumberAt(strengths, i),
      informationExtracted: getFiniteNumberAt(infoExtracted, i)
    });
  }
  return transfers;
}

/**
 * Vibe Transfer の抽出結果を表示用の複数行要約テキストに整形します。
 * 1件につき1行とし、null でない数値のみを並べます。両方 null の要素は行自体を出力しません。
 * @param {Array<{strength: number|null, informationExtracted: number|null}>|null|undefined} vibeTransfers
 * @returns {string|null}
 */
export function formatVibeTransfersSummary(vibeTransfers) {
  if (!Array.isArray(vibeTransfers) || vibeTransfers.length === 0) {
    return null;
  }

  const lines = [];
  for (let i = 0; i < vibeTransfers.length; i++) {
    const item = vibeTransfers[i];
    if (!item || typeof item !== 'object') continue;

    const metrics = [];
    if (typeof item.strength === 'number' && Number.isFinite(item.strength)) {
      metrics.push(`強さ ${formatMetadataNumber(item.strength)}`);
    }
    if (typeof item.informationExtracted === 'number' && Number.isFinite(item.informationExtracted)) {
      metrics.push(`情報抽出量 ${formatMetadataNumber(item.informationExtracted)}`);
    }

    if (metrics.length > 0) {
      lines.push(metrics.join(' / '));
    }
  }

  return lines.length > 0 ? lines.join('\n') : null;
}

/**
 * Img2Img リクエスト（Img2ImgRequest / ImageToImageRequest）から強度・ノイズ・追加ノイズシードを抽出します。
 * Img2Img 以外、または 3 項目すべてが欠損・非数値の場合は null を返します。
 * @param {object} params
 * @param {string|null} rawRequestType
 * @returns {{strength: number|null, noise: number|null, extraNoiseSeed: number|null}|null}
 */
function extractImg2Img(params, rawRequestType) {
  const isImg2ImgRequest = rawRequestType === 'Img2ImgRequest' || rawRequestType === 'ImageToImageRequest';
  if (!isImg2ImgRequest || !params) {
    return null;
  }

  const strength = getFiniteNumber(params.strength);
  const noise = getFiniteNumber(params.noise);
  const extraNoiseSeed = getFiniteNumber(params.extra_noise_seed);

  if (strength === null && noise === null && extraNoiseSeed === null) {
    return null;
  }
  return { strength, noise, extraNoiseSeed };
}

/**
 * Img2Img の抽出結果を Diff 表示用の要約テキストに整形します。
 * 値が存在する項目のみを並べ、すべて欠損または null の場合は null を返します。
 * @param {{strength: number|null, noise: number|null, extraNoiseSeed: number|null}|null|undefined} img2img
 * @returns {string|null}
 */
export function formatImg2ImgSummary(img2img) {
  if (!img2img || typeof img2img !== 'object') {
    return null;
  }

  const metrics = [];
  if (typeof img2img.strength === 'number' && Number.isFinite(img2img.strength)) {
    metrics.push(`強度 ${formatMetadataNumber(img2img.strength)}`);
  }
  if (typeof img2img.noise === 'number' && Number.isFinite(img2img.noise)) {
    metrics.push(`ノイズ ${formatMetadataNumber(img2img.noise)}`);
  }
  if (typeof img2img.extraNoiseSeed === 'number' && Number.isFinite(img2img.extraNoiseSeed)) {
    metrics.push(`追加ノイズシード ${String(img2img.extraNoiseSeed)}`);
  }

  return metrics.length > 0 ? metrics.join(' / ') : null;
}

const DECIMAL_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * 生成時間（Generation time / Generation_time）を表示用に整形します。
 * 値が数値（有限数値または 10 進数値文字列）の場合は秒数として小数 3 桁＋「秒」（例: `2.556秒`）で返し、
 * 数値でない場合は元の文字列をそのまま返します。空・未設定の場合は null を返します。
 * @param {string|number|null|undefined} raw
 * @returns {string|null}
 */
export function formatGenerationTime(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? `${raw.toFixed(3)}秒` : null;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (DECIMAL_NUMBER_RE.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) {
      return `${num.toFixed(3)}秒`;
    }
  }
  return raw;
}

/**
 * メタデータから生成時間（Generation time / Generation_time 等）を抽出して表示用に整形します。
 * 値が存在しない・空白のみの場合は null を返します。
 * @param {object} p
 * @param {object} [meta]
 * @param {object} [file]
 * @returns {string|null}
 */
export function extractGenerationTime(p, meta, file) {
  const candidates = [
    p && p.generationTime,
    p && p['Generation time'],
    p && p.Generation_time,
    p && p.generation_time,
    meta && meta.generationTime,
    meta && meta['Generation time'],
    meta && meta.Generation_time,
    meta && meta.generation_time,
    file && file.generationTime
  ];
  for (let i = 0; i < candidates.length; i++) {
    const formatted = formatGenerationTime(candidates[i]);
    if (formatted !== null) {
      return formatted;
    }
  }
  return null;
}

/**
 * 画像ファイルとメタデータからインスペクター/Diff共通の構造を抽出します。
 * @param {object} file
 * @param {object} meta
 * @returns {object}
 */
export function extractMetadataFields(file, meta = {}) {
  const p = meta.params || {};
  const rawRequestType = p.request_type || null;
  const isImg2ImgRequest = rawRequestType === 'Img2ImgRequest' || rawRequestType === 'ImageToImageRequest';
  let requestType = rawRequestType;

  const isVibeTransfer =
    (Array.isArray(p.reference_information_extracted_multiple) && p.reference_information_extracted_multiple.length > 0) ||
    (Array.isArray(p.reference_image_multiple) && p.reference_image_multiple.length > 0) ||
    (Array.isArray(p.reference_strength_multiple) && p.reference_strength_multiple.length > 0);

  const isCharacterReference =
    (Array.isArray(p.director_reference_strengths) && p.director_reference_strengths.length > 0) ||
    (Array.isArray(p.director_reference_information_extracted) && p.director_reference_information_extracted.length > 0) ||
    (Array.isArray(p.director_reference_images) && p.director_reference_images.length > 0) ||
    (Array.isArray(p.director_reference_descriptions) && p.director_reference_descriptions.length > 0);

  let enhancements = [];
  if (isVibeTransfer) enhancements.push('VibeTransfer');
  if (isCharacterReference) enhancements.push('CharacterReference');

  if (enhancements.length > 0) {
    if (requestType === 'Img2ImgRequest' || requestType === 'ImageToImageRequest') {
      enhancements.push('ImageToImage');
    }
    requestType = enhancements.join('+');
  }

  // --- ComfyUI 解析 ---
  if (Array.isArray(p.nodes) && Array.isArray(p.links)) {
    return parseComfyUI(file, meta, p);
  }
  if (p && typeof p === 'object' && !Array.isArray(p.nodes) && Object.values(p).some(v => v && typeof v === 'object' && v.class_type)) {
    return parseComfyUIPromptFormat(file, meta, p);
  }

  const filePathOrName = (file && (file.path || file.name)) || (meta && meta.path) || '';
  const isAudioMeta = Boolean(
    (meta && (meta.metadataSource === 'Audio Tags' || meta.metadata_source === 'Audio Tags')) ||
    (file && file.metadataSource === 'Audio Tags') ||
    (typeof filePathOrName === 'string' && filePathOrName.toLowerCase().endsWith('.mp3'))
  );

  // --- A1111 / Forge 解析 ---
  let a1111Candidate = isAudioMeta ? null : (p.rawParameters || p.Description || p.prompt || file.prompt || meta.prompt);
  if (typeof a1111Candidate === 'string') {
    // EXIFのUTF-16LE文字列がUTF-8としてパースされた際に混入するNULL文字（\0）を除去し、先頭の識別子（UNICODEなど）を消す
    a1111Candidate = a1111Candidate.replace(/\0/g, '').replace(/^(?:[^<A-Za-z0-9]*UNICODE[^<A-Za-z0-9]*)?/i, '').trim();
    if (a1111Candidate.includes('Steps:') && a1111Candidate.includes('Sampler:')) {
      const a1111P = { ...p, rawParameters: a1111Candidate };
      return parseA1111(file, meta, a1111P);
    }
  }
  const ap = (p && typeof p.actual_prompts === 'object') ? p.actual_prompts :
    ((p && typeof p.actualPrompts === 'object') ? p.actualPrompts : null);

  const currentPrompt = meta.prompt || (!isAudioMeta && file.prompt) || '';
  let adoptedPrompt = null;
  const rawAdopted = p.adoptedPrompt || p.adopted_prompt ||
    (ap && typeof ap.prompt === 'string' ? ap.prompt : (ap && ap.prompt && typeof ap.prompt.base_caption === 'string' ? ap.prompt.base_caption : null)) ||
    (typeof p.prompt === 'string' ? p.prompt : null);

  if (rawAdopted && typeof rawAdopted === 'string') {
    const trimmedAdopted = rawAdopted.trim();
    const trimmedCurrent = currentPrompt.trim();
    if (trimmedAdopted && (trimmedAdopted !== trimmedCurrent || trimmedCurrent.includes('||'))) {
      adoptedPrompt = trimmedAdopted;
    }
  }

  const currentNegativePrompt = meta.negativePrompt || (!isAudioMeta && file.negativePrompt) || '';
  let adoptedNegativePrompt = null;
  const rawAdoptedUc = p.adoptedNegativePrompt || p.adopted_negative_prompt ||
    (ap && typeof ap.negative_prompt === 'string' ? ap.negative_prompt : (ap && ap.negative_prompt && typeof ap.negative_prompt.base_caption === 'string' ? ap.negative_prompt.base_caption : null)) ||
    (typeof p.uc === 'string' && p.uc.trim() !== currentNegativePrompt.trim() ? p.uc : null);

  if (rawAdoptedUc && typeof rawAdoptedUc === 'string') {
    const trimmedAdoptedUc = rawAdoptedUc.trim();
    const trimmedCurrentUc = currentNegativePrompt.trim();
    if (trimmedAdoptedUc && (trimmedAdoptedUc !== trimmedCurrentUc || trimmedCurrentUc.includes('||'))) {
      adoptedNegativePrompt = trimmedAdoptedUc;
    }
  }

  const data = {
    name: file.name,
    source: meta.source || file.source || null,
    metadataSource: meta.metadataSource || meta.metadata_source || file.metadataSource || null,
    requestType: requestType,
    prompt: currentPrompt,
    adoptedPrompt: adoptedPrompt,
    negativePrompt: currentNegativePrompt,
    adoptedNegativePrompt: adoptedNegativePrompt,
    negativeFromV4: Boolean(p && p.negativeFromV4 === true),
    chars: [],
    params: {}
  };

  const directorReferences = extractDirectorReferences(p);
  if (directorReferences) {
    data.directorReferences = directorReferences;
  }

  const vibeTransfers = extractVibeTransfers(p);
  if (vibeTransfers) {
    data.vibeTransfers = vibeTransfers;
  }

  const img2img = extractImg2Img(p, rawRequestType);
  if (img2img) {
    data.img2img = img2img;
  }

  const apCharPrompts = (ap && ap.prompt && Array.isArray(ap.prompt.char_captions)) ? ap.prompt.char_captions : null;
  const apCharUcs = (ap && ap.negative_prompt && Array.isArray(ap.negative_prompt.char_captions)) ? ap.negative_prompt.char_captions : null;

  if (Array.isArray(p.characterPrompts)) {
    data.chars = p.characterPrompts.map((cp, idx) => {
      const cPrompt = cp.prompt || '';
      const cUc = cp.uc || '';

      let cAdopted = cp.adoptedPrompt || cp.adopted_prompt || null;
      if (!cAdopted && apCharPrompts && apCharPrompts[idx] && typeof apCharPrompts[idx].char_caption === 'string') {
        cAdopted = apCharPrompts[idx].char_caption;
      }
      if (cAdopted && (cAdopted.trim() === cPrompt.trim() && !cPrompt.includes('||'))) {
        cAdopted = null;
      } else if (cAdopted) {
        cAdopted = cAdopted.trim();
      }

      let cAdoptedUc = cp.adoptedUc || cp.adopted_uc || null;
      if (!cAdoptedUc && apCharUcs && apCharUcs[idx] && typeof apCharUcs[idx].char_caption === 'string') {
        cAdoptedUc = apCharUcs[idx].char_caption;
      }
      if (cAdoptedUc && (cAdoptedUc.trim() === cUc.trim() && !cUc.includes('||'))) {
        cAdoptedUc = null;
      } else if (cAdoptedUc) {
        cAdoptedUc = cAdoptedUc.trim();
      }

      return {
        prompt: cPrompt,
        adoptedPrompt: cAdopted,
        uc: cUc,
        adoptedUc: cAdoptedUc,
        centers: parseCharacterCenters(cp)
      };
    });
  } else if (Array.isArray(file.charPrompts)) {
    data.chars = file.charPrompts.map((cp, idx) => {
      const cPrompt = (cp && typeof cp === 'object' && cp.prompt) ? cp.prompt : String(cp || '');
      const cUc = (cp && typeof cp === 'object' && cp.uc) ? cp.uc : '';

      let cAdopted = (cp && typeof cp === 'object' && (cp.adoptedPrompt || cp.adopted_prompt)) ? (cp.adoptedPrompt || cp.adopted_prompt) : null;
      if (!cAdopted && apCharPrompts && apCharPrompts[idx] && typeof apCharPrompts[idx].char_caption === 'string') {
        cAdopted = apCharPrompts[idx].char_caption;
      }
      if (cAdopted && (cAdopted.trim() === cPrompt.trim() && !cPrompt.includes('||'))) {
        cAdopted = null;
      } else if (cAdopted) {
        cAdopted = cAdopted.trim();
      }

      let cAdoptedUc = (cp && typeof cp === 'object' && (cp.adoptedUc || cp.adopted_uc)) ? (cp.adoptedUc || cp.adopted_uc) : null;
      if (!cAdoptedUc && apCharUcs && apCharUcs[idx] && typeof apCharUcs[idx].char_caption === 'string') {
        cAdoptedUc = apCharUcs[idx].char_caption;
      }
      if (cAdoptedUc && (cAdoptedUc.trim() === cUc.trim() && !cUc.includes('||'))) {
        cAdoptedUc = null;
      } else if (cAdoptedUc) {
        cAdoptedUc = cAdoptedUc.trim();
      }

      return {
        prompt: cPrompt,
        adoptedPrompt: cAdopted,
        uc: cUc,
        adoptedUc: cAdoptedUc,
        centers: parseCharacterCenters(cp)
      };
    });
  }

  const charPositions = [];
  data.chars.forEach((c, i) => {
    if (c.centers && c.centers.length > 0) {
      charPositions.push({
        index: i + 1,
        centers: c.centers
      });
    }
  });
  data.charPositions = charPositions;

  const useCoords = (p && typeof p.use_coords === 'boolean') ? p.use_coords :
    (meta && typeof meta.use_coords === 'boolean') ? meta.use_coords :
      (file && typeof file.use_coords === 'boolean') ? file.use_coords :
        (p && p.v4_prompt && typeof p.v4_prompt.use_coords === 'boolean') ? p.v4_prompt.use_coords : null;
  data.useCoords = useCoords;

  const w = p.width || meta.width || file.width;
  const h = p.height || meta.height || file.height;
  data.width = w;
  data.height = h;
  const res = (w && h) ? `${formatMetadataNumber(w)}x${formatMetadataNumber(h)}` : null;

  let sampler = p.sampler || file.sampler || null;
  if (sampler && sampler !== '-' && p.sm && !sampler.includes('karras')) {
    sampler += ' (karras)';
  }

  const generationTime = extractGenerationTime(p, meta, file);
  const noiseSchedule = (typeof p.noise_schedule === 'string' && p.noise_schedule.trim() !== '')
    ? p.noise_schedule.trim()
    : null;
  const skipCfgAboveSigma = getFiniteNumber(p.skip_cfg_above_sigma);
  const varietyPlus = skipCfgAboveSigma !== null
    ? `有効 (閾値: ${formatMetadataNumber(skipCfgAboveSigma)})`
    : null;
  const decrisper = p.dynamic_thresholding === true ? '有効' : null;
  const smea = p.sm_dyn === true ? 'SMEA + DYN' : (p.sm === true ? 'SMEA' : null);
  let controlnet = null;
  if (typeof p.controlnet_model === 'string' && p.controlnet_model.trim() !== '') {
    const cnStrength = getFiniteNumber(p.controlnet_strength);
    controlnet = cnStrength !== null
      ? `${p.controlnet_model.trim()} (強度: ${formatMetadataNumber(cnStrength)})`
      : p.controlnet_model.trim();
  }

  data.params = {
    title: p.title ?? null,
    artist: p.artist ?? null,
    album: p.album ?? null,
    lyrics: p.lyrics ?? null,
    comment: p.comment ?? null,
    recordingDate: formatRecordingDate(p.recordingDate),
    duration: p.duration ?? (typeof p.durationSecs === 'number' && p.durationSecs > 0 ? formatDurationSeconds(p.durationSecs) : null),
    resolution: res,
    generationTime,
    seed: p.seed ?? file.seed ?? null,
    steps: formatMetadataNumber(p.steps ?? file.steps ?? null),
    sampler,
    noiseSchedule,
    scale: p.scale ?? file.scale ?? null,
    cfg_rescale: p.cfg_rescale ?? file.cfg_rescale ?? null,
    uncond_scale: p.uncond_scale ?? file.uncond_scale ?? null,
    varietyPlus,
    decrisper,
    smea,
    controlnet,
    rawParameters: p.rawParameters ?? file.rawParameters ?? null,
    img2imgStrength: isImg2ImgRequest ? getFiniteNumber(p.strength) : null,
    img2imgNoise: isImg2ImgRequest ? getFiniteNumber(p.noise) : null,
    extraNoiseSeed: isImg2ImgRequest ? getFiniteNumber(p.extra_noise_seed) : null
  };

  data.width = w || null;
  data.height = h || null;

  return data;
}

/**
 * カンマ区切りプロンプトをタグ配列に分解します。
 * @param {string|null|undefined} text
 * @returns {string[]}
 */
export function parsePromptTags(text) {
  if (!text) return [];
  return String(text).split(/[,\n\r]+/).map(t => t.trim()).filter(Boolean);
}

/**
 * セクションタイトルが除外系（UC: 除外したい要素、採用除外したい要素、キャラクター N 除外したい要素等）かを判定します。
 * パラメータ項目（「除外したい要素の強さ」）は除外します。
 * @param {string|null|undefined} title
 * @returns {boolean}
 */
export function isExcludeSectionTitle(title) {
  if (typeof title !== 'string') return false;
  const trimmed = title.trim();
  return trimmed === '除外したい要素' || trimmed.endsWith('除外したい要素');
}

/**
 * 検索語の配列からハイライト用の単一正規表現を生成します。
 * 除外構文（`-tag`）は先頭の `-` を取り除いてハイライト対象に含め、`-` 単独や空語は無視します。
 * タグごとの重複コンパイルを排除し、パフォーマンスを最適化します。
 * @param {string[]} terms
 * @returns {RegExp|null}
 */
export function createSearchTermsRegex(terms) {
  if (!terms || !Array.isArray(terms) || terms.length === 0) return null;
  const validTerms = terms
    .map(t => {
      const trimmed = String(t).trim();
      if (!trimmed) return '';
      if (trimmed.startsWith('-')) {
        return trimmed.slice(1).trim();
      }
      return trimmed;
    })
    .filter(Boolean);
  if (validTerms.length === 0) return null;
  // 特殊文字をエスケープして正規表現パターンを構築
  const escaped = validTerms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  try {
    return new RegExp(`(${escaped})`, 'gi');
  } catch (e) {
    return null;
  }
}

/**
 * 検索語を <mark> タグでハイライトします。
 * @param {string} text
 * @param {string[]|RegExp} termsOrRegex
 * @returns {string}
 */
export function highlightSearchTerms(text, termsOrRegex) {
  if (!text || !termsOrRegex) return text;
  const re = termsOrRegex instanceof RegExp ? termsOrRegex : createSearchTermsRegex(termsOrRegex);
  if (!re) return text;
  const escaped = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  re.lastIndex = 0;
  return escaped.replace(re, '<mark class="search-highlight">$1</mark>');
}

/**
 * インスペクター用のセクション定義をデータから生成します。
 * @param {ReturnType<typeof extractMetadataFields>} data
 * @returns {Array<{title: string, value: *, isParam?: boolean, isRaw?: boolean, isText?: boolean, isPosition?: boolean, copyable?: boolean}>}
 */
export function buildInspectorSections(data) {
  const sections = [
    { title: 'モデル / バージョン', value: data.source, isParam: true, subLabel: data.requestType ? formatRequestType(data.requestType) : null }
  ];

  const promptSubLabel = (data.metadataSource && data.metadataSource !== 'None') ? data.metadataSource : null;

  sections.push(
    { title: 'プロンプト', value: data.prompt, copyable: true, subLabel: promptSubLabel }
  );

  if (data.adoptedPrompt) {
    sections.push(
      { title: '採用プロンプト', value: data.adoptedPrompt, copyable: true }
    );
  }

  const negSubLabel = data.negativeFromV4 ? 'V4' : null;
  sections.push(
    { title: '除外したい要素', value: data.negativePrompt, copyable: true, subLabel: negSubLabel }
  );

  if (data.adoptedNegativePrompt) {
    sections.push(
      { title: '採用除外したい要素', value: data.adoptedNegativePrompt, copyable: true }
    );
  }

  data.chars.forEach((c, i) => {
    sections.push({ title: `キャラクター ${i + 1} プロンプト`, value: c.prompt, copyable: true });
    if (c.adoptedPrompt) {
      sections.push({ title: `キャラクター ${i + 1} 採用プロンプト`, value: c.adoptedPrompt, copyable: true });
    }
    sections.push({ title: `キャラクター ${i + 1} 除外したい要素`, value: c.uc, copyable: true });
    if (c.adoptedUc) {
      sections.push({ title: `キャラクター ${i + 1} 採用除外したい要素`, value: c.adoptedUc, copyable: true });
    }
  });

  if (Array.isArray(data.directorReferences) && data.directorReferences.length > 0) {
    sections.push({
      title: '精密参照',
      isPreciseReference: true,
      references: data.directorReferences
    });
  }

  if (Array.isArray(data.vibeTransfers) && data.vibeTransfers.length > 0) {
    const validTransfers = data.vibeTransfers.filter(
      item => item && typeof item === 'object' &&
        ((typeof item.strength === 'number' && Number.isFinite(item.strength)) ||
         (typeof item.informationExtracted === 'number' && Number.isFinite(item.informationExtracted)))
    );
    if (validTransfers.length > 0) {
      sections.push({
        title: 'Vibe Transfer',
        isVibeTransfer: true,
        transfers: validTransfers
      });
    }
  }

  if (data.img2img && typeof data.img2img === 'object') {
    const strength = getFiniteNumber(data.img2img.strength);
    const noise = getFiniteNumber(data.img2img.noise);
    const extraNoiseSeed = getFiniteNumber(data.img2img.extraNoiseSeed);
    if (strength !== null || noise !== null || extraNoiseSeed !== null) {
      sections.push({
        title: 'Img2Img',
        isImg2Img: true,
        strength,
        noise,
        extraNoiseSeed
      });
    }
  }

  if (data.params.title) {
    sections.push({ title: 'タイトル', value: data.params.title, isParam: true, copyable: true });
  }
  if (data.params.artist) {
    sections.push({ title: 'アーティスト', value: data.params.artist, isParam: true, copyable: true });
  }
  if (data.params.album) {
    sections.push({ title: 'アルバム', value: data.params.album, isParam: true, copyable: true });
  }
  if (data.params.duration) {
    sections.push({ title: '再生時間', value: data.params.duration, isParam: true });
  }
  if (data.params.recordingDate) {
    sections.push({ title: '録音日時', value: data.params.recordingDate, isParam: true });
  }
  if (data.params.comment) {
    sections.push({ title: 'コメント', value: data.params.comment, isText: true, copyable: true });
  }
  if (data.params.lyrics) {
    sections.push({ title: '歌詞', value: data.params.lyrics, isText: true, copyable: true });
  }

  sections.push(
    { title: '画像サイズ', value: data.params.resolution, isParam: true }
  );
  if (data.params.generationTime) {
    sections.push({ title: '生成時間', value: data.params.generationTime, isParam: true });
  }
  sections.push(
    { title: 'シード値', value: data.params.seed, isParam: true },
    { title: 'ステップ', value: data.params.steps, isParam: true },
    { title: 'サンプラー', value: data.params.sampler, isParam: true }
  );
  if (data.params.noiseSchedule) {
    sections.push({ title: 'ノイズスケジュール', value: data.params.noiseSchedule, isParam: true });
  }
  sections.push(
    { title: 'プロンプトガイダンス', value: data.params.scale, isParam: true },
    { title: 'プロンプトガイダンスの再調整', value: data.params.cfg_rescale, isParam: true },
    { title: '除外したい要素の強さ', value: data.params.uncond_scale, isParam: true }
  );
  if (data.params.varietyPlus) {
    sections.push({ title: '多様性+', value: data.params.varietyPlus, isParam: true });
  }
  if (data.params.decrisper) {
    sections.push({ title: 'デクリスパー', value: data.params.decrisper, isParam: true });
  }
  if (data.params.smea) {
    sections.push({ title: 'SMEA', value: data.params.smea, isParam: true });
  }
  if (data.params.controlnet) {
    sections.push({ title: 'ControlNet', value: data.params.controlnet, isParam: true });
  }
  sections.push(
    { title: '生成パラメータ (Raw)', value: data.params.rawParameters, isRaw: true }
  );

  // キャラクター位置指定データが存在する場合、各種パラメータの下に「位置」セクションを追加
  if (data.charPositions && data.charPositions.length > 0) {
    const isAuto = data.useCoords === false;
    const positionModeText = isAuto ? 'AIにおまかせ' : 'カスタム';

    sections.push({
      title: '位置',
      value: data.charPositions,
      isPosition: true,
      width: data.width,
      height: data.height,
      charPositions: data.charPositions,
      useCoords: data.useCoords,
      positionMode: positionModeText
    });
  }

  return sections;
}

/**
 * ComfyUIのメタデータを解析して標準のデータ構造にマッピングします。
 */
function parseComfyUI(file, meta, p) {
  const nodes = p.nodes || [];
  const links = p.links || [];

  const linkMap = {};
  for (const l of links) {
    if (!l) continue;
    linkMap[l[0]] = l;
  }

  const nodeMap = {};
  for (const n of nodes) {
    nodeMap[n.id] = n;
  }

  const samplers = nodes.filter(n => n.type && typeof n.type === 'string' && n.type.includes('KSampler'));
  const sampler = samplers[0];

  let positivePrompt = '';
  let negativePrompt = '';
  let width = null;
  let height = null;
  let seed = null;
  let steps = null;
  let samplerName = null;
  let cfg = null;
  let modelName = null;

  function traceLink(node, inputName) {
    if (!node || !node.inputs) return null;
    const input = node.inputs.find(i => i.name === inputName);
    if (!input || !input.link) return null;
    const link = linkMap[input.link];
    if (!link) return null;
    return nodeMap[link[1]];
  }

  function extractTextFromNode(node) {
    if (!node) return '';
    if (node.type === 'CLIPTextEncode') {
      return (node.widgets_values && node.widgets_values[0]) ? String(node.widgets_values[0]) : '';
    }
    if (node.type === 'IllustriousPromptBuilder') {
      if (node.widgets_values && node.widgets_values[0]) {
        try {
          const data = JSON.parse(node.widgets_values[0]);
          if (data && Array.isArray(data.rows)) {
            const groups = {};
            for (const row of data.rows) {
              if (row.enabled && row.prompt) {
                const cat = row.category || 'Other';
                if (!groups[cat]) groups[cat] = [];
                groups[cat].push(row.prompt.trim());
              }
            }
            let formatted = '';
            for (const cat in groups) {
              formatted += `[${cat}]\n${groups[cat].join('\n')}\n\n`;
            }
            if (formatted) return formatted.trim();
          }
        } catch (e) {
          // ignore parsing error, fallback to flat string
        }
      }
      return (node.widgets_values && node.widgets_values[1]) ? String(node.widgets_values[1]) : '';
    }
    return '';
  }

  if (sampler) {
    if (sampler.widgets_values && sampler.widgets_values.length >= 6) {
      const w = sampler.widgets_values;
      if (typeof w[0] === 'number') seed = w[0];
      for (let i = 1; i < w.length; i++) {
        if (typeof w[i] === 'number' && Number.isInteger(w[i]) && w[i] > 1) {
          steps = w[i];
          if (typeof w[i + 1] === 'number') cfg = w[i + 1];
          if (typeof w[i + 2] === 'string') samplerName = w[i + 2];
          if (typeof w[i + 3] === 'string') samplerName += ' ' + w[i + 3];
          break;
        }
      }
    }

    const posNode = traceLink(sampler, 'positive');
    positivePrompt = extractTextFromNode(posNode);

    const negNode = traceLink(sampler, 'negative');
    negativePrompt = extractTextFromNode(negNode);

    let latentNode = traceLink(sampler, 'latent_image');
    if (latentNode && latentNode.type === 'EmptyLatentImage') {
      if (latentNode.widgets_values && latentNode.widgets_values.length >= 2) {
        width = latentNode.widgets_values[0];
        height = latentNode.widgets_values[1];
      }
    }
  }

  if (!width || !height) {
    const latent = nodes.find(n => n.type === 'EmptyLatentImage');
    if (latent && latent.widgets_values) {
      width = latent.widgets_values[0];
      height = latent.widgets_values[1];
    }
  }

  if (!positivePrompt && !negativePrompt) {
    const clips = nodes.filter(n => n.type === 'CLIPTextEncode');
    if (clips.length > 0) {
      positivePrompt = clips[0].widgets_values ? clips[0].widgets_values[0] : '';
      if (clips.length > 1) {
        negativePrompt = clips[1].widgets_values ? clips[1].widgets_values[0] : '';
      }
    }
  }

  const w = width || meta.width || file.width;
  const h = height || meta.height || file.height;
  const res = (w && h) ? `${formatMetadataNumber(w)}x${formatMetadataNumber(h)}` : null;

  return {
    name: file.name,
    source: "ComfyUI",
    metadataSource: meta.metadataSource || meta.metadata_source || file.metadataSource || null,
    requestType: null,
    prompt: positivePrompt || '',
    negativePrompt: negativePrompt || '',
    negativeFromV4: false,
    chars: [],
    params: {
      resolution: res,
      generationTime: extractGenerationTime(p, meta, file),
      seed: seed,
      steps: steps ? formatMetadataNumber(steps) : null,
      sampler: samplerName,
      cfg_rescale: cfg,
      scale: cfg,
      uncond_scale: null,
      rawParameters: JSON.stringify(p, null, 2)
    }
  };
}

/**
 * A1111 / Forge のメタデータを解析して標準のデータ構造にマッピングします。
 */
function parseA1111(file, meta, p) {
  const raw = p.rawParameters || '';

  let positivePrompt = '';
  let negativePrompt = '';
  const parsedParams = {};

  // "Steps:" が現れる最後の行を探す
  const lines = raw.split('\n');
  let paramLineIndex = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes('Steps:')) {
      paramLineIndex = i;
      break;
    }
  }

  if (paramLineIndex !== -1) {
    const paramLine = lines[paramLineIndex];
    // パラメータ行をパース (Key: Value形式)
    // 括弧付きの値やカンマが含まれる値もあるため、単純なsplit(',')ではダメな場合があるが、
    // 基本的な抽出は正規表現で行う
    const kvRegex = /([a-zA-Z0-9\s]+):\s*([^,]+(?:,\s*"[^"]+")[^,]*|[^,]+)/g;
    let match;
    while ((match = kvRegex.exec(paramLine)) !== null) {
      const key = match[1].trim();
      const val = match[2].trim();
      parsedParams[key] = val;
    }

    // ネガティブプロンプトとポジティブプロンプトの抽出
    let textBeforeParams = lines.slice(0, paramLineIndex).join('\n').trim();

    // "Negative prompt: " で分割
    const negIndex = textBeforeParams.indexOf('Negative prompt:');
    if (negIndex !== -1) {
      positivePrompt = textBeforeParams.substring(0, negIndex).trim();
      negativePrompt = textBeforeParams.substring(negIndex + 'Negative prompt:'.length).trim();
    } else {
      positivePrompt = textBeforeParams;
    }
  }

  let source = "A1111 / Forge";
  if (parsedParams['Model']) {
    source += ` (${parsedParams['Model']})`;
  }

  let resolutionStr = parsedParams['Size'] || null;
  if (resolutionStr && resolutionStr.includes('x')) {
    const parts = resolutionStr.split('x');
    if (parts.length === 2) {
      const w = parseInt(parts[0], 10);
      const h = parseInt(parts[1], 10);
      if (!isNaN(w) && !isNaN(h)) {
        resolutionStr = `${formatMetadataNumber(w)}x${formatMetadataNumber(h)}`;
      }
    }
  }
  if (!resolutionStr) {
    const w = meta.width || file.width;
    const h = meta.height || file.height;
    if (w && h) {
      resolutionStr = `${formatMetadataNumber(w)}x${formatMetadataNumber(h)}`;
    }
  }

  return {
    name: file.name,
    source: source,
    metadataSource: meta.metadataSource || meta.metadata_source || file.metadataSource || null,
    requestType: null,
    prompt: positivePrompt || '',
    negativePrompt: negativePrompt || '',
    negativeFromV4: false,
    chars: [],
    params: {
      resolution: resolutionStr,
      generationTime: extractGenerationTime(p, meta, file),
      seed: parsedParams['Seed'] || null,
      steps: parsedParams['Steps'] ? formatMetadataNumber(parsedParams['Steps']) : null,
      sampler: parsedParams['Sampler'] || null,
      cfg_rescale: null,
      scale: parsedParams['CFG scale'] || null,
      uncond_scale: null,
      rawParameters: raw
    }
  };
}

function parseComfyUIPromptFormat(file, meta, p) {
  let positivePrompt = '';
  let negativePrompt = '';
  let seed = null;
  let steps = null;
  let samplerName = null;
  let cfg = null;
  let modelName = null;

  let sampler = null;
  for (const key in p) {
    if (p[key] && typeof p[key].class_type === 'string' && p[key].class_type.includes('KSampler')) {
      sampler = p[key];
      break;
    }
  }

  function extractTextFromNodeId(nodeId) {
    const node = p[nodeId];
    if (!node || !node.inputs) return '';
    if (node.class_type === 'CLIPTextEncode' || node.class_type === 'CLIPTextEncodeSDXL') {
      return (node.inputs.text || '').toString();
    }
    if (node.inputs.text) return node.inputs.text.toString();
    return '';
  }

  if (sampler && sampler.inputs) {
    if (sampler.inputs.seed !== undefined) seed = sampler.inputs.seed;
    if (sampler.inputs.noise_seed !== undefined) seed = sampler.inputs.noise_seed;
    if (sampler.inputs.steps !== undefined) steps = sampler.inputs.steps;
    if (sampler.inputs.cfg !== undefined) cfg = sampler.inputs.cfg;
    if (sampler.inputs.sampler_name !== undefined) samplerName = sampler.inputs.sampler_name;
    if (sampler.inputs.scheduler !== undefined) samplerName = (samplerName || '') + '_' + sampler.inputs.scheduler;

    if (sampler.inputs.positive && Array.isArray(sampler.inputs.positive)) {
      positivePrompt = extractTextFromNodeId(sampler.inputs.positive[0]);
    }
    if (sampler.inputs.negative && Array.isArray(sampler.inputs.negative)) {
      negativePrompt = extractTextFromNodeId(sampler.inputs.negative[0]);
    }
  } else {
    let foundText = [];
    for (const key in p) {
      if (p[key] && p[key].class_type && p[key].class_type.includes('CLIPTextEncode')) {
        if (p[key].inputs && p[key].inputs.text) foundText.push(p[key].inputs.text.toString());
      }
    }
    if (foundText.length > 0) positivePrompt = foundText[0];
    if (foundText.length > 1) negativePrompt = foundText[1];
  }

  const w = meta.width || file.width;
  const h = meta.height || file.height;
  const res = (w && h) ? `${formatMetadataNumber(w)}x${formatMetadataNumber(h)}` : null;

  return {
    name: file.name,
    source: "ComfyUI",
    metadataSource: meta.metadataSource || meta.metadata_source || file.metadataSource || null,
    requestType: null,
    prompt: positivePrompt || '',
    negativePrompt: negativePrompt || '',
    negativeFromV4: false,
    chars: [],
    params: {
      resolution: res,
      generationTime: extractGenerationTime(p, meta, file),
      seed: seed,
      steps: steps ? formatMetadataNumber(steps) : null,
      sampler: samplerName,
      cfg_rescale: cfg,
      scale: cfg,
      model: modelName,
      rawParameters: JSON.stringify(p, null, 2)
    }
  };
}

