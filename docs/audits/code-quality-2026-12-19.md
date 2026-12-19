# Code quality audit: ops-pc-agents (2026-12-19)

- **Main SHA audited:** `a3a7dbfb106482246a568205c2b12db666e08539` (#35, "Timer feeds read settings from the hub; ops-pc sync applies schedule, pause and run now"). It was pinned at the start; later merges are not covered.
- **PR range:** 21 PRs merged since 2026-10-20, numbered #2 to #35 and merged between 2026-11-25 and 2026-12-19. 10 of them came from hub `ops/<job id>` branches.
  - The most-touched source files are `src/email/run.ts` (8 PRs), `src/concierge/core.ts` (8), `src/canvas/run.ts` (7), `src/cli.ts` (7), `src/concierge/server.ts` (7) and `src/common/model.ts` (6).
  - Findings are weighted to those files and judged on main.
- **Method:** the main session made the counts with `rg`, `wc -l`, `gh pr list`, a TypeScript-AST function-length script and `npx knip`. A Sonnet subagent read the server, the secret handling, the child processes, the helpers and the tests. Every file:line below was checked on the pinned SHA, and at least 3 per area were re-read by hand.
- **Scope:** `src/` (51 files, 6,766 lines) and `test/` (46 files, 424 tests, 1,772 `assert.` calls). `vendor/` is out of scope.

## Summary

| Area | Score /10 | Reason |
|---|---|---|
| Complexity, dead code, duplicates | 7 | knip finds no unused file, but 20 files hold unused exports. Two signed-hub-call helpers do the same thing. There are 4 hand-rolled atomic 0600 writes, 2 retry implementations and 3 copies of the "Today is" prompt line. |
| Tests | 9 | 46 test files and 424 tests. None is skipped, none lacks an assertion, and the tests use fake servers (`test/helpers/`) rather than mocks. The JWT check is tested for alg none, HS256, a wrong aud, a wrong iss and an expired token. |
| Error handling | 8 | There are 55 `catch {` blocks and 12 `.catch(() =>`. 13 have empty or comment-only bodies, and most of those are deliberate. One hides a failure with no log: the JWKS refresh in `src/concierge/access.ts:69`. |
| Security | 9 | The server binds to loopback and checks a Cloudflare Access RS256 JWT on every request. There are 0 `exec` and 0 `shell: true` calls. Secrets come from the keyring or from a 0600 file, and a token file that others can read is refused. Gaps are defence-in-depth only: no Host check, and two config writes with no explicit mode. |
| Type safety | 9 | There are 0 `any`, 0 `@ts-ignore` and 0 `eslint-disable`. There are 6 `as unknown as`, 5 of them SQLite row casts in `src/common/store.ts`, and 94 `as X` casts. |
| Size | 8 | Only 2 files exceed 400 lines. The concierge's `run` action switch is 122 lines long. |

### Complexity

Counts from `npx knip`:
- 0 unused files.
- 20 files with unused exports.
- 10 unused exported types.
- 3 binaries the code calls that are not listed: `secret-tool`, `xdg-open`.

Exported but used only in their own file (0 importers in `src/` or `test/`):
- `src/slides/guard.ts:100` `decide`
- `src/slides/data.ts:27` `parseCsv`
- `src/scholarships/run.ts:36` `normalizeLink`
- `src/common/connections.ts:48` `personalConnections`
- `src/concierge/core.ts:532` `repoName`
- `src/email/run.ts:52` `threadUrl`
- `src/canvas/graphql.ts:74` `queryOnlyNames`

Duplicates:
- **Signed hub call, written twice plus one hand-built call:**
  - `src/common/report.ts:37` `signedFetch` and `src/common/sends.ts:11` `deviceCall` both load the key, read `hubSettings`, sign the request, strip the trailing `/` and call fetch.
  - `src/concierge/core.ts:265` builds a third URL by hand.
- **Atomic 0600 write (temp file, chmod, rename), 4 copies:**
  - `src/canvas/browser.ts:211`
  - `src/canvas/settings.ts:58`
  - `src/common/agent-settings.ts:225`
  - `src/email/mailboxes.ts:39`
  - `src/common/secrets.ts:72` writes 0600 directly, without the temp-and-rename step.
- **Retry, 2 implementations:** `src/canvas/retry.ts:12` `withRetry` and `src/email/retry.ts:8` `retryingFetch`.
- **The "Today is" prompt line, 3 copies:**
  - `src/concierge/core.ts:161`
  - `src/email/classify.ts:101`
  - `src/scholarships/run.ts:128`
- **The "settings refused" message, 2 copies:** `src/common/agent-settings.ts:260` and `src/timers/sync.ts:117`.
- **Layering:** the concierge reaches into other agents. `src/concierge/core.ts` imports from `timers` and from `scholarships/run.ts`.

### Tests

Counts:
- 46 test files, 424 tests and 1,772 `assert.` calls.
- 0 test files without an assert.
- 0 `skip`, `todo` or `only` modifiers. The `skip` grep hits are variable names, for example `test/slides-data.test.ts:26`.

Mocks and fakes:
- Tests run against fake servers: `test/helpers/fake-canvas.ts`, `test/helpers/fake-google.ts` and `test/helpers/fake-person.ts`.
- The concierge tests run the real server with real RSA keys. `test/concierge-server.test.ts:103` covers a missing token, a bad signature, a wrong aud, a wrong iss and an expired token. `test/concierge-server.test.ts:119` covers alg none, and `test/concierge-server.test.ts:120` covers HS256.

Coverage by import:
- 17 of 62 `src` files are imported by no test. Most are CLI and run entry points, which are exercised through `src/cli.ts`.
- The JWT verifier `src/concierge/access.ts` is covered only through the server tests, and those cover the cases that matter.

Two environment notes from this run:
- With the job's long `TMPDIR` (under `/home/agent/.local/state/...`), 37 tests fail.
- Chrome aborts with "Socket path too long" (`test/toolchain.test.ts:22`), and the Canvas browser tests fail with it.
- With `TMPDIR=/tmp`, all 424 pass. The tests depend on a short temp path without saying so.

### Error handling

Counts:
- 55 `catch {` blocks in 29 files.
- 12 `.catch(() =>` in 7 files.
- 13 catches with an empty or comment-only body.
- 0 `fetch` calls that skip the status check. All calls go through an injected `f`, and their callers check `res.ok` or `res.status`.

Comment-only catches that are fine:
- `src/concierge/server.ts:53` falls through to a 400.
- `src/common/model.ts:159` skips a non-JSON line.
- `src/concierge/core.ts:318` asks instead when the hub is unreachable.
- `src/concierge/server.ts:81`: a sweep failure does not stop startup.

The one that hides a failure:
- `src/concierge/access.ts:69`: `refresh().catch(() => {})` drops a JWKS fetch error with no log.
- When Cloudflare rotates keys and the fetch fails, every request is refused with 401, and nothing in the log says why.

Queue tails that are fine: `src/concierge/server.ts:88` and `src/concierge/server.ts:96` (`queue = p.catch(() => {})`). The error is handled where `p` runs.

Error output:
- `src/concierge/server.ts:149` scrubs token-like runs before logging.
- Gmail error bodies are dropped on purpose.

### Security

Concierge HTTP server (`src/concierge/server.ts`):
- **Binding:** `src/concierge/server.ts:164` listens on `127.0.0.1` only.
- **Auth:** every request is authenticated before routing (`src/concierge/server.ts:107`). The JWT check (`src/concierge/access.ts:76-94`):
  - caps the token at 8 KB;
  - accepts only RS256 with a kid;
  - verifies the signature;
  - checks iss, aud, exp and nbf.
- **Routes:** only `POST /message`, `/run/email` and `/speak` exist (`src/concierge/server.ts:110`).
- **Body limits:** 64 KB, or 28 MB for `/message`, enforced while streaming. The body must be a JSON object (`src/concierge/server.ts:42`).
- **Host check:** there is none. A DNS-rebinding page cannot add the `Cf-Access-Jwt-Assertion` header, so the JWT covers this in practice. A Host allowlist would be defence in depth.

Model actions:
- Model actions are allowlisted. The default branch is "not allowed" (`src/concierge/core.ts:458`).
- `create_job` waits for the owner's literal "yes".
- The repo owner must be on the allowlist (`src/concierge/core.ts:543`).
- `..` is refused in job paths (`src/concierge/core.ts:399`).
- Slides run behind a tool guard (`src/slides/guard.ts:100`).

Secrets:
- **Loading:** the model token comes from the keyring (`secret-tool`), then `CLAUDE_CODE_OAUTH_TOKEN`, then a file. A file that group or others can read is refused (`src/common/model.ts:119`).
- **Storage:** other secrets go to the keyring or to a 0600 file under a 0700 directory (`src/common/secrets.ts:72`).
- **Keyring writes:** values reach `secret-tool` on stdin, not in argv.
- **Child processes:** `src/common/model.ts:130` `childEnv` strips `ANTHROPIC_*` and `CLAUDE_CODE_USE_*`, and drops the setup token in connector mode.

Child processes:
- 19 calls in 11 files.
- 0 `exec` or `execSync`, and 0 `shell: true`. Every call passes an argv array.
- `src/setup/setup.ts:406` `probe` runs fixed tools (`loginctl`).
- `src/common/model.ts:229` runs `claude` and sends the prompt on stdin.

OAuth:
- The redirect must be http on a loopback host with a port (`src/email/oauth.ts:36`).
- The callback state is compared with `safeEq`.

Gaps (low, defence in depth):
- `src/speech/speech.ts:131` writes `speech.json` with no explicit mode. It holds only the engine name.
- `src/setup/setup.ts:144` sets a mode only when the caller passes one.
- There is no Host allowlist on the concierge server.

### Type safety

| Pattern | Count (src) | Examples |
|---|---|---|
| `: any` / `as any` | 0 / 0 | |
| `@ts-ignore` / `@ts-expect-error` | 0 | |
| `eslint-disable` | 0 | The repo has no ESLint. |
| `as unknown as` | 6 in 2 files | `src/common/store.ts:100`, `src/common/store.ts:118`, `src/common/store.ts:122`, `src/common/store.ts:141`, `src/common/store.ts:162` (SQLite rows); `src/common/agent-settings.ts:205` |
| `as X` casts | 94 in 37 files | e.g. `src/timers/sync.ts:117` `(e as Error)` |

### Size

The 15 biggest source files, in lines:

| Lines | File |
|---|---|
| 593 | `src/concierge/core.ts` |
| 417 | `src/setup/setup.ts` |
| 347 | `src/email/oauth.ts` |
| 321 | `src/common/agent-settings.ts` |
| 265 | `src/common/model.ts` |
| 246 | `src/canvas/run.ts` |
| 234 | `src/email/run.ts` |
| 215 | `src/canvas/browser.ts` |
| 208 | `src/scholarships/run.ts` |
| 188 | `src/canvas/graphql.ts` |
| 186 | `src/slides/guard.ts` |
| 183 | `src/common/store.ts` |
| 178 | `src/timers/sync.ts` |
| 172 | `src/concierge/server.ts` |
| 166 | `src/slides/review.ts` |

The 10 longest functions (TypeScript AST, lines):

| Lines | Function |
|---|---|
| 122 | `src/concierge/core.ts:339` `run` (the action switch) |
| 99 | `src/concierge/server.ts:74` `startServer` |
| 96 | `src/canvas/browser.ts:87` `openReader` |
| 93 | `src/common/store.ts:91` `openStore` |
| 88 | `src/email/run.ts:125` `runMailboxes` |
| 84 | `src/email/oauth.ts:237` `login` |
| 68 | `src/common/model.ts:198` `runModel` |
| 66 | `src/slides/images.ts:14` `placeImages` |
| 62 | `src/concierge/server.ts:100` (the request handler) |
| 61 | `src/canvas/run.ts:168` `runLabel` |

## Top 10 fixes

Ranked by value per cost. No finding is urgent.

### Fix 1: Log a failed JWKS refresh in the concierge
Value: H · Cost: S · Evidence: `src/concierge/access.ts:69`

```text
Job prompt
Title: Concierge: log a failed Cloudflare Access key refresh
Repo: milosanokklis-debug/ops-pc-agents
What: src/concierge/access.ts:69 does refresh().catch(() => {}), so when the certs fetch fails and Cloudflare has rotated keys, every request gets 401 with nothing in the log. Keep the "keep the keys we have" behaviour, but log one line per failed refresh (the certs URL and the error message, no token) through the same logger server.ts uses, throttled like the refetch itself.
Files: src/concierge/access.ts (and how it receives a log function from src/concierge/server.ts).
Test: in test/concierge-server.test.ts, a fake certs endpoint that answers 500 after rotation: the request gets 401 and the log holds one "certs refresh failed" line. npm run typecheck && npm test.
```

### Fix 2: One signed hub-call helper
Value: M · Cost: S · Evidence: `src/common/report.ts:37`, `src/common/sends.ts:11`, `src/concierge/core.ts:265`

```text
Job prompt
Title: Merge signedFetch and deviceCall into one signed hub request
Repo: milosanokklis-debug/ops-pc-agents
What: src/common/report.ts:37 signedFetch and src/common/sends.ts:11 deviceCall both load the device key, read hubSettings, sign, trim the URL and call fetch; src/concierge/core.ts:265 builds another hub URL by hand. Keep one low-level signedFetch (returns Response or null) and make deviceCall a thin caller of it that adds the /d/v1 prefix and error mapping; move core.ts:265 onto it if it is a device call. Delete the duplicated code in the same change.
Files: src/common/report.ts, src/common/sends.ts, src/concierge/core.ts.
Test: existing report, sends and concierge tests pass unchanged against test/helpers/fake-person.ts. npm run typecheck && npm test.
```

### Fix 3: One atomic 0600 write helper, used for every config and secret write
Value: M · Cost: S · Evidence: `src/canvas/browser.ts:211`, `src/canvas/settings.ts:58`, `src/common/agent-settings.ts:225`, `src/email/mailboxes.ts:39`, `src/speech/speech.ts:131`

```text
Job prompt
Title: writePrivate(file, text): one atomic 0600 write for all config files
Repo: milosanokklis-debug/ops-pc-agents
What: Four hand-rolled temp-file + chmod 0600 + rename copies exist (src/canvas/browser.ts:211, src/canvas/settings.ts:58, src/common/agent-settings.ts:225, src/email/mailboxes.ts:39); src/common/secrets.ts:72 writes 0600 without the rename, src/speech/speech.ts:131 writes with no mode at all, and src/setup/setup.ts:144 only sets a mode when passed one. Add one writePrivate in src/common/ (mkdir 0700, temp 0600, rename) and move all of them onto it; delete the copies.
Files: the files above plus one new helper in src/common/.
Test: one test that writePrivate leaves a 0600 file and no temp file; the existing canvas, settings, mailboxes and speech tests pass. npm run typecheck && npm test.
```

### Fix 4: Make the tests independent of a long TMPDIR
Value: M · Cost: S · Evidence: `test/toolchain.test.ts:22`

```text
Job prompt
Title: Tests pass under a long TMPDIR (Chrome socket path)
Repo: milosanokklis-debug/ops-pc-agents
What: With TMPDIR=/home/agent/.local/state/opsctl-hub/tmp/<job id> (the hub's per-job temp dir), 37 of 424 tests fail: Chrome aborts with "Socket path too long" (test/toolchain.test.ts:22 and the Canvas browser tests). With TMPDIR=/tmp all pass. Make the browser launch in src/canvas/browser.ts and the tests use a short user-data/temp dir (e.g. mkdtemp under /tmp when the TMPDIR path is longer than ~60 chars), or set TMPDIR for the test script in package.json.
Files: src/canvas/browser.ts or package.json, test/toolchain.test.ts.
Test: TMPDIR=$(mktemp -d /tmp/$(printf 'x%.0s' {1..80})XXXX) npm test passes 424/424; npm run typecheck.
```

### Fix 5: Host allowlist on the concierge server
Value: M · Cost: S · Evidence: `src/concierge/server.ts:107`, `src/concierge/server.ts:164`

```text
Job prompt
Title: Concierge server: refuse requests whose Host is not the tunnel host or loopback
Repo: milosanokklis-debug/ops-pc-agents
What: src/concierge/server.ts binds 127.0.0.1 (:164) and checks the Access JWT first (:107) but never checks Host, so DNS rebinding is stopped only by the JWT. Add a Host check before the JWT check: allow the configured tunnel hostname and 127.0.0.1/localhost with the port; anything else gets 421 or 403 with no model call.
Files: src/concierge/server.ts, test/concierge-server.test.ts, docs/tunnel.md (one line).
Test: a request with a valid JWT but Host: evil.example gets refused and no model call; the normal tunnel Host still works. npm run typecheck && npm test.
```

### Fix 6: Remove unused exports and list the binaries the code calls
Value: L · Cost: S · Evidence: `src/slides/guard.ts:100`, `src/canvas/graphql.ts:74`, `src/common/connections.ts:48`, `src/email/run.ts:52`

```text
Job prompt
Title: Clean the knip findings in ops-pc-agents
Repo: milosanokklis-debug/ops-pc-agents
What: npx knip lists 20 files with unused exports and 10 unused exported types (e.g. src/slides/guard.ts:100 decide, src/slides/data.ts:27 parseCsv, src/canvas/graphql.ts:74 queryOnlyNames, src/common/connections.ts:48 personalConnections, src/email/run.ts:52 threadUrl). Drop the export keyword where only the file itself uses the symbol, delete the ones nothing uses, and add a knip.json that lists secret-tool and xdg-open as ignoreBinaries. Put knip before and after counts in the PR.
Files: the files knip lists; knip.json (new).
Test: npx knip --no-progress reports 0 unused exports; npm run typecheck && npm test.
```

### Fix 7: One retry helper
Value: L · Cost: S · Evidence: `src/canvas/retry.ts:12`, `src/email/retry.ts:8`

```text
Job prompt
Title: Merge canvas withRetry and email retryingFetch
Repo: milosanokklis-debug/ops-pc-agents
What: src/canvas/retry.ts:12 (withRetry over any async fn) and src/email/retry.ts:8 (retryingFetch wrapping fetch) both retry a fixed number of attempts with a base delay. Move withRetry to src/common/retry.ts and express retryingFetch through it (same attempt count, base delay from OPS_PC_EMAIL_RETRY_BASE_MS, same transient check). Delete the duplicate loop.
Files: src/canvas/retry.ts, src/email/retry.ts, src/common/retry.ts (moved), their callers.
Test: the canvas and email retry tests pass unchanged. npm run typecheck && npm test.
```

### Fix 8: Typed SQLite reads in the store
Value: L · Cost: S · Evidence: `src/common/store.ts:100`, `src/common/store.ts:118`, `src/common/store.ts:141`

```text
Job prompt
Title: Remove the five "as unknown as" row casts in src/common/store.ts
Repo: milosanokklis-debug/ops-pc-agents
What: src/common/store.ts:100,118,122,141,162 cast node:sqlite results with "as unknown as". Add one small typed helper in store.ts (all<T>(stmt, ...args): T[] and get<T>) that holds the single cast, and use it at those five places.
Files: src/common/store.ts.
Test: rg -c 'as unknown as' src/common/store.ts prints 1 at most; store tests pass. npm run typecheck && npm test.
```

### Fix 9: Shared "Today is" prompt line and settings-refused message
Value: L · Cost: S · Evidence: `src/concierge/core.ts:161`, `src/email/classify.ts:101`, `src/scholarships/run.ts:128`, `src/timers/sync.ts:117`

```text
Job prompt
Title: One today() prompt line and one settings-refused message
Repo: milosanokklis-debug/ops-pc-agents
What: "Today is " + new Date().toISOString().slice(0, 10) is built three times (src/concierge/core.ts:161, src/email/classify.ts:101, src/scholarships/run.ts:128); the "settings v… refused" line twice (src/common/agent-settings.ts:260, src/timers/sync.ts:117). Put each in src/common/ once (today line takes an injectable now for tests) and use it at every site.
Files: the files above.
Test: existing classify, concierge and sync tests pass; one test pins the today line for a fixed date. npm run typecheck && npm test.
```

### Fix 10: Turn the concierge action switch into a table
Value: M · Cost: M · Evidence: `src/concierge/core.ts:339`, `src/concierge/core.ts:458`

```text
Job prompt
Title: Concierge: action handlers as a name -> handler table
Repo: milosanokklis-debug/ops-pc-agents
What: run() in src/concierge/core.ts:339 is a 122-line switch over action names ending in a "not allowed" default (:458); core.ts is the biggest file (593 lines) and touched by 8 of 21 PRs. Replace the switch with a const table of name -> handler (same validation per action, same Refused errors, unknown names still refused), so each action is a small function. No behaviour change.
Files: src/concierge/core.ts (optionally src/concierge/actions.ts for the table).
Test: test/concierge-core.test.ts and test/concierge-repo.test.ts pass unchanged; an unknown action is still refused with "that action is not allowed". npm run typecheck && npm test.
```
