// Indexing (IMPLEMENTATION.md tasks 1.7 to 1.10, 2.0 and I.2): the
// incremental pass that keeps the derived stores current with a
// `storage.NoteTextStore` and the name table, and logs the edits and mentions
// it finds, plus the link rules and indexer state it shares with
// `import-git`. Isomorphic: the CLI feeds it a working folder, the web app a
// table in the browser, the server its git repository.

export {
  type IndexPassOptions,
  type IndexSummary,
  type ListedNote,
  derivedId,
  listNotes,
  runIndexPass,
} from './pass.js';
export {
  ExcludedLinks,
  type PathLinkItem,
  type RoleOf,
  countsAsLink,
  isAttachmentLink,
  keepExcludedTargets,
  linkItemsOf,
} from './links.js';
export {
  META_BASELINE,
  META_FILES,
  META_FIRST_INDEXED,
  META_INDEX_NAMES_REVISION,
  META_PENDING_REMOTE,
  META_UNCOMMITTED,
  type PendingRemote,
  addPendingRemote,
  clearPendingRemote,
  firstIndexedAt,
  readFingerprints,
  readIndexNamesRevision,
  readPendingRemote,
  readUncommitted,
  writeFingerprints,
  writeIndexNamesRevision,
  writeUncommitted,
} from './state.js';
