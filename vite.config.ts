import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

const pkg = JSON.parse(readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as {
  version?: string
  repository?: string | { url?: string }
}
const rawRepo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url ?? ''
const repoMatch = rawRepo.match(/github\.com[:/]([^/\s]+)\/([^/\s#?]+?)(?:\.git)?$/i)
const repoUrl = repoMatch ? `https://github.com/${repoMatch[1]}/${repoMatch[2]}` : 'https://github.com/wang-honghzhen/TuJi'

export default defineConfig({
  plugins: [react()],
  worker: { format: 'es' },
  // The lazy figure worker is outside the initial page scan. Discovering these
  // packages on first preview would make Vite reload the entire canvas.
  optimizeDeps: { include: ['htmlparser2', 'beautiful-mermaid'] },
  define: {
    __TUJI_APP_VERSION__: JSON.stringify(pkg.version ?? '1.3.0'),
    __TUJI_REPO_URL__: JSON.stringify(repoUrl),
  },
  server: { watch: { ignored: ['**/.local/**', '**/.backups/**', '**/.cache/**', '**/dist-ai/**'] } },
  build: {
    rollupOptions: {
      input: { app: path.resolve(__dirname, 'index.html') },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
})
