# Tests

No API key or network needed; every suite fakes the AI backend.

- `npm run test:engine`: unit tests for `src/engine/` with a fake `ai` client that records every payload. Checks payload shapes (models, schemas, search tools, prompts) and the results each function returns, then compares all payloads with `engine-payloads.snap.json`. After an intended prompt or schema change, rerun with `UPDATE_SNAPSHOTS=1` and review the snapshot diff. It also runs `personas.test.mts`, which checks every persona text (Council and Lab thinkers at slider 0/50/100 with Shadow Council off and on, and every built-in Task Force agent) for the method-card shape, lens framing, no output contract and word count, and compares them with `personas.snap.json`.
- `npm run test:gemini`: runs `server.ts` with `@google/genai` mocked (`mock-genai.mjs`) and checks the browser client against it: generate, SSE streaming, keepalives during long thinking, grounding passthrough, the model that answered, image fallback, live context, token counts, errors, model-ID migration.
- `npm run test:claude`: builds `dist-claude/`, serves it under a sub-path, and drives it in Chromium with a fake `window.claude` runtime (`sample`, `db`, `user`, `downloads`, and `mcp` with a fake Exa connector that enforces Exa's live schemas: `web_search_exa` rejects a call without `objective`). Covers the independent opening (one call per persona) and the Quick opening, Mixed panel models, the debate, News Mode search (with its objective), fact-check tool use (`web_search` with the model's objective, `read_pages` over https URLs only), synthesis, Check Facts and Regenerate with Corrections, named models and the tier-fallback display, exports, per-user storage and restore, and the "CONNECT EXA" state.

`test:claude` needs Playwright with Chromium (`npm i -D playwright && npx playwright install chromium` on a PC; Claude Code cloud sessions already have it).

CI (`.github/workflows/ci.yml`) runs lint, both builds and all three suites on every push and pull request. A `v*` tag also attaches `nodus-ai-studio.zip` and a zipped `dist-claude/` to a GitHub Release.
