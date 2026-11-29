// Identity by permanent id (PLAN.md section 4, "Identity"): object ids, name
// records, the name table, and the stored and visible forms of note text.
// Isomorphic: no Node built-ins.

export {
  ID_ALPHABET,
  ID_LENGTH,
  ROOT_FOLDER_ID,
  cryptoRandom,
  derivedId,
  generateId,
  idGenerator,
  idKind,
  isFolderId,
  isLinkId,
  isNoteId,
  isObjectId,
  seededRandom,
  type IdGenerator,
  type ObjectKind,
  type RandomSource,
} from './ids.js';
export {
  createFolderRecord,
  createLinkRecord,
  createNoteRecord,
  deleteRecord,
  isLinkTarget,
  isValidName,
  mergeRecord,
  moveRecord,
  renameRecord,
  retargetRecord,
  validateDanglingName,
  MAX_DANGLING_NAME_BYTES,
  newNameProblem,
  validateName,
  type CurrentName,
  type NameOp,
  type NameProblem,
  type NameRecord,
} from './records.js';
export {
  NameSnapshot,
  NameTable,
  ensureFolders,
  entryKey,
  nameRecordProblem,
  type ApplyResult,
  type EnsureFoldersResult,
  type NameEntry,
  type NameRejection,
  type NameView,
} from './table.js';
export {
  ID_TARGET_PREFIX,
  idFromTarget,
  linkSpelling,
  linkedIds,
  readBack,
  render,
  resolveTarget,
  respell,
  withoutAliases,
  type ReadBackOptions,
  type ReadBackResult,
  type RespellResult,
  type TargetResolution,
} from './text.js';
export {
  CONVENTIONAL_NAMES,
  MAX_SLUG_LENGTH,
  isSlug,
  slugName,
  slugify,
  type SlugifyOptions,
} from './slug.js';
export { sha256HexSync } from './sha256.js';
export { normalizeDanglingKey } from '../markdown/resolve.js';
