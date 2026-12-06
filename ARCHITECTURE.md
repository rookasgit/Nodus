# Nodus Systems Architecture

Nodus is built as an experimental, client-side heavy React Co-Creation Studio, powered entirely by Google's Gemini API via `@google/genai`. Unlike standard chat wrappers, Nodus treats the LLM primarily as an *engine for distinct cognitive state models*, prioritizing branching, iteration, and rigorous synthesis over general-purpose answers.

## Tech Stack Overview
* **Framework:** React 19 / Vite / TypeScript
* **Styling:** Tailwind CSS + Framer Motion (for viewport transitions/animations).
* **Charts/Viz:** `recharts` (for the Spectrum Radar) and `echarts-for-react` (for Alignment Heatmaps), mapping structured LLM output to visualization components.
* **LLM Engine:** `@google/genai` 3.x, called only from `server.ts`. The browser talks to `/api/gemini/*` (generate, SSE stream, image, live-context, count-tokens), so the API key never ships in the client bundle. Model lineup lives in `src/models.ts`: Gemini 3.1 Flash Lite (Fast), Gemini 4 Hydrogen (Balanced), Gemini 4 Hydrogen with `thinkingLevel: XHIGH` (Deep Reasoning), and Nano Banana 2.1 (falling back to 3.1 Flash Lite Image) for infographics. Retired model IDs in saved settings/sessions are migrated on load.
* **Claude Artifact Target:** `vite build --mode claude` swaps the backend: `src/lib/claudeProvider.ts` translates the same Gemini-shaped payloads into calls to the claude.ai artifact runtime's `sample` capability (Fast/Balanced/Deep map to quick/default/complex tiers; JSON schemas become prompt instructions). `src/lib/cloudStore.ts` mirrors sessions and settings to per-user `db` storage, and `src/lib/platform.ts` gates features the backend lacks (web search, image generation) and routes exports through the `downloads` capability.
* **Fuzzy Matching:** Custom Whitespace-Agnostic Fuzzy Registration (regex-based) for resilient document anchoring.
* **Persistence:** idb-keyval (IndexedDB) for high-capacity, non-blocking session storage and local-first migration.

---

## Core Systems & Implementation Details

### 0. The Engine Layer (`src/engine/`)
All AI logic lives outside the React tree. `App.tsx` handlers are thin wrappers: they set state, call an engine function, and apply the result. Engine functions take plain inputs (agents, messages, settings, mode), an `ai` client (`getAI()`, so both builds route the same way) and callbacks (`onText`, `onPartial`/`onAgentText`, `onUsage`, `onFactCheckSources`), and return results; they never touch React state.
* `prompts.ts`: every prompt and response schema the app sends. `App.tsx` contains no prompt text.
* `debate.ts`: the opening round (by default one call per persona, in parallel, each with its own persona, model and search setting, and none seeing the others' answers; "Quick opening" in Settings keeps the single combined Task Force Orchestrator call), the debate round (one parallel call per agent), the Gavel rebuttal, card retry, deep dive and slider rewrite.
* `factCheck.ts`: the Grounded Ledger pre-pass, and the **Check Facts** button's `STATUS:` check of a finished synthesis (with search, the round's arguments and its attachments). A flagged synthesis offers **Regenerate with Corrections**.
* `synthesis.ts`: one `synthesize()` for a new synthesis, a retry (same mode, same pipeline) and a regeneration with fact-check corrections (skips the pre-pass, keeps the previous verified facts).
* `canvas.ts` (Task Force review of a draft) and `panels.ts` (suggested experts, generated Task Forces, generated persona prompts for Add Thinker / Edit Persona, Black Swan scenarios). The modals call these; no component calls the AI directly.
* `shared.ts`: the `ai` client type, stream reading, attachments, partial-JSON card text.

Custom and Task Force agents (`custom-*` ids) are resolved through `resolveAgent()` in `App.tsx` for every action (debate, Gavel, retry, deep dive, slider), so they speak with their own persona and name; `getActiveAgent()` alone returns a copy of the User persona for those ids.

**Personas.** Every persona body (`agents.ts`, `taskForces.ts`, generated cards) is a *method card*: what it examines first (`METHOD:`), what it accepts as evidence, its typical objection, and when it should concede. A named thinker's card opens with `personaLens()`: a lens drawn from that person's published work (listed as anchor works), not an impersonation, with no invented quotes. Cards carry no format, length or JSON instructions. The call site adds `PERSONA_DISCIPLINE` (take a falsifiable position, name what you reject, keep facts apart from interpretation, end with "What would change my mind") and `AGENT_JSON_DIRECTIVE` (the one output contract); the orchestrator includes the discipline once and wraps each persona in an `<agent>` block marked as description, not instruction. Sliders add a `SETTING:` line only outside the 30-70 band and never preset a conclusion; Shadow Council wraps the edited, slider-adjusted card. The persona editors show the card or the saved edit, never the rendered text. Older stored personas have their baked-in JSON contract stripped on load (`stripLegacyOutputContract`). `tests/personas.test.mts` snapshots every persona text in `tests/personas.snap.json`.

`tests/engine.test.mts` drives each function with a fake `ai` that records payloads; `tests/engine-payloads.snap.json` holds the exact payloads, so a prompt or schema change shows up as a reviewable diff.

### 1. Multi-Agent Orchestration & The War Room
The foundation of the application sits in `appMode === 'LAB'` or `appMode === 'COUNCIL'`. Instead of passing user queries to a massive monolithic prompt, Nodus orchestrates arrays of distinct `CustomAgent` objects.
* Each agent object carries its own `systemInstruction`, parameters, and deterministic constraints.
* In parallel, Nodus maps the prompt across the selected active agents, invoking `ai.models.generateContentStream` for each. Each card streams, fails and retries on its own; a card whose call is queued shows "waiting…" until it starts.
* **Panel models** (Settings): Uniform (one model for every persona), Mixed (Fast, Balanced and Deep spread across the personas' methods, two of each, from `MIXED_PANEL_MODELS`) or Custom (per persona). Different models disagree more than one model playing every role. The telemetry's "Models that answered" list shows what ran, in both builds: the Gemini server returns the model it used.
* **Black Swan Engine / Gavel:** Agents can specifically target statements from other streams. If an agent "Gavel" is clicked, Nodus sends the target card's position and argument (delimited as data) to the attacking agent, which must quote the phrase it targets and say why it fails, or say that it holds.

### 2. Strict JSON Coercion (`responseSchema`)
Whenever a multi-part process requires parsing, Nodus utilizes strict `responseMimeType: "application/json"` combined with explicit JSON definitions in `responseSchema`.
* **The Synthesizer Panel:** The synthesis stage forces the LLM to output specific keys: `heatmap_data` (agent-to-agent alignment arrays), `radar_data` (numerical mapping on specific cognitive axes), `alignment_quotes`, and a `whitepaper_markdown`.
* **Deterministic Fallback:** Where search integrations prevent the Gemini API from using `responseMimeType`, the system employs a resilient `try/catch` and regex-based string extraction to manually rip the payload out of standard markdown formatting.
* **Strategic Looping:** The responseSchema now includes suggested_next_questions: string[]. These are parsed and rendered as ActionPills that feed back into the main orchestrator to maintain conversation momentum.

### 3. The Canvas Editor & Fuzzy Anchoring
Traditional AI "Reviewers" break entirely if the user alters the text containing the targeted margin comment. Nodus uses a custom implementation in `src/components/CanvasEditor.tsx`.
* **Fuzzy Engine:** Utilizing raw indices checks with a fallback to resilient regular expressions. Unlike standard Git-style diffing, Nodus's fuzzy anchoring is optimized for 'Semantic Continuity'—it ensures that the intellectual intent of the AI's critique remains visible even if the user performs heavy stylistic refactoring.
* **Whitespace & Punctuation Agnostic:** Our custom algorithmic helper strips `/\W/g` (non-word characters) from the AI's "Quote." It then searches the mutable Markdown string for blocks of text containing those exact letters in sequence, regardless of how the user formats, spaces, or punctuates the string subsequently. It prevents margin highlights from disconnecting while writing contextually around the critique.
* **Metacognitive State:** Each margin note retains a status (`active`, `dismissed`, `integrated`), allowing the user to filter the UI locally as they push through a draft.

### 4. Insight Harvester Tooling (DOM Selection)
Standard UX often relies on clunky modals. Instead, Nodus binds directly to browser DOM behaviors:
* **Extractor Overload:** It tracks `window.getSelection()`. When the mouse un-clicks (`onMouseUp`), Nodus checks if the range originates inside `chat-messages-container`.
* **Floating Context:** Using the bounds retrieved from `getBoundingClientRect()`, it anchors a floating `[ EXTRACT TO CANVAS ]` node globally above the text to immediately transpose insights into the document state.

### 5. The Grounded Ledger
Because Multi-Agent simulations can drift off base reality, the `Synthesizer` phase invokes a background check using Google's Search Tool.
* **Metadata Extraction:** While iterating over `generateContentStream` chunks, the function checks for `chunk.candidates[0]?.groundingMetadata?.groundingChunks`.
* **Source Ledger Visualization:** This raw array of search items is transformed, mapped to respective host domains (`new URL(src.url).hostname`), tied to Google's Favicon fetcher, and injected dynamically beneath the generated Whitepaper to provide a high-contrast **Grounded Ledger**.

### 6. State Architecture & The Conversation Tree
Nodus utilizes a non-linear state model to support its Timeline Branching (Multiverse) feature.
Immutable History Trees: Conversations are not stored as flat arrays. Instead, they are structured as a forest of trees where each node contains a parentId. Branching a timeline creates a deep-copy of the current path and initializes a new branch node, preventing state-leakage between parallel "realities."
Cumulative Context Passing: To ensure agents in the "War Room" are aware of each other, Nodus employs a cumulative context strategy. Each agent's generation is appended to a temporary ephemeralContext that is passed to the subsequent agent in the queue, simulating a real-time "listening" environment.

### 7. Meta-Prompting & Agent Hydration
Nodus uses a "Prompt-to-Prompt" architecture for its Auto-Task Force feature. When a user defines a goal, a high-temperature 'Director' prompt is invoked to generate the JSON definitions (name, persona, baseInstruction) for three specialized agents. These are then dynamically hydrated into the React state as CustomAgent components.

### 8. Session Persistence & Evaluation Logic
Nodus has migrated from localStorage to an IndexedDB-backed Session Manager. This allows for large-scale conversation trees without hitting browser quota limits.
State Hydration: A specialized hook performs a one-time migration of legacy JSON strings from localStorage into structured IDB records.
Retrospective Metadata: Session resolution data (satisfaction scores and grounding answers) is stored as a SessionRetrospective object within the session payload, ensuring that the "utility" of a thought-exercise is indexed alongside the content.
Failsafe Exports: The export engine utilizes Blob APIs and navigator.clipboard fallbacks to ensure that even in restricted iframe environments, users can extract their Intellectual Property.

## Philosophy of Design
All systems inside Nodus are designed to prevent the platform from doing the work *for* the author. By extracting discrete citations, highlighting specific friction graphs, and allowing the human to write and reflow text around AI constraints smoothly, it operates as an exoskeleton rather than an autopilot. 
