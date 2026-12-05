// Build-target switches and host helpers.
//
// `npm run build`         -> Gemini build (AI Studio / Node server, calls /api/gemini/*)
// `npm run build:claude`  -> Claude artifact build (claude.ai, calls Claude via the
//                            artifact runtime's `sample` capability; no server, no key)

// Optional chaining: under Node (server.ts, tests) import.meta.env is undefined.
export const IS_CLAUDE_ARTIFACT = import.meta.env?.MODE === 'claude';

/** What the active AI backend can do. UI hides features the backend lacks. */
export const AI_FEATURES = {
  // Web search (News Mode live context, sourced Grounded Ledger). In the Claude
  // build it runs through the viewer's Exa connector, when connected (see webSearch.ts).
  webSearch: true,
  // Infographic poster generation
  imageGeneration: !IS_CLAUDE_ARTIFACT,
};

type ClaudeRuntime = { use: (name: string) => Promise<any> };

/** Resolve a claude.ai artifact capability, or null outside an artifact. */
export async function useCapability<T = any>(name: string): Promise<T | null> {
  const runtime = (window as any).claude as ClaudeRuntime | undefined;
  if (!IS_CLAUDE_ARTIFACT || !runtime?.use) return null;
  try {
    return (await runtime.use(name)) ?? null;
  } catch {
    return null;
  }
}

/**
 * Offer a generated file to the user. In the artifact sandbox direct downloads
 * are blocked, so it goes through the `downloads` capability; elsewhere it uses
 * a normal <a download>.
 */
export async function saveFile(filename: string, data: string, mimeType = 'text/plain'): Promise<boolean> {
  if (IS_CLAUDE_ARTIFACT) {
    const downloads = await useCapability<{ save: (r: { filename: string; data: string }) => Promise<unknown> }>('downloads');
    if (downloads) {
      try {
        await downloads.save({ filename, data });
        return true;
      } catch (e: any) {
        if (e?.code !== 'declined') console.warn('Download failed:', e?.code, e?.message);
        return false;
      }
    }
    // No downloads capability in this view: fall back to the clipboard.
    try {
      await navigator.clipboard.writeText(data);
      console.info(`${filename} copied to clipboard (downloads unavailable here).`);
      return true;
    } catch {
      return false;
    }
  }

  const blob = new Blob([data], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return true;
}

/** localStorage that never throws (it can be missing in sandboxed frames). */
export const safeStorage = {
  getItem(key: string): string | null {
    try { return localStorage.getItem(key); } catch { return null; }
  },
  setItem(key: string, value: string): void {
    try { localStorage.setItem(key, value); } catch { /* unavailable */ }
  },
  removeItem(key: string): void {
    try { localStorage.removeItem(key); } catch { /* unavailable */ }
  },
};
