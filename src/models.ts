// Single source of truth for Gemini model IDs.
// Imported by both the browser bundle and server.ts, so keep it dependency-free.

export const MODEL_IDS = {
  FAST: 'gemini-3.1-flash-lite',
  BALANCED: 'gemini-4-hydrogen',
  // Virtual ID: served by gemini-4-hydrogen with thinkingLevel XHIGH (see resolveModelRequest).
  DEEP: 'gemini-4-hydrogen-xhigh',
  // Search-grounded calls (News Mode live context, Grounded Ledger audits).
  GROUNDING: 'gemini-4-hydrogen',
  IMAGE: 'gemini-nano-banana-2.1',
  IMAGE_FALLBACK: 'gemini-3.1-flash-lite-image',
} as const;

// The Claude artifact build keeps the same IDs (so saved sessions work in both
// builds) and maps them to Claude model tiers: quick / default / complex.
const IS_CLAUDE_BUILD = (import.meta as any).env?.MODE === 'claude';

export const MODELS: { id: string; name: string }[] = IS_CLAUDE_BUILD
  ? [
      { id: MODEL_IDS.FAST, name: 'Claude Quick (Fast)' },
      { id: MODEL_IDS.BALANCED, name: 'Claude Default (Balanced)' },
      { id: MODEL_IDS.DEEP, name: 'Claude Complex (Deep Reasoning)' },
    ]
  : [
      { id: MODEL_IDS.FAST, name: 'Gemini 3.1 Flash Lite (Fast)' },
      { id: MODEL_IDS.BALANCED, name: 'Gemini 4 Hydrogen (Balanced)' },
      { id: MODEL_IDS.DEEP, name: 'Gemini 4 Hydrogen (Deep Reasoning)' },
    ];

// Retired / renamed IDs that may still sit in saved settings or sessions.
const LEGACY_MODEL_MAP: Record<string, string> = {
  'gemini-2.5-flash': MODEL_IDS.FAST,
  'gemini-2.5-flash-lite': MODEL_IDS.FAST,
  'gemini-3.1-flash-lite-preview': MODEL_IDS.FAST,
  'gemini-3-flash-preview': MODEL_IDS.BALANCED,
  'gemini-2.5-pro': MODEL_IDS.BALANCED,
  'gemini-3-pro-preview': MODEL_IDS.BALANCED,
  'gemini-3.1-pro-preview': MODEL_IDS.DEEP,
};

export function migrateModelId<T extends string | undefined>(model: T): T | string {
  if (!model) return model;
  const stripped = model.startsWith('models/') ? model.slice('models/'.length) : model;
  return LEGACY_MODEL_MAP[stripped] ?? stripped;
}

/**
 * Maps an app-level model ID (possibly virtual or legacy) to the real API model
 * plus any thinking level it implies.
 */
export function resolveModelRequest(requested: string): { model: string; thinkingLevel?: 'XHIGH' } {
  const model = migrateModelId(requested) as string;
  if (model === MODEL_IDS.DEEP) {
    return { model: MODEL_IDS.BALANCED, thinkingLevel: 'XHIGH' };
  }
  return { model };
}
