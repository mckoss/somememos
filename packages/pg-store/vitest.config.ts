import { fileURLToPath } from 'node:url';
import { defineProject } from 'vitest/config';

export default defineProject({
  // Resolve workspace packages to their TypeScript source (the "source" export
  // condition), so tests run without building them first.
  resolve: {
    conditions: ['source'],
    // Temporary (milestone I.2): core's index does not load while its engine
    // moves to note ids, so the bare specifier resolves to the namespaces
    // pg-store uses (src/core-subpaths.testing.ts). Subpath imports such as
    // `@somememos/core/testing/storage` are unaffected.
    alias: [
      {
        find: /^@somememos\/core$/,
        replacement: fileURLToPath(new URL('./src/core-subpaths.testing.ts', import.meta.url)),
      },
    ],
  },
  ssr: { resolve: { conditions: ['source'] } },
  test: {
    name: 'pg-store',
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
