// Browser-side AI client. In the Gemini build every call is proxied through
// server.ts (/api/gemini/*), so the API key stays on the server and the
// @google/genai SDK is not bundled. In the Claude artifact build the same calls
// go to Claude through the artifact runtime (see claudeProvider.ts).

import { IS_CLAUDE_ARTIFACT, AI_FEATURES } from './platform';
import { claudeGenerateContent, claudeGenerateContentStream } from './claudeProvider';
import { webSearch } from './webSearch';
import { recordServedModel } from './modelUsage';
import { MODELS, migrateModelId, resolveModelRequest } from '../models';

// Mirror of the SDK's schema Type enum (string values are what the API expects).
export enum Type {
  TYPE_UNSPECIFIED = "TYPE_UNSPECIFIED",
  STRING = "STRING",
  NUMBER = "NUMBER",
  INTEGER = "INTEGER",
  BOOLEAN = "BOOLEAN",
  ARRAY = "ARRAY",
  OBJECT = "OBJECT",
  NULL = "NULL",
}

export interface GeminiPayload {
  model: string;
  contents: any;
  config?: any;
}

export interface UsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
}

export interface GeminiGenerateResponse {
  text: string;
  modelVersion?: string;
  candidates?: any[];
  usageMetadata?: UsageMetadata | null;
}

export interface GeminiStreamChunk {
  text?: string;
  modelVersion?: string;
  candidates?: any[];
  usageMetadata?: UsageMetadata | null;
}

class GeminiProxyError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function postJSON(url: string, body: unknown): Promise<Response> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let errMsg = `Gemini request failed with status ${res.status}`;
    try {
      const errData = await res.json();
      if (errData?.error) errMsg = errData.error;
    } catch {
      // non-JSON error body
    }
    throw new GeminiProxyError(errMsg, res.status);
  }
  return res;
}

/** Record which model answered a call, by display name (see modelUsage.ts). */
function noteServed(requestedId: string, modelVersion: string | undefined) {
  if (!modelVersion) return;
  const id = migrateModelId(requestedId) as string;
  const requested = MODELS.find(m => m.id === id)?.name ?? id;
  const served = modelVersion.replace(/^models\//, '').startsWith(resolveModelRequest(id).model)
    ? requested
    : (MODELS.find(m => m.id === modelVersion)?.name ?? modelVersion);
  recordServedModel(requested, served);
}

async function generateContent(payload: GeminiPayload): Promise<GeminiGenerateResponse> {
  const res = await postJSON('/api/gemini/generate', payload);
  const data: GeminiGenerateResponse = await res.json();
  noteServed(payload.model, data.modelVersion);
  return data;
}

function parseSSEData(line: string): GeminiStreamChunk | 'done' | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return null;
  const dataStr = trimmed.slice(5).trim();
  if (!dataStr) return null;
  if (dataStr === '[DONE]') return 'done';
  let parsed: any;
  try {
    parsed = JSON.parse(dataStr);
  } catch {
    return null;
  }
  if (parsed?.error) {
    throw new GeminiProxyError(parsed.error, parsed.status || 500);
  }
  // Keepalives become empty chunks so withStreamTimeout resets while the model thinks.
  if (parsed?.keepalive) return { text: '' };
  return parsed;
}

async function generateContentStream(payload: GeminiPayload): Promise<AsyncGenerator<GeminiStreamChunk>> {
  const res = await postJSON('/api/gemini/stream', payload);
  if (!res.body) {
    throw new Error('Response stream has no body');
  }
  const body = res.body;

  async function* streamGenerator(): AsyncGenerator<GeminiStreamChunk> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const chunk = parseSSEData(line);
          if (chunk === 'done') return;
          if (chunk?.modelVersion) noteServed(payload.model, chunk.modelVersion);
          if (chunk) yield chunk;
        }
      }
      const tail = parseSSEData(buffer);
      if (tail && tail !== 'done') yield tail;
    } finally {
      reader.releaseLock();
    }
  }

  return streamGenerator();
}

export const getAI = () => ({
  models: IS_CLAUDE_ARTIFACT
    ? { generateContent: claudeGenerateContent, generateContentStream: claudeGenerateContentStream }
    : { generateContent, generateContentStream },
});

export async function generateImage(prompt: string): Promise<string> {
  if (!AI_FEATURES.imageGeneration) {
    throw new Error('Image generation is not available in this build.');
  }
  const res = await postJSON('/api/gemini/image', { prompt });
  const data = await res.json();
  return data.imageUrl || '';
}

// The server already retries 429/503 with backoff; this covers transient
// network failures between the browser and the server.
export async function withRetry<T>(fn: () => Promise<T>, retries = 1, delay = 1000): Promise<T> {
  try {
    return await fn();
  } catch (error: any) {
    const isQuotaError = error?.message?.includes('429') || error?.message?.includes('RESOURCE_EXHAUSTED') || error?.status === 429;
    const isNetworkError = error instanceof TypeError;
    if ((isQuotaError || isNetworkError) && retries > 0) {
      await new Promise(resolve => setTimeout(resolve, delay));
      return withRetry(fn, retries - 1, delay * 2);
    }
    throw error;
  }
}

export async function* withStreamTimeout<T>(
  asyncIterable: AsyncIterable<T>,
  timeoutMs: number = 60000
): AsyncIterable<T> {
  const iterator = asyncIterable[Symbol.asyncIterator]();

  while (true) {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(new Error(`Stream chunk timeout after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    try {
      const result = await Promise.race([
        iterator.next(),
        timeoutPromise
      ]);

      if (timeoutId) clearTimeout(timeoutId);

      if (result.done) break;
      yield result.value;
    } catch (e) {
      if (timeoutId) clearTimeout(timeoutId);
      throw e;
    }
  }
}

export async function calculateQueryCost(model: string, payload: any): Promise<number> {
  if (IS_CLAUDE_ARTIFACT) {
    return Math.ceil(JSON.stringify(payload?.contents ?? '').length / 4);
  }
  try {
    const res = await postJSON('/api/gemini/count-tokens', { model, contents: payload?.contents });
    const data = await res.json();
    return data.totalTokens || 0;
  } catch (error) {
    console.error("Error calculating token count:", error);
    return 0;
  }
}

export async function fetchLiveContext(userPrompt: string): Promise<string> {
  if (!AI_FEATURES.webSearch) return "";
  if (IS_CLAUDE_ARTIFACT) {
    // Claude build: live results from the viewer's Exa connector.
    const r = await webSearch(userPrompt, 8, undefined,
      'Rank the most recent reporting and primary sources first (the last few weeks where they exist); exclude undated evergreen explainers. Pull what changed, the dates, the figures and who said them.');
    if (!r) return "";
    const today = new Date().toISOString().slice(0, 10);
    return `Live web search results retrieved ${today} for "${r.query}":\n${r.text}`;
  }
  try {
    const res = await postJSON('/api/gemini/live-context', { userPrompt });
    const data = await res.json();
    return data.text || "";
  } catch (error) {
    console.error("Error fetching live context:", error);
    return ""; // Return empty string on failure so the app continues without it
  }
}
