import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const proxy = {
  '/api': { target: process.env.TBOAT_SERVER_URL || 'http://localhost:3100' },
}

export default defineConfig({
  plugins: [react()],
  base: './',
  server: { port: 5175, proxy },
  preview: { proxy },
})
