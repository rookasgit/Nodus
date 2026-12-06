// Stance tracking (Phase 2): reading each agent's stance keys out of its reply,
// and the quick-tier convergence check run after each round.
//
// The stance keys sit beside the argument in the JSON reply (see
// AGENT_JSON_DIRECTIVE), so the prose keeps each persona's own shape. Old
// sessions have no stances; every consumer treats them as optional.

import { withRetry } from '../lib/gemini';
import { resilientJSONParse } from '../utils/jsonParser';
import { MODEL_IDS } from '../models';
import { AIClient, AgentStance, TokenUsage, getAgentGenerationConfig } from './shared';
import { buildConvergencePrompt, convergenceResponseSchema } from './prompts';

const clampConfidence = (v: any): number | undefined => {
  const n = typeof v === 'string' ? parseFloat(v) : v;
  if (typeof n !== 'number' || !isFinite(n)) return undefined;
  // A 0-1 fraction is read as a share of 100.
  const scaled = n > 0 && n <= 1 && !Number.isInteger(n) ? n * 100 : n;
  return Math.round(Math.min(100, Math.max(0, scaled)));
};

/** Stance keys from one parsed reply object; undefined when it carries no stance. */
export const stanceFromObject = (obj: any): AgentStance | undefined => {
  if (!obj || typeof obj !== 'object') return undefined;
  const stance = typeof obj.stance === 'string' ? obj.stance.trim() : '';
  if (!stance) return undefined;
  const changed = obj.stance_changed_from_previous;
  return {
    stance,
    confidence: clampConfidence(obj.confidence) ?? 50,
    wouldChangeMindIf: typeof obj.would_change_mind_if === 'string' ? obj.would_change_mind_if.trim() : '',
    changed: changed === true || changed === 'true',
  };
};

/** Stance keys from a raw agent reply (JSON, possibly fenced or with text around it). */
export const parseStance = (fullText: string): AgentStance | undefined => {
  const start = fullText.indexOf('{');
  const end = fullText.lastIndexOf('}');
  if (start === -1 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(fullText.substring(start, end + 1));
    return stanceFromObject(Array.isArray(parsed) ? parsed[0] : parsed);
  } catch {
    return stanceFromObject(resilientJSONParse(fullText));
  }
};

// ---------------------------------------------------------------------------
// Convergence check
// ---------------------------------------------------------------------------

export interface ConvergencePair {
  agent1: string;
  agent2: string;
  /** 0-100. */
  agreement: number;
}

export interface ConvergenceResult {
  /** Mean pairwise agreement, 0-100. */
  agreement: number;
  pairs: ConvergencePair[];
  consensus: string;
  /** The agent with the lowest mean agreement with the rest: the minority voice. */
  minorityId?: string;
}

export interface ConvergenceInput {
  question: string;
  /** One entry per agent in the round (only agents that returned a stance). */
  stances: { agentId: string; name: string; stance: AgentStance }[];
}

/** The user's convergence-check settings (the friction turn itself always waits for the user). */
export interface ConvergenceSettings { enabled: boolean; threshold: number }

/** Default threshold (mean pairwise agreement, 0-100) at which the panel counts as converging. */
export const DEFAULT_CONVERGENCE_THRESHOLD = 70;

export const buildConvergencePayload = (input: ConvergenceInput) => ({
  model: MODEL_IDS.FAST,
  contents: buildConvergencePrompt(input.question, input.stances.map(s => ({ name: s.name, stance: s.stance.stance, confidence: s.stance.confidence }))),
  config: {
    systemInstruction: 'You are a neutral judge of whether stated positions agree. You take no side.',
    ...getAgentGenerationConfig(0),
    responseMimeType: 'application/json',
    responseSchema: convergenceResponseSchema(),
  },
});

/** Lower case, no leading "The", punctuation folded to spaces: "The Second-Order Analyst" → "second order analyst". */
const normName = (s: string) => s.toLowerCase().trim().replace(/^the\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Mean agreement and the minority agent from the judge's pairs; pairs naming unknown agents are dropped.
 * Names are matched loosely (a judge often writes "Empiricist" for "The Empiricist"): exact, then
 * normalized, then a unique containment either way.
 */
export const summarizeConvergence = (input: ConvergenceInput, rawPairs: any[], consensus: string): ConvergenceResult => {
  const byNorm = new Map(input.stances.map(s => [normName(s.name), s.agentId]));
  const idOf = (name: any): string | undefined => {
    if (typeof name !== 'string' || !name.trim()) return undefined;
    const n = normName(name);
    const direct = byNorm.get(n) ?? input.stances.find(s => s.agentId === name.trim())?.agentId;
    if (direct) return direct;
    const hits = input.stances.filter(s => { const m = normName(s.name); return n.length >= 3 && (m.includes(n) || n.includes(m)); });
    return hits.length === 1 ? hits[0].agentId : undefined;
  };
  const pairs: ConvergencePair[] = [];
  const seen = new Set<string>();
  for (const p of Array.isArray(rawPairs) ? rawPairs : []) {
    const a = idOf(p?.agent1), b = idOf(p?.agent2);
    const agreement = clampConfidence(p?.agreement);
    if (!a || !b || a === b || agreement === undefined) continue;
    const key = [a, b].sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push({ agent1: p.agent1, agent2: p.agent2, agreement });
  }
  const mean = pairs.length ? Math.round(pairs.reduce((t, p) => t + p.agreement, 0) / pairs.length) : 0;
  let minorityId: string | undefined;
  let lowest = Infinity;
  for (const s of input.stances) {
    const mine = pairs.filter(p => idOf(p.agent1) === s.agentId || idOf(p.agent2) === s.agentId);
    if (!mine.length) continue;
    const m = mine.reduce((t, p) => t + p.agreement, 0) / mine.length;
    if (m < lowest) { lowest = m; minorityId = s.agentId; }
  }
  return { agreement: mean, pairs, consensus: typeof consensus === 'string' ? consensus.trim() : '', minorityId };
};

/** One quick-tier call. Throws on failure or an unusable reply; needs at least two stances. */
export async function checkConvergence(input: ConvergenceInput, ai: AIClient, cb: { onUsage?: (usage: TokenUsage) => void } = {}): Promise<ConvergenceResult> {
  if (input.stances.length < 2) throw new Error('Convergence needs at least two stances');
  const response = await withRetry(() => ai.models.generateContent(buildConvergencePayload(input)));
  const usage = (response as any).usageMetadata;
  if (usage) cb.onUsage?.({ input: usage.promptTokenCount || 0, output: usage.candidatesTokenCount || 0 });
  const parsed = resilientJSONParse(response.text || '');
  const result = summarizeConvergence(input, parsed?.pairs, parsed?.consensus);
  if (!result.pairs.length) {
    throw new Error(parsed ? `no pairs matched the panel's names (reply: ${(response.text || '').slice(0, 160)})` : `reply was not JSON (${(response.text || '').slice(0, 160)})`);
  }
  return result;
}
