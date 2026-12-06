// Types and helpers shared by the engine modules.
//
// The engine never touches React state: functions take plain inputs, an `ai`
// client (getAI() in the app, a recording fake in tests) and callbacks, and
// return results. Errors are thrown for the caller to show.

import { getAI, withStreamTimeout } from '../lib/gemini';
import { extractPartialField } from '../lib/streamExtractor';
import { ATTACHMENT_DIRECTIVE } from './prompts';

export type AIClient = ReturnType<typeof getAI>;

export interface TokenUsage {
  input: number;
  output: number;
}

export interface EngineAttachment {
  data?: string;
  mimeType?: string;
}

export interface EngineMessage {
  id: string;
  roleId: string;
  text: string;
  fullAnalysis?: string;
  attachments?: EngineAttachment[];
}

export interface EngineAgent {
  id: string;
  name: string;
  systemInstruction: string;
  model?: string;
  useSearch?: boolean;
}

/** Resolves a message's roleId to the speaker name shown in transcripts. */
export type NameOf = (roleId: string) => string;

/** What an agent card shows while its JSON reply streams in. */
export interface AgentPartial {
  text: string;
  fullAnalysis: string;
}

/** An agent's tracked position for one reply (Phase 2). Absent in older sessions. */
export interface AgentStance {
  stance: string;
  /** 0-100: how strongly the agent's evidence and argument support the position. */
  confidence: number;
  wouldChangeMindIf: string;
  /** The agent's own report that its position moved since its previous stance. */
  changed: boolean;
}

export interface AgentResult {
  provocation: string;
  fullAnalysis: string;
  stance?: AgentStance;
}

// Temperature is ignored by current Gemini models and absent from the Claude
// runtime, so only the search tool is set here.
export const getAgentGenerationConfig = (_baseTemperature: number, useSearch: boolean = false) => {
  return {
    ...(useSearch ? { tools: [{ googleSearch: {} }] } : {})
  };
};

export const isQuotaError = (error: any): boolean =>
  !!(error?.message?.includes('429') || error?.message?.includes('RESOURCE_EXHAUSTED'));

/** User turn with the attachments of the latest user message (or the given ones) and the prompt. */
export const buildUserContentsWithAttachments = (prompt: string, contextualMessages: EngineMessage[], fallbackAttachments?: EngineAttachment[]) => {
  let attachments = fallbackAttachments || [];
  if (!attachments.length) {
    const userMsg = [...contextualMessages].reverse().find(m => m.roleId === 'user');
    if (userMsg && userMsg.attachments) attachments = userMsg.attachments;
  }
  const parts: any[] = [];
  if (attachments.length > 0) {
    attachments.forEach(att => {
      if (att.data && att.mimeType) {
        parts.push({
          inlineData: { mimeType: att.mimeType, data: att.data }
        });
      }
    });
    parts.push({ text: ATTACHMENT_DIRECTIVE });
  }
  parts.push({ text: prompt });
  return [{ role: 'user', parts }];
};

/** Card text while an agent's `{provocation, full_analysis}` JSON is still streaming. */
export const agentPartial = (fullText: string): AgentPartial => {
  const partialProvocation = extractPartialField(fullText, 'provocation');
  const partialAnalysis = extractPartialField(fullText, 'full_analysis');
  const hasJsonFields = !!partialProvocation || fullText.includes('"provocation"');
  return {
    text: hasJsonFields ? (partialProvocation || "...") : fullText,
    fullAnalysis: partialAnalysis
  };
};

export interface StreamResult {
  fullText: string;
  usage: TokenUsage;
  groundingChunks: any[];
}

/**
 * Reads a response stream to the end. `onText` gets the accumulated text after
 * each chunk that carries text. Usage is the last usage block seen.
 */
export async function readStream(stream: AsyncIterable<any>, onText?: (fullText: string) => void): Promise<StreamResult> {
  let fullText = '';
  let inputTokens = 0;
  let outputTokens = 0;
  let groundingChunks: any[] = [];
  for await (const chunk of withStreamTimeout(stream)) {
    if (chunk.text) {
      fullText += chunk.text;
      onText?.(fullText);
    }
    if (chunk.usageMetadata) {
      inputTokens = chunk.usageMetadata.promptTokenCount || 0;
      outputTokens = chunk.usageMetadata.candidatesTokenCount || 0;
    }
    const candidate = chunk.candidates?.[0];
    if (candidate?.groundingMetadata?.groundingChunks) {
      groundingChunks = [...groundingChunks, ...candidate.groundingMetadata.groundingChunks];
    }
  }
  return { fullText, usage: { input: inputTokens, output: outputTokens }, groundingChunks };
}
