import { defineConfig } from 'vitest/config';

// Resolve workspace packages to their TypeScript source, so tests need no prior build.
const conditions = ['@scopemcp/source', 'module', 'node', 'development|production'];

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions } },
  test: {
    include: [
      'packages/*/test/**/*.test.ts',
      'apps/server/test/**/*.test.ts',
      'apps/web/test/**/*.test.ts',
      // The other Worker tests run through the Worker package scripts.
      'apps/worker/test/cpu-summary.test.ts',
    ],
  },
});
