import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  main: {},
  preload: {},
  renderer: {
    resolve: { alias: { '@': resolve(__dirname, 'src/renderer/src') } },
    plugins: [react(), tailwindcss()],
    // The app's window, and the toolbar of the in-app browser.
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/renderer/index.html'), toolbar: resolve(__dirname, 'src/renderer/toolbar.html') }
      }
    }
  }
})
