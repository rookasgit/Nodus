// Web search for the Claude artifact build. The artifact sandbox has no network
// access and Claude's `sample` cannot browse, so search goes through the
// viewer's own Exa connector on claude.ai (free tier, no API key), via the
// artifact runtime's `mcp` capability. The artifact declares it as
// {mcp: {servers: [{server: "Exa", tools: ["web_search_exa", "web_fetch_exa"]}]}}.
//
// web_search_exa requires an `objective` beside the query (what to rank first and
// what to pull out). web_fetch_exa reads full pages when search excerpts are too thin.
//
// If the viewer has not connected Exa, every function here degrades to "no
// search" and the UI says how to turn it on.

import { IS_CLAUDE_ARTIFACT, useCapability } from './platform';

export const SEARCH_CONNECTOR = { server: 'Exa', tool: 'web_search_exa' } as const;
export const FETCH_TOOL = 'web_fetch_exa';
/** Default search objective: Exa ranks by it and pulls what it names into the excerpts. */
export const DEFAULT_OBJECTIVE =
  'Rank primary sources first (official data, original reporting, the study or document itself) over aggregators and opinion. Pull exact figures, dates and who said them.';
export const SEARCH_SETUP_HINT =
  'Web search needs the free Exa connector: on claude.ai open Settings → Connectors, add Exa, then reload Nodus.';

export interface WebSource {
  title: string;
  url: string;
}

export interface WebSearchResult {
  query: string;
  /** Result text for the model to read (trimmed). */
  text: string;
  sources: WebSource[];
}

type McpError = { code?: string; message?: string };

const MAX_RESULT_CHARS = 12000;
let availability: Promise<boolean> | null = null;
let fetchAvailable = false;
type Fields = { query: string; count?: string; objective?: string };
let queryField: Promise<Fields> | null = null;

/** True when the viewer can run the search connector in this view. */
export function isWebSearchAvailable(): Promise<boolean> {
  if (!IS_CLAUDE_ARTIFACT) return Promise.resolve(false);
  if (!availability) {
    availability = (async () => {
      const mcp = await useCapability<any>('mcp');
      if (!mcp) return false;
      try {
        const { servers } = await mcp.listTools(SEARCH_CONNECTOR.server);
        const server = (servers || []).find((s: any) => s.server === SEARCH_CONNECTOR.server);
        if (!server || server.authStatus === 'needs_reauth') return false;
        const names = (server.tools || []).map((t: any) => t.name);
        fetchAvailable = names.includes(FETCH_TOOL);
        return names.includes(SEARCH_CONNECTOR.tool);
      } catch {
        return false;
      }
    })();
  }
  return availability;
}

/** True when the connector also offers the page reader (call after isWebSearchAvailable). */
export function isWebFetchAvailable(): boolean {
  return fetchAvailable;
}

/** Find the tool's query/count/objective argument names from its schema (asked once). */
function resolveFields(mcp: any): Promise<Fields> {
  if (!queryField) {
    queryField = (async () => {
      try {
        const desc = await mcp.describeTool(SEARCH_CONNECTOR.server, SEARCH_CONNECTOR.tool);
        const props: Record<string, any> = desc?.inputSchema?.properties || {};
        const names = Object.keys(props);
        const query =
          names.find((n) => /^(query|q|search|searchQuery|search_query)$/i.test(n)) ||
          (desc?.inputSchema?.required || []).find((n: string) => props[n]?.type === 'string') ||
          'query';
        const count = names.find((n) => /^(numResults|num_results|count|limit|maxResults|max_results)$/i.test(n));
        const objective = names.find((n) => /^objective$/i.test(n));
        return { query, count, objective };
      } catch {
        // Schema not readable before the viewer allows the connector: use Exa's
        // current names (objective is required there).
        queryField = null;
        return { query: 'query', count: 'numResults', objective: 'objective' };
      }
    })();
  }
  return queryField;
}

/** Pull titled links out of whatever shape the connector returns. */
function extractSources(payload: unknown, text: string): WebSource[] {
  const out: WebSource[] = [];
  const seen = new Set<string>();
  const add = (url: unknown, title: unknown) => {
    if (typeof url !== 'string' || !url.startsWith('https://') || seen.has(url)) return;
    seen.add(url);
    out.push({ url, title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 200) : new URL(url).hostname });
  };

  const walk = (v: any, depth = 0) => {
    if (!v || depth > 4) return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
    if (typeof v === 'object') {
      if (typeof v.url === 'string') add(v.url, v.title ?? v.name);
      for (const value of Object.values(v)) if (value && typeof value === 'object') walk(value, depth + 1);
    }
  };
  walk(payload);

  if (out.length === 0) {
    // Text results, e.g. "Title: ...\nURL: https://..." blocks.
    const lines = text.split('\n');
    let lastTitle = '';
    for (const line of lines) {
      const t = line.match(/^\s*(?:#+\s*)?Title:\s*(.+)$/i);
      if (t) { lastTitle = t[1]; continue; }
      for (const m of line.matchAll(/https:\/\/[^\s)\]>"']+/g)) {
        add(m[0].replace(/[.,;]+$/, ''), lastTitle);
        lastTitle = '';
      }
    }
  }
  return out.slice(0, 10);
}

function payloadText(result: any): string {
  const blocks = (result?.content || []).filter((b: any) => b?.type === 'text').map((b: any) => b.text);
  if (blocks.length) return blocks.join('\n\n');
  const p = result?.payload;
  return typeof p === 'string' ? p : JSON.stringify(p ?? '');
}

/** Run one web search. Resolves null when search is unavailable or fails. */
export async function webSearch(query: string, numResults = 6, signal?: AbortSignal, objective = DEFAULT_OBJECTIVE): Promise<WebSearchResult | null> {
  const q = query.replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!q || !(await isWebSearchAvailable())) return null;
  const mcp = await useCapability<any>('mcp');
  if (!mcp) return null;
  const fields = await resolveFields(mcp);
  const input: Record<string, unknown> = { [fields.query]: q };
  if (fields.count) input[fields.count] = numResults;
  if (fields.objective) input[fields.objective] = objective.replace(/\s+/g, ' ').trim().slice(0, 1000) || DEFAULT_OBJECTIVE;
  try {
    const result = await mcp.callTool(SEARCH_CONNECTOR.server, SEARCH_CONNECTOR.tool, input, signal ? { signal } : undefined);
    const text = payloadText(result);
    return { query: q, text: text.slice(0, MAX_RESULT_CHARS), sources: extractSources(result?.payload, text) };
  } catch (e) {
    const err = e as McpError;
    if (err?.code === 'server_not_connected' || err?.code === 'needs_reauth' || err?.code === 'not_in_manifest' || err?.code === 'not_granted') {
      availability = Promise.resolve(false); // stop trying for this view
    }
    console.warn('Web search failed:', err?.code || e, err?.message || '');
    return null;
  }
}

/** Read full pages (https only, up to 3). Resolves null when the reader is unavailable or fails. */
export async function webFetch(urls: string[], maxCharacters = 4000, signal?: AbortSignal): Promise<WebSearchResult | null> {
  const list = [...new Set(urls.map((u) => String(u).trim()).filter((u) => u.startsWith('https://')))].slice(0, 3);
  if (!list.length || !(await isWebSearchAvailable()) || !fetchAvailable) return null;
  const mcp = await useCapability<any>('mcp');
  if (!mcp) return null;
  try {
    const result = await mcp.callTool(SEARCH_CONNECTOR.server, FETCH_TOOL, { urls: list, maxCharacters }, signal ? { signal } : undefined);
    const text = payloadText(result);
    return { query: list.join(' '), text: text.slice(0, MAX_RESULT_CHARS), sources: extractSources(result?.payload, text) };
  } catch (e) {
    const err = e as McpError;
    if (err?.code === 'not_in_manifest' || err?.code === 'not_granted') fetchAvailable = false;
    console.warn('Page fetch failed:', err?.code || e, err?.message || '');
    return null;
  }
}

/** Gemini-style grounding metadata, so the app's source lists work unchanged. */
export function toGroundingMetadata(sources: WebSource[]) {
  return { groundingChunks: sources.map((s) => ({ web: { uri: s.url, title: s.title } })) };
}

/** Pick a search query out of the app's prompt formats. */
export function deriveSearchQuery(text: string): string {
  const patterns = [
    /USER PROMPT:\s*([\s\S]{3,400}?)(?:\n\n|$)/,
    /User Query:\s*"([^"]{3,400})"/,
    /^Topic:\s*(.{3,400})$/m,
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m) return m[1].trim();
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}
