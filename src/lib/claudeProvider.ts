// Claude backend for the artifact build. Implements the same generateContent /
// generateContentStream surface as the Gemini proxy client, translating the
// Gemini-shaped payloads the app builds into calls to the claude.ai artifact
// runtime's `sample` capability (which runs on the viewer's own Claude account).

import { migrateModelId, MODEL_IDS } from '../models';
import { useCapability } from './platform';
import type { GeminiPayload, GeminiGenerateResponse, GeminiStreamChunk } from './gemini';

type Turn = { role: 'user' | 'assistant'; content: string };
type SampleFn = ((input: string | Turn[], opts?: any) => Promise<{ text: string; truncated: boolean }>) & {
  limits?: () => Promise<{ images?: { maxCount: number; mediaTypes: string[] } }>;
};

const KEEPALIVE_MS = 10000;

async function getSample(): Promise<SampleFn> {
  const sample = await useCapability<SampleFn>('sample');
  if (!sample) {
    throw new ClaudeError('Claude is not available in this view. Open Nodus on claude.ai while signed in.', 'unavailable');
  }
  return sample;
}

export class ClaudeError extends Error {
  code: string;
  partialText?: string;
  constructor(message: string, code: string, partialText?: string) {
    super(message);
    this.code = code;
    this.partialText = partialText;
  }
}

const ERROR_COPY: Record<string, string> = {
  not_granted: 'Claude access was not allowed for this artifact.',
  sampling_disabled: 'Claude is not available for this account.',
  rate_limited: 'Claude usage limit reached for now. Try again in a little while.',
  session_expired: 'Your Claude session expired. Sign in again.',
  refused: 'Claude declined this request.',
  empty_completion: 'Claude returned an empty answer.',
  prompt_too_large: 'The conversation is too long to send to Claude in one request.',
  cancelled: 'Request cancelled.',
};

function toClaudeError(e: any): ClaudeError {
  if (e instanceof ClaudeError) return e;
  const code = e?.code || 'upstream_error';
  const message = ERROR_COPY[code] || e?.message || 'Claude request failed.';
  return new ClaudeError(`[Claude:${code}] ${message}`, code, e?.text);
}

function tierFor(model: string | undefined): 'quick' | 'default' | 'complex' {
  const id = migrateModelId(model || MODEL_IDS.BALANCED);
  if (id === MODEL_IDS.FAST) return 'quick';
  if (id === MODEL_IDS.DEEP) return 'complex';
  return 'default';
}

function base64ToBytes(data: string): Uint8Array {
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

const TEXT_LIKE = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml|csv))/;

interface Converted {
  turns: Turn[];
  images: Blob[];
}

/** Turn Gemini `contents` (string | {parts} | Content[]) into Claude turns. */
function convertContents(contents: any, imageTypes: string[] | null): Converted {
  const images: Blob[] = [];

  const partsToText = (parts: any[]): string => {
    const out: string[] = [];
    for (const part of parts || []) {
      if (typeof part === 'string') out.push(part);
      else if (part?.text) out.push(part.text);
      else if (part?.inlineData) {
        const { mimeType = 'application/octet-stream', data = '' } = part.inlineData;
        if (mimeType.startsWith('image/') && imageTypes?.includes(mimeType)) {
          images.push(new Blob([base64ToBytes(data)], { type: mimeType }));
          out.push(`[Attached image #${images.length}]`);
        } else if (TEXT_LIKE.test(mimeType)) {
          let decoded = '';
          try { decoded = new TextDecoder().decode(base64ToBytes(data)); } catch { /* ignore */ }
          out.push(`[Attached file (${mimeType})]\n${decoded.slice(0, 60000)}`);
        } else {
          out.push(`[An attachment of type ${mimeType} was omitted: this file type can't be read in the Claude version.]`);
        }
      }
    }
    return out.join('\n\n');
  };

  const toTurn = (c: any): Turn => ({
    role: c?.role === 'model' || c?.role === 'assistant' ? 'assistant' : 'user',
    content: typeof c === 'string' ? c : partsToText(c?.parts ?? (c?.text ? [c] : [])),
  });

  let turns: Turn[];
  if (typeof contents === 'string') {
    turns = [{ role: 'user', content: contents }];
  } else if (Array.isArray(contents)) {
    const hasRoles = contents.some((c) => c && typeof c === 'object' && 'role' in c);
    turns = hasRoles ? contents.map(toTurn) : [{ role: 'user', content: partsToText(contents) }];
  } else if (contents && typeof contents === 'object') {
    turns = [toTurn(contents)];
  } else {
    turns = [{ role: 'user', content: String(contents ?? '') }];
  }
  return { turns: turns.filter((t) => t.content.trim().length > 0), images };
}

/** Gemini schema (Type.OBJECT etc.) -> plain JSON Schema for the prompt. */
function toJsonSchema(schema: any): any {
  if (Array.isArray(schema)) return schema.map(toJsonSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: any = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'type' && typeof value === 'string') out.type = value.toLowerCase();
    else if (key === 'propertyOrdering') continue;
    else out[key] = toJsonSchema(value);
  }
  return out;
}

function systemText(si: any): string {
  if (!si) return '';
  if (typeof si === 'string') return si;
  if (Array.isArray(si?.parts)) return si.parts.map((p: any) => p?.text || '').join('\n');
  if (si?.text) return si.text;
  return '';
}

async function buildRequest(payload: GeminiPayload) {
  const sample = await getSample();
  const config = payload.config || {};

  let imageTypes: string[] | null = null;
  try {
    const limits = await sample.limits?.();
    imageTypes = limits?.images?.mediaTypes ?? null;
  } catch { /* no images */ }

  const { turns, images } = convertContents(payload.contents, imageTypes);

  const preface: string[] = [];
  const system = systemText(config.systemInstruction);
  if (system) {
    preface.push(`ROLE AND INSTRUCTIONS (follow these for the whole task):\n${system}`);
  }
  const usesSearch = Array.isArray(config.tools) && config.tools.some((t: any) => t?.googleSearch);
  if (usesSearch) {
    preface.push(
      'You have no web access in this environment. Answer from your own knowledge, say when something may be out of date, and never claim to have checked live sources.'
    );
  }

  const suffix: string[] = [];
  if (config.responseMimeType === 'application/json' || config.responseSchema) {
    suffix.push(
      'OUTPUT FORMAT: reply with ONLY one valid JSON value, no prose and no code fences.' +
        (config.responseSchema ? `\nIt must conform to this JSON Schema:\n${JSON.stringify(toJsonSchema(config.responseSchema))}` : '')
    );
  }

  const input: Turn[] = [];
  if (preface.length) input.push({ role: 'user', content: preface.join('\n\n') });
  input.push(...turns);
  if (suffix.length) input.push({ role: 'user', content: suffix.join('\n\n') });
  if (input.length === 0 || input[0].role !== 'user') input.unshift({ role: 'user', content: 'Continue.' });
  if (input[input.length - 1].role !== 'user') input.push({ role: 'user', content: 'Continue.' });

  const options: any = { modelTier: tierFor(payload.model), cache: false };
  if (images.length) options.images = images;

  const inputChars = input.reduce((n, t) => n + t.content.length, 0);
  return { sample, input, options, inputChars };
}

const estimateTokens = (chars: number) => Math.ceil(chars / 4);

export async function claudeGenerateContent(payload: GeminiPayload): Promise<GeminiGenerateResponse> {
  const { sample, input, options, inputChars } = await buildRequest(payload);
  try {
    const { text } = await sample(input, options);
    return {
      text,
      candidates: [{ content: { role: 'model', parts: [{ text }] } }],
      usageMetadata: { promptTokenCount: estimateTokens(inputChars), candidatesTokenCount: estimateTokens(text.length) },
    };
  } catch (e) {
    throw toClaudeError(e);
  }
}

export async function claudeGenerateContentStream(payload: GeminiPayload): Promise<AsyncGenerator<GeminiStreamChunk>> {
  const { sample, input, options, inputChars } = await buildRequest(payload);

  const queue: string[] = [];
  let finished = false;
  let failure: ClaudeError | null = null;
  let wake: (() => void) | null = null;
  const notify = () => { const w = wake; wake = null; w?.(); };

  sample(input, { ...options, onText: ({ delta }: { delta: string }) => { queue.push(delta); notify(); } }).then(
    () => { finished = true; notify(); },
    (e) => { failure = toClaudeError(e); finished = true; notify(); }
  );

  async function* stream(): AsyncGenerator<GeminiStreamChunk> {
    let outChars = 0;
    while (true) {
      if (queue.length) {
        const delta = queue.shift()!;
        outChars += delta.length;
        yield { text: delta };
        continue;
      }
      if (finished) {
        if (failure) throw failure;
        yield { text: '', usageMetadata: { promptTokenCount: estimateTokens(inputChars), candidatesTokenCount: estimateTokens(outChars) } };
        return;
      }
      // Wait for more text. Claude can think (or wait on the consent dialog) for a
      // while before the first token, so emit empty keepalive chunks to keep the
      // app's per-chunk stream timeout from firing.
      const timedOut = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => { wake = null; resolve(true); }, KEEPALIVE_MS);
        wake = () => { clearTimeout(timer); resolve(false); };
        if (queue.length || finished) notify();
      });
      if (timedOut) yield { text: '' };
    }
  }

  return stream();
}
