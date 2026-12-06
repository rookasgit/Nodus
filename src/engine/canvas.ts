// Canvas: Task Force review of the user's draft (margin notes).

import { AIClient } from './shared';
import { CANVAS_REVIEW_SYSTEM_INSTRUCTION, canvasReviewResponseSchema } from './prompts';

export interface ReviewNote {
  quote: string;
  agent: string;
  comment: string;
  suggestion: string;
}

export const buildCanvasReviewPayload = (canvasText: string, model: string) => ({
  model,
  contents: canvasText,
  config: {
    systemInstruction: CANVAS_REVIEW_SYSTEM_INSTRUCTION,
    responseMimeType: "application/json",
    responseSchema: canvasReviewResponseSchema()
  }
});

/** Returns the critiques, or null when the reply is empty or not an array. */
export async function reviewDraft(canvasText: string, model: string, ai: AIClient): Promise<ReviewNote[] | null> {
  const response = await ai.models.generateContent(buildCanvasReviewPayload(canvasText, model));
  const text = response.text;
  if (text) {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      return parsed.map((item: any) => ({
        quote: item.quote,
        agent: item.agent,
        comment: item.comment,
        suggestion: item.suggestion
      }));
    }
  }
  return null;
}
