// Claude backend for the artifact build. Implements the same generateContent /
// generateContentStream surface as the Gemini proxy client, translating the
// Gemini-shaped payloads the app builds into calls to the claude.ai artifact
// runtime's `sample` capability (which runs on the viewer's own Claude account).

import { migrateModelId, MODEL_IDS, CLAUDE_MODELS } from '../models';
import { useCapability } from './platform';
import { recordServedModel } from './modelUsage';
import { isWebSearchAvailable, isWebFetchAvailable, webSearch, webFetch, deriveSearchQuery, toGroundingMetadata, type WebSource } from './webSearch';
import type { GeminiPayload, GeminiGenerateResponse, GeminiStreamChunk } from './gemini';

type Turn = { role: 'user' | 'assistant'; content: string };
type SampleResult = { text: string; truncated: boolean; modelApplied?: string; modelTierApplied?: string };
type SampleFn = ((input: string | Turn[], opts?: any) => Promise<SampleResult>) & {
  limits?: () => Promise<{ images?: { maxCount: number; mediaTypes: string[] }; tools?: { maxCount: number } }>;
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

function claudeModelFor(model: string | undefined) {
  const id = migrateModelId(model || MODEL_IDS.BALANCED) as string;
  return CLAUDE_MODELS[id] ?? CLAUDE_MODELS[MODEL_IDS.BALANCED];
}

const TIER_LABEL: Record<string, string> = { quick: 'Claude quick tier', default: 'Claude default tier', complex: 'Claude complex tier' };

/** Record which model answered: the named one, or the tier the platform fell back to. */
function noteServed(requested: ReturnType<typeof claudeModelFor>, result?: SampleResult) {
  if (!result) return;
  const served = result.modelApplied
    ? (Object.values(CLAUDE_MODELS).find((m) => m.model === result.modelApplied)?.name ?? result.modelApplied)
    : `${TIER_LABEL[result.modelTierApplied || requested.tier] || 'Claude'} (fallback)`;
  recordServedModel(requested.name, served);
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

const NO_WEB_NOTE =
  'You have no web access in this environment. Answer from your own knowledge, say when something may be out of date, and never claim to have checked live sources.';

async function buildRequest(payload: GeminiPayload, mode: 'generate' | 'stream') {
  const sample = await getSample();
  const config = payload.config || {};

  let imageTypes: string[] | null = null;
  let toolsSupported = false;
  try {
    const limits = await sample.limits?.();
    imageTypes = limits?.images?.mediaTypes ?? null;
    toolsSupported = !!limits?.tools;
  } catch { /* no images, no tools */ }

  const { turns, images } = convertContents(payload.contents, imageTypes);

  const preface: string[] = [];
  const system = systemText(config.systemInstruction);
  if (system) {
    preface.push(`ROLE AND INSTRUCTIONS (follow these for the whole task):\n${system}`);
  }

  // Google Search grounding becomes web search through the viewer's Exa connector.
  const sources: WebSource[] = [];
  let tools: any[] | undefined;
  const usesSearch = Array.isArray(config.tools) && config.tools.some((t: any) => t?.googleSearch);
  if (usesSearch && (await isWebSearchAvailable())) {
    const lastUser = [...turns].reverse().find((t) => t.role === 'user')?.content || '';
    if (mode === 'generate' && toolsSupported) {
      // Fact-checking: let Claude search as it verifies each claim.
      const addSources = (found: WebSource[]) => {
        for (const s of found) if (!sources.some((x) => x.url === s.url)) sources.push(s);
      };
      tools = [{
        name: 'web_search',
        description: 'Search the live web (Exa). Returns result titles, URLs, dates and excerpts. Use it to verify facts and find current data.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'A description of the page that would settle the claim (e.g. "official 2024 statistics on X"), not bare keywords' },
            objective: { type: 'string', description: 'Which sources should rank first and which facts or figures to pull out of them' },
          },
          required: ['query'],
        },
        execute: async (input: { [k: string]: unknown }, ctx: { signal: AbortSignal }) => {
          const objective = typeof input.objective === 'string' && input.objective.trim() ? input.objective : undefined;
          const r = await webSearch(String(input.query ?? ''), 5, ctx.signal, objective);
          if (!r) throw new Error('Web search is unavailable right now.');
          addSources(r.sources);
          return r.text.slice(0, 8000);
        },
      }];
      if (isWebFetchAvailable()) {
        tools.push({
          name: 'read_pages',
          description: 'Read the full text of up to 3 web pages (https URLs). Use it when search excerpts do not settle a claim, or to check a URL a claim cites.',
          inputSchema: { type: 'object', properties: { urls: { type: 'array', items: { type: 'string' }, description: 'https URLs, at most 3' } }, required: ['urls'] },
          execute: async (input: { [k: string]: unknown }, ctx: { signal: AbortSignal }) => {
            const urls = Array.isArray(input.urls) ? input.urls.map(String) : [];
            const r = await webFetch(urls, 4000, ctx.signal);
            if (!r) throw new Error('Reading pages is unavailable right now.');
            addSources(r.sources);
            return r.text.slice(0, 8000);
          },
        });
      }
      preface.push(`You have a web_search tool${isWebFetchAvailable() ? ' and a read_pages tool' : ''} (Google Search is not available; use these instead). Verify facts against current sources with a few focused searches before answering: describe the page that would settle each claim and say in objective which figures to pull${isWebFetchAvailable() ? '; read a page in full when the excerpts are not enough' : ''}. Do not narrate your searching: write only the final answer, in the format requested.`);
    } else if (/CURRENT GLOBAL CONTEXT/.test(lastUser)) {
      preface.push('Live web results are included in the prompt under CURRENT GLOBAL CONTEXT. Use them for current facts; you have no other web access.');
    } else {
      const r = await webSearch(deriveSearchQuery(lastUser));
      if (r) {
        sources.push(...r.sources);
        preface.push(`WEB SEARCH RESULTS (retrieved just now for "${r.query}"; Google Search is not available, use these instead). Use them for current facts and name the source when you rely on one:\n${r.text}`);
      } else {
        preface.push(NO_WEB_NOTE);
      }
    }
  } else if (usesSearch) {
    preface.push(NO_WEB_NOTE);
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

  const requested = claudeModelFor(payload.model);
  const options: any = { model: requested.model, modelTier: requested.tier, cache: false };
  if (requested.effort) options.effort = requested.effort;
  if (images.length) options.images = images;
  if (tools) options.tools = tools;

  const inputChars = input.reduce((n, t) => n + t.content.length, 0);
  return { sample, input, options, inputChars, requested, sources };
}

const estimateTokens = (chars: number) => Math.ceil(chars / 4);

export async function claudeGenerateContent(payload: GeminiPayload): Promise<GeminiGenerateResponse> {
  const { sample, input, options, inputChars, requested, sources } = await buildRequest(payload, 'generate');
  try {
    const result = await sample(input, options);
    noteServed(requested, result);
    const { text } = result;
    return {
      text,
      candidates: [{
        content: { role: 'model', parts: [{ text }] },
        ...(sources.length ? { groundingMetadata: toGroundingMetadata(sources) } : {}),
      }],
      usageMetadata: { promptTokenCount: estimateTokens(inputChars), candidatesTokenCount: estimateTokens(text.length) },
    };
  } catch (e) {
    throw toClaudeError(e);
  }
}

export async function claudeGenerateContentStream(payload: GeminiPayload): Promise<AsyncGenerator<GeminiStreamChunk>> {
  const { sample, input, options, inputChars, requested, sources } = await buildRequest(payload, 'stream');

  const queue: string[] = [];
  let finished = false;
  let failure: ClaudeError | null = null;
  let wake: (() => void) | null = null;
  const notify = () => { const w = wake; wake = null; w?.(); };

  sample(input, { ...options, onText: ({ delta }: { delta: string }) => { queue.push(delta); notify(); } }).then(
    (result) => { noteServed(requested, result); finished = true; notify(); },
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
        yield {
          text: '',
          usageMetadata: { promptTokenCount: estimateTokens(inputChars), candidatesTokenCount: estimateTokens(outChars) },
          ...(sources.length ? { candidates: [{ groundingMetadata: toGroundingMetadata(sources) }] } : {}),
        };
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
