// Persona texts: every Council and Lab thinker through getActiveAgent (slider 0/50/100,
// Shadow Council off and on) and every built-in Task Force agent through
// buildTaskForceSystemPrompt. Checks the method-card shape and snapshots the texts in
// tests/personas.snap.json, so a persona edit shows up as a reviewable diff.
// After an intended change: UPDATE_SNAPSHOTS=1 npm run test:engine
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const { ROLES, LAB_ROLES, DEFAULT_SETTINGS, USER_AGENT, getActiveAgent, getBaseInstruction } = await import('../src/agents.ts');
const { TASK_FORCES } = await import('../src/taskForces.ts');
const P = await import('../src/engine/prompts.ts');

let ok = true;
const check = (name: string, cond: boolean, extra: any = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name, extra); if (!cond) ok = false; };
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

/** The method-card marker every persona body carries. */
const MARKER = 'METHOD:';
/** Phrases the rewrite removed: deflection, caricature, anti-friction and fabrication prompts. */
const BANNED = [
  'Intentional Limitations', 'You often use phrases', 'pivot', 'smile and accept', 'bypasses the conflict',
  'stagnant', 'robotic detachment', 'mushrooms', 'adult in the room', 'biological algorithms',
  'You do not have opinions', 'nothing new under the sun', 'seduce', 'accent in prose',
  'ALWAYS include actual URLs', '10x cost rule', 'Keep responses concise', 'embody',
];
const isArchetype = (name: string) => name.startsWith('The ');

/** Persona body hygiene: no output contract, no stray quote, the card marker, no banned phrase. */
const checkBody = (label: string, body: string, min: number, max: number) => {
  const n = words(body);
  check(`${label}: no output contract (JSON, code fences, length)`, !/JSON/.test(body) && !body.includes('```') && !/\b(MAX|under) \d+ (WORDS|words|chars)/.test(body));
  check(`${label}: no trailing quote`, !body.trimEnd().endsWith('"'));
  check(`${label}: method card (${MARKER})`, body.includes(MARKER));
  check(`${label}: ${n} words within ${min}-${max}`, n >= min && n <= max);
  const hit = BANNED.filter(b => body.includes(b));
  check(`${label}: no removed phrasing`, hit.length === 0, hit.join(', '));
};

const snapshot: Record<string, string> = {};

// --- ids and names are stored in saved sessions: they must not change ----------------------

check('role ids unchanged', [...ROLES, ...LAB_ROLES].map(r => r.id).join() === 'societal,cultural,creative,futurist,tech,researcher,lab-empiricist,lab-systems,lab-redteamer,lab-archivist,lab-secondorder,lab-operator');
check('thinker ids and names unchanged', [...ROLES, ...LAB_ROLES].flatMap(r => r.thinkers.map(t => `${t.id}=${t.name}`)).join('|') ===
  'adam=Adam Curtis|zizek=Slavoj Žižek|mark=Mark Fisher|baudrillard=Jean Baudrillard|brian=Brian Eno|cage=John Cage|jeff=Jeff Mills / DVS1|kraftwerk=Kraftwerk|demis=Demis Hassabis / Dario Amodei|bostrom=Nick Bostrom|researcher=The Researcher|archivist=The Archivist|empiricist=The Empiricist|engineer=The Systems Engineer|redteamer=The Red Teamer|archivist=The Archivist|secondorder=The Second-Order Analyst|operator=The Operator');
check('Lab sliders named for what they change', LAB_ROLES.map(r => r.parameter?.name).join() === 'Rigor,Optimization,Skepticism,Time Horizon,Order Depth,Cost Realism');

// --- Council and Lab personas -------------------------------------------------------------

for (const role of [...ROLES, ...LAB_ROLES]) {
  const isLab = role.id.startsWith('lab-');
  const mode = isLab ? 'LAB' : 'COUNCIL';
  for (const thinker of role.thinkers) {
    const key = `${role.id}/${thinker.id}`;
    const base = thinker.baseInstruction;
    snapshot[key] = base;
    checkBody(key, base, isLab ? 200 : 110, isLab ? 380 : 380);
    if (isArchetype(thinker.name)) {
      check(`${key}: archetype opens with its name`, base.startsWith(`You are ${thinker.name}.`));
    } else {
      check(`${key}: voiced perspective with anchor works, structure and voice`, base.startsWith("You argue from the perspective of ") && base.includes(", drawn from their published work") && base.includes('(anchor works: ') && base.includes('Speak in their voice') && base.includes('do not invent quotations') && base.includes('STRUCTURE: ') && base.includes('VOICE: '));
    }

    for (const value of [0, 50, 100]) {
      for (const shadow of [false, true]) {
        const settings = { ...DEFAULT_SETTINGS, [role.id]: { ...DEFAULT_SETTINGS[role.id], thinkerId: thinker.id, parameterValue: value, isShadowCouncil: shadow } };
        const agent = getActiveAgent(role.id, settings, mode);
        const variant = `${key}@${value}${shadow ? '+shadow' : ''}`;
        // The rendered text around the card; the card itself is snapshotted once above.
        snapshot[variant] = agent.systemInstruction.split(base).join('{card}');
        check(`${variant}: card kept whole, right thinker`, agent.systemInstruction.includes(base) && agent.thinkerId === thinker.id);
        if (value === 50 && !shadow) check(`${variant}: default band adds nothing`, agent.systemInstruction === base);
        if (value !== 50) check(`${variant}: extreme adds one setting line`, agent.systemInstruction.split('\nSETTING: ').length === 2);
        if (shadow) check(`${variant}: Shadow brief wraps the card`, agent.systemInstruction.startsWith('SHADOW COUNCIL:') && agent.name === `Shadow ${thinker.name}` && !agent.systemInstruction.includes('fatal flaw, the hidden'));
      }
    }
  }
}

// --- edits, Shadow and the slider compose; the editor sees the card, not the rendering --------

{
  const edited = { ...DEFAULT_SETTINGS, societal: { ...DEFAULT_SETTINGS.societal, customInstruction: 'EDITED CARD', parameterValue: 90, isShadowCouncil: true } };
  const a = getActiveAgent('societal', edited);
  check('edit survives Shadow mode and gets the slider setting', a.systemInstruction.startsWith('SHADOW COUNCIL:') && a.systemInstruction.endsWith('EDITED CARD\nSETTING: Press your objection hard and name exactly whose claim it targets.'));
  check('editor text is the saved edit', getBaseInstruction('societal', edited) === 'EDITED CARD');
  const rendered = { ...DEFAULT_SETTINGS, societal: { ...DEFAULT_SETTINGS.societal, parameterValue: 90, isShadowCouncil: true } };
  check('editor text is the card, without setting or Shadow wrapper', getBaseInstruction('societal', rendered) === ROLES[0].thinkers[0].baseInstruction);
  check('editor text for an unknown role is empty', getBaseInstruction('custom-x', DEFAULT_SETTINGS) === '');
}
{
  const a = getActiveAgent('custom-unknown', DEFAULT_SETTINGS);
  const u = getActiveAgent('user', DEFAULT_SETTINGS);
  a.name = 'Machiavelli'; u.systemInstruction = 'mutated';
  check('unknown ids and the user get a copy of USER_AGENT, never the shared object', a !== USER_AGENT && u !== USER_AGENT && USER_AGENT.name === 'You' && USER_AGENT.systemInstruction === '');
}

// --- Task Force personas -------------------------------------------------------------------

for (const tf of TASK_FORCES) {
  for (const agent of tf.agents) {
    const key = `taskForce/${tf.id}/${agent.name}`;
    const card = P.buildTaskForceSystemPrompt(agent);
    snapshot[key] = card;
    checkBody(key, card, 90, 260);
    check(`${key}: evidence and concession fields filled`, card.includes('\nEVIDENCE: ') && card.includes('\nWHERE YOU ARE WEAK: '));
    if (isArchetype(agent.name)) {
      check(`${key}: archetype opens with its name`, card.startsWith(`You are ${agent.name}.\n`));
    } else {
      check(`${key}: voiced perspective with anchor works`, card.startsWith(`You argue from the perspective of ${agent.name}, drawn from their published work`) && card.includes('(anchor works: ') && card.includes('Speak in their voice'));
    }
  }
}

// --- snapshot --------------------------------------------------------------------------------

const SNAP = path.join(path.dirname(fileURLToPath(import.meta.url)), 'personas.snap.json');
const current = JSON.stringify(snapshot, null, 2) + '\n';
if (process.env.UPDATE_SNAPSHOTS || !fs.existsSync(SNAP)) {
  fs.writeFileSync(SNAP, current);
  console.log('WROTE', path.relative(process.cwd(), SNAP));
} else {
  const saved = JSON.parse(fs.readFileSync(SNAP, 'utf8'));
  const changed = [...new Set([...Object.keys(saved), ...Object.keys(snapshot)])].filter(k => saved[k] !== snapshot[k]);
  check('persona texts match the snapshot', changed.length === 0, changed.length ? `changed: ${changed.join(', ')} (UPDATE_SNAPSHOTS=1 after an intended change)` : '');
}
process.exit(ok ? 0 : 1);
