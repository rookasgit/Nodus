import React from 'react';
import { ROLES, LAB_ROLES, UserSettings, DEFAULT_SETTINGS, MODELS, MIXED_PANEL_MODELS, getBaseInstruction } from '../agents';
import type { OpeningMode } from '../engine/debate';
import type { ConvergenceSettings } from '../engine/stance';
import { X } from 'lucide-react';
import { MODEL_IDS } from '../models';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  settings: UserSettings;
  onSettingsChange: (settings: UserSettings) => void;
  appMode: 'COUNCIL' | 'LAB';
  openingMode: OpeningMode;
  onOpeningModeChange: (mode: OpeningMode) => void;
  convergence: ConvergenceSettings;
  onConvergenceChange: (c: ConvergenceSettings) => void;
}

type PanelModels = 'uniform' | 'mixed' | 'custom';

export const SettingsModal: React.FC<SettingsModalProps> = ({ isOpen, onClose, settings, onSettingsChange, appMode, openingMode, onOpeningModeChange, convergence, onConvergenceChange }) => {
  const currentRoles = appMode === 'LAB' ? LAB_ROLES : ROLES;
  const modelOf = (roleId: string) => (settings[roleId] || DEFAULT_SETTINGS[roleId])?.model;
  const roleModels = currentRoles.map(r => modelOf(r.id));
  const derivedPanel: PanelModels = new Set(roleModels).size === 1 ? 'uniform'
    : currentRoles.every(r => modelOf(r.id) === MIXED_PANEL_MODELS[r.id]) ? 'mixed' : 'custom';
  const [panelChoice, setPanelChoice] = React.useState<PanelModels | null>(null);
  const panel = panelChoice ?? derivedPanel;
  React.useEffect(() => { if (!isOpen) setPanelChoice(null); }, [isOpen]);

  if (!isOpen) return null;

  const setPanelModels = (modelFor: (roleId: string) => string) => {
    const newSettings = { ...settings };
    currentRoles.forEach(role => {
      newSettings[role.id] = { ...(newSettings[role.id] || DEFAULT_SETTINGS[role.id]), model: modelFor(role.id) };
    });
    onSettingsChange(newSettings);
  };

  const handleChange = (roleId: string, field: 'thinkerId' | 'parameterValue' | 'model' | 'customInstruction' | 'isShadowCouncil', value: string | number | boolean) => {
    onSettingsChange({
      ...settings,
      [roleId]: {
        ...settings[roleId],
        [field]: value,
        ...(field === 'thinkerId' ? { customInstruction: undefined } : {})
      }
    });
  };

  const handleReset = () => {
    onSettingsChange(DEFAULT_SETTINGS);
  };

  return (
    <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4 backdrop-blur-sm">
      <div className="bg-zinc-950 border border-zinc-800 w-full max-w-2xl max-h-[90vh] flex flex-col rounded-lg shadow-2xl overflow-hidden">
        <div className="flex justify-between items-center p-6 border-b border-zinc-800 shrink-0 bg-zinc-950">
          <h2 className="text-xl font-mono font-bold tracking-widest uppercase text-[#F4F4F0]">Council Configuration</h2>
          <button onClick={onClose} className="text-zinc-500 hover:text-[#F4F4F0] transition-colors">
            <X size={24} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-8">
          <div className="border-b border-zinc-800 pb-8 mb-4 space-y-8">
            <div>
              <h3 className="text-sm font-mono uppercase tracking-widest text-[#F4F4F0] mb-2">Opening Round</h3>
              <div className="space-y-2">
                {([
                  ['independent', 'Independent (one call per persona)', 'Each persona answers alone, with its own model, before seeing the others. About one call per persona.'],
                  ['quick', 'Quick opening (one call)', 'One model writes every persona in a single reply. Fewer calls, but the answers are less independent.'],
                ] as [OpeningMode, string, string][]).map(([mode, label, hint]) => (
                  <label key={mode} className="flex items-start gap-3 cursor-pointer">
                    <input type="radio" name="opening-mode" checked={openingMode === mode} onChange={() => onOpeningModeChange(mode)} className="mt-1 accent-zinc-200" />
                    <span>
                      <span className="block text-sm text-[#F4F4F0]">{label}</span>
                      <span className="block text-xs text-zinc-500">{hint}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>

            <div>
              <h3 className="text-sm font-mono uppercase tracking-widest text-[#F4F4F0] mb-2">Convergence Check</h3>
              <label className="flex items-start gap-3 cursor-pointer">
                <input type="checkbox" checked={convergence.enabled} onChange={(e) => onConvergenceChange({ ...convergence, enabled: e.target.checked })} className="mt-1 accent-zinc-200" data-testid="convergence-enabled" />
                <span>
                  <span className="block text-sm text-[#F4F4F0]">Measure panel agreement after each round</span>
                  <span className="block text-xs text-zinc-500">One quick-tier call per round compares the agents' stances. When agreement passes the threshold, an "Inject friction" button lets the minority voice argue against the consensus (one more call, only when you press it).</span>
                </span>
              </label>
              <div className="mt-4">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-mono uppercase tracking-widest text-zinc-500">Converging at</span>
                  <span className="text-xs font-mono font-bold text-[#F4F4F0]">{convergence.threshold}%</span>
                </div>
                <input
                  type="range" min="50" max="95" step="5"
                  value={convergence.threshold}
                  disabled={!convergence.enabled}
                  onChange={(e) => onConvergenceChange({ ...convergence, threshold: parseInt(e.target.value) })}
                  className="w-full accent-[#E03C31] h-1 bg-zinc-800 rounded-none appearance-none cursor-pointer disabled:opacity-40"
                />
              </div>
            </div>

            <div>
              <h3 className="text-sm font-mono uppercase tracking-widest text-[#F4F4F0] mb-2">Panel Models</h3>
              <p className="text-xs text-zinc-500 mb-4">Different models disagree more than one model playing every role. Applies to this session's {appMode === 'LAB' ? 'Lab' : 'Council'} personas.</p>
              <div className="flex gap-2 mb-3">
                {([['uniform', 'Uniform'], ['mixed', 'Mixed'], ['custom', 'Custom']] as [PanelModels, string][]).map(([p, label]) => (
                  <button
                    key={p}
                    type="button"
                    aria-pressed={panel === p}
                    onClick={() => {
                      setPanelChoice(p);
                      if (p === 'mixed') setPanelModels(id => MIXED_PANEL_MODELS[id] || DEFAULT_SETTINGS[id].model);
                    }}
                    className={`px-3 py-1 text-xs font-mono uppercase tracking-widest border ${panel === p ? 'border-zinc-300 text-[#F4F4F0] bg-zinc-900' : 'border-zinc-800 text-zinc-500 hover:text-zinc-300'}`}
                  >{label}</button>
                ))}
              </div>
              {panel === 'uniform' && (
                <select
                  aria-label="Model for every persona"
                  value={new Set(roleModels).size === 1 ? roleModels[0] : ''}
                  onChange={(e) => e.target.value && setPanelModels(() => e.target.value)}
                  className="w-full bg-black border border-zinc-800 text-[#F4F4F0] p-3 font-sans text-sm focus:outline-none focus:border-zinc-500"
                >
                  <option value="" disabled>Select a model for every persona...</option>
                  {MODELS.map(m => (
                    <option key={m.id} value={m.id}>{m.name}</option>
                  ))}
                </select>
              )}
              {panel === 'mixed' && <p className="text-xs text-zinc-500">Fast, Balanced and Deep spread across the personas' methods (two of each). Quick opening uses one model for everyone.</p>}
              {panel === 'custom' && <p className="text-xs text-zinc-500">Pick a model per persona below.</p>}
            </div>
          </div>

          {currentRoles.map(role => {
            const currentSettings = settings[role.id] || DEFAULT_SETTINGS[role.id];
            
            return (
              <div key={role.id} className="border-l-2 pl-4" style={{ borderColor: role.color }}>
                <h3 className="text-sm font-mono uppercase tracking-widest text-zinc-400 mb-4">{role.name}</h3>
                
                <div className="space-y-4">
                  <div>
                    <label className="block text-xs uppercase tracking-wider text-zinc-500 mb-2">Selected Thinker</label>
                    <select 
                      value={currentSettings.thinkerId}
                      onChange={(e) => handleChange(role.id, 'thinkerId', e.target.value)}
                      className="w-full bg-black border border-zinc-800 text-[#F4F4F0] p-3 font-sans text-sm focus:outline-none focus:border-zinc-500"
                    >
                      {role.thinkers.map(t => (
                        <option key={t.id} value={t.id}>{t.name}</option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs uppercase tracking-wider text-zinc-500 mb-2">Model</label>
                    <select 
                      value={currentSettings.model || MODEL_IDS.BALANCED}
                      onChange={(e) => handleChange(role.id, 'model', e.target.value)}
                      className="w-full bg-black border border-zinc-800 text-[#F4F4F0] p-3 font-sans text-sm focus:outline-none focus:border-zinc-500"
                    >
                      {MODELS.map(m => (
                        <option key={m.id} value={m.id}>{m.name}</option>
                      ))}
                    </select>
                  </div>

                  {role.parameter && (
                    <div>
                      <div className="flex justify-between items-center mb-2">
                        <label className="block text-xs uppercase tracking-wider text-zinc-500">{role.parameter.name}</label>
                        <span className="text-xs font-mono text-zinc-400">{currentSettings.parameterValue}</span>
                      </div>
                      <input 
                        type="range" 
                        min={role.parameter.min} 
                        max={role.parameter.max} 
                        value={currentSettings.parameterValue}
                        onChange={(e) => handleChange(role.id, 'parameterValue', parseInt(e.target.value))}
                        className="w-full accent-[#F4F4F0]"
                        style={{ accentColor: role.color }}
                      />
                    </div>
                  )}

                  <div className="flex items-center gap-3 pt-2 border-t border-zinc-800/50">
                    <input 
                      type="checkbox"
                      id={`shadow-${role.id}`}
                      checked={currentSettings.isShadowCouncil || false}
                      onChange={(e) => handleChange(role.id, 'isShadowCouncil', e.target.checked)}
                      className="w-4 h-4 rounded border-zinc-700 bg-zinc-900 text-red-600 focus:ring-red-900"
                    />
                    <label htmlFor={`shadow-${role.id}`} className="text-xs uppercase tracking-wider text-red-400 cursor-pointer select-none">
                      Enable Shadow Council Mode
                    </label>
                  </div>

                  <div>
                    <label className="block text-xs uppercase tracking-wider text-zinc-500 mb-2">System Prompt</label>
                    <textarea 
                      value={currentSettings.customInstruction ?? getBaseInstruction(role.id, { ...settings, [role.id]: { ...currentSettings, customInstruction: undefined } })}
                      onChange={(e) => handleChange(role.id, 'customInstruction', e.target.value)}
                      className="w-full bg-black border border-zinc-800 text-[#F4F4F0] p-3 font-mono text-xs focus:outline-none focus:border-zinc-500 h-32 resize-none"
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        <div className="p-6 border-t border-zinc-800 flex justify-between shrink-0 bg-zinc-950">
          <button 
            onClick={handleReset}
            className="px-4 py-2 text-xs font-mono uppercase tracking-widest text-zinc-500 hover:text-[#F4F4F0] transition-colors"
          >
            Reset to Defaults
          </button>
          <button 
            onClick={onClose}
            className="px-6 py-2 bg-[#F4F4F0] text-black font-mono font-bold uppercase tracking-widest hover:bg-zinc-200 transition-colors"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
