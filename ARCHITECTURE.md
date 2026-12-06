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
* `stance.ts`: stance tracking (Phase 2). Reads each reply's stance keys, and runs the convergence check: one quick-tier call that scores every pair of stances for agreement (0-100); the mean and the minority voice (lowest mean agreement) are computed locally. `debate.ts` holds the friction turn (`runFrictionTurn`).
* `shared.ts`: the `ai` client type, stream reading, attachments, partial-JSON card text.

Custom and Task Force agents (`custom-*` ids) are resolved through `resolveAgent()` in `App.tsx` for every action (debate, Gavel, retry, deep dive, slider), so they speak with their own persona and name; `getActiveAgent()` alone returns a copy of the User persona for those ids.

**Personas.** Every named persona is a voiced simulation built from that thinker's published work. A card opens with `personaLens()` (anchor works, "speak in their voice", no invented quotations, no views they are not on record for), then a `STRUCTURE:` line (how this thinker builds an argument: where they start, how they move, where they land) and a `VOICE:` line (register, rhythm, characteristic turns). Example: the Curtis lens opens on one obscure documented episode, cuts to a second strand and widens out, in documentary narration; Bostrom states the terms, lays out scenarios and puts rough probabilities on them. Task Force profiles carry an optional `structure`; when it is missing, `buildTaskForceSystemPrompt` asks the model to build the argument the way that thinker does in their own work. Generated cards (Add Thinker, custom Task Forces) must supply a structure too. Cards carry no format, length or JSON instructions. The call site adds `PERSONA_DISCIPLINE` and `AGENT_JSON_DIRECTIVE` (the one output contract); the orchestrator includes the discipline once and wraps each persona in an `<agent>` block marked as description, not instruction.

*Why the discipline is about substance, not shape.* An earlier version made every persona open by testing the premise, label "interpretation, not fact" and close with a "What would change my mind" paragraph. Live runs showed the voices converging on that template: swap the names and the answers still read the same. `PERSONA_DISCIPLINE` now keeps the substance (answer the question, take a position, push against something, keep facts apart from interpretation in your own words, invent no quotes, and say in one woven-in sentence what would prove you wrong) and its `SHAPE` rule hands the form to each persona's STRUCTURE and VOICE: no stock opening, no labels, no closing formula, and "if your answer could be swapped with another panelist's by changing the name, rewrite it."

Sliders add a `SETTING:` line only outside the 30-70 band and never preset a conclusion; Shadow Council wraps the edited, slider-adjusted card. The persona editors show the card or the saved edit, never the rendered text. Older stored personas have their baked-in JSON contract stripped on load (`stripLegacyOutputContract`). `tests/personas.test.mts` snapshots every persona text in `tests/personas.snap.json` and checks the voice framing, STRUCTURE/VOICE lines and word counts.

`tests/engine.test.mts` drives each function with a fake `ai` that records payloads; `tests/engine-payloads.snap.json` holds the exact payloads, so a prompt or schema change shows up as a reviewable diff.

**Stance tracking.** Every persona JSON reply (opening in both modes, debate, retry, deep dive, slider rewrite, friction) carries four keys beside the argument: `stance` (the position restated plainly, so positions can be compared), `confidence` (0-100, defined as how strongly the evidence and argument support the position, not how sure the agent feels), `would_change_mind_if` and `stance_changed_from_previous`. They are schema fields, not prose: the `SHAPE` rule keeps the argument in the persona's own form, and the falsifier also stays one woven-in sentence there. In Socratic mode `stance` names the assumption the agent thinks is weakest. The debate prompt gives each agent its previous stance explicitly. The Gavel stays plain text and has no stance. Messages store `stance`; sessions without it render as before.

*Convergence and friction.* After the opening round and each debate round, `checkConvergence` runs in the background (one quick-tier call; Settings → Convergence Check, on by default, threshold 70%). The result is stored on the round's last message and shown as a strip under the round. Past the threshold the strip offers **Inject friction**: the minority agent argues the strongest case against the consensus (persona-review c-5) as a new card under a "Friction Injection" divider. Friction runs only when the user presses the button (Rokas, 2026-12-06: detect on, inject manual). Synthesis receives each agent's latest stance and the latest pairwise agreement (`buildTrackedStancesBlock`) and is told to base the heatmap and radar on them.

### 1. Multi-Agent Orchestration & The War Room
The foundation of the application sits in `appMode === 'LAB'` or `appMode === 'COUNCIL'`. Instead of passing user queries to a massive monolithic prompt, Nodus orchestrates arrays of distinct `CustomAgent` objects.
* Each agent object carries its own `systemInstruction`, parameters, and deterministic constraints.
* In parallel, Nodus maps the prompt across the selected active agents, invoking `ai.models.generateContentStream` for each. Each card streams, fails and retries on its own; a card whose call is queued shows "waiting…" until it starts.
* **Panel models** (Settings): Uniform (one model for every persona), Mixed (Fast, Balanced and Deep spread across the personas' methods, two of each, from `MIXED_PANEL_MODELS`) or Custom (per persona). Different models disagree more than one model playing every role. The telemetry's "Models that answered" list shows what ran, in both builds: the Gemini server returns the model it used.
* **Roster:** in a Task Force session the roster lists the panel; Council thinkers who are not on it sit in a collapsed "not on this panel" section, so the list stays short and names are not repeated.
* **Telemetry:** token totals are counted per app session and snapshotted onto each synthesis message when it finishes, so the panel under a synthesis survives a reload; a synthesis saved before the snapshot existed shows no panel rather than zeros. The Claude artifact cannot read token usage, so it estimates from text length (characters / 4) and labels the totals as estimates.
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
