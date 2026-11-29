import { defineProject } from 'vitest/config';

export default defineProject({
  // Resolve workspace packages to their TypeScript source (the "source" export
  // condition), so tests run without building them first.
  resolve: { conditions: ['source'] },
  ssr: { resolve: { conditions: ['source'] } },
  test: {
    name: 'cli',
    include: ['src/**/*.test.ts'],
    environment: 'node',
    // These tests start processes, write real files and, where a database is
    // given, run a real server. On a shared CI runner a test that takes four
    // seconds here passes the default five, so every test gets room.
    testTimeout: 30_000,
  },
});
