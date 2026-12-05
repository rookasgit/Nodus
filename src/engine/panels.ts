// Panel builders: suggested experts and generated Task Forces.

import { withRetry } from '../lib/gemini';
import { MODEL_IDS } from '../models';
import type { TaskForce } from '../taskForces';
import { AIClient } from './shared';
import { buildCustomTaskForcePrompt, buildSuggestExpertsPrompt, customTaskForceResponseSchema, suggestExpertsResponseSchema } from './prompts';

export interface ExpertSuggestion {
  name: string;
  systemInstruction: string;
  color: string;
}

export const buildSuggestExpertsPayload = (topic: string) => ({
  model: MODEL_IDS.DEEP,
  contents: buildSuggestExpertsPrompt(topic),
  config: {
    responseMimeType: "application/json",
    responseSchema: suggestExpertsResponseSchema()
  }
});

export async function suggestExperts(topic: string, ai: AIClient): Promise<ExpertSuggestion[]> {
  const response = await withRetry(() => ai.models.generateContent(buildSuggestExpertsPayload(topic)));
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
