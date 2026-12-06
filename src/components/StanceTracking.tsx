// Phase 2 stance tracking UI: the stance line under each agent card (with the
// agent's stance history across rounds) and the convergence strip under a round.
// Uses the app's existing type and palette; nothing here sets a font.

import React, { useState } from 'react';
import type { AgentStance } from '../engine/shared';
import type { ConvergenceResult } from '../engine/stance';

/** One point on an agent's stance timeline within a question. */
export interface StanceEntry {
  /** "Opening", "Debate 1", "Friction"… */
  label: string;
  stance: AgentStance;
}

interface StanceLineProps {
  stance: AgentStance;
  /** Earlier points on this agent's timeline, oldest first, then this one. */
  history: StanceEntry[];
  color: string;
  /** Lab mode shows confidence prominently: it is the calibration readout. */
  isLab?: boolean;
}

export const StanceLine: React.FC<StanceLineProps> = ({ stance, history, color, isLab }) => {
  const [open, setOpen] = useState(false);
  const hasDetail = !!stance.wouldChangeMindIf || history.length > 1;
  return (
    <div className="mt-4 pt-3 border-t border-zinc-800/50 font-mono" data-testid="stance-line">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-baseline gap-3 min-w-0">
          <span className="text-[10px] uppercase tracking-widest text-zinc-500 shrink-0">Stance</span>
          <span className={isLab ? 'text-base font-bold' : 'text-xs font-bold'} style={{ color }} title="How strongly the agent's evidence and argument support its position (0-100)">
            {stance.confidence}<span className="text-zinc-600 font-normal text-[10px]">/100</span>
          </span>
          {stance.changed && (
            <span className="text-[10px] uppercase tracking-widest text-[#E03C31] shrink-0" title="The agent reports its position moved since its previous stance">↻ Moved</span>
          )}
        </div>
        {hasDetail && (
          <button
            onClick={() => setOpen(o => !o)}
            className="text-[10px] uppercase tracking-widest text-zinc-500 hover:text-[#F4F4F0] transition-colors shrink-0"
            aria-expanded={open}
          >
            {open ? '[ - Track ]' : `[ + Track${history.length > 1 ? ` (${history.length})` : ''} ]`}
          </button>
        )}
      </div>
      {isLab && (
        <div className="mt-2 h-0.5 bg-zinc-800 w-full" aria-hidden>
          <div className="h-full" style={{ width: `${stance.confidence}%`, backgroundColor: color }} />
        </div>
      )}
      <p className="mt-2 text-xs text-zinc-400 leading-snug break-words">{stance.stance}</p>
      {open && (
        <div className="mt-3 space-y-3" data-testid="stance-detail">
          {stance.wouldChangeMindIf && (
            <p className="text-xs text-zinc-400 leading-snug break-words">
              <span className="text-[10px] uppercase tracking-widest text-zinc-500">Would change mind if: </span>
              {stance.wouldChangeMindIf}
            </p>
          )}
          {history.length > 1 && (
            <ol className="space-y-2 border-l pl-3" style={{ borderLeftColor: color }} data-testid="stance-timeline">
              {history.map((h, i) => (
                <li key={i} className="text-xs leading-snug break-words">
                  <span className="text-[10px] uppercase tracking-widest text-zinc-500">{h.label}</span>
                  <span className="ml-2 font-bold" style={{ color }}>{h.stance.confidence}</span>
                  {h.stance.changed && <span className="ml-2 text-[10px] text-[#E03C31]">↻</span>}
                  <span className="block text-zinc-400">{h.stance.stance}</span>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </div>
  );
};

interface ConvergenceStripProps {
  status: 'checking' | 'done' | 'error';
  result?: ConvergenceResult;
  threshold: number;
  /** Display name for an agent id. */
  nameOf: (agentId: string) => string;
  /** Present when friction can still be injected for this round. */
  onInjectFriction?: () => void;
  /** A friction turn already ran for this round. */
  frictionDone?: boolean;
  disabled?: boolean;
  /** Why a check failed (saved with the session). */
  error?: string;
  /** Run a failed check again (one call). */
  onRetry?: () => void;
}

/** Under a round: the panel's measured agreement against the threshold, and the friction button. */
export const ConvergenceStrip: React.FC<ConvergenceStripProps> = ({ status, result, threshold, nameOf, onInjectFriction, frictionDone, disabled, error, onRetry }) => {
  if (status === 'checking') {
    return (
      <div className="col-span-full font-mono text-[10px] uppercase tracking-widest text-zinc-500 animate-pulse py-2" data-testid="convergence-strip">
        [ Checking panel agreement… ]
      </div>
    );
  }
  if (status === 'error' || !result) {
    return (
      <div className="col-span-full font-mono py-2 flex flex-wrap items-center gap-3" data-testid="convergence-strip" data-failed="true">
        <span className="text-[10px] uppercase tracking-widest text-zinc-600" title={error || undefined}>Panel agreement: check failed</span>
        {onRetry && (
          <button onClick={onRetry} disabled={disabled} className="text-[10px] uppercase tracking-widest text-zinc-500 hover:text-[#F4F4F0] disabled:opacity-40 transition-colors">
            [ Retry ]
          </button>
        )}
      </div>
    );
  }
  const converging = result.agreement >= threshold;
  const minority = result.minorityId ? nameOf(result.minorityId) : '';
  return (
    <div className={`col-span-full font-mono border px-4 py-3 ${converging ? 'border-[#E03C31]/50 bg-[#E03C31]/5' : 'border-zinc-800'}`} data-testid="convergence-strip" data-converging={converging ? 'true' : 'false'}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-[10px] uppercase tracking-widest text-zinc-500">
          Panel agreement <span className={`text-xs font-bold ${converging ? 'text-[#E03C31]' : 'text-[#F4F4F0]'}`}>{result.agreement}%</span>
          <span className="text-zinc-600"> · threshold {threshold}%</span>
          {converging && <span className="text-[#E03C31]"> · converging</span>}
        </div>
        {converging && (frictionDone ? (
          <span className="text-[10px] uppercase tracking-widest text-zinc-500">Friction injected</span>
        ) : onInjectFriction && (
          <button
            onClick={onInjectFriction}
            disabled={disabled}
            className="px-3 py-2 border border-[#E03C31]/60 text-[#E03C31] hover:bg-[#E03C31]/10 disabled:opacity-40 text-[10px] uppercase tracking-widest transition-colors"
            title="One more call: the minority voice argues the strongest case against the consensus"
          >
            Inject friction{minority ? `: ${minority}` : ''}
          </button>
        ))}
      </div>
      <div className="relative mt-2 h-0.5 bg-zinc-800 w-full" aria-hidden>
        <div className={`h-full ${converging ? 'bg-[#E03C31]' : 'bg-zinc-400'}`} style={{ width: `${result.agreement}%` }} />
        <div className="absolute -top-1 h-2.5 w-px bg-zinc-500" style={{ left: `${threshold}%` }} />
      </div>
      {converging && result.consensus && (
        <p className="mt-3 text-xs text-zinc-400 leading-snug break-words">
          <span className="text-[10px] uppercase tracking-widest text-zinc-500">Converging on: </span>{result.consensus}
        </p>
      )}
      {result.pairs.length > 0 && (
        <details className="mt-2">
          <summary className="text-[10px] uppercase tracking-widest text-zinc-600 hover:text-zinc-400 cursor-pointer">Pairs ({result.pairs.length})</summary>
          <ul className="mt-2 space-y-1 text-xs text-zinc-400">
            {result.pairs.map((p, i) => (
              <li key={i} className="break-words">{p.agent1} / {p.agent2}: <span className="text-[#F4F4F0]">{p.agreement}</span></li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
};
