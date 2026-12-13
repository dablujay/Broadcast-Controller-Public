import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { cpSync } from 'fs'
import { dirname, resolve } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))

// pdf.js fetches these at runtime when a PDF uses a font it doesn't carry (standard_fonts) or a
// font that needs a character map (cmaps). Ship them with the app so slides render right offline.
const copyPdfjsAssets = () => ({
  name: 'copy-pdfjs-assets',
  apply: 'build',
  closeBundle() {
    const from = resolve(__dirname, 'node_modules/pdfjs-dist')
    const to = resolve(__dirname, '../public_react/pdfjs')
    for (const dir of ['standard_fonts', 'cmaps']) {
      cpSync(resolve(from, dir), resolve(to, dir), { recursive: true })
    }
  }
})

export default defineConfig({
  plugins: [react(), copyPdfjsAssets()],
  base: './',
  build: {
    outDir: '../public_react',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        graphics: resolve(__dirname, 'graphics.html'),
        backstage: resolve(__dirname, 'backstage.html'),
        remote: resolve(__dirname, 'remote.html'),
        pad: resolve(__dirname, 'pad.html')
      }
    }
  }
})
