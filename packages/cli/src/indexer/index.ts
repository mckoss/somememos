// The local-mode files: the walk and a file-system `FileStore` under core's
// working folder (`storage.createWorkingFolder`), which the engine indexes.
// Every rule lives in core.

export {
  type RespellTemp,
  createFsFileStore,
  existsAny,
  findRespellTemps,
  insideBrain,
} from './fs-files.js';
export {
  SKIPPED_DIRS,
  type WalkedFile,
  type WalkedLink,
  fingerprint,
  statFile,
  walkMarkdown,
  walkSymlinks,
} from './walk.js';

import type { indexing } from '@somememos/core';

export type IndexSummary = indexing.IndexSummary;
