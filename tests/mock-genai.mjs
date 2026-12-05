// Preload: replace SDK network calls with mocks and log each request.
import { Models, GenerateContentResponse } from '@google/genai';
import fs from 'fs';
const LOG = process.env.MOCK_LOG;
const log = (o) => fs.appendFileSync(LOG, JSON.stringify(o) + '\n');
const mk = (o) => Object.assign(new GenerateContentResponse(), o);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

Models.prototype.generateContentInternal = async function (params) {
  log({ fn: 'generate', model: params.model, config: params.config ?? null });
  if (params.model === 'gemini-nano-banana-2.1') throw Object.assign(new Error('403 PERMISSION_DENIED paid tier'), { status: 403 });
  if (params.model.includes('image')) {
    return mk({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }] } }] });
  }
  return mk({ candidates: [{ content: { parts: [{ text: 'hello from ' + params.model }] }, groundingMetadata: { groundingChunks: [{ web: { uri: 'https://x.test', title: 'X' } }] } }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4 } });
};
Models.prototype.generateContentStreamInternal = async function (params) {
  log({ fn: 'stream', model: params.model, config: params.config ?? null });
  const slow = JSON.stringify(params.contents).includes('SLOW');
  return (async function* () {
    if (slow) await sleep(12000); // longer than the 10s heartbeat
    yield mk({ candidates: [{ content: { parts: [{ text: 'chunk1 ' }] } }] });
    yield mk({ candidates: [{ content: { parts: [{ text: 'chunk2' }] }, groundingMetadata: { groundingChunks: [{ web: { uri: 'https://src.test', title: 'Src' } }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 } });
  })();
};
Models.prototype.countTokens = async function (params) {
  log({ fn: 'count', model: params.model, config: params.config ?? null });
  return { totalTokens: 42 };
};
