// Small, failure-proof wrappers around Web Storage. Private browsing, blocked
// site data and full quotas all make storage throw; none of that may break the
// app, so every access is wrapped and a failure reads as "nothing stored".

export function readStorage(area: 'local' | 'session', key: string): string | null {
  try {
    return (area === 'local' ? localStorage : sessionStorage).getItem(key);
  } catch {
    return null;
  }
}

/** Returns false when the value could not be stored. */
export function writeStorage(
  area: 'local' | 'session',
  key: string,
  value: string | null,
): boolean {
  try {
    const s = area === 'local' ? localStorage : sessionStorage;
    if (value === null) s.removeItem(key);
    else s.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** Unsaved editor text, kept so a reload or a crash doesn't lose it. */
export interface Draft {
  readonly text: string;
  /** The hash the edit started from (null for a new note). */
  readonly baseHash: string | null;
  /** The names revision the text's links were written against (null for a new note, or an older draft). */
  readonly namesRevision: number | null;
  readonly message: string;
  /** Unix milliseconds. */
  readonly savedAt: number;
}

const storageKey = (key: string) => `somememos:draft:${key}`;

/**
 * Which draft: a note's id (so a draft survives a rename), or the path for a
 * note that doesn't exist yet. Drafts written before notes had ids are under
 * their path, which is still read.
 */
export function draftKey(id: string | null, path: string): string {
  return id === null ? path : `id:${id}`;
}

export function loadDraft(key: string): Draft | null {
  const raw = readStorage('local', storageKey(key));
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as Partial<Draft>;
    if (typeof d.text !== 'string' || typeof d.savedAt !== 'number') return null;
    return {
      text: d.text,
      baseHash: typeof d.baseHash === 'string' ? d.baseHash : null,
      namesRevision:
        typeof d.namesRevision === 'number' && Number.isSafeInteger(d.namesRevision)
          ? d.namesRevision
          : null,
      message: typeof d.message === 'string' ? d.message : '',
      savedAt: d.savedAt,
    };
  } catch {
    return null;
  }
}

export function saveDraft(key: string, draft: Draft): boolean {
  return writeStorage('local', storageKey(key), JSON.stringify(draft));
}

export function clearDraft(key: string): void {
  writeStorage('local', storageKey(key), null);
}

/**
 * Removes every unsaved draft. Drafts hold note text, so wiping the brain
 * from this device (reset) wipes them too. Returns how many were removed.
 */
export function clearAllDrafts(): number {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key !== null && key.startsWith(storageKey(''))) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
    return keys.length;
  } catch {
    return 0;
  }
}
