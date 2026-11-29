import { defineProject } from 'vitest/config';

export default defineProject({
  // Resolve workspace packages to their TypeScript source (the "source" export
  // condition), so tests run without building them first.
  resolve: {
    conditions: ['source'],
  },
  ssr: { resolve: { conditions: ['source'] } },
  test: {
    name: 'pg-store',
    include: ['src/**/*.test.ts'],
    environment: 'node',
    // These tests use a real database (and, in the server, git repositories).
    // On a shared CI runner a test that takes two seconds here has passed the
    // default five, so every test gets room; slower ones still set their own.
    testTimeout: 30_000,
  },
});
