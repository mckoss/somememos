// @somememos/pg-store: core's storage interfaces over Postgres, for the
// server. One database holds every brain, with a brain id leading every row.
// Node-only (it uses `pg` and `node:async_hooks`).

export {
  type PgStores,
  type PgStoresOptions,
  type PgTextStoreOptions,
  createPgStores,
  createPgTextStore,
} from './stores.js';
export { advanceMutationSeq, ensureBrain, listBrains, logFormat, mutationSeq } from './brains.js';
export {
  type ConvertBrainV1Options,
  type ConvertBrainV1Result,
  type NoteVersionRow,
  convertBrainV1,
  mapNoteVersions,
} from './convert-v1.js';
export { type MigrateResult, MIGRATION_LOCK_KEY, ensureMigrated, migrate } from './migrate.js';
export { type Migration, MIGRATIONS } from './schema.js';
export type { Queryable } from './db.js';
