# Nodus: A Co-Creation Studio for Rigorous Thinking

The most valuable thing an AI tool can do is make your thinking harder, not easier to skip. Nodus is built on that premise.

"What would you rather have? A tool that thinks for you, or a tool that makes you think?" — Advait Sarkar

![Nodus empty state](screenshots/Screenshot%202026-04-24%20145803.png)

### Try it (no API key needed)

- **On Claude:** [Nodus artifact](https://claude.ai/artifact/VihAfgs7LQakMgvBMq8bki). Runs on your own Claude account. Add the free Exa connector for web search (see [Claude Artifact Build](#claude-artifact-build)).
- **On Google AI Studio:** [Nodus app](https://ai.studio/apps/2a995ca8-f342-45df-80d5-5cd60d4959a0). Runs with your Google account.
- **On your computer:** see [Run Locally](#run-locally) (needs a Gemini API key).

## Core Pillars

### 1. The Dynamic War Room (Epistemological Friction)
Rather than simple "AI Arguing" or linear brainstorming, the War Room intentionally induces **Epistemological Friction**. It shatters the echo chamber by pitting distinct, highly-configured cognitive personas against each other. It prioritizes intellectual combat over immediate solutions, moving beyond basic ideation into rigorous **Dialectic Dismantling**.

### 2. The Cognitive Assembly Engine (Synthesis Topology)
Where standard AI provides a basic "Summary," Nodus utilizes strict JSON Schema coercion to generate a structural **Synthesis Topology**. It preserves the extreme edges of a debate by visualizing where agents align and where they violently disagree, tracking points of divergence using interactive charts, rather than collapsing the data into a flattened compromise.

### 3. The Multiverse Engine (Shadow Council / Black Swan)
Linear conversations are fragile. True strategic thinking requires the ability to fork reality and inject disruptive variables. Nodus introduces the **Shadow Council / Black Swan** simulation, an immutable timeline branching engine. The system duplicates the current conversation context, appends a disruptive meta-prompt, and watches how different simulated "expert panels" react to a sudden paradigm shift contextually.

### 4. The Grounded Ledger (Citations & Metadata)
AI hallucinations destroy trust in enterprise environments. An intelligent system must assume its sub-agents will hallucinate. Nodus deploys an automated **Grounded Ledger** (replacing manual "Fact-checking"), performing active tool calling (`googleSearch`) via the Gemini API. It maps streaming grounding metadata to actionable, numbered citations securely embedded within the generated topology for immediate verification.

### 5. Insight Harvester & The Living Document
The gap between reading an insight and acting on an insight should be zero milliseconds. Nodus uses Browser-level DOM Selection APIs to create an Insight Harvester, pulling selected sentences instantly into the Living Canvas. Using custom Whitespace-Agnostic Fuzzy Registration, the system ensures margin comments maintain semantic continuity even as the human performs heavy stylistic refactoring. 

## What Nodus does

- **Multi-agent War Room** — up to 6 cognitive personas (Machiavelli, Carl Sagan, Nietzsche, Nick Bostrom, Milton Friedman...) debate your prompt in parallel. Not sequentially. Simultaneously.
  Each persona argues in a thinker's voice and builds the argument the way they do, drawn from their published work: it takes a position you could prove wrong, keeps facts apart from interpretation, invents no quotes or sources, and says somewhere in its argument what would change its mind.
- **Task Force selector** — curated panels for Career, Life, Product,   Curiosity, Creative. Or Auto-assemble a custom panel from a goal description.
- **Stance tracking & convergence check** — every reply carries the agent's position in plain words, its confidence (how strongly its evidence supports it, 0-100; shown prominently in Lab mode), what would change its mind, and whether it moved. Each card has a stance timeline across rounds. After each round one quick-tier call measures how far the panel agrees; past the threshold (Settings, default 70%) an **Inject friction** button lets the minority voice argue the strongest case against the consensus. The synthesizer reads the tracked stances rather than re-deriving them from prose.
- **The Gavel** — click any agent's output to force a targeted rebuttal from another agent against that specific statement.
- **Shadow Council & Black Swan** — inject a disruptive variable, fork the timeline, compare how the panel responds to a paradigm shift.
- **Cognitive Assembly Engine** — strict JSON schema coercion maps the debate into heatmaps (agent alignment) and radar charts (cognitive axes). 
  Topology of disagreement, not summary of consensus.
- **Synthesis Lenses** — distill output through Conflict (show the cracks), Consensus (find the core), or Executive (bottom line) modes.
- **News Mode** — live Google Search grounding with a source ledger. The system audits its own output against the web.
- **Canvas** — a writing environment where the debate becomes a document. Fuzzy-anchored margin notes survive edits. One-click extraction from 
  debate transcript to draft via browser Selection API. No autocomplete, no AI writing — only provocation.
- **Executive Brief** — every session ends with a downloadable, formatted Markdown artifact.
- **Cognitive Theater** — telemetry and interface theming that signals which mode of thinking is active.
- **Debate Protocols** — Configure the friction before you start. Choose between Open, Oxford Style, or Socratic formats, and set the pushback level from Collaborative to Devil’s Advocate.
- **Strategic Vectors** — The Synthesizer doesn't just summarize; it generates actionable "Next Questions" based on unresolved friction. One-click these "Action Pills" to loop the debate back into the War Room.
- **Session Resolution & Retrospective** — Formalize your thinking. Evaluate sessions based on blind spots uncovered and risk acceptance. Resolved sessions are indexed in your history with satisfaction scores and green-check status.
- **Intelligence Exports** — Generate HTML Reports, or extract your work as a focused markdown brief.

Known rough edges: UI/UX, flow and consistency between desktop and mobile. Contributions welcome.

---

## Run Locally

**Prerequisites:** Node.js 22+ and a Gemini API key.

```bash
npm install
cp .env.example .env   # then set GEMINI_API_KEY
npm run dev            # http://localhost:3000
```

The key is read by `server.ts` only; all Gemini calls are proxied through `/api/gemini/*`. For production: `npm run build && npm start`.

## Claude Artifact Build

The same app also builds as a claude.ai artifact that runs on the viewer's own Claude account: no server, no API key.

```bash
npm run build:claude   # outputs dist-claude/
```

Publish the files in `dist-claude/` as an artifact with the `sample`, `db`, `user`, `downloads` and `mcp` capabilities (`mcp: {servers: [{server: "Exa", tools: ["web_search_exa", "web_fetch_exa"]}]}`).

- **Models:** Fast, Balanced and Deep map to Claude Haiku 5.5, Claude Sonnet 5.5 and Claude Opus 5.5. If a viewer's plan can't use one, Claude answers on the matching tier instead, and the Synthesizer's telemetry shows which model actually answered.
- **Web search:** artifacts can't browse, so News Mode and the Grounded Ledger search through the viewer's free [Exa](https://exa.ai) connector (claude.ai → Settings → Connectors → Exa). Each search sends Exa a query plus the `objective` its tool requires (what to rank first, what to pull out): News Mode asks for recent reporting, fact checks for primary sources. Fact checks also get a `read_pages` tool (`web_fetch_exa`) to read a cited page in full when the excerpts don't settle a claim. Without the connector, News Mode shows "CONNECT EXA", agents answer from model knowledge, and Check Facts says it checked against the model's own knowledge, with no web search.
- **Not in this build:** infographic image generation. Token counts are estimates. Sessions and settings sync to each viewer's private artifact storage.

---

## Technical Overview
*Please see [ARCHITECTURE.md](./ARCHITECTURE.md) and [MANIFESTO.md](./MANIFESTO.md) for deeper implementation details regarding our Fuzzy Matching algorithms and strict JSON Coercion implementations.*