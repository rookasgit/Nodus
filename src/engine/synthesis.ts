// Synthesis: Grounded Ledger pre-pass, then a schema-constrained synthesis
// stream that feeds the heatmap, radar, alignment quotes, next questions and
// whitepaper. A new synthesis, a retry of a failed one, and a regeneration with
// fact-check corrections all run through synthesize().

import { withRetry } from '../lib/gemini';
import { parseSynthesizerResponse } from '../lib/streamExtractor';
import { MODEL_IDS } from '../models';
import { AIClient, AgentStance, EngineAgent, EngineMessage, NameOf, TokenUsage, buildUserContentsWithAttachments, getAgentGenerationConfig, readStream } from './shared';
import { Source, runLedgerPrepass } from './factCheck';
import {
  SynthesisMode, buildSynthesisCorrections, buildTrackedStancesBlock, buildSynthesisPrompt, formatTranscript, getStrategyInstruction,
  synthesisResponseSchema, withTaskForcePurpose,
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
  /**
   * Regenerate with fact-check corrections: skips the Ledger pre-pass, reuses
   * the previous synthesis' verified facts and appends the corrections.
   */
  corrections?: { feedback: string; previousFacts: any[] };
  /** Each agent's latest tracked stance in the round (Phase 2); empty for older sessions. */
  stances?: { name: string; stance: AgentStance }[];
  /** Pairwise agreement from the round's latest convergence check, if one ran. */
  agreementPairs?: { agent1: string; agent2: string; agreement: number }[];
}

export interface SynthesisResult {
  /** Parsed synthesis, or null if unparseable; carries fact_check and grounding_sources. */
  synthesizerData: any;
  fullText: string;
}

export const buildSynthesisPayload = (input: SynthesisInput, context: string, factCheckerResults: any[]) => {
  let prompt = buildSynthesisPrompt(input.userText, input.activeAgentNames.join(', '), context, factCheckerResults, getStrategyInstruction(input.mode));
  prompt += buildTrackedStancesBlock((input.stances || []).map(s => ({ name: s.name, ...s.stance })), input.agreementPairs);
  if (input.corrections) prompt += buildSynthesisCorrections(input.corrections.feedback);
  return {
    model: input.synthAgent.model || MODEL_IDS.DEEP,
    contents: buildUserContentsWithAttachments(withTaskForcePurpose(prompt, input.taskForcePurpose), input.roundMessages),
    config: {
      systemInstruction: input.synthAgent.systemInstruction,
      ...getAgentGenerationConfig(0.7),
      responseMimeType: "application/json",
      responseSchema: synthesisResponseSchema(),
      tools: [{ googleSearch: {} }]
    },
  };
};

/** Runs the Ledger pre-pass; a failure is logged and leaves no verified facts. */
async function prepass(input: SynthesisInput, context: string, ai: AIClient, cb: SynthesisCallbacks) {
  try {
    const { results, sources } = await runLedgerPrepass({ activeAgentNames: input.activeAgentNames, context, attachmentMessages: input.roundMessages }, ai);
    cb.onFactCheckSources?.(sources);
    return results;
  } catch (fcError) {
    console.error("Fact check step failed:", fcError);
    return [];
  }
}

export async function synthesize(input: SynthesisInput, ai: AIClient, cb: SynthesisCallbacks = {}): Promise<SynthesisResult> {
  const context = formatTranscript(input.agentMessages, input.nameOf, false);
  const factCheckerResults = input.corrections
    ? input.corrections.previousFacts
    : await prepass(input, context, ai, cb);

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
  return { synthesizerData, fullText };
}
