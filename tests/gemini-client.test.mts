const realFetch = globalThis.fetch;
globalThis.fetch = ((url: any, init?: any) => realFetch(String(url).startsWith('/') ? 'http://localhost:' + (process.env.PORT || '3123') + url : url, init)) as any;
const { getAI, withStreamTimeout, generateImage, fetchLiveContext, calculateQueryCost, withRetry } = await import('../src/lib/gemini.ts');
const { migrateModelId } = await import('../src/models.ts');
const { getServedModels } = await import('../src/lib/modelUsage.ts');
let ok = true; const check = (name: string, cond: boolean, extra: any = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name, extra); if (!cond) ok = false; };

// 1. generate with legacy ID + temperature (should map + strip)
const r = await getAI().models.generateContent({ model: 'gemini-3.1-pro-preview', contents: 'hi', config: { temperature: 0.1, responseMimeType: 'application/json' } });
check('generate text', r.text === 'hello from gemini-4-hydrogen', r.text);
check('generate candidates grounding', !!r.candidates?.[0]?.groundingMetadata);

// 2. streaming: text, usage, grounding passthrough
let text = ''; let usage: any; let grounding: any;
for await (const c of withStreamTimeout(await getAI().models.generateContentStream({ model: 'gemini-4-hydrogen', contents: 'x', config: { tools: [{ googleSearch: {} }] } }))) {
  if (c.text) text += c.text; if (c.usageMetadata) usage = c.usageMetadata; if (c.candidates?.[0]?.groundingMetadata) grounding = c.candidates[0].groundingMetadata;
}
check('stream text', text === 'chunk1 chunk2', text);
check('stream usage', usage?.promptTokenCount === 10);
check('models that answered: recorded per call, Deep and Balanced by name', JSON.stringify(getServedModels()) === JSON.stringify([
  { requested: 'Gemini 4 Hydrogen (Deep Reasoning)', served: 'Gemini 4 Hydrogen (Deep Reasoning)', calls: 1 },
  { requested: 'Gemini 4 Hydrogen (Balanced)', served: 'Gemini 4 Hydrogen (Balanced)', calls: 1 },
]), getServedModels());
check('stream grounding passthrough', grounding?.groundingChunks?.[0]?.web?.uri === 'https://src.test');

// 3. slow first token (12s) with 11s per-chunk client timeout: keepalive must keep it alive
let slowText = ''; let keepalives = 0; const t0 = Date.now();
for await (const c of withStreamTimeout(await getAI().models.generateContentStream({ model: 'gemini-4-hydrogen-xhigh', contents: 'SLOW' }), 11000)) {
  if (c.text) slowText += c.text; else keepalives++;
}
check('slow stream survives via keepalive', slowText === 'chunk1 chunk2', { keepalives, ms: Date.now() - t0 });

// 4. image: primary 403 -> fallback
const img = await generateImage('poster');
check('image fallback', img === 'data:image/png;base64,AAAA', img);

// 5. live context, count tokens
check('live context', (await fetchLiveContext('news')) === 'hello from gemini-4-hydrogen');
check('count tokens', (await calculateQueryCost('gemini-4-hydrogen-xhigh', { contents: 'abc', config: { systemInstruction: 's' } })) === 42);

// 6. error propagation (missing model -> 400)
try { await getAI().models.generateContent({ model: '', contents: 'x' } as any); check('400 error thrown', false); }
catch (e: any) { check('400 error thrown', e.status === 400 && /Missing required/.test(e.message), e.message); }

// 7. migrations
check('migrate', migrateModelId('gemini-3.1-flash-lite-preview') === 'gemini-3.1-flash-lite' && migrateModelId('gemini-3-flash-preview') === 'gemini-4-hydrogen' && migrateModelId('models/gemini-3-pro-preview') === 'gemini-4-hydrogen' && migrateModelId('gemini-4-hydrogen-xhigh') === 'gemini-4-hydrogen-xhigh');
process.exit(ok ? 0 : 1);
