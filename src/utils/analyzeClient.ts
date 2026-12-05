// One place that talks to the Gemini API: image preparation, direct model calls
// (primary + fallback), timeouts, automatic retries.
//
// Since v1.10.0 the client calls the Gemini API directly with the user's own key
// instead of going through the Render server: requests from the server's region
// were rejected by Gemini for every model (LOCATION_NOT_SUPPORTED), while the
// user's own device is in a supported region. The prompt and the primary/fallback
// flow below are a faithful port of what server.ts used to do (the server itself
// is left in place, just no longer used for analysis).
//
// v1.10.1: the request shape now matches pet-health-book's proven direct-call
// form (no responseSchema in generationConfig, maxOutputTokens set) and text
// part before the image part. With the schema attached, the real device got
// 503s and fetch-level failures while the schema-less app succeeded on the
// same device, key and models. Responses are parsed by normalizeAnalysis,
// which already tolerates schema-less output.
//
// v1.10.4: responseMimeType 'application/json' is back on (the server always
// sent it, for the schema-less fallback too); without it the models wrapped
// their JSON in markdown fences / prose and plain JSON.parse failed with
// BAD_RESPONSE. Parsing additionally tolerates fences and prose around the
// JSON object (see parseModelJson).
import type { AnalysisResult, FocusPoint, LocationData, NamingRuleConfig, PetProfile } from '../types';
import { convertToJpegBase64, createAnalysisResizedCopy } from './imageUtils';
import { geminiRestError, mapGeminiError, normalizeAnalysis, resolvePhotoDate } from '../shared/analysisShared';

export const MAX_ATTEMPTS = 4;
const BACKOFF_MS = [2000, 6000, 15000]; // waits before attempt 2, 3, 4 (network / 5xx errors)
const RATE_LIMIT_BACKOFF_MS = [15000, 30000, 45000]; // waits for HTTP 429 (Gemini per-minute limits)

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const PRIMARY_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_MODEL = 'gemini-3.8-flash';
const PRIMARY_TIMEOUT_MS = 60000; // direct call: no cold start to cover, but allow for a slow response
const FALLBACK_TIMEOUT_MS = 20000; // same cap the server used for its fallback call

export class AnalyzeError extends Error {
  status?: number;
  code?: string;
  retryable: boolean;
  retryAfterMs?: number;
  constructor(message: string, opts: { status?: number; code?: string; retryable: boolean; retryAfterMs?: number }) {
    super(message);
    this.name = 'AnalyzeError';
    this.status = opts.status;
    this.code = opts.code;
    this.retryable = opts.retryable;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

export interface RetryInfo {
  attempt: number; // the attempt that is about to start (2..MAX_ATTEMPTS)
  max: number;
  waitMs: number;
  reason: string;
}

export interface AnalyzeParams {
  dataUrl: string;
  petProfiles: PetProfile[];
  namingConfig: NamingRuleConfig;
  userApiKey: string;
  focusPoint?: FocusPoint;
  location?: LocationData | null;
  /** "YYYY-MM-DD" - the photo's own date (imported photos). Omit for "today". */
  capturedDate?: string | null;
  onConverted?: (fullDataUrl: string) => void;
  onRetry?: (info: RetryInfo) => void;
  signal?: AbortSignal;
  // Injection points for tests
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/** Builds the analysis prompt. Ported verbatim from server.ts - the wording is unchanged. */
function buildAnalysisPrompt(params: {
  petProfiles: PetProfile[];
  namingConfig?: NamingRuleConfig;
  focusPoint?: FocusPoint;
  location?: LocationData | null;
  capturedDate?: string | null;
}): string {
  const { petProfiles, namingConfig, focusPoint, location, capturedDate } = params;
  const petsContext = petProfiles.length > 0
    ? `登録済みのペット一覧:\n` + petProfiles.map((p: any) => `- ID: ${p.id}, 名前: ${p.name}, 種類: ${p.species}, 特徴: ${p.breedOrDescription}`).join("\n")
    : "登録されたペットはありません。";

  // Date that goes into the file name: the photo's own date when the client sends one
  // (photos imported from the gallery), otherwise today's date in Japan Standard Time.
  // (The variable names keep the old "today" wording; they now hold the photo date.)
  const photoDate = resolvePhotoDate(capturedDate, new Date());
  const yearJST = photoDate.year;
  const monthJST = photoDate.month;
  const dayJST = photoDate.day;
  const todayYYYYMMDD = photoDate.compact;
  const todayYYYYMMDDHyphen = photoDate.hyphen;

  const namingRulesText = namingConfig
    ? `命名ルールの希望: 日付フォーマット=${namingConfig.dateFormat} (選択されている日付表記: ${namingConfig.dateFormat === 'YYYY-MM-DD' ? todayYYYYMMDDHyphen : namingConfig.dateFormat === 'YYYYMMDD' ? todayYYYYMMDD : '日付なし'}), 区切り文字="${namingConfig.separator}", カテゴリ含む=${namingConfig.includeCategory}, 金額含む=${namingConfig.includeAmount}`
    : `本日の日付: ${todayYYYYMMDD}`;

  const focusInstruction = (focusPoint && typeof focusPoint.x === 'number' && typeof focusPoint.y === 'number')
    ? `\n\n★【最重要指示：タップ指定位置(ターゲット)へのピンポイント注目】\nユーザーは画像内の特定位置「左から${Math.round(focusPoint.x)}%、上から${Math.round(focusPoint.y)}%」の場所（タップしたポイント）をターゲットに指定しました。\n画像全体の中に複数種類の物体や背景があっても、この指定座標（X: ${Math.round(focusPoint.x)}%, Y: ${Math.round(focusPoint.y)}%）のすぐ近くにある特定の物体/アイテムに完全にフォーカスを絞り、その指定対象物の名前を最優先してファイル名を作成してください！`
    : "";

  const locationInstruction = (location && typeof location.latitude === 'number' && typeof location.longitude === 'number')
    ? `\n\n★【位置情報・店舗検索情報】\n撮影場所の位置情報: 緯度=${location.latitude}, 経度=${location.longitude}` +
      (location.address ? `, 住所/ランドマーク: ${location.address}` : '') +
      (location.placeName ? `, 検出された近隣店舗/スポット名候補: ${location.placeName}` : '') +
      `\nもし写真が料理や飲食店・カフェでの撮影である場合、この位置情報・施設名・背景の雰囲気・メニュー表記等を参考に店舗名を特定し、ファイル名を『店舗名_料理名_${todayYYYYMMDD}.jpg』形式で作成してください！`
    : "";

  const prompt = `あなたはAndroidおよびスマートフォン向けの高精度写真自動命名AIアシスタントです。
提供された画像を解析して、最適なファイル名と詳細情報を出力してください。${focusInstruction}${locationInstruction}

★【超重要：ファイル名に使う日付】
${photoDate.isCaptured ? '撮影日' : '撮影・分析実行日'}: ${todayYYYYMMDD} (${yearJST}年${monthJST}月${dayJST}日)
領収書等に明確な取引日付が印字されていない場合、ファイル名に含める日付は必ずこの日付(${todayYYYYMMDD} または ${todayYYYYMMDDHyphen})を使用してください。過去や未来の適当な日付を使用しないでください！

【分類ルール】
1. 'food' (料理・グルメ・カフェ・外食): 飲食店での料理、スイーツ、飲み物、自作料理など。
   店舗情報や位置情報がある場合は店舗名を特定し「店舗名_料理名.jpg」で命名します。
   例: "サイゼリヤ_ミラノ風ドリア_${todayYYYYMMDD}.jpg", "すき家_牛丼_${todayYYYYMMDD}.jpg"
2. 'receipt' (領収書・レシート): 店名、日付、金額、購入品目を認識します。
   例: "${todayYYYYMMDD}_セブンイレブン_領収書_1280円.jpg"
3. 'pet' (ペット・動物): 犬・猫・鳥などのペット。登録済みペットの特徴と比較してください。
   ${petsContext}
   もし登録済みペットに一致すればその名前(例: "ポチ")を採用し、未登録なら種類や毛色から候補名を付けて「未登録ペット」としてフラグを立ててください。
   例: "ポチ_${todayYYYYMMDD}.jpg"
4. 'product' (商品・物品・持ち物): 日用品、家電、服、靴、食品、飲み物、本など。
   具体的な商品名やブランド、無ければ「靴」「バッグ」「緑茶」などの一般的な名前を付けます。
   例: "ナイキ_スニーカー_赤.jpg", "コカコーラ_500ml.jpg"
5. 'document' (書類・メモ・名刺): 契約書、メモ、チラシ、書籍のページ、看板など。
   見出しやタイトル、書類種別から名前を付けます。
   例: "賃貸契約書_${todayYYYYMMDD}.jpg", "会議メモ_企画案.jpg"
6. 'other' (その他・風景): 上記に当てはまらない風景、建物など。
   例: "東京タワー_夜景.jpg", "富士山_山頂.jpg"

【自動車が写っている場合の追加ルール】
- 自動車が主な被写体の場合（分類が 'other' や 'product' の場合を含む）、ボディやライトの形状、エンブレム、バッジなどの手がかりからメーカー名と車種名を特定し、details の vehicleMaker と vehicleModel に入れてください。
- 命名候補（alternativeNames）の少なくとも1つには「メーカー名_車種名」を含めてください。可能であれば suggestedFilename にも含めてください（日付などの命名規則は通常どおり守ってください）。
  例: "アウディ_A6_駐車場_${todayYYYYMMDD}.jpg"
- グレード（例: 45 TFSI など）は、リアなどのバッジ文字がはっきり読み取れる場合にだけ vehicleGrade に入れ、命名に含めてもかまいません。バッジが読めない・写っていない場合は絶対に推測で入れず、vehicleGrade は「不明」としてください（見た目が同じでグレード違いの車種が多いため）。
- explanation には、車種を推定した根拠（ライト形状・バッジなど）と、グレードが判断できたかどうかを短く含めてください。
  例: 「リアのライト形状とエンブレムからアウディ A6と推定しました。グレードのバッジは読み取れなかったため不明です。」

【ファイル名の命名要件】
- OSファイル名として安全な文字のみを使用（記号は _ や - のみ）。
- ファイル拡張子は .jpg または .png
- ${namingRulesText}
- 主な命名案（suggestedFilename）に加えて、別案（alternativeNames）を2つ以上作成してください。

JSONフォーマットで回答してください。`;
  return prompt;
}

/**
 * Response schema from the server-era primary call. No longer sent since
 * v1.10.1 (both model calls use the schema-less pet-health-book form); kept
 * for reference.
 */
const ANALYSIS_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    category: {
      type: "STRING",
      description: "一括分類: 'receipt' | 'pet' | 'product' | 'document' | 'food' | 'other'",
    },
    categoryLabel: {
      type: "STRING",
      description: "日本語のカテゴリ表示名 (例: 料理・グルメ, 領収書, ペット, 商品・物品, 書類・メモ, 風景・その他)",
    },
    detectedTitle: {
      type: "STRING",
      description: "認識された主な対象名 (例: サイゼリヤ ミラノ風ドリア, セブン-イレブン, ポチ, ナイキ スニーカー)",
    },
    suggestedFilename: {
      type: "STRING",
      description: "最も推奨される自動生成ファイル名 (.jpg または .png付き)",
    },
    confidence: {
      type: "NUMBER",
      description: "認識の確信度 0.0 ~ 1.0",
    },
    details: {
      type: "OBJECT",
      properties: {
        receiptStore: { type: "STRING" },
        receiptDate: { type: "STRING" },
        receiptAmount: { type: "STRING" },
        receiptTax: { type: "STRING" },
        receiptItems: {
          type: "ARRAY",
          items: { type: "STRING" },
        },
        petName: { type: "STRING" },
        petBreed: { type: "STRING" },
        isKnownPet: { type: "BOOLEAN" },
        matchedPetId: { type: "STRING" },
        productCategory: { type: "STRING" },
        productBrand: { type: "STRING" },
        documentType: { type: "STRING" },
        documentSummary: { type: "STRING" },
        vehicleMaker: { type: "STRING", description: "自動車のメーカー名 (例: アウディ, トヨタ)。自動車が被写体でない場合は空文字" },
        vehicleModel: { type: "STRING", description: "自動車の車種名 (例: A6, プリウス)。特定できない場合は空文字" },
        vehicleGrade: { type: "STRING", description: "自動車のグレード名。バッジ文字が明確に読み取れる場合のみ記入し、読めない場合は「不明」" },
        restaurantName: { type: "STRING", description: "特定された店舗名・レストラン名" },
        foodDishName: { type: "STRING", description: "特定された料理・メニュー名" },
        locationAddress: { type: "STRING", description: "関連する住所またはエリア" },
        summary: { type: "STRING" },
      },
    },
    alternativeNames: {
      type: "ARRAY",
      items: { type: "STRING" },
      description: "その他の命名候補案 (2つ以上)",
    },
    explanation: {
      type: "STRING",
      description: "AIがどのように画像を判断して命名したかの分かりやすい説明文",
    },
  },
  required: [
    "category",
    "categoryLabel",
    "detectedTitle",
    "suggestedFilename",
    "confidence",
    "details",
    "alternativeNames",
    "explanation",
  ],
};

/** An error response from the Gemini REST API, carrying its HTTP status for mapGeminiError. */
class GeminiApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'GeminiApiError';
    this.status = status;
  }
}

/** Turns a failure from a model call into the AnalyzeError the UI works with. */
function toAnalyzeError(e: any): AnalyzeError {
  if (e instanceof AnalyzeError) return e;
  const mapped = mapGeminiError(
    e instanceof GeminiApiError ? { status: e.status, message: e.message } : { message: String(e?.message ?? '') }
  );
  let message = mapped.message;
  // Keep Gemini's raw message visible for diagnosis (the generic mapped text
  // alone hides the real cause); skip it when the mapping already embeds it.
  if (e instanceof GeminiApiError) {
    const raw = String(e.message ?? '').slice(0, 120);
    if (raw && !message.includes(raw)) {
      message = `${message}（${raw}）`;
    }
  }
  return new AnalyzeError(message, {
    status: mapped.status,
    code: mapped.error,
    retryable: isRetryableStatus(mapped.status),
    retryAfterMs: mapped.retryAfterSec ? Math.min(120, mapped.retryAfterSec) * 1000 : undefined,
  });
}

/**
 * One generateContent call against the Gemini REST API. Resolves with the model's
 * raw text (expected to be JSON), throws GeminiApiError for API error responses and
 * AnalyzeError for network failures / timeouts / user cancellation.
 */
async function callGeminiModel(opts: {
  model: string;
  apiKey: string;
  mimeType: string;
  base64Data: string;
  prompt: string;
  timeoutMs: number;
  fetchFn: typeof fetch;
  outerSignal?: AbortSignal;
}): Promise<string> {
  // Same request shape as the old server calls: no responseSchema, output
  // capped via maxOutputTokens, responseMimeType 'application/json' so the
  // model returns bare JSON (the schema-less server fallback relied on this
  // too), and the text part comes before the image part.
  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: 4096,
    responseMimeType: 'application/json',
  };
  const body = JSON.stringify({
    contents: [
      {
        parts: [
          { text: opts.prompt },
          { inline_data: { mime_type: opts.mimeType, data: opts.base64Data } },
        ],
      },
    ],
    generationConfig,
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs);
  const onOuterAbort = () => controller.abort();
  opts.outerSignal?.addEventListener('abort', onOuterAbort);
  try {
    let res: Response;
    try {
      res = await opts.fetchFn(`${GEMINI_API_BASE}/${opts.model}:generateContent?key=${opts.apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: controller.signal,
      });
    } catch (e: any) {
      if (opts.outerSignal?.aborted) throw new AnalyzeError('解析をキャンセルしました。', { retryable: false, code: 'CANCELLED' });
      const timedOut = e?.name === 'AbortError';
      // Preserve the raw error (name + message) for diagnosis: a bare
      // "connection failed" hides whether it was CORS, DNS, TLS, etc.
      console.error('Gemini fetch failed:', e);
      const rawDetail = `（${String(e?.name ?? 'Error')}: ${String(e?.message ?? '')}）`;
      throw new AnalyzeError(
        (timedOut ? 'Gemini APIの応答がありません（タイムアウト）。' : 'Gemini APIに接続できません。通信状況を確認してください。') + rawDetail,
        { retryable: true, code: timedOut ? 'TIMEOUT' : 'NETWORK' }
      );
    }

    let data: any = null;
    try {
      data = await res.json();
    } catch {
      // non-JSON body (e.g. a proxy error page)
    }
    if (!res.ok) {
      const gerr = geminiRestError(data, res.status);
      throw new GeminiApiError(gerr.status, gerr.message);
    }
    const parts = data?.candidates?.[0]?.content?.parts;
    return Array.isArray(parts)
      ? parts.map((part: any) => (typeof part?.text === 'string' ? part.text : '')).join('')
      : '';
  } finally {
    clearTimeout(timeout);
    opts.outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Parses the model's text output as JSON, tolerating markdown code fences
 * (```json ... ```) and prose wrapped around the JSON object. Throws if the
 * text contains no parseable JSON object.
 */
export function parseModelJson(text: string): any {
  let cleaned = text.trim();
  // Strip a leading ```json / ``` fence and the matching trailing fence.
  cleaned = cleaned.replace(/^```(?:json)?[ \t]*\r?\n?/i, '').replace(/\r?\n?```[ \t]*$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    // Fall through: the JSON object may be embedded in surrounding prose.
  }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return JSON.parse(cleaned.slice(start, end + 1));
  }
  throw new Error('No JSON object found in model response');
}

/**
 * A single analysis attempt: primary model first, then - unless the failure is
 * fatal (invalid key / malformed request, which would fail identically) - the
 * fallback model. Both calls use the same schema-less request shape.
 */
async function requestAnalysisOnce(args: {
  apiKey: string;
  mimeType: string;
  base64Data: string;
  prompt: string;
  fetchFn: typeof fetch;
  signal?: AbortSignal;
}): Promise<AnalysisResult> {
  let jsonText: string;
  try {
    jsonText = await callGeminiModel({
      model: PRIMARY_MODEL,
      apiKey: args.apiKey,
      mimeType: args.mimeType === 'image/svg+xml' ? 'image/jpeg' : args.mimeType,
      base64Data: args.base64Data,
      prompt: args.prompt,
      timeoutMs: PRIMARY_TIMEOUT_MS,
      fetchFn: args.fetchFn,
      outerSignal: args.signal,
    });
  } catch (primaryErr: any) {
    // Fatal errors (invalid API key, malformed request) would fail identically on the
    // fallback model - surface the real cause right away instead of a second doomed call.
    const primaryMapped = mapGeminiError(
      primaryErr instanceof GeminiApiError
        ? { status: primaryErr.status, message: primaryErr.message }
        : { message: String(primaryErr?.message ?? '') }
    );
    if (primaryMapped.error === 'API_KEY_INVALID' || primaryMapped.error === 'BAD_REQUEST') {
      throw toAnalyzeError(primaryErr);
    }
    try {
      jsonText = await callGeminiModel({
        model: FALLBACK_MODEL,
        apiKey: args.apiKey,
        mimeType: args.mimeType === 'image/svg+xml' ? 'image/jpeg' : args.mimeType,
        base64Data: args.base64Data,
        prompt: args.prompt,
        timeoutMs: FALLBACK_TIMEOUT_MS,
        fetchFn: args.fetchFn,
        outerSignal: args.signal,
      });
    } catch (fallbackErr: any) {
      throw toAnalyzeError(fallbackErr);
    }
  }

  if (!jsonText) {
    throw new AnalyzeError('AIの応答を読み取れませんでした。', { code: 'BAD_RESPONSE', retryable: true });
  }
  let parsed: any;
  try {
    parsed = parseModelJson(jsonText);
  } catch {
    throw new AnalyzeError('AIの応答を読み取れませんでした。', { code: 'BAD_RESPONSE', retryable: true });
  }
  // Coerce into a well-formed result: the model calls use no response schema,
  // so fields can be missing or oddly typed.
  return normalizeAnalysis(parsed);
}

/** Analyzes one photo. Retries automatically on network errors, timeouts, HTTP 429 and 5xx. */
export async function analyzePhoto(p: AnalyzeParams): Promise<{ analysis: AnalysisResult; fullDataUrl: string }> {
  const fetchFn = p.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const sleep = p.sleepFn ?? defaultSleep;

  const apiKey = p.userApiKey && p.userApiKey.trim();
  if (!apiKey) {
    throw new AnalyzeError(
      'Gemini APIキーが設定されていません。右上または案内バーからご自身のGoogle AI Studio無料APIキーを登録してください。',
      { status: 400, code: 'API_KEY_REQUIRED', retryable: false }
    );
  }

  const converted = await convertToJpegBase64(p.dataUrl);
  p.onConverted?.(converted.fullDataUrl);
  // A downscaled copy is sent to Gemini for speed; the full-resolution photo is what gets saved.
  const forAnalysis = await createAnalysisResizedCopy(converted.fullDataUrl);

  const prompt = buildAnalysisPrompt({
    petProfiles: p.petProfiles,
    namingConfig: p.namingConfig,
    focusPoint: p.focusPoint,
    location: p.location,
    capturedDate: p.capturedDate,
  });

  for (let attempt = 1; ; attempt++) {
    try {
      const analysis = await requestAnalysisOnce({
        apiKey,
        mimeType: forAnalysis.mimeType,
        base64Data: forAnalysis.base64Data,
        prompt,
        fetchFn,
        signal: p.signal,
      });
      return { analysis, fullDataUrl: converted.fullDataUrl };
    } catch (e: any) {
      const err: AnalyzeError =
        e instanceof AnalyzeError ? e : new AnalyzeError(e?.message || 'AI解析エラー', { retryable: false });
      if (!err.retryable || attempt >= MAX_ATTEMPTS || p.signal?.aborted) throw err;
      const table = err.status === 429 ? RATE_LIMIT_BACKOFF_MS : BACKOFF_MS;
      const waitMs = err.retryAfterMs ?? table[Math.min(attempt - 1, table.length - 1)];
      p.onRetry?.({ attempt: attempt + 1, max: MAX_ATTEMPTS, waitMs, reason: err.message });
      await sleep(waitMs);
    }
  }
}
