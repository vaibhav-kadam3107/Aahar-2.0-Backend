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
    return new Response(
      JSON.stringify({ error: 'Method Not Allowed. Please send a POST request.' }),
      { status: 405, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  try {
    // 1. Session Validation
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: 'Missing Authorization header' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const baseUrl = Deno.env.get('INSFORGE_BASE_URL');
    if (!baseUrl) {
      return new Response(
        JSON.stringify({ error: 'INSFORGE_BASE_URL environment variable is not configured.' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const sessionResponse = await fetch(`${baseUrl}/api/auth/sessions/current`, {
      method: 'GET',
      headers: { 'Authorization': authHeader },
    });

    if (!sessionResponse.ok) {
      const errText = await sessionResponse.text();
      return new Response(
        JSON.stringify({ error: `Session validation failed: ${errText}` }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const sessionData = await sessionResponse.json();
    const userId = sessionData.user?.id;
    if (!userId) {
      return new Response(
        JSON.stringify({ error: 'User ID not found in session' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Parse request body
    const body = await req.json().catch(() => ({}));
    const { image_path, idempotency_key, model_provider } = body;

    if (!image_path) {
      return new Response(
        JSON.stringify({ error: 'Missing required field: image_path' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
    if (!idempotency_key) {
      return new Response(
        JSON.stringify({ error: 'Missing required field: idempotency_key' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const getDownloadUrl = async (path: string): Promise<string> => {
      const downloadStrategyResponse = await fetch(
        `${baseUrl}/api/storage/buckets/meals/download-strategy/objects/${path}`,
        { method: 'GET', headers: { 'Authorization': authHeader } }
      );
      if (downloadStrategyResponse.ok) {
        const strategyData = await downloadStrategyResponse.json();
        let imageUrl = strategyData.url;
        if (strategyData.method === 'direct' && imageUrl.startsWith('/')) {
          imageUrl = `${baseUrl}${imageUrl}`;
        }
        return imageUrl;
      }
      return '';
    };

    // 2. IDEMPOTENCY CHECK
    const fetchMealRes = await fetch(
      `${baseUrl}/api/database/records/meals?idempotency_key=eq.${idempotency_key}`,
      { method: 'GET', headers: { 'Authorization': authHeader } }
    );

    if (!fetchMealRes.ok) {
      const errText = await fetchMealRes.text();
      return new Response(
        JSON.stringify({ error: `Database fetch error: ${errText}` }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const existingMeals = await fetchMealRes.json();

    if (existingMeals && existingMeals.length > 0) {
      const fetchItemsRes = await fetch(
        `${baseUrl}/api/database/records/meal_food_items?meal_id=eq.${existingMeals[0].id}`,
        { method: 'GET', headers: { 'Authorization': authHeader } }
      );
      const foodItems = fetchItemsRes.ok ? await fetchItemsRes.json() : [];
      const imageUrl = await getDownloadUrl(existingMeals[0].image_path);

      return new Response(
        JSON.stringify({ meal: existingMeals[0], food_items: foodItems, imageUrl, is_duplicate: true }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 3. RATE LIMITING CHECK (max 20 calls per user per 24 hours)
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const fetchRecentRes = await fetch(
      `${baseUrl}/api/database/records/meals?user_id=eq.${userId}&created_at=gte.${oneDayAgo}&select=id&limit=20`,
      { method: 'GET', headers: { 'Authorization': authHeader } }
    );

    if (!fetchRecentRes.ok) {
      const errText = await fetchRecentRes.text();
      return new Response(
        JSON.stringify({ error: `Rate check fetch error: ${errText}` }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const recentMeals = await fetchRecentRes.json();
    if (recentMeals && recentMeals.length >= 20) {
      return new Response(
        JSON.stringify({ error: 'Daily limit of 20 meal analysis calls reached.' }),
        { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // 4. GET SIGNED DOWNLOAD URL FOR THE IMAGE
    const imageUrl = await getDownloadUrl(image_path);
    if (!imageUrl) {
      return new Response(
        JSON.stringify({ error: 'Failed to retrieve image download URL.' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // ---------- MOCK MODE CHECK ----------
    // Gated by a secret so this can never trigger unless explicitly configured,
    // even if the header is somehow present in a non-testing context.
    const mockHeader = req.headers.get('X-Mock-Response');
    const mockEnabled = Deno.env.get('DEBUG_MOCK_ENABLED') === 'true';
    const isMock = !!mockHeader && mockEnabled;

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

    // ---------- shared helpers ----------

    // Runs `fn` over `items` with at most `limit` in flight at once. Used to cap how many
    // parallel DB round-trips a single request can open against InsForge's connection pool —
    // stage 2 nutrition lookups were previously fired via Promise.all with no bound, so a
    // 6-item meal could open ~6 concurrent DB call chains from one request alone.
    const mapWithConcurrency = async <T, R>(
      items: T[],
      limit: number,
      fn: (item: T, index: number) => Promise<R>
    ): Promise<R[]> => {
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
    };

    const fetchWithRetry = async (url: string, options: any, maxRetries = 1) => {
      let delay = 1000;
      for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
        try {
          const res = await fetch(url, options);
          if (res.ok) return res;
          const errText = await res.text();
          if (res.status === 429 || res.status === 400 || res.status === 403) {
            throw new Error(`FAST_FAIL: API returned status ${res.status}: ${errText}`);
          }
          throw new Error(`API returned status ${res.status}: ${errText}`);
        } catch (err: any) {
          if (attempt > maxRetries || err.message.startsWith('FAST_FAIL')) throw err;
          console.warn(`Attempt ${attempt} failed: ${err.message}. Retrying in ${delay}ms...`);
          await new Promise((resolve) => setTimeout(resolve, delay));
          delay *= 3;
        }
      }
      throw new Error('Max retries reached');
    };

    const findEndOfJsonObject = (str: string, startIndex: number): number => {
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
    };

    const extractJson = (raw: string): any => {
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
    };

    const openRouterKey = Deno.env.get('OPENROUTER_API_KEY');
    const geminiKey = Deno.env.get('GEMINI_API_KEY');
    const nvidiaKey = Deno.env.get('NVIDIA_API_KEY');

    const callOpenRouter = async (models: string[], messages: any[], maxTokens: number) => {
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
    };

    const uint8ToBase64 = (arr: Uint8Array): string => {
      let binary = '';
      const len = arr.byteLength;
      const chunk = 8192;
      for (let i = 0; i < len; i += chunk) {
        binary += String.fromCharCode.apply(null, arr.subarray(i, i + chunk) as any);
      }
      return btoa(binary);
    };

    let cachedBase64Image = '';
    const getBase64Image = async (): Promise<string> => {
      if (cachedBase64Image) return cachedBase64Image;
      const imgRes = await fetch(imageUrl);
      if (!imgRes.ok) throw new Error(`Failed to fetch image from storage: ${imgRes.statusText}`);
      const arrayBuffer = await imgRes.arrayBuffer();
      cachedBase64Image = uint8ToBase64(new Uint8Array(arrayBuffer));
      return cachedBase64Image;
    };

    const callGeminiVision = async (prompt: string) => {
      if (!geminiKey) throw new Error('GEMINI_API_KEY not configured');
      const base64Data = await getBase64Image();
      const mimeType = image_path.endsWith('.png') ? 'image/png' : 'image/jpeg';

      const payload = {
        contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType, data: base64Data } }] }],
      };
      const res = await fetchWithRetry(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent?key=${geminiKey}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(27000) },
        1
      );
      const data = await res.json();
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) throw new Error(`Gemini returned empty response: ${JSON.stringify(data)}`);
      return { text, modelUsed: 'gemini-3.6-flash' };
    };

    const callGeminiText = async (prompt: string) => {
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
    };

    const callNvidiaVision = async (prompt: string) => {
      if (!nvidiaKey) throw new Error('NVIDIA_API_KEY not configured');
      const base64Data = await getBase64Image();
      const mimeType = image_path.endsWith('.png') ? 'image/png' : 'image/jpeg';
      const dataUrl = `data:${mimeType};base64,${base64Data}`;

      const payload = {
        model: 'meta/llama-3.2-11b-vision-instruct',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: dataUrl } }
            ]
          }
        ],
        max_tokens: 1200,
        temperature: 0.2
      };

      const res = await fetchWithRetry(
        'https://integrate.api.nvidia.com/v1/chat/completions',
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${nvidiaKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(27000)
        },
        1
      );
      const data = await res.json();
      const text = data.choices?.[0]?.message?.content;
      if (!text) throw new Error(`NVIDIA NIM returned empty response: ${JSON.stringify(data)}`);
      return { text, modelUsed: 'nvidia/meta/llama-3.2-11b-vision-instruct' };
    };

    let stage1Result: any = null;
    let stage1Provider = '';
    let resolvedItems: any[] = [];
    let cacheHits = 0;
    let cacheMisses = 0;

    if (isMock) {
      // ---------- MOCK PATH: zero AI calls, still exercises the real DB save flow ----------
      const variantKey = req.headers.get('X-Mock-Variant') || '1';
      const variant = mockVariants[variantKey] || mockVariants['1'];
      stage1Result = { meal_name: variant.meal_name, meal_type: variant.meal_type };
      stage1Provider = 'mock';
      resolvedItems = variant.items;
      console.log(`analyze-meal: MOCK MODE active, variant ${variantKey}`);
    } else {
      // ---------- STAGE 1: identify items on the plate (accuracy-critical) ----------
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

      const providersToTry = [];
      if (model_provider === 'nvidia') {
        providersToTry.push('nvidia');
      } else if (model_provider === 'gemini') {
        providersToTry.push('gemini');
      } else if (model_provider === 'openrouter') {
        providersToTry.push('openrouter');
      } else {
        providersToTry.push('gemini', 'nvidia', 'openrouter');
      }

      let success = false;
      let lastError = null;

      for (const provider of providersToTry) {
        try {
          if (provider === 'nvidia') {
            console.log('Stage 1: Attempting NVIDIA NIM Vision (Llama 3.2 11B)...');
            const { text, modelUsed } = await callNvidiaVision(identifyPrompt);
            stage1Result = extractJson(text);
            stage1Provider = modelUsed;
            success = true;
            break;
          } else if (provider === 'gemini') {
            console.log('Stage 1: Attempting Gemini Vision (Gemini 3.6 Flash)...');
            const { text, modelUsed } = await callGeminiVision(identifyPrompt);
            stage1Result = extractJson(text);
            stage1Provider = modelUsed;
            success = true;
            break;
          } else if (provider === 'openrouter') {
            console.log('Stage 1: Attempting OpenRouter Vision...');
            const { text, modelUsed } = await callOpenRouter(
              ['nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', 'nvidia/nemotron-nano-12b-v2-vl:free'],
              [{ role: 'user', content: [{ type: 'text', text: identifyPrompt }, { type: 'image_url', image_url: { url: imageUrl } }] }],
              1200
            );
            stage1Result = extractJson(text);
            stage1Provider = modelUsed;
            success = true;
            break;
          }
        } catch (err: any) {
          console.warn(`Stage 1 ${provider} identification failed: ${err.message}`);
          lastError = err;
        }
      }

      if (!success) {
        return new Response(
          JSON.stringify({ error: `AI identification failed: ${lastError?.message || 'Unknown error'}.`, requires_manual_entry: true, imageUrl }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      if (!stage1Result?.items || !Array.isArray(stage1Result.items) || stage1Result.items.length === 0) {
        return new Response(
          JSON.stringify({ error: 'No food items identified in the photo.', requires_manual_entry: true, imageUrl }),
          { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // ---------- normalize + STAGE 2: lookup-or-fill nutrition per item ----------
      const normalize = (name: string) => name.trim().toLowerCase().replace(/\s+/g, '_');

      const lookupCanonical = async (rawName: string): Promise<string> => {
        const normalized = normalize(rawName);
        const directRes = await fetch(
          `${baseUrl}/api/database/records/food_nutrition_reference?canonical_name=eq.${normalized}&select=canonical_name`,
          { method: 'GET', headers: { 'Authorization': authHeader } }
        );
        if (directRes.ok) {
          const direct = await directRes.json();
          if (direct && direct.length > 0) return normalized;
        }
        const synRes = await fetch(
          `${baseUrl}/api/database/records/food_name_synonyms?synonym=eq.${normalized}&select=canonical_name`,
          { method: 'GET', headers: { 'Authorization': authHeader } }
        );
        if (synRes.ok) {
          const syn = await synRes.json();
          if (syn && syn.length > 0) return syn[0].canonical_name;
        }
        return normalized;
      };

      const nutritionLookupPrompt = (foodName: string) =>
        `You are a database feeder. Provide standard nutrition values per 100g for the food: "${foodName}".
Return ONLY a raw minified JSON object matching the schema exactly. Do NOT write any introduction, description, reasoning, thoughts, markdown code blocks, or conversational text. Output must start with { and end with }.
Schema:
{"calories_per_100g":number,"protein_per_100g":number,"carbs_per_100g":number,"fat_per_100g":number,"fiber_per_100g":number}`;

      // FIX 3: the double-failure fallback is now used ONLY in-memory for this response.
      // It is never written to the database, so a temporary outage can never
      // permanently poison a food's cached nutrition value.
      const fillMissingNutrition = async (canonicalName: string): Promise<any> => {
        let text = '';
        let providerUsed = '';
        try {
          const result = await callGeminiText(nutritionLookupPrompt(canonicalName));
          text = result.text;
          providerUsed = result.modelUsed;
        } catch (geminiErr: any) {
          console.warn(`Gemini text lookup failed for ${canonicalName}, trying OpenRouter: ${geminiErr.message}`);
          try {
            const result = await callOpenRouter(
              ['google/gemma-4-26b-a4b-it:free', 'nvidia/nemotron-3-ultra-550b-a55b:free'],
              [{ role: 'user', content: nutritionLookupPrompt(canonicalName) }],
              800
            );
            text = result.text;
            providerUsed = result.modelUsed;
          } catch (orErr: any) {
            console.warn(`Both Gemini and OpenRouter text lookup failed for ${canonicalName}. Using in-memory-only fallback (NOT cached).`);
            return {
              calories_per_100g: 100,
              protein_per_100g: 3.0,
              carbs_per_100g: 15.0,
              fat_per_100g: 2.0,
              fiber_per_100g: 1.0,
            };
          }
        }
        const parsed = extractJson(text);

        // FIX 2: check the cache-write response so a failure (e.g. an RLS denial)
        // is visible in logs instead of silently looking like it worked.
        const cacheWriteRes = await fetch(`${baseUrl}/api/database/records/food_nutrition_reference`, {
          method: 'POST',
          headers: { 'Authorization': authHeader, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
          body: JSON.stringify([{
            canonical_name: canonicalName,
            calories_per_100g: parsed.calories_per_100g,
            protein_per_100g: parsed.protein_per_100g,
            carbs_per_100g: parsed.carbs_per_100g,
            fat_per_100g: parsed.fat_per_100g,
            fiber_per_100g: parsed.fiber_per_100g,
            source: 'ai_filled',
            confidence: 'approximate',
          }]),
        });
        if (!cacheWriteRes.ok) {
          const errText = await cacheWriteRes.text();
          console.error(`Cache write FAILED for "${canonicalName}": ${errText} — check RLS policy on food_nutrition_reference.`);
        } else {
          console.log(`Filled and cached nutrition for "${canonicalName}" via ${providerUsed}`);
        }
        return parsed;
      };

      resolvedItems = await mapWithConcurrency(stage1Result.items, 2, async (item: any) => {
          const canonicalName = await lookupCanonical(item.food_name);
          const grams = Number(item.estimated_grams) || 0;

          const refRes = await fetch(
            `${baseUrl}/api/database/records/food_nutrition_reference?canonical_name=eq.${canonicalName}`,
            { method: 'GET', headers: { 'Authorization': authHeader } }
          );
          const refData = refRes.ok ? await refRes.json() : [];

          let per100g;
          if (refData && refData.length > 0) {
            per100g = refData[0];
            cacheHits++;
          } else {
            per100g = await fillMissingNutrition(canonicalName);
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

    // 5. SAVE TO DATABASE (meals + meal_food_items)
    const insertMealRes = await fetch(`${baseUrl}/api/database/records/meals`, {
      method: 'POST',
      headers: { 'Authorization': authHeader, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
      body: JSON.stringify([{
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
      }]),
    });

    if (!insertMealRes.ok) {
      const errText = await insertMealRes.text();
      return new Response(
        JSON.stringify({ error: `Failed to save meal record: ${errText}` }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const newMeals = await insertMealRes.json();
    if (!newMeals || newMeals.length === 0) {
      return new Response(
        JSON.stringify({ error: 'Database insert returned empty array for meal.' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const mealId = newMeals[0].id;
    const itemsToInsert = resolvedItems.map((item) => ({
      meal_id: mealId,
      food_name: item.food_name,
      estimated_quantity: `${item.estimated_grams}g`,
      estimated_grams: item.estimated_grams,
      calories: item.calories,
      protein: item.protein,
      carbohydrates: item.carbohydrates,
      fat: item.fat,
      fiber: item.fiber,
    }));

    const insertItemsRes = await fetch(`${baseUrl}/api/database/records/meal_food_items`, {
      method: 'POST',
      headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify(itemsToInsert),
    });

    if (!insertItemsRes.ok) {
      await fetch(`${baseUrl}/api/database/records/meals?id=eq.${mealId}`, {
        method: 'DELETE',
        headers: { 'Authorization': authHeader },
      });
      const errText = await insertItemsRes.text();
      return new Response(
        JSON.stringify({ error: `Failed to save meal food items: ${errText}` }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({
        meal: newMeals[0],
        food_items: itemsToInsert,
        imageUrl,
        is_duplicate: false,
        stage1_provider: stage1Provider,
        cache_hits: cacheHits,
        cache_misses: cacheMisses,
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error: any) {
    return new Response(
      JSON.stringify({ error: error.message || 'An unexpected error occurred.' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
}