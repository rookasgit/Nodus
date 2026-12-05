import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(({mode}) => {
  // `vite build --mode claude` produces the claude.ai artifact build: relative
  // asset paths (the artifact is served from its own sub-path) in dist-claude/.
  const isClaudeArtifact = mode === 'claude';
  return {
    plugins: [react(), tailwindcss()],
    ...(isClaudeArtifact ? { base: './', build: { outDir: 'dist-claude', emptyOutDir: true } } : {}),
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modifyâfile watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
    },
  };
});
