// The shapes the web app's sync uses between the page and the brain worker
// (see ../brain/sync-controller.ts). Plain, structured-clone-safe data.
//
// The access token never appears in any of these except as the argument of
// the calls that take one (`listBrains`, `plan`, `connect`, `setToken`); what
// comes back only ever carries `tokenHint`, its last four characters. On a
// server in accounts mode the device holds no token at all: those calls take
// `null` and sync goes with the browser's HttpOnly session cookie.

/** The small status the header shows. */
export type SyncIndicator =
  /** Not connected to a server: sync is simply off. */
  | 'off'
  | 'synced'
  | 'syncing'
  /** Notes or change records are waiting to be sent. */
  | 'waiting'
  /**
   * Synced, with something to look at that does not stop sync: a note too
   * large to sync, which stays on this device.
   */
  | 'notice'
  | 'offline'
  /** Conflicts to resolve, or a problem automatic sync can't get past (the token). */
  | 'attention';

export type SyncProblemKind =
  /** The server refused the token. Automatic sync stops until it is fixed. */
  | 'auth'
  /** The device is offline, or the server can't be reached. */
  | 'offline'
  /** The server answered with an error; retried with backoff. */
  | 'server'
  /** The server has no sync right now (no database, misconfigured). Retried. */
  | 'unavailable'
  /** The brain is gone from the server. Automatic sync stops. */
  | 'gone'
  /** The server's copy is older than this device's (restored or recreated). Automatic sync stops. */
  | 'reset'
  /**
   * The shared config (folder roles and the other brain settings) was
   * changed here and on another device. Sync stops until the person chooses
   * which to keep (`SyncHost.resolveConfigConflict`).
   */
  | 'config-conflict'
  /**
   * This copy was upgraded from the version that kept notes by path and has
   * changes the server never received. Sync stays stopped until the person
   * exports them and starts again from the server.
   */
  | 'upgrade'
  /** The server speaks another sync protocol (one side needs updating). Automatic sync stops. */
  | 'version'
  /**
   * Accounts mode: this device's copy is tied to another sign-in or client
   * of the account that is still active (403 `client-mismatch`). Automatic
   * sync stops until that client is revoked or this device disconnects.
   */
  | 'client-mismatch'
  /**
   * Accounts mode: the browser is signed in as another account than the one
   * this device's second brain was connected with. Nothing is synced until
   * the person signs in as that account or disconnects.
   */
  | 'account-mismatch'
  | 'other';

export interface SyncProblem {
  readonly kind: SyncProblemKind;
  /** In plain language; never names the token. */
  readonly message: string;
  /** Unix seconds. */
  readonly at: number;
}

/** How far a running sync has got. */
export interface SyncProgress {
  /** Notes sent so far in this run, and how many were waiting when it started. */
  readonly sent: number;
  readonly toSend: number;
  /** Server changes received so far, and how many there are (null until known). */
  readonly received: number;
  readonly toReceive: number | null;
}

export interface SyncRunSummary {
  /** Unix seconds. */
  readonly at: number;
  readonly rounds: number;
  readonly received: { readonly notes: number; readonly events: number; readonly changes: number };
  readonly pushed: { readonly edits: number; readonly events: number; readonly changes: number };
  /** Changes the server did not apply this run (stale edits kept as conflict copies, refused renames). */
  readonly conflicts: number;
  /** Notes too large to sync, by path, with their sizes: they stay on this device only. */
  readonly tooLarge: readonly TooLargeView[];
  /**
   * What the person should know about this run, in plain words: each change
   * the server did not apply (what happened, what was kept, what they can
   * do), and anything else sync did on its own (starting again from the
   * server after an upgrade).
   */
  readonly notices: readonly SyncNotice[];
}

/** A note too large to sync (over 2 MB): it stays on this device; other devices get only its name. */
export interface TooLargeView {
  readonly path: string;
  /** Its size in bytes. */
  readonly bytes: number;
}

/** One thing a sync did that the person should know about. */
export interface SyncNotice {
  /**
   * `conflict`: an edit made here and elsewhere, kept twice; `deleted`: a
   * delete here of a note changed elsewhere, which was kept; `rejected`: a
   * rename, move or other change the server refused; `renamed`: a note
   * made here whose name another device took first, kept under a conflict
   * name; `restarted`: this copy was downloaded again from the server.
   */
  readonly kind: 'conflict' | 'deleted' | 'rejected' | 'renamed' | 'restarted';
  /** The note or folder concerned, as it is now (null when it has no path). */
  readonly path: string | null;
  /** The copy that keeps this device's version, when one was made. */
  readonly copyPath: string | null;
  /** The server's reason for a refusal (`name-taken`, `cycle`, …); null otherwise. */
  readonly reason: string | null;
  /** What happened, what was kept and what the person can do. */
  readonly message: string;
}

/** Where this device stands with the server. */
export interface SyncView {
  readonly connected: boolean;
  readonly brainId: string | null;
  /** The token's last four characters, for a masked display. Null when not connected, or signed in. */
  readonly tokenHint: string | null;
  /**
   * How this device proves itself to the server: an access token
   * (single-user mode), or the browser's sign-in (accounts mode, the
   * session cookie). Null when not connected.
   */
  readonly via: 'token' | 'session' | null;
  /** Accounts mode: who this device was signed in as when it connected (null otherwise). */
  readonly account: SignedInAccount | null;
  /** The brain this device last synced with (kept after Disconnect), or null. */
  readonly previousBrainId: string | null;
  readonly indicator: SyncIndicator;
  readonly running: boolean;
  /** False while automatic sync is stopped (a token problem, a brain that is gone). */
  readonly autoSync: boolean;
  readonly offline: boolean;
  /** Failed attempts in a row. */
  readonly failures: number;
  /** Unix seconds; null if never. */
  readonly lastSyncAt: number | null;
  readonly lastAttemptAt: number | null;
  /** When the next automatic attempt is due, Unix milliseconds; null when none is planned. */
  readonly nextAttemptAt: number | null;
  readonly problem: SyncProblem | null;
  /** What the next sync would push (`Engine.syncStatus().pending`): renames and moves (`names`), notes, events, change records. */
  readonly pending: {
    readonly names: number;
    readonly notes: number;
    readonly events: number;
    readonly changes: number;
  };
  readonly progress: SyncProgress | null;
  /** Notes on this device too large to sync (`Engine.syncStatus().tooLarge`), sorted by path. */
  readonly tooLarge: readonly TooLargeView[];
  /** Conflict copies (`*.conflict-<client>-<date>.md`) on this device. */
  readonly conflicts: number;
  readonly lastRun: SyncRunSummary | null;
  /**
   * After an upgrade from the version that kept notes by path: `restart` while
   * this copy waits to be downloaded again from the server (it happens at the
   * next sync); `export-first` when it has changes the server never received,
   * which starting again would lose. Null otherwise.
   */
  readonly upgrade: 'restart' | 'export-first' | null;
  /** What past syncs could not apply, and anything else they did on their own, until dismissed (oldest first). */
  readonly notices: readonly SyncNotice[];
}

/** Whether the origin the app came from offers sync (`GET /api/health`). */
export type ServerAvailability =
  | { readonly available: true; readonly version: string | null }
  | {
      readonly available: false;
      /** static: no server behind the app; no-database: the server has no API; unavailable: it is down or misconfigured; unreachable: no answer. */
      readonly reason: 'static' | 'no-database' | 'unavailable' | 'unreachable';
      readonly message: string;
    };

/** A brain on the server, as `GET /api/brains` lists it. */
export interface RemoteBrain {
  readonly id: string;
  /** Unix seconds. */
  readonly createdAt: number;
  /** The brain's mutation counter: 0 means it has nothing in it yet. */
  readonly mutation: number;
}

export interface ConnectRequest {
  /** The access token, or null to sync with the browser's sign-in (accounts mode). */
  readonly token: string | null;
  readonly brainId: string;
  /** Create the brain on the server (with this device's folder roles). */
  readonly create?: boolean;
}

export type ConnectKind =
  /** New brain on the server; this device's notes are uploaded. */
  | 'create-upload'
  /** New, empty brain; this device has no notes either. */
  | 'create-empty'
  /** The server's brain is empty; this device's notes are uploaded. */
  | 'upload'
  /** This device is empty; the server's notes are downloaded. */
  | 'download'
  /** Both have notes: they are combined. */
  | 'merge'
  /** Both are empty. */
  | 'empty'
  /** The brain this device already synced with: carry on where it left off. */
  | 'resume';

/** What connecting would do, worked out before anything changes. */
export interface ConnectPlan {
  readonly kind: ConnectKind;
  readonly brainId: string;
  readonly create: boolean;
  readonly localNotes: number;
  /** The server brain's mutation counter (0 for a new or empty one). */
  readonly serverMutation: number;
  /** The folder roles differ: the server's replace this device's (and the notes are re-indexed). */
  readonly rolesDiffer: boolean;
  /** Other settings (half-lives, weights, …) differ: the server's are taken too. */
  readonly settingsDiffer: boolean;
  /** This device synced with another brain before; its sync record is cleared first. */
  readonly differentBrain: boolean;
  readonly previousBrainId: string | null;
  /** The person must agree before `connect` goes ahead. */
  readonly needsConfirmation: boolean;
}

/** A conflict copy beside the note it conflicts with. */
export interface SyncConflictView {
  /** The conflict copy's note id, and its path. */
  readonly id: string;
  readonly path: string;
  /** The note it is a version of (its id, and its path now; null when that note is gone). */
  readonly originalId: string | null;
  readonly original: string | null;
  /** The client id in the name (the device that kept it), and the date. */
  readonly client: string;
  readonly date: string;
  /** This device's text (the conflict copy). */
  readonly mine: string;
  /** The server's text, now at `original`; null when the note is gone. */
  readonly theirs: string | null;
}

export type ConflictChoice = 'mine' | 'theirs' | 'both';

/** Whether a note's current version is on the server. */
export type NoteSyncState = 'off' | 'synced' | 'waiting';

/** The two sides of a shared-config conflict, for the person to choose between. */
export interface ConfigConflictView {
  /** This device's shared config (everything but its client id), as plain JSON. */
  readonly local: Readonly<Record<string, unknown>> & { readonly roles: Record<string, string[]> };
  /** The server's, and its revision. */
  readonly server: Readonly<Record<string, unknown>> & { readonly roles: Record<string, string[]> };
  readonly serverRevision: number;
}

/** A brain's public blog settings, as the owner edits them (`PUT /api/brains/{b}/blog`). */
export interface BlogSettingsInput {
  readonly enabled: boolean;
  readonly slug: string | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly author: string | null;
}

/** The blog settings on the server, with the public address when the blog is on. */
export interface BlogSettingsView extends BlogSettingsInput {
  readonly language: string;
  /** `/blog/{slug}/` when enabled, else null. */
  readonly url: string | null;
}

/** Whether a public name can be used for this brain's blog. */
export interface BlogSlugCheck {
  readonly slug: string;
  readonly available: boolean;
  /** Another blog on the server has it. */
  readonly taken: boolean;
  /** Why it can't be used, in words; null when it can. */
  readonly problem: string | null;
}

/** The account a browser is signed in as (accounts mode). */
export interface SignedInAccount {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
}

/** `GET /api/auth/me`: the server's mode, and who this browser is signed in as. */
export interface AuthMe {
  readonly mode: 'single' | 'accounts';
  readonly signedIn: boolean;
  readonly via?: 'session' | 'token';
  readonly account?: SignedInAccount;
  readonly client?: {
    readonly id: string;
    readonly name: string;
    readonly kind: 'browser' | 'token';
    readonly expiresAt: number | null;
  };
}

/** A client of the account, as the Clients page shows it (`GET /api/clients`, docs/server.md). */
export interface ClientView {
  readonly id: string;
  readonly name: string;
  readonly kind: 'browser' | 'token';
  /** Unix seconds; null for browsers. */
  readonly expiresAt: number | null;
  /** The browser making the request. */
  readonly current: boolean;
  readonly status: 'active' | 'expired' | 'signed-out' | 'revoked';
  readonly createdAt: number;
  readonly approvedAt: number;
  readonly lastUsedAt: number | null;
  readonly lastUsedFrom: string | null;
  readonly lastChange: { readonly at: number; readonly brain: string | null } | null;
  readonly renewedAt: number | null;
  readonly revokedAt: number | null;
  /** The copy ids bound to it (older servers leave this out). */
  readonly copies?: readonly string[];
}

/** Who made a record, for the change log and a note's history. */
export interface ClientLabel {
  /** The client's id on the server (`c_…`), or null when only the copy id is known. */
  readonly clientId: string | null;
  readonly name: string;
  readonly kind: 'browser' | 'token' | null;
}

/**
 * The last known names of the account's clients, kept on the device so the
 * change log can name them offline. `labels` maps every id a record may
 * carry (a copy id or a client id) to its client.
 */
export interface ClientLabels {
  /** True once this device has synced with a server in accounts mode. */
  readonly accounts: boolean;
  /** This device's own copy id: its records are "this browser". */
  readonly self: string;
  /** Its client on the server, when known. */
  readonly selfClient: string | null;
  readonly labels: Readonly<Record<string, ClientLabel>>;
  /**
   * Who made each change, as the server's change log says (`by`): change id
   * to the client id, or null for a change the server attributes to no
   * client of the account (from before sign-in). Absent: not known yet.
   */
  readonly changes?: Readonly<Record<string, string | null>>;
  /** Unix seconds of the last fetch; null if never. */
  readonly fetchedAt: number | null;
}
