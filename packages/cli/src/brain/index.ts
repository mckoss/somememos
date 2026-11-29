// Shared helpers for commands: argument parsing with the global options, the
// brain context (`withBrain`), and output.

export {
  GLOBAL_OPTIONS,
  GLOBAL_OPTIONS_HELP,
  type GlobalOptions,
  parseCommandArgs,
} from './args.js';
export {
  BRAIN_BUSY_TIMEOUT_MS,
  type Brain,
  BrainNotFoundError,
  type LocalBrain,
  META_V1_CLONE,
  type WithBrainOptions,
  brainOptions,
  findBrainRoot,
  isBrainRoot,
  isDirectory,
  openLocalBrain,
  remindUncommitted,
  unmatchedLines,
  withBrain,
} from './brain.js';
export { META_LINK_FILES, type LinkFilesReport, reconcileLinkFiles } from './link-files.js';
export {
  CommandError,
  emit,
  oneLine,
  plural,
  printError,
  printJson,
  printLines,
  terminalField,
  terminalSafe,
  warn,
} from './output.js';
export {
  type BrainLocation,
  type RemoteSession,
  type Session,
  locateBrain,
  openRemote,
  remindRemote,
  withSession,
} from './session.js';
