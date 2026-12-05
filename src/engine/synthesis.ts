// Synthesis: Grounded Ledger pre-pass, then a schema-constrained synthesis
// stream that feeds the heatmap, radar, alignment quotes, next questions and
// whitepaper. Three entry points, as in the app: a new synthesis, a retry of a
// failed one, and a regeneration with fact-check corrections.

import { withRetry } from '../lib/gemini';
import { parseSynthesizerResponse } from '../lib/streamExtractor';
import { MODEL_IDS } from '../models';
import { AIClient, EngineAgent, EngineMessage, NameOf, TokenUsage, buildUserContentsWithAttachments, getAgentGenerationConfig, readStream } from './shared';
import { Source, runLedgerPrepass } from './factCheck';
import {
  SynthesisMode, buildSynthesisCorrectionPrompt, buildSynthesisPrompt, buildSynthesisRetryPrompt, formatTranscript,
  getStrategyInstruction, synthesisCorrectionResponseSchema, synthesisResponseSchema, synthesisRetryResponseSchema,
  withTaskForcePurpose,
} from './prompts';

export interface SynthesisCallbacks {
  /** Ledger sources, as soon as the pre-pass returns. */
  onFactCheckSources?: (sources: Source[]) => void;
  onText?: (fullText: string) => void;
  onUsage?: (usage: TokenUsage) => void;
}

/** `[{axis, agent_scores: [{agent, score}]}]` → `[{axis, [agent]: score}]` for the radar chart. */
export const transformRadarData = (synthesizerData: any) => {
  if (synthesizerData && synthesizerData.radar_data && Array.isArray(synthesizerData.radar_data)) {
    synthesizerData.radar_data = synthesizerData.radar_data.map((item: any) => {
      const newItem: any = { axis: item.axis };
      if (Array.isArray(item.agent_scores)) {
        item.agent_scores.forEach((score: any) => {
          newItem[score.agent] = score.score;
        });
      }
      return newItem;
    });
  }
};

/** Grounding chunks can stream repeatedly; keep one per URL. */
export const dedupeGroundingSources = (groundingChunks: any[]) => {
  const uniqueSources = new Map();
  groundingChunks.forEach(chunk => {
    if (chunk.web?.uri) {
      uniqueSources.set(chunk.web.uri, {
        title: chunk.web.title,
        url: chunk.web.uri
      });
    }
  });
  return Array.from(uniqueSources.values());
};

/** Runs the Ledger pre-pass; a failure is logged and leaves no verified facts. */
async function prepass(variant: 'synthesize' | 'retry', activeAgentNames: string[], context: string, attachmentMessages: EngineMessage[], ai: AIClient, cb: SynthesisCallbacks) {
  try {
    const { results, sources } = await runLedgerPrepass({ variant, activeAgentNames, context, attachmentMessages }, ai);
    cb.onFactCheckSources?.(sources);
    return results;
  } catch (fcError) {
    console.error("Fact check step failed:", fcError);
    return [];
  }
}

// ---------------------------------------------------------------------------
// New synthesis
// ---------------------------------------------------------------------------

export interface SynthesisInput {
  mode: SynthesisMode;
  userText: string;
  /** The round's agent messages (after the user message). */
  agentMessages: EngineMessage[];
  nameOf: NameOf;
  activeAgentNames: string[];
  taskForcePurpose?: string;
  synthAgent: EngineAgent;
  /** The round from its user message on, for attachments. */
  roundMessages: EngineMessage[];
}

export const buildSynthesisPayload = (input: SynthesisInput, context: string, factCheckerResults: any[]) => {
  const prompt = withTaskForcePurpose(
    buildSynthesisPrompt(input.userText, input.activeAgentNames.join(', '), context, factCheckerResults, getStrategyInstruction(input.mode)),
    input.taskForcePurpose,
  );
  return {
    model: input.synthAgent.model || MODEL_IDS.DEEP,
    contents: buildUserContentsWithAttachments(prompt, input.roundMessages),
    config: {
      systemInstruction: input.synthAgent.systemInstruction,
      ...getAgentGenerationConfig(0.7),
      responseMimeType: "application/json",
      responseSchema: synthesisResponseSchema(),
      tools: [{ googleSearch: {} }]
    },
  };
};

/** Returns the parsed synthesis (null if unparseable), with fact_check and grounding_sources added. */
export async function synthesize(input: SynthesisInput, ai: AIClient, cb: SynthesisCallbacks = {}): Promise<any> {
  const context = formatTranscript(input.agentMessages, input.nameOf, false);
  const factCheckerResults = await prepass('synthesize', input.activeAgentNames, context, input.roundMessages, ai, cb);

  const payload = buildSynthesisPayload(input, context, factCheckerResults);
  const responseStream = await withRetry(() => ai.models.generateContentStream(payload));
  const { fullText, usage, groundingChunks } = await readStream(responseStream, cb.onText);
  cb.onUsage?.(usage);

  const synthesizerData = parseSynthesizerResponse(fullText);
  transformRadarData(synthesizerData);
  // Inject the pre-calculated fact check results into the final data object
  if (synthesizerData) {
    synthesizerData.fact_check = factCheckerResults;
    synthesizerData.grounding_sources = dedupeGroundingSources(groundingChunks);
  }
  return synthesizerData;
}

// ---------------------------------------------------------------------------
// Retry of a failed synthesis
// ---------------------------------------------------------------------------

export interface SynthesisRetryInput {
  /** The round from its user message on, without the failed synthesis. */
  relevantMessages: EngineMessage[];
  nameOf: NameOf;
  activeAgentNames: string[];
  taskForcePurpose?: string;
  synthAgent: EngineAgent;
}

export const buildSynthesisRetryPayload = (input: SynthesisRetryInput, context: string, factCheckerResults: any[]) => ({
  model: input.synthAgent.model || MODEL_IDS.DEEP,
  contents: buildUserContentsWithAttachments(
    withTaskForcePurpose(buildSynthesisRetryPrompt(input.activeAgentNames.join(', '), context, factCheckerResults), input.taskForcePurpose),
    input.relevantMessages,
  ),
  config: {
    systemInstruction: input.synthAgent.systemInstruction,
    ...getAgentGenerationConfig(0.5),
    responseMimeType: "application/json",
    responseSchema: synthesisRetryResponseSchema(),
  },
});

export async function retrySynthesis(input: SynthesisRetryInput, ai: AIClient, cb: SynthesisCallbacks = {}): Promise<any> {
  const context = formatTranscript(input.relevantMessages, input.nameOf, true);
  const factCheckerResults = await prepass('retry', input.activeAgentNames, context, input.relevantMessages, ai, cb);

  const responseStream = await withRetry(() => ai.models.generateContentStream(buildSynthesisRetryPayload(input, context, factCheckerResults)));
  const { fullText } = await readStream(responseStream, cb.onText);

  const synthesizerData = parseSynthesizerResponse(fullText);
  transformRadarData(synthesizerData);
  if (synthesizerData) {
    synthesizerData.fact_check = factCheckerResults;
  }
  return synthesizerData;
}

// ---------------------------------------------------------------------------
// Regeneration with fact-check corrections
// ---------------------------------------------------------------------------

export interface SynthesisCorrectionInput {
  relevantMessages: EngineMessage[];
  nameOf: NameOf;
  factCheckFeedback: string;
  taskForcePurpose?: string;
  synthAgent: EngineAgent;
}

export const buildSynthesisCorrectionPayload = (input: SynthesisCorrectionInput) => {
  const context = formatTranscript(input.relevantMessages, input.nameOf, true);
  return {
    model: input.synthAgent.model || MODEL_IDS.DEEP,
    contents: buildUserContentsWithAttachments(
      withTaskForcePurpose(buildSynthesisCorrectionPrompt(context, input.factCheckFeedback), input.taskForcePurpose),
      input.relevantMessages,
    ),
    config: {
      systemInstruction: input.synthAgent.systemInstruction,
      ...getAgentGenerationConfig(0.5),
      responseMimeType: "application/json",
      responseSchema: synthesisCorrectionResponseSchema()
    },
  };
};

/** Returns the raw text (for the follow-up fact check) and the parsed synthesis. */
export async function regenerateSynthesisWithCorrections(input: SynthesisCorrectionInput, ai: AIClient, cb: SynthesisCallbacks = {}) {
  const responseStream = await withRetry(() => ai.models.generateContentStream(buildSynthesisCorrectionPayload(input)));
  const { fullText } = await readStream(responseStream, cb.onText);
  return { fullText, synthesizerData: parseSynthesizerResponse(fullText) };
}
