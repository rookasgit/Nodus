// E2E for the Claude artifact build with a fake window.claude runtime.
const { chromium } = require('playwright');
const http = require('http'); const fs = require('fs'); const path = require('path');
const ROOT = path.resolve(__dirname, '../dist-claude');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
// Serve under a sub-path to prove relative asset URLs work
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (!p.startsWith('/artifact/')) { res.writeHead(404); return res.end('outside artifact path: ' + p); }
  p = p.slice('/artifact/'.length) || 'index.html';
  const f = path.join(ROOT, p);
  if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
}).listen(3456);

const DB = new Map(); const calls = []; const downloads = []; const searches = [];
const fakeRuntime = () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const allText = (input) => typeof input === 'string' ? input : input.map(t => t.content).join('\n');
  const sample = async (input, opts = {}) => {
    const text = allText(input);
    await window.__log({ model: opts.model, effort: opts.effort, hasTools: !!opts.tools, toolNames: opts.tools ? opts.tools.map(t => t.name) : undefined, liveCtx: text.includes('CURRENT GLOBAL CONTEXT'), webResults: text.includes('WEB SEARCH RESULTS'), tier: opts.modelTier, cache: opts.cache, turns: Array.isArray(input) ? input.length : 1, head: text.slice(0, 120), hasRole: text.includes('ROLE AND INSTRUCTIONS'), wantsJson: text.includes('OUTPUT FORMAT'), noWeb: text.includes('no web access'), opening: text.includes('<question>') && !text.includes('<positions>') && !text.includes('<consensus>'), combined: text.includes('<agent id="'), convergence: text.includes('<positions>'), friction: text.includes('<consensus>'), stances: text.includes('<stances>'), role: text.slice(text.indexOf('ROLE AND INSTRUCTIONS'), text.indexOf('ROLE AND INSTRUCTIONS') + 300) });
    let answer;
    if (opts.tools) {
      await opts.tools[0].execute({ query: 'four-day week evidence', objective: 'pull the pilot retention rate' }, { signal: new AbortController().signal });
      const reader = opts.tools.find(t => t.name === 'read_pages');
      if (reader) await reader.execute({ urls: ['https://example.org/four-day-week', 'http://insecure.example'] }, { signal: new AbortController().signal });
    }
    const ids = [...text.matchAll(/<agent id="([^"]+)"/g)].map(m => m[1]);
    if (text.includes('<positions>') && (window.__convN = (window.__convN || 0) + 1) === 2) {
      answer = 'Sorry, I cannot compare these.'; // second check fails: exercises the saved error and Retry
    } else if (text.includes('<positions>')) {
      // Convergence check: forced agreement between every pair, except the last agent agrees less.
      const names = [...text.matchAll(/^(.+?) \(confidence \d+\): /gm)].map(m => m[1]);
      const pairs = []; for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) pairs.push({ agent1: names[i], agent2: names[j], agreement: j === names.length - 1 ? 70 : 95 });
      answer = JSON.stringify({ pairs, consensus: 'A four-day week works for a small studio.' });
    } else if (text.includes('<consensus>')) {
      answer = JSON.stringify({ provocation: 'Friction: the consensus ignores client hours.', full_analysis: 'The minority case.', stance: 'Client hours break it', confidence: 45, would_change_mind_if: 'Client data', stance_changed_from_previous: true });
    } else if (text.includes('<question>')) {
      // Independent opening: one call per persona.
      await sleep(11000); // long "thinking" before first token: exercises keepalive vs 60s/10s timers
      window.__openN = (window.__openN || 0) + 1;
      answer = JSON.stringify({ provocation: `Provocation from agent ${window.__openN}.`, full_analysis: `Full analysis ${window.__openN}. Point A. Point B.`, stance: `Stance ${window.__openN}`, confidence: 60 + window.__openN, would_change_mind_if: `Evidence ${window.__openN}`, stance_changed_from_previous: false });
    } else if (ids.length && text.includes('"responses"')) {
      await sleep(11000); // long "thinking" before first token: exercises keepalive vs 60s/10s timers
      answer = JSON.stringify({ responses: ids.map((id, i) => ({ agentId: id, provocation: `Provocation from agent ${i + 1}.`, full_analysis: `Full analysis ${i + 1}. Point A. Point B.`, stance: `Quick stance ${i + 1}`, confidence: 50 + i, would_change_mind_if: 'X', stance_changed_from_previous: false })) });
    } else if (text.includes('heatmap_data')) {
      const names = ((text.match(/analytical operatives: ([^\n]+)/) || [])[1] || 'A, B').split(',').map(s => s.trim()).filter(Boolean).slice(0, 6);
      const pairs = []; for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) pairs.push({ agent1: names[i], agent2: names[j], score: ((i + j) % 3 - 1) * 0.6 });
      answer = '```json\n' + JSON.stringify({
        heatmap_summary: 'Mock friction summary.', heatmap_data: pairs,
        radar_data: ['Pragmatism', 'Ethics', 'Innovation', 'Feasibility', 'Risk'].map((axis, k) => ({ axis, agent_scores: names.map((agent, i) => ({ agent, score: 3 + ((i + k) % 6) })) })),
        alignment_quotes: [{ agents: names.slice(0, 2), type: 'friction', quote: 'They disagree here.' }],
        fact_check: [], suggested_next_questions: ['Q1?', 'Q2?', 'Q3?'],
        whitepaper_markdown: '## Mock Synthesis\n\nThe panel split on feasibility.'
      }) + '\n```';
    } else if (text.includes('Text to Check (Synthesis/Conclusion)')) {
      answer = 'STATUS: ERROR\nThe UK pilot ran in 2022, not 2021.';
    } else if (/JSON array/i.test(text)) {
      answer = '```json\n' + JSON.stringify([{ agent: 'Agent 1', claim: 'Four-day weeks were piloted in the UK in 2022.', verdict: 'NEEDS CONTEXT', context: 'From model knowledge.' }]) + '\n```';
    } else {
      answer = 'Plain mock answer.';
    }
    // stream in chunks
    let sent = ''; const step = Math.max(8, Math.ceil(answer.length / 6));
    for (let i = 0; i < answer.length; i += step) { const delta = answer.slice(i, i + step); sent += delta; opts.onText && opts.onText({ text: sent, delta }); await sleep(40); }
    const fellBack = window.__noOpus && opts.model === 'claude-opus-5-5';
    return { text: answer, truncated: false, modelTierApplied: opts.modelTier || 'default', ...(fellBack ? {} : { modelApplied: opts.model }) };
  };
  sample.limits = async () => ({ maxPromptBytes: 262144, tools: { maxCount: 8 }, images: { maxCount: 5, maxInputBytes: 5e6, mediaTypes: ['image/png', 'image/jpeg'] } });
  const mkDoc = (p) => ({ id: p.split('/').pop(), path: p,
    get: async () => { const v = await window.__dbGet(p); return { id: p.split('/').pop(), exists: v != null, data: () => v ?? undefined }; },
    set: async (d) => { await window.__dbSet(p, d); }, delete: async () => { await window.__dbSet(p, null); } });
  const db = { doc: mkDoc, collection: (c) => ({ get: async () => { const rows = await window.__dbList(c); return { docs: rows.map(([p, v]) => ({ id: p.split('/').pop(), exists: true, data: () => v })) }; }, doc: (id) => mkDoc(c + '/' + id) }) };
  const EXA_TEXT = 'Title: UK four-day week pilot: final results\nURL: https://example.org/four-day-week\nPublished: 2026-11-01\nText: 92% of companies kept the policy.';
  const mcp = window.__noExa ? null : {
    // Exa's live schemas (2026-12): web_search_exa requires an objective beside the query.
    listTools: async (server) => ({ servers: [{ server: 'Exa', authStatus: 'connected', tools: [{ name: 'web_search_exa', description: '' }, { name: 'web_fetch_exa', description: '' }] }] }),
    describeTool: async (server, tool) => tool === 'web_fetch_exa'
      ? ({ name: tool, inputSchema: { type: 'object', additionalProperties: false, properties: { urls: { type: 'array', items: { type: 'string' } }, maxCharacters: { type: 'number' } }, required: ['urls'] } })
      : ({ name: tool, inputSchema: { type: 'object', additionalProperties: false, properties: { query: { type: 'string' }, objective: { type: 'string' }, numResults: { type: 'number' } }, required: ['query', 'objective'] } }),
    callTool: async (server, tool, input) => {
      await window.__search({ server, tool, input });
      const required = tool === 'web_fetch_exa' ? ['urls'] : ['query', 'objective'];
      const missing = required.filter(k => input[k] == null || input[k] === '');
      if (missing.length) { const e = new Error('Missing required: ' + missing.join(', ')); e.code = 'tool_error'; throw e; }
      return { content: [{ type: 'text', text: EXA_TEXT }], payload: EXA_TEXT };
    },
  };
  const caps = { sample, db, mcp, user: { id: async () => 'viewer-1' }, downloads: { save: async (r) => { await window.__download({ filename: r.filename, size: r.data.length }); return { status: 'saved' }; } } };
  window.claude = { use: async (n) => caps[n] ?? null };
};

(async () => {
  const browser = await chromium.launch();
  const mkPage = async (flags = {}) => {
    const ctx = await browser.newContext(); const page = await ctx.newPage();
    await page.addInitScript((f) => { window.__noExa = !!f.noExa; window.__noOpus = !!f.noOpus; }, flags);
    await page.exposeFunction('__search', (x) => { searches.push(x); });
    await page.exposeFunction('__log', (c) => { calls.push(c); });
    await page.exposeFunction('__dbSet', (p, v) => { v == null ? DB.delete(p) : DB.set(p, JSON.parse(JSON.stringify(v))); });
    await page.exposeFunction('__dbGet', (p) => DB.get(p) ?? null);
    await page.exposeFunction('__dbList', (c) => [...DB.entries()].filter(([p]) => p.startsWith(c + '/') && p.split('/').length === c.split('/').length + 1));
    await page.exposeFunction('__download', (d) => { downloads.push(d); });
    await page.addInitScript(fakeRuntime);
    const errs = []; page.on('pageerror', e => errs.push(e.message)); page.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
    page.on('requestfailed', r => errs.push('requestfailed ' + r.url()));
    page.on('response', r => { if (r.status() >= 400) errs.push(`HTTP ${r.status()} ${r.url()}`); });
    return { ctx, page, errs };
  };
  let ok = true; const check = (n, c, x = '') => { console.log((c ? 'PASS ' : 'FAIL ') + n, x); if (!c) ok = false; };

  const { ctx, page, errs } = await mkPage({ noOpus: true });
  await page.goto('http://localhost:3456/artifact/', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1000);
  check('app rendered', await page.locator('textarea').count() > 0);
  check('logo loaded (relative path)', await page.evaluate(() => [...document.images].some(i => i.src.includes('nodus-logo') && i.naturalWidth > 0)));
  await page.waitForTimeout(800);
  const newsBtn = page.getByRole('button', { name: /NEWS MODE: OFF/ });
  check('News Mode toggle shown (Exa connected)', await newsBtn.count() === 1);
  await newsBtn.click();
  check('News Mode turns on', await page.getByRole('button', { name: /NEWS MODE: ON/ }).count() === 1);

  // Ask the War Room
  await page.getByPlaceholder('Submit a topic').fill('Should a small studio adopt a four-day week?');
  const t0 = Date.now();
  await page.getByPlaceholder('Submit a topic').press('Enter');
  await page.waitForFunction(() => document.body.innerText.includes('Provocation from agent 1'), null, { timeout: 90000 });
  check('debate streamed after 11s think (no timeout)', true, `${Date.now() - t0}ms`);
  await page.waitForTimeout(1500);
  const openingCalls = calls.filter(c => c.opening);
  check('independent opening: one call per persona, each with its own persona', openingCalls.length === 6 && new Set(openingCalls.map(c => c.role)).size === 6 && !calls.some(c => c.combined), openingCalls.length);
  check('independent opening: all six cards answered', await page.evaluate(() => [1, 2, 3, 4, 5, 6].every(n => document.body.textContent.includes(`Provocation from agent ${n}.`))));
  check('master call: named Sonnet 5.5 + default tier, no cache', calls.some(c => c.model === 'claude-sonnet-5-5' && c.tier === 'default' && c.cache === false));
  check('News Mode searched Exa with the topic', searches.some(x => x.server === 'Exa' && x.tool === 'web_search_exa' && /four-day week/.test(x.input.query) && x.input.numResults), JSON.stringify(searches[0]));
  check('News Mode sent Exa the required objective', searches.some(x => x.tool === 'web_search_exa' && /recent/i.test(x.input.objective || '')), JSON.stringify(searches[0]));
  check('live web results reached the debate prompt', calls.some(c => c.liveCtx));

  // Phase 2: stances on cards, convergence check after the round, friction on request
  check('stance line on every card', await page.locator('[data-testid="stance-line"]').count() === 6);
  await page.locator('[data-testid="convergence-strip"][data-converging="true"]').waitFor({ timeout: 30000 });
  const convCalls = calls.filter(c => c.convergence);
  check('convergence: one quick-tier (Haiku) call after the round', convCalls.length === 1 && convCalls[0].model === 'claude-haiku-5-5', convCalls.map(c => c.model));
  check('convergence: no friction turn without the user', !calls.some(c => c.friction));
  const strip = await page.locator('[data-testid="convergence-strip"]').textContent();
  check('convergence strip shows agreement, threshold and consensus', /Panel agreement\s*\d+%/.test(strip) && /threshold 70%/.test(strip) && strip.includes('A four-day week works'), strip.replace(/\s+/g, ' ').slice(0, 200));
  await page.getByRole('button', { name: /Inject friction/ }).click();
  await page.waitForFunction(() => document.body.textContent.includes('Friction: the consensus ignores client hours.'), null, { timeout: 30000 });
  check('friction: one call, card under a Friction Injection divider', calls.filter(c => c.friction).length === 1 && await page.getByText('Friction Injection').count() === 1);
  check('friction: button gone once used', await page.getByRole('button', { name: /Inject friction/ }).count() === 0 && (await page.locator('[data-testid="convergence-strip"]').textContent()).includes('Friction injected'));
  await page.locator('[data-testid="stance-line"]').last().getByRole('button', { name: /Track/ }).click();
  const timeline = await page.locator('[data-testid="stance-timeline"]').last().textContent();
  check('stance timeline: opening then friction for the minority agent', /Opening.*Stance \d.*Friction.*Client hours break it/.test(timeline), timeline);



  // Synthesize
  const synthBtn = page.locator('button', { hasText: /synthes/i }).first();
  await synthBtn.click();
  await page.waitForFunction(() => document.body.innerText.includes('Mock Synthesis') || document.body.innerText.includes('The panel split'), null, { timeout: 60000 });
  check('synthesis rendered', true);
  check('synth asked for Opus 5.5 at high effort', calls.some(c => c.model === 'claude-opus-5-5' && c.tier === 'complex' && c.effort === 'high'), calls.map(c => c.model).join(','));
  check('fact-check got the web_search tool', calls.some(c => c.hasTools));
  check('fact-check also got read_pages (web_fetch_exa declared)', calls.some(c => (c.toolNames || []).includes('read_pages')), JSON.stringify(calls.filter(c => c.toolNames).map(c => c.toolNames)));
  check('fact-check search passed the model\'s objective to Exa', searches.some(x => x.tool === 'web_search_exa' && x.input.objective === 'pull the pilot retention rate'));
  check('read_pages fetched https URLs only', searches.some(x => x.tool === 'web_fetch_exa' && JSON.stringify(x.input.urls) === JSON.stringify(['https://example.org/four-day-week'])), JSON.stringify(searches.filter(x => x.tool === 'web_fetch_exa').map(x => x.input)));
  check('JSON format instruction appended', calls.some(c => c.wantsJson));
  check('synthesis received the tracked stances', calls.some(c => c.stances && c.model === 'claude-opus-5-5'));
  const telemetry = await page.evaluate(() => document.body.textContent);
  console.log('telemetry snippet:', (telemetry.match(/SYSTEM TELEMETRY[\s\S]{0,400}/) || ['none'])[0].replace(/\s+/g, ' '));
  check('telemetry names the model that answered', /MODELS THAT ANSWERED/.test(telemetry) && /Claude Sonnet 5\.5/.test(telemetry));
  check('telemetry counts tokens (estimated in the artifact)', /TOTAL SESSION USAGE:\s*[1-9]\d*\s*TOKENS \(EST\.\)/.test(telemetry), (telemetry.match(/TOTAL SESSION USAGE:[^A-Z]*TOKENS[^A-Z]*/) || ['none'])[0]);
  check('telemetry flags the Opus fallback', /Claude Opus 5\.5 → Claude complex tier \(fallback\)/.test(telemetry));
  const sessionHasSource = [...DB.values()].some(v => JSON.stringify(v).includes('https://example.org/four-day-week'));
  await page.waitForTimeout(2000);
  check('fact-check sources saved with the session', [...DB.values()].some(v => JSON.stringify(v).includes('https://example.org/four-day-week')) || sessionHasSource);
  await page.waitForTimeout(1500);
  const svgCount = await page.evaluate(() => document.querySelectorAll('svg path, canvas').length);
  check('charts drawn', svgCount > 5, svgCount);
  await page.screenshot({ path: require('os').tmpdir() + '/nodus-claude-synth.png', fullPage: false });

  // Check Facts → Potential Inaccuracies Found → Regenerate with Corrections
  await page.getByRole('button', { name: /Check Facts/ }).click();
  await page.getByText('Potential Inaccuracies Found').waitFor({ timeout: 30000 });
  await page.getByRole('button', { name: /Potential Inaccuracies Found/ }).click();
  check('Check Facts flags an error', await page.getByText('not 2021').count() > 0);
  const before = calls.length;
  await page.getByRole('button', { name: /Regenerate with Corrections/ }).click();
  for (let t = Date.now(); !calls.slice(before).some(c => c.hasTools) && Date.now() - t < 60000;) await page.waitForTimeout(250);
  await page.getByRole('button', { name: /Regenerate with Corrections/ }).waitFor({ timeout: 30000 });
  const regen = calls.slice(before);
  check('Regenerate with Corrections re-synthesizes and re-checks', regen.some(c => c.model === 'claude-opus-5-5' && c.wantsJson) && regen.some(c => c.hasTools), regen.map(c => c.head.slice(0, 40)).join(' | '));

  // Quick opening (one combined call) from the settings window
  await page.locator('button[title="Settings"]').click();
  await page.getByText('Quick opening (one call)').click();
  await page.getByRole('button', { name: 'Mixed' }).click();
  await page.waitForTimeout(300);
  const modelValues = await page.locator('select:has(option[value="gemini-4-hydrogen-xhigh"])').evaluateAll(sels => sels.map(s => s.value));
  check('Mixed panel models: Fast, Balanced and Deep spread across personas', modelValues.length === 6 && ['gemini-3.1-flash-lite', 'gemini-4-hydrogen', 'gemini-4-hydrogen-xhigh'].every(m => modelValues.filter(v => v === m).length === 2), modelValues);
  await page.locator('h2:has-text("Council Configuration") + button').click();
  const beforeQuick = calls.length;
  await page.getByPlaceholder('Submit a topic').fill('And a three-day weekend for the founders?');
  await page.getByPlaceholder('Submit a topic').press('Enter');
  for (let t = Date.now(); !calls.slice(beforeQuick).some(c => c.combined) && Date.now() - t < 60000;) await page.waitForTimeout(250);
  await page.waitForFunction(() => document.body.textContent.includes('Provocation from agent 1.') && !document.body.textContent.includes('WAITING'), null, { timeout: 60000 });
  const quickCalls = calls.slice(beforeQuick).filter(c => c.opening || c.combined);
  check('quick opening: one combined call', quickCalls.length === 1 && quickCalls[0].combined, quickCalls.length);
  const failedStrip = page.locator('[data-testid="convergence-strip"][data-failed="true"]');
  await failedStrip.waitFor({ timeout: 30000 });
  check('convergence failure: reason kept on the strip', /reply was not JSON/.test(await failedStrip.locator('span').getAttribute('title') || ''));
  const beforeRetry = calls.filter(c => c.convergence).length;
  await failedStrip.getByRole('button', { name: /Retry/ }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="convergence-strip"][data-converging]').length === 2, null, { timeout: 30000 });
  check('convergence retry: one more call, the strip recovers', calls.filter(c => c.convergence).length === beforeRetry + 1);

  // Export via downloads capability
  const exportBtn = page.getByRole('button', { name: 'Full .MD' });
  if (await exportBtn.count()) { await exportBtn.click(); await page.waitForTimeout(800); }
  const htmlBtn = page.getByRole('button', { name: 'Rich .HTML' }); if (await htmlBtn.count()) { await htmlBtn.click(); await page.waitForTimeout(800); }
  check('exports went through downloads capability', downloads.length >= 2, JSON.stringify(downloads));

  // wait for debounced cloud save
  await page.waitForTimeout(2500);
  const sessionDocs = [...DB.keys()].filter(k => k.startsWith('data/users/viewer-1/s_'));
  check('session saved to per-user db', sessionDocs.length >= 1, sessionDocs);
  check('settings saved to db', DB.has('data/users/viewer-1/settings'));
  check('opening mode saved to db', JSON.stringify(DB.get('data/users/viewer-1/prefs') || {}).includes('quick'));
  check('convergence settings saved to db', JSON.stringify(DB.get('data/users/viewer-1/prefs') || {}).includes('"convergence":{"enabled":true,"threshold":70}'));
  // The second convergence check is made to fail on purpose; its two logged errors are expected.
  const unexpected = errs.filter(e => !/"Sorry, I c|Convergence check failed: Error: reply was not JSON/.test(e));
  check('no page errors (other than the forced convergence failure)', unexpected.length === 0 && errs.length === 2, errs.slice(0, 5));
  await ctx.close();

  // Fresh browser profile (empty IndexedDB): sessions must come back from db
  const second = await mkPage({ noExa: true });
  await second.page.goto('http://localhost:3456/artifact/', { waitUntil: 'networkidle' });
  await second.page.waitForTimeout(2500);
  const restored = await second.page.evaluate(() => document.body.innerText.includes('four-day week') || document.body.innerText.includes('Provocation from agent 1'));
  check('session restored from db in a fresh browser', restored);
  await second.page.waitForTimeout(500);
  const restoredText = await second.page.evaluate(() => document.body.textContent);
  check('stances and the convergence check survive a reload', await second.page.locator('[data-testid="stance-line"]').count() >= 7 && await second.page.locator('[data-testid="convergence-strip"]').count() >= 1);
  check('telemetry survives a reload (snapshot on the synthesis)', /TOTAL SESSION USAGE:\s*[1-9]\d*\s*TOKENS/.test(restoredText));
  check('without Exa: fact checks say they ran without web search', /checked against the model's own knowledge|Checked without web search/.test(restoredText));
  check('without Exa: News Mode shows CONNECT EXA', (await second.page.getByText('NEWS MODE: CONNECT EXA').count()) === 1);
  check('no page errors (2nd load)', second.errs.length === 0, second.errs.slice(0, 5));

  console.log('calls:', calls.length, calls.map(c => `${c.model}/${c.tier}${c.hasTools ? '+tools' : ''}${c.liveCtx ? '+live' : ''}${c.webResults ? '+web' : ''}${c.wantsJson ? '+json' : ''}${c.noWeb ? '+noweb' : ''}`).join(' '));
  await browser.close(); server.close(); process.exit(ok ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
