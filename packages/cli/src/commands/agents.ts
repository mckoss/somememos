// `somememos help agents`: the agent-facing guide (PLAN.md section 6, "Agents
// use the CLI"; IMPLEMENTATION.md task 4.3), short enough to paste into a
// brain's AGENTS.md. `somememos help setup`: using a brain on a server from a
// fresh machine or cloud session (IMPLEMENTATION.md tasks 4.1 and 4.5).

export const AGENTS_GUIDE = `## Working in a brain with somememos

A somememos brain is markdown notes plus a time-aware index of what has been
read, edited and linked. Use the CLI, not grep and cat. The flow is the same
whether the brain is a local folder or on a server (remote mode):

1. First, before anything else: \`somememos guide\`. It prints the owner's
   instructions for agents in full, and lists their preferences (one note
   per tool or topic) and skills, one line each. Follow the instructions;
   read a preference or skill with \`somememos read <path>\` when its line
   says it applies to your task.
2. Orient: \`somememos hot\` lists what is active now (also \`trending\`,
   \`neglected\`); \`somememos log\` shows what changed recently and why.
3. Search before you grep: \`somememos search <words>\` prints one note per
   line (path, heading, snippet). \`--mode all\` ranks by keywords only.
4. Read with \`somememos read <path>\`, never cat: it prints the note exactly
   and records the read. In remote mode it also places the note in the
   working folder at that path; edit that file.
5. Edit with your usual tools; new notes are new .md files. Write today's
   diary entry at the path \`somememos diary\` prints.
6. Commit with a reason: \`somememos commit -m "<op> <summary>"\` (op: ingest,
   update, session, query or lint). In remote mode, if someone changed a note
   meanwhile, commit saves theirs as <name>.server.md: merge it into your
   file, delete the .server.md, and commit again. Never write changelog files.
7. Rename, move, delete only with \`somememos mv\` / \`rm\` (notes or folders):
   links follow; a file renamed by other means is reported with what to run.

Every command reminds you of uncommitted edits; \`--json\` gives full records;
exit codes are 0 ok, 1 error, 2 bad usage. \`somememos help setup\` covers
remote mode; \`somememos help <command>\` explains any command.
`;

/** Placeholder for the bundle's download URL: there is no release yet. */
export const INSTALL_URL_PLACEHOLDER = '<SOMEMEMOS-RELEASE-URL>/somememos.mjs';

export const SETUP_GUIDE = `## Using a brain on a server (cloud sessions, new machines)

Install the one-file CLI (needs only Node 22.13 or later):

  mkdir -p ~/.local/bin && curl -fsSL ${INSTALL_URL_PLACEHOLDER} -o ~/.local/bin/somememos && chmod +x ~/.local/bin/somememos

(${INSTALL_URL_PLACEHOLDER} is a placeholder until there is a release; build
the file with \`npm run bundle -w @somememos/cli\`.)

How this machine gets access depends on the server:

- A server with sign-in (the hosted service): run

    somememos login https://brain.example.com

  It prints a short code and an address. The brain's owner opens the
  address while signed in, checks the code and this machine's name, names
  the client and approves; the token is then kept in this user's credentials
  file (~/.config/somememos/credentials.json, readable by this user only)
  and never printed. Every token expires (30, 90 or 365 days, as the owner
  chose): commands warn in its last 14 days, and the owner renews it on the
  Clients page. A client cannot renew itself. When a command says the token
  has expired or was revoked, run \`somememos login\` again and ask the owner
  to approve it. \`somememos status\` shows the account, this client's name
  and the expiry; \`somememos logout\` forgets the token here.
- A single-user server (self-hosted, no sign-in): set SOMEMEMOS_TOKEN to its
  access token (a secret: keep it in the session's secret store, never in a
  file in a repository). It is used before a login.

Remote mode with no files: set two environment variables (with a login, or
SOMEMEMOS_TOKEN), and every command is a request to the server.

  SOMEMEMOS_SERVER    the server's URL, e.g. https://brain.example.com
  SOMEMEMOS_BRAIN_ID  the brain's id on the server (main for your first
                      brain on a server with sign-in)

Notes you read go to the working folder, SOMEMEMOS_WORKDIR (default
~/somememos/<brain id>); edit them there and commit. Optionally:

  SOMEMEMOS_CLIENT_ID a readable id for this device or session, e.g.
                      cloud-agent (letters, digits, '.', '_', ':' or '-');
                      change records carry it. Default: an id derived from
                      this machine, user and working folder. Never put a
                      secret in it. On a server with sign-in, log and
                      history name changes by the client the owner approved.

Or make a folder a working folder once (the token comes from the login,
SOMEMEMOS_TOKEN, or --token-file outside the folder; the folder never holds
it):

  somememos connect https://brain.example.com <brain-id> ~/brain --name work-laptop
  cd ~/brain && somememos hot

For offline use (or local models), make a full copy and sync it:

  somememos clone https://brain.example.com <brain-id> ~/brain --name work-laptop
  somememos sync

--name gives the folder or copy its client id (1-40 letters, digits, '.',
'_' or '-'; default a random id), shown in history; give each device its own.

connect and clone remember the folder they set up on this machine. In a
folder they did not set up (one from a repository or an archive, or made by
somememos 0.8.0 or earlier) commands that contact a server refuse and name
the server the folder asks for; if it is yours, 'somememos trust' there
approves it once. An agent that sees that refusal should stop and ask the
owner rather than run 'somememos trust' itself.

The server must be https://: the CLI refuses to send the token over plain
http:// (anyone on the network could read it), except to this machine
(localhost, 127.0.0.1, [::1]). On a network you trust, pass --allow-insecure
to connect, clone or sync, or set SOMEMEMOS_ALLOW_INSECURE=1 (needed for
every command of a working folder or environment-only mode on such a server).

Then, at the start of every session, run \`somememos guide\` first: it
prints the owner's instructions for agents and lists their preferences and
skills. After that, follow \`somememos help agents\`.
`;
