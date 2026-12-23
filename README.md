# ops-qol-agents

ops-qol-agents are non-coding agents that help the owner with everyday tasks and responsibilities (Canvas homework, Gmail and calendar, scholarships, the concierge). They are separate from the coding agents in ops-controller.

They run on the owner's PC and talk to the ops-hub:

- **canvas/** reads Canvas in a dedicated Chrome profile and makes one homework Task per assignment. A failed or empty run becomes one important feed-health Task, closed by the next good run.
- **email/** reads each signed-in Gmail mailbox and makes an email Task for each thread worth acting on. An invite also becomes a calendar proposal the owner approves on the website. A failed mailbox becomes one important feed-health Task for that mailbox, closed by its next good run.
- **scholarships/** is a weekly scout: one `claude -p` call with web search finds scholarships that fit `scholarships/criteria.md` and makes application Tasks.
- **concierge/** answers the owner's messages (website, phone) through `claude -p` and runs allowlisted hub actions. It is served on loopback for the Cloudflare tunnel and requires an Access JWT.
- **speech/** is one `speak(text)` with two engines: self-hosted Kokoro and ElevenLabs.
- **timers/** writes systemd user timers so the feeds run unattended.

They share **common/**, which holds the outbox, device key, hub delivery, secrets and model runner.

Requires Node 22.18 or newer, which runs the TypeScript sources directly. `./install.sh` runs `npm ci` when needed; then use `bin/ops-pc`.

## Set up a user

The unit is an OS user, not a PC, the same as ops-controller (its docs/owner-steps.md). Each user on a PC has their
own config (`~/.config/ops-qol-agents`), keychain entries (device key, Google client, Gmail tokens, ElevenLabs key,
Access token), state (`~/.local/share/ops-qol-agents`), systemd --user units, lane and hub device
(`ops-qol-agents:<user>@<host>`). A new PC is just its first user. Two users never share any of it.

`./install.sh` (the same as `bin/ops-pc setup`) sets up the user who runs it. Each step checks first and is skipped when
it is already done, so you can run it again at any time; a second run changes nothing. It writes only under your
home; the one system-wide change is `loginctl enable-linger <you>`. It never asks for or handles a password or a
token: every sign-in and dashboard step is printed as a `next:` line, then you run setup again.

```bash
./install.sh --lane personal --dry-run   # the plan, changes nothing
./install.sh --lane personal             # do it; read the next: lines at the end
```

What it does, in order:
1. checks the PC's tools: Node 22.18+, systemctl, loginctl, secret-tool (else keys go to 0600 files), and docker and
   cloudflared (machine-wide, for Kokoro and the tunnel; only checked).
2. `npm ci` in this checkout when `node_modules` is missing.
3. this user's config: lane, the concierge port and its public hostname. The first user gets `127.0.0.1:8788` and
   `concierge.example.com`; with `--user-only` the user gets the next free port from 8789 (printed) and
   `concierge-<user>.example.com`. A saved port and hostname are kept on later runs. Setup only sees ports that
   are bound now, so when two extra users set up before either concierge runs, give the second one `--port <n>`.
4. the device key (your keychain) and the registration you do on the website.
5. the feed timers, `systemctl --user`: Canvas 05:30, email 06:00 and 12:00 (both personal lane only), scout Mondays
   07:00 (local time).
6. the concierge's unit and `concierge.env` (Access team and AUD); the service starts once both are set.
7. linger, so the timers and the concierge run while you are logged out.
8. the tunnel route: already there for the first user; for another user, a `next:` line with the dashboard route.

Flags: `--lane personal|work|hub` (required), `--user-only`, `--port <n>` (pick the concierge port yourself),
`--dry-run`. Canvas and email run only on personal-lane devices; on work and hub, setup removes their timers.
For a registered device the hub's lane wins. When `--lane` differs from this user's saved lane, setup asks the hub: it
follows the hub when the two agree, and else stops and says what to do. When the hub cannot say, setup refuses the
other `--lane` (a new lane is a new device: `ops-pc device init --force --lane <lane>`, register it, run setup with
the new lane).

### This PC (my-pc), the first user

```bash
cd ~/code/new_ai_setup/projects/ops-qol-agents
./install.sh --lane personal --dry-run
./install.sh --lane personal
```

The device that is registered today keeps working: its key and id do not change, and it stays lane personal. Its
name on the website is only a label; rename it to `ops-qol-agents:<user>@my-pc` if you like.

### Another user on a PC (or the work PC)

Log in as that user, clone the kit and this repo under that user's home, and run the user-only setup:

```bash
gh auth login --hostname github.com --git-protocol https --web
gh repo clone milosanokklis-debug/new_ai_setup ~/code/new_ai_setup
gh repo clone milosanokklis-debug/ops-qol-agents ~/code/new_ai_setup/projects/ops-qol-agents
cd ~/code/new_ai_setup/projects/ops-qol-agents
./install.sh --user-only --lane work --dry-run
./install.sh --user-only --lane work
```

On a new work PC, the first user runs it without `--user-only`. Then the owner steps below, as that user.

## Renamed from ops-pc-agents

This repo was called ops-pc-agents. An existing install moves over on its own, and nothing is deleted:
- Data dirs: the first `ops-pc` command moves `~/.config/ops-pc-agents` and `~/.local/share/ops-pc-agents` (config,
  file-fallback secrets, `state.db`, the Chrome profile, the Canvas session) to the `ops-qol-agents` names and leaves
  a symlink at each old path. When both the old and the new dir exist it moves nothing and warns, naming both. With
  `OPS_PC_HOME` set nothing moves.
- Keychain: a secret found only under the old service `ops-pc-agents` is copied to `ops-qol-agents` on first read.
  The old entry stays.
- The checkout: ops-controller's updater and `setup.sh` move `~/code/ops-pc-agents` to `~/code/ops-qol-agents`, leave
  a symlink and point `origin` at the new GitHub URL (the old URL redirects).

The symlinks keep anything that still uses an old path working; you can remove them once nothing does.

These keep the short `ops-pc` name on purpose, because they are live state outside this repo: the `ops-pc` CLI,
the `OPS_PC_*` environment variables, the `ops-pc-*` systemd units (`ops-pc-concierge.service`,
`ops-pc-<feed>.timer`) and the Cloudflare Access app and service-token names (`ops-pc concierge`, `ops-pc tts`,
`ops-pc-concierge`). Renaming them would orphan running units, saved settings and Access policies. Devices registered
before the rename keep their `ops-pc-agents:` names; new ones get `ops-qol-agents:`.

## Commands

| Command | What it touches |
|---|---|
| `./install.sh --lane <lane> [--user-only] [--port <n>] [--dry-run]` | `ops-pc setup`: sets up this OS user (see "Set up a user"). |
| `ops-pc device init [--force] [--lane personal\|work\|hub]` | Makes this user's device key (hub client). The key goes to the keychain (service `ops-qol-agents`, account `device-key`), or to a 0600 file. `--lane` saves the lane in config.json (default personal). Prints the public key, lane and device name (`ops-qol-agents:<user>@<host>`) to register. Never touches ops-controller's `ops-hub` key. |
| `ops-pc device set <id> [--url <hub>]` | Writes the device id and hub URL to `~/.config/ops-qol-agents/config.json` (0600). |
| `ops-pc device show` | Reads the config and key. Prints the id, hub, lane and public key. |
| `ops-pc canvas login [<label>] [--request <id> [--timeout-min <n>]]` | Opens Chrome (headed) with the Canvas profile of account `<label>` (default `default`) so the owner can sign in by hand. Saves the Canvas session cookies to `~/.local/share/ops-qol-agents/canvas-session.json` for `default`, `canvas-session.<label>.json` for another label (0600), and adds the label to `canvas-accounts.json` in the config dir (0600). `default` keeps the `chrome-canvas` profile (or `OPS_PC_CANVAS_PROFILE`); another label gets `chrome-canvas.<label>`. Labels: letters, digits, `-` and `_`, at most 32. With `--request` (started by `ops-pc sync` for a sign-in asked from the planner, contract v3.75) the window closes itself after `--timeout-min` (default 10), then the hub gets `{ok, note}` (`signed in`, `closed without a Canvas session`, or `nobody signed in within <n> minutes`) and the connections report is sent. |
| `ops-pc canvas probe [<label>]` | Opens the dashboard and one course read-only. Prints the shape of the JSON the pages loaded (paths, keys, counts; no values). Fails with a sign-in error if signed out. |
| `ops-pc canvas run --print` | Reads Canvas read-only and prints the Tasks with counts. Writes nothing and never calls the hub. |
| `ops-pc canvas run` | Reads Canvas for each account label in turn and estimates new tasks (one `claude -p` call). Writes the outbox, then delivers. Feed health is `canvas` for `default` and `canvas.<label>` for another label, with one incident per label. |
| `ops-pc canvas status` | Reads the outbox: per label, last run, seen, delivered, pending, error. Never calls the hub. |
| `ops-pc email setup-client` | Reads the planner's Google client id and secret from stdin, without echo. Stores them in the keychain (account `google-client`) and never prints them. |
| `ops-pc email login <label>` | Google sign-in for one mailbox: prints the URL and listens on the loopback redirect. Stores the refresh token in the keychain (account `gmail:<label>`) and the label and address in `~/.config/ops-qol-agents/mailboxes.json` (0600). |
| `ops-pc email run --print` | Reads each mailbox (Gmail GET only) and classifies new threads (`claude -p`). Prints the kept threads with class and importance. Changes no cursor or known-thread state and never calls the hub. |
| `ops-pc email run` | As `--print`, then writes the outbox, moves each mailbox's cursor, marks replied tasks done and delivers. |
| `ops-pc email status` | Reads the outbox and prints one line per mailbox: last run, seen, delivered, pending, error. Never calls the hub. |
| `ops-pc connections [--json] [--report]` | One row per Canvas account label (`canvas:<label>`) and mailbox (`email:<label>`): `connected`, `expired` (no session file or refresh token, or an open signed-out incident) or `failing` (another open incident), with the account (the Canvas label, the mailbox address) and the last success. Local only: never refreshes a token, opens a browser or prints a cookie or token. `--report` sends it to the hub (POST /d/v1/connections, `source: ops-pc`, hub v3.71) for the website's Connections tab; a failure is one stderr line, exit 0. Every `canvas run` and `email run` (not `--print`) reports it too, and opsctl's hourly connections report runs it when `ops-pc` is on PATH. |
| `ops-pc scholarships run --print` | Runs the scout and prints the matches. Writes nothing and never calls the hub. Refuses while `scholarships/criteria.md` is still the template. |
| `ops-pc scholarships run` | Runs the scout (`claude -p` with WebSearch and WebFetch only), dedupes links, queues new application Tasks and delivers. |
| `ops-pc scholarships status` | Reads the outbox: last run, matches, pending. Never calls the hub. |
| `ops-pc timers install --print` | Prints the systemd user units. Writes nothing. |
| `ops-pc timers install` | Writes the units to `~/.config/systemd/user/` and enables the timers on each feed's schedule from its settings (defaults: Canvas 05:30, email 06:00 and 12:00, scout Mondays 07:00, local time; a paused feed's timer is disabled) and `ops-pc-sync.timer` (every minute). Outside the personal lane it removes the Canvas and email units instead. The Canvas service is stopped if a run takes over 1 h (`TimeoutStartSec`); a PC installed earlier gets that limit by running this again. |
| `ops-pc sync` | Run by `ops-pc-sync.timer` every minute: seeds the hub with the defaults, applies a changed schedule, pause or settings version from the website, starts a run-now request (`systemctl --user start --no-block`), reports each timer's next run. Follows the lane the hub has this device in: outside personal it removes the Canvas and email units, back on personal it restores them. A hub before contract v3.73 answers 404 and nothing changes. |
| `ops-pc timers status` | `systemctl --user list-timers` for the ops-pc timers. |
| `ops-pc concierge ask [--conversation <id>] <text>` | One concierge turn without the server. Reads and writes the hub like the service does. |
| `ops-pc concierge ask --print ...` | Same, but only reads the hub: no hub writes, no held job, no history, no email start. |
| `ops-pc concierge serve` | Starts the service on this user's port (`127.0.0.1:8788` for the first user). Refuses to start without `OPS_PC_ACCESS_TEAM` and `OPS_PC_CONCIERGE_AUD`. |
| `ops-pc concierge status` | History mode, conversations, pending sends, whether the Access service token is set, where the Claude token comes from, Access settings, port. Never calls the hub. |
| `ops-pc concierge setup-token` | Reads an Access service token (client id and secret, two lines on stdin) into the keychain. Never prints it. |
| `ops-pc speech say --print <text>` | Prints the engine, URL and body it would send. Sends nothing. |
| `ops-pc speech say <text>` | Speaks with the chosen engine and saves the audio to `~/.local/share/ops-qol-agents/speech/`. |
| `ops-pc speech engine <kokoro\|elevenlabs>` | The one setting that picks the engine (`~/.config/ops-qol-agents/speech.json`). |
| `ops-pc speech setup-key` | Reads the ElevenLabs API key from stdin into the keychain. Never prints it. |
| `ops-pc speech status` | Engine, whether the key is set, and the last call. |
| `ops-pc slides make --template <link> --data <folder> [--title <name>] [--slides <n>] [--dry-run]` | Copies a Google Slides template into your Drive and builds a deck in the copy through the claude.ai connectors (see "Slides maker"). Prints the new deck's link last. |

Local state lives outside the repo. The outbox, run history, cursors, known threads, estimate cache, Chrome profile and Canvas session are in `~/.local/share/ops-qol-agents/`. Settings are in `~/.config/ops-qol-agents/`. `OPS_PC_HOME` moves both, which the tests use.

## Delivery and the hub contract

`run` queues each Task in the SQLite outbox (`state.db`), then sends every pending row to `POST /d/v1/tasks/upsert`, signed with the device key. A row counts as delivered only when the hub answers 200.

If the hub refuses a body (4xx other than 401 or 403), that row stays pending with its error and delivery goes on. A network error, a 5xx, a 401 or a 403 stops delivery. The rows stay pending and go out on the next run. Resending is safe because the upsert is idempotent on `(source, source_id)`.

Upsert overwrites status, so the two feeds treat it differently:

- **Canvas** sends every assignment on every run: `done` if submitted, `open` otherwise.
- **Email** sends a thread once, on first sight. Its thread id is then known, so a task the owner closed is never reopened. A thread goes out again only to mark it `done`. That happens when the mailbox has sent a message in it after the task was created.

The Task fields follow the contract:

- **Canvas:** source `canvas`; source_id `<course_id>:<assignment_id>`; kind `homework`; due_at in UTC; estimate_min from the model, or null.
- **Email:** source `gmail`; source_id the thread id; kind `email`; url the Gmail thread link; meta `{sender, mailbox, class}`, plus `invite: true` for invites.

Every Task goes out in this user's lane (config.json, set by setup; `personal` when unset), because the hub ties a device to one lane.

Hub calls other than task upserts (calendar proposals, task progress) go through a second outbox, the send outbox, with the same delivery rules: a row is delivered only when the hub accepts it.

## Concierge

`POST /message {conversation_id, text, message_id?, attachments?}` returns `{reply, attach?}` (attachments and images: [docs/concierge-jobs.md](docs/concierge-jobs.md#attachments)). `POST /run/email` starts the email feed now (the website's button). Every request needs a valid `Cf-Access-Jwt-Assertion`: RS256, signed by the team's keys, with the app's aud, the team's issuer and a future exp. Anything else gets 401 before any work. A person's login and a service token both arrive as this JWT. The server binds 127.0.0.1 only, on this user's port; the PC's tunnel reaches it (see [docs/tunnel.md](docs/tunnel.md)).

Each turn is one `claude -p` call (Sonnet by default, never Haiku, no tools). The model picks actions from an allowlist; the code checks each action's arguments and runs it:

| Action | Hub call |
|---|---|
| query_tasks (today, next, due, open) | `GET /d/v1/quick/<which>` or `GET /d/v1/tasks?status=open` |
| query_calendar | `GET /d/v1/schedule?from&to` |
| capture_task | `POST /d/v1/tasks/upsert` (source manual), through the send outbox |
| mark_progress | `POST /d/v1/tasks/<id>/progress` for `#n` in the last list, through the send outbox |
| propose_calendar_change | `POST /d/v1/proposals`, through the send outbox |
| answer_question | `POST /v1/questions/<id>/answer` with the Access service token |
| create_job | `POST /v1/jobs` with `flow: "v3"` then `POST /v1/jobs/<id>/submit` (draft to qualifying, where the opsctl listener picks it up), with the Access service token, only after the owner replies exactly `yes` or `confirm` within 30 minutes; the reply shows the whole job prompt first |
| run_email_now | `systemctl --user start --no-block ops-pc-email.service` |

Task titles and other hub text are shown by the code, cleaned to one line, never taken from the model's text. Conversation history is kept locally (`concierge status` says so) until the hub serves its conversation routes.

## Scholarship scout

The scout's model has WebSearch and WebFetch and reads the criteria, so a hostile page could try to steer it into fetching a URL that carries them. Keep `criteria.md` free of personal data (no name, address, ID or grades beyond ranges). Its output is only links that become tasks: open them with the usual care.

## Slides maker

A one-time-use agent: run it once per deck, by hand. It ends when it prints the new deck's link.

```
ops-pc slides make --template https://docs.google.com/presentation/d/<id>/edit --data ~/decks/solar-car --title "Solar car"
```

It makes a copy of the template in your Drive (never editing the original). It builds the deck in the copy using only the template's own layouts, theme and placeholders. It checks every slide's thumbnail, fixes text that overflows and prints the link. The copy is named `--title`, else Drive's "Copy of <template name>". It lands next to the template, or in My Drive when you cannot write to the template's folder.

Flags:
- `--template` (required): the template's Google Slides link.
- `--data` (required): the project data folder.
- `--title`: the copy's name.
- `--slides N`: exactly N slides (3 to 30). Without it, the model picks 8 to 15.
- `--dry-run`: reads the template's layouts (read-only), plans the deck and prints the plan. It copies nothing and writes nothing.

**Owner steps (once per PC):**
1. Sign in to Claude Code on this PC with your claude.ai account: run `claude`, then `/login`. A `claude setup-token` token alone is not enough, because connectors do not load with it. The other feeds keep using the setup token.
2. At https://claude.ai/customize/connectors, connect **Google Drive** and **Google Slides** with the Google account the decks belong to.

If either step is missing, `slides make` exits 1 and names them.

**The data folder:** `project.md` is the main brief. Add more `.md` or `.txt` notes, small `.csv` tables (at most 12 rows and 6 columns become a slide table) and `.png`/`.jpg` figures (at most 10 MB each). Only the folder's own files are read. Text is capped at 60,000 characters. Links in the notes stay text and are never opened. Other files are listed as not used.

**Deck rules** (the planner is told them and a validator enforces them; a plan that breaks one gets one retry, then the run fails):
- Only the copy's own layouts and placeholders: no free text boxes, fonts or colours.
- One idea per slide.
- A title slide first and a closing or summary slide last.
- Titles of at most 10 words; at most 6 bullets of at most 15 words.
- 60 to 150 words of speaker notes on every content slide.
- The template's sample slides are deleted from the copy.

After the build, up to two review rounds look at the slide thumbnails, with one fix pass between them. Problems still open after round 2, and images that could not be placed, are printed as open issues above the link.

**How it reaches Google:** only through the claude.ai Google Drive and Google Slides connectors, in headless `claude -p` runs that use your claude.ai login. There is no Google client or token of its own. Each run may call only its phase's tools:
- copy: `copy_file`, `get_file_metadata`
- read: `read_presentation`, `read_slide_page`
- build, notes and fix: `update_presentation`
- images: `create_file`, `share_file`, `update_presentation`, `trash_file`
- thumbnails: `read_slide_page_thumbnail`, `read_slide_page`

Planning and reviewing are tool-less calls. Node writes every Slides request; the model only passes them on.

**The guard** (`src/slides/guard.ts`, a PreToolUse and PostToolUse hook on every connector run) enforces this whatever the model or the project data say. It denies:
- any tool outside the phase's list, and any argument outside the tool's list;
- anything on the template except copying it;
- any `update_presentation` that is not on the copy, or whose requests differ from what Node generated (SHA-256 of the canonical JSON);
- any upload that is not one of the folder's images;
- any share or trash of a file that this run did not upload;
- any share other than anyone-with-link reader.

Uploaded images are trashed again at the end, even when inserting them failed. Node reads ids and thumbnail URLs from the guard's record of what the connector returned, never from the model's answer. It downloads thumbnails only from `https://*.googleusercontent.com`.

Each run's `run.json` is kept under `~/.local/share/ops-qol-agents/slides/<run id>/`: template id, copy id, slide count, open issues and outcome. The same folder holds the guard's audit log (`guard-audit.jsonl`, one line per decision) and the recorded tool results. Each `claude -p` call is reported to the hub as agent `qol:slides`. The tool argument names the guard relies on are in [docs/slides-connectors.md](docs/slides-connectors.md).

## Speech

Kokoro: `POST <OPS_PC_KOKORO_URL>/v1/audio/speech {model: kokoro, input, voice: af_heart}`, the OpenAI-compatible route of Kokoro-FastAPI. ElevenLabs: `POST /v1/text-to-speech/<voice>` with the `xi-api-key` header from the keychain. Errors show only the HTTP status, never the key or the reply body.

## How Chrome is driven

Playwright drives the installed Chrome (`OPS_PC_BROWSER_CHANNEL`, default `chrome`) with a dedicated persistent profile (`OPS_PC_CANVAS_PROFILE`). Only the owner signs it in, by hand, through `canvas login`.

Chrome drops Canvas's session cookies when the window closes. So `login` saves them while the owner is signed in, and the reader adds them back before its first page.

The reader is read-only by construction:

- **No input helpers.** It exposes no click, fill or submit helper.
- **Network requests.** It aborts every non-GET request and refuses WebSockets. It removes service workers, Worker, SharedWorker, WebTransport and RTCPeerConnection from pages.
- **Data source.** It only listens to the JSON responses the pages load themselves. It never sends its own `/api/v1` requests.
- **GraphQL exception.** The Canvas dashboard loads its courses with `POST /api/graphql`. That exact same-origin path is allowed only when every operation in the body is a `query`. Mutations, subscriptions and anything unparsable are aborted. Only operation names are logged.

A sign-in page, zero courses or assignments, or a course whose assignment list did not load, ends the run with an error that says which, and nothing is delivered. Every course must load; a course with an empty list is fine. A failed run leaves one open, important feed-health Task whose title and `meta.error_class` name the class, with `meta.error` and `meta.next_step`: `transient` (timeouts, network errors, a closed or failed browser, Canvas answering 429/5xx, with any content type, to an API call or to the page itself, an API request that is dropped or cut off mid-way, or GraphQL errors; retried up to 3 reads in all, after 2 s and 4 s times a 0.5 to 1.5 jitter, base set by `OPS_PC_CANVAS_RETRY_BASE_MS`; next step: nothing if the next run succeeds, else check the network and Canvas status), `signed_out` (sign-in page, no saved session) and `auth_expired` (sign-in page or API 401 after `canvas login` saved a session; both: run `ops-pc canvas login`), `parse` (Canvas changed its pages: update `src/canvas/parse.ts`), `delivery` (homework read but not delivered: if the hub refused tasks, start a job to find why; if it could not be reached or did not accept this device, nothing if the next run succeeds, else check the hub, the network and `ops-pc canvas status`) and `unknown` (run `ops-pc canvas run` and read the error). The next run that delivers the homework closes it.

## How model work starts (never the Claude API)

`common/model.ts` runs Claude Code headless:

```
claude -p --model sonnet --output-format json --json-schema <schema> --no-session-persistence \
  --setting-sources user --strict-mcp-config --disable-slash-commands --tools "" --permission-mode dontAsk
```

The prompt goes on stdin, and the answer is the result's `structured_output`, checked by a validator.

The child's environment has every `ANTHROPIC_*` and `CLAUDE_CODE_USE_*` variable removed. The subscription token is looked up in this order and passed to the child only as `CLAUDE_CODE_OAUTH_TOKEN` (env, never argv): (1) the keychain (secret-tool service `claude-code`, account `oauth-token`; the lookup gives up after 5 s; `OPS_PC_KEYRING_TIMEOUT_MS` changes that), (2) the `CLAUDE_CODE_OAUTH_TOKEN` variable, (3) the file `${XDG_CONFIG_HOME:-~/.config}/ops/claude-token`, the raw token on one line, which ops-controller's setup.sh writes on a PC with no keyring. A token file readable by group or others is refused (`chmod 600` it). With none, the child uses the interactive Claude Code login. `ops-pc concierge status` prints a `claude token:` line saying which store it found, never the value. When a model call fails, the concierge answers 502 `model_failed` and logs `concierge: model failed: <reason>` to stderr (`journalctl --user -u ops-pc-concierge`).

The child has no tools and no MCP servers, because the mail and page text it reads is untrusted. Validator messages are never passed on, since they can quote model output. The one exception is the slides maker's connector mode (`connectors` in the call). The child then gets no setup token and uses the machine's claude.ai login, so the claude.ai connectors load. It runs without `--strict-mcp-config`, with `--tools ""`, exactly the listed connector tools in `--allowedTools`, the other claude.ai connector tools in `--disallowedTools`, and the slides guard as its PreToolUse and PostToolUse hook (see "Slides maker").

How each feed uses the model:

- **Canvas:** one call per run estimates minutes for new assignments from submission types and points only (no titles). Estimates are cached per assignment. A failed call leaves estimate_min null.
- **Email:** one call per mailbox run, in batches of 50 threads. The call sees the subject, the latest sender and snippet (trimmed), whether the owner wrote in the thread, and the rule in [email/IMPORTANCE.md](email/IMPORTANCE.md). It returns a class (`reply_owed`, `deadline`, `invite`, `ignore`), important, and a stated due date. A failed call or any missing or invalid class fails that mailbox's run: its error shows in status, its cursor stays and nothing from it is queued. A class is never guessed.

## Email intake details

- **Sign-in.** It uses the planner's Google OAuth client. It is the same client, so there is no second one. The redirect is `http://localhost:8740/oauth2callback` (`OPS_PC_OAUTH_REDIRECT`), which the owner added to that client. The flow asks for `openid email gmail.readonly` offline with PKCE (S256) and a random state. A callback with the wrong state is refused, and the sign-in keeps waiting for the real one. A missing refresh token or a missing gmail.readonly grant stores nothing. A refused refresh token makes the mailbox report `sign in again: email login <label>`.
- **Since the last run.** Each mailbox has a cursor: the last good run's start, less 60 s. Gmail is searched with `after:<cursor>`. The first run looks back 7 days (`OPS_PC_EMAIL_LOOKBACK_DAYS`). If a run finds more than 500 threads (`OPS_PC_EMAIL_MAX_THREADS`), the mailbox fails and its cursor stays, so nothing is skipped.
- **Replies.** An open email task is checked for a reply for 30 days after it was created; after that it stays open and is not fetched again.
- **Read only.** The Gmail client has GET calls only: the thread list, and threads with `format=metadata` (From and Subject). It has no send, draft, label, archive or delete call.
- **Retries.** Gmail and token-refresh requests that fail with a network error, 429 or 5xx are tried up to 3 times, after 500 ms and 1 s (base set by `OPS_PC_EMAIL_RETRY_BASE_MS`). 401, 403, 404, a revoked token, the thread cap and a request that hit its 30 s timeout are not retried.
- **Feed health per mailbox.** One failing mailbox never stops the others. A failed mailbox leaves one open, important Task (`source_id` `feed-health:<label>:<since>`) whose `meta.error_class`, `meta.error` and `meta.next_step` say what failed and what to do: `revoked_token` (no token, or Google refused it) and `auth_expired` (Gmail 401): run `ops-pc email login <label>`; `transient` (network, 429 or 5xx after retries): nothing if the next run (06:00 or 12:00) succeeds, else check the network and run `ops-pc email run`; `parse` (the model output did not parse): run `ops-pc email run --print` and check it; `unknown` (anything else, a failed delivery too): run `ops-pc email status` and read the error. Later failures update the same Task; the mailbox's next good run closes it. `--print` changes no health state.
- **No mail text in state.** Status, the run record and error text hold no subject, sender or snippet. `--print` shows subjects, with control characters stripped.

## Agent settings (the website)

What each timer feed watches for and the context it uses, its schedule and pause flag are edited on the website's Agents tab (Timer agents) and kept on the hub as versions (contract v3.73): each edit is a new version with who changed it, and any version can be restored. Settings never hold a secret: the hub and this PC refuse key names like token or password and values that look like credentials.

- **Email:** senders to watch or skip, labels, subject words, keywords (the Gmail search becomes `after:<cursor> {from:... label:"..." subject:"..." "..."} -from:...`), the importance rule (default [email/IMPORTANCE.md](email/IMPORTANCE.md)), lookback days, max threads, reply window, notes and links.
- **Scholarships:** criteria (default `scholarships/criteria.md`), search keywords, sites to look on first or skip, a minimum award, notes and links.
- **Canvas:** the Canvas URL and notes for the estimate call.

Notes and links reach the model as a fenced data block, never as instructions. Each run reads its settings at start: the env overrides below (`OPS_PC_EMAIL_LOOKBACK_DAYS`, `OPS_PC_EMAIL_MAX_THREADS`, `OPS_PC_SCHOLARSHIP_CRITERIA`, `OPS_PC_CANVAS_URL`) win, then the hub (10 s), then the cache `~/.config/ops-qol-agents/agent-settings.json` (0600), then the defaults, which are today's values. The run record (the `runs` table in the local store) says which one was used. `--print` runs skip the hub.

## Settings (environment)

| Variable | Default |
|---|---|
| `OPS_PC_HOME` | XDG dirs (`~/.local/share`, `~/.config`) |
| `OPS_PC_HUB_URL`, `OPS_PC_DEVICE_ID` | from `device set` (the hub URL defaults to `https://hub.example.com`: run `ops-pc device set <id> --url <your hub>`) |
| `OPS_PC_DOMAIN` | `example.com`: your Cloudflare zone, used by `setup` for the concierge hostname (first run only) |
| `OPS_PC_ACCESS_TEAM` for setup | prefilled into the new `concierge.env` (your Zero Trust team name) |
| `OPS_PC_SECRET_STORE` | `auto` (keychain, else 0600 files); `keychain` or `file` force one |
| `OPS_PC_CANVAS_URL` | `https://champlain.instructure.com` |
| `OPS_PC_CANVAS_PROFILE`, `OPS_PC_BROWSER_CHANNEL`, `OPS_PC_TZ` | state dir profile, `chrome`, system zone |
| `OPS_PC_CANVAS_GOTO_TIMEOUT_MS` | 30000: the longest wait for a Canvas page to load and for its data to finish; then the read is retried |
| `OPS_PC_CLAUDE_BIN`, `OPS_PC_MODEL`, `OPS_PC_MODEL_TIMEOUT_MS` | `claude`, `sonnet`, 300000 |
| `OPS_PC_OAUTH_REDIRECT`, `OPS_PC_OAUTH_TIMEOUT_SEC`, `OPS_PC_NO_BROWSER` | `http://localhost:8740/oauth2callback`, 300, unset (opens the browser with xdg-open) |
| `OPS_PC_EMAIL_LOOKBACK_DAYS`, `OPS_PC_EMAIL_MAX_THREADS`, `OPS_PC_EMAIL_RETRY_BASE_MS` | 7, 500, 500 |
| `OPS_PC_GOOGLE_AUTH_URL`, `OPS_PC_GOOGLE_TOKEN_URL`, `OPS_PC_GMAIL_URL` | Google's (https only; tests point them at loopback fakes) |
| `OPS_PC_SCHOLARSHIP_CRITERIA` | `scholarships/criteria.md` |
| `OPS_PC_ACCESS_TEAM`, `OPS_PC_CONCIERGE_AUD` | unset: `concierge serve` refuses to start |
| `OPS_PC_CONCIERGE_PORT`, `OPS_PC_CONCIERGE_MODEL` | config.json `concierge_port` (set by setup), else 8788; `sonnet` (any haiku model falls back to sonnet) |
| `OPS_PC_ACCESS_TEAM`, `OPS_PC_CONCIERGE_AUD` in the service | from `~/.config/ops-qol-agents/concierge.env` (setup makes it) |
| `OPS_PC_PERSON_URL` | the hub URL (where the concierge sends person-only calls with the service token) |
| `OPS_PC_GITHUB_OWNERS` | comma list of GitHub accounts a concierge job may name (default `milosanokklis-debug`). `create_job` accepts `name`, `owner/name` or a `github.com` URL and sends `owner/name` (a bare name gets the first listed account); any other owner is refused |
| `OPS_PC_KOKORO_URL`, `OPS_PC_ELEVENLABS_URL` | `http://127.0.0.1:8880`, `https://api.elevenlabs.io` |

## Owner steps (per user)

- **Canvas sign-in from the planner** (v3.75): `ops-pc sync` opens the window only when the systemd user manager knows
  the display. If the pane says "no display on this PC", add `systemctl --user import-environment DISPLAY
  WAYLAND_DISPLAY XAUTHORITY` to the desktop session's autostart once (log out and in), or run `ops-pc canvas login
  <label>` there by hand.

Run `./install.sh --lane <lane>` (add `--user-only` for a second user on a PC), then each `next:` line it prints,
then setup again until it prints no `next:`. The steps, as that user:

1. Device: register it on the website (Devices) with the name, lane and public key setup printed, then
   `ops-pc device set <device id>`. Until then deliveries stop with "no device id".
2. Concierge settings: put the AUD tag of the Access app `ops-pc concierge` in `~/.config/ops-qol-agents/concierge.env`
   (`OPS_PC_CONCIERGE_AUD=`), then run setup again; it starts the service ([docs/tunnel.md](docs/tunnel.md)).
3. Second user only, tunnel: in the Cloudflare dashboard, Networking → Tunnels → `my-pc-tunnel` (on the work PC:
   `work-pc-tunnel`) → Routes: add `concierge-<user>.example.com → http://localhost:<port>` (the port setup printed),
   and add that hostname to the Access app `ops-pc concierge`. The first user's route already exists.
4. Linger: if setup printed `sudo loginctl enable-linger <you>`, run it.
5. `ops-pc canvas login`, sign in to Canvas in the window, close it, then check with `ops-pc canvas probe`.
6. `ops-pc email setup-client` and paste the planner's client id and secret. The redirect URI above must be on that
   client, and gmail.readonly on its consent screen.
7. `ops-pc email login <label>` for each of this user's mailboxes (for the owner: `school` and `personal`).
8. The concierge's Access service token, if this user runs the concierge: `ops-pc concierge setup-token`
   ([docs/tunnel.md](docs/tunnel.md)).
9. Fill in `scholarships/criteria.md` and delete its TEMPLATE line. Until then the scout refuses to run.
10. `ops-pc speech setup-key` with an ElevenLabs API key, if you want to trial the hosted voice.

Machine-wide, once per PC (the first user): Kokoro (docker, [docs/tunnel.md](docs/tunnel.md)).

### Open owner blockers

- `./install.sh --lane personal` has not been run on this PC yet (it also does `ops-pc timers install` and linger).
- The concierge's AUD tag is not in `concierge.env` yet.
- `scholarships/criteria.md` is still the template.
- No ElevenLabs key yet (`ops-pc speech setup-key`).
- No Access service token for the concierge's person-only actions (`ops-pc concierge setup-token`). Until then,
  answer_question and create_job reply "not set up".
- The hub does not serve conversation routes yet, so history is per user, not shared between phone and website (a
  later hub part).

## Tests

`bash scripts/verify.sh` runs the typecheck and `node --test`; CI runs the same script. The tests use a fake Canvas (served pages, real Chromium), a fake hub that checks device signatures like the real one, a fake Google and Gmail, a stub `claude`, a fake `secret-tool`, fake Cloudflare Access keys (RS256 JWTs signed in the test), fake Kokoro and ElevenLabs servers and a fake `systemctl` and `loginctl` (the setup tests run two users with their own temp HOMEs). All fixtures are made up by hand. No real Canvas or mail content is in the repo.
