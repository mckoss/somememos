// The server's Postgres schema (PLAN.md sections 4 and 9): the same tables as
// an offline client's two SQLite files, in one database for every brain, with
// a brain id leading every row, primary key and index.
//
// Migrations are plain SQL, applied in order by `migrate` (./migrate.ts) and
// recorded in `schema_migrations`. Never edit a migration that has shipped:
// add a new one. Original data (events, changes, meta, content) is never
// dropped by a migration; derived data may be, since it can be rebuilt.
//
// Text that is compared or sorted (ids, paths, items, terms, keys) is
// `COLLATE "C"`: bytewise, like SQLite's default, and independent of the
// database's locale. Where an interface promises an order by
// `storage.compareStrings` (UTF-16 code units), the code sorts in JavaScript,
// exactly as the SQLite store does.

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

const INITIAL = `
-- One row per brain. Its counters are bumped under this row's lock, so for
-- one brain they are assigned in commit order (see event-log.ts).
CREATE TABLE brains (
  brain_id     text COLLATE "C" PRIMARY KEY,
  created_at   bigint NOT NULL,               -- Unix seconds
  event_seq    bigint NOT NULL DEFAULT 0,     -- last events.seq assigned
  change_seq   bigint NOT NULL DEFAULT 0,     -- last changes.seq assigned
  mutation_seq bigint NOT NULL DEFAULT 0      -- PLAN.md section 7, "The mutation counter"
);

-- Advances a brain's mutation counter by n and returns the new value. The
-- brain row stays locked until the calling transaction ends, so numbers are
-- handed out in commit order.
CREATE FUNCTION somememos_advance_mutation_seq(p_brain_id text, p_n bigint DEFAULT 1)
RETURNS bigint LANGUAGE sql AS $$
  UPDATE brains SET mutation_seq = mutation_seq + p_n
  WHERE brain_id = p_brain_id
  RETURNING mutation_seq
$$;

-- ---------------------------------------------------------------------------
-- Original data

-- Meta that callers store (Stores.meta): kept with the original data.
CREATE TABLE brain_meta (
  brain_id text COLLATE "C" NOT NULL REFERENCES brains,
  key      text COLLATE "C" NOT NULL,
  value    text NOT NULL,
  PRIMARY KEY (brain_id, key)
);

-- The event log: events and rename records, one sequence per brain.
CREATE TABLE events (
  brain_id text COLLATE "C" NOT NULL REFERENCES brains,
  seq      bigint NOT NULL,                  -- 1, 2, … per brain, no gaps; never deleted
  id       text COLLATE "C" NOT NULL,        -- globally unique; a known id is skipped
  kind     text COLLATE "C" NOT NULL,        -- an event kind, or 'rename'
  item     text COLLATE "C" NOT NULL,        -- note path or dangling key (rename: the old item)
  time     bigint NOT NULL,                  -- Unix seconds, when it happened
  client   text NOT NULL,
  target   text COLLATE "C",                 -- rename: the new item; otherwise NULL
  PRIMARY KEY (brain_id, seq),
  UNIQUE (brain_id, id)
);
CREATE INDEX events_kind_seq ON events (brain_id, kind, seq);

-- The change log: one record per commit.
CREATE TABLE changes (
  brain_id text COLLATE "C" NOT NULL REFERENCES brains,
  seq      bigint NOT NULL,
  id       text COLLATE "C" NOT NULL,
  time     bigint NOT NULL,
  client   text NOT NULL,
  message  text,
  op       text COLLATE "C",
  PRIMARY KEY (brain_id, seq),
  UNIQUE (brain_id, id)
);
CREATE INDEX changes_time ON changes (brain_id, time, seq);
CREATE INDEX changes_op ON changes (brain_id, op, time);

CREATE TABLE change_paths (
  brain_id   text COLLATE "C" NOT NULL,
  change_seq bigint NOT NULL,
  path       text COLLATE "C" NOT NULL,
  PRIMARY KEY (brain_id, change_seq, path),
  FOREIGN KEY (brain_id, change_seq) REFERENCES changes (brain_id, seq)
);
CREATE INDEX change_paths_path ON change_paths (brain_id, path, change_seq);

-- Note text (storage.ContentStore), for a host that keeps it in the database.
CREATE TABLE content (
  brain_id text COLLATE "C" NOT NULL REFERENCES brains,
  path     text COLLATE "C" NOT NULL,        -- brain-relative, '/' separators
  text     text NOT NULL,                    -- exactly what was saved
  size     bigint NOT NULL,                  -- UTF-8 bytes
  mtime    bigint NOT NULL,                  -- Unix seconds
  hash     text NOT NULL,                    -- storage.contentHash(text)
  PRIMARY KEY (brain_id, path)
);

-- ---------------------------------------------------------------------------
-- Derived data (Stores.resetIndex deletes a brain's rows)

-- The fold cursor and half-lives, and the term index's analyzer. One row per
-- brain; applyFold locks it to check the cursor.
CREATE TABLE index_state (
  brain_id    text COLLATE "C" PRIMARY KEY REFERENCES brains,
  fold_cursor bigint NOT NULL DEFAULT 0,
  half_lives  text,                          -- storage.halfLivesToJson; NULL before the first fold
  analyzer    text                           -- storage.analyzerToJson
);

-- Meta that callers store (Stores.indexMeta): derived, deleted by a reset.
CREATE TABLE index_meta (
  brain_id text COLLATE "C" NOT NULL REFERENCES brains,
  key      text COLLATE "C" NOT NULL,
  value    text NOT NULL,
  PRIMARY KEY (brain_id, key)
);

CREATE TABLE notes (
  brain_id     text COLLATE "C" NOT NULL REFERENCES brains,
  path         text COLLATE "C" NOT NULL,
  title        text NOT NULL,
  content_hash text NOT NULL,
  mtime        bigint NOT NULL,
  role         text COLLATE "C" NOT NULL,    -- a folder role other than 'excluded'; not an enum
  date         text,                         -- YYYY-MM-DD for dated notes
  PRIMARY KEY (brain_id, path)
);
CREATE INDEX notes_role ON notes (brain_id, role, path);

CREATE TABLE links (
  brain_id text COLLATE "C" NOT NULL REFERENCES brains,
  source   text COLLATE "C" NOT NULL,        -- the linking note's path
  target   text COLLATE "C" NOT NULL,        -- resolved path, or dangling key
  dangling boolean NOT NULL,
  PRIMARY KEY (brain_id, source, target)
);
CREATE INDEX links_target ON links (brain_id, target, source);

-- One row per section (the preamble, then one per '##' heading). The id is
-- internal; the public id is '<path>#<idx>'.
CREATE TABLE sections (
  brain_id    text COLLATE "C" NOT NULL REFERENCES brains,
  id          bigint GENERATED ALWAYS AS IDENTITY,
  path        text COLLATE "C" NOT NULL,
  idx         integer NOT NULL,
  title       text NOT NULL,
  heading     text,                          -- NULL for the preamble
  body        text NOT NULL,
  start_line  integer NOT NULL,
  end_line    integer NOT NULL,
  title_len   integer NOT NULL,              -- field lengths in tokens, for BM25F
  heading_len integer NOT NULL,
  body_len    integer NOT NULL,
  PRIMARY KEY (brain_id, id),
  UNIQUE (brain_id, path, idx)
);

-- The term index: counts and positions, never scores.
CREATE TABLE postings (
  brain_id   text COLLATE "C" NOT NULL,
  term       text COLLATE "C" NOT NULL,
  section    bigint NOT NULL,
  title_tf   integer NOT NULL,
  heading_tf integer NOT NULL,
  body_tf    integer NOT NULL,
  positions  bytea NOT NULL,                 -- storage.encodePositions
  PRIMARY KEY (brain_id, term, section)
  -- No foreign key to sections: its per-row check slowed indexing a lot.
  -- Postings are deleted with their sections, in the same statement.
);
CREATE INDEX postings_section ON postings (brain_id, section);

-- TimeScore log scores per (item, kind, half-life), unweighted. No row: no
-- events. Never -Infinity.
CREATE TABLE scores (
  brain_id  text COLLATE "C" NOT NULL REFERENCES brains,
  item      text COLLATE "C" NOT NULL,
  kind      text COLLATE "C" NOT NULL,
  half_life text COLLATE "C" NOT NULL,
  log_score double precision NOT NULL CHECK (log_score > '-Infinity'::double precision),
  PRIMARY KEY (brain_id, item, kind, half_life)
);
`;

// The server's own tables (packages/server): which brains exist and who owns
// them, the git commit each brain's repository is at, every note version by
// mutation number, and the mutation number each log entry and change record
// took (PLAN.md section 7, "The mutation counter"). NULL `mutation` means the
// entry was not stored through the server's write path (pg-store's own tests,
// or a write that has not been numbered yet); the server numbers such entries
// on its next write to the brain.
const SERVER = `
ALTER TABLE events ADD COLUMN mutation bigint;
ALTER TABLE changes ADD COLUMN mutation bigint;
CREATE INDEX events_mutation ON events (brain_id, mutation);
CREATE INDEX changes_mutation ON changes (brain_id, mutation);

-- A brain the server hosts. Ownership lives here so real accounts can
-- replace the single-user token without changing the data.
CREATE TABLE server_brains (
  brain_id   text COLLATE "C" PRIMARY KEY REFERENCES brains,
  owner_id   text COLLATE "C" NOT NULL,
  config     text NOT NULL,                 -- the brain's config (JSON), without a client id
  git_head   text,                          -- the commit the repository is recorded at; NULL before the first
  created_at bigint NOT NULL                -- Unix seconds
);
CREATE INDEX server_brains_owner ON server_brains (owner_id, brain_id);

-- Every note version the server stored, by the mutation number it took. A
-- rename takes one number and two rows: the old path (hash NULL, renamed_to
-- set) and the new one.
CREATE TABLE note_versions (
  brain_id   text COLLATE "C" NOT NULL REFERENCES brains,
  mutation   bigint NOT NULL,
  path       text COLLATE "C" NOT NULL,
  hash       text,                          -- storage.contentHash of the text; NULL when the path was removed
  renamed_to text COLLATE "C",              -- set when the path was removed by a rename
  commit     text NOT NULL,                 -- the git commit that made this version
  PRIMARY KEY (brain_id, path, mutation)
);
CREATE INDEX note_versions_mutation ON note_versions (brain_id, mutation);
`;

// The burst rule (core storage/burst.ts) and dangling links' display form,
// both derived data. `burst_window` NULL means 0 (off), which is what every
// fold before this migration used, so stored scores stay valid; a server
// whose config sets a window rebuilds them on its next fold. Links stored
// before this have no display form and show their key until their note is
// indexed again.
const BURST_AND_DISPLAY = `
ALTER TABLE index_state ADD COLUMN burst_window double precision;  -- NULL: 0, off

-- The burst rule's state: the last counted event time per (item, kind).
CREATE TABLE burst_last (
  brain_id text COLLATE "C" NOT NULL REFERENCES brains,
  item     text COLLATE "C" NOT NULL,
  kind     text COLLATE "C" NOT NULL,
  time     bigint NOT NULL,                  -- Unix seconds
  PRIMARY KEY (brain_id, item, kind)
);

ALTER TABLE links ADD COLUMN display text;  -- a dangling link's text as written; otherwise NULL
`;

// A brain's public blog (PLAN.md section 8, "Publishing a blog"; served by
// packages/server/src/blog.ts): off until the owner turns it on, under a
// public slug unique across the server (never the brain id). Only settings
// live here: which posts are public is read from the brain's repository at
// its recorded commit, so there is nothing derived to keep in step.
const BLOG = `
CREATE TABLE server_blogs (
  brain_id    text COLLATE "C" PRIMARY KEY REFERENCES server_brains ON DELETE CASCADE,
  enabled     boolean NOT NULL DEFAULT false,
  slug        text COLLATE "C" UNIQUE,      -- NULL until chosen; required to enable
  title       text,                         -- required to enable
  description text,
  author      text,
  language    text NOT NULL DEFAULT 'en',
  updated_at  bigint NOT NULL,              -- Unix seconds
  CHECK (NOT enabled OR (slug IS NOT NULL AND title IS NOT NULL))
);
`;

// A brain's shared config is one synced thing (packages/server/src/config-sync.ts):
// it carries a revision, raised by one on every change, so copies can tell
// whether theirs is current and a change based on an old one is refused.
// Every existing brain starts at revision 1.
const CONFIG_REVISION = `
ALTER TABLE server_brains ADD COLUMN config_revision bigint NOT NULL DEFAULT 1;
`;

// Identity by permanent id (PLAN.md section 4, "Identity: permanent ids and
// names"; log format 2). SQL can change the schema but cannot convert data
// (that needs core's `convertV1`), so this migration:
//
// - marks every existing brain as log format 1 (`brains.log_format`; brains
//   created afterwards are format 2). `createPgStores` refuses a format 1
//   brain; `convertBrainV1` (./convert-v1.ts) converts one in place;
// - adds name entries to `events` (kind 'name', `item` = the named object's
//   id, the record's fields in their own columns) with their settlement:
//   `mutation` (already there: the server's number) and `reason`. State is
//   derived, never stored: rejected when `reason` is set, accepted when
//   `mutation` is, pending otherwise. So the server's stamping of new rows
//   (`mutation IS NULL`) accepts its own name entries;
// - keys change records' notes by id (`change_notes`, `conflict_of`);
// - adds the names-revision history (`name_revisions`, `brains.names_head`);
// - recreates every derived table keyed by note id, after deleting all
//   derived data (every brain's index rebuilds), keeping only what the
//   conversion still needs: dangling links' display form, in
//   `v1_dangling_names`;
// - moves the version 1 shapes of original data aside, to be converted brain
//   by brain: `content` (by path) becomes `content_v1`, `note_versions` (by
//   path, with `renamed_to`) becomes `note_versions_v1`, and `change_paths`
//   and `events.target` (rename records) stay. A converted brain has no rows
//   in any of them. A later migration can drop them once no format 1 brain
//   is left.
const IDENTITY = `
ALTER TABLE brains ADD COLUMN log_format integer NOT NULL DEFAULT 1;  -- existing brains: 1
ALTER TABLE brains ALTER COLUMN log_format SET DEFAULT 2;            -- new brains: 2
ALTER TABLE brains ADD CONSTRAINT brains_log_format CHECK (log_format IN (1, 2));
ALTER TABLE brains ADD COLUMN names_head bigint NOT NULL DEFAULT 0;   -- NameStore.head

-- Name entries in the log. For kind 'name': item is the record's id, and
-- these hold the rest of the record (storage.NameRecord). NULL otherwise.
ALTER TABLE events ADD COLUMN name_op     text COLLATE "C";  -- create, rename, move, retarget, delete, merge
ALTER TABLE events ADD COLUMN object      text COLLATE "C";  -- note, folder or link
ALTER TABLE events ADD COLUMN parent      text COLLATE "C";  -- a folder id; NULL when unplaced
ALTER TABLE events ADD COLUMN name        text;              -- NULL for a deleted folder or link, or a merge
ALTER TABLE events ADD COLUMN link_target text COLLATE "C";  -- a link's note
ALTER TABLE events ADD COLUMN merged_into text COLLATE "C";  -- a merge's surviving id
ALTER TABLE events ADD COLUMN reason      text COLLATE "C";  -- set when rejected (storage.RejectReason)
ALTER TABLE events ADD CONSTRAINT events_rejected_unnumbered
  CHECK (reason IS NULL OR (kind = 'name' AND mutation IS NULL));
ALTER TABLE events ADD CONSTRAINT events_name_fields
  CHECK ((kind = 'name') = (name_op IS NOT NULL AND object IS NOT NULL));
CREATE INDEX events_names ON events (brain_id, mutation, seq) WHERE kind = 'name';
CREATE INDEX events_item ON events (brain_id, item, seq);

-- Change records by note id.
ALTER TABLE changes ADD COLUMN conflict_of text COLLATE "C";  -- the original of a conflict copy
CREATE TABLE change_notes (
  brain_id   text COLLATE "C" NOT NULL,
  change_seq bigint NOT NULL,
  note       text COLLATE "C" NOT NULL,
  PRIMARY KEY (brain_id, change_seq, note),
  FOREIGN KEY (brain_id, change_seq) REFERENCES changes (brain_id, seq)
);
CREATE INDEX change_notes_note ON change_notes (brain_id, note, change_seq);

-- The names-revision history (storage.NameStore): original data, kept by
-- resetIndex. The head is brains.names_head. The server keeps its names
-- revision as the mutation number and never writes here.
CREATE TABLE name_revisions (
  brain_id text COLLATE "C" NOT NULL REFERENCES brains,
  revision bigint NOT NULL,
  parent   bigint NOT NULL,                    -- 0 or a smaller revision
  entry    text COLLATE "C" NOT NULL,          -- the log entry the record came from
  record   jsonb NOT NULL,                     -- storage.NameRecord
  PRIMARY KEY (brain_id, revision)
);

-- Text in stored form by note id (storage.NoteTextStore). The version 1
-- table, by path, waits for conversion.
ALTER TABLE content RENAME TO content_v1;
ALTER TABLE content_v1 RENAME CONSTRAINT content_pkey TO content_v1_pkey;
CREATE TABLE content (
  brain_id text COLLATE "C" NOT NULL REFERENCES brains,
  note     text COLLATE "C" NOT NULL,          -- a note id
  text     text NOT NULL,                      -- the stored form, exactly as saved
  size     bigint NOT NULL,                    -- UTF-8 bytes
  mtime    bigint NOT NULL,                    -- Unix seconds
  hash     text NOT NULL,                      -- storage.contentHash(text)
  PRIMARY KEY (brain_id, note)
);

-- The server's note versions by note id (packages/server). A rename is a
-- name entry, never a version: hash NULL means the note's text was deleted.
ALTER TABLE note_versions RENAME TO note_versions_v1;
ALTER TABLE note_versions_v1 RENAME CONSTRAINT note_versions_pkey TO note_versions_v1_pkey;
ALTER INDEX note_versions_mutation RENAME TO note_versions_v1_mutation;
CREATE TABLE note_versions (
  brain_id text COLLATE "C" NOT NULL REFERENCES brains,
  mutation bigint NOT NULL,
  note     text COLLATE "C" NOT NULL,          -- a note id
  hash     text,                               -- storage.contentHash of the stored form; NULL when deleted
  commit   text NOT NULL,                      -- the git commit that made this version
  PRIMARY KEY (brain_id, note, mutation)
);
CREATE INDEX note_versions_mutation ON note_versions (brain_id, mutation);

-- What the conversion needs from the old index: a dangling key's display form.
CREATE TABLE v1_dangling_names (
  brain_id text COLLATE "C" NOT NULL REFERENCES brains,
  key      text COLLATE "C" NOT NULL,
  display  text NOT NULL,
  PRIMARY KEY (brain_id, key)
);
INSERT INTO v1_dangling_names (brain_id, key, display)
SELECT DISTINCT ON (brain_id, target) brain_id, target, display
FROM links WHERE dangling AND display IS NOT NULL
ORDER BY brain_id, target, source;

-- Derived data: deleted for every brain, and keyed by note id from now on.
DROP TABLE postings;
DROP TABLE sections;
DROP TABLE links;
DROP TABLE notes;
DELETE FROM scores;
DELETE FROM burst_last;
DELETE FROM index_meta;
UPDATE index_state SET fold_cursor = 0, half_lives = NULL, burst_window = NULL;

CREATE TABLE notes (
  brain_id     text COLLATE "C" NOT NULL REFERENCES brains,
  id           text COLLATE "C" NOT NULL,      -- the note id
  path         text COLLATE "C" NOT NULL,      -- its path as the index pass last saw it
  title        text NOT NULL,
  content_hash text NOT NULL,
  mtime        bigint NOT NULL,
  role         text COLLATE "C" NOT NULL,      -- a folder role other than 'excluded'; not an enum
  date         text,                           -- YYYY-MM-DD for dated notes and dated posts
  PRIMARY KEY (brain_id, id)
);
CREATE INDEX notes_path ON notes (brain_id, path, id);
CREATE INDEX notes_role ON notes (brain_id, role, path, id);

CREATE TABLE links (
  brain_id text COLLATE "C" NOT NULL REFERENCES brains,
  source   text COLLATE "C" NOT NULL,          -- the linking note's id
  target   text COLLATE "C" NOT NULL,          -- the linked note's id
  dangling boolean NOT NULL,                   -- the target is unplaced
  PRIMARY KEY (brain_id, source, target)
);
CREATE INDEX links_target ON links (brain_id, target, source);

-- One row per section. The id is internal; the public id is '<note id>#<idx>'.
CREATE TABLE sections (
  brain_id    text COLLATE "C" NOT NULL REFERENCES brains,
  id          bigint GENERATED ALWAYS AS IDENTITY,
  note        text COLLATE "C" NOT NULL,
  idx         integer NOT NULL,
  title       text NOT NULL,
  heading     text,                            -- NULL for the preamble
  body        text NOT NULL,
  start_line  integer NOT NULL,
  end_line    integer NOT NULL,
  title_len   integer NOT NULL,                -- field lengths in tokens, for BM25F
  heading_len integer NOT NULL,
  body_len    integer NOT NULL,
  PRIMARY KEY (brain_id, id),
  UNIQUE (brain_id, note, idx)
);

-- The term index: counts and positions, never scores.
CREATE TABLE postings (
  brain_id   text COLLATE "C" NOT NULL,
  term       text COLLATE "C" NOT NULL,
  section    bigint NOT NULL,
  title_tf   integer NOT NULL,
  heading_tf integer NOT NULL,
  body_tf    integer NOT NULL,
  positions  bytea NOT NULL,                   -- storage.encodePositions
  PRIMARY KEY (brain_id, term, section)
  -- No foreign key to sections, as before: postings are deleted with their
  -- sections, in the same statement.
);
CREATE INDEX postings_section ON postings (brain_id, section);
-- scores and burst_last keep their shape: item is now a note id.
`;

// Accounts, sessions and clients (PLAN.md section 8, "Sign-in and client
// tokens"; packages/server/src/accounts.ts). Used only when the server runs
// in accounts mode; a single-user server leaves these tables empty.
//
// - Brains gain a name, unique per owner. `brain_id` stays the internal key
//   every row and the repository directory use. Brains that exist when this
//   runs keep their key, which is also their name, and their owner
//   ('owner', the single-user server's one owner: "no account"). A brain
//   created in accounts mode gets a server-generated key (`b_…`, which no
//   name can be) and its account as owner, so two accounts can each have a
//   brain of the same name and no directory is derivable from a name.
// - Secrets (session ids, client tokens, device codes, sign-in states) are
//   stored only as SHA-256 digests.
// - Every event, name entry, change record and note version the server
//   numbers records the authenticated client that sent it (`auth_client`;
//   NULL in single-user mode and for everything stored before).
// - `client_copies` binds an offline copy's own id (the `client` its
//   records name, used for its local sequence and conflict names) to the
//   one client that first used it in the account.
const ACCOUNTS = `
CREATE TABLE accounts (
  account_id   text COLLATE "C" PRIMARY KEY,      -- a_<26 base32>
  google_sub   text COLLATE "C" NOT NULL UNIQUE,  -- the OpenID Connect subject: the account's identity
  email        text NOT NULL,                     -- verified; as the issuer gave it at the last sign-in
  display_name text,
  created_at   bigint NOT NULL,                   -- Unix seconds
  signed_in_at bigint NOT NULL
);

CREATE TABLE clients (
  client_id      text COLLATE "C" PRIMARY KEY,    -- c_<26 base32>
  account_id     text COLLATE "C" NOT NULL REFERENCES accounts ON DELETE CASCADE,
  name           text NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('browser', 'token')),
  token_hash     bytea UNIQUE,                    -- SHA-256 of a token client's token; NULL before it is handed out
  created_at     bigint NOT NULL,
  approved_at    bigint NOT NULL,
  expires_at     bigint,                          -- token clients; NULL for browsers (their sessions end instead)
  last_used_at   bigint,
  last_used_from text,
  last_change_at bigint,
  last_change_brain text COLLATE "C",             -- brain key of the client's last change
  renamed_at     bigint,
  renewed_at     bigint,
  revoked_at     bigint
);
CREATE INDEX clients_account ON clients (account_id, created_at);

CREATE TABLE sessions (
  session_hash bytea PRIMARY KEY,                 -- SHA-256 of the cookie's value
  account_id   text COLLATE "C" NOT NULL REFERENCES accounts ON DELETE CASCADE,
  client_id    text COLLATE "C" NOT NULL REFERENCES clients ON DELETE CASCADE,
  created_at   bigint NOT NULL,
  last_used_at bigint NOT NULL
);
CREATE INDEX sessions_client ON sessions (client_id);

-- A sign-in in progress (state, nonce, PKCE verifier): single use, short-lived.
CREATE TABLE sign_ins (
  state_hash bytea PRIMARY KEY,
  nonce      text NOT NULL,
  verifier   text NOT NULL,
  return_to  text NOT NULL,
  created_at bigint NOT NULL
);

-- Device approval for \`somememos login\`.
CREATE TABLE device_codes (
  device_hash    bytea PRIMARY KEY,               -- SHA-256 of the device code the CLI polls with
  user_code      text COLLATE "C" NOT NULL UNIQUE, -- the short code the owner types
  machine        text NOT NULL,                   -- what the CLI says it is (unverified)
  requested_from text NOT NULL,                   -- the address the request came from
  created_at     bigint NOT NULL,
  expires_at     bigint NOT NULL,
  interval_s     integer NOT NULL,
  last_poll_at   bigint,
  status         text NOT NULL CHECK (status IN ('pending', 'approved', 'refused', 'delivered')),
  account_id     text COLLATE "C" REFERENCES accounts ON DELETE CASCADE, -- set when approved
  client_name    text,                            -- set when approved
  expires_days   integer,                         -- set when approved
  client_id      text COLLATE "C" REFERENCES clients ON DELETE CASCADE  -- set when the token is handed out
);

CREATE TABLE client_copies (
  owner_id   text COLLATE "C" NOT NULL,
  copy_id    text COLLATE "C" NOT NULL,
  client_id  text COLLATE "C" NOT NULL REFERENCES clients ON DELETE CASCADE,
  claimed_at bigint NOT NULL,
  PRIMARY KEY (owner_id, copy_id)
);

ALTER TABLE server_brains ADD COLUMN name text COLLATE "C";
UPDATE server_brains SET name = brain_id;
ALTER TABLE server_brains ALTER COLUMN name SET NOT NULL;
CREATE UNIQUE INDEX server_brains_owner_name ON server_brains (owner_id, name);
-- What the brain holds, measured after each write in accounts mode (NULL: not yet).
ALTER TABLE server_brains ADD COLUMN usage_notes bigint;
ALTER TABLE server_brains ADD COLUMN usage_names bigint;
ALTER TABLE server_brains ADD COLUMN usage_bytes bigint;

ALTER TABLE events ADD COLUMN auth_client text COLLATE "C";
ALTER TABLE changes ADD COLUMN auth_client text COLLATE "C";
ALTER TABLE note_versions ADD COLUMN auth_client text COLLATE "C";
CREATE INDEX changes_auth_client ON changes (brain_id, auth_client) WHERE auth_client IS NOT NULL;
`;

// From the security review of sign-in (docs/security-review-2026-11-29-sign-in.md).
// - The Clients API lists each client's copy ids (by client).
// - A copy id belongs to one account on the whole server: another account
//   naming it is refused. (Two accounts holding one id could only happen
//   before this; the earlier claim keeps it.)
// - What a brain holds gains its stored events (not name entries), for the
//   events limit per account (NULL: not yet measured).
const ACCOUNTS_REVIEW = `
ALTER TABLE server_brains ADD COLUMN usage_events bigint;
CREATE INDEX client_copies_client ON client_copies (client_id);
ALTER TABLE client_copies DROP CONSTRAINT client_copies_pkey;
DELETE FROM client_copies a USING client_copies b
  WHERE a.copy_id = b.copy_id AND (a.claimed_at, a.owner_id) > (b.claimed_at, b.owner_id);
ALTER TABLE client_copies ADD PRIMARY KEY (copy_id);
`;

/** Every migration, in order. Append only. */
export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'initial', sql: INITIAL },
  { version: 2, name: 'server', sql: SERVER },
  { version: 3, name: 'burst-and-display', sql: BURST_AND_DISPLAY },
  { version: 4, name: 'blog', sql: BLOG },
  { version: 5, name: 'config-revision', sql: CONFIG_REVISION },
  { version: 6, name: 'identity', sql: IDENTITY },
  { version: 7, name: 'accounts', sql: ACCOUNTS },
  { version: 8, name: 'accounts-review', sql: ACCOUNTS_REVIEW },
];

/** The derived tables of a brain, in an order safe to delete from. */
export const DERIVED_TABLES = [
  'postings',
  'sections',
  'links',
  'notes',
  'scores',
  'burst_last',
  'index_meta',
];

/** The tables holding a format 1 brain's data that `convertBrainV1` converts and empties. */
export const V1_TABLES = ['change_paths', 'content_v1', 'note_versions_v1', 'v1_dangling_names'];
