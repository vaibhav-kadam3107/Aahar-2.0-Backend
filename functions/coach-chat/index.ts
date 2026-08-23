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

    const body = await req.json().catch(() => ({}));
    const { message } = body;

    if (!message || message.trim() === '') {
      return new Response(
        JSON.stringify({ error: 'Missing required field: message' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
    if (message.length > 2000) {
      return new Response(
        JSON.stringify({ error: 'Message exceeds maximum length of 2000 characters.' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const fetchMealsRes = await fetch(
      `${baseUrl}/api/database/records/meals?user_id=eq.${userId}&created_at=gte.${sevenDaysAgo}`,
      { method: 'GET', headers: { 'Authorization': authHeader } }
    );

    if (!fetchMealsRes.ok) {
      const errText = await fetchMealsRes.text();
      return new Response(
        JSON.stringify({ error: `Database meals fetch error: ${errText}` }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const pastMeals = await fetchMealsRes.json();

    let totalCals = 0, totalProtein = 0, totalCarbs = 0, totalFat = 0, totalFiber = 0;
    const mealTypes: Record<string, number> = {};

    pastMeals?.forEach((m: any) => {
      totalCals += Number(m.total_calories || 0);
      totalProtein += Number(m.total_protein || 0);
      totalCarbs += Number(m.total_carbohydrates || 0);
      totalFat += Number(m.total_fat || 0);
      totalFiber += Number(m.total_fiber || 0);
      if (m.meal_type) mealTypes[m.meal_type] = (mealTypes[m.meal_type] || 0) + 1;
    });

    const avgCals = pastMeals?.length ? Math.round(totalCals / 7) : 0;
    const avgProtein = pastMeals?.length ? Math.round(totalProtein / 7) : 0;
    const avgCarbs = pastMeals?.length ? Math.round(totalCarbs / 7) : 0;
    const avgFat = pastMeals?.length ? Math.round(totalFat / 7) : 0;
    const avgFiber = pastMeals?.length ? Math.round(totalFiber / 7) : 0;

    let commonType = 'None', maxCount = 0;
    Object.entries(mealTypes).forEach(([type, count]) => {
      if (count > maxCount) { maxCount = count; commonType = type; }
    });

    const summaryContext = `User's last 7 days stats: Avg Daily Calories: ${avgCals} kcal, Avg Daily Protein: ${avgProtein}g, Avg Daily Carbs: ${avgCarbs}g, Avg Daily Fat: ${avgFat}g, Avg Daily Fiber: ${avgFiber}g. Most common meal type: ${commonType}. Total logged meals in last 7 days: ${pastMeals?.length || 0}.`;

    const fetchMessagesRes = await fetch(
      `${baseUrl}/api/database/records/coach_messages?user_id=eq.${userId}&order=created_at.desc&limit=6`,
      { method: 'GET', headers: { 'Authorization': authHeader } }
    );

    if (!fetchMessagesRes.ok) {
      const errText = await fetchMessagesRes.text();
      return new Response(
        JSON.stringify({ error: `Database messages fetch error: ${errText}` }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const recentMessages = await fetchMessagesRes.json();
    const history = recentMessages ? [...recentMessages].reverse() : [];

    const systemInstruction = `You are "Aahar Coach," an empathetic, expert nutrition and fitness coach. Guide the user based on their last 7 days calorie/macro summary and chat history. Keep answers concise, direct, motivational, and actionable (maximum 2-3 paragraphs). Don't give generic medical advice.`;

    // ---------- MOCK MODE CHECK ----------
    const mockHeader = req.headers.get('X-Mock-Response');
    const mockEnabled = Deno.env.get('DEBUG_MOCK_ENABLED') === 'true';
    const isMock = !!mockHeader && mockEnabled;

    const mockReplies: Record<string, string> = {
      '1': "Welcome! I'm glad you're here. Logging your meals consistently is the single biggest lever for hitting your goals — even imperfect logging beats no logging. What are you hoping to work on first: building muscle, losing fat, or just building the habit of tracking?",
      '2': `Based on your recent logs, your protein intake could use a boost — most active people benefit from 1.2–2.0g per kg of bodyweight daily. Try adding a protein source to your next meal, like dal, paneer, eggs, or grilled chicken, to help close that gap.`,
      '3': "Just checking in — how's your energy been today? Consistent meal timing and balanced macros tend to make the biggest difference in how you feel, not just the numbers. Let me know if you'd like help planning your next meal.",
      '4': "Great momentum this week! Small, sustainable choices compound fast — you're doing the right things. Keep logging, stay consistent with protein, and don't stress over any single meal that's off-plan.",
    };

    let assistantText = '';
    let providerUsed = '';

    if (isMock) {
      const variantKey = req.headers.get('X-Mock-Variant') || '1';
      assistantText = mockReplies[variantKey] || mockReplies['1'];
      providerUsed = 'mock';
      console.log(`coach-chat: MOCK MODE active, variant ${variantKey}`);
    } else {
      const fetchWithRetry = async (url: string, options: any, maxRetries = 1) => {
        let delay = 1000;
        for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
          try {
            const res = await fetch(url, options);
            if (res.ok) return res;
            const errText = await res.text();
            throw new Error(`API returned status ${res.status}: ${errText}`);
          } catch (err: any) {
            if (attempt > maxRetries) throw err;
            console.warn(`Attempt ${attempt} failed: ${err.message}. Retrying in ${delay}ms...`);
            await new Promise((resolve) => setTimeout(resolve, delay));
            delay *= 3;
          }
        }
        throw new Error('Max retries reached');
      };

      const openRouterKey = Deno.env.get('OPENROUTER_API_KEY');
      const geminiKey = Deno.env.get('GEMINI_API_KEY');

      // Tier 1: OpenRouter free models (accuracy-tolerant use case, cost-optimize here)
      if (openRouterKey) {
        try {
          const openRouterMessages = [
            { role: 'system', content: `${systemInstruction}\n\nUser Macro Summary:\n${summaryContext}` },
            ...history.map((m: any) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })),
            { role: 'user', content: message },
          ];

          const orResponse = await fetchWithRetry(
            'https://openrouter.ai/api/v1/chat/completions',
            {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${openRouterKey}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                models: ['meta-llama/llama-3.3-70b-instruct:free', 'nvidia/nemotron-3-ultra:free'],
                max_tokens: 800,
                messages: openRouterMessages,
              }),
              signal: AbortSignal.timeout(27000),
            },
            1
          );

          const orData = await orResponse.json();
          const orText = orData.choices?.[0]?.message?.content;
          if (!orText) throw new Error(`OpenRouter returned empty response: ${JSON.stringify(orData)}`);

          assistantText = orText;
          providerUsed = orData.model ? `openrouter:${orData.model}` : 'openrouter';
          console.log(`coach-chat served by ${providerUsed}`);
        } catch (orErr: any) {
          console.warn(`OpenRouter path failed, falling back to Gemini: ${orErr.message}`);
        }
      } else {
        console.warn('OPENROUTER_API_KEY not configured, going straight to Gemini.');
      }

      // Tier 2: Gemini fallback
      if (!assistantText) {
        if (!geminiKey) {
          return new Response(
            JSON.stringify({ error: 'Both OpenRouter and Gemini are unavailable: GEMINI_API_KEY secret is not configured.' }),
            { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        try {
          const contents = [
            { role: 'user', parts: [{ text: `System instruction context:\n${systemInstruction}\n\nUser Macro Summary:\n${summaryContext}` }] },
            ...history.map((m: any) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
            { role: 'user', parts: [{ text: message }] },
          ];

          const geminiResponse = await fetchWithRetry(
            `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent?key=${geminiKey}`,
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents }) },
            1
          );

          const responseData = await geminiResponse.json();
          const text = responseData.candidates?.[0]?.content?.parts?.[0]?.text;
          if (!text) throw new Error(`Gemini returned empty response: ${JSON.stringify(responseData)}`);

          assistantText = text;
          providerUsed = 'gemini-3.6-flash (fallback)';
          console.log('coach-chat served by Gemini fallback');
        } catch (geminiErr: any) {
          return new Response(
            JSON.stringify({ error: `Both OpenRouter and Gemini failed. Last error: ${geminiErr.message}` }),
            { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }
      }
    }

    await fetch(`${baseUrl}/api/database/records/coach_messages`, {
      method: 'POST',
      headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify([{ user_id: userId, role: 'user', content: message }]),
    });

    const insertReplyRes = await fetch(`${baseUrl}/api/database/records/coach_messages`, {
      method: 'POST',
      headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify([{ user_id: userId, role: 'assistant', content: assistantText }]),
    });

    if (!insertReplyRes.ok) {
      const errText = await insertReplyRes.text();
      return new Response(
        JSON.stringify({ error: `Failed to save reply message: ${errText}` }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({ text: assistantText, provider_used: providerUsed }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error: any) {
    return new Response(
      JSON.stringify({ error: error.message || 'An unexpected error occurred.' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
}