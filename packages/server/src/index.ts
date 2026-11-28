// @somememos/server: the somememos server's logic, independent of SvelteKit.
// Brains kept as git repositories (one commit per accepted change set), the
// sync protocol, the engine over HTTP, and access checks. apps/web mounts
// `App.handle` on its /api routes. Node-only.

export {
  type App,
  type AppOptions,
  MUTATION_HEADER,
  type RequestInfo,
  createApp,
  createAppFromEnv,
} from './http.js';
export {
  type Authorizer,
  FailureLimiter,
  type FailureLimiterOptions,
  MIN_TOKEN_LENGTH,
  OWNER_ID,
  type Principal,
  type TokenSet,
  bearerToken,
  hashToken,
  parseTokens,
  tokenAuthorizer,
  tokenMatches,
} from './auth.js';
export {
  type AtMutation,
  BRAIN_ID,
  type BrainContext,
  BrainError,
  type BrainErrorCode,
  type BrainInfo,
  BrainService,
  type BrainServiceOptions,
  CLIENT_ID,
  type CommittedChanges,
  NeedsLockError,
  SERVER_CLIENT_ID,
  type StoredConfig,
  parseStoredConfig,
} from './brains.js';
export {
  type BlogSnapshot,
  MAX_POST_BYTES,
  type PublicBlog,
  type PublicBlogSettings,
  PublicBlogs,
  type PublicBlogsOptions,
  type PublicPost,
  postKey,
  postSlug,
} from './blog.js';
export { PublicLimiter, type PublicLimiterOptions } from './blog-limit.js';
export {
  BLOG_SLUG,
  type BlogSettings,
  type BlogSettingsView,
  DEFAULT_BLOG_SETTINGS,
  RESERVED_BLOG_SLUGS,
  blogSlugProblem,
  parseBlogSettings,
} from './blog-settings.js';
export { type ConfigResult, type ServerConfig, loadServerConfig } from './config.js';
export { ENGINE_ERROR_STATUS, HttpError } from './errors.js';
export {
  BRANCH,
  BrainRepo,
  COMMITTER,
  type CommitInfo,
  type CommitInput,
  GitError,
  ORPHAN_REF_PREFIX,
  type StagedChange,
  commitMessage,
  gitEnvironment,
  isCommitId,
  runGit,
} from './git.js';
export { createGitTextStore, noteFile, noteOfFile, snapshotTextStore } from './git-text.js';
export {
  NAMES_FILE,
  type NamesFile,
  type NamesFileObject,
  namesFileOf,
  parseNamesFile,
  serializeNamesFile,
  tableOfNamesFile,
} from './names-file.js';
export {
  CONVERSION_MESSAGE,
  type ConversionOutcome,
  V1_PATHS_FILE,
  type V1PathsFile,
  convertBrain,
} from './convert.js';
export {
  type NoteHistory,
  type NoteNameChange,
  type NoteVersion,
  type PastVersion,
  noteHistory,
  pastVersion,
} from './history.js';
export { type ServerNames, isExcludedObject, revisionAt, serverNames } from './server-names.js';
export { BatchRejected, applyBatch, parseBatch } from './batch.js';
export { PAGE_TEXT_BYTES, type Page, parseSyncRequest, readPage, runSync } from './sync.js';
export { TransactionPool } from './tx-pool.js';
