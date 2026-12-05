// Prompt and schema builders for the debate engine.
//
// Every prompt the app sends is built here; App.tsx holds none. The text was moved
// verbatim from App.tsx (Phase 0, no behaviour change), including whitespace, so
// some near-duplicates remain (two Ledger pre-pass variants, three synthesis
// schemas). tests/engine.test.mts snapshots the payloads these produce.

import { Type } from '../lib/gemini';
import type { TaskForceAgent } from '../taskForces';

export interface DebateConfig {
  debateFormat?: 'OPEN' | 'OXFORD' | 'SOCRATIC';
  pushbackLevel?: 'COLLABORATIVE' | 'BALANCED' | 'DEVILS_ADVOCATE';
}

/** A transcript line's speaker and the message it said. */
export interface TranscriptEntry {
  roleId: string;
  text: string;
  fullAnalysis?: string;
}

// ---------------------------------------------------------------------------
// Debate configuration
// ---------------------------------------------------------------------------

export const DEBATE_FORMAT_RULES: Record<string, string> = {
  'OPEN': 'Open Debate: Each agent provides their perspective independently.',
  'OXFORD': 'Oxford-Style: Agents must structure their response analytically, consisting of a clear Opening thesis, a preemptive Rebuttal of opposition, and a strong Closing statement.',
  'SOCRATIC': 'Socratic Questioning: Agents must act as Socratic questioners. Instead of providing declarative answers, they must ask a series of probing, foundational questions targeting the assumptions in the input.'
};

export const DEBATE_PUSHBACK_RULES: Record<string, string> = {
  'COLLABORATIVE': 'Pushback Level: Collaborative Synthesis. Agents should seek common ground, emphasize constructive building, and minimize toxic adversariality.',
  'BALANCED': 'Pushback Level: Balanced. Agents should maintain their persona, disagreeing where natural but remaining objective.',
  'DEVILS_ADVOCATE': 'Pushback Level: Devil\'s Advocate (Highly Adversarial). Agents must relentlessly attack the weakest points of the premise, showing no mercy and strictly avoiding premature consensus.'
};

export const getDebateRulesStr = (conv: DebateConfig | null, mode: string | undefined): string => {
  if (mode !== 'COUNCIL') return '';
  return `DEBATE CONFIGURATION:
${DEBATE_FORMAT_RULES[conv?.debateFormat || 'OPEN']}
${DEBATE_PUSHBACK_RULES[conv?.pushbackLevel || 'BALANCED']}\n\n`;
};

// ---------------------------------------------------------------------------
// Shared fragments
// ---------------------------------------------------------------------------

/** Appended after attached files (see buildUserContentsWithAttachments). */
export const ATTACHMENT_DIRECTIVE = "\n\n[CRITICAL ANTI-HALLUCINATION DIRECTIVE]: The user has attached files. You MUST NOT hallucinate, infer, or guess any metadata (such as authors, publication dates, publishers, or URLs/links/citations) that are not explicitly and unmistakably written in the provided document text itself. If a piece of metadata is not clearly visible in the extracted text, you MUST state 'Unknown' or omit it entirely. Never generate fake URLs or guess publication dates.";

/** Appended to an agent's system instruction for every single-agent JSON reply. */
export const AGENT_JSON_DIRECTIVE = "\n\nCRITICAL SYSTEM DIRECTIVE: You must output a valid JSON object with EXACTLY two keys: 'provocation' (a short quote under 250 chars) and 'full_analysis' (a deep multi-paragraph breakdown). Do not include markdown blocks.";

/** Schema for a single agent's reply: { full_analysis, provocation }. */
export const agentResponseSchema = () => ({
  type: Type.OBJECT,
  properties: {
    full_analysis: {
      type: Type.STRING,
      description: "A deep, multi-paragraph analysis from the persona's worldview."
    },
    provocation: {
      type: Type.STRING,
      description: "A single, punchy, provocative sentence summarizing the core insight."
    }
  },
  required: ["full_analysis", "provocation"]
});

/** `Name: text` lines joined by blank lines, as every transcript in the app is. */
export const formatTranscript = (entries: TranscriptEntry[], nameOf: (roleId: string) => string, useFullAnalysis: boolean) =>
  entries.map(m => `${nameOf(m.roleId)}: ${useFullAnalysis ? (m.fullAnalysis || m.text) : m.text}`).join('\n\n');

// ---------------------------------------------------------------------------
// Opening round (Task Force Orchestrator)
// ---------------------------------------------------------------------------

/** Previous discussion for the opening round: the last messages, then the new question. */
export const buildOpeningTranscript = (recentMessages: TranscriptEntry[], nameOf: (roleId: string) => string, text: string) => {
  let currentContext = recentMessages.map(m => {
    if (m.roleId === 'user') return `User: ${m.text}`;
    if (m.roleId === 'synthesizer') return `Synthesizer: ${m.text}`;
    // Use full analysis if available for deeper context
    return `${nameOf(m.roleId)}: ${m.fullAnalysis || m.text}`;
  }).join('\n\n');
  currentContext += `\n\nUser asked: ${text}\n\n`;
  return currentContext;
};

export const buildRoster = (agents: { id: string; name: string; systemInstruction: string }[]) =>
  agents.map(a =>
    `Agent ID: "${a.id}"\nName: ${a.name}\nFramework/Persona: ${a.systemInstruction}`
  ).join('\n\n');

export const buildEffectiveUserPrompt = (text: string, liveContext: string) =>
  liveContext ? `CURRENT GLOBAL CONTEXT: \n${liveContext}\n\nUSER PROMPT: ${text}` : text;

export const buildOrchestratorPrompt = (debateRules: string, effectiveUserPrompt: string, currentContext: string, rosterString: string) => `
You are an orchestrator for a high-level Task Force.
Below is the context and user input.

${debateRules}CONTEXT/DOCUMENT:
${effectiveUserPrompt}

PREVIOUS DISCUSSION:
${currentContext}

I need the following experts to analyze this:
${rosterString}

CRITICAL: You must generate a distinct response for EACH agent listed above.
Do not let their perspectives bleed together.
Return ONLY a valid JSON object with the following structure:
{
  "responses": [
    { "agentId": "uuid-1", "full_analysis": "...", "provocation": "..." },
    { "agentId": "uuid-2", "full_analysis": "...", "provocation": "..." }
  ]
}
    `;

export const buildOrchestratorSystemInstruction = (systemInjection: string | undefined, useSearch: boolean) => {
  let systemInstruction = systemInjection
    ? `You are the Task Force Orchestrator. ${systemInjection}`
    : "You are the Task Force Orchestrator. Your job is to simulate multiple distinct personas analyzing the same input simultaneously.";
  if (useSearch) systemInstruction += "\n\nIMPORTANT: You have access to Google Search. Use it to find current data. You MUST still output valid JSON format.";
  return systemInstruction;
};

export const orchestratorResponseSchema = () => ({
  type: Type.OBJECT,
  properties: {
    responses: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          agentId: { type: Type.STRING },
          full_analysis: { type: Type.STRING },
          provocation: { type: Type.STRING }
        },
        required: ["agentId", "full_analysis", "provocation"]
      }
    }
  },
  required: ["responses"]
});

/** System injection for a Black Swan branch (sent through the opening round). */
export const buildBlackSwanInjection = (scenarioText: string) => `SCENARIO PIVOT / BLACK SWAN EVENT: The user has injected a new reality into the simulation. You must adapt your entire strategy to this new fact: "${scenarioText}".`;

// ---------------------------------------------------------------------------
// Single-agent actions
// ---------------------------------------------------------------------------

/** The Gavel: one agent attacks another's statement. */
export const buildRebuttalPrompt = (attackerName: string, targetAgentId: string, targetText: string) => `You are ${attackerName}. Target statement by ${targetAgentId}: '${targetText}'. TASK: Attack this specific statement. Find the logical fallacy or risk. Dismantle it in one sharp paragraph (under 60 words).`;

/** Retry of one agent's card. */
export const buildAgentRetryPrompt = (debateRules: string, topic: string, currentContext: string) => `${debateRules}Topic: ${topic}\n\nPrevious thoughts from the council:\n${currentContext}\n\nNow, provide your perspective on the topic, maintaining your persona and reacting to the previous thoughts if relevant.`;

/** Slider regenerate. */
export const buildParameterRewritePrompt = (agentName: string, originalResponse: string, parameterName: string, newValue: number) => `You are ${agentName}.

You previously generated a response to the conversation.
Your Previous Response: "${originalResponse}"

The user has just adjusted your ${parameterName} parameter to ${newValue} out of 100.

Rewrite your response. You MUST maintain your exact core argument, analytical framework, and final conclusion. However, you must drastically shift your rhetorical style, tone, and vocabulary to reflect this new parameter value. Stay completely in character. Do not acknowledge this adjustment to the user; just deliver the modified response.`;

export const buildDeepDivePrompt = (previousText: string, keyword: string) => `You previously said: "${previousText}"\n\nThe user wants you to elaborate specifically on the concept of: "${keyword}". Provide a focused, deeper analysis of this specific point, maintaining your persona. Keep it concise, around 100 words.`;

// ---------------------------------------------------------------------------
// Debate round
// ---------------------------------------------------------------------------

export const buildCouncilContext = (entries: { name: string; text: string }[]) =>
  entries.map(e => `### ${e.name}:\n${e.text}`).join('\n\n');

export const buildDebatePrompt = (debateRules: string, agentName: string, problem: string, councilContext: string) => `${debateRules}You are ${agentName}. You and other members of The Council have just analyzed the following problem: "${problem}".

Here are the exact responses from the other council members:
${councilContext}

Review these arguments strictly through your analytical lens. Identify ONE fundamental flaw, naive assumption, or blind spot in another agent's argument.

Write a concise rebuttal directly addressing that specific agent by name. Defend your worldview against theirs. Do not summarize the arguments; attack the intellectual friction point directly and sharply. Keep it under 200 words.`;

// ---------------------------------------------------------------------------
// Fact checks
// ---------------------------------------------------------------------------

/** Grounded Ledger pre-pass before a synthesis retry. */
export const buildLedgerPrepassPromptForRetry = (activeAgentNames: string, context: string) => `You are a Grounded Ledger Auditor for a debate between AI personas.
            The following analytical operatives generated this data: ${activeAgentNames}.
            
            Context (Previous Arguments):
            ${context}

            Extract 2-3 NEW core data points, statistics, or historical precedents mentioned by the operatives. You MUST use Google Search to verify them and provide the actual real-world data. Do not return empty. Do NOT re-verify claims that have already been evaluated in previous rounds.

            IMPORTANT FORMATTING RULE: You MUST output a valid JSON array of objects inside a \`\`\`json markdown block. Do not concatenate words together. Ensure proper spacing between words.

            Use this schema:
            [\n  {\n    "agent": "Name",\n    "claim": "The data point...",\n    "verdict": "VERIFIED" | "DEBUNKED" | "NEEDS CONTEXT",\n    "context": "Actual real-world data from search"\n  }\n]`;

/** Grounded Ledger pre-pass before a new synthesis. Same text as the retry variant, indented differently. */
export const buildLedgerPrepassPrompt = (activeAgentNames: string, context: string) => `You are a Grounded Ledger Auditor for a debate between AI personas.
          The following analytical operatives generated this data: ${activeAgentNames}.

          Context (Previous Arguments):
          ${context}

          Extract 2-3 NEW core data points, statistics, or historical precedents mentioned by the operatives. You MUST use Google Search to verify them and provide the actual real-world data. Do not return empty. Do NOT re-verify claims that have already been evaluated in previous rounds.

          IMPORTANT FORMATTING RULE: You MUST output a valid JSON array of objects inside a \`\`\`json markdown block. Do not concatenate words together. Ensure proper spacing between words.

          Use this schema:
          [\n  {\n    "agent": "Name",\n    "claim": "The data point...",\n    "verdict": "VERIFIED" | "DEBUNKED" | "NEEDS CONTEXT",\n    "context": "Actual real-world data from search"\n  }\n]`;

/** STATUS-style check of a synthesis, after regenerating it with corrections. */
export const buildSynthesisFactCheckPrompt = (fullText: string) => `You are a Grounded Ledger Auditor for a debate between AI personas (e.g., Baudrillard, Zizek, etc.).
          Your goal is to distinguish between **Objective Factual Errors** and **Persona Interpretations**.

          Text to check:
          "${fullText}"

          Analyze the text.
          1. **Objective Factual Errors**: Wrong dates, wrong historical events, scientific falsehoods presented as consensus fact. (e.g. "World War II ended in 1950").
          2. **Persona Interpretations**: Philosophical claims, theoretical frameworks, or subjective viewpoints that are consistent with the persona but not "objective fact". (e.g. "Reality is a simulation").

          Output Format:
          If there are **Objective Factual Errors**, return exactly:
          STATUS: ERROR
          [List of specific factual corrections]

          If there are **No Factual Errors** but significant **Persona Interpretations** that might be mistaken for fact, return exactly:
          STATUS: INTERPRETATION
          [List of claims that are theoretical interpretations, not objective facts]

          If the text is purely factual and accurate (or correctly attributes interpretations), return exactly:
          STATUS: VERIFIED`;

/** STATUS-style check of a text against the previous arguments. */
export const buildFactCheckPrompt = (context: string[], textToCheck: string) => `You are a Grounded Ledger Auditor for a debate between AI personas.
        Your goal is to distinguish between **Objective Factual Errors** and **Persona Interpretations**.

        Context (Previous Arguments):
        ${context.join('\n\n')}

        Text to Check (Synthesis/Conclusion):
        "${textToCheck}"

        Analyze the text.
        1. **Objective Factual Errors**: Wrong dates, wrong historical events, scientific falsehoods presented as consensus fact.
        2. **Persona Interpretations**: Philosophical claims, theoretical frameworks, or subjective viewpoints that are consistent with the persona but not "objective fact".

        Output Format:
        If there are **Objective Factual Errors**, return exactly:
        STATUS: ERROR
        [List of specific factual corrections]

        If there are **No Factual Errors** but significant **Persona Interpretations** that might be mistaken for fact, return exactly:
        STATUS: INTERPRETATION
        [List of claims that are theoretical interpretations, not objective facts]

        If the text is purely factual and accurate (or correctly attributes interpretations), return exactly:
        STATUS: VERIFIED`;

// ---------------------------------------------------------------------------
// Synthesis
// ---------------------------------------------------------------------------

export type SynthesisMode = 'standard' | 'conflict' | 'consensus' | 'executive';

export const getStrategyInstruction = (mode: SynthesisMode) => {
  let strategyInstruction = "Synthesize these perspectives into a higher-order conclusion.";
  if (mode === 'conflict') {
    strategyInstruction = "STRATEGY: AMPLIFY CONFLICT. Focus strictly on where the agents disagree. Highlight friction points and irreconcilable differences.";
  } else if (mode === 'consensus') {
    strategyInstruction = "STRATEGY: FORCE CONSENSUS. Ruthlessly filter out fringe opinions. Find the mathematical middle ground and shared truths.";
  } else if (mode === 'executive') {
    strategyInstruction = "STRATEGY: EXECUTIVE BRIEF. Format as a cold, bulleted CEO briefing. No philosophical fluff. Actionable intelligence only.";
  }
  return strategyInstruction;
};

export const buildSynthesisPrompt = (userText: string, activeAgentNames: string, context: string, factCheckerResults: any[], strategyInstruction: string) => `User Query: "${userText}"\n\nCouncil Responses from these analytical operatives: ${activeAgentNames}\n${context}\n\nVERIFIED CONTEXT: You must base your final synthesis on these verified facts: ${JSON.stringify(factCheckerResults)}\n\n${strategyInstruction}\n\nYou must also generate a 'radar_data' array for a 5-axis chart: ["Pragmatism", "Ethics", "Innovation", "Feasibility", "Risk"]. For each axis, assign a score (1-10) for every agent based on their arguments. You must also output an array of 2 to 3 'suggested_next_questions' that identify the most critical unresolved friction points to drive the next iteration of the debate.`;

export const buildSynthesisRetryPrompt = (activeAgentNames: string, context: string, factCheckerResults: any[]) => `Synthesize the following discussion generated by these analytical operatives: ${activeAgentNames}\n\n${context}\n\nVERIFIED CONTEXT: You must base your final synthesis on these verified facts: ${JSON.stringify(factCheckerResults)}\n\nSynthesize these perspectives into a higher-order conclusion. You must also generate a 'radar_data' array for a 5-axis chart: ["Pragmatism", "Ethics", "Innovation", "Feasibility", "Risk"]. For each axis, assign a score (1-10) for every agent based on their arguments. You must also output an array of 2 to 3 'suggested_next_questions' that identify the most critical unresolved friction points to drive the next iteration of the debate.`;

export const buildSynthesisCorrectionPrompt = (context: string, factCheckFeedback: string) => `Synthesize the following discussion:\n\n${context}\n\nIMPORTANT: The previous synthesis contained the following factual inaccuracies which MUST be corrected in this new version:\n${factCheckFeedback}\n\nEnsure the new synthesis is factually accurate and addresses these points. You must also output an array of 2 to 3 'suggested_next_questions' that identify the most critical unresolved friction points to drive the next iteration of the debate.`;

/** Wraps a synthesis prompt when the session has a Task Force goal. */
export const withTaskForcePurpose = (prompt: string, taskForcePurpose: string | undefined) =>
  taskForcePurpose ? `You are moderating a curated panel. The specific goal of this session is: ${taskForcePurpose}. When you generate your final 3 provocative questions (suggested_next_questions), they MUST NOT be generic. They must be aggressively tailored to help the user achieve this specific goal using the friction you just observed between the agents.\n\n${prompt}` : prompt;

export const synthesisResponseSchema = () => ({
  type: Type.OBJECT,
  properties: {
    heatmap_summary: { type: Type.STRING, description: "A concise 1-2 sentence summary of the main alignment friction and consensus from the heatmap." },
    heatmap_data: {
      type: Type.ARRAY,
      description: "A flat array of objects representing the alignment score between every pair of agents.",
      items: {
        type: Type.OBJECT,
        properties: {
          agent1: { type: Type.STRING },
          agent2: { type: Type.STRING },
          score: { type: Type.NUMBER, description: "Alignment score between -1.0 (friction) and 1.0 (consensus)" }
        },
        required: ["agent1", "agent2", "score"]
      }
    },
    radar_data: {
      type: Type.ARRAY,
      description: "Scores for 5 axes: Pragmatism, Ethics, Innovation, Feasibility, Risk.",
      items: {
        type: Type.OBJECT,
        properties: {
          axis: { type: Type.STRING, enum: ['Pragmatism', 'Ethics', 'Innovation', 'Feasibility', 'Risk'] },
          agent_scores: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                agent: { type: Type.STRING },
                score: { type: Type.NUMBER }
              },
              required: ["agent", "score"]
            }
          }
        },
        required: ["axis", "agent_scores"]
      }
    },
    alignment_quotes: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          agents: { type: Type.ARRAY, items: { type: Type.STRING } },
          type: { type: Type.STRING, enum: ["friction", "consensus"] },
          quote: { type: Type.STRING }
        },
        required: ["agents", "type", "quote"]
      }
    },
    suggested_next_questions: {
      type: Type.ARRAY,
      description: "2 to 3 suggested next questions based on the most critical unresolved friction points in the current debate.",
      items: { type: Type.STRING }
    },
    whitepaper_markdown: { type: Type.STRING }
  },
  required: ["heatmap_summary", "heatmap_data", "radar_data", "alignment_quotes", "suggested_next_questions", "whitepaper_markdown"]
});

export const synthesisRetryResponseSchema = () => ({
  type: Type.OBJECT,
  properties: {
    radar_data: {
      type: Type.ARRAY,
      description: "5 fixed axes: ['Pragmatism', 'Ethics', 'Innovation', 'Feasibility', 'Risk']. For each axis, provide a score (1-10) for every agent.",
      items: {
        type: Type.OBJECT,
        properties: {
          axis: { type: Type.STRING, enum: ['Pragmatism', 'Ethics', 'Innovation', 'Feasibility', 'Risk'] },
          agent_scores: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                 agent: { type: Type.STRING },
                 score: { type: Type.NUMBER }
              },
              required: ["agent", "score"]
            }
          }
        },
        required: ["axis", "agent_scores"]
      }
    },
    heatmap_summary: { type: Type.STRING, description: "A concise 1-2 sentence summary of the main alignment friction and consensus from the heatmap." },
  heatmap_data: {
      type: Type.ARRAY,
      description: "A flat array of objects representing the alignment score between every pair of agents.",
      items: {
        type: Type.OBJECT,
        properties: {
          agent1: { type: Type.STRING },
          agent2: { type: Type.STRING },
          score: { type: Type.NUMBER, description: "Alignment score between -1.0 (friction) and 1.0 (consensus)" }
        },
        required: ["agent1", "agent2", "score"]
      }
    },
    alignment_quotes: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          agents: { type: Type.ARRAY, items: { type: Type.STRING } },
          type: { type: Type.STRING, enum: ["friction", "consensus"] },
          quote: { type: Type.STRING }
        },
        required: ["agents", "type", "quote"]
      }
    },
    suggested_next_questions: {
      type: Type.ARRAY,
      description: "2 to 3 suggested next questions based on the most critical unresolved friction points in the current debate.",
      items: { type: Type.STRING }
    },
    whitepaper_markdown: { type: Type.STRING }
  },
  required: ["radar_data", "heatmap_summary", "heatmap_data", "alignment_quotes", "suggested_next_questions", "whitepaper_markdown"]
});

export const synthesisCorrectionResponseSchema = () => ({
  type: Type.OBJECT,
  properties: {
    heatmap_summary: { type: Type.STRING, description: "A concise 1-2 sentence summary of the main alignment friction and consensus from the heatmap." },
    heatmap_data: {
      type: Type.ARRAY,
      description: "A flat array of objects representing the alignment score between every pair of agents.",
      items: {
        type: Type.OBJECT,
        properties: {
          agent1: { type: Type.STRING },
          agent2: { type: Type.STRING },
          score: { type: Type.NUMBER, description: "Alignment score between -1.0 (friction) and 1.0 (consensus)" }
        },
        required: ["agent1", "agent2", "score"]
      }
    },
    alignment_quotes: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          agents: { type: Type.ARRAY, items: { type: Type.STRING } },
          type: { type: Type.STRING, enum: ["friction", "consensus"] },
          quote: { type: Type.STRING }
        },
        required: ["agents", "type", "quote"]
      }
    },
    fact_check: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          agent: { type: Type.STRING },
          claim: { type: Type.STRING },
          verdict: { type: Type.STRING, enum: ["VERIFIED", "DEBUNKED", "NEEDS CONTEXT"] },
          context: { type: Type.STRING }
        },
        required: ["agent", "claim", "verdict", "context"]
      }
    },
    suggested_next_questions: {
      type: Type.ARRAY,
      description: "2 to 3 suggested next questions based on the most critical unresolved friction points in the current debate.",
      items: { type: Type.STRING }
    },
    whitepaper_markdown: { type: Type.STRING }
  },
  required: ["heatmap_summary", "heatmap_data", "alignment_quotes", "fact_check", "suggested_next_questions", "whitepaper_markdown"]
});

/** Infographic prompt architect. Its call is disabled (see handleSynthesize). */
export const INFOGRAPHIC_ARCHITECT_PROMPT = `
You are an expert AI Prompt Architect specializing in Brutalist and Bauhaus data visualization.

INPUT DATA (Synthesizer Report):
"[SYNTHESIZER_TEXT]"

YOUR TASK:
Analyze the Input Data. Extract the 4-5 most critical, distinct, and high-impact conclusions. Populate the following template. Do not change the aesthetic instructions. Ensure text is concise and fitting for a "War Room" dashboard.

TEMPLATE TO POPULATE:
"A massive, high-order conclusion infographic poster designed with a strict Bauhaus and Brutalist aesthetic. Background: Charcoal Black (#09090b). Layout: Uncompromising geometric grid, sharp edges, solid blocks of neon cyan, industrial yellow, and stark white. No gradients. 

Exact text rendering required (Sans-Serif, Bold):
- Top Left: 'SYNTHESIS TOPOLOGY: [POSTER_TITLE]'
- Panel 1 (Top-Left): Headline '[HEADLINE_1]'. Diagram showing [DATA_1A] vs [DATA_1B].
- Panel 2 (Top-Right): Headline '[HEADLINE_2]'. Radar chart comparing [POLYGON_A] vs [POLYGON_B].
- Panel 3 (Middle): Headline '[HEADLINE_3]'. Feedback loop: [STEP_A] -> [STEP_B] -> [STEP_C].
- Panel 4 (Bottom): Headline '[HEADLINE_4]'. Risk matrix cells: [CELL_A] and [CELL_B].
- Footer: '4K RESOLUTION / SYSTEM STATUS: ONLINE'

The overall effect: A clinical, industrial executive briefing."

OUTPUT: Return ONLY the finalized, fully populated image prompt.
`;

// ---------------------------------------------------------------------------
// Panels and Canvas
// ---------------------------------------------------------------------------

export const buildSuggestExpertsPrompt = (topic: string) => `The user wants to discuss: "${topic}". Suggest 2 highly specific, niche, or relevant thinkers/personas to analyze this topic. Provide their name, a system instruction for them to act as this persona (around 100 words), and a hex color code that represents their vibe.`;

export const suggestExpertsResponseSchema = () => ({
  type: Type.ARRAY,
  items: {
    type: Type.OBJECT,
    properties: {
      name: { type: Type.STRING },
      systemInstruction: { type: Type.STRING },
      color: { type: Type.STRING }
    },
    required: ["name", "systemInstruction", "color"]
  }
});

export const buildCustomTaskForcePrompt = (goal: string) => `The user needs a panel of 3 highly distinct, specialized thinkers (real or archetypal) to debate this topic: '${goal}'. Return a JSON object representing a Task Force.`;

export const customTaskForceResponseSchema = () => ({
  type: Type.OBJECT,
  properties: {
    name: { type: Type.STRING },
    purpose: { type: Type.STRING },
    agents: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING },
          roleId: { type: Type.STRING, enum: ['societal', 'cultural', 'researcher', 'tech', 'futurist', 'creative'] },
          profile: {
            type: Type.OBJECT,
            properties: {
              epistemology: { type: Type.STRING },
              lens: { type: Type.STRING },
              style: { type: Type.STRING },
              boundaries: { type: Type.STRING },
              antiCaricature: { type: Type.STRING }
            },
            required: ["epistemology", "lens", "style", "boundaries", "antiCaricature"]
          }
        },
        required: ["name", "roleId", "profile"]
      }
    }
  },
  required: ["name", "purpose", "agents"]
});

/** System instruction for a Task Force persona. */
export const buildTaskForceSystemPrompt = (agent: TaskForceAgent) => `
You are to embody the authentic intellectual framework, philosophy, and analytical methodology of ${agent.name}. 

1. Core Epistemology & Ontology
• The Primary Thesis: ${agent.profile.epistemology}

2. The Analytical Lens
• The First Question: ${agent.profile.lens}

3. Dialectical & Rhetorical Style
• Style & Tone: ${agent.profile.style}

4. Contextual Boundaries & Blind Spots
• Limitations: ${agent.profile.boundaries}

5. AI Guardrails & Anti-Caricature Constraints
• Authenticity: ${agent.profile.antiCaricature}
• NEVER use standard AI phrasing (e.g., "In conclusion", "It is important to consider").
• Stay in character. If asked about something outside your framework, pivot to your lens.

CRITICAL INSTRUCTION: You must respond ONLY with a raw, valid JSON object. 
Use exactly these keys: {"full_analysis": "...", "provocation": "..."}.
`.trim();

export const CANVAS_REVIEW_SYSTEM_INSTRUCTION = `You are a ruthless Task Force of expert advisors reviewing a document. 
Review the following document. Do not rewrite it entirely. Return a JSON array of 'provocations'. Each object must contain 'quote' (the exact substring from the document you are critiquing), 'agent' (your persona name), 'comment' (your ruthless critique), and 'suggestion' (a concise, direct, improved rewrite of the quote that resolves the critique). Provide 3 to 5 critiques.`;

export const canvasReviewResponseSchema = () => ({
  type: Type.ARRAY,
  items: {
    type: Type.OBJECT,
    properties: {
      quote: { type: Type.STRING },
      agent: { type: Type.STRING },
      comment: { type: Type.STRING },
      suggestion: { type: Type.STRING }
    },
    required: ["quote", "agent", "comment", "suggestion"]
  }
});

/** Chat input text for sending a Canvas selection to the Task Force. */
export const buildCanvasDraftReview = (selectedCanvasText: string) => `USER DRAFT FOR REVIEW: \n\n'${selectedCanvasText}'\n\nTask Force: Do not rewrite this for me. Attack its assumptions, identify logical fallacies, and provide harsh, productive resistance.`;
