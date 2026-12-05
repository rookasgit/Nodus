# Tests

No API key or network needed; both suites fake the AI backend.

- `npm run test:gemini`: runs `server.ts` with `@google/genai` mocked (`mock-genai.mjs`) and checks the browser client against it: generate, SSE streaming, keepalives during long thinking, grounding passthrough, image fallback, live context, token counts, errors, model-ID migration.
- `npm run test:claude`: builds `dist-claude/`, serves it under a sub-path, and drives it in Chromium with a fake `window.claude` runtime (`sample`, `db`, `user`, `downloads`, and `mcp` with a fake Exa connector). Covers the debate, News Mode search, fact-check tool use, synthesis, named models and the tier-fallback display, exports, per-user storage and restore, and the "CONNECT EXA" state.

`test:claude` needs Playwright with Chromium (`npm i -D playwright && npx playwright install chromium` on a PC; Claude Code cloud sessions already have it).
