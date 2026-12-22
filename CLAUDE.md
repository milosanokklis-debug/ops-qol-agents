# ops-qol-agents

Non-coding agents that run on the owner's PC and talk to ops-hub (Canvas, Gmail and calendar, scholarships, the
concierge). Coding agents live in ops-controller. Overview and setup: `README.md`.

## Commands
- Install: `npm ci`
- One test: `node --test test/claude-md.test.ts`
- Full checks: `bash scripts/verify.sh` (typecheck and every test)

## Layout
- `src/cli.ts`: the `bin/ops-pc` command. `src/common/`: outbox, device key, hub delivery, secrets, model runner.
- `src/canvas/`, `src/email/`, `src/concierge/`, `src/speech/`, `src/timers/`: the agents and their timers.
- `vendor/`: the hub client tarball. `test/`: `node:test`.

## Invariants
- Node 22.18 or newer runs the TypeScript sources directly; there is no build step.
- Tests run one at a time (`--test-concurrency=1`).
- Secrets live in the keychain (0600 files under the config folder when there is none) and are not printed
  (`src/common/secrets.ts`).
- The Gmail client is read only (`src/email/gmail.ts`).

## Hub docs
How the hub works: `opsctl docs guide`.
Commands and flags: `opsctl docs opsctl`. Hub API: `opsctl docs api`.
