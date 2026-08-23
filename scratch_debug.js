const BASE_URL = 'https://mftef5a5.ap-southeast.insforge.app';
const FUNCTION_URL = 'https://mftef5a5.function2.insforge.app';
const ANON_KEY = 'anon_f6b86900881e3855148f5ba10acfba234953fe35250c474171b178293d12f579';

async function registerAndGetToken() {
  const rand = Math.floor(Math.random() * 9000000) + 1000000;
  const email = `anon_${rand}@aahar.com`;
  const password = `AaharPass${rand}!`;

  const res = await fetch(`${BASE_URL}/api/auth/users`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${ANON_KEY}`
    },
    body: JSON.stringify({ email, password })
  });

  if (!res.ok) {
    const err = await res.json();
    throw new Error(err.message || 'Registration failed');
  }

  const data = await res.json();
  return data.accessToken;
}

async function invokeAnalyzeMeal(token, idempotencyKey) {
  const res = await fetch(`${FUNCTION_URL}/analyze-meal`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      image_path: 'verify-salad-meal.png',
      idempotency_key: idempotencyKey
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`analyze-meal failed (${res.status}): ${errText}`);
  }

  return await res.json();
}

async function run() {
  try {
    console.log('Registering a fresh anonymous user to ensure clean session state...');
    const token = await registerAndGetToken();
    console.log('User registered successfully.');

    console.log('\n--- FIRST INVOCATION ---');
    const key1 = `verify-run-1-${Date.now()}`;
    const result1 = await invokeAnalyzeMeal(token, key1);
    console.log('First Run Result Payload:');
    console.log(JSON.stringify(result1, null, 2));

  } catch (err) {
    console.error('Error during verification:', err.message);
  }
}

run();
