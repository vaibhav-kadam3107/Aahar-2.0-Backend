// ============================================================================
// analyze-meal
//
// Structured per SOLID-ish boundaries for a single-file Deno edge function
// (InsForge deploys this file as-is via `functions deploy --file ...`, so
// everything has to live in one file rather than being split into modules):
//
//   1. Types                — replaces `any` with real contracts
//   2. Pure helpers          — no side effects, trivially testable
//   3. HTTP retry helper     — generic, not aware of any specific API
//   4. Vision providers      — one uniform interface, one impl per AI vendor
//   5. Text completion providers — same idea, for the nutrition-fill fallback
//   6. Repositories          — all InsForge REST access lives behind these
//   7. Handler (orchestrator) — wires the above together; no raw fetch() to
//      InsForge/AI vendors happens here directly anymore.
//
// Behavior is intended to be identical to the previous version for every
// existing path. The only intentional behavior changes are noted inline:
//   - query-string values are now encodeURIComponent'd (previous version
//     interpolated raw strings into `?field=eq.<value>` filters)
//   - negative/garbage `estimated_grams` from the AI is clamped to >= 0
//     before being persisted (previously flowed through unchecked)
//   - a losing race on `idempotency_key` (two concurrent identical requests)
//     now resolves to the same `is_duplicate: true` response the pre-check
//     already returns, instead of a raw 500 unique-constraint error
// ============================================================================

// ---------------------------------------------------------------------------
// 1. Types
// ---------------------------------------------------------------------------

interface MealItemInput {
  food_name: string;
  estimated_grams: number;
}

interface Stage1Response {
  meal_name: string;
  meal_type: string;
  items: MealItemInput[];
}

interface NutritionPer100g {
  calories_per_100g: number;
  protein_per_100g: number;
  carbs_per_100g: number;
  fat_per_100g: number;
  fiber_per_100g: number;
}

interface ResolvedFoodItem {
  food_name: string;
  canonical_name: string;
  estimated_grams: number;
  calories: number;
  protein: number;
  carbohydrates: number;
  fat: number;
  fiber: number;
}

interface AIProviderResult {
  text: string;
  modelUsed: string;
}

interface VisionIdentification {
  result: Stage1Response;
  modelUsed: string;
}

interface VisionProvider {
  readonly key: string;
  readonly logLabel: string;
  identify(imageUrl: string, prompt: string): Promise<VisionIdentification>;
}

interface TextCompletionProvider {
  readonly key: string;
  complete(prompt: string): Promise<AIProviderResult>;
}

interface MealRecord {
  id: string;
  [field: string]: any;
}

interface MealRepository {
  findByIdempotencyKey(key: string): Promise<MealRecord | null>;
  getFoodItems(mealId: string): Promise<any[]>;
  countRecentByUser(userId: string, sinceIso: string, limit: number): Promise<number>;
  insert(input: Record<string, any>): Promise<MealRecord>;
  insertItems(items: Record<string, any>[]): Promise<void>;
  deleteById(id: string): Promise<void>;
}

interface NutritionRepository {
  hasDirectCanonicalMatch(canonicalName: string): Promise<boolean>;
  findSynonymCanonical(synonym: string): Promise<string | null>;
  getByCanonicalName(canonicalName: string): Promise<NutritionPer100g | null>;
  upsert(canonicalName: string, data: NutritionPer100g): Promise<boolean>;
}

interface StorageService {
  getDownloadUrl(path: string): Promise<string>;
}

// Thrown by MealRepository.insert() when the insert lost a race against
// another request with the same idempotency_key. Carries the record the
// winning request already created, so the caller can respond exactly like
// the normal duplicate-detection path does.
class DuplicateMealError extends Error {
  constructor(public existingMeal: MealRecord) {
    super('Duplicate meal insert detected via idempotency_key race');
  }
}

// ---------------------------------------------------------------------------
// 2. Pure helpers (no side effects — safe to unit test standalone)
// ---------------------------------------------------------------------------

function findEndOfJsonObject(str: string, startIndex: number): number {
  let openBraces = 0, inString = false, escaped = false;
  for (let i = startIndex; i < str.length; i++) {
    const char = str[i];
    if (escaped) { escaped = false; continue; }
    if (char === '\\') { escaped = true; continue; }
    if (char === '"') { inString = !inString; continue; }
    if (!inString) {
      if (char === '{') openBraces++;
      else if (char === '}') { openBraces--; if (openBraces === 0) return i; }
    }
  }
  return -1;
}

function extractJson(raw: string): any {
  const firstCurly = raw.indexOf('{');
  if (firstCurly === -1) throw new Error(`No opening curly brace found: ${raw}`);
  const lastCurly = findEndOfJsonObject(raw, firstCurly);
  if (lastCurly === -1) throw new Error(`No matching closing brace found: ${raw}`);
  const cleaned = raw.substring(firstCurly, lastCurly + 1).trim();
  try {
    return JSON.parse(cleaned);
  } catch (firstErr: any) {
    const repaired = cleaned.replace(/"([a-zA-Z0-9_]+):([0-9.-]+)/g, '"$1":$2');
    return JSON.parse(repaired);
  }
}

function normalizeFoodName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, '_');
}

// Keep the production safeguard by default, while allowing a development
// deployment to raise or disable the limit without changing source code.
// A value of 0 means unlimited. Invalid or negative values fall back to 20.
function getDailyAnalysisLimit(rawValue: string | undefined): number {
  if (rawValue === undefined || rawValue.trim() === '') return 20;

  const parsed = Number(rawValue);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 20;
}

function uint8ToBase64(arr: Uint8Array): string {
  let binary = '';
  const len = arr.byteLength;
  const chunk = 8192;
  for (let i = 0; i < len; i += chunk) {
    binary += String.fromCharCode.apply(null, arr.subarray(i, i + chunk) as any);
  }
  return btoa(binary);
}

// Runs `fn` over `items` with at most `limit` in flight at once. Caps how
// many parallel DB round-trips a single request can open against InsForge's
// connection pool — stage 2 nutrition lookups previously ran via unbounded
// Promise.all, so a 6-item meal could open ~6 concurrent DB call chains from
// one request alone.
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  };
  const workerCount = Math.min(limit, items.length) || 1;
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function jsonResponse(body: unknown, status: number, corsHeaders: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// ---------------------------------------------------------------------------
// 3. Generic HTTP retry helper — knows nothing about any specific API
// ---------------------------------------------------------------------------

async function fetchWithRetry(
  url: string,
  options: RequestInit,
  maxRetries = 1,
  fastFailStatuses: number[] = [429, 400, 403]
): Promise<Response> {
  let delay = 1000;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const res = await fetch(url, options);
      if (res.ok) return res;
      const errText = await res.text();
      if (fastFailStatuses.includes(res.status)) {
        throw new Error(`FAST_FAIL: API returned status ${res.status}: ${errText}`);
      }
      throw new Error(`API returned status ${res.status}: ${errText}`);
    } catch (err: any) {
      if (attempt > maxRetries || (err.message && err.message.startsWith('FAST_FAIL'))) throw err;
      console.warn(`Attempt ${attempt} failed: ${err.message}. Retrying in ${delay}ms...`);
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay *= 3;
    }
  }
  throw new Error('Max retries reached');
}

async function callOpenRouterChat(
  openRouterKey: string | undefined,
  models: string[],
  messages: any[],
  maxTokens: number
): Promise<AIProviderResult> {
  if (!openRouterKey) throw new Error('OPENROUTER_API_KEY not configured');
  const res = await fetchWithRetry(
    'https://openrouter.ai/api/v1/chat/completions',
    {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${openRouterKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ models, max_tokens: maxTokens, messages, reasoning: { exclude: true } }),
      signal: AbortSignal.timeout(27000),
    },
    1
  );
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content;
  if (!text) throw new Error(`OpenRouter returned empty response: ${JSON.stringify(data)}`);
  return { text, modelUsed: data.model ? `openrouter:${data.model}` : 'openrouter' };
}

// Shared, cached image fetch — both Gemini and NVIDIA vision calls need the
// same base64 image data; caching here means it's only downloaded once
// regardless of how many providers end up being tried.
function createCachedImageFetcher(imageUrl: string, imagePath: string) {
  let cached = '';
  const mimeType = imagePath.endsWith('.png') ? 'image/png' : 'image/jpeg';
  return {
    mimeType,
    async getBase64(): Promise<string> {
      if (cached) return cached;
      const imgRes = await fetch(imageUrl);
      if (!imgRes.ok) throw new Error(`Failed to fetch image from storage: ${imgRes.statusText}`);
      const arrayBuffer = await imgRes.arrayBuffer();
      cached = uint8ToBase64(new Uint8Array(arrayBuffer));
      return cached;
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Vision providers — one uniform interface, one implementation per vendor.
//    Adding a new vendor means writing one new factory function and adding
//    it to the `allVisionProviders` map in the handler — nothing else
//    changes, unlike the old if/else chain repeated in three places.
// ---------------------------------------------------------------------------

function createGeminiVisionProvider(
  geminiKey: string | undefined,
  imageFetcher: ReturnType<typeof createCachedImageFetcher>
): VisionProvider {
  return {
    key: 'gemini',
    logLabel: 'Gemini Vision (Gemini 3.6 Flash)',
    async identify(_imageUrl: string, prompt: string): Promise<VisionIdentification> {
      if (!geminiKey) throw new Error('GEMINI_API_KEY not configured');
      const base64Data = await imageFetcher.getBase64();
      const payload = {
        contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType: imageFetcher.mimeType, data: base64Data } }] }],
      };
      const res = await fetchWithRetry(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent?key=${geminiKey}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(27000) },
        1
      );
      const data = await res.json();
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) throw new Error(`Gemini returned empty response: ${JSON.stringify(data)}`);
      return { result: extractJson(text) as Stage1Response, modelUsed: 'gemini-3.6-flash' };
    },
  };
}

function createNvidiaVisionProvider(
  nvidiaKey: string | undefined,
  imageFetcher: ReturnType<typeof createCachedImageFetcher>
): VisionProvider {
  return {
    key: 'nvidia',
    logLabel: 'NVIDIA NIM Vision (Llama 3.2 11B)',
    async identify(_imageUrl: string, prompt: string): Promise<VisionIdentification> {
      if (!nvidiaKey) throw new Error('NVIDIA_API_KEY not configured');
      const base64Data = await imageFetcher.getBase64();
      const dataUrl = `data:${imageFetcher.mimeType};base64,${base64Data}`;
      const payload = {
        model: 'meta/llama-3.2-11b-vision-instruct',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: dataUrl } },
            ],
          },
        ],
        max_tokens: 1200,
        temperature: 0.2,
      };
      const res = await fetchWithRetry(
        'https://integrate.api.nvidia.com/v1/chat/completions',
        {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${nvidiaKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(27000),
        },
        1
      );
      const data = await res.json();
      const text = data.choices?.[0]?.message?.content;
      if (!text) throw new Error(`NVIDIA NIM returned empty response: ${JSON.stringify(data)}`);
      return { result: extractJson(text) as Stage1Response, modelUsed: 'nvidia/meta/llama-3.2-11b-vision-instruct' };
    },
  };
}

function createOpenRouterVisionProvider(openRouterKey: string | undefined): VisionProvider {
  return {
    key: 'openrouter',
    logLabel: 'OpenRouter Vision',
    async identify(imageUrl: string, prompt: string): Promise<VisionIdentification> {
      const { text, modelUsed } = await callOpenRouterChat(
        openRouterKey,
        ['nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', 'nvidia/nemotron-nano-12b-v2-vl:free'],
        [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: imageUrl } }] }],
        1200
      );
      return { result: extractJson(text) as Stage1Response, modelUsed };
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Text completion providers — used only by the Stage 2 nutrition-fill
//    fallback (when an item isn't in food_nutrition_reference yet).
// ---------------------------------------------------------------------------

function createGeminiTextProvider(geminiKey: string | undefined): TextCompletionProvider {
  return {
    key: 'gemini',
    async complete(prompt: string): Promise<AIProviderResult> {
      if (!geminiKey) throw new Error('GEMINI_API_KEY not configured');
      const payload = { contents: [{ parts: [{ text: prompt }] }] };
      const res = await fetchWithRetry(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent?key=${geminiKey}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(27000) },
        1
      );
      const data = await res.json();
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) throw new Error(`Gemini returned empty response: ${JSON.stringify(data)}`);
      return { text, modelUsed: 'gemini-3.6-flash' };
    },
  };
}

function createOpenRouterTextProvider(openRouterKey: string | undefined): TextCompletionProvider {
  return {
    key: 'openrouter',
    async complete(prompt: string): Promise<AIProviderResult> {
      return callOpenRouterChat(
        openRouterKey,
        ['google/gemma-4-26b-a4b-it:free', 'nvidia/nemotron-3-ultra-550b-a55b:free'],
        [{ role: 'user', content: prompt }],
        800
      );
    },
  };
}

// ---------------------------------------------------------------------------
// 6. Repositories — every InsForge REST call lives behind one of these.
//    Query-parameter values are encodeURIComponent'd here (previous version
//    interpolated raw strings). Storage *path segments* are deliberately
//    left un-encoded, since those legitimately contain literal `/`.
// ---------------------------------------------------------------------------

function createInsForgeMealRepository(baseUrl: string, authHeader: string): MealRepository {
  const headers = { 'Authorization': authHeader };
  const jsonHeaders = { ...headers, 'Content-Type': 'application/json' };

  const repo: MealRepository = {
    async findByIdempotencyKey(key: string) {
      const res = await fetch(
        `${baseUrl}/api/database/records/meals?idempotency_key=eq.${encodeURIComponent(key)}`,
        { method: 'GET', headers }
      );
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Database fetch error: ${errText}`);
      }
      const rows = await res.json();
      return rows && rows.length > 0 ? rows[0] : null;
    },

    async getFoodItems(mealId: string) {
      const res = await fetch(
        `${baseUrl}/api/database/records/meal_food_items?meal_id=eq.${encodeURIComponent(mealId)}`,
        { method: 'GET', headers }
      );
      return res.ok ? await res.json() : [];
    },

    async countRecentByUser(userId: string, sinceIso: string, limit: number) {
      const res = await fetch(
        `${baseUrl}/api/database/records/meals?user_id=eq.${encodeURIComponent(userId)}&created_at=gte.${encodeURIComponent(sinceIso)}&select=id&limit=${limit}`,
        { method: 'GET', headers }
      );
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Rate check fetch error: ${errText}`);
      }
      const rows = await res.json();
      return rows ? rows.length : 0;
    },

    async insert(input: Record<string, any>) {
      const res = await fetch(`${baseUrl}/api/database/records/meals`, {
        method: 'POST',
        headers: { ...jsonHeaders, 'Prefer': 'return=representation' },
        body: JSON.stringify([input]),
      });
      if (!res.ok) {
        const errText = await res.text();
        // A concurrent request with the same idempotency_key may have won
        // the race and already inserted. Re-check before surfacing a raw
        // unique-constraint error — if it's genuinely there now, let the
        // caller treat this exactly like the pre-check duplicate path.
        if (input.idempotency_key) {
          const existing = await repo.findByIdempotencyKey(input.idempotency_key);
          if (existing) throw new DuplicateMealError(existing);
        }
        throw new Error(`Failed to save meal record: ${errText}`);
      }
      const rows = await res.json();
      if (!rows || rows.length === 0) {
        throw new Error('Database insert returned empty array for meal.');
      }
      return rows[0];
    },

    async insertItems(items: Record<string, any>[]) {
      const res = await fetch(`${baseUrl}/api/database/records/meal_food_items`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(items),
      });
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Failed to save meal food items: ${errText}`);
      }
    },

    async deleteById(id: string) {
      await fetch(`${baseUrl}/api/database/records/meals?id=eq.${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers,
      });
    },
  };

  return repo;
}

function createInsForgeNutritionRepository(baseUrl: string, authHeader: string): NutritionRepository {
  const headers = { 'Authorization': authHeader };

  return {
    async hasDirectCanonicalMatch(canonicalName: string) {
      const res = await fetch(
        `${baseUrl}/api/database/records/food_nutrition_reference?canonical_name=eq.${encodeURIComponent(canonicalName)}&select=canonical_name`,
        { method: 'GET', headers }
      );
      if (!res.ok) return false;
      const rows = await res.json();
      return !!(rows && rows.length > 0);
    },

    async findSynonymCanonical(synonym: string) {
      const res = await fetch(
        `${baseUrl}/api/database/records/food_name_synonyms?synonym=eq.${encodeURIComponent(synonym)}&select=canonical_name`,
        { method: 'GET', headers }
      );
      if (!res.ok) return null;
      const rows = await res.json();
      return rows && rows.length > 0 ? rows[0].canonical_name : null;
    },

    async getByCanonicalName(canonicalName: string) {
      const res = await fetch(
        `${baseUrl}/api/database/records/food_nutrition_reference?canonical_name=eq.${encodeURIComponent(canonicalName)}`,
        { method: 'GET', headers }
      );
      if (!res.ok) return null;
      const rows = await res.json();
      return rows && rows.length > 0 ? (rows[0] as NutritionPer100g) : null;
    },

    async upsert(canonicalName: string, data: NutritionPer100g) {
      const res = await fetch(`${baseUrl}/api/database/records/food_nutrition_reference`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
        body: JSON.stringify([{
          canonical_name: canonicalName,
          calories_per_100g: data.calories_per_100g,
          protein_per_100g: data.protein_per_100g,
          carbs_per_100g: data.carbs_per_100g,
          fat_per_100g: data.fat_per_100g,
          fiber_per_100g: data.fiber_per_100g,
          source: 'ai_filled',
          confidence: 'approximate',
        }]),
      });
      if (!res.ok) {
        const errText = await res.text();
        console.error(`Cache write FAILED for "${canonicalName}": ${errText} — check RLS policy on food_nutrition_reference.`);
        return false;
      }
      console.log(`Filled and cached nutrition for "${canonicalName}"`);
      return true;
    },
  };
}

function createInsForgeStorageService(baseUrl: string, authHeader: string): StorageService {
  return {
    // NOTE: `path` is a URL *path segment* (may legitimately contain `/` for
    // nested storage keys), not a query-filter value — intentionally left
    // un-encoded so nested paths keep working exactly as before.
    async getDownloadUrl(path: string): Promise<string> {
      const res = await fetch(
        `${baseUrl}/api/storage/buckets/meals/download-strategy/objects/${path}`,
        { method: 'GET', headers: { 'Authorization': authHeader } }
      );
      if (res.ok) {
        const strategyData = await res.json();
        let imageUrl = strategyData.url;
        if (strategyData.method === 'direct' && imageUrl.startsWith('/')) {
          imageUrl = `${baseUrl}${imageUrl}`;
        }
        return imageUrl;
      }
      return '';
    },
  };
}

async function resolveCanonicalName(nutritionRepo: NutritionRepository, rawName: string): Promise<string> {
  const normalized = normalizeFoodName(rawName);
  if (await nutritionRepo.hasDirectCanonicalMatch(normalized)) return normalized;
  const synonymCanonical = await nutritionRepo.findSynonymCanonical(normalized);
  if (synonymCanonical) return synonymCanonical;
  return normalized;
}

const nutritionLookupPrompt = (foodName: string) =>
  `You are a database feeder. Provide standard nutrition values per 100g for the food: "${foodName}".
Return ONLY a raw minified JSON object matching the schema exactly. Do NOT write any introduction, description, reasoning, thoughts, markdown code blocks, or conversational text. Output must start with { and end with }.
Schema:
{"calories_per_100g":number,"protein_per_100g":number,"carbs_per_100g":number,"fat_per_100g":number,"fiber_per_100g":number}`;

// Falls through Gemini -> OpenRouter for text-only nutrition lookups. If both
// fail, returns a fixed in-memory-only estimate that is NEVER written to the
// cache table, so a temporary provider outage can't permanently poison a
// food's cached nutrition value.
async function fillMissingNutrition(
  canonicalName: string,
  textProviders: TextCompletionProvider[],
  nutritionRepo: NutritionRepository
): Promise<NutritionPer100g> {
  let text = '';
  let succeeded = false;

  for (const provider of textProviders) {
    try {
      const result = await provider.complete(nutritionLookupPrompt(canonicalName));
      text = result.text;
      succeeded = true;
      break;
    } catch (err: any) {
      console.warn(`${provider.key} text lookup failed for ${canonicalName}: ${err.message}`);
    }
  }

  if (!succeeded) {
    console.warn(`All text providers failed for ${canonicalName}. Using in-memory-only fallback (NOT cached).`);
    return {
      calories_per_100g: 100,
      protein_per_100g: 3.0,
      carbs_per_100g: 15.0,
      fat_per_100g: 2.0,
      fiber_per_100g: 1.0,
    };
  }

  const parsed = extractJson(text) as NutritionPer100g;
  await nutritionRepo.upsert(canonicalName, parsed);
  return parsed;
}

// ---------------------------------------------------------------------------
// Mock mode — kept as its own explicit branch rather than folded into
// VisionProvider. Mock responses already carry full, pre-computed macros
// and deliberately skip Stage 2 nutrition lookups entirely, which is a
// different contract than every real VisionProvider (whose items only have
// food_name + estimated_grams and always need Stage 2 resolution). Forcing
// mock through the same interface would either change that skip-Stage-2
// behavior or require a special case anyway — this is the more honest shape.
// ---------------------------------------------------------------------------

const mockVariants: Record<string, { meal_name: string; meal_type: string; items: any[] }> = {
  '1': {
    meal_name: 'Roti, Dal & Rice',
    meal_type: 'Lunch',
    items: [
      { food_name: 'roti', canonical_name: 'roti', estimated_grams: 80, calories: 208, protein: 7.2, carbohydrates: 34.4, fat: 4.8, fiber: 2.8 },
      { food_name: 'dal', canonical_name: 'dal_cooked', estimated_grams: 150, calories: 174, protein: 10.5, carbohydrates: 24.0, fat: 3.75, fiber: 6.0 },
      { food_name: 'rice', canonical_name: 'rice_cooked', estimated_grams: 150, calories: 195, protein: 4.05, carbohydrates: 42.0, fat: 0.45, fiber: 0.6 },
    ],
  },
  '2': {
    meal_name: 'Idli Sambar',
    meal_type: 'Breakfast',
    items: [
      { food_name: 'idli', canonical_name: 'idli', estimated_grams: 105, calories: 118, protein: 2.6, carbohydrates: 23.1, fat: 0.3, fiber: 1.1 },
      { food_name: 'sambar', canonical_name: 'sambar', estimated_grams: 150, calories: 98, protein: 4.5, carbohydrates: 13.5, fat: 3.0, fiber: 3.8 },
    ],
  },
  '3': {
    meal_name: 'Chicken Curry Thali',
    meal_type: 'Dinner',
    items: [
      { food_name: 'chicken curry', canonical_name: 'chicken_curry', estimated_grams: 200, calories: 330, protein: 30.0, carbohydrates: 12.0, fat: 20.0, fiber: 3.0 },
      { food_name: 'rice', canonical_name: 'rice_cooked', estimated_grams: 150, calories: 195, protein: 4.05, carbohydrates: 42.0, fat: 0.45, fiber: 0.6 },
      { food_name: 'roti', canonical_name: 'roti', estimated_grams: 40, calories: 104, protein: 3.6, carbohydrates: 17.2, fat: 2.4, fiber: 1.4 },
      { food_name: 'curd', canonical_name: 'curd_yogurt_plain', estimated_grams: 100, calories: 61, protein: 3.5, carbohydrates: 4.7, fat: 3.3, fiber: 0.0 },
    ],
  },
  '4': {
    meal_name: 'Banana & Peanuts',
    meal_type: 'Snack',
    items: [
      { food_name: 'banana', canonical_name: 'banana', estimated_grams: 118, calories: 105, protein: 1.3, carbohydrates: 27.1, fat: 0.4, fiber: 3.1 },
      { food_name: 'peanuts', canonical_name: 'peanuts', estimated_grams: 30, calories: 170, protein: 7.8, carbohydrates: 4.8, fat: 14.7, fiber: 2.6 },
    ],
  },
};

const identifyPrompt = `Look at this meal photo. Identify each distinct food item, its meal type, and estimate its portion.
Return ONLY a raw JSON object, no markdown, no explanation, matching this schema exactly:
{
  "meal_name": "string",
  "meal_type": "Breakfast" | "Lunch" | "Dinner" | "Snack",
  "items": [
    { "food_name": "string (generic, e.g. 'roti' not 'homemade whole wheat roti')", "estimated_grams": number }
  ]
}
Use generic, common food names so they can be matched against a nutrition database. Estimate weight in grams for every item, even count-based foods (e.g. 2 rotis ≈ 80g).`;

// ---------------------------------------------------------------------------
// 7. Handler — orchestration only. Every DB/AI call happens through one of
//    the providers/repositories above.
// ---------------------------------------------------------------------------

export default async function (req: Request): Promise<Response> {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Mock-Response, X-Mock-Variant',
  };

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method Not Allowed. Please send a POST request.' }, 405, corsHeaders);
  }

  try {
    // 1. Session validation
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return jsonResponse({ error: 'Missing Authorization header' }, 401, corsHeaders);
    }

    const baseUrl = Deno.env.get('INSFORGE_BASE_URL');
    if (!baseUrl) {
      return jsonResponse({ error: 'INSFORGE_BASE_URL environment variable is not configured.' }, 500, corsHeaders);
    }

    const sessionResponse = await fetch(`${baseUrl}/api/auth/sessions/current`, {
      method: 'GET',
      headers: { 'Authorization': authHeader },
    });

    if (!sessionResponse.ok) {
      const errText = await sessionResponse.text();
      return jsonResponse({ error: `Session validation failed: ${errText}` }, 401, corsHeaders);
    }

    const sessionData = await sessionResponse.json();
    const userId = sessionData.user?.id;
    if (!userId) {
      return jsonResponse({ error: 'User ID not found in session' }, 401, corsHeaders);
    }

    const body = await req.json().catch(() => ({}));
    const { image_path, idempotency_key, model_provider } = body;

    if (!image_path) {
      return jsonResponse({ error: 'Missing required field: image_path' }, 400, corsHeaders);
    }
    if (!idempotency_key) {
      return jsonResponse({ error: 'Missing required field: idempotency_key' }, 400, corsHeaders);
    }

    const mealRepo = createInsForgeMealRepository(baseUrl, authHeader);
    const storage = createInsForgeStorageService(baseUrl, authHeader);

    // 2. Idempotency check
    const existingMeal = await mealRepo.findByIdempotencyKey(idempotency_key);
    if (existingMeal) {
      const foodItems = await mealRepo.getFoodItems(existingMeal.id);
      const imageUrl = await storage.getDownloadUrl(existingMeal.image_path);
      return jsonResponse({ meal: existingMeal, food_items: foodItems, imageUrl, is_duplicate: true }, 200, corsHeaders);
    }

    // 3. Rate limiting. Production defaults to 20 calls per user per rolling
    // 24 hours. Test deployments can set MEAL_ANALYSIS_DAILY_LIMIT=0 to turn
    // the limit off, or use a larger positive number such as 200.
    const dailyAnalysisLimit = getDailyAnalysisLimit(Deno.env.get('MEAL_ANALYSIS_DAILY_LIMIT'));
    if (dailyAnalysisLimit > 0) {
      const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const recentCount = await mealRepo.countRecentByUser(userId, oneDayAgo, dailyAnalysisLimit);
      if (recentCount >= dailyAnalysisLimit) {
        return jsonResponse(
          { error: `Daily limit of ${dailyAnalysisLimit} meal analysis calls reached.` },
          429,
          corsHeaders
        );
      }
    }

    // 4. Signed download URL for the image
    const imageUrl = await storage.getDownloadUrl(image_path);
    if (!imageUrl) {
      return jsonResponse({ error: 'Failed to retrieve image download URL.' }, 400, corsHeaders);
    }

    // ---------- MOCK MODE CHECK ----------
    // Gated by a secret so this can never trigger unless explicitly configured,
    // even if the header is somehow present in a non-testing context.
    const mockHeader = req.headers.get('X-Mock-Response');
    const mockEnabled = Deno.env.get('DEBUG_MOCK_ENABLED') === 'true';
    const isMock = !!mockHeader && mockEnabled;

    const openRouterKey = Deno.env.get('OPENROUTER_API_KEY');
    const geminiKey = Deno.env.get('GEMINI_API_KEY');
    const nvidiaKey = Deno.env.get('NVIDIA_API_KEY');

    let stage1Result: Stage1Response;
    let stage1Provider = '';
    let resolvedItems: ResolvedFoodItem[] = [];
    let cacheHits = 0;
    let cacheMisses = 0;

    if (isMock) {
      // ---------- MOCK PATH: zero AI calls, still exercises the real DB save flow ----------
      const variantKey = req.headers.get('X-Mock-Variant') || '1';
      const variant = mockVariants[variantKey] || mockVariants['1'];
      stage1Result = { meal_name: variant.meal_name, meal_type: variant.meal_type, items: [] };
      stage1Provider = 'mock';
      resolvedItems = variant.items;
      console.log(`analyze-meal: MOCK MODE active, variant ${variantKey}`);
    } else {
      // ---------- STAGE 1: identify items on the plate (accuracy-critical) ----------
      const imageFetcher = createCachedImageFetcher(imageUrl, image_path);

      const allVisionProviders: Record<string, VisionProvider> = {
        gemini: createGeminiVisionProvider(geminiKey, imageFetcher),
        nvidia: createNvidiaVisionProvider(nvidiaKey, imageFetcher),
        openrouter: createOpenRouterVisionProvider(openRouterKey),
      };

      let providersToTry: VisionProvider[];
      if (model_provider === 'nvidia') providersToTry = [allVisionProviders.nvidia];
      else if (model_provider === 'gemini') providersToTry = [allVisionProviders.gemini];
      else if (model_provider === 'openrouter') providersToTry = [allVisionProviders.openrouter];
      else providersToTry = [allVisionProviders.gemini, allVisionProviders.nvidia, allVisionProviders.openrouter];

      let success = false;
      let lastError: any = null;
      let identified: Stage1Response | null = null;

      for (const provider of providersToTry) {
        try {
          console.log(`Stage 1: Attempting ${provider.logLabel}...`);
          const { result, modelUsed } = await provider.identify(imageUrl, identifyPrompt);
          identified = result;
          stage1Provider = modelUsed;
          success = true;
          break;
        } catch (err: any) {
          console.warn(`Stage 1 ${provider.key} identification failed: ${err.message}`);
          lastError = err;
        }
      }

      if (!success || !identified) {
        return jsonResponse(
          { error: `AI identification failed: ${lastError?.message || 'Unknown error'}.`, requires_manual_entry: true, imageUrl },
          200,
          corsHeaders
        );
      }

      if (!identified.items || !Array.isArray(identified.items) || identified.items.length === 0) {
        return jsonResponse({ error: 'No food items identified in the photo.', requires_manual_entry: true, imageUrl }, 200, corsHeaders);
      }

      stage1Result = identified;

      // ---------- STAGE 2: lookup-or-fill nutrition per item ----------
      const nutritionRepo = createInsForgeNutritionRepository(baseUrl, authHeader);
      const textProviders: TextCompletionProvider[] = [
        createGeminiTextProvider(geminiKey),
        createOpenRouterTextProvider(openRouterKey),
      ];

      resolvedItems = await mapWithConcurrency(stage1Result.items, 2, async (item: MealItemInput) => {
        const canonicalName = await resolveCanonicalName(nutritionRepo, item.food_name);
        // Clamp AI-provided grams to a non-negative number before it ever
        // reaches calorie/macro math or the database — previously only `0`
        // and `NaN` were caught, so a negative value from the model would
        // silently corrupt the meal's totals.
        const grams = Math.max(0, Number(item.estimated_grams) || 0);

        let per100g = await nutritionRepo.getByCanonicalName(canonicalName);
        if (per100g) {
          cacheHits++;
        } else {
          per100g = await fillMissingNutrition(canonicalName, textProviders, nutritionRepo);
          cacheMisses++;
        }

        const scale = grams / 100;
        return {
          food_name: item.food_name,
          canonical_name: canonicalName,
          estimated_grams: grams,
          calories: Math.round(per100g.calories_per_100g * scale),
          protein: Math.round(per100g.protein_per_100g * scale * 10) / 10,
          carbohydrates: Math.round(per100g.carbs_per_100g * scale * 10) / 10,
          fat: Math.round(per100g.fat_per_100g * scale * 10) / 10,
          fiber: Math.round(per100g.fiber_per_100g * scale * 10) / 10,
        };
      });

      console.log(`analyze-meal: Stage 1 via ${stage1Provider}, Stage 2 cache hits: ${cacheHits}, misses: ${cacheMisses}`);
    }

    const totals = resolvedItems.reduce(
      (acc, i) => ({
        calories: acc.calories + i.calories,
        protein: acc.protein + i.protein,
        carbohydrates: acc.carbohydrates + i.carbohydrates,
        fat: acc.fat + i.fat,
        fiber: acc.fiber + i.fiber,
      }),
      { calories: 0, protein: 0, carbohydrates: 0, fat: 0, fiber: 0 }
    );

    // 5. Save to database (meals + meal_food_items)
    let newMeal: MealRecord;
    try {
      newMeal = await mealRepo.insert({
        user_id: userId,
        image_path,
        meal_type: stage1Result.meal_type || 'Snack',
        meal_name: stage1Result.meal_name || 'Meal',
        total_calories: totals.calories,
        total_protein: totals.protein,
        total_carbohydrates: totals.carbohydrates,
        total_fat: totals.fat,
        total_fiber: totals.fiber,
        micronutrients: {},
        confidence_score: isMock ? 1.0 : (cacheMisses === 0 ? 1.0 : 0.7),
        idempotency_key: idempotency_key,
      });
    } catch (err: any) {
      if (err instanceof DuplicateMealError) {
        const foodItems = await mealRepo.getFoodItems(err.existingMeal.id);
        return jsonResponse({ meal: err.existingMeal, food_items: foodItems, imageUrl, is_duplicate: true }, 200, corsHeaders);
      }
      return jsonResponse({ error: err.message }, 500, corsHeaders);
    }

    const itemsToInsert = resolvedItems.map((item) => ({
      meal_id: newMeal.id,
      food_name: item.food_name,
      estimated_quantity: `${item.estimated_grams}g`,
      estimated_grams: item.estimated_grams,
      calories: item.calories,
      protein: item.protein,
      carbohydrates: item.carbohydrates,
      fat: item.fat,
      fiber: item.fiber,
    }));

    try {
      await mealRepo.insertItems(itemsToInsert);
    } catch (err: any) {
      await mealRepo.deleteById(newMeal.id);
      return jsonResponse({ error: err.message }, 500, corsHeaders);
    }

    return jsonResponse(
      {
        meal: newMeal,
        food_items: itemsToInsert,
        imageUrl,
        is_duplicate: false,
        stage1_provider: stage1Provider,
        cache_hits: cacheHits,
        cache_misses: cacheMisses,
      },
      200,
      corsHeaders
    );
  } catch (error: any) {
    return jsonResponse({ error: error.message || 'An unexpected error occurred.' }, 500, corsHeaders);
  }
}
