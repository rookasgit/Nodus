// Debate engine: opening round, debate round, and the single-agent actions
// (Gavel rebuttal, card retry, deep dive, slider rewrite).

import { withRetry } from '../lib/gemini';
import { parseAgentResponse } from '../lib/streamExtractor';
import { resilientJSONParse } from '../utils/jsonParser';
import { MODEL_IDS } from '../models';
import { parseStance, stanceFromObject } from './stance';
import {
  AIClient, AgentPartial, AgentResult, AgentStance, EngineAgent, EngineAttachment, EngineMessage, NameOf, TokenUsage,
  agentPartial, buildUserContentsWithAttachments, getAgentGenerationConfig, isQuotaError, readStream,
} from './shared';
import {
  AGENT_JSON_DIRECTIVE, PERSONA_DISCIPLINE, agentResponseSchema, buildAgentRetryPrompt, buildCouncilContext, buildDebatePrompt,
  buildDeepDivePrompt, buildFrictionPrompt, formatPreviousStance, buildEffectiveUserPrompt, buildOpeningAgentPrompt, buildOpeningHistory, buildOpeningTranscript, buildOrchestratorPrompt,
  buildOrchestratorSystemInstruction, buildParameterRewritePrompt, buildRebuttalPrompt, buildRoster, formatTranscript,
  orchestratorResponseSchema,
} from './prompts';

// ---------------------------------------------------------------------------
// Opening round. Independent (default): one call per persona, in parallel, so
// no persona sees another's answer. Quick: one "Task Force Orchestrator" call
// writes every agent's reply (fewer calls, less independent).
// ---------------------------------------------------------------------------

export type OpeningMode = 'independent' | 'quick';

export interface OpeningRoundInput {
  agents: EngineAgent[];
  /** The user's new message. */
  text: string;
  attachments: EngineAttachment[];
  /** Live web context (News Mode); empty when off. */
  liveContext: string;
  /** Recent messages, shown to the orchestrator as the previous discussion. */
  history: EngineMessage[];
  nameOf: NameOf;
  /** From getDebateRulesStr. */
  debateRules: string;
  /** Lab agents always search; Council agents only with News Mode. */
  useSearch: boolean;
  /** Black Swan scenario: added to the orchestrator's system instruction (quick), or opens every persona's prompt (independent). */
  systemInjection?: string;
}

export interface OpeningResponse {
  agentId: string;
  provocation?: string;
  full_analysis?: string;
  /** Read from the reply's stance keys, when it has them. */
  stance?: AgentStance;
}

export type OpeningRoundResult =
  | { status: 'ok'; responses: OpeningResponse[] }
  | { status: 'invalid' }
  | { status: 'error'; error: any };

export const buildOpeningRoundPayload = (input: OpeningRoundInput) => {
  const { agents, text, attachments, liveContext, history, nameOf, debateRules, useSearch, systemInjection } = input;
  const transcript = buildOpeningTranscript(history, nameOf, text);
  const rosterString = buildRoster(agents);
  const effectiveUserPrompt = buildEffectiveUserPrompt(text, liveContext);
  const masterPrompt = buildOrchestratorPrompt(debateRules, effectiveUserPrompt, transcript, rosterString);

  const parts: any[] = [];
  if (attachments && attachments.length > 0) {
    attachments.forEach(att => {
      parts.push({
        inlineData: {
          mimeType: att.mimeType,
          data: att.data
        }
      });
    });
  }
  parts.push({ text: masterPrompt });

  const config: any = {
    systemInstruction: buildOrchestratorSystemInstruction(systemInjection, false),
    ...getAgentGenerationConfig(0.7, useSearch),
  };
  if (useSearch) {
    // With search on, the API cannot use responseMimeType: 'application/json';
    // the system instruction and the resilient parser stand in for it.
    config.systemInstruction = buildOrchestratorSystemInstruction(systemInjection, true);
  } else {
    config.responseMimeType = "application/json";
    config.responseSchema = orchestratorResponseSchema();
  }

  // Use the agents' model when they all share one, otherwise the balanced default
  const selectedModels = new Set(agents.map(a => a.model).filter(Boolean));
  const model = selectedModels.size === 1 ? (agents[0].model || MODEL_IDS.BALANCED) : MODEL_IDS.BALANCED;

  return { model, contents: { parts }, config };
};

/**
 * Up to three attempts. An unparseable reply is retried; an error is retried
 * unless it is a quota error. `onUsage` is called after every completed stream.
 */
export async function runOpeningRound(
  input: OpeningRoundInput,
  ai: AIClient,
  cb: { onUsage?: (usage: TokenUsage) => void } = {},
): Promise<OpeningRoundResult> {
  const payload = buildOpeningRoundPayload(input);
  let attempts = 0;

  while (attempts < 3) {
    attempts++;
    try {
      const responseStream = await withRetry(() => ai.models.generateContentStream(payload));
      const { fullText, usage } = await readStream(responseStream);
      cb.onUsage?.(usage);

      const parsed = resilientJSONParse(fullText);
      if (parsed && parsed.responses && Array.isArray(parsed.responses)) {
        return { status: 'ok', responses: parsed.responses.map((r: any) => ({ ...r, stance: stanceFromObject(r) })) };
      }
      console.error(`Failed to parse master response (Attempt ${attempts}):`, fullText);
      if (attempts >= 3) return { status: 'invalid' };
    } catch (error: any) {
      console.error(`Master call failed (Attempt ${attempts}):`, error);
      if (attempts >= 3 || isQuotaError(error)) return { status: 'error', error };
    }
  }
  return { status: 'invalid' };
}

/** One persona's opening call: its own persona, model and search setting, and the question alone. */
export const buildOpeningAgentPayload = (agent: EngineAgent, input: OpeningRoundInput) => {
  const { text, attachments, liveContext, history, nameOf, debateRules, useSearch, systemInjection } = input;
  const prompt = buildOpeningAgentPrompt(debateRules, text, liveContext, buildOpeningHistory(history, nameOf), systemInjection);
  const parts: any[] = (attachments || []).map(att => ({ inlineData: { mimeType: att.mimeType, data: att.data } }));
  parts.push({ text: prompt });
  const config: any = {
    systemInstruction: agent.systemInstruction + PERSONA_DISCIPLINE + AGENT_JSON_DIRECTIVE,
    ...getAgentGenerationConfig(0.7, useSearch),
  };
  // Search turns off JSON mode on Gemini; the directive and the tolerant parser stand in.
  if (!useSearch) {
    config.responseMimeType = "application/json";
    config.responseSchema = agentResponseSchema();
  }
  return { model: agent.model || MODEL_IDS.BALANCED, contents: { parts }, config };
};

export interface IndependentOpeningCallbacks {
  /** First streamed text: the call is running (cards wait until then). */
  onAgentStart?: (agentId: string) => void;
  onAgentText?: (agentId: string, p: AgentPartial) => void;
  onAgentDone?: (agentId: string, result: AgentResult) => void;
  /** One agent's failure; the others carry on. */
  onAgentError?: (agentId: string, error: any) => void;
  onUsage?: (usage: TokenUsage) => void;
}

/** All personas in parallel; resolves when every one has finished or failed. */
export async function runIndependentOpening(input: OpeningRoundInput, ai: AIClient, cb: IndependentOpeningCallbacks = {}): Promise<void> {
  await Promise.all(input.agents.map(async (agent) => {
    let started = false;
    try {
      const fullText = await streamAgentReply(ai, buildOpeningAgentPayload(agent, input), {
        onPartial: (p) => {
          if (!started) { started = true; cb.onAgentStart?.(agent.id); }
          cb.onAgentText?.(agent.id, p);
        },
        onUsage: cb.onUsage,
      });
      const result = parseAgentReply(fullText);
      if (!result.provocation.trim() && !result.fullAnalysis.trim()) throw new Error('Empty response');
      cb.onAgentDone?.(agent.id, result);
    } catch (error: any) {
      console.error(`Opening call failed for ${agent.name}:`, error);
      cb.onAgentError?.(agent.id, error);
    }
  }));
}

// ---------------------------------------------------------------------------
// Single-agent JSON replies
// ---------------------------------------------------------------------------

/** Argument text plus the stance keys, from one agent's raw JSON reply. */
export const parseAgentReply = (fullText: string): AgentResult => ({ ...parseAgentResponse(fullText), stance: parseStance(fullText) });

/** Streams one agent's `{provocation, full_analysis, ...stance keys}` reply. */
async function streamAgentReply(
  ai: AIClient,
  payload: { model: string; contents: any; config: any },
  cb: { onPartial?: (p: AgentPartial) => void; onUsage?: (usage: TokenUsage) => void },
) {
  const responseStream = await withRetry(() => ai.models.generateContentStream(payload));
  const { fullText, usage } = await readStream(responseStream, (t) => cb.onPartial?.(agentPartial(t)));
  cb.onUsage?.(usage);
  return fullText;
}

// --- Retry of one agent's card ---

export interface AgentRetryInput {
  agent: EngineAgent;
  /** From getDebateRulesStr. */
  debateRules: string;
  /** The user message that started the round. */
  topic: string;
  /** Messages before that user message. */
  contextMessages: EngineMessage[];
  nameOf: NameOf;
  /** Messages before the card, for attachments. */
  previousMessages: EngineMessage[];
  /** The round's user attachments. */
  attachments?: EngineAttachment[];
}

export const buildAgentRetryPayload = (input: AgentRetryInput) => {
  const { agent, debateRules, topic, contextMessages, nameOf, previousMessages, attachments } = input;
  const prompt = buildAgentRetryPrompt(debateRules, topic, formatTranscript(contextMessages, nameOf, true));
  const config: any = {
    systemInstruction: agent.systemInstruction + PERSONA_DISCIPLINE + AGENT_JSON_DIRECTIVE,
    ...getAgentGenerationConfig(0.7, agent.useSearch),
  };
  // Only use JSON mode if NOT using search (Gemini API limitation)
  if (!agent.useSearch) {
    config.responseMimeType = "application/json";
    config.responseSchema = agentResponseSchema();
  }
  return {
    model: agent.model || MODEL_IDS.BALANCED,
    contents: buildUserContentsWithAttachments(prompt, previousMessages, attachments),
    config,
  };
};

export async function retryAgent(
  input: AgentRetryInput,
  ai: AIClient,
  cb: { onPartial?: (p: AgentPartial) => void; onUsage?: (usage: TokenUsage) => void } = {},
): Promise<AgentResult> {
  const fullText = await streamAgentReply(ai, buildAgentRetryPayload(input), cb);
  return parseAgentReply(fullText);
}

// --- Slider rewrite ---

export interface ParameterRewriteInput {
  agent: EngineAgent;
  originalResponse: string;
  parameterName: string;
  newValue: number;
}

export const buildParameterRewritePayload = (input: ParameterRewriteInput) => {
  const { agent, originalResponse, parameterName, newValue } = input;
  return {
    model: agent.model || MODEL_IDS.BALANCED,
    contents: buildParameterRewritePrompt(agent.name, originalResponse, parameterName, newValue),
    config: {
      systemInstruction: agent.systemInstruction + PERSONA_DISCIPLINE + AGENT_JSON_DIRECTIVE,
      ...getAgentGenerationConfig(0.7),
      responseMimeType: "application/json",
      responseSchema: agentResponseSchema()
    },
  };
};

/** Throws when the model returns nothing. `fullText` is the raw reply. */
export async function rewriteForParameter(
  input: ParameterRewriteInput,
  ai: AIClient,
  cb: { onPartial?: (p: AgentPartial) => void } = {},
): Promise<AgentResult & { fullText: string }> {
  const fullText = await streamAgentReply(ai, buildParameterRewritePayload(input), cb);
  if (!fullText) {
    throw new Error('No response generated');
  }
  return { ...parseAgentReply(fullText), fullText };
}

// --- Deep dive ---

export interface DeepDiveInput {
  agent: EngineAgent;
  previousText: string;
  keyword: string;
}

export const buildDeepDivePayload = (input: DeepDiveInput) => ({
  model: input.agent.model || MODEL_IDS.BALANCED,
  contents: buildDeepDivePrompt(input.previousText, input.keyword),
  config: {
    systemInstruction: input.agent.systemInstruction + PERSONA_DISCIPLINE + AGENT_JSON_DIRECTIVE,
    ...getAgentGenerationConfig(0.7),
    responseMimeType: "application/json",
    responseSchema: agentResponseSchema()
  },
});

export async function deepDive(
  input: DeepDiveInput,
  ai: AIClient,
  cb: { onPartial?: (p: AgentPartial) => void; onUsage?: (usage: TokenUsage) => void } = {},
): Promise<AgentResult> {
  const fullText = await streamAgentReply(ai, buildDeepDivePayload(input), cb);
  return parseAgentReply(fullText);
}

// ---------------------------------------------------------------------------
// Gavel rebuttal (plain text)
// ---------------------------------------------------------------------------

export interface RebuttalInput {
  attacker: EngineAgent;
  targetName: string;
  targetText: string;
}

export const buildRebuttalPayload = (input: RebuttalInput) => ({
  model: input.attacker.model || MODEL_IDS.BALANCED,
  contents: buildRebuttalPrompt(input.attacker.name, input.targetName, input.targetText),
  config: {
    systemInstruction: input.attacker.systemInstruction,
    ...getAgentGenerationConfig(0.7)
  }
});

/** Returns the full rebuttal text. */
export async function streamRebuttal(
  input: RebuttalInput,
  ai: AIClient,
  cb: { onText?: (fullText: string) => void; onUsage?: (usage: TokenUsage) => void } = {},
): Promise<string> {
  const responseStream = await withRetry(() => ai.models.generateContentStream(buildRebuttalPayload(input)));
  const { fullText, usage } = await readStream(responseStream, cb.onText);
  cb.onUsage?.(usage);
  return fullText;
}

// ---------------------------------------------------------------------------
// Debate round: one parallel call per agent, each attacking a flaw.
// ---------------------------------------------------------------------------

export interface DebateRoundInput {
  /** Participating agents, in display order. */
  agents: EngineAgent[];
  /** From getDebateRulesStr. */
  debateRules: string;
  /** The user message under debate. */
  problem: string;
  /** The round's replies so far, with speaker names. */
  council: { name: string; text: string }[];
  /** Each agent's latest tracked stance, by agent id (sessions from before Phase 2 have none). */
  previousStances?: Record<string, AgentStance | undefined>;
}

export const buildDebatePayload = (agent: EngineAgent, debateRules: string, problem: string, councilContext: string, previousStance?: AgentStance) => ({
  model: agent.model || MODEL_IDS.BALANCED,
  contents: buildDebatePrompt(debateRules, agent.name, problem, councilContext, formatPreviousStance(previousStance)),
  config: {
    systemInstruction: agent.systemInstruction + PERSONA_DISCIPLINE + AGENT_JSON_DIRECTIVE,
    ...getAgentGenerationConfig(0.8), // Slightly higher for more spirited debate
    responseMimeType: "application/json",
    responseSchema: agentResponseSchema()
  },
});

/** Resolves when every agent has finished or failed; failures go to onAgentError. */
export async function runDebateRound(
  input: DebateRoundInput,
  ai: AIClient,
  cb: {
    onAgentText?: (agentId: string, p: AgentPartial) => void;
    onAgentDone?: (agentId: string, result: AgentResult) => void;
    onAgentError?: (agentId: string, error: any) => void;
  } = {},
): Promise<void> {
  const councilContext = buildCouncilContext(input.council);
  await Promise.all(input.agents.map(async (agent) => {
    try {
      const payload = buildDebatePayload(agent, input.debateRules, input.problem, councilContext, input.previousStances?.[agent.id]);
      const fullText = await streamAgentReply(ai, payload, { onPartial: (p) => cb.onAgentText?.(agent.id, p) });
      cb.onAgentDone?.(agent.id, parseAgentReply(fullText));
    } catch (error: any) {
      cb.onAgentError?.(agent.id, error);
    }
  }));
}

// ---------------------------------------------------------------------------
// Friction injection: after the convergence check finds the panel agreeing,
// one agent (the minority voice) argues the strongest case against the
// consensus. Runs only when the user asks for it.
// ---------------------------------------------------------------------------

export interface FrictionInput {
  agent: EngineAgent;
  debateRules: string;
  problem: string;
  consensus: string;
  council: { name: string; text: string }[];
  previousStance?: AgentStance;
}

export const buildFrictionPayload = (input: FrictionInput) => ({
  model: input.agent.model || MODEL_IDS.BALANCED,
  contents: buildFrictionPrompt(input.debateRules, input.agent.name, input.problem, input.consensus, buildCouncilContext(input.council), formatPreviousStance(input.previousStance)),
  config: {
    systemInstruction: input.agent.systemInstruction + PERSONA_DISCIPLINE + AGENT_JSON_DIRECTIVE,
    ...getAgentGenerationConfig(0.8),
    responseMimeType: "application/json",
    responseSchema: agentResponseSchema()
  },
});

export async function runFrictionTurn(
  input: FrictionInput,
  ai: AIClient,
  cb: { onPartial?: (p: AgentPartial) => void; onUsage?: (usage: TokenUsage) => void } = {},
): Promise<AgentResult> {
  const fullText = await streamAgentReply(ai, buildFrictionPayload(input), cb);
  const result = parseAgentReply(fullText);
  if (!result.provocation.trim() && !result.fullAnalysis.trim()) throw new Error('Empty response');
  return result;
}
