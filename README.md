# GitVault

**A self-hosted, single-user tool that backs up selected branches of GitHub repositories, with their complete Git history, into repositories you control.**

GitVault runs in Docker on your own PC, and you use it in the browser at `http://127.0.0.1:8080`. It mirrors the branches you choose on a schedule. It only ever adds commits to your backups: it never force-pushes, rewrites or deletes anything there. When something unexpected happens upstream, such as a force-push or a deleted branch, it stops, leaves your backup untouched and asks you what to do.

![Dashboard](docs/screenshots/dashboard.png)

---

## Contents

- [Why GitVault](#why-gitvault)
- [Features](#features)
- [How it works](#how-it-works)
- [Screenshots](#screenshots)
- [Getting started](#getting-started)
- [Creating your first backup](#creating-your-first-backup)
- [Restoring from a backup](#restoring-from-a-backup)
- [Configuration](#configuration)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Development](#development)
- [Testing](#testing)
- [Security](#security)
- [Limitations](#limitations)
- [Project status](#project-status)
- [Documentation](#documentation)

---

## Why GitVault

Developers often work in repositories they don't own: an employer's organization, a client's account, a friend's project. Access can disappear overnight, branches get force-pushed, and history gets rewritten. GitVault keeps an independent copy of the branches you care about, **as real Git history**, in a repository you control:

- the backup is a normal GitHub repository you can `git clone`, `git log` and `git pull`, not a ZIP archive;
- it contains the whole branch, including your teammates' commits;
- it never destroys history: an unexpected upstream change stops the job instead of overwriting your backup.

It also works the other way round: you can push your own repository into one where you're only a collaborator. In that case GitVault writes only to `gitvault/<branch>` branches and never touches anyone else's.

> Use GitVault only for repositories you're authorized to copy. Each job records who authorized it.

## Features

| | |
|---|---|
| **Back up from your own clone** | Point GitVault at a folder on your PC. It uses your existing git login (SSH key or saved credentials), so no token is needed. It backs up the server's branches (`origin/*`, fetched first) or your local branches, into any git URL you can push to |
| **Backup on new commits** | Watched folders are checked every minute. When a selected branch moves (you commit, pull or fetch), a backup starts automatically |
| **Git-native backups** | Branch history copied with the real `git` CLI. Destinations are ordinary GitHub repositories |
| **Fast-forward only** | Branches are only ever created or fast-forwarded. A force-push, deleted branch or modified backup marks the job *Needs attention* and changes nothing |
| **Either direction** | Back up any repo you can read into one you can write to. Shared destinations are limited to `gitvault/<branch>` |
| **Branch selection and mapping** | Pick branches from a live list and rename them in the destination if you like |
| **Schedules** | Every N hours, once a day at a set time, or cron. Runs missed while your PC was off are caught up once at startup |
| **Retries and recovery** | Temporary failures retry after 1, 5 and 15 minutes. GitHub rate limits are respected. Runs interrupted by a crash or shutdown are detected and retried |
| **Verification** | After every push, the destination branch is read back from GitHub and compared with the expected commit |
| **Monitoring** | Dashboard with job health, run history, a live log per run, and banners for an offline worker, expiring tokens or jobs needing attention |
| **Plain-language explanations** | Every problem comes with what happened and what to do next |
| **Restore help** | Copy-paste `git clone` commands for each backed-up branch, with the commit to check |
| **LFS and submodule detection** | Detected and flagged. A backup with them is never reported as complete |
| **Loop protection** | A job set that would sync A→B→A is refused |
| **Secure credentials** | GitHub tokens encrypted with AES-256-GCM, validated before saving, never shown again, logged or put on a command line |
| **Audit log** | Logins, credential changes, job changes and backup downloads are recorded |

## How it works

```
 GitHub (source)              GitVault worker                          GitHub (destination)
 ┌────────────┐   fetch     ┌──────────────────────┐   push (no +, no --force)   ┌────────────┐
 │ acme/api   │ ──────────▶ │ local bare mirror    │ ─────────────────────────▶ │ me/backup  │
 │  main      │             │ decide per branch:   │                            │  main      │
 │  develop   │             │  create / ff / stop  │ ◀── ls-remote (verify) ─── │  develop   │
 └────────────┘             └──────────────────────┘                            └────────────┘
```

For each selected branch, on every run:

| Destination state | Action |
|---|---|
| Branch doesn't exist yet | **Create** it with the full history |
| Same commit as the source | **Nothing to do** |
| Behind the source (source is a descendant) | **Fast-forward** |
| Source history was rewritten (force-push) | **Stop: Needs attention.** Backup unchanged |
| Source branch was deleted | **Stop: Needs attention.** Backup kept |
| Destination has commits the source doesn't | **Stop: Needs attention.** Nothing overwritten |

History is protected in three independent layers: the decision rules above; every push is sent without `+` or `--force`, so GitHub itself rejects anything that isn't a fast-forward; and a race with another pusher is reported as a conflict, never overwritten.

## Screenshots

| Choose branches | Schedule and confirm |
|---|---|
| ![Branch selection](docs/screenshots/wizard-branches.png) | ![Schedule](docs/screenshots/wizard-schedule.png) |

| Source was force-pushed: the job stops | What happened and what to do |
|---|---|
| ![Needs attention](docs/screenshots/job-needs-attention.png) | ![Run detail](docs/screenshots/run-detail.png) |

## Getting started

**Requirements:** Docker Desktop (Windows/macOS) or Docker Engine with Compose v2 (Linux).

```bash
git clone https://github.com/jawadhossainmahi/GitVault.git
cd GitVault

# 1. Create the master key that encrypts your GitHub tokens
mkdir -p secrets
head -c 32 /dev/urandom | base64 > secrets/master_key
chmod 600 secrets/master_key

# 2. Build and start (web + worker)
docker compose up -d --build
docker compose ps          # "web" becomes healthy within ~20 seconds
```

Open **http://127.0.0.1:8080** and create your owner account.

> **Back up `secrets/master_key` separately**, for example in a password manager. Without it, the stored tokens can't be decrypted and you'd have to re-enter them.

Updating later:

```bash
docker compose down        # waits up to 60 s for running backups to finish
git pull
docker compose up -d --build
```

## Creating your first backup

### The quick way: from a clone on your PC (no token)

Run GitVault natively as your own user (see [docs/10-deployment.md §8](docs/10-deployment.md)), so it can use your git login. Then:

1. Create an empty **private** repository for the backup, for example `git@github.com:you/app-backup.git`.
2. **Jobs → New backup job → A folder on this computer**: enter the clone's path and press **Check**.
   - Keep *The server's branches* and *fetch first* so teammates' commits are included.
   - Keep *Back up automatically* to back up within a minute of new commits.
3. **Destination → A git URL**: paste the backup URL, press **Check**, and say whether the repository is yours.
4. Choose branches, a schedule (the safety net) and who authorized the backup.

Details and trade-offs are in [docs/11-local-sources.md](docs/11-local-sources.md).

### With GitHub tokens (works in Docker, no clone needed)

1. **Create a GitHub token.** GitHub → Settings → Developer settings → Personal access tokens → *Fine-grained tokens*:
   - for the **source** repositories: *Contents: Read-only*, *Metadata: Read-only*;
   - for the **backup** repositories: *Contents: Read and write*, *Metadata: Read-only*;
   - set an expiry date; organizations may need to approve the token.
   One token can do both if it has both sets of access. For repositories of another user where you're a collaborator, a classic token with the `repo` scope may be needed.
2. **Create an empty private repository** on GitHub to receive the backup.
3. In GitVault: **Credentials → Add token**. It's checked with GitHub before being saved.
4. **Jobs → New backup job**: choose the source repository, the destination, the branches and a schedule, and say who authorized the backup. The draft is validated by the server as you go. The first backup starts right away.

## Restoring from a backup

Your backup is a normal GitHub repository, so you restore it with plain Git. **Job → Restore** shows the exact commands for each branch:

```bash
git clone --branch main https://github.com/you/api-backup.git api-backup-main
cd api-backup-main
git log -1 --format=%H     # compare with the commit shown in GitVault
```

GitVault's own data (jobs, history, encrypted tokens) can be downloaded from **Settings → GitVault database backup**.

## Configuration

Everything is configured with environment variables. The defaults in the image and `compose.yaml` suit a PC install.

| Variable | Default | Purpose |
|---|---|---|
| `GITVAULT_ALLOWED_HOSTS` | `localhost:8080,127.0.0.1:8080` | Host names you open GitVault with. Update it if you change the port |
| `GITVAULT_WORKER_CONCURRENCY` | `2` | Backups that may run at the same time |
| `GITVAULT_MIN_FREE_DISK_MB` | `1024` | A backup won't start below this much free disk space |
| `GITVAULT_SESSION_IDLE_HOURS` | `12` | Log out after this much inactivity (absolute limit: 7 days) |
| `GITVAULT_RUN_RETENTION_DAYS` | `180` | How long run history is kept (the latest success per job is always kept) |
| `GITVAULT_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `GITVAULT_LOCAL_ROOTS` | your home folder | Comma-separated folders that local sources may be in |

The full list, port changes, restoring GitVault's database and troubleshooting are in [docs/10-deployment.md](docs/10-deployment.md).

## Architecture

```mermaid
flowchart LR
  B[Browser] -- "HTTP, 127.0.0.1 only" --> W
  subgraph Docker
    W["web<br/>Express API + React UI<br/>runs migrations"]
    K["worker<br/>scheduler, run queue,<br/>sync engine"]
    D[("SQLite (WAL)<br/>/data/db")]
    M[("bare mirrors<br/>/data/mirrors")]
    W <--> D
    K <--> D
    K <--> M
  end
  K -- "git over HTTPS + REST API" --> G[(GitHub)]
  W -- "REST API (discovery, token checks)" --> G
```

- **Two processes, one image.** The web process serves the UI and the API; the worker runs backups. A long backup can never slow down the UI, and the UI can restart without interrupting a backup.
- **The database is the only link between them.** Runs are queued in SQLite and claimed atomically. Unique indexes guarantee one active run per job and one running backup per source repository.
- **Ports and adapters.** Business rules and the sync engine live in `packages/core` and talk to git, GitHub, the clock and the disk through small interfaces, so they can be tested against real local Git repositories.
- **One mirror per source repository**, keyed by GitHub's repository ID, so a rename or transfer doesn't create a duplicate.

The design is documented phase by phase in [`docs/`](#documentation).

## Tech stack

| Layer | Choice |
|---|---|
| Language | TypeScript (strict) on Node.js 24 |
| API | Express 5, zod validation, helmet |
| UI | React 19, Vite, Tailwind CSS 4, TanStack Query, React Router, react-hook-form |
| Git | The real `git` CLI, run with `spawn` (argument arrays, no shell); credentials via askpass |
| Database | SQLite (better-sqlite3, WAL) with Drizzle ORM and SQL migrations |
| Security | AES-256-GCM, Argon2id, HttpOnly SameSite=Strict sessions |
| Packaging | One Docker image; web and worker via Docker Compose; esbuild bundles |
| Testing | Vitest; real Git and SQLite in tests; headless Chrome for end-to-end |

## Development

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
```

Run locally without Docker (three terminals):

```bash
head -c 32 /dev/urandom | base64 > /tmp/gv.key
export GITVAULT_MASTER_KEY_FILE=/tmp/gv.key \
       GITVAULT_DB_PATH=./.dev/gitvault.sqlite \
       GITVAULT_MIRRORS_DIR=./.dev/mirrors \
       GITVAULT_ALLOWED_HOSTS=localhost:8080,127.0.0.1:8080,localhost:5173

npm run dev:server   # API on :8080
npm run dev:worker   # backups
npm run dev:web      # UI with hot reload on http://localhost:5173
```

| Script | Does |
|---|---|
| `npm run build` | Builds the UI, bundles server and worker into `dist/`, copies migrations |
| `npm run db:generate` | Generates a SQL migration after changing `packages/core/src/adapters/db/schema.ts` |
| `npm run test:e2e` | Browser end-to-end test (after `npm run build`) |

### Repository layout

```
apps/
  server/        Express API; serves the built UI            (web process)
  worker/        scheduler, run queue, backup execution       (worker process)
  web/           React UI
packages/
  core/          domain rules, sync engine, git / GitHub / SQLite adapters, services
  contracts/     zod schemas shared by the API and the UI
tests/e2e/       end-to-end test: real processes, real git, Chrome, fake GitHub API
scripts/         production build
docs/            requirements, architecture, design, testing, security, deployment
```

## Testing

| Suite | Count | What it exercises |
|---|---|---|
| Domain rules | 65 | Branch names, mappings, loop detection, sync decisions, schedules, run states |
| Git adapter and sync engine | 36 | Real `git` on local bare repositories: create, fast-forward, force-push, deleted branch, push races, chunked pushes, LFS detection, no `--force` ever |
| Database and services | 29 | Real SQLite: constraints, atomic run claiming, retries, recovery, retention |
| Error classification | 21 | git and HTTP failures mapped to clear categories |
| HTTP API | 22 | Host/Origin/session checks, status codes, tokens never returned |
| Worker | 1 | Full loop: recover → heartbeat → claim → back up → graceful stop |
| **End to end** | 10 steps | Built web and worker processes, real git, headless Chrome: setup → token → job wizard → backup → fast-forward → **force-push leaves the backup untouched** → restore → logout |

```bash
npm test                              # 174 tests
npm run build && npm run test:e2e     # needs Chrome
```

## Security

GitVault holds tokens with access to source code, so security was part of the design from the start. It was audited in [docs/09-security-audit.md](docs/09-security-audit.md).

- **Tokens**: AES-256-GCM encrypted at rest with a separate master key file; validated with GitHub before saving; never returned by the API, written to logs, put in URLs or on command lines (git receives them through an askpass helper).
- **Login**: Argon2id password hashing; lockout after 5 failed attempts for 15 minutes; only a hash of the session token is stored; HttpOnly, SameSite=Strict cookie.
- **Browser protections**: Host allow-list against DNS rebinding, Origin checks against CSRF, JSON-only API, strict Content Security Policy, no-store caching.
- **Git safety**: no shell; hooks and user git config disabled; HTTPS only; timeouts on every git command.
- **Container**: non-root user, read-only filesystem, all Linux capabilities dropped, published on `127.0.0.1` only.
- **Supply chain**: few dependencies, exact versions, lockfile, npm install scripts disabled; the runtime image contains only two native modules besides the bundled app.

Found a security problem? Please open a private security advisory on this repository instead of a public issue.

## Limitations

- **GitHub only** for now. The sync engine is generic Git, so other providers can be added.
- **Git LFS objects and submodule contents are not copied.** They're detected and flagged instead.
- **Single user**, by design.
- **One-way per job.** Syncing both directions needs two jobs. Loops are refused.
- **Diverged branches are never merged or archived automatically.** You decide, for example by mapping the branch to a new destination name.
- Running behind an HTTPS reverse proxy on a server needs a `trust proxy` option that isn't implemented yet. See [docs/10-deployment.md](docs/10-deployment.md#7-later-vps-or-nas).

## Project status

**v0.1.0.** All features are implemented and covered by automated tests, including an end-to-end browser test. Still to do before daily use: the Docker setup hasn't been run yet, and checks against real GitHub accounts are still open ([checklist](docs/08-testing.md#5-manual-checks-that-need-a-real-github-account)). Progress and decisions are tracked in [docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md).

## Documentation

| # | Document | Contents |
|---|---|---|
| 01 | [Software requirements](docs/01-srs.md) | Problem, stakeholders, functional and non-functional requirements |
| 02 | [Technology evaluation](docs/02-technology-evaluation.md) | Alternatives considered and why this stack |
| 03 | [High-level architecture](docs/03-high-level-architecture.md) | Processes, data flow, key decisions |
| 04 | [Module design](docs/04-module-design.md) | Modules, ports and adapters, sync algorithm |
| 05 | [Database design](docs/05-database-design.md) | Schema, constraints, retention |
| 06 | [API contract](docs/06-api-contract.md) | Endpoints, errors, security rules |
| 07 | [Sync engine prototype](docs/07-sync-engine-prototype.md) | Engine validation with real Git |
| 08 | [Integration and testing](docs/08-testing.md) | Test levels, E2E scenario, manual checklist |
| 09 | [Security audit](docs/09-security-audit.md) | Threat model, controls, findings, accepted risks |
| 10 | [Deployment and operations](docs/10-deployment.md) | Install, update, backup, configuration, troubleshooting |
