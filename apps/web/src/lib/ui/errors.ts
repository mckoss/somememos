// Plain-language messages for the engine's errors (`EngineError` codes).

import { engine } from '@somememos/core';

const MESSAGES: Record<engine.EngineErrorCode, string> = {
  'invalid-path':
    'That isn’t a usable note name. Note paths are folders and a file name ending in .md, like memos/my-note.md.',
  excluded: 'That folder is private: it is excluded from somememos, so its notes are never shown.',
  'not-found':
    'There’s no note there. It may have been renamed or deleted, or its folder has no role.',
  exists:
    'Something in that folder already has that name (names are compared ignoring capitals). Choose another name.',
  cycle: 'A folder can’t be moved inside itself. Choose a folder outside it.',
  'not-empty': 'That folder still holds notes. Move or delete them first.',
  'unknown-file':
    'A file there isn’t known to somememos yet. Commit it as a new note, or move it, first.',
  'source-immutable':
    'This note is a source. Sources can’t be changed once they exist; make a memo that quotes it instead.',
  'text-absent':
    'This note’s text isn’t on this device yet. A note over 2 MB doesn’t sync: it stays on the device that has it. Otherwise its text hasn’t arrived; sync again.',
  'no-dated-pattern':
    'This second brain has no diary folder. Add a “dated” folder in More → Folder roles to use the diary.',
  'invalid-argument': 'Something in that request wasn’t valid.',
};

/** A message a person can act on, for anything thrown by the brain. */
export function errorMessage(error: unknown): string {
  if (engine.isEngineError(error)) {
    const base = MESSAGES[error.code] ?? 'Something went wrong.';
    // invalid-argument messages are about the request itself, which helps here.
    return error.code === 'invalid-argument' ? `${base} (${error.message})` : base;
  }
  if (error instanceof Error && error.name === 'QuotaExceededError') {
    return 'This device is out of storage space for the app.';
  }
  return `Something went wrong: ${error instanceof Error ? error.message : String(error)}`;
}

/** The path an engine error names, when it names one. */
export function errorPath(error: unknown): string | null {
  if (!engine.isEngineError(error)) return null;
  const path = (error as { path?: unknown }).path;
  return typeof path === 'string' ? path : null;
}

/** The error's code, when it is an engine error. */
export function errorCode(error: unknown): engine.EngineErrorCode | null {
  return engine.isEngineError(error) ? error.code : null;
}
