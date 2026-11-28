// Test-only stand-in for `@somememos/core`, wired in by vitest.config.ts:
// the namespaces pg-store uses, imported from their own modules, so these
// tests load while parts of core's index (the engine, indexing, evaluation)
// are being moved to note ids (milestone I.2). Delete it, and the alias,
// once `@somememos/core` loads again.

export * as keyword from '../../core/src/keyword/index.js';
export * as names from '../../core/src/names/index.js';
export * as storage from '../../core/src/storage/index.js';
export * as timescore from '../../core/src/timescore/index.js';
