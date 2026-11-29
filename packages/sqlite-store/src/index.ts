// @somememos/sqlite-store: core's storage interfaces (and a table-backed
// NoteTextStore) over SQLite, written against a small synchronous driver
// interface so the same code runs in the CLI (`node:sqlite`, see
// `@somememos/sqlite-store/node`) and in the browser (SQLite WebAssembly in a
// worker). Opening a version 1 original-data database converts it in place
// (./upgrade.ts). Isomorphic: this entry point imports no Node built-ins.

export type {
  SqlDriver,
  SqlParams,
  SqlRow,
  SqlRunResult,
  SqlStatement,
  SqlValue,
} from './driver.js';
export {
  type SqliteStores,
  type SqliteStoresOptions,
  type SqliteTextStoreOptions,
  createSqliteStores,
  createSqliteTextStore,
  eventsSchemaVersion,
} from './stores.js';
export type { SqliteV1Conversion, V1UpgradeInput, V1UpgradeSource } from './upgrade.js';
export { EVENTS_SCHEMA_VERSION, INDEX_SCHEMA_VERSION } from './schema.js';
