import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";
import { resolvePhotoDate, normalizeAnalysis, mapGeminiError } from "./src/shared/analysisShared";

dotenv.config();

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

app.use(express.json({ limit: "25mb" }));

// Allow cross-origin requests from the Capacitor native app (Android), which
// serves the bundled frontend from a local app-scheme origin (e.g.
// https://localhost) rather than this server's own origin. Without this,
// fetch() calls from the native app fail with "Failed to fetch" due to CORS.
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", req.headers.origin || "*");
  res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type, x-gemini-api-key");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

// Initialize Gemini client ONLY with user-provided API key
const getGeminiClient = (customKey?: string) => {
  const apiKey = customKey && customKey.trim();
  if (!apiKey) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
};

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", time: new Date().toISOString() });
});

app.post("/api/analyze-photo", async (req, res) => {
  try {
    const { imageBase64, mimeType = "image/jpeg", petProfiles = [], namingConfig, focusPoint, location } = req.body;
    // The API key is accepted ONLY via the x-gemini-api-key header (never in the request body,
    // where it would end up in intermediary / access logs in plain text).
    const userApiKey = req.headers['x-gemini-api-key'] as string | undefined;

    if (!imageBase64) {
      return res.status(400).json({ error: "Missing imageBase64" });
    }

    const ai = getGeminiClient(userApiKey);
    if (!ai) {
      return res.status(400).json({
        error: "API_KEY_REQUIRED",
        message: "Gemini APIキーが設定されていません。右上または案内バーからご自身のGoogle AI Studio無料APIキーを登録してください。"
      });
    }

    // Clean up base64 string safely
    const cleanBase64 = imageBase64.includes(",")
      ? imageBase64.split(",")[1]
      : imageBase64;

    const petsContext = petProfiles.length > 0
      ? `登録済みのペット一覧:\n` + petProfiles.map((p: any) => `- ID: ${p.id}, 名前: ${p.name}, 種類: ${p.species}, 特徴: ${p.breedOrDescription}`).join("\n")
      : "登録されたペットはありません。";

    // Date that goes into the file name: the photo's own date when the client sends one
    // (photos imported from the gallery), otherwise today's date in Japan Standard Time.
    // (The variable names keep the old "today" wording; they now hold the photo date.)
    const photoDate = resolvePhotoDate(req.body.capturedDate, new Date());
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

    let response;
    const PRIMARY_TIMEOUT_MS = 12000; // if gemini-3.5-flash-lite hasn't responded in 12s, fall back sooner instead of waiting indefinitely
    const FALLBACK_TIMEOUT_MS = 20000; // cap the fallback too, so a hung fallback cannot stall until the client's 90s timeout
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PRIMARY_TIMEOUT_MS);
    try {
      response = await ai.models.generateContent({
        model: "gemini-3.5-flash-lite",
        contents: [
          {
            inlineData: {
              mimeType: mimeType === "image/svg+xml" ? "image/jpeg" : mimeType,
              data: cleanBase64,
            },
          },
          {
            text: prompt,
          },
        ],
        config: {
          abortSignal: controller.signal,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              category: {
                type: Type.STRING,
                description: "一括分類: 'receipt' | 'pet' | 'product' | 'document' | 'food' | 'other'",
              },
              categoryLabel: {
                type: Type.STRING,
                description: "日本語のカテゴリ表示名 (例: 料理・グルメ, 領収書, ペット, 商品・物品, 書類・メモ, 風景・その他)",
              },
              detectedTitle: {
                type: Type.STRING,
                description: "認識された主な対象名 (例: サイゼリヤ ミラノ風ドリア, セブン-イレブン, ポチ, ナイキ スニーカー)",
              },
              suggestedFilename: {
                type: Type.STRING,
                description: "最も推奨される自動生成ファイル名 (.jpg または .png付き)",
              },
              confidence: {
                type: Type.NUMBER,
                description: "認識の確信度 0.0 ~ 1.0",
              },
              details: {
                type: Type.OBJECT,
                properties: {
                  receiptStore: { type: Type.STRING },
                  receiptDate: { type: Type.STRING },
                  receiptAmount: { type: Type.STRING },
                  receiptTax: { type: Type.STRING },
                  receiptItems: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                  },
                  petName: { type: Type.STRING },
                  petBreed: { type: Type.STRING },
                  isKnownPet: { type: Type.BOOLEAN },
                  matchedPetId: { type: Type.STRING },
                  productCategory: { type: Type.STRING },
                  productBrand: { type: Type.STRING },
                  documentType: { type: Type.STRING },
                  documentSummary: { type: Type.STRING },
                  vehicleMaker: { type: Type.STRING, description: "自動車のメーカー名 (例: アウディ, トヨタ)。自動車が被写体でない場合は空文字" },
                  vehicleModel: { type: Type.STRING, description: "自動車の車種名 (例: A6, プリウス)。特定できない場合は空文字" },
                  vehicleGrade: { type: Type.STRING, description: "自動車のグレード名。バッジ文字が明確に読み取れる場合のみ記入し、読めない場合は「不明」" },
                  restaurantName: { type: Type.STRING, description: "特定された店舗名・レストラン名" },
                  foodDishName: { type: Type.STRING, description: "特定された料理・メニュー名" },
                  locationAddress: { type: Type.STRING, description: "関連する住所またはエリア" },
                  summary: { type: Type.STRING },
                },
              },
              alternativeNames: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: "その他の命名候補案 (2つ以上)",
              },
              explanation: {
                type: Type.STRING,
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
          },
        },
      });
      clearTimeout(timeoutId);
    } catch (primaryErr: any) {
      clearTimeout(timeoutId);
      // Fatal errors (invalid API key, malformed request) would fail identically on the
      // fallback model - rethrow immediately so the client gets the real cause right away
      // instead of waiting for a second doomed call.
      const primaryMapped = mapGeminiError(primaryErr);
      if (primaryMapped.error === "API_KEY_INVALID" || primaryMapped.error === "BAD_REQUEST") {
        throw primaryErr;
      }
      console.warn("Primary model gemini-3.5-flash-lite failed or timed out, trying gemini-3.8-flash fallback...", primaryErr.message);
      const fallbackController = new AbortController();
      const fallbackTimeoutId = setTimeout(() => fallbackController.abort(), FALLBACK_TIMEOUT_MS);
      try {
      response = await ai.models.generateContent({
        model: "gemini-3.8-flash",
        contents: [
          {
            inlineData: {
              mimeType: mimeType === "image/svg+xml" ? "image/jpeg" : mimeType,
              data: cleanBase64,
            },
          },
          {
            text: prompt,
          },
        ],
        config: {
          abortSignal: fallbackController.signal,
          responseMimeType: "application/json",
        },
      });
      } finally {
        clearTimeout(fallbackTimeoutId);
      }
    }

    const jsonText = response.text;
    if (!jsonText) {
      throw new Error("Empty AI response");
    }

    // Coerce into a well-formed result: the fallback model call has no response schema,
    // so fields can be missing or oddly typed.
    const result = normalizeAnalysis(JSON.parse(jsonText));
    res.json(result);
  } catch (err: any) {
    console.error("Error analyzing photo:", err);
    // Map the failure to a meaningful HTTP status so the client can decide whether to retry
    // (429 / 5xx are retried automatically, 400 / 401 are not).
    const mapped = mapGeminiError(err);
    if (mapped.retryAfterSec) res.setHeader("Retry-After", String(mapped.retryAfterSec));
    res.status(mapped.status).json({
      error: mapped.error,
      message: mapped.message,
      ...(mapped.retryAfterSec ? { retryAfterSec: mapped.retryAfterSec } : {}),
    });
  }
});

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
