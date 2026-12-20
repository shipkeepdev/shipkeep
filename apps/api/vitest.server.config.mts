import { defineConfig } from 'vitest/config';

import { swcPlugin } from './vitest.config.mjs';

// The control plane with a real server: the Go agent built from this repository, this machine's
// Docker and a Caddy (src/testing/real-server.ts). Linux only. Run with `pnpm test:server`.
export default defineConfig(() => ({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/apps/api-server',
  plugins: [swcPlugin],
  test: {
    name: 'api-server',
    watch: false,
    globals: true,
    environment: 'node',
    include: ['src/**/*.server.spec.ts'],
    globalSetup: ['src/test-temp.ts'],
    setupFiles: ['src/test-setup.integration.ts'],
    // Each step of what the server went through, also when all is well.
    reporters: ['verbose'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
}));
