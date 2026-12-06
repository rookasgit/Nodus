// Panel builders: suggested experts, generated Task Forces, generated persona
// cards (Add Thinker / Edit Persona windows) and Black Swan scenarios.

import { withRetry } from '../lib/gemini';
import { MODEL_IDS } from '../models';
import type { TaskForce } from '../taskForces';
import { AIClient, EngineMessage, NameOf, TokenUsage, readStream } from './shared';
import {
  buildBlackSwanScenarioPrompt, buildCustomTaskForcePrompt, buildFallbackPersonaPrompt, buildPanelSummary,
  buildPersonaCardPrompt, buildSuggestExpertsPrompt, customTaskForceResponseSchema, formatTranscript,
  suggestExpertsResponseSchema,
} from './prompts';

export interface ExpertSuggestion {
  name: string;
  systemInstruction: string;
  color: string;
}

/** A current panelist, so suggestions add a method the panel lacks. */
export interface PanelMember {
  name: string;
  systemInstruction: string;
}

export const buildSuggestExpertsPayload = (topic: string, panel: PanelMember[]) => ({
  model: MODEL_IDS.DEEP,
  contents: buildSuggestExpertsPrompt(topic, buildPanelSummary(panel)),
  config: {
    responseMimeType: "application/json",
    responseSchema: suggestExpertsResponseSchema()
  }
});

export async function suggestExperts(topic: string, panel: PanelMember[], ai: AIClient): Promise<ExpertSuggestion[]> {
  const response = await withRetry(() => ai.models.generateContent(buildSuggestExpertsPayload(topic, panel)));
  return JSON.parse(response.text || '[]');
}

export const buildCustomTaskForcePayload = (goal: string) => ({
  model: MODEL_IDS.DEEP,
  contents: buildCustomTaskForcePrompt(goal),
  config: {
    responseMimeType: "application/json",
    responseSchema: customTaskForceResponseSchema()
  }
});

/** The generated Task Force; the caller assigns its id. */
export async function generateCustomTaskForce(goal: string, ai: AIClient): Promise<TaskForce> {
  const response = await ai.models.generateContent(buildCustomTaskForcePayload(goal));
  const text = response.text;
  if (!text) throw new Error("No response from AI");
  return JSON.parse(text) as TaskForce;
}

// ---------------------------------------------------------------------------
// Persona card for a named thinker
// ---------------------------------------------------------------------------

export const buildPersonaPromptPayload = (name: string) => ({
  model: MODEL_IDS.DEEP,
  contents: buildPersonaCardPrompt(name),
});

/** The generated persona card, or '' when the model returns nothing. */
export async function generatePersonaPrompt(name: string, ai: AIClient): Promise<string> {
  const response = await withRetry(() => ai.models.generateContent(buildPersonaPromptPayload(name)));
  return response.text || '';
}

/** A one-line persona for when generation fails or returns nothing. */
export const fallbackPersonaPrompt = buildFallbackPersonaPrompt;

// ---------------------------------------------------------------------------
// Black Swan scenario
// ---------------------------------------------------------------------------

export const buildBlackSwanScenarioPayload = (messages: EngineMessage[], nameOf: NameOf) => ({
  model: MODEL_IDS.DEEP,
  contents: buildBlackSwanScenarioPrompt(formatTranscript(messages, nameOf, false)),
});

/** Streams a suggested scenario; returns the full text. */
export async function suggestBlackSwan(
  messages: EngineMessage[],
  nameOf: NameOf,
  ai: AIClient,
  cb: { onText?: (fullText: string) => void; onUsage?: (usage: TokenUsage) => void } = {},
): Promise<string> {
  const responseStream = await withRetry(() => ai.models.generateContentStream(buildBlackSwanScenarioPayload(messages, nameOf)));
  const { fullText, usage } = await readStream(responseStream, cb.onText);
  cb.onUsage?.(usage);
  return fullText;
}
