import React, { useState, useEffect, useRef } from 'react';

import { v4 as uuidv4 } from 'uuid';
import { ROLES, LAB_ROLES, SYNTHESIZER, getActiveAgent, UserSettings, DEFAULT_SETTINGS, CustomAgent } from './agents';
import { TASK_FORCES, TaskForce } from './taskForces';
import { ChatMessage, DeepDive } from './components/ChatMessage';
import { ChatInput, Attachment } from './components/ChatInput';
import { SettingsModal } from './components/SettingsModal';
import { CustomAgentModal } from './components/CustomAgentModal';
import { EditPersonaModal } from './components/EditPersonaModal';
import { TaskForceGrid } from './components/TaskForceGrid';
import { BranchModal } from './components/BranchModal';
import { EmptyState } from './components/EmptyState';
import { ExportArtifactBlock } from './components/ExportArtifactBlock';
import { CanvasEditor, MarginNote } from './components/CanvasEditor';
import { getAI, fetchLiveContext, generateImage } from './lib/gemini';
import { MODEL_IDS, migrateModelId } from './models';
import { AI_FEATURES, IS_CLAUDE_ARTIFACT, saveFile, safeStorage } from './lib/platform';
import { CloudStore } from './lib/cloudStore';
import { isWebSearchAvailable, SEARCH_SETUP_HINT } from './lib/webSearch';
import { getDebateRulesStr, buildBlackSwanInjection, buildTaskForceSystemPrompt, buildCanvasDraftReview, INFOGRAPHIC_ARCHITECT_PROMPT, SynthesisMode, statementText, stripLegacyOutputContract } from './engine/prompts';
import { AgentStance, TokenUsage, isQuotaError } from './engine/shared';
import { runOpeningRound, runIndependentOpening, OpeningMode, runDebateRound, streamRebuttal, retryAgent, deepDive, rewriteForParameter, runFrictionTurn } from './engine/debate';
import { checkConvergence, ConvergenceResult, ConvergenceSettings, DEFAULT_CONVERGENCE_THRESHOLD } from './engine/stance';
import { ConvergenceStrip, StanceEntry, StanceLine } from './components/StanceTracking';
import { checkFacts } from './engine/factCheck';
import { synthesize } from './engine/synthesis';
import { reviewDraft } from './engine/canvas';
import { suggestExperts, generateCustomTaskForce } from './engine/panels';
import { SessionManager, SessionRetrospective } from './lib/sessionManager';
import { RetrospectiveModal } from './components/RetrospectiveModal';
import { motion, AnimatePresence } from 'framer-motion';
import { Trash2, Download, Settings, Menu, Plus, UserPlus, Users, X, Settings2, RefreshCw, ChevronLeft, ChevronRight, ChevronUp, ChevronDown, Grid, AlertTriangle, Globe, GitBranch, Star, Check, MoreVertical } from 'lucide-react';
import { NodusLogo } from './components/NodusLogo';

declare global {
  interface Window {
    aistudio?: {
      openSelectKey: () => Promise<void>;
      hasSelectedApiKey: () => Promise<boolean>;
    };
  }
}

interface FactCheck {
  status: 'verifying' | 'verified' | 'warning' | 'error' | 'interpretation';
  text?: string;
  sources?: { title: string, url: string }[];
}

type SessionTokens = { agentInput: number; agentOutput: number; synthInput: number; synthOutput: number };

interface Message {
  id: string;
  roleId: string;
  text: string;
  isTyping?: boolean;
  /** Independent opening: the call is queued and has not streamed yet. */
  isWaiting?: boolean;
  deepDives?: DeepDive[];
  attachments?: Attachment[];
  factCheck?: FactCheck;
  isDebate?: boolean;
  synthesizerData?: any;
  synthesisMode?: SynthesisMode;
  fullAnalysis?: string;
  tokenCount?: number;
  /** Token totals when this synthesis finished, kept so the telemetry survives a reload. */
  sessionTokens?: SessionTokens;
  imageUrl?: string;
  /** Phase 2: the agent's tracked stance for this reply (absent in older sessions). */
  stance?: AgentStance;
  /** Phase 2: the convergence check for the round this message closes. */
  convergence?: ConvergenceState;
  /** A friction-injection turn (steelmanning the case against the panel's consensus). */
  isFriction?: boolean;
  rebuttals?: {
    id: string;
    agentId: string;
    text: string;
    isTyping: boolean;
  }[];
}

interface Conversation {
  id: string;
  title: string;
  messages: Message[];
  createdAt: number;
  customAgents: CustomAgent[];
  activeAgentIds: string[];
  roleSettings?: UserSettings;
  agentOrder?: string[];
  taskForcePurpose?: string;
  taskForceName?: string;
  customTaskForces?: TaskForce[];
  mode?: 'COUNCIL' | 'LAB';
  parentId?: string;
  branchConcept?: string;
  canvasText?: string;
  marginNotes?: MarginNote[];
  artifactBuffer?: string[];
  debateFormat?: 'OPEN' | 'OXFORD' | 'SOCRATIC';
  pushbackLevel?: 'COLLABORATIVE' | 'BALANCED' | 'DEVILS_ADVOCATE';
  retrospective?: SessionRetrospective;
}

const STORAGE_KEY = 'the-council-conversations';
const SETTINGS_KEY = 'the-council-settings';
const OPENING_MODE_KEY = 'nodus-opening-mode';
const CONVERGENCE_KEY = 'nodus-convergence';

/** Stance timeline label for each reply in a question's round: Opening, Debate 1, 2…, Friction. */
const stanceRoundLabels = (agentMsgs: Message[]) => {
  let debateRound = 0;
  return agentMsgs.map((m, k) => {
    if (m.isDebate && (k === 0 || !agentMsgs[k - 1]?.isDebate)) debateRound++;
    return m.isFriction ? 'Friction' : m.isDebate ? `Debate ${debateRound}` : 'Opening';
  });
};

/** The convergence check stored on the last message of a round. */
interface ConvergenceState {
  status: 'checking' | 'done' | 'error';
  result?: ConvergenceResult;
  /** Why the check failed, kept so a failure can be diagnosed from the saved session. */
  error?: string;
  /** The friction turn run for this round, once the user asked for one. */
  frictionMessageId?: string;
}

/** Convergence check: on by default (Rokas, 2026-12-06); friction injection is always the user's call. */
const DEFAULT_CONVERGENCE: ConvergenceSettings = { enabled: true, threshold: DEFAULT_CONVERGENCE_THRESHOLD };
const readConvergenceSettings = (v: any): ConvergenceSettings | undefined => {
  if (!v || typeof v !== 'object') return undefined;
  const threshold = typeof v.threshold === 'number' && v.threshold >= 0 && v.threshold <= 100 ? v.threshold : DEFAULT_CONVERGENCE.threshold;
  return { enabled: v.enabled !== false, threshold };
};

export default function App() {
  const [appMode, setAppMode] = useState<'COUNCIL' | 'LAB'>('COUNCIL');
  const currentRoles = appMode === 'LAB' ? LAB_ROLES : ROLES;
  
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [currentId, setCurrentId] = useState<string | null>(null);
  
  const [isProcessing, setIsProcessing] = useState(false);
  const [isSuggesting, setIsSuggesting] = useState(false);
  const [isRosterOpen, setIsRosterOpen] = useState(false);
  const [isRosterBenchOpen, setIsRosterBenchOpen] = useState(false);
  const [isHeaderMenuOpen, setIsHeaderMenuOpen] = useState(false);
  const [settings, setSettings] = useState<UserSettings>(DEFAULT_SETTINGS);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isSidebarOpen, setIsSidebarOpen] = useState(window.innerWidth >= 1024);
  const [canvasWidth, setCanvasWidth] = useState(33);
  const [isDraggingCanvas, setIsDraggingCanvas] = useState(false);
  const [isCustomAgentModalOpen, setIsCustomAgentModalOpen] = useState(false);
  const [isTaskForceGridOpen, setIsTaskForceGridOpen] = useState(false);
  const [isBranchModalOpen, setIsBranchModalOpen] = useState(false);
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [showQuotaError, setShowQuotaError] = useState(false);
  const [isExtractMode, setIsExtractMode] = useState(false);
  const [isNewsModeEnabled, setIsNewsModeEnabled] = useState(false);
  // Opening round: one call per persona (default) or one combined call.
  const [openingMode, setOpeningMode] = useState<OpeningMode>(() => safeStorage.getItem(OPENING_MODE_KEY) === 'quick' ? 'quick' : 'independent');
  // Convergence check after each round (one quick-tier call); see runConvergence.
  const [convergenceSettings, setConvergenceSettings] = useState<ConvergenceSettings>(() => {
    try { return readConvergenceSettings(JSON.parse(safeStorage.getItem(CONVERGENCE_KEY) || 'null')) || DEFAULT_CONVERGENCE; } catch { return DEFAULT_CONVERGENCE; }
  });
  // Claude build: web search works only when the viewer has connected Exa.
  const [webSearchReady, setWebSearchReady] = useState(!IS_CLAUDE_ARTIFACT);
  useEffect(() => {
    if (IS_CLAUDE_ARTIFACT) isWebSearchAvailable().then(setWebSearchReady);
  }, []);
  const [sessionTokens, setSessionTokens] = useState<SessionTokens>({ agentInput: 0, agentOutput: 0, synthInput: 0, synthOutput: 0 });
  // Mirrors sessionTokens synchronously so a finished synthesis can snapshot it.
  const tokensRef = useRef<SessionTokens>(sessionTokens);
  const [pendingInfographicPrompt, setPendingInfographicPrompt] = useState<string | null>(null);
  const [isGeneratingImage, setIsGeneratingImage] = useState(false);
  const [canvasText, setCanvasText] = useState('');
  const [isDesktopCanvasOpen, setIsDesktopCanvasOpen] = useState(true);
  const [artifactBuffer, setArtifactBuffer] = useState<string[]>([]);
  const [isCanvasOpen, setIsCanvasOpen] = useState(false);
  const [chatInputValue, setChatInputValue] = useState('');
  const [showCanvasTooltip, setShowCanvasTooltip] = useState(false);
  const [tooltipPos, setTooltipPos] = useState({ x: 0, y: 0 });
  const [selectedCanvasText, setSelectedCanvasText] = useState('');
  const [showExtractTooltip, setShowExtractTooltip] = useState(false);
  const [selectedExtractText, setSelectedExtractText] = useState('');
  const [extractTooltipPos, setExtractTooltipPos] = useState({ x: 0, y: 0 });
  const [lastExtractedBlockId, setLastExtractedBlockId] = useState<string | null>(null);
  const [marginNotes, setMarginNotes] = useState<MarginNote[]>([]);
  const [isReviewingCanvas, setIsReviewingCanvas] = useState(false);
  const [isRetrospectiveModalOpen, setIsRetrospectiveModalOpen] = useState(false);
  
  useEffect(() => {
    const runDiagnostics = () => {
      console.group('--- ENVIRONMENT DIAGNOSTICS ---');
      try {
        const testBlob = new Blob(['test'], { type: 'text/plain' });
        const testUrl = URL.createObjectURL(testBlob);
        URL.revokeObjectURL(testUrl);
      } catch (e) {
        console.error('Object URL creation blocked:', e);
      }

      console.groupEnd();
    };
    runDiagnostics();
  }, []);

  useEffect(() => {
    if (!isDraggingCanvas) return;
    
    const handleMouseMove = (e: MouseEvent) => {
       const newWidth = ((window.innerWidth - e.clientX) / window.innerWidth) * 100;
       setCanvasWidth(Math.min(Math.max(newWidth, 20), 80));
    };
    
    const handleMouseUp = () => {
       setIsDraggingCanvas(false);
    };
    
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    
    return () => {
       window.removeEventListener('mousemove', handleMouseMove);
       window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isDraggingCanvas]);

  // Optional: Auto-expand canvas if we get margin notes and canvas is still narrow
  useEffect(() => {
     if (marginNotes.length > 0 && canvasWidth < 40) {
        setCanvasWidth(50);
     }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [marginNotes.length]);
  
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const currentConv = conversations.find(c => c.id === currentId) || null;
  const messages = currentConv?.messages || [];
  const customAgents = currentConv?.customAgents || [];
  const activeAgentIds = currentConv?.activeAgentIds || currentRoles.map(r => r.id);
  const taskForcePurpose = currentConv?.taskForcePurpose;
  
  const lastMsg = messages[messages.length - 1];
  const showSynthesize = lastMsg && lastMsg.roleId !== 'user' && lastMsg.roleId !== 'synthesizer' && !isProcessing;

  // Current Gemini models ignore temperature/topP/topK (server.ts strips them), so
  // LAB-mode rigor is carried by the persona prompts rather than a low temperature.
  // The agent behind a roleId: a custom or Task Force agent's own definition, else the
  // role's active thinker (getActiveAgent alone returns the User persona for custom ids).
  const resolveAgent = (roleId: string, roleSettings: UserSettings, mode: 'COUNCIL' | 'LAB' | undefined) => {
    if (roleId.startsWith('custom-')) {
      const ca = customAgents.find(a => a.id === roleId);
      if (ca) return ca;
    }
    return getActiveAgent(roleId, roleSettings, mode);
  };

  // Speaker name in transcripts.
  const speakerName = (roleId: string, roleSettings: UserSettings, mode: 'COUNCIL' | 'LAB' | undefined) =>
    resolveAgent(roleId, roleSettings, mode).name;

  // Names of the session's active agents, for the Ledger and synthesis prompts.
  const getActiveAgentNames = () => activeAgentIds.map(id => {
    if (id.startsWith('custom-')) {
      const ca = customAgents.find(a => a.id === id);
      return ca ? ca.name : id;
    }
    const std = allAvailableAgents.find(a => a.id === id);
    return std ? std.name : id;
  });

  const addTokens = (delta: Partial<SessionTokens>) => {
    const t = tokensRef.current;
    tokensRef.current = {
      agentInput: t.agentInput + (delta.agentInput || 0),
      agentOutput: t.agentOutput + (delta.agentOutput || 0),
      synthInput: t.synthInput + (delta.synthInput || 0),
      synthOutput: t.synthOutput + (delta.synthOutput || 0),
    };
    setSessionTokens(tokensRef.current);
  };
  const addAgentUsage = (u: TokenUsage) => addTokens({ agentInput: u.input, agentOutput: u.output });
  const addSynthUsage = (u: TokenUsage) => addTokens({ synthInput: u.input, synthOutput: u.output });

  // Load from local storage on mount
  useEffect(() => {
    const initializeSessions = async () => {
      // 1. One-time migration if needed
      await SessionManager.migrateFromLocalStorage();
      
      // 2. Load all sessions
      const allSessions = await SessionManager.getAllSessions();
      let initialConvs: Conversation[] = [];
      
      if (allSessions.length > 0) {
        // Hydrate Conversations from WarRoomState payloads
        initialConvs = allSessions.map(session => {
           let c = { ...session.payload, retrospective: session.retrospective };
           
           // Migrate retired model IDs to the current lineup (see src/models.ts)
           const migratedRoleSettings = { ...c.roleSettings };
           if (c.roleSettings) {
             Object.keys(migratedRoleSettings).forEach(key => {
               migratedRoleSettings[key] = { ...migratedRoleSettings[key], model: migrateModelId(migratedRoleSettings[key]?.model) };
             });
           }
           // Older versions stored an output contract inside custom persona texts; the call site owns it now.
           const migratedCustomAgents = (c.customAgents || []).map((ca: any) => ({ ...ca, model: migrateModelId(ca.model), systemInstruction: stripLegacyOutputContract(ca.systemInstruction || '') }));
           return {
             ...c,
             roleSettings: migratedRoleSettings,
             customAgents: migratedCustomAgents,
             activeAgentIds: c.activeAgentIds || (c.mode === 'LAB' ? LAB_ROLES : ROLES).map(r => r.id)
           };
        });
      } else {
        // Fallback or empty state
        initialConvs = [{ id: uuidv4(), title: 'New Conversation', messages: [], createdAt: Date.now(), customAgents: [], activeAgentIds: currentRoles.map(r => r.id), roleSettings: DEFAULT_SETTINGS, mode: appMode }];
      }

      setConversations(initialConvs);
      setCurrentId(initialConvs[0].id);
    };

    initializeSessions();

    const applySavedSettings = (parsedSettings: any) => {
      // Migrate retired model IDs to the current lineup (see src/models.ts)
      Object.keys(parsedSettings).forEach(key => {
        if (parsedSettings[key]?.model) {
          parsedSettings[key].model = migrateModelId(parsedSettings[key].model);
        }
      });
      setSettings(parsedSettings);
    };

    const savedSettings = safeStorage.getItem(SETTINGS_KEY);
    if (savedSettings) {
      try {
        applySavedSettings(JSON.parse(savedSettings));
      } catch (e) {
        console.error('Failed to parse saved settings', e);
      }
    } else if (CloudStore.enabled) {
      // Claude build: browser storage may not persist in the artifact frame
      CloudStore.loadSettings<any>().then(cloud => {
        if (cloud && typeof cloud === 'object') applySavedSettings(cloud);
      });
    }
  }, []);

  // Sync canvas state when conversation changes
  useEffect(() => {
    if (currentConv) {
      setCanvasText(currentConv.canvasText || '');
      setMarginNotes(currentConv.marginNotes || []);
      setArtifactBuffer(currentConv.artifactBuffer || []);
    }
  }, [currentId]);

  // Sync back to currentConv when they change
  useEffect(() => {
    setConversations(prev => prev.map(c => 
      c.id === currentId 
        ? { ...c, canvasText, marginNotes, artifactBuffer } 
        : c
    ));
  }, [canvasText, marginNotes, artifactBuffer]);

  // Save conversations to IDB
  useEffect(() => {
    if (currentConv) {
      const session = {
        sessionId: currentConv.id,
        title: currentConv.title,
        lastModified: Date.now(),
        payload: { ...currentConv, retrospective: undefined }, // Don't double-save retrospective in payload if we want it top-level
        retrospective: currentConv.retrospective
      };
      SessionManager.saveSession(session).catch(e => console.error("Failed to save to IDB:", e));
      
      // Keep conversations sorted in UI if we want to reflect "last modified" on top
      // Note: Re-sorting `conversations` constantly while typing would cause UI jumping.
      // Doing it only on load is often sufficient, but we can leave it as is for UI stability.
    }
  }, [currentConv]);

  useEffect(() => {
    // Claude build: browser storage may not persist in the artifact frame
    if (CloudStore.enabled && (!safeStorage.getItem(OPENING_MODE_KEY) || !safeStorage.getItem(CONVERGENCE_KEY))) {
      CloudStore.loadPrefs().then(p => {
        if (!safeStorage.getItem(OPENING_MODE_KEY) && p?.openingMode === 'quick') setOpeningMode('quick');
        const conv = readConvergenceSettings(p?.convergence);
        if (!safeStorage.getItem(CONVERGENCE_KEY) && conv) setConvergenceSettings(conv);
      });
    }
  }, []);

  const isFirstPrefs = useRef(true);
  useEffect(() => {
    if (isFirstPrefs.current) { isFirstPrefs.current = false; return; }
    safeStorage.setItem(OPENING_MODE_KEY, openingMode);
    safeStorage.setItem(CONVERGENCE_KEY, JSON.stringify(convergenceSettings));
    CloudStore.savePrefs({ openingMode, convergence: convergenceSettings });
  }, [openingMode, convergenceSettings]);

  // Save settings to local storage
  useEffect(() => {
    safeStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    CloudStore.saveSettings(settings);
  }, [settings]);

  // Auto-scroll - ONLY when user sends a message, not on every update
  useEffect(() => {
    if (messages.length > 0 && messages[messages.length - 1].roleId === 'user') {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages.length]);

  // Sync appMode with current conversation and reset transient states
  useEffect(() => {
    if (currentConv) {
      const targetMode = currentConv.mode || 'COUNCIL';
      if (targetMode !== appMode) {
        setAppMode(targetMode);
      }
      // Reset infographic prompt when switching conversations
      setPendingInfographicPrompt(null);
      setIsGeneratingImage(false);
    }
  }, [currentConv?.id, currentConv?.mode]);

  const updateConv = (id: string, updater: (c: Conversation) => Conversation) => {
    setConversations(prev => prev.map(c => c.id === id ? updater(c) : c));
  };

  const createNewConversation = () => {
    const newConv: Conversation = { 
      id: uuidv4(), 
      title: 'New Conversation', 
      messages: [], 
      createdAt: Date.now(), 
      customAgents: [], 
      activeAgentIds: currentRoles.map(r => r.id), 
      roleSettings: settings,
      agentOrder: currentRoles.map(r => r.id),
      mode: appMode,
      debateFormat: 'OPEN',
      pushbackLevel: 'BALANCED'
    };
    setConversations(prev => [newConv, ...prev]);
    setCurrentId(newConv.id);
    setIsSidebarOpen(false);
  };

  const handleDeleteConversation = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    await SessionManager.deleteSession(id);
    setConversations(prev => {
      const filtered = prev.filter(c => c.id !== id);
      if (filtered.length === 0) {
        // Prevent empty state by starting fresh
        const newConv: Conversation = { 
          id: uuidv4(), 
          title: 'New Conversation', 
          messages: [], 
          createdAt: Date.now(), 
          customAgents: [], 
          activeAgentIds: currentRoles.map(r => r.id), 
          roleSettings: settings,
          agentOrder: currentRoles.map(r => r.id),
          mode: appMode,
          debateFormat: 'OPEN',
          pushbackLevel: 'BALANCED'
        };
        setCurrentId(newConv.id);
        return [newConv];
      }
      if (currentId === id) {
        setCurrentId(filtered[0].id);
      }
      return filtered;
    });
  };

  const toggleAgent = (agentId: string) => {
    if (!currentId) return;
    updateConv(currentId, c => {
      const newActive = c.activeAgentIds.includes(agentId)
        ? c.activeAgentIds.filter(id => id !== agentId)
        : [...c.activeAgentIds, agentId];
      return { ...c, activeAgentIds: newActive };
    });
  };

  /** `visibleIds`: the list the user sees, so a move swaps with the visible neighbour, not a hidden one. */
  const moveAgent = (agentId: string, direction: 'left' | 'right', visibleIds?: string[]) => {
    if (!currentId || !currentConv) return;
    
    const defaultOrder = [
      ...(currentConv.mode === 'LAB' ? LAB_ROLES : ROLES).map(r => r.id),
      ...currentConv.customAgents.map(a => a.id)
    ];
    
    let currentOrder = currentConv.agentOrder || defaultOrder;
    const missingAgents = defaultOrder.filter(id => !currentOrder.includes(id));
    currentOrder = [...currentOrder, ...missingAgents];
    
    const index = currentOrder.indexOf(agentId);
    if (index === -1) return;
    
    let newIndex = direction === 'left' ? index - 1 : index + 1;
    if (visibleIds) {
      const v = visibleIds.indexOf(agentId);
      const neighbour = visibleIds[direction === 'left' ? v - 1 : v + 1];
      if (v === -1 || !neighbour) return;
      newIndex = currentOrder.indexOf(neighbour);
    }
    if (newIndex < 0 || newIndex >= currentOrder.length) return;
    
    const newOrder = [...currentOrder];
    [newOrder[index], newOrder[newIndex]] = [newOrder[newIndex], newOrder[index]];
    
    updateConv(currentId, c => ({ ...c, agentOrder: newOrder }));
  };

  const generateArtifactMarkdown = (conversation: any, mode: 'full' | 'canvas' = 'full') => {
    let md = '';
    
    if (mode === 'full') {
        md += `# ${conversation.title || 'Nodus Strategic Artifact'}\n\n`;
        md += `**Archive ID:** \`${Math.random().toString(36).substr(2, 9).toUpperCase()}\`\n`;
        md += `**Release Date:** ${new Date().toLocaleDateString()}\n\n`;
        
        let taskForceStr = conversation.taskForceName || "Custom";
        if (conversation.mode === 'LAB') taskForceStr = 'Advanced Laboratory';
        md += `**Configuration:** ${taskForceStr}\n\n`;
        md += `---\n\n`;

        md += `## [ STRATEGIC LOGS ]\n\n`;
        conversation.messages.forEach((msg: any) => {
            let sender = (msg.roleId || 'AGENT').toUpperCase();
            if (msg.roleId === 'synthesizer') sender = 'SYNTHESIZER';
            else if (msg.roleId === 'user') sender = 'USER';
            
            md += `### ${sender} // ${msg.timestamp || ''}\n\n`;
            
            if (sender === 'SYNTHESIZER' && msg.synthesizerData) {
              const synthData = msg.synthesizerData;
              if (synthData.whitepaper || synthData.whitepaper_markdown) {
                md += `#### Final Synthesis\n\n${synthData.whitepaper || synthData.whitepaper_markdown}\n\n`;
              }
              if (synthData.suggested_next_questions?.length > 0) {
                md += `#### Strategic Vectors\n\n`;
                synthData.suggested_next_questions.forEach((q: string) => {
                  md += `- ${q}\n`;
                });
                md += `\n`;
              }
              if (synthData.fact_check?.length > 0) {
                md += `#### Fact Verification Audit\n\n| Agent | Verdict | Claim & Context |\n|-------|---------|-----------------|\n`;
                synthData.fact_check.forEach((f: any) => {
                  md += `| ${f.agent} | ${f.verdict} | **"${f.claim}"**<br>>> ${f.context} |\n`;
                });
                md += `\n`;
              }
              if (synthData.heatmap_data?.length > 0) {
                md += `#### Heatmap Summary\n\n| Agent 1 | Agent 2 | Score |\n|-------|---------|-------|\n`;
                synthData.heatmap_data.forEach((h: any) => {
                  md += `| ${h.agent1} | ${h.agent2} | ${h.score}/10 |\n`;
                });
                md += `\n`;
              }
              if (synthData.alignment_quotes?.length > 0) {
                md += `#### Alignment Log\n\n`;
                synthData.alignment_quotes.forEach((aq: any) => {
                  md += `> **[${aq.type.toUpperCase()}]** (${aq.agents.join(', ')}): "${aq.quote}"\n\n`;
                });
              }
            } else {
              md += `${msg.text || ''}\n\n`;
            }
            
            if (msg.fullAnalysis && msg.fullAnalysis.length > 0) {
                md += `**ANALYSIS:**\n${msg.fullAnalysis}\n\n`;
            }
            md += `---\n\n`;
        });
    }

    md += `## [ SYNTHESIZED CANVAS ]\n\n`;
    const canvasContent = conversation.canvasText || conversation.canvas;
    if (typeof canvasContent === 'string') {
        md += canvasContent;
    } else {
        md += `\`\`\`json\n${JSON.stringify(canvasContent, null, 2)}\n\`\`\``;
    }

    if (conversation.marginNotes && conversation.marginNotes.length > 0) {
        md += `\n\n### [ PROVOCATIONS / MARGIN NOTES ]\n\n`;
        conversation.marginNotes.forEach((note: any) => {
            md += `> **[${(note.agent || note.author || 'SYSTEM').toUpperCase()}]** on "${note.quote}":\n> ${note.comment}\n\n`;
        });
    }

    if (mode === 'full' && conversation.retrospective) {
      md += `---\n\n## [ SESSION RESOLUTION ]\n\n`;
      md += `**Status:** ${conversation.retrospective.status}\n\n`;
      conversation.retrospective.answers.forEach((a: any) => {
        md += `**Q:** ${a.question}\n**A:** ${a.answer}\n\n`;
      });
    }

    md += `\n\n---\n*NODUS INTELLIGENCE SYNTHESIS ENGINE // [ END OF MD ARCHIVE ]*`;
    return md;
  };

const generateArtifactHTML = (conversation: any) => {
    const title = (conversation.title || 'Nodus Report').toUpperCase();
    const date = new Date().toLocaleDateString();

    // Markdown-to-HTML Robust Parser
    const parseMdToHtml = (mdText: string): string => {
        if (!mdText) return '';
        let text = mdText;
        
        // Strip out enclosing JSON codes if agent outputs it raw
        if (text.startsWith('```json')) {
            text = text.trim();
            if (text.startsWith('```json')) {
                text = text.substring(7);
            }
            if (text.endsWith('```')) {
                text = text.substring(0, text.length - 3);
            }
        }

        // Escape generic XML brackets to prevent broken tag rendering
        text = text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
            
        // Use pre-processed code block formatting
        text = text.replace(/```([\s\S]*?)```/g, '<pre class="code-block"><code>$1</code></pre>');

        const lines = text.split('\n');
        let inList = false;
        let inCodeBlock = false;
        const processedLines: string[] = [];

        for (let i = 0; i < lines.length; i++) {
            let line = lines[i];
            let trimmed = line.trim();

            if (trimmed.startsWith('<pre') || trimmed.includes('<pre')) {
                inCodeBlock = true;
            }

            if (inCodeBlock) {
                processedLines.push(line);
                if (trimmed.includes('</pre>') || trimmed.startsWith('</pre')) {
                    inCodeBlock = false;
                }
                continue;
            }

            // Bold & Italic & Inline Code replacements
            line = line.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
            line = line.replace(/\*(.*?)\*/g, '<em>$1</em>');
            line = line.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');
            trimmed = line.trim();

            if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
                const content = trimmed.substring(2);
                if (!inList) {
                    processedLines.push('<ul class="report-list">');
                    inList = true;
                }
                processedLines.push(`<li>${content}</li>`);
            } else {
                if (inList) {
                    processedLines.push('</ul>');
                    inList = false;
                }

                // Check for block headers
                if (trimmed.startsWith('### ')) {
                    processedLines.push(`<h3>${trimmed.substring(4)}</h3>`);
                } else if (trimmed.startsWith('## ')) {
                    processedLines.push(`<h2>${trimmed.substring(3)}</h2>`);
                } else if (trimmed.startsWith('# ')) {
                    processedLines.push(`<h1>${trimmed.substring(2)}</h1>`);
                } else if (trimmed.startsWith('&gt; ')) {
                    processedLines.push(`<blockquote>${trimmed.substring(5)}</blockquote>`);
                } else if (trimmed === '') {
                    processedLines.push('<div class="md-spacer"></div>');
                } else {
                    // Check if line looks like it contains existing HTML layout blocks or wrappers
                    if (trimmed.startsWith('<h1') || trimmed.startsWith('<h2') || trimmed.startsWith('<h3') || trimmed.startsWith('<table') || trimmed.startsWith('thead') || trimmed.startsWith('tbody') || trimmed.startsWith('<tr') || trimmed.startsWith('<th') || trimmed.startsWith('<td') || trimmed.includes('</table>') || trimmed.includes('<div') || trimmed.includes('</div>') || trimmed.includes('<blockquote>') || trimmed.includes('<ul>') || trimmed.includes('</ul>') || trimmed.includes('<li>')) {
                        processedLines.push(line);
                    } else {
                        processedLines.push(`<p class="md-paragraph">${line}</p>`);
                    }
                }
            }
        }
        if (inList) {
            processedLines.push('</ul>');
        }

        return processedLines.join('\n');
    };
    // A one-paragraph field rendered inline, for table cells and quotes (no <p> inside <b>/<strong>).
    const parseMdInline = (mdText: string): string => {
        const html = parseMdToHtml(mdText).trim();
        const m = html.match(/^<p class="md-paragraph">((?:(?!<\/?p[ >])[\s\S])*)<\/p>$/);
        return m ? m[1] : html;
    };

    // Find the original starting question
    const originalUserMsg = conversation.messages?.find((m: any) => m.roleId === 'user');
    const firstQuestion = originalUserMsg ? originalUserMsg.text : '';
    let heroQuestionHtml = '';
    if (firstQuestion) {
      heroQuestionHtml = `
        <div class="session-prompt-hero">
          <div class="hero-label">Central Operative Query</div>
          <div class="hero-text">${parseMdToHtml(firstQuestion)}</div>
        </div>
      `;
    }

    // Group Messages sequentially by debate turn focus (User -> Agents panel -> Synthesizer response)
    const groups: { userMsg: any, agentMsgs: any[], synthMsg: any | null }[] = [];
    let currentGroup: { userMsg: any, agentMsgs: any[], synthMsg: any | null } | null = null;
    
    if (conversation.messages && conversation.messages.length > 0) {
      conversation.messages.forEach((msg: any) => {
        if (msg.roleId === 'user') {
          if (currentGroup) groups.push(currentGroup);
          currentGroup = { userMsg: msg, agentMsgs: [], synthMsg: null };
        } else if (msg.roleId === 'synthesizer') {
          if (!currentGroup) currentGroup = { userMsg: { text: 'Prompt Focus', roleId: 'user' }, agentMsgs: [], synthMsg: null };
          currentGroup.synthMsg = msg;
        } else {
          if (!currentGroup) currentGroup = { userMsg: { text: 'Session Startup', roleId: 'user' }, agentMsgs: [], synthMsg: null };
          currentGroup.agentMsgs.push(msg);
        }
      });
      if (currentGroup) groups.push(currentGroup);
    }

    // Build the Interagency Debates & Turn Transcript in HTML
    let conversationHtml = '';
    if (groups.length > 0) {
      conversationHtml = '<div class="section-title">Strategic Logs & Transcript</div><div class="conversation-history">';
      groups.forEach((group, index) => {
        let userQueryHtml = '';
        if (group.userMsg) {
           userQueryHtml = `
              <div class="turn-header font-sans">CYCLE ${index + 1} // OPERATOR GROUNDING FOCUS</div>
              <div class="user-query-card">
                  <div class="user-query-meta">Operator Focus</div>
                  <div class="user-query">${parseMdToHtml(group.userMsg.text)}</div>
              </div>
           `;
        }
        
        let agentsGridHtml = '';
        if (group.agentMsgs && group.agentMsgs.length > 0) {
           agentsGridHtml += '<div class="turn-header">AGENT PANELS // DIVERGENT SESSIONS</div><div class="agents-grid">';
           group.agentMsgs.forEach((msg: any) => {
              const roleName = (msg.roleId || 'AGENT').toUpperCase();
              let displayName = roleName;
              let agentColor = '#FFD100';
              if (msg.roleId.startsWith('custom-') && conversation.customAgents) {
                 const ca = conversation.customAgents.find((a: any) => a.id === msg.roleId);
                 if (ca) {
                   displayName = ca.name.toUpperCase();
                   agentColor = ca.color || '#FFD100';
                 }
              } else {
                 const agent = ROLES.find(r => r.id === msg.roleId) || LAB_ROLES.find(r => r.id === msg.roleId);
                 if (agent) {
                   displayName = agent.name.toUpperCase();
                   agentColor = agent.color || '#FFD100';
                 }
              }
              
              // Parse potential JSON responses from agents
              let provocation = msg.text || '';
              let rationale = msg.fullAnalysis || '';
              const cleaned = (msg.text || '').trim();
              if (cleaned.startsWith('```json') || cleaned.startsWith('{')) {
                 try {
                   let rawJson = cleaned;
                   if (rawJson.startsWith('```json')) {
                      rawJson = rawJson.substring(7);
                   }
                   if (rawJson.endsWith('```')) {
                      rawJson = rawJson.substring(0, rawJson.length - 3);
                   }
                   const parsed = JSON.parse(rawJson.trim());
                   provocation = parsed.provocation || '';
                   rationale = parsed.full_analysis || parsed.analysis || parsed.rationale || '';
                 } catch (e) {
                   // Fallback
                 }
              }
              
              agentsGridHtml += `
                <div class="agent-brief-card" style="--agent-color: ${agentColor}">
                  <div class="agent-card-header">
                    <div class="agent-card-name">${displayName}</div>
                    <div class="agent-card-timestamp">${msg.timestamp || ''}</div>
                  </div>
                  <div class="agent-provocation-text">
                    ${parseMdToHtml(provocation)}
                  </div>
                  ${rationale ? `
                  <div class="agent-rationale-box">
                    <div class="agent-rationale-title">Analysis Brief / Rationale</div>
                    <div class="agent-rationale-content">
                      ${parseMdToHtml(rationale)}
                    </div>
                  </div>
                  ` : ''}
                </div>
              `;
           });
           agentsGridHtml += '</div>';
        }
        
        let synthesizerHtml = '';
        if (group.synthMsg) {
           const msg = group.synthMsg;
           let contentHtml = '';
           
           if (msg.synthesizerData) {
              const synthData = msg.synthesizerData;
              
              if (synthData.whitepaper || synthData.whitepaper_markdown) {
                const text = synthData.whitepaper || synthData.whitepaper_markdown;
                contentHtml += `<h4>Executive Synthesis</h4><div class="synth-meta-text">${parseMdToHtml(text)}</div>`;
              }
              if (synthData.suggested_next_questions?.length > 0) {
                contentHtml += `<h4>Suggested Next Questions // Strategic Vectors</h4><ul class="report-list">`;
                synthData.suggested_next_questions.forEach((q: string) => {
                  contentHtml += `<li>${parseMdToHtml(q)}</li>`;
                });
                contentHtml += `</ul>`;
              }
              if (synthData.fact_check?.length > 0) {
                contentHtml += `<h4>Fact Verification Audit</h4><table><thead><tr><th>Agent</th><th>Verdict</th><th>Claim & Source Context</th></tr></thead><tbody>`;
                synthData.fact_check.forEach((f: any) => {
                  contentHtml += `<tr><td><strong>${parseMdInline(f.agent)}</strong></td><td><strong class="verdict-tag">${parseMdInline(f.verdict)}</strong></td><td><b>"${parseMdInline(f.claim)}"</b><br/><span class="context-text">${parseMdInline(f.context)}</span></td></tr>`;
                });
                contentHtml += `</tbody></table>`;
              }
              if (synthData.radar_data?.length > 0) {
                contentHtml += `<h4>Spectrum Analysis Scorecard</h4><table><thead><tr><th>Axiological Axis</th><th>Intellectual Ratings</th></tr></thead><tbody>`;
                synthData.radar_data.forEach((r: any) => {
                  const scoresList: string[] = [];
                  if (Array.isArray(r.agent_scores)) {
                    r.agent_scores.forEach((as: any) => {
                      scoresList.push(`<span><b>${as.agent}:</b> ${as.score}/10</span>`);
                    });
                  } else {
                    Object.keys(r).forEach((key) => {
                      if (key !== 'axis' && key !== 'agent_scores' && key !== 'axisColor') {
                        scoresList.push(`<span><b>${key}:</b> ${r[key]}/10</span>`);
                      }
                    });
                  }
                  const scoresStr = scoresList.join(' | ');
                  contentHtml += `<tr><td><strong>${r.axis}</strong></td><td>${scoresStr}</td></tr>`;
                });
                contentHtml += `</tbody></table>`;
              }
              if (synthData.heatmap_summary) {
                contentHtml += `<h4>Friction Topology Summaries</h4><div class="synth-meta-text">${parseMdToHtml(synthData.heatmap_summary)}</div>`;
              }
              if (synthData.alignment_quotes?.length > 0) {
                contentHtml += `<h4>Alignment Log</h4>`;
                synthData.alignment_quotes.forEach((aq: any) => {
                  contentHtml += `<blockquote><b>[${aq.type.toUpperCase()}]</b> (${aq.agents.join(', ')}):<br/>"${parseMdInline(aq.quote)}"</blockquote>`;
                });
              }
           } else {
              contentHtml = `<div class="synth-meta-text">${parseMdToHtml(msg.text)}</div>`;
           }
           
           synthesizerHtml = `
              <div class="turn-header font-sans">COHESIBLE SYNTHESIS // META-REPORT</div>
              <div class="synth-meta-card">
                 <div style="font-family: var(--font-mono); font-size: 11px; color: #FFD100; letter-spacing: 0.1em; margin-bottom: 15px; font-weight: bold; text-transform: uppercase;">The Synthesizer // Meta-Analytical Brief</div>
                 ${contentHtml}
              </div>
           `;
        }
        
        conversationHtml += `
          <div class="strategic-turn-container">
            ${userQueryHtml}
            ${agentsGridHtml}
            ${synthesizerHtml}
          </div>
        `;
      });
      conversationHtml += '</div>';
    }

    // Build the Document Canvas Component
    let canvasDataHtml = '';
    if (conversation.canvasText) {
        canvasDataHtml = `
            <div class="canvas-outer-frame">
                <div class="canvas-header">
                    <div class="canvas-header-title">
                        <span class="pulse-indicator"></span> ACTIVE STRATEGIC CANVAS
                    </div>
                    <div class="canvas-header-meta">
                        Lines: ${conversation.canvasText.split('\n').length} // UTC Archive
                    </div>
                </div>
                <div class="canvas-fidelity-wrapper">
                    <pre><code>${conversation.canvasText}</code></pre>
                </div>
            </div>
        `;
    }

    if (conversation.marginNotes && conversation.marginNotes.length > 0) {
        canvasDataHtml += `
            <div class="margin-notes-section">
                <div class="section-title">Canvas Segment Interventions</div>
                <div class="margin-notes-grid">
                    ${conversation.marginNotes.map((note: any) => {
                        let noteAgentColor = '#888888';
                        const foundAgent = ROLES.find(r => r.id === note.agentId) || LAB_ROLES.find(r => r.id === note.agentId) || (conversation.customAgents && conversation.customAgents.find((ca: any) => ca.id === note.agentId || ca.name === note.agent));
                        if (foundAgent) {
                           noteAgentColor = foundAgent.color || '#888888';
                        }
                        return `
                        <div class="margin-note-card" style="border-left: 3px solid ${noteAgentColor}">
                            <div class="note-agent" style="color: ${noteAgentColor}">${note.agent ? note.agent.toUpperCase() : 'AGENT'}</div>
                            <div class="note-quote">"${note.quote}"</div>
                            <div class="note-comment">${note.comment}</div>
                        </div>
                        `;
                    }).join('')}
                </div>
            </div>
        `;
    }

    // Build Session Resolution & Retrospectives
    let retrospectiveHtml = '';
    if (conversation.retrospective) {
      const answersList = Array.isArray(conversation.retrospective.answers) ? conversation.retrospective.answers : [];
      retrospectiveHtml += `
        <div class="section-title">Session Resolution & Evaluation</div>
        <div class="retro-card status-${conversation.retrospective.status.toLowerCase()}">
          <div class="retro-status-badge">Verdict: ${conversation.retrospective.status}</div>
          <div class="retro-answers">
            ${answersList.map((a: any) => `
              <div class="retro-qa">
                <div class="retro-question">Q: ${a.question}</div>
                <div class="retro-answer">A: ${a.answer}</div>
              </div>
            `).join('')}
          </div>
        </div>
      `;
    }

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${title} - Nodus Strategic Brief</title>
    <!-- Premium Google Fonts -->
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;700&family=Lora:ital,wght@0,400;0,500;0,600;1,400&display=swap" rel="stylesheet">
    <style>
        /* LUXURIOUS TACTICAL STYLING */
        :root {
            --bg: #FAFAF9;
            --text-main: #18181B;
            --text-muted: #52525B;
            --border-light: #E4E4E7;
            --border-dark: #18181B;
            --font-serif: "Lora", Georgia, Cambria, serif;
            --font-mono: "JetBrains Mono", monospace;
            --font-sans: "Inter", sans-serif;
        }

        body {
            background: var(--bg);
            color: var(--text-main);
            font-family: var(--font-sans);
            line-height: 1.65;
            margin: 0;
            padding: 50px 30px;
            font-size: 15px;
            -webkit-font-smoothing: antialiased;
        }

        .container {
            max-width: 960px;
            margin: 0 auto;
        }

        /* HEADER */
        .header {
            border-bottom: 2px solid var(--border-dark);
            padding-bottom: 30px;
            margin-bottom: 50px;
        }

        .header-system-tag {
            font-family: var(--font-mono);
            font-size: 10px;
            text-transform: uppercase;
            letter-spacing: 0.3em;
            color: #D97706;
            font-weight: 800;
            margin-bottom: 10px;
        }

        .title {
            font-family: var(--font-sans);
            font-size: 32px;
            font-weight: 800;
            letter-spacing: -0.03em;
            margin: 0 0 16px 0;
            color: var(--text-main);
        }

        .meta-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
            gap: 15px;
            font-family: var(--font-mono);
            font-size: 11px;
            color: var(--text-muted);
            text-transform: uppercase;
            letter-spacing: 0.08em;
        }

        .meta-item {
            border-top: 1px solid var(--border-light);
            padding-top: 10px;
        }

        .session-prompt-hero {
            background: #ffffff;
            border: 1px solid var(--border-light);
            border-left: 6px solid var(--border-dark);
            border-radius: 8px;
            padding: 24px 30px;
            margin-bottom: 40px;
            box-shadow: 0 4px 14px rgba(0,0,0,0.02);
        }

        .hero-label {
            font-family: var(--font-mono);
            font-size: 11px;
            text-transform: uppercase;
            letter-spacing: 0.15em;
            color: #D97706; /* Accessible Amber */
            font-weight: 800;
            margin-bottom: 12px;
        }

        .hero-text {
            font-family: var(--font-serif);
            font-size: 19px !important;
            color: var(--text-main) !important;
            line-height: 1.6 !important;
            font-weight: 500 !important;
            margin: 0 !important;
            border-bottom: none !important;
            padding-bottom: 0 !important;
        }

        /* CANVAS AREA */
        .canvas-outer-frame {
            border: 1px solid var(--border-light);
            border-radius: 6px;
            overflow: hidden;
            margin-bottom: 50px;
            background: #18181C;
            box-shadow: 0 4px 16px rgba(0,0,0,0.06);
        }
        
        .canvas-header {
            background: #1E1E24;
            color: #ffffff;
            padding: 14px 20px;
            display: flex;
            justify-content: space-between;
            align-items: center;
            font-family: var(--font-mono);
            font-size: 11px;
            letter-spacing: 0.08em;
            border-bottom: 1.5px solid #FFD100;
        }

        .pulse-indicator {
            display: inline-block;
            width: 8px;
            height: 8px;
            background: #FFD100;
            border-radius: 50%;
            margin-right: 6px;
            vertical-align: middle;
            animation: pulse-op 2s infinite alternate;
        }

        @keyframes pulse-op {
            from { opacity: 0.4; }
            to { opacity: 1; }
        }

        .canvas-fidelity-wrapper {
            padding: 24px;
            background: #1E1E24;
            color: #fafafa;
            overflow-x: auto;
            font-family: var(--font-mono);
            font-size: 13px;
            line-height: 1.6;
        }

        .canvas-fidelity-wrapper pre {
            margin: 0;
            white-space: pre-wrap;
            word-break: break-all;
        }

        /* MARGIN NOTES */
        .margin-notes-section {
            margin-bottom: 40px;
        }

        .margin-notes-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
            gap: 20px;
            margin-top: 16px;
        }

        .margin-note-card {
            background: #ffffff;
            border: 1px solid var(--border-light);
            border-radius: 4px;
            padding: 16px;
            box-shadow: 0 2px 6px rgba(0,0,0,0.01);
        }

        .note-agent {
            font-family: var(--font-mono);
            font-size: 10px;
            font-weight: 700;
            letter-spacing: 0.05em;
            margin-bottom: 6px;
        }

        .note-quote {
            font-family: var(--font-serif);
            font-size: 13px;
            font-style: italic;
            color: var(--text-muted);
            margin-bottom: 8px;
            border-bottom: 1px dashed var(--border-light);
            padding-bottom: 6px;
        }

        .note-comment {
            font-size: 14px;
            color: var(--text-main);
            line-height: 1.5;
        }

        /* SECTIONS */
        .section-title {
            font-family: var(--font-sans);
            font-size: 20px;
            font-weight: 750;
            color: var(--text-main);
            margin: 60px 0 25px;
            padding-bottom: 12px;
            border-bottom: 2px solid var(--border-dark);
            text-transform: uppercase;
            letter-spacing: 0.05em;
        }

        /* STRATEGIC TRANSMISSION GRIDS */
        .strategic-turn-container {
            margin-bottom: 60px;
        }

        .turn-header {
            font-family: var(--font-mono);
            font-size: 11px;
            font-weight: 850;
            color: #71717A;
            letter-spacing: 0.15em;
            text-transform: uppercase;
            margin-top: 45px;
            margin-bottom: 20px;
            display: flex;
            align-items: center;
            gap: 12px;
        }

        .turn-header::after {
            content: "";
            flex: 1;
            height: 1px;
            background: var(--border-light);
        }

        .user-query-card {
            background: #F4F4F5;
            border-left: 4px solid var(--border-dark);
            padding: 24px;
            border-radius: 0 6px 6px 0;
            margin-bottom: 30px;
        }

        .user-query-meta {
            font-family: var(--font-mono);
            font-size: 9px;
            color: #71717A;
            text-transform: uppercase;
            letter-spacing: 0.1em;
            margin-bottom: 8px;
            font-weight: 700;
        }

        .user-query {
            color: var(--text-main);
            font-size: 16.5px;
            font-weight: 500;
            line-height: 1.6;
            font-family: var(--font-serif);
        }

        /* AGENTS PANEL */
        .agents-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
            gap: 20px;
            margin-bottom: 30px;
        }

        .agent-brief-card {
            background: #ffffff;
            border: 1px solid var(--border-light);
            border-top: 3px solid var(--agent-color);
            border-radius: 6px;
            padding: 20px;
            box-shadow: 0 4px 12px rgba(0,0,0,0.02);
            display: flex;
            flex-direction: column;
            gap: 12px;
            transition: all 0.2s ease;
        }

        .agent-brief-card:hover {
            transform: translateY(-2px);
            box-shadow: 0 6px 16px rgba(0,0,0,0.04);
        }

        .agent-card-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            border-bottom: 1px solid #F4F4F5;
            padding-bottom: 10px;
            margin-bottom: 4px;
        }

        .agent-card-name {
            font-family: var(--font-sans);
            font-size: 13.5px;
            font-weight: 800;
            text-transform: uppercase;
            letter-spacing: 0.05em;
        }

        .agent-card-timestamp {
            font-family: var(--font-mono);
            font-size: 9px;
            color: #a1a1aa;
        }

        .agent-provocation-text {
            font-family: var(--font-serif);
            font-size: 15px;
            font-weight: 500;
            line-height: 1.6;
            color: #181c24;
        }

        .agent-rationale-box {
            margin-top: 12px;
            border-top: 1px dashed var(--border-light);
            padding-top: 12px;
        }

        .agent-rationale-title {
            font-family: var(--font-mono);
            font-size: 11px;
            font-weight: 700;
            text-transform: uppercase;
            letter-spacing: 0.08em;
            margin-bottom: 10px;
        }

        .agent-rationale-content {
            font-size: 13.5px;
            line-height: 1.6;
            color: #52525B;
        }

        /* METABRIEF CARD styling */
        .synth-meta-card {
            background: #18181C;
            border-left: 4px solid #FFD100;
            border-radius: 0 8px 8px 0;
            padding: 30px;
            color: #fafaf9;
            box-shadow: 0 6px 20px rgba(0,0,0,0.06);
            margin-bottom: 40px;
        }

        .synth-meta-card h4 {
            font-family: var(--font-sans);
            font-size: 13.5px;
            font-weight: 800;
            color: #ffffff;
            letter-spacing: 0.1em;
            text-transform: uppercase;
            margin-top: 25px;
            margin-bottom: 12px;
            border-bottom: 1px solid rgba(255,255,255,0.08);
            padding-bottom: 6px;
        }

        .synth-meta-card h4:first-of-type {
            margin-top: 0;
        }

        .synth-meta-text {
            font-family: var(--font-serif);
            font-size: 15.5px;
            line-height: 1.7;
            color: #e4e4e7;
        }

        /* TABLES WITHIN meta briefs */
        .synth-meta-card table {
            width: 100%;
            border-collapse: collapse;
            margin: 1.5em 0;
            font-family: var(--font-sans);
            font-size: 13px;
            background: rgba(255,255,255,0.02);
            border-radius: 4px;
            overflow: hidden;
        }

        .synth-meta-card th, .synth-meta-card td {
            border-bottom: 1px solid rgba(255,255,255,0.06);
            padding: 10px 14px;
            text-align: left;
            vertical-align: top;
        }

        .synth-meta-card th {
            color: #ffffff;
            background: rgba(255,255,255,0.05);
            font-size: 11px;
            text-transform: uppercase;
            letter-spacing: 0.08em;
            font-weight: 700;
        }

        .synth-meta-card blockquote {
            background: rgba(255,255,255,0.03);
            border-left: 3px solid #ffffff;
            margin: 1.5em 0;
            padding: 12px 18px;
            font-style: italic;
            color: #d4d4d8;
            border-radius: 0 4px 4px 0;
        }

        .synth-meta-card blockquote b {
            font-family: var(--font-mono);
            color: #ffffff;
            font-size: 10px;
            text-transform: uppercase;
            letter-spacing: 0.05em;
        }

        /* RETROSPECTIVES */
        .retro-card {
            background: #ffffff;
            border: 1px solid var(--border-light);
            border-radius: 8px;
            padding: 24px;
            margin-bottom: 40px;
            box-shadow: 0 4px 12px rgba(0,0,0,0.01);
        }

        .retro-card.status-satisfied {
            border-left: 4px solid #10B981;
        }

        .retro-card.status-unsatisfied {
            border-left: 4px solid #EF4444;
        }

        .retro-card.status-needs_more {
            border-left: 4px solid #F59E0B;
        }

        .retro-status-badge {
            font-family: var(--font-mono);
            font-size: 11px;
            text-transform: uppercase;
            font-weight: 800;
            color: var(--text-main);
            letter-spacing: 0.1em;
            margin-bottom: 20px;
        }

        .retro-qa {
            margin-bottom: 16px;
            border-bottom: 1px solid #F4F4F5;
            padding-bottom: 12px;
        }

        .retro-qa:last-child {
            margin-bottom: 0;
            border-bottom: none;
            padding-bottom: 0;
        }

        .retro-question {
            font-weight: 700;
            font-size: 14.5px;
            color: var(--text-main);
            margin-bottom: 4px;
        }

        .retro-answer {
            color: var(--text-muted);
            font-size: 14px;
        }

        /* PARSER REUSABLES */
        .report-list {
            padding-left: 20px;
            margin: 1em 0;
            font-size: 14.5px;
        }

        .report-list li {
            margin-bottom: 6px;
            line-height: 1.65;
        }

        .code-block {
            background: #18181C;
            color: #fafafa;
            padding: 16px;
            border-radius: 4px;
            font-family: var(--font-mono);
            font-size: 12px;
            overflow-x: auto;
            margin: 1.5em 0;
        }

        .inline-code {
            font-family: var(--font-mono);
            background: #E4E4E7;
            color: #18181B;
            padding: 2px 5px;
            border-radius: 3px;
            font-size: 12.5px;
        }

        /* Custom MD elements style override */
        h1, h2, h3, h4, h5, h6 {
            font-family: var(--font-sans);
            color: var(--text-main);
            margin-top: 28px;
            margin-bottom: 12px;
            line-height: 1.35;
        }
        
        h1 { font-size: 21px; font-weight: 800; border-bottom: 1px dashed var(--border-light); padding-bottom: 6px; }
        h2 { font-size: 18px; font-weight: 700; margin-top: 24px; }
        h3 { font-size: 15px; font-weight: 600; margin-top: 20px; }

        /* Within Dark Cards (Synthesizer Meta-brief Card) override */
        .synth-meta-card h1, 
        .synth-meta-card h2, 
        .synth-meta-card h3, 
        .synth-meta-card h4, 
        .synth-meta-card h5 {
            color: #ffffff;
            border-bottom-color: rgba(255,255,255,0.1);
        }
        .synth-meta-card h1 { font-size: 18px; color: #ffffff; }
        .synth-meta-card h2 { font-size: 16px; color: #E4E4E7; border-bottom: none; padding-bottom: 0; }
        .synth-meta-card h3 { font-size: 14px; color: #D4D4D8; }
        .synth-meta-card .md-paragraph {
            font-size: 14.5px;
            color: #e4e4e7;
        }

        .md-paragraph {
            margin: 0 0 12px 0;
            font-size: 15px;
            line-height: 1.65;
            color: var(--text-main);
        }
        
        .md-spacer {
            height: 12px;
        }

        /* FOOTER */
        .footer {
            margin-top: 100px;
            text-align: center;
            font-family: var(--font-mono);
            font-size: 10px;
            color: var(--text-muted);
            border-top: 1px solid var(--border-light);
            padding-top: 40px;
            letter-spacing: 0.15em;
        }

        /* PRINT OPTIMIZATION */
        @media print {
            body { background: #ffffff; padding: 0; font-size: 12pt; color: #000000; }
            .container { max-width: 100%; }
            .canvas-fidelity-wrapper { background: #fafafa !important; color: #000000 !important; border: 1px solid #000 !important; }
            .synth-meta-card { background: #fafafa !important; color: #000000 !important; border-left: 4px solid #000 !important; border: 1px solid #bbb; }
            .synth-meta-card h4 { color: #000000 !important; border-bottom: 1px solid #000 !important; }
            .agent-brief-card { page-break-inside: avoid; border: 1px solid #bbb !important; }
            .report-list, blockquote, table { page-break-inside: avoid; }
        }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <div class="header-system-tag">NODUS DECODE BRIEF ARCHIVE</div>
            <h1 class="title">${title}</h1>
            <div class="meta-grid">
                <div class="meta-item">
                    <strong>Brief Identity ID</strong><br>
                    ${Math.random().toString(36).substr(2, 9).toUpperCase()}
                </div>
                <div class="meta-item">
                    <strong>Extraction Timestamp</strong><br>
                    ${date}
                </div>
                <div class="meta-item">
                    <strong>Integrity System</strong><br>
                    NODUS MULTI-VISUAL METABRIEF
                </div>
            </div>
        </div>

        ${heroQuestionHtml}
        ${canvasDataHtml}
        ${conversationHtml}
        ${retrospectiveHtml}

        <div class="footer">
            CONFIDENTIAL STRATEGIC ARCHIVES // DATA CAPTURED VIA INTEGRATED NODUS NETWORKS
        </div>
    </div>
</body>
</html>`;
};

  const handleSaveRetrospective = (data: SessionRetrospective) => {
    if (!currentId) return;
    updateConv(currentId, c => ({ ...c, retrospective: data }));
  };

  const handleExport = (format: 'md' | 'html' = 'md') => {
    if (!currentConv) return;
    
    if (format === 'html') {
        handleExportHTML();
        return;
    }

    const md = generateArtifactMarkdown(currentConv, 'full');
    const safeTitle = (currentConv?.title || 'report').toLowerCase().replace(/\s+/g, '_');
    void saveFile(`${safeTitle}_full.md`, md, 'text/markdown');
  };

  const handleExportHTML = () => {
    if (!currentConv) return;
    const html = generateArtifactHTML(currentConv);
    const safeTitle = (currentConv?.title || 'report').toLowerCase().replace(/\s+/g, '_');
    void saveFile(`${safeTitle}.html`, html, 'text/html');
  };

  const handleCopyText = () => {
    if (!currentConv) return;
    const md = generateArtifactMarkdown(currentConv, 'full');
    
    // Modern API
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(md).catch(err => {
        console.error('Modern copy failed, trying fallback: ', err);
        fallbackCopyText(md);
      });
    } else {
      fallbackCopyText(md);
    }
  };

  const fallbackCopyText = (text: string) => {
    try {
      const textArea = document.createElement("textarea");
      textArea.value = text;
      // Ensure it's not visible or causing layout shifts
      textArea.style.position = "fixed";
      textArea.style.left = "-9999px";
      textArea.style.top = "0";
      document.body.appendChild(textArea);
      textArea.focus();
      textArea.select();
      document.execCommand('copy');
      document.body.removeChild(textArea);
    } catch (err) {
      console.error('Fallback copy failed: ', err);
    }
  };

  const handleExportCanvas = () => {
    if (!currentConv) return;
    const md = generateArtifactMarkdown(currentConv, 'canvas');
    const safeTitle = (currentConv?.title || 'report').toLowerCase().replace(/\s+/g, '_');
    void saveFile(`${safeTitle}_canvas.md`, md, 'text/markdown');
  };

  const handleSuggestExperts = async (topic: string) => {
    if (!topic.trim() || isSuggesting || !currentId) return;
    setIsSuggesting(true);

    try {
      const activeSettings = currentConv?.roleSettings || settings;
      const panel = activeAgentIds
        .filter(id => id !== 'user' && id !== 'synthesizer')
        .map(id => resolveAgent(id, activeSettings, appMode));
      const suggestions = await suggestExperts(topic, panel, getAI());
      
      updateConv(currentId, c => {
        const newAgents = suggestions.map((s: any) => ({
          id: `custom-${uuidv4()}`,
          thinkerId: `custom-${uuidv4()}`,
          name: s.name,
          color: s.color,
          systemInstruction: s.systemInstruction,
          model: MODEL_IDS.BALANCED
        }));
        
        return {
          ...c,
          customAgents: [...c.customAgents, ...newAgents],
          activeAgentIds: [...c.activeAgentIds, ...newAgents.map((a: any) => a.id)]
        };
      });

    } catch (error: any) {
      console.error("Failed to suggest experts", error);
      if (isQuotaError(error)) {
        setShowQuotaError(true);
      }
    }
    setIsSuggesting(false);
  };

  /**
   * Convergence check (Phase 2): after a round, one quick-tier call compares the
   * agents' stances. The result sits on the round's last message and shows as a
   * strip under the round; friction injection waits for the user (handleInjectFriction).
   * Runs in the background so the Debate and Synthesize buttons are not held up.
   */
  const runConvergence = async (targetId: string, holderId: string | undefined, question: string, stances: { agentId: string; name: string; stance: AgentStance }[]) => {
    if (!convergenceSettings.enabled || !holderId || stances.length < 2) return;
    const setState = (convergence: ConvergenceState) => updateConv(targetId, c => ({
      ...c,
      messages: c.messages.map(m => m.id === holderId ? { ...m, convergence } : m)
    }));
    setState({ status: 'checking' });
    try {
      const result = await checkConvergence({ question, stances }, getAI(), { onUsage: addAgentUsage });
      setState({ status: 'done', result });
    } catch (error: any) {
      console.error('Convergence check failed:', error);
      if (isQuotaError(error)) setShowQuotaError(true);
      setState({ status: 'error', error: String(error?.message || error).slice(0, 300) });
    }
  };

  /**
   * Re-runs a failed convergence check (one call, on request). The holder closes its round:
   * walk back over replies of the same kind (opening or debate) up to the previous check,
   * and use each agent's latest stance there.
   */
  const handleRetryConvergence = (holderId: string) => {
    if (!currentId) return;
    const { userMsg, agentMsgs } = roundOf(holderId);
    const end = agentMsgs.findIndex(m => m.id === holderId);
    if (end < 0) return;
    const kind = (m: Message) => m.isFriction ? 'friction' : m.isDebate ? 'debate' : 'opening';
    let start = end;
    while (start > 0 && kind(agentMsgs[start - 1]) === kind(agentMsgs[end]) && !agentMsgs[start - 1].convergence) start--;
    const latest = latestStances(agentMsgs.slice(start, end + 1));
    const stances = Object.entries(latest).map(([agentId, stance]) => ({ agentId, name: speakerName(agentId, activeSettings, appMode), stance }));
    runConvergence(currentId, holderId, userMsg?.text || '', stances);
  };

  /** The round (user message and the replies after it) that contains message `id`. */
  const roundOf = (id: string) => {
    const idx = messages.findIndex(m => m.id === id);
    let start = idx;
    while (start >= 0 && messages[start].roleId !== 'user') start--;
    let end = idx + 1;
    while (end < messages.length && messages[end].roleId !== 'user') end++;
    return { userMsg: messages[start] as Message | undefined, agentMsgs: messages.slice(start + 1, end).filter(m => m.roleId !== 'synthesizer') };
  };

  /** Each agent's latest tracked stance among `msgs`. */
  const latestStances = (msgs: Message[]) => {
    const latest: Record<string, AgentStance> = {};
    msgs.forEach(m => { if (m.stance && !m.isTyping) latest[m.roleId] = m.stance; });
    return latest;
  };

  /**
   * Friction injection: the minority voice (lowest mean agreement in the convergence
   * check) argues the strongest case against the panel's consensus. Only on request.
   */
  const handleInjectFriction = async (holderId: string) => {
    if (!currentId || isProcessing) return;
    const sessionId = currentId;
    const holder = messages.find(m => m.id === holderId);
    const result = holder?.convergence?.result;
    if (!holder || !result || holder.convergence?.frictionMessageId) return;
    const { userMsg, agentMsgs } = roundOf(holderId);
    if (!userMsg) return;
    const speaking = agentMsgs.map(m => m.roleId).filter(id => activeAgentIds.includes(id));
    const agentId = result.minorityId && speaking.includes(result.minorityId) ? result.minorityId : speaking[0];
    if (!agentId) return;

    setIsProcessing(true);
    const frictionId = uuidv4();
    updateConv(sessionId, c => ({
      ...c,
      messages: [
        ...c.messages.map(m => m.id === holderId ? { ...m, convergence: { ...m.convergence!, frictionMessageId: frictionId } } : m),
        { id: frictionId, roleId: agentId, text: '', isTyping: true, isFriction: true },
      ]
    }));
    const setCard = (patch: Partial<Message>) => updateConv(sessionId, c => ({
      ...c,
      messages: c.messages.map(m => m.id === frictionId ? { ...m, ...patch } : m)
    }));
    try {
      const { provocation, fullAnalysis, stance } = await runFrictionTurn({
        agent: { ...resolveAgent(agentId, activeSettings, appMode), id: agentId },
        debateRules: getDebateRulesStr(currentConv, appMode),
        problem: userMsg.text,
        consensus: result.consensus || "the position most of the panel shares",
        council: agentMsgs.map(m => ({ name: speakerName(m.roleId, activeSettings, appMode), text: statementText(m.text, m.fullAnalysis) })),
        previousStance: latestStances(agentMsgs)[agentId],
      }, getAI(), {
        onPartial: (p) => setCard({ text: p.text, fullAnalysis: p.fullAnalysis }),
        onUsage: addAgentUsage,
      });
      setCard({ text: provocation || fullAnalysis, fullAnalysis, stance, isTyping: false });
    } catch (error: any) {
      console.error('Friction turn failed:', error);
      if (isQuotaError(error)) setShowQuotaError(true);
      setCard({ text: '[Analysis Failed]', fullAnalysis: undefined, isTyping: false });
    }
    setIsProcessing(false);
  };

  const handleSend = async (text: string, attachments: Attachment[] = [], overrideId?: string, systemInjection?: string) => {
    const targetId = overrideId || currentId;
    if ((!text.trim() && attachments.length === 0) || isProcessing || !targetId || messages.some(m => m.isTyping)) return;

    // Explicitly derive current agents based on mode
    const currentAgents = appMode === 'LAB' ? LAB_ROLES : ROLES;

    const userMsg: Message = { id: uuidv4(), roleId: 'user', text, attachments };
    
    updateConv(targetId, c => {
      const isFirst = c.messages.length === 0;
      return {
        ...c,
        title: isFirst ? (text.substring(0, 30) || 'Document Analysis') + (text.length > 30 ? '...' : '') : c.title,
        messages: [...c.messages, userMsg]
      };
    });
    
    setIsProcessing(true);

    let liveContext = '';
    if (isNewsModeEnabled && text.trim()) {
      liveContext = await fetchLiveContext(text);
    }

    const latestConv = conversations.find(c => c.id === targetId) || currentConv;
    const activeSettings = latestConv?.roleSettings || settings;

    const defaultOrder = [
      ...currentAgents.map(r => r.id),
      ...(latestConv?.customAgents || []).map(a => a.id)
    ];
    let order = latestConv?.agentOrder || defaultOrder;
    const missing = defaultOrder.filter(id => !order.includes(id));
    order = [...order, ...missing];

    const allAvailableAgents = [
      ...currentAgents.map(r => getActiveAgent(r.id, activeSettings, appMode)),
      ...(latestConv?.customAgents || [])
    ];
    
    // Only run agents that are currently active and sort them
    let agentsToRun = allAvailableAgents
      .filter(a => latestConv?.activeAgentIds.includes(a.id))
      .sort((a, b) => {
        const orderA = order.indexOf(a.id);
        const orderB = order.indexOf(b.id);
        return (orderA === -1 ? 999 : orderA) - (orderB === -1 ? 999 : orderB);
      });
    
    // Fallback: If in LAB mode and no agents matched (likely due to ID migration), run all available Lab agents
    if (agentsToRun.length === 0 && appMode === 'LAB' && allAvailableAgents.length > 0) {
      agentsToRun = allAvailableAgents;
    }
    
    const independent = openingMode === 'independent';
    // Add all empty messages to state first
    const agentMessages = agentsToRun.map(agent => ({
      id: uuidv4(),
      roleId: agent.id,
      text: '',
      isTyping: true,
      ...(independent ? { isWaiting: true } : {}),
    }));

    updateConv(targetId, c => ({
      ...c,
      messages: [...c.messages, ...agentMessages]
    }));

    const openingInput = {
      agents: agentsToRun,
      text,
      attachments,
      liveContext,
      // LIMIT CONTEXT: Only look at the last 12 messages to save tokens
      history: messages.slice(-12),
      nameOf: (roleId: string) => speakerName(roleId, activeSettings, appMode),
      debateRules: getDebateRulesStr(latestConv, appMode),
      // Lab agents: always search. Council agents: only with News Mode.
      useSearch: appMode === 'LAB' || (appMode === 'COUNCIL' && isNewsModeEnabled),
      systemInjection,
    };

    const nameOfAgent = (roleId: string) => speakerName(roleId, activeSettings, appMode);
    const roundStances: { agentId: string; name: string; stance: AgentStance }[] = [];
    const lastCardId = agentMessages[agentMessages.length - 1]?.id;

    if (independent) {
      // One call per persona; each card streams, finishes or fails on its own.
      const cardId = (roleId: string) => agentMessages.find(am => am.roleId === roleId)?.id;
      const updateCard = (roleId: string, patch: Partial<Message>) => updateConv(targetId, c => ({
        ...c,
        messages: c.messages.map(msg => msg.id === cardId(roleId) ? { ...msg, ...patch } : msg)
      }));
      await runIndependentOpening(openingInput, getAI(), {
        onAgentStart: (roleId) => updateCard(roleId, { isWaiting: false }),
        onAgentText: (roleId, p) => updateCard(roleId, { text: p.text, fullAnalysis: p.fullAnalysis }),
        onAgentDone: (roleId, { provocation, fullAnalysis, stance }) => {
          if (stance) roundStances.push({ agentId: roleId, name: nameOfAgent(roleId), stance });
          updateCard(roleId, { text: provocation || fullAnalysis, fullAnalysis, stance, isTyping: false, isWaiting: false });
        },
        onAgentError: (roleId, error) => {
          if (isQuotaError(error)) setShowQuotaError(true);
          updateCard(roleId, { text: isQuotaError(error) ? '[Connection lost]' : '[Analysis Failed]', fullAnalysis: undefined, isTyping: false, isWaiting: false });
        },
        onUsage: addAgentUsage,
      });
      setIsProcessing(false);
      runConvergence(targetId, lastCardId, text, agentsToRun.flatMap(a => roundStances.filter(s => s.agentId === a.id)));
      return;
    }

    // Quick opening: one combined "Task Force Orchestrator" call writes every agent's reply.
    const result = await runOpeningRound(openingInput, getAI(), { onUsage: addAgentUsage });

    if (result.status === 'ok') {
      // Fan-out updates
      updateConv(targetId, c => ({
        ...c,
        messages: c.messages.map(msg => {
          const response = result.responses.find((r: any) => r.agentId === msg.roleId);
          if (response && agentMessages.some(am => am.id === msg.id)) {
            return {
              ...msg,
              text: response.provocation || response.full_analysis,
              fullAnalysis: response.full_analysis,
              stance: response.stance,
              isTyping: false
            };
          }
          return msg;
        })
      }));
      agentsToRun.forEach(a => {
        const stance = result.responses.find(r => r.agentId === a.id)?.stance;
        if (stance) roundStances.push({ agentId: a.id, name: nameOfAgent(a.id), stance });
      });
      runConvergence(targetId, lastCardId, text, roundStances);
    } else if (result.status === 'invalid') {
      // Fallback: Mark all as failed
      updateConv(targetId, c => ({
        ...c,
        messages: c.messages.map(msg =>
          agentMessages.some(am => am.id === msg.id)
            ? { ...msg, text: '[Analysis Failed - Invalid JSON]', isTyping: false }
            : msg
        )
      }));
    } else {
      if (isQuotaError(result.error)) {
        setShowQuotaError(true);
      }
      updateConv(targetId, c => ({
        ...c,
        messages: c.messages.map(msg =>
          agentMessages.some(am => am.id === msg.id)
            ? { ...msg, text: '[Connection lost]', isTyping: false }
            : msg
        )
      }));
    }

    setIsProcessing(false);
  };

  const handleRebuttal = async (messageId: string, targetAgentId: string, attackingAgentId: string) => {
    if (!currentId || isProcessing) return;

    const targetMsg = messages.find(m => m.id === messageId);
    if (!targetMsg) return;

    const activeSettings = currentConv?.roleSettings || settings;
    const attacker = resolveAgent(attackingAgentId, activeSettings, appMode);
    
    // Create rebuttal entry
    const rebuttalId = uuidv4();
    updateConv(currentId, c => ({
      ...c,
      messages: c.messages.map(msg => 
        msg.id === messageId ? {
          ...msg,
          rebuttals: [...(msg.rebuttals || []), {
            id: rebuttalId,
            agentId: attackingAgentId,
            text: '',
            isTyping: true
          }]
        } : msg
      )
    }));

    try {
      await streamRebuttal({ attacker, targetName: speakerName(targetAgentId, activeSettings, appMode), targetText: statementText(targetMsg.text, targetMsg.fullAnalysis, 1500) }, getAI(), {
        onText: (fullText) => updateConv(currentId, c => ({
          ...c,
          messages: c.messages.map(msg =>
            msg.id === messageId ? {
              ...msg,
              rebuttals: (msg.rebuttals || []).map(r =>
                r.id === rebuttalId ? { ...r, text: fullText } : r
              )
            } : msg
          )
        })),
        onUsage: addAgentUsage,
      });

      updateConv(currentId, c => ({
        ...c,
        messages: c.messages.map(msg => 
          msg.id === messageId ? {
            ...msg,
            rebuttals: (msg.rebuttals || []).map(r => 
              r.id === rebuttalId ? { ...r, isTyping: false } : r
            )
          } : msg
        )
      }));

    } catch (error) {
      console.error("Rebuttal failed", error);
      updateConv(currentId, c => ({
        ...c,
        messages: c.messages.map(msg => 
          msg.id === messageId ? {
            ...msg,
            rebuttals: (msg.rebuttals || []).map(r => 
              r.id === rebuttalId ? { ...r, text: '[Rebuttal failed]', isTyping: false } : r
            )
          } : msg
        )
      }));
    }
  };




  // The round a synthesis belongs to: its user message and the replies before it.
  // With an id not in the list (a synthesis about to be added), the latest round.
  const getSynthesisRound = (synthId: string) => {
    let end = messages.findIndex(m => m.id === synthId);
    if (end === -1) end = messages.length;
    let start = end - 1;
    while (start >= 0 && messages[start].roleId !== 'user') start--;
    return { userMsg: messages[start] as Message | undefined, agentMessages: messages.slice(start + 1, end), roundMessages: messages.slice(Math.max(start, 0), end) };
  };

  /** The round's latest stance per agent and its latest convergence pairs, for the synthesizer. */
  const synthesisStances = (agentMessages: Message[]) => {
    const latest = latestStances(agentMessages);
    const order = [...new Set(agentMessages.map(m => m.roleId))].filter(id => latest[id]);
    const lastCheck = [...agentMessages].reverse().find(m => m.convergence?.result)?.convergence?.result;
    return {
      stances: order.map(id => ({ name: speakerName(id, activeSettings, appMode), stance: latest[id] })),
      agreementPairs: lastCheck?.pairs,
    };
  };

  // Streams a synthesis into message `synthId`; new syntheses, retries and corrections all use it.
  const runSynthesis = async (synthId: string, mode: SynthesisMode, round: ReturnType<typeof getSynthesisRound>, corrections?: { feedback: string; previousFacts: any[] }) => {
    if (!currentId) throw new Error('No session');
    const sessionId = currentId;
    const { synthesizerData, fullText } = await synthesize({
      mode,
      userText: round.userMsg?.text || '',
      agentMessages: round.agentMessages,
      nameOf: (roleId) => speakerName(roleId, activeSettings, appMode),
      activeAgentNames: getActiveAgentNames(),
      taskForcePurpose,
      synthAgent: getActiveAgent('synthesizer', activeSettings, appMode),
      roundMessages: round.roundMessages,
      corrections,
      ...synthesisStances(round.agentMessages),
    }, getAI(), {
      onFactCheckSources: (sources) => updateConv(sessionId, c => ({
        ...c,
        messages: c.messages.map(msg =>
          msg.id === synthId ? {
            ...msg,
            factCheck: {
              ...msg.factCheck,
              sources
            } as FactCheck
          } : msg
        )
      })),
      onText: (text) => updateConv(sessionId, c => ({
        ...c,
        messages: c.messages.map(msg =>
          msg.id === synthId ? { ...msg, text } : msg
        )
      })),
      onUsage: addSynthUsage,
    });
    updateConv(sessionId, c => ({
      ...c,
      messages: c.messages.map(msg =>
        msg.id === synthId ? { ...msg, isTyping: false, synthesizerData, sessionTokens: { ...tokensRef.current } } : msg
      )
    }));
    return { synthesizerData, fullText };
  };

  const handleRetry = async (messageId: string) => {
    if (!currentId) return;
    
    const targetMsg = messages.find(m => m.id === messageId);
    if (!targetMsg || targetMsg.isTyping) return;

    // Determine if it's a synthesizer message or a regular agent message
    if (targetMsg.roleId === 'synthesizer') {
      // Retry synthesis
      
      // Reset message state
      updateConv(currentId, c => ({
        ...c,
        messages: c.messages.map(msg => 
          msg.id === messageId ? { ...msg, text: '', isTyping: true, factCheck: undefined } : msg
        )
      }));

      try {
        await runSynthesis(messageId, targetMsg.synthesisMode || 'standard', getSynthesisRound(messageId));
      } catch (error: any) {
        console.error('Error retrying synthesis:', error);
        if (isQuotaError(error)) {
          setShowQuotaError(true);
        }
        updateConv(currentId, c => ({
          ...c,
          messages: c.messages.map(msg => 
            msg.id === messageId ? { ...msg, text: '[Synthesis failed]', isTyping: false } : msg
          )
        }));
      }

    } else {
      // Retry regular agent
      
      // Reset message state
      updateConv(currentId, c => ({
        ...c,
        messages: c.messages.map(msg => 
          msg.id === messageId ? { ...msg, text: '', isTyping: true } : msg
        )
      }));

      try {
        const agent = resolveAgent(targetMsg.roleId, currentConv?.roleSettings || settings, currentConv?.mode);

        // Reconstruct context
        // Find the user message that triggered this batch
        // We assume the batch is bounded by user messages
        const msgIndex = messages.findIndex(m => m.id === messageId);
        const previousMessages = messages.slice(0, msgIndex);
        const lastUserMsg = [...previousMessages].reverse().find(m => m.roleId === 'user');
        
        if (!lastUserMsg) {
          throw new Error('Could not find original user prompt');
        }

        // Context: everything before the prompt
        const contextMessages = previousMessages.filter(m => m.id !== lastUserMsg.id);

        const { provocation, fullAnalysis, stance } = await retryAgent({
          agent,
          debateRules: getDebateRulesStr(currentConv, currentConv?.mode),
          topic: lastUserMsg.text,
          contextMessages,
          nameOf: (roleId) => speakerName(roleId, currentConv?.roleSettings || settings, currentConv?.mode),
          previousMessages,
          attachments: lastUserMsg.attachments,
        }, getAI(), {
          onPartial: (p) => updateConv(currentId, c => ({
            ...c,
            messages: c.messages.map(msg =>
              msg.id === messageId ? { ...msg, text: p.text, fullAnalysis: p.fullAnalysis } : msg
            )
          })),
          onUsage: addAgentUsage,
        });

        updateConv(currentId, c => ({
          ...c,
          messages: c.messages.map(msg =>
            msg.id === messageId ? { ...msg, isTyping: false, text: provocation, fullAnalysis, stance } : msg
          )
        }));

      } catch (error: any) {
        console.error('Error retrying agent:', error);
        if (isQuotaError(error)) {
          setShowQuotaError(true);
        }
        updateConv(currentId, c => ({
          ...c,
          messages: c.messages.map(msg => 
            msg.id === messageId ? { ...msg, text: '[Connection lost]', isTyping: false } : msg
          )
        }));
      }
    }
  };

  const handleRegenerateFailed = () => {
    if (!currentId) return;
    
    // Find the last group of messages
    let groupStart = messages.length - 1;
    while (groupStart >= 0 && messages[groupStart].roleId !== 'user') {
      groupStart--;
    }
    const agentMsgs = messages.slice(groupStart + 1).filter(m => m.roleId !== 'synthesizer');
    
    agentMsgs.forEach(msg => {
      const safeText = msg.text || '';
      const isError = safeText.startsWith('[Connection lost]') || safeText.startsWith('[Synthesis failed]') || safeText.includes('[Analysis Failed');
      if (isError && !msg.isTyping) {
        handleRetry(msg.id);
      }
    });
  };

  const handleRegenerateWithFactCheck = async (messageId: string) => {
    if (!currentId || isProcessing) return;
    
    const targetMsg = messages.find(m => m.id === messageId);
    if (!targetMsg || targetMsg.roleId !== 'synthesizer' || !targetMsg.factCheck?.text) return;

    setIsProcessing(true);
    
    // Store fact check feedback before clearing message
    const factCheckFeedback = targetMsg.factCheck.text;

    // Reset message state (the Ledger sources stay)
    updateConv(currentId, c => ({
      ...c,
      messages: c.messages.map(msg => 
        msg.id === messageId ? { ...msg, text: '', isTyping: true, factCheck: { sources: msg.factCheck?.sources, status: 'verifying' } } : msg
      )
    }));

    try {
      const round = getSynthesisRound(messageId);
      const { synthesizerData, fullText } = await runSynthesis(messageId, targetMsg.synthesisMode || 'standard', round, {
        feedback: factCheckFeedback,
        // No new Ledger pre-pass: keep the facts it verified last time
        previousFacts: targetMsg.synthesizerData?.fact_check || [],
      });
      // Re-run Fact Check
      await runFactCheck(messageId, synthesizerData?.whitepaper_markdown || fullText, round);
    } catch (error: any) {
      console.error('Error regenerating synthesis:', error);
      if (isQuotaError(error)) {
        setShowQuotaError(true);
      }
      updateConv(currentId, c => ({
        ...c,
        messages: c.messages.map(msg => 
          msg.id === messageId ? { ...msg, text: '[Synthesis failed]', isTyping: false } : msg
        )
      }));
    }
    setIsProcessing(false);
  };

  const handleParameterChange = async (messageId: string, newValue: number) => {
    if (!currentId) return;
    
    const targetMsg = messages.find(m => m.id === messageId);
    if (!targetMsg) return;

    // Update local settings state first for immediate UI feedback
    const roleId = targetMsg.roleId;
    const newSettings = {
      ...(currentConv?.roleSettings || settings),
      [roleId]: {
        ...(currentConv?.roleSettings?.[roleId] || settings[roleId] || DEFAULT_SETTINGS[roleId]),
        parameterValue: newValue
      }
    };
    
    setSettings(newSettings);
    updateConv(currentId, c => ({ ...c, roleSettings: newSettings }));
    
    // Store the card before clearing; the rewrite sees its position and argument
    const originalText = targetMsg.text;
    const originalResponse = statementText(targetMsg.text, targetMsg.fullAnalysis);

    // Reset message state
    updateConv(currentId, c => ({
      ...c,
      messages: c.messages.map(msg => 
        msg.id === messageId ? { ...msg, text: '', isTyping: true, factCheck: undefined } : msg
      )
    }));

    try {
      const agent = resolveAgent(roleId, newSettings, appMode);
      let parameterName = 'Intensity';
      if (roleId === 'synthesizer') parameterName = 'Synthesis Depth';
      else if (!roleId.startsWith('custom-')) {
        const role = [...ROLES, ...LAB_ROLES].find(r => r.id === roleId);
        if (role?.parameter) parameterName = role.parameter.name;
      }

      const { provocation, fullAnalysis, fullText, stance } = await rewriteForParameter({ agent, originalResponse, parameterName, newValue }, getAI(), {
        onPartial: (p) => updateConv(currentId, c => ({
          ...c,
          messages: c.messages.map(msg =>
            msg.id === messageId ? { ...msg, text: p.text, fullAnalysis: p.fullAnalysis } : msg
          )
        })),
      });

      updateConv(currentId, c => ({
        ...c,
        messages: c.messages.map(msg =>
          msg.id === messageId ? {
            ...msg,
            text: provocation || fullText,
            fullAnalysis: fullAnalysis,
            stance: stance || msg.stance,
            isTyping: false
          } : msg
        )
      }));

    } catch (error: any) {
      console.error('Error updating parameter response:', error);
      if (isQuotaError(error)) {
        setShowQuotaError(true);
      }
      updateConv(currentId, c => ({
        ...c,
        messages: c.messages.map(msg => 
          msg.id === messageId ? { ...msg, text: originalText || '[Connection lost]', isTyping: false } : msg
        )
      }));
    }
  };

  // Checks a synthesis against its round's arguments, with search; keeps the Ledger sources.
  const runFactCheck = async (messageId: string, textToCheck: string, round: ReturnType<typeof getSynthesisRound>) => {
    if (!currentId) return;
    const sessionId = currentId;
    updateConv(sessionId, c => ({
      ...c,
      messages: c.messages.map(msg => 
        msg.id === messageId ? { ...msg, factCheck: { sources: msg.factCheck?.sources, status: 'verifying' } } : msg
      )
    }));

    try {
      const factCheck = await checkFacts({
        textToCheck,
        contextMessages: round.agentMessages,
        nameOf: (roleId) => speakerName(roleId, activeSettings, appMode),
        attachmentMessages: round.roundMessages,
      }, getAI());
      updateConv(sessionId, c => ({
        ...c,
        messages: c.messages.map(msg =>
          msg.id === messageId ? { ...msg, factCheck: { sources: msg.factCheck?.sources, ...factCheck } } : msg
        )
      }));
    } catch (fcError: any) {
      console.error('Fact check failed:', fcError);
      if (isQuotaError(fcError)) {
        setShowQuotaError(true);
      }
      updateConv(sessionId, c => ({
        ...c,
        messages: c.messages.map(msg => 
          msg.id === messageId ? { ...msg, factCheck: { sources: msg.factCheck?.sources, status: 'error', text: 'Fact check failed' } } : msg
        )
      }));
    }
  };

  // "Check facts" on a synthesis card.
  const handleFactCheck = (messageId: string) => {
    const msg = messages.find(m => m.id === messageId);
    if (!msg || msg.roleId !== 'synthesizer' || msg.isTyping) return;
    runFactCheck(messageId, msg.synthesizerData?.whitepaper_markdown || msg.text, getSynthesisRound(messageId));
  };

  const handleDeepDive = async (messageId: string, keyword: string) => {
    if (!currentId) return;
    const parentMsg = messages.find(m => m.id === messageId);
    if (!parentMsg) return;

    const activeAgent = resolveAgent(parentMsg.roleId, currentConv?.roleSettings || settings, currentConv?.mode);
    
    const deepDiveId = uuidv4();

    updateConv(currentId, c => ({
      ...c,
      messages: c.messages.map(msg => {
        if (msg.id === messageId) {
          return {
            ...msg,
            deepDives: [...(msg.deepDives || []), { id: deepDiveId, keyword, text: '', isTyping: true }]
          };
        }
        return msg;
      })
    }));

    try {
      const { provocation, fullAnalysis } = await deepDive({ agent: activeAgent, previousText: parentMsg.text, keyword }, getAI(), {
        onPartial: (p) => updateConv(currentId, c => ({
          ...c,
          messages: c.messages.map(msg => {
            if (msg.id === messageId) {
              return {
                ...msg,
                deepDives: msg.deepDives?.map(dd =>
                  dd.id === deepDiveId ? { ...dd, text: p.text, fullAnalysis: p.fullAnalysis } : dd
                )
              };
            }
            return msg;
          })
        })),
        onUsage: addAgentUsage,
      });

      updateConv(currentId, c => ({
        ...c,
        messages: c.messages.map(msg => {
          if (msg.id === messageId) {
            return {
              ...msg,
              deepDives: msg.deepDives?.map(dd =>
                dd.id === deepDiveId ? { ...dd, isTyping: false, text: provocation, fullAnalysis } : dd
              )
            };
          }
          return msg;
        })
      }));

    } catch (error: any) {
      console.error('Error in deep dive:', error);
      if (isQuotaError(error)) {
        setShowQuotaError(true);
      }
      updateConv(currentId, c => ({
        ...c,
        messages: c.messages.map(msg => {
          if (msg.id === messageId) {
            return {
              ...msg,
              deepDives: msg.deepDives?.map(dd => 
                dd.id === deepDiveId ? { ...dd, text: '[Deep dive failed]', isTyping: false } : dd
              )
            };
          }
          return msg;
        })
      }));
    }
  };

  const handleBranchConversation = (scenarioText: string) => {
    if (!currentConv) return;

    const newId = uuidv4();
    const newConv: Conversation = {
      ...currentConv,
      id: newId,
      parentId: currentConv.id,
      branchConcept: scenarioText,
      title: `Branch: ${currentConv.title}`,
      createdAt: Date.now(),
      messages: [...currentConv.messages]
    };

    setConversations(prev => [newConv, ...prev]);
    setCurrentId(newId);
    setIsBranchModalOpen(false);

    // Trigger AI response with system injection
    handleSend(scenarioText, [], newId, buildBlackSwanInjection(scenarioText));
  };

  const handleSynthesize = async (mode: 'standard' | 'conflict' | 'consensus' | 'executive' = 'standard') => {
    if (!currentId || isProcessing) return;
    
    const lastMsg = messages[messages.length - 1];
    if (lastMsg.roleId === 'synthesizer') return;

    const synthId = uuidv4();
    const round = getSynthesisRound(synthId);
    if (!round.userMsg || round.agentMessages.length === 0) return;

    setIsProcessing(true);

    updateConv(currentId, c => ({
      ...c,
      messages: [...c.messages, { id: synthId, roleId: 'synthesizer', text: '', isTyping: true, synthesisMode: mode }]
    }));

    try {
      await runSynthesis(synthId, mode, round);

      // --- INFOGRAPHIC ARCHITECT STEP (DISABLED) ---
      /*
      try {
        const architectResponse = await getAI().models.generateContent({
          model: MODEL_IDS.BALANCED,
          contents: [{ role: 'user', parts: [{ text: INFOGRAPHIC_ARCHITECT_PROMPT.replace('[SYNTHESIZER_TEXT]', fullText) }] }],
        });

        const finalizedPrompt = architectResponse.text;
        if (finalizedPrompt) {
          setPendingInfographicPrompt(finalizedPrompt);
        }
      } catch (archError) {
        console.error("Architect failed:", archError);
      }
      */

    } catch (error: any) {
      console.error('Error synthesizing:', error);
      if (isQuotaError(error)) {
        setShowQuotaError(true);
      }
      updateConv(currentId, c => ({
        ...c,
        messages: c.messages.map(msg => 
          msg.id === synthId ? { ...msg, text: '[Synthesis failed]', isTyping: false } : msg
        )
      }));
    }
    setIsProcessing(false);
  };

  const handleGenerateInfographic = async (messageId: string, prompt: string) => {
    const activeId = currentId;
    if (!activeId) return;
    setIsGeneratingImage(true);
    try {
      // Server tries MODEL_IDS.IMAGE, then MODEL_IDS.IMAGE_FALLBACK
      const imageUrl = await generateImage(prompt);

      if (imageUrl) {
        updateConv(activeId, c => ({
          ...c,
          messages: c.messages.map(msg => 
            msg.id === messageId ? { ...msg, imageUrl: imageUrl } : msg
          )
        }));
        // Clear the prompt so the button disappears/changes state
        setPendingInfographicPrompt(null);
      } else {
        console.error("Failed to extract image URL from response");
        // Optional: Show error in UI
      }
    } catch (error: any) {
      console.error("Image generation failed:", error);
      // Handle missing API key, unavailable model, or permission denied
      if (
        error?.message?.includes('404') || 
        error?.message?.includes('Requested entity was not found') ||
        error?.message?.includes('403') || 
        error?.message?.includes('PERMISSION_DENIED')
      ) {
        if (window.aistudio?.openSelectKey) {
          await window.aistudio.openSelectKey();
          setShowQuotaError(false); // Reset quota error if it was shown
        }
      }
    } finally {
      setIsGeneratingImage(false);
    }
  };

  const handleDebate = async () => {
    if (!currentId || isProcessing) return;
    
    // Find the current group of messages
    let groupStart = messages.length - 1;
    while (groupStart >= 0 && messages[groupStart].roleId !== 'user') {
      groupStart--;
    }
    const userMsg = messages[groupStart];
    const agentMsgs = messages.slice(groupStart + 1).filter(m => m.roleId !== 'synthesizer');
    
    if (!userMsg || agentMsgs.length === 0) return;

    setIsProcessing(true);

    // Create placeholder messages for the debate round
    const debateRoundIds: { [roleId: string]: string } = {};
    const newMessages: Message[] = [];

    // Only active agents participate in the debate
    const participatingAgents = activeAgentIds.filter(id => id !== 'user' && id !== 'synthesizer');

    const defaultOrder = [
      ...currentRoles.map(r => r.id),
      ...(currentConv?.customAgents || []).map(a => a.id)
    ];
    let order = currentConv?.agentOrder || defaultOrder;
    const missing = defaultOrder.filter(id => !order.includes(id));
    order = [...order, ...missing];

    const sortedParticipatingAgents = [...participatingAgents].sort((a, b) => {
      const orderA = order.indexOf(a);
      const orderB = order.indexOf(b);
      return (orderA === -1 ? 999 : orderA) - (orderB === -1 ? 999 : orderB);
    });

    sortedParticipatingAgents.forEach(roleId => {
      const id = uuidv4();
      debateRoundIds[roleId] = id;
      newMessages.push({ id, roleId, text: '', isTyping: true, isDebate: true });
    });

    updateConv(currentId, c => ({
      ...c,
      messages: [...c.messages, ...newMessages]
    }));

    const debateStances: Record<string, AgentStance> = {};
    const sessionId = currentId;

    // Launch parallel debate generation
    await runDebateRound({
      agents: sortedParticipatingAgents.map(roleId => ({ ...resolveAgent(roleId, activeSettings, appMode), id: roleId })),
      debateRules: getDebateRulesStr(currentConv, appMode),
      problem: userMsg.text,
      council: agentMsgs.map(m => ({ name: speakerName(m.roleId, activeSettings, appMode), text: statementText(m.text, m.fullAnalysis) })),
      previousStances: latestStances(agentMsgs),
    }, getAI(), {
      onAgentText: (roleId, p) => updateConv(currentId, c => ({
        ...c,
        messages: c.messages.map(msg =>
          msg.id === debateRoundIds[roleId] ? { ...msg, text: p.text, fullAnalysis: p.fullAnalysis } : msg
        )
      })),
      onAgentDone: (roleId, { provocation, fullAnalysis, stance }) => {
        if (stance) debateStances[roleId] = stance;
        updateConv(currentId, c => ({
          ...c,
          messages: c.messages.map(msg =>
            msg.id === debateRoundIds[roleId] ? { ...msg, isTyping: false, text: provocation, fullAnalysis, stance } : msg
          )
        }));
      },
      onAgentError: (roleId, error) => {
        console.error(`Error debating for ${roleId}:`, error);
        if (isQuotaError(error)) {
          setShowQuotaError(true);
        }
        updateConv(currentId, c => ({
          ...c,
          messages: c.messages.map(msg =>
            msg.id === debateRoundIds[roleId] ? { ...msg, text: '[Debate failed]', isTyping: false } : msg
          )
        }));
      },
    });

    setIsProcessing(false);
    runConvergence(sessionId, newMessages[newMessages.length - 1]?.id, userMsg.text,
      sortedParticipatingAgents.filter(id => debateStances[id]).map(id => ({ agentId: id, name: speakerName(id, activeSettings, appMode), stance: debateStances[id] })));
  };

  const handleModeChange = (mode: 'COUNCIL' | 'LAB') => {
    setAppMode(mode);
    if (currentConv) {
      if (currentConv.messages.length === 0) {
        setConversations(prev => prev.map(c => 
          c.id === currentId ? { ...c, mode, activeAgentIds: (mode === 'LAB' ? LAB_ROLES : ROLES).map(r => r.id) } : c
        ));
      } else {
        const newConv: Conversation = { 
          id: uuidv4(), 
          title: 'New Conversation', 
          messages: [], 
          createdAt: Date.now(), 
          customAgents: [], 
          activeAgentIds: (mode === 'LAB' ? LAB_ROLES : ROLES).map(r => r.id), 
          roleSettings: settings,
          mode,
          debateFormat: 'OPEN',
          pushbackLevel: 'BALANCED'
        };
        setConversations(prev => [newConv, ...prev]);
        setCurrentId(newConv.id);
      }
    }
  };

  const handleClear = () => {
    // Removed confirm for sandbox compatibility
    const newConv = { id: uuidv4(), title: 'New Conversation', messages: [], createdAt: Date.now(), customAgents: [], activeAgentIds: currentRoles.map(r => r.id), roleSettings: settings, mode: appMode };
    setConversations([newConv]);
    setCurrentId(newConv.id);
    safeStorage.removeItem(STORAGE_KEY);
  };

  const handleAddCustomAgent = (agent: CustomAgent) => {
    if (!currentId) return;
    updateConv(currentId, c => ({
      ...c,
      customAgents: [...c.customAgents, agent],
      activeAgentIds: [...c.activeAgentIds, agent.id]
    }));
    setIsCustomAgentModalOpen(false);
  };

  const handleDeleteCustomAgent = (agentId: string) => {
    if (!currentId) return;
    // Removed confirm for sandbox compatibility
    updateConv(currentId, c => ({
      ...c,
      customAgents: c.customAgents.filter(a => a.id !== agentId),
      activeAgentIds: c.activeAgentIds.filter(id => id !== agentId),
      agentOrder: c.agentOrder ? c.agentOrder.filter(id => id !== agentId) : undefined
    }));
  };

  const handleSelectTaskForce = (taskForce: TaskForce) => {
  if (!currentId) return;

  const newAgents: CustomAgent[] = taskForce.agents.map(agent => {
    const expandedSystemPrompt = buildTaskForceSystemPrompt(agent);

    return {
      id: `custom-${uuidv4()}`,
      thinkerId: `custom-${uuidv4()}`,
      name: agent.name,
      color: ROLES.find(r => r.id === agent.roleId)?.color || '#FFFFFF',
      systemInstruction: expandedSystemPrompt,
      model: MODEL_IDS.BALANCED
    };
  });

  updateConv(currentId, c => ({
    ...c,
    customAgents: [...c.customAgents, ...newAgents],
    activeAgentIds: newAgents.map(a => a.id),
    taskForcePurpose: taskForce.purpose,
    taskForceName: taskForce.name,
    agentOrder: newAgents.map(a => a.id)
  }));

  setIsTaskForceGridOpen(false);
};

  const handleGenerateCustomTaskForce = async (goal: string) => {
    if (!currentId) return;

    try {
      const parsedTaskForce = await generateCustomTaskForce(goal, getAI());
      parsedTaskForce.id = `auto-${uuidv4()}`;
      
      updateConv(currentId, c => ({
        ...c,
        customTaskForces: [...(c.customTaskForces || []), parsedTaskForce]
      }));
      
      handleSelectTaskForce(parsedTaskForce);
    } catch (error) {
      console.error("Failed to generate custom task force:", error);
    }
  };

  const handleOpenKeyDialog = async () => {
    if (window.aistudio?.openSelectKey) {
      await window.aistudio.openSelectKey();
      setShowQuotaError(false);
    }
  };

  const extractTextForCanvas = (msg: Message) => {
    // 1. If it's the Synthesizer, parse the JSON and grab the whitepaper
    if (msg.roleId === 'synthesizer') {
      try {
        const cleanJson = msg.text.replace(/```json/gi, '').replace(/```/g, '').trim();
        const parsed = JSON.parse(cleanJson);
        let text = parsed.whitepaper_markdown || parsed.executive_summary || "Error extracting synthesis.";
        if (parsed.alignment_quotes && Array.isArray(parsed.alignment_quotes)) {
          const quotes = parsed.alignment_quotes.map((q: any) => `> "${q.quote}" - ${q.agent_name}`).join('\n\n');
          text += `\n\n### Alignment Quotes\n\n${quotes}`;
        }
        return text;
      } catch (e) {
        return msg.text;
      }
    }
    
    // 2. If it's a regular agent, combine the headline and the rationale
    let fullText = msg.text; // The headline/provocation
    try {
      const cleanJson = msg.text.replace(/```json/gi, '').replace(/```/g, '').trim();
      const parsed = JSON.parse(cleanJson);
      const headline = parsed.headline || parsed.provocation || parsed.content || parsed.maxim || parsed.quote || '';
      const rationale = parsed.rationale || parsed.full_analysis || parsed.analysis || '';
      
      if (headline && rationale) {
        fullText = `**${headline}**\n\n${rationale}`;
      } else if (headline) {
        fullText = headline;
      } else if (rationale) {
        fullText = rationale;
      }
    } catch (e) {
      // Not JSON, use raw text
    }
    
    // Add a Brutalist attribution
    const agentName = allAvailableAgents.find(a => a.id === msg.roleId)?.name || 'AGENT';
    return `> [ ${agentName.toUpperCase()} ]\n> ${fullText.split('\n').join('\n> ')}\n\n`;
  };

  const handleAppendToCanvas = (messageId: string) => {
    const msg = messages.find(m => m.id === messageId);
    if (!msg) return;
    const textToAppend = extractTextForCanvas(msg);
    setCanvasText(prev => prev ? `${prev}\n\n${textToAppend}` : textToAppend);
  };

  const handleUpdateNote = (noteId: string, updates: Partial<MarginNote>) => {
    setMarginNotes(prev => prev.map(n => n.id === noteId ? { ...n, ...updates } : n));
  };

  const handleExtractToBuffer = (messageId: string) => {
    const msg = messages.find(m => m.id === messageId);
    if (!msg) return;
    const textToAppend = extractTextForCanvas(msg);
    setArtifactBuffer(prev => [...prev, textToAppend]);
  };

  const handleExtractTextToCanvas = (text: string, messageId?: string) => {
    // If it's the same message block, append without double newline
    if (messageId && messageId === lastExtractedBlockId) {
      setCanvasText(prev => prev ? `${prev} ${text}` : text);
    } else {
      setCanvasText(prev => prev ? `${prev}\n\n${text}` : text);
      if (messageId) {
        setLastExtractedBlockId(messageId);
      }
    }
  };

  const handleChatSelection = () => {
    if (isExtractMode) return; // Don't interfere if extract mode is already on
    
    const selection = window.getSelection();
    if (selection && selection.toString().trim().length > 0) {
      // Make sure we are selecting within the chat area
      const textContainer = document.getElementById('chat-messages-container');
      if (textContainer && textContainer.contains(selection.anchorNode)) {
        const range = selection.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        setExtractTooltipPos({ x: rect.left + rect.width / 2, y: rect.top - 10 });
        setSelectedExtractText(selection.toString().trim());
        setShowExtractTooltip(true);
      } else {
        setShowExtractTooltip(false);
      }
    } else {
      setShowExtractTooltip(false);
    }
  };

  const handleSendSelectionToCanvas = () => {
    if (selectedExtractText) {
      setCanvasText(prev => prev ? `${prev}\n\n${selectedExtractText}` : selectedExtractText);
      setLastExtractedBlockId(null);
    }
    setShowExtractTooltip(false);
    window.getSelection()?.removeAllRanges();
  };

  const handleCanvasSelection = () => {
    const selection = window.getSelection();
    if (selection && selection.toString().trim().length > 0) {
      const range = selection.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      setTooltipPos({ x: rect.left + rect.width / 2, y: rect.top - 10 });
      setSelectedCanvasText(selection.toString().trim());
      setShowCanvasTooltip(true);
    } else {
      setShowCanvasTooltip(false);
    }
  };

  const handleSendToNexus = () => {
    const formattedText = buildCanvasDraftReview(selectedCanvasText);
    setChatInputValue(formattedText);
    setShowCanvasTooltip(false);
    window.getSelection()?.removeAllRanges();
  };

  const handleTaskForceReview = async () => {
    if (!canvasText.trim()) return;
    setIsReviewingCanvas(true);
    setMarginNotes([]);

    try {
      const model = activeSettings?.synthesizer?.model || settings?.synthesizer?.model || MODEL_IDS.DEEP;
      const notes = await reviewDraft(canvasText, model, getAI());
      if (notes) {
        const newNotes: MarginNote[] = notes.map(item => ({ id: uuidv4(), ...item }));
        setMarginNotes(newNotes);
      }
    } catch (error) {
      console.error("Failed to generate task force review:", error);
    } finally {
      setIsReviewingCanvas(false);
    }
  };

  // Group messages by user topic
  const groupedMessages: { userMsg: Message, agentMsgs: Message[], synthMsg: Message | null }[] = [];
  let currentGroup: { userMsg: Message, agentMsgs: Message[], synthMsg: Message | null } | null = null;
  
  for (const msg of messages) {
    if (msg.roleId === 'user') {
      if (currentGroup) groupedMessages.push(currentGroup);
      currentGroup = { userMsg: msg, agentMsgs: [], synthMsg: null };
    } else if (msg.roleId === 'synthesizer') {
      if (currentGroup) currentGroup.synthMsg = msg;
    } else {
      if (currentGroup) currentGroup.agentMsgs.push(msg);
    }
  }
  if (currentGroup) groupedMessages.push(currentGroup);

  const activeSettings = currentConv?.roleSettings || settings;

  const defaultOrder = [
    ...currentRoles.map(r => r.id),
    ...customAgents.map(a => a.id)
  ];
  
  let currentOrder = currentConv?.agentOrder || defaultOrder;
  const missingAgents = defaultOrder.filter(id => !currentOrder.includes(id));
  currentOrder = [...currentOrder, ...missingAgents];

  const allAvailableAgents = currentOrder
    .map(id => {
      if (id.startsWith('custom-')) {
        return customAgents.find(a => a.id === id);
      }
      const role = currentRoles.find(r => r.id === id);
      return role ? getActiveAgent(id, activeSettings, appMode) : undefined;
    })
    .filter(Boolean) as (CustomAgent | ReturnType<typeof getActiveAgent>)[];

  // In a Task Force session the roster shows the panel; Council thinkers who are not
  // on it go in a collapsed section instead of cluttering the list (and repeating names).
  const isTaskForceSession = appMode !== 'LAB' && !!currentConv?.taskForceName;
  const rosterPanel = isTaskForceSession
    ? allAvailableAgents.filter(a => a.id.startsWith('custom-') || activeAgentIds.includes(a.id))
    : allAvailableAgents;
  const rosterBench = isTaskForceSession
    ? allAvailableAgents.filter(a => !rosterPanel.includes(a))
    : [];

  if (conversations.length === 0 || !currentId) {
    return (
      <div className="flex items-center justify-center h-screen bg-black text-zinc-500 font-mono text-sm tracking-widest uppercase">
        <div className="flex flex-col items-center gap-4">
          <div className="w-8 h-8 border-2 border-zinc-800 border-t-zinc-400 rounded-full animate-spin" />
          Loading Nodus...
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-screen bg-black text-zinc-300 font-sans selection:bg-zinc-700 selection:text-[#F4F4F0] overflow-hidden" data-main-layout>
      
      {/* Sidebar backdrop (small screens): tap outside to close */}
      {isSidebarOpen && (
        <div className="fixed inset-0 z-30 bg-black/60 lg:hidden" onClick={() => setIsSidebarOpen(false)} aria-hidden="true" />
      )}

      {/* Sidebar */}
      <div className={`fixed inset-y-0 left-0 z-40 w-64 shrink-0 bg-zinc-950 border-r border-zinc-800 transform transition-all duration-300 ease-in-out flex flex-col ${isSidebarOpen ? 'translate-x-0 lg:ml-0' : '-translate-x-full lg:-ml-64 lg:border-r-0'} lg:static lg:translate-x-0`}>
        <div className="p-4 border-b border-zinc-800 flex justify-between items-center shrink-0">
          <h2 className="font-mono text-sm tracking-widest uppercase text-zinc-500">History</h2>
          <button onClick={() => { createNewConversation(); if (window.innerWidth < 1024) setIsSidebarOpen(false); }} className="p-1 hover:text-[#F4F4F0] transition-colors" title="New Conversation">
            <Plus size={18} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {conversations.map(c => (
            <div key={c.id} className="relative group flex items-center">
              <button 
                onClick={() => { setCurrentId(c.id); setIsSidebarOpen(false); }}
                className={`w-full text-left p-3 pr-10 text-sm font-mono truncate transition-colors flex items-center gap-2 ${c.id === currentId ? 'bg-zinc-900 text-[#F4F4F0]' : 'text-zinc-500 hover:bg-zinc-900/50 hover:text-zinc-300'}`}
              >
                {c.parentId && <GitBranch size={12} className="shrink-0 text-[#E03C31]" />}
                <span className="truncate">{c.title}</span>
                {c.retrospective && (
                  <div className="flex items-center gap-1 ml-auto shrink-0 mr-1" title="Resolution Recorded">
                    <Check size={12} className="text-green-500" />
                  </div>
                )}
              </button>
              <button
                onClick={(e) => handleDeleteConversation(c.id, e)}
                className="absolute right-2 p-1.5 text-zinc-600 hover:text-[#E03C31] hover:bg-zinc-800 rounded opacity-100 lg:opacity-0 lg:group-hover:opacity-100 transition-all"
                title="Delete Session"
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      </div>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col h-screen overflow-hidden relative bg-black">
        
        {/* Background Layers */}
        <div className="absolute inset-0 z-0 bg-black pointer-events-none"></div>
        <div className="absolute inset-0 z-0 ambient-glow pointer-events-none"></div>
        <div className="absolute inset-0 z-0 bg-dot-pattern pointer-events-none"></div>
        <div className="absolute inset-0 z-0 bg-grain mix-blend-overlay pointer-events-none"></div>

        {/* Header */}
        <header className="relative z-10 flex items-center justify-between px-4 sm:px-6 py-4 bg-[#09090b] border-b-4 border-[#E03C31] shrink-0 w-full overflow-x-auto whitespace-nowrap snap-x hide-scrollbar">
          
          {/* Left Side: Logo & Name */}
          <div className="flex items-center gap-4 snap-start shrink-0">
            <button className="p-2 -ml-2 text-[#F4F4F0] hover:text-[#FFD100]" onClick={() => setIsSidebarOpen(prev => !prev)}>
              <Menu size={20} />
            </button>
            <NodusLogo className="w-10 h-10 shrink-0" />
            <h1 className="text-3xl font-black uppercase tracking-tighter text-[#F4F4F0] leading-none">
              NODUS
            </h1>
            
            {/* Vertical Divider */}
            <div className="w-1 h-6 bg-[#005A9C] ml-4 shrink-0 hidden sm:block"></div>
            
            {/* Subtitle / Engine Status */}
            <span className="text-xs font-mono uppercase tracking-widest text-[#FFD100] ml-4 shrink-0 hidden sm:block">
              Strategic Dialectic Engine
            </span>
            
            {/* Mode Switcher */}
            <div className="ml-4 flex items-center bg-[#09090b] rounded-full p-1 border border-[#005A9C] shrink-0">
              <button
                onClick={() => handleModeChange('COUNCIL')}
                className={`px-3 py-1 text-xs font-mono font-bold tracking-widest uppercase rounded-full transition-colors ${appMode === 'COUNCIL' ? 'bg-[#F4F4F0] text-[#09090b]' : 'text-[#F4F4F0] hover:text-[#FFD100]'}`}
              >
                Council
              </button>
              <button
                onClick={() => handleModeChange('LAB')}
                className={`px-3 py-1 text-xs font-mono font-bold tracking-widest uppercase rounded-full transition-colors ${appMode === 'LAB' ? 'bg-[#FFD100] text-[#09090b]' : 'text-[#F4F4F0] hover:text-[#FFD100]'}`}
              >
                Lab
              </button>
            </div>
          </div>

          {/* Right Side: Global Controls (phones: one overflow menu) */}
          <div className="sm:hidden shrink-0 ml-2">
            <button
              onClick={() => setIsHeaderMenuOpen(o => !o)}
              className="p-2 -mr-2 text-[#F4F4F0] hover:text-[#FFD100] transition-colors"
              title="More actions"
              aria-expanded={isHeaderMenuOpen}
            >
              <MoreVertical size={20} />
            </button>
          </div>
          <div className="hidden sm:flex items-center gap-2 shrink-0 snap-end ml-4">
            <button 
              onClick={() => handleExport()}
              className="p-2 text-[#F4F4F0] hover:text-[#FFD100] transition-colors shrink-0"
              title="Export Conversation"
            >
              <Download size={18} />
            </button>
            {appMode === 'COUNCIL' && (
              <button 
                onClick={() => setIsTaskForceGridOpen(true)}
                className="p-2 text-[#F4F4F0] hover:text-[#FFD100] transition-colors shrink-0"
                title="Select Task Force"
              >
                <Grid size={18} />
              </button>
            )}
            <button 
              onClick={() => setIsCustomAgentModalOpen(true)}
              className="p-2 text-[#F4F4F0] hover:text-[#FFD100] transition-colors shrink-0"
              title="Add Custom Thinker to Session"
            >
              <UserPlus size={18} />
            </button>
            <button 
              onClick={() => setIsSettingsOpen(true)}
              className="p-2 text-[#F4F4F0] hover:text-[#FFD100] transition-colors shrink-0"
              title="Settings"
            >
              <Settings size={18} />
            </button>
            <button 
              onClick={handleClear}
              className="p-2 text-[#F4F4F0] hover:text-[#E03C31] transition-colors shrink-0"
              title="Clear All History"
            >
              <Trash2 size={18} />
            </button>
          </div>
          
        </header>

        {isHeaderMenuOpen && (
          <>
            <div className="fixed inset-0 z-30 sm:hidden" onClick={() => setIsHeaderMenuOpen(false)} aria-hidden="true" />
            <div className="sm:hidden absolute right-3 top-[68px] z-40 w-60 bg-zinc-950 border border-zinc-700 shadow-2xl flex flex-col py-1 font-mono text-xs uppercase tracking-widest">
              {[
                { label: 'Export', icon: <Download size={16} />, run: () => handleExport() },
                ...(appMode === 'COUNCIL' ? [{ label: 'Task Force', icon: <Grid size={16} />, run: () => setIsTaskForceGridOpen(true) }] : []),
                { label: 'Add Thinker', icon: <UserPlus size={16} />, run: () => setIsCustomAgentModalOpen(true) },
                { label: 'Settings', icon: <Settings size={16} />, run: () => setIsSettingsOpen(true) },
                { label: 'Clear History', icon: <Trash2 size={16} />, run: handleClear, danger: true },
              ].map(item => (
                <button
                  key={item.label}
                  onClick={() => { setIsHeaderMenuOpen(false); item.run(); }}
                  className={`flex items-center gap-3 px-4 py-3 text-left hover:bg-zinc-900 ${item.danger ? 'text-[#E03C31]' : 'text-[#F4F4F0]'}`}
                >
                  {item.icon}{item.label}
                </button>
              ))}
            </div>
          </>
        )}

        {/* Split Screen Container */}
        <div className="flex-1 flex flex-col lg:flex-row h-full overflow-hidden relative z-10">
          
          {/* Left Column: Chat */}
          <div className="flex-1 flex flex-col h-full overflow-hidden border-r border-zinc-800">
            {/* Chat Area */}
            <main 
               className="flex-1 overflow-y-auto p-4 md:p-8 relative" 
               id="chat-messages-container"
               onMouseUp={handleChatSelection}
               onKeyUp={handleChatSelection}
            >

              {showExtractTooltip && (
                <div 
                  className="fixed z-50 transform -translate-x-1/2 -translate-y-full pb-2"
                  style={{ left: extractTooltipPos.x, top: extractTooltipPos.y }}
                >
                  <button 
                    onClick={handleSendSelectionToCanvas}
                    className="px-3 py-1.5 bg-[#F2A900] text-black text-[10px] font-mono font-bold uppercase tracking-widest rounded shadow-[0_0_15px_rgba(242,169,0,0.4)] hover:bg-[#FFD100] transition-colors whitespace-nowrap"
                  >
                    Extract to Canvas
                  </button>
                </div>
              )}

              {showQuotaError && (
            <motion.div 
              initial={{ opacity: 0, y: -20 }}
              animate={{ opacity: 1, y: 0 }}
              className="mb-6 p-4 bg-red-900/20 border border-red-500/50 rounded-lg flex flex-col md:flex-row items-center justify-between gap-4"
            >
              <div className="flex items-center gap-3">
                <div className="p-2 bg-red-500/20 rounded-full">
                  <AlertTriangle size={18} className="text-red-500" />
                </div>
                <div>
                  <p className="text-sm font-bold text-red-400 uppercase tracking-wider">Quota Exceeded</p>
                  <p className="text-xs text-red-300/70">The shared API key has hit its limit. Connect your own key to continue.</p>
                </div>
              </div>
              <button 
                onClick={handleOpenKeyDialog}
                className="px-4 py-2 bg-red-500 hover:bg-red-600 text-[#F4F4F0] text-xs font-bold uppercase tracking-widest transition-colors rounded"
              >
                Select API Key
              </button>
            </motion.div>
          )}

          {messages.length === 0 ? (
            <EmptyState>
              {appMode === 'COUNCIL' && (
                <div className="space-y-4 w-full text-left mt-6">
                  <details className="group border border-zinc-800/50 bg-[#09090b] open:bg-zinc-900/30 transition-colors">
                    <summary className="cursor-pointer p-3 flex items-center justify-between text-[10px] md:text-xs tracking-widest uppercase text-zinc-500 hover:text-zinc-300 list-none outline-none">
                      <span className="flex items-center gap-2">
                        <Settings2 size={14} />
                        Debate Configuration
                      </span>
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] text-zinc-600 hidden md:inline">
                          [{currentConv?.debateFormat || 'OPEN'} / {(currentConv?.pushbackLevel || 'BALANCED').replace('_', ' ')}]
                        </span>
                        <ChevronDown size={12} className="group-open:rotate-180 transition-transform" />
                      </div>
                    </summary>
                    <div className="p-4 border-t border-zinc-800/50 space-y-6 text-xs md:text-sm font-mono tracking-wide text-zinc-300">
                      <div className="space-y-3">
                         <label className="text-zinc-500 uppercase text-[10px] tracking-widest">Format Protocol</label>
                         <select 
                           value={currentConv?.debateFormat || 'OPEN'} 
                           onChange={(e) => currentId && updateConv(currentId, c => ({ ...c, debateFormat: e.target.value as any }))}
                           className="w-full bg-black border border-zinc-800 p-2 text-zinc-300 outline-none focus:border-zinc-500 appearance-none rounded-none cursor-pointer"
                         >
                           <option value="OPEN">Standard Open Debate</option>
                           <option value="OXFORD">Oxford-Style (Structured)</option>
                           <option value="SOCRATIC">Socratic Questioning</option>
                         </select>
                      </div>
                      
                      <div className="space-y-3">
                         <div className="flex justify-between items-center text-[10px] uppercase tracking-widest text-zinc-500">
                           <label>Pushback Severity</label>
                           <span className="text-[#E03C31] font-bold">{
                             (currentConv?.pushbackLevel || 'BALANCED') === 'COLLABORATIVE' ? 'Collaborative' :
                             (currentConv?.pushbackLevel || 'BALANCED') === 'BALANCED' ? 'Balanced' : "Devil's Advocate"
                           }</span>
                         </div>
                         <input 
                           type="range" 
                           min="0" max="2" step="1"
                           value={
                             (currentConv?.pushbackLevel || 'BALANCED') === 'COLLABORATIVE' ? 0 :
                             (currentConv?.pushbackLevel || 'BALANCED') === 'BALANCED' ? 1 : 2
                           }
                           onChange={(e) => {
                             const val = e.target.value;
                             const level = val === '0' ? 'COLLABORATIVE' : val === '1' ? 'BALANCED' : 'DEVILS_ADVOCATE';
                             currentId && updateConv(currentId, c => ({ ...c, pushbackLevel: level as any }))
                           }}
                           className="w-full accent-[#E03C31] h-1 bg-zinc-800 rounded-none appearance-none cursor-pointer"
                         />
                         <div className="flex justify-between text-[9px] uppercase tracking-wider text-zinc-600">
                           <span>Synthesis</span>
                           <span>Balanced</span>
                           <span>Hostile</span>
                         </div>
                      </div>
                    </div>
                  </details>

                  <button
                    onClick={() => setIsTaskForceGridOpen(true)}
                    className="flex items-center justify-center gap-2 px-6 py-3 bg-[#09090b] border-2 border-[#E03C31] hover:bg-[#E03C31] text-[#F4F4F0] transition-all font-mono text-xs uppercase tracking-widest w-full"
                  >
                    <Grid size={16} />
                    Select Task Force
                  </button>
                </div>
              )}
            </EmptyState>
          ) : (
            <div className="max-w-6xl mx-auto w-full space-y-16">
              
              {/* Active Protocol Header */}
              {appMode === 'COUNCIL' && currentConv && (
                <div className="flex items-center gap-4 border-b border-zinc-800/50 pb-4 mt-6">
                  <div className="text-[10px] font-mono uppercase tracking-widest text-zinc-500">
                    Protocol: <span className="text-[#F4F4F0] leading-none">{currentConv.debateFormat || 'OPEN'}</span>
                  </div>
                  <div className="text-zinc-800">/</div>
                  <div className="text-[10px] font-mono uppercase tracking-widest text-zinc-500">
                    Resistance: <span className="text-[#E03C31] leading-none">{(currentConv.pushbackLevel || 'BALANCED').replace('_', ' ')}</span>
                  </div>
                </div>
              )}

              {groupedMessages.map((group, i) => (
                <div key={group.userMsg.id} className="space-y-6">
                  {/* User Message */}
                  <div className="w-full">
                    <ChatMessage 
                      id={group.userMsg.id}
                      roleId={group.userMsg.roleId} 
                      text={group.userMsg.text} 
                      settings={activeSettings}
                      attachments={group.userMsg.attachments}
                      tokenCount={group.userMsg.tokenCount}
                    />
                  </div>

                  {/* Agent Grid */}
                  {group.agentMsgs.length > 0 && (
                    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                      <AnimatePresence>
                        {group.agentMsgs.map((msg, index) => {
                          // Check if this is the start of a debate block
                          const isFirstDebateMsg = msg.isDebate && (index === 0 || !group.agentMsgs[index - 1]?.isDebate);
                          const isLastGroup = i === groupedMessages.length - 1;
                          const labels = stanceRoundLabels(group.agentMsgs);
                          const stanceHistory: StanceEntry[] = group.agentMsgs
                            .slice(0, index + 1)
                            .map((m, j) => ({ m, label: labels[j] }))
                            .filter(({ m }) => m.roleId === msg.roleId && m.stance && !m.isTyping)
                            .map(({ m, label }) => ({ label, stance: m.stance! }));
                          const cardColor = resolveAgent(msg.roleId, activeSettings, appMode).color || '#a1a1aa';
                          
                          return (
                            <React.Fragment key={msg.id}>
                              {msg.isFriction && (
                                <div className="col-span-full flex items-center gap-4 py-6">
                                  <div className="h-px bg-[#E03C31]/40 flex-1"></div>
                                  <div className="text-[#E03C31] font-mono text-xs tracking-widest uppercase">Friction Injection</div>
                                  <div className="h-px bg-[#E03C31]/40 flex-1"></div>
                                </div>
                              )}
                              {isFirstDebateMsg && (
                                <motion.div 
                                  initial={{ opacity: 0, y: 20 }}
                                  animate={{ opacity: 1, y: 0 }}
                                  className="col-span-full flex items-center gap-4 py-8"
                                >
                                  <div className="h-px bg-red-900/50 flex-1"></div>
                                  <div className="flex items-center gap-2 text-red-500 font-mono text-sm tracking-widest uppercase">
                                    <RefreshCw size={16} className="animate-spin-slow" />
                                    <span>Debate Initiated</span>
                                  </div>
                                  <div className="h-px bg-red-900/50 flex-1"></div>
                                </motion.div>
                              )}
                              <ChatMessage 
                                id={msg.id}
                                roleId={msg.roleId} 
                                text={msg.text} 
                                isTyping={msg.isTyping} 
                                isWaiting={msg.isWaiting}
                                settings={activeSettings}
                                deepDives={msg.deepDives}
                                onDeepDive={handleDeepDive}
                                customAgents={customAgents}
                                onRetry={handleRetry}
                                onParameterChange={handleParameterChange}
                                fullAnalysis={msg.fullAnalysis}
                                tokenCount={msg.tokenCount}
                                onRebuttal={handleRebuttal}
                                availableAgents={activeAgentIds}
                                allAgentsList={allAvailableAgents}
                                rebuttals={msg.rebuttals}
                                imageUrl={msg.imageUrl}
                                onAppendToCanvas={handleAppendToCanvas}
                                isExtractMode={isExtractMode}
                                onExtractText={handleExtractTextToCanvas}
                                onExtractToBuffer={handleExtractToBuffer}
                                stanceSlot={msg.stance ? <StanceLine stance={msg.stance} history={stanceHistory} color={cardColor} isLab={appMode === 'LAB'} /> : undefined}
                              />
                              {msg.convergence && (
                                <ConvergenceStrip
                                  status={msg.convergence.status}
                                  result={msg.convergence.result}
                                  threshold={convergenceSettings.threshold}
                                  nameOf={(id) => speakerName(id, activeSettings, appMode)}
                                  frictionDone={!!msg.convergence.frictionMessageId}
                                  error={msg.convergence.error}
                                  onRetry={convergenceSettings.enabled ? () => handleRetryConvergence(msg.id) : undefined}
                                  onInjectFriction={isLastGroup && !group.synthMsg ? () => handleInjectFriction(msg.id) : undefined}
                                  disabled={isProcessing}
                                />
                              )}
                            </React.Fragment>
                          );
                        })}
                      </AnimatePresence>
                    </div>
                  )}

                  {group.agentMsgs.some(m => !m.isTyping && (m.text?.startsWith('[Connection lost]') || m.text?.startsWith('[Synthesis failed]') || m.text?.includes('[Analysis Failed'))) && i === groupedMessages.length - 1 && (
                    <div className="flex justify-center mt-4 mb-4">
                      <button
                        onClick={handleRegenerateFailed}
                        className="px-6 py-3 bg-red-950/30 border border-red-500/50 hover:bg-red-900/50 text-red-400 font-mono text-xs uppercase tracking-widest transition-all flex items-center gap-2 rounded shadow-lg"
                      >
                        <RefreshCw size={14} />
                        Regenerate All Failed
                      </button>
                    </div>
                  )}

                  {/* Synthesizer */}
                  {group.synthMsg && (
                    <div className="w-full mt-8">
                      <ChatMessage 
                        id={group.synthMsg.id}
                        roleId={group.synthMsg.roleId} 
                        text={group.synthMsg.text} 
                        isTyping={group.synthMsg.isTyping}
                        settings={activeSettings}
                        factCheck={group.synthMsg.factCheck}
                        webSearchHint={webSearchReady ? undefined : SEARCH_SETUP_HINT}
                        onRetry={handleRetry}
                        onRegenerateWithFactCheck={handleRegenerateWithFactCheck}
                        onFactCheck={handleFactCheck}
                        synthesizerData={group.synthMsg.synthesizerData}
                        fullAnalysis={group.synthMsg.fullAnalysis}
                        tokenCount={group.synthMsg.tokenCount}
                        sessionTokens={group.synthMsg.sessionTokens || (group.synthMsg.isTyping ? sessionTokens : undefined)}
                        pendingInfographicPrompt={pendingInfographicPrompt}
                        isGeneratingImage={isGeneratingImage}
                        onGenerateInfographic={AI_FEATURES.imageGeneration ? handleGenerateInfographic : undefined}
                        imageUrl={group.synthMsg.imageUrl}
                        onAppendToCanvas={handleAppendToCanvas}
                        isExtractMode={isExtractMode}
                        onExtractText={handleExtractTextToCanvas}
                        onExtractToBuffer={handleExtractToBuffer}
                        onActionClick={(q) => handleSend(q)}
                      />
                    {!group.synthMsg.isTyping && (
                      <div className="flex flex-col gap-4">
                        <div className="flex justify-center">
                           <button 
                            onClick={() => setIsRetrospectiveModalOpen(true)}
                            className={`p-4 transition-all w-full max-w-sm flex items-center justify-center gap-3 border font-mono text-xs tracking-widest uppercase shadow-lg ${
                              currentConv.retrospective 
                              ? 'border-green-500/50 text-green-500 bg-green-500/5' 
                              : 'border-zinc-800 bg-zinc-900/50 text-zinc-400 hover:text-[#F4F4F0] hover:border-zinc-400 hover:bg-zinc-800'
                            }`}
                            title="Resolve Session / Evaluate"
                          >
                            {currentConv.retrospective ? (
                                <Check size={16} className="animate-pulse" />
                            ) : (
                                <Star size={16} />
                            )}
                            {currentConv.retrospective ? 'Resolution Recorded' : 'Resolve Session & Evaluate'}
                          </button>
                        </div>
                        <ExportArtifactBlock 
                          conversation={currentConv} 
                          onExport={() => handleExport('md')} 
                          onExportHTML={handleExportHTML}
                          onCopyText={handleCopyText}
                          onExportCanvas={handleExportCanvas} 
                        />
                      </div>
                    )}
                    </div>
                  )}

                  {/* Synthesize and Debate Buttons */}
                  {i === groupedMessages.length - 1 && showSynthesize && !group.synthMsg && (
                    <motion.div 
                      initial={{ opacity: 0, scale: 0.9 }}
                      animate={{ opacity: 1, scale: 1 }}
                      className="flex flex-col items-center mt-8 gap-4"
                    >
                      <div className="grid grid-cols-3 gap-2 w-full sm:flex sm:gap-4 sm:w-auto">
                        <button
                          onClick={() => setIsBranchModalOpen(true)}
                          className="px-2 py-3 sm:px-8 sm:py-4 bg-zinc-900 border border-[#E03C31]/50 text-[#E03C31] font-mono font-bold uppercase text-[11px] sm:text-base tracking-wider sm:tracking-widest hover:bg-[#E03C31]/20 transition-colors flex flex-col sm:flex-row items-center justify-center gap-1.5 sm:gap-2 text-center"
                        >
                          <GitBranch size={18} />
                          <span><span className="hidden sm:inline">Inject </span>Black Swan</span>
                        </button>
                        <button
                          onClick={handleDebate}
                          className="px-2 py-3 sm:px-8 sm:py-4 bg-zinc-900 border border-zinc-700 text-[#F4F4F0] font-mono font-bold uppercase text-[11px] sm:text-base tracking-wider sm:tracking-widest hover:bg-zinc-800 transition-colors flex flex-col sm:flex-row items-center justify-center gap-1.5 sm:gap-2"
                        >
                          <RefreshCw size={18} />
                          Debate
                        </button>
                        <button
                          onClick={() => handleSynthesize('standard')}
                          className="px-2 py-3 sm:px-8 sm:py-4 bg-[#F4F4F0] text-black font-mono font-bold uppercase text-[11px] sm:text-base tracking-wider sm:tracking-widest hover:bg-zinc-200 transition-colors flex flex-col sm:flex-row items-center justify-center gap-1.5 sm:gap-2"
                        >
                          <Download size={18} />
                          Synthesize
                        </button>
                      </div>
                      
                      {/* Pivot Chips */}
                      <div className="flex flex-wrap justify-center gap-3 sm:gap-6 mt-2 sm:mt-4">
                        <div className="flex flex-col items-center gap-2 sm:max-w-[200px] text-center">
                          <button
                            onClick={() => handleSynthesize('conflict')}
                            className="px-4 py-2 rounded-full border border-[#E03C31]/50 text-[#E03C31] hover:bg-[#E03C31]/10 text-[10px] font-mono uppercase tracking-widest transition-colors"
                          >
                            Conflict
                          </button>
                          <span className="hidden sm:block text-[9px] text-zinc-500 font-mono uppercase tracking-widest leading-relaxed">
                            "AMPLIFY CONFLICT. Focus strictly on where the agents disagree."
                          </span>
                        </div>
                        <div className="flex flex-col items-center gap-2 sm:max-w-[200px] text-center">
                          <button
                            onClick={() => handleSynthesize('consensus')}
                            className="px-4 py-2 rounded-full border border-[#005A9C]/50 text-[#005A9C] hover:bg-[#005A9C]/10 text-[10px] font-mono uppercase tracking-widest transition-colors"
                          >
                            Consensus
                          </button>
                          <span className="hidden sm:block text-[9px] text-zinc-500 font-mono uppercase tracking-widest leading-relaxed">
                            "FORCE CONSENSUS. Ruthlessly filter out fringe opinions."
                          </span>
                        </div>
                        <div className="flex flex-col items-center gap-2 sm:max-w-[200px] text-center">
                          <button
                            onClick={() => handleSynthesize('executive')}
                            className="px-4 py-2 rounded-full border border-[#FFD100]/50 text-[#FFD100] hover:bg-[#FFD100]/10 text-[10px] font-mono uppercase tracking-widest transition-colors"
                          >
                            Executive
                          </button>
                          <span className="hidden sm:block text-[9px] text-zinc-500 font-mono uppercase tracking-widest leading-relaxed">
                            "EXECUTIVE BRIEF. Format as a cold, bulleted CEO briefing."
                          </span>
                        </div>
                      </div>
                    </motion.div>
                  )}
                </div>
              ))}
              <div ref={messagesEndRef} />
            </div>
          )}
        </main>

        {/* Input Area */}
        <div className="relative z-10 shrink-0 w-full bg-black/70 backdrop-blur-md border-t border-[#F4F4F0]/5">
          <div className="max-w-6xl mx-auto">
            {/* Active Roster Button */}
            <div className="px-4 py-3 flex items-center justify-between border-b border-zinc-800/50 w-full overflow-hidden">
              
              {/* Left side wrapper - added w-full and flex-1 so it handles text overflow gracefully */}
              <div className="flex items-center gap-3 w-full flex-1 min-w-0">
                
                {/* Roster Button - added shrink-0 so it never squishes */}
                <button 
                  onClick={() => setIsRosterOpen(true)}
                  className="flex items-center gap-1.5 text-[10px] sm:text-xs font-mono uppercase tracking-widest text-zinc-400 hover:text-[#F4F4F0] transition-colors shrink-0"
                >
                  <Users size={14} />
                  <span className="hidden sm:inline">Thinkers</span> Active ({activeAgentIds.length})
                </button>
                
                {/* Active Task Force Indicator */}
                {appMode !== 'LAB' && currentConv?.taskForceName && (
                  <>
                    <div className="w-px h-3 bg-zinc-700 shrink-0"></div>
                    {/* Added truncate so long names end with '...' instead of wrapping to a new line */}
                    <span className="text-[10px] sm:text-xs font-mono uppercase tracking-widest text-[#005A9C] flex items-center gap-1.5 truncate min-w-0" title={currentConv.taskForceName}>
                      <Grid size={12} className="shrink-0" />
                      <span className="truncate">{currentConv.taskForceName}</span>
                    </span>
                  </>
                )}
                
              </div>

              {/* Canvas (mobile): the desktop canvas toggle lives in ChatInput */}
              <button
                type="button"
                onClick={() => {
                  if (canvasText.trim() === '' && artifactBuffer.length > 0) {
                    setCanvasText(artifactBuffer.join('\n\n'));
                    setArtifactBuffer([]);
                  }
                  setIsCanvasOpen(true);
                }}
                className="lg:hidden shrink-0 ml-3 text-[10px] font-mono uppercase tracking-widest text-zinc-400 hover:text-[#F4F4F0] transition-colors"
              >
                Canvas{artifactBuffer.length > 0 ? ` (${artifactBuffer.length})` : ''}
              </button>
            </div>
<ChatInput 
  onSend={handleSend} 
  onSuggest={handleSuggestExperts}
  disabled={isProcessing || messages.some(m => m.isTyping)} 
  isSuggesting={isSuggesting}
  // Visuals: If in LAB, force it to look enabled (green). Otherwise, use user preference.
  isNewsModeEnabled={appMode === 'LAB' || isNewsModeEnabled}
  // Action: Always pass a function so the button renders, but make it do nothing in LAB mode.
  onToggleNewsMode={AI_FEATURES.webSearch ? () => {
    if (appMode === 'COUNCIL') setIsNewsModeEnabled(!isNewsModeEnabled);
  } : undefined}
  newsModeUnavailableHint={webSearchReady ? undefined : SEARCH_SETUP_HINT}
  isExtractMode={isExtractMode}
  onToggleExtractMode={() => setIsExtractMode(!isExtractMode)}
  isDesktopCanvasOpen={isDesktopCanvasOpen}
  onToggleDesktopCanvas={() => setIsDesktopCanvasOpen(!isDesktopCanvasOpen)}
  appMode={appMode}
  value={chatInputValue}
  onChange={setChatInputValue}
/>
            </div>
          </div>
        </div>

        {/* Resizer Handle */}
        {isDesktopCanvasOpen && (
          <div
            className={`hidden lg:block w-2 cursor-col-resize z-20 shrink-0 transition-colors ${isDraggingCanvas ? 'bg-[#E03C31]' : 'bg-transparent hover:bg-zinc-800'}`}
            onMouseDown={(e) => {
              e.preventDefault();
              setIsDraggingCanvas(true);
            }}
          />
        )}

        {/* Right Column: Canvas */}
        {isDesktopCanvasOpen && (
          <div 
             data-canvas-container="true"
             className={`hidden lg:flex flex-col h-full bg-[#F4F4F0] text-black relative ${isDraggingCanvas ? '' : 'transition-all duration-300'}`}
             style={{ width: `${canvasWidth}%` }}
          >
            <CanvasEditor
              text={canvasText}
              onChange={setCanvasText}
              onSelection={handleCanvasSelection}
              notes={marginNotes}
              isReviewing={isReviewingCanvas}
              onRequestReview={handleTaskForceReview}
              onUpdateNote={handleUpdateNote}
            />
            {showCanvasTooltip && (
              <div 
                className="fixed z-50 transform -translate-x-1/2 -translate-y-full pb-2"
                style={{ left: tooltipPos.x, top: tooltipPos.y }}
              >
                <button 
                  onClick={handleSendToNexus}
                  className="px-3 py-1.5 bg-black text-[#F4F4F0] text-[10px] font-mono font-bold uppercase tracking-widest rounded shadow-lg hover:bg-zinc-800 transition-colors whitespace-nowrap"
                >
                  Send to Nexus
                </button>
              </div>
            )}
          </div>
        )}
        </div>
      </div>

      {/* Branch Modal */}
      <BranchModal 
        isOpen={isBranchModalOpen}
        onClose={() => setIsBranchModalOpen(false)}
        onBranch={handleBranchConversation}
        messages={messages}
        nameOf={(roleId) => speakerName(roleId, activeSettings, appMode)}
        onTokenUsage={addAgentUsage}
      />

      <RetrospectiveModal 
        isOpen={isRetrospectiveModalOpen}
        onClose={() => setIsRetrospectiveModalOpen(false)}
        onSave={handleSaveRetrospective}
        sessionTitle={currentConv?.title || 'Current Session'}
      />

      {/* Roster Modal */}
      {isRosterOpen && (
        <div className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-black/80 backdrop-blur-sm" onClick={() => setIsRosterOpen(false)}>
          <div 
            className="bg-zinc-950 border border-zinc-800 w-full md:w-[400px] max-h-[80vh] flex flex-col shadow-2xl rounded-t-2xl md:rounded-xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="p-4 border-b border-zinc-800 flex justify-between items-center">
              <h3 className="font-mono text-sm tracking-widest uppercase text-[#F4F4F0]">{isTaskForceSession ? 'Panel Roster' : 'Active Roster'}</h3>
              <button onClick={() => setIsRosterOpen(false)} className="text-zinc-500 hover:text-[#F4F4F0]"><X size={20}/></button>
            </div>
            <div className="p-4 overflow-y-auto overflow-x-hidden flex flex-col gap-2">
              {(() => {
                const renderRow = (agent: (typeof allAvailableAgents)[number], index: number, list: typeof allAvailableAgents) => {
                const isActive = activeAgentIds.includes(agent.id);
                return (
                  <div key={agent.id} className="flex items-center gap-2">
                    <button
                      onClick={() => toggleAgent(agent.id)}
                      className={`flex-1 min-w-0 text-left px-4 py-3 text-sm font-mono uppercase tracking-wider border transition-colors flex items-center gap-3 ${isActive ? 'bg-zinc-900 border-zinc-700 text-[#F4F4F0]' : 'bg-black border-zinc-900 text-zinc-600 hover:text-zinc-400'}`}
                    >
                      <div className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: isActive ? agent.color : '#333' }} />
                      <span className="truncate block w-full">{agent.name}</span>
                    </button>
                    <div className="flex flex-col gap-1">
                      <button
                        onClick={() => moveAgent(agent.id, 'left', list.map(a => a.id))}
                        disabled={index === 0}
                        className="p-1 bg-black border border-zinc-900 text-zinc-500 hover:text-[#F4F4F0] hover:bg-zinc-900 transition-colors disabled:opacity-30"
                        title="Move Up"
                      >
                        <ChevronUp size={14} />
                      </button>
                      <button
                        onClick={() => moveAgent(agent.id, 'right', list.map(a => a.id))}
                        disabled={index === list.length - 1}
                        className="p-1 bg-black border border-zinc-900 text-zinc-500 hover:text-[#F4F4F0] hover:bg-zinc-900 transition-colors disabled:opacity-30"
                        title="Move Down"
                      >
                        <ChevronDown size={14} />
                      </button>
                    </div>
                    <button
                      onClick={() => setEditingAgentId(agent.id)}
                      className="p-3 bg-black border border-zinc-900 text-zinc-500 hover:text-[#F4F4F0] hover:bg-zinc-900 transition-colors h-full flex items-center"
                      title="Edit Persona"
                    >
                      <Settings2 size={18} />
                    </button>
                    {agent.id.startsWith('custom-') && (
                      <button
                        onClick={() => handleDeleteCustomAgent(agent.id)}
                        className="p-3 bg-black border border-zinc-900 text-zinc-500 hover:text-red-500 hover:bg-zinc-900 transition-colors h-full flex items-center"
                        title="Delete Persona"
                      >
                        <Trash2 size={18} />
                      </button>
                    )}
                  </div>
                );
              };
                return (
                  <>
                    {isTaskForceSession && (
                      <div className="text-[10px] font-mono uppercase tracking-widest text-zinc-500 px-1">
                        {currentConv?.taskForceName} panel
                      </div>
                    )}
                    {rosterPanel.map((agent, index) => renderRow(agent, index, rosterPanel))}
                    {rosterBench.length > 0 && (
                      <div className="mt-2">
                        <button
                          onClick={() => setIsRosterBenchOpen(o => !o)}
                          className="w-full text-left text-[10px] font-mono uppercase tracking-widest text-zinc-500 hover:text-[#F4F4F0] px-1 py-2 flex items-center gap-2"
                        >
                          {isRosterBenchOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                          Council thinkers not on this panel ({rosterBench.length})
                        </button>
                        {isRosterBenchOpen && (
                          <div className="flex flex-col gap-2 mt-1">
                            {rosterBench.map((agent, index) => renderRow(agent, index, rosterBench))}
                          </div>
                        )}
                      </div>
                    )}
                  </>
                );
              })()}
              
              <div className="mt-4 pt-4 border-t border-zinc-800">
                <div className="flex items-center gap-2">
                  <div className="flex-1 text-left px-4 py-3 text-sm font-mono uppercase tracking-wider border bg-zinc-900 border-zinc-700 text-[#F4F4F0] flex items-center gap-3 opacity-80 cursor-not-allowed">
                    <div className="w-3 h-3 rounded-full bg-[#F4F4F0]" />
                    The Synthesizer (Always Active)
                  </div>
                  <button
                    onClick={() => setEditingAgentId('synthesizer')}
                    className="p-3 bg-black border border-zinc-900 text-zinc-500 hover:text-[#F4F4F0] hover:bg-zinc-900 transition-colors"
                    title="Edit Synthesizer"
                  >
                    <Settings2 size={18} />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Task Force Grid Modal */}
      {isTaskForceGridOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 backdrop-blur-md overflow-y-auto p-4" onClick={() => setIsTaskForceGridOpen(false)}>
          <div 
            className="w-full max-w-7xl relative bg-black/50 rounded-xl p-4 max-h-[85vh] overflow-y-auto custom-scrollbar"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex justify-between items-center mb-8 px-4">
              <div>
                <h2 className="text-2xl font-mono font-bold uppercase tracking-widest text-[#F4F4F0]">Select Task Force</h2>
                <p className="text-zinc-500 font-mono text-sm mt-2">Choose a curated panel to analyze your problem.</p>
              </div>
              <button 
                onClick={() => setIsTaskForceGridOpen(false)}
                className="p-2 bg-zinc-900 border border-zinc-800 rounded-full text-zinc-500 hover:text-[#F4F4F0] transition-colors"
              >
                <X size={24} />
              </button>
            </div>
            
            <TaskForceGrid 
              onSelect={handleSelectTaskForce} 
              onGenerate={handleGenerateCustomTaskForce} 
              customTaskForces={currentConv?.customTaskForces || []} 
            />
          </div>
        </div>
      )}


      {/* Mobile Sidebar Overlay */}
      {isSidebarOpen && (
        <div className="fixed inset-0 bg-black/50 z-30 lg:hidden" onClick={() => setIsSidebarOpen(false)} />
      )}

      <SettingsModal 
        isOpen={isSettingsOpen} 
        onClose={() => setIsSettingsOpen(false)} 
        settings={activeSettings} 
        onSettingsChange={(newSettings) => {
          if (currentId) {
            updateConv(currentId, c => ({ ...c, roleSettings: newSettings }));
          } else {
            setSettings(newSettings);
          }
        }} 
        appMode={appMode}
        openingMode={openingMode}
        onOpeningModeChange={setOpeningMode}
        convergence={convergenceSettings}
        onConvergenceChange={setConvergenceSettings}
      />

      <CustomAgentModal
        isOpen={isCustomAgentModalOpen}
        onClose={() => setIsCustomAgentModalOpen(false)}
        onAdd={handleAddCustomAgent}
      />

      <EditPersonaModal
        isOpen={!!editingAgentId}
        onClose={() => setEditingAgentId(null)}
        agentId={editingAgentId}
        roleSettings={activeSettings}
        customAgents={customAgents}
        appMode={appMode}
        onUpdateRole={(roleId, newRoleSettings) => {
          if (currentId) {
            updateConv(currentId, c => ({
              ...c,
              roleSettings: { ...(c.roleSettings || settings), [roleId]: newRoleSettings }
            }));
          }
        }}
        onUpdateCustomAgent={(agent) => {
          if (currentId) {
            updateConv(currentId, c => ({
              ...c,
              customAgents: c.customAgents.map(a => a.id === agent.id ? agent : a)
            }));
          }
        }}
      />

      {/* Canvas Modal (Mobile Only) */}
      <AnimatePresence>
        {isCanvasOpen && (
          <motion.div
            initial={{ y: "100%" }}
            animate={{ y: 0 }}
            exit={{ y: "100%" }}
            transition={{ type: 'spring', damping: 25, stiffness: 200 }}
            className="fixed inset-0 z-[100] bg-[#09090b] flex flex-col lg:hidden"
          >
            {/* Brutalist Header */}
            <div className="flex justify-between items-center p-4 border-b border-zinc-800 bg-black">
              <button 
                onClick={() => setIsCanvasOpen(false)}
                className="text-[10px] font-mono font-bold uppercase tracking-widest text-zinc-400 hover:text-[#F4F4F0] px-4 py-2 border border-zinc-800 transition-colors"
              >
                [ CLOSE ]
              </button>
              <button 
                onClick={() => {
                  void saveFile('nexus-draft.md', canvasText, 'text/markdown');
                }}
                className="text-[10px] font-mono font-bold uppercase tracking-widest text-black bg-[#F2A900] px-4 py-2 hover:bg-[#FFD100] transition-colors"
              >
                [ EXPORT .MD ]
              </button>
            </div>
            
            {/* Content Area */}
            <div className="flex-1 relative">
              <CanvasEditor
                text={canvasText}
                onChange={setCanvasText}
                onSelection={handleCanvasSelection}
                notes={marginNotes}
                isReviewing={isReviewingCanvas}
                onRequestReview={handleTaskForceReview}
                onUpdateNote={handleUpdateNote}
                theme="dark"
              />
              {showCanvasTooltip && (
                <div 
                  className="absolute z-50 transform -translate-x-1/2 -translate-y-full pb-2"
                  style={{ left: tooltipPos.x, top: tooltipPos.y }}
                >
                  <button 
                    onClick={handleSendToNexus}
                    className="px-3 py-1.5 bg-black text-[#F4F4F0] text-[10px] font-mono font-bold uppercase tracking-widest rounded shadow-lg border border-zinc-700 hover:bg-zinc-800 transition-colors whitespace-nowrap"
                  >
                    Send to Nexus
                  </button>
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
 