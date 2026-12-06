// Fact checks: the Grounded Ledger pre-pass that runs before synthesis, and the
// STATUS-style checks of a finished text.

import { withRetry } from '../lib/gemini';
import { resilientJSONParse } from '../utils/jsonParser';
import { MODEL_IDS } from '../models';
import { AIClient, EngineMessage, NameOf, buildUserContentsWithAttachments, getAgentGenerationConfig } from './shared';
import { buildFactCheckPrompt, buildLedgerPrepassPrompt, formatTranscript } from './prompts';

export type FactCheckStatus = 'verifying' | 'verified' | 'warning' | 'error' | 'interpretation';

export interface Source {
  title: string;
  url: string;
}

// ---------------------------------------------------------------------------
// Grounded Ledger pre-pass
// ---------------------------------------------------------------------------

export interface LedgerPrepassInput {
  activeAgentNames: string[];
  context: string;
  /** Messages whose latest user turn supplies the attachments. */
  attachmentMessages: EngineMessage[];
}

export interface LedgerPrepassResult {
  /** Claims with verdicts, Empiricist claims removed. */
  results: any[];
  sources: Source[];
}

export const buildLedgerPrepassPayload = (input: LedgerPrepassInput) => {
  const prompt = buildLedgerPrepassPrompt(input.activeAgentNames.join(', '), input.context);
  return {
    model: MODEL_IDS.BALANCED,
    contents: buildUserContentsWithAttachments(prompt, input.attachmentMessages),
    config: {
      tools: [{ googleSearch: {} }],
      ...getAgentGenerationConfig(0.2, true)
    }
  };
};

export async function runLedgerPrepass(input: LedgerPrepassInput, ai: AIClient): Promise<LedgerPrepassResult> {
  const factCheckResponse = await withRetry(() => ai.models.generateContent(buildLedgerPrepassPayload(input)));

  const parsedResults = resilientJSONParse(factCheckResponse.text || '[]') || [];
  const results = parsedResults.filter((f: any) => !f.agent?.toLowerCase().includes('empiricist'));

  // Extract grounding metadata (sources)
  const groundingMetadata = factCheckResponse.candidates?.[0]?.groundingMetadata;
  const sources = groundingMetadata?.groundingChunks?.map((chunk: any) => ({
    title: chunk.web?.title || 'Source',
    url: chunk.web?.uri
  })).filter((s: any) => s.url) || [];

  return { results, sources };
}

// ---------------------------------------------------------------------------
// STATUS checks
// ---------------------------------------------------------------------------

/** Maps a `STATUS: ...` reply to the card's fact-check state. */
export const parseFactCheckStatus = (factCheckText: string): { status: FactCheckStatus; text?: string } => {
  let status: FactCheckStatus = 'warning';
  let displayText: string | undefined = factCheckText;

  if (factCheckText.includes('STATUS: VERIFIED')) {
    status = 'verified';
    displayText = undefined;
  } else if (factCheckText.includes('STATUS: INTERPRETATION')) {
    status = 'interpretation';
    displayText = factCheckText.replace('STATUS: INTERPRETATION', '').trim();
  } else if (factCheckText.includes('STATUS: ERROR')) {
    status = 'warning'; // Keep as warning for errors to show alert icon
    displayText = factCheckText.replace('STATUS: ERROR', '').trim();
  }
  return { status, text: displayText };
};

export interface FactCheckInput {
  /** The text under check (a synthesis whitepaper). */
  textToCheck: string;
  /** The arguments it summarizes. */
  contextMessages: EngineMessage[];
  nameOf: NameOf;
  /** Messages whose latest user turn supplies the attachments. */
  attachmentMessages: EngineMessage[];
}

export const buildFactCheckPayload = (input: FactCheckInput) => ({
  model: MODEL_IDS.BALANCED,
  contents: buildUserContentsWithAttachments(
    buildFactCheckPrompt(formatTranscript(input.contextMessages, input.nameOf, true), input.textToCheck),
    input.attachmentMessages,
  ),
  config: {
    tools: [{ googleSearch: {} }],
    ...getAgentGenerationConfig(0.2, true)
  }
});

/** Separates factual errors from persona interpretations, with search. */
export async function checkFacts(input: FactCheckInput, ai: AIClient) {
  const factCheckResponse = await withRetry(() => ai.models.generateContent(buildFactCheckPayload(input)));
  return parseFactCheckStatus(factCheckResponse.text?.trim() || '');
}
