import React, { useState, useEffect } from 'react';
import Markdown from 'react-markdown';
import { motion, AnimatePresence } from 'framer-motion';
import { TypewriterText } from './ChatMessage';
import { ExtractableText } from './ExtractableText';

interface AgentResponseCardProps {
  provocation: string;
  fullAnalysis: string;
  agentColor: string;
  isTyping?: boolean;
  isExtractMode?: boolean;
  onExtractText?: (text: string) => void;
}

export const AgentResponseCard: React.FC<AgentResponseCardProps> = ({ provocation, fullAnalysis, agentColor, isTyping, isExtractMode, onExtractText }) => {
  const [isExpanded, setIsExpanded] = useState(() => {
    if (typeof window !== 'undefined' && window.innerWidth >= 768) {
      return !!(window as any).__nodus_rationales_expanded;
    }
    return false;
  });

  useEffect(() => {
    const handleToggle = (e: Event) => {
      if (typeof window !== 'undefined' && window.innerWidth >= 768) {
        const customEvent = e as CustomEvent<{ expanded: boolean }>;
        setIsExpanded(customEvent.detail.expanded);
      }
    };
    window.addEventListener('nodus-toggle-rationales', handleToggle);
    return () => {
      window.removeEventListener('nodus-toggle-rationales', handleToggle);
    };
  }, []);

  const handleToggleClick = () => {
    const nextState = !isExpanded;
    setIsExpanded(nextState);
    if (typeof window !== 'undefined' && window.innerWidth >= 768) {
      (window as any).__nodus_rationales_expanded = nextState;
      window.dispatchEvent(new CustomEvent('nodus-toggle-rationales', { detail: { expanded: nextState } }));
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Provocation - Large, Bold, Highly Legible */}
      <div className="read-prose text-base md:text-sm font-normal text-[#F4F4F0] leading-snug md:leading-tight tracking-tight">
        <TypewriterText text={provocation} isTyping={isTyping} isExtractMode={isExtractMode} onExtractText={onExtractText} />
      </div>

      {/* Toggle Button - Distinctive Rationale Trigger */}
      <button
        onClick={handleToggleClick}
        className="text-xs font-mono font-bold uppercase tracking-widest text-zinc-500 hover:text-[#F4F4F0] mt-1 md:mt-4 py-1 transition-colors w-fit flex items-center gap-2"
      >
        <span>{isExpanded ? '[ - HIDE RATIONALE ]' : '[ + EXPAND RATIONALE ]'}</span>
      </button>

      {/* Expanded State - Stark Reveal */}
      <AnimatePresence initial={false}>
        {isExpanded && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2, ease: "easeOut" }}
            className="overflow-hidden"
          >
            <div 
              className="read-prose pl-3 md:pl-6 py-2 border-l border-zinc-700 text-[#F4F4F0] text-[15px] md:text-xs leading-relaxed markdown-body"
              style={{ borderLeftColor: agentColor }}
            >
              {isExtractMode && onExtractText ? (
                <ExtractableText text={fullAnalysis} isExtractMode={isExtractMode} onExtract={onExtractText} />
              ) : (
                <Markdown>{fullAnalysis}</Markdown>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
