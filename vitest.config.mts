import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: process.env.RETORA_E2E ? ['e2e/**/*.test.ts'] : ['tests/**/*.test.ts'],
    testTimeout: 90_000,
    hookTimeout: 60_000
  }
})
