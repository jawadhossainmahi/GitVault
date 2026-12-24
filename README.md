# GitVault

A self-hosted, single-user tool that backs up selected branches of GitHub repositories, **with their full Git history**, into repositories you control. It runs in Docker on your own PC and you use it in a browser at `http://127.0.0.1:8080`.

- **One-way, fast-forward only.** If a source branch is force-pushed or deleted, or the backup was changed, GitVault stops, leaves the backup untouched and marks the job *Needs attention*. It never force-pushes, rewrites or deletes destination refs.
- **Normal Git backups.** The destination is an ordinary GitHub repo you can `git clone` / `git pull`. No ZIP archives.
- **Either direction.** Back up company repos into your own, or push your repo into one where you're a collaborator. Shared destinations only receive `gitvault/<branch>` branches.
- **Scheduled, retried, monitored.** Interval, daily or cron schedules; missed runs caught up once; retries after 1/5/15 min; a dashboard that shows whether your backups are safe right now.
- **Careful with secrets.** Tokens are encrypted with AES-256-GCM and never shown again, logged, or put on a command line. Login uses Argon2id with a lockout. The app is localhost-only, with CSRF and DNS-rebinding protection.
- **Honest about limits.** Git LFS files and submodule contents are detected and flagged, and a backup with them is never reported as complete.

## Quick start

```bash
mkdir -p secrets
head -c 32 /dev/urandom | base64 > secrets/master_key && chmod 600 secrets/master_key
docker compose up -d --build
# open http://127.0.0.1:8080
```

Keep a separate copy of `secrets/master_key`. See [docs/10-deployment.md](docs/10-deployment.md) for setup, updating, backing up GitVault itself, and troubleshooting.

## Repository layout

```
apps/server      Express 5 API + serves the built UI       (web process)
apps/worker      scheduler, run queue, backup execution    (worker process)
apps/web         React 19 + Vite + Tailwind UI
packages/core    domain rules, sync engine, git/GitHub/SQLite adapters, services
packages/contracts  zod schemas shared by API and UI
tests/e2e        browser end-to-end test (real processes, real git, Chrome, fake GitHub)
docs/            one document per project phase (SRS → deployment)
```

## Development

```bash
npm ci --ignore-scripts
npm run typecheck
npm test                 # 174 unit/integration tests (real git + real SQLite)
npm run build            # dist/: bundled server + worker, web UI, migrations
npm run test:e2e         # needs Chrome
```

Running locally without Docker: [docs/10-deployment.md §8](docs/10-deployment.md#8-development-without-docker).

## Documentation

| # | Document |
|---|---|
| 01 | [Software requirements (SRS)](docs/01-srs.md) |
| 02 | [Technology evaluation](docs/02-technology-evaluation.md) |
| 03 | [High-level architecture](docs/03-high-level-architecture.md) |
| 04 | [Module design](docs/04-module-design.md) |
| 05 | [Database design](docs/05-database-design.md) |
| 06 | [API contract](docs/06-api-contract.md) |
| 07 | [Sync engine prototype](docs/07-sync-engine-prototype.md) |
| 08 | [Integration & testing](docs/08-testing.md) |
| 09 | [Security audit](docs/09-security-audit.md) |
| 10 | [Deployment & operations](docs/10-deployment.md) |
| — | [Project status & decisions](docs/PROJECT_STATUS.md) |

Use GitVault only for repositories you're authorized to copy. Each job records who authorized it.
