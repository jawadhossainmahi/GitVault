# GitVault — Project Status

Living record of progress, decisions and constraints. Updated at the end of every phase or decision.

## Progress Tracker

| # | Phase | Status | Document |
|---|-------|--------|----------|
| 1 | Problem definition & feasibility | Done (2026-12-24) | Folded into 01-srs.md §1–2 |
| 2 | Stakeholder analysis & SRS | Done, v1.0 approved 2026-12-24 | [01-srs.md](01-srs.md) |
| 3 | Functional & non-functional requirements | Done (SRS §4–5) | [01-srs.md](01-srs.md) |
| 4 | Technology evaluation | Done, v1.1 (2026-12-24) | [02-technology-evaluation.md](02-technology-evaluation.md) |
| 5 | High-level architecture | Done, approved 2026-12-24 | [03-high-level-architecture.md](03-high-level-architecture.md) |
| 6 | Detailed module architecture | Done, approved 2026-12-24 | [04-module-design.md](04-module-design.md) |
| 7 | Database design | Done, approved 2026-12-24 | [05-database-design.md](05-database-design.md) |
| 8 | API contract design | Done (defaults adopted) | [06-api-contract.md](06-api-contract.md) |
| 9 | Git sync engine prototype | Done: 121 tests passing | [07-sync-engine-prototype.md](07-sync-engine-prototype.md) |
| 10 | Backend implementation | Done (2026-12-24): Express API, worker, esbuild bundles | code: `apps/server`, `apps/worker`, `packages/core` |
| 11 | Frontend implementation | Done (2026-12-24): 8 screens | code: `apps/web` |
| 12 | Integration & testing | Done: 174 tests + browser E2E; manual GitHub checks pending | [08-testing.md](08-testing.md) |
| 13 | Security audit | Done: 5 findings fixed, 7 risks accepted | [09-security-audit.md](09-security-audit.md) |
| 14 | Deployment & documentation | Done; **Docker not run yet** (not installed on the dev machine) | [10-deployment.md](10-deployment.md), [README](../README.md) |
| + | Local sources & git-login destinations | Done (2026-12-25): 199 tests + E2E incl. watcher | [11-local-sources.md](11-local-sources.md) |

## Confirmed Requirements
- Single user: the owner is the only user.
- Provider: GitHub with tokens, **plus** (changed 2026-12-25 at the owner's request) a local clone as the source and any git URL as the destination, both using the owner's own git login. See 11-local-sources.md.
- Local sources can back up automatically when a watched branch moves (polled every 60 s, trigger `change`).
- Direction is not fixed: the owner's repo can be a source pushing into a repo where they are a collaborator. Each job is one-way; the reverse direction is a separate job.
- Shared destinations (not owned by the user): writes go only to `gitvault/<branch>`.
- Sync behaviour: fast-forward only. If a fast-forward is impossible (force-push, deleted branch, modified destination): stop, leave the backup untouched, mark "Needs attention". No automatic archiving in v1.
- Backups contain the whole branch, including teammates' commits.
- LFS/submodules: the owner doesn't know if their repos use them → detect and warn; never report such a backup as complete.
- The destination is a normal GitHub repo the owner can `git clone` / `git pull`.
- Priority: daily-reliance tool. Engine correctness, safety, verification and failure visibility come before UI polish.

## Deployment Model
- Self-hosted web app in Docker on the owner's PC, used in a browser at `127.0.0.1:<port>`.
- Login is required even on localhost; data/mirrors/keys live in volumes; missed runs are caught up once; the same image runs unchanged on a VPS/NAS later.

## Confirmed Constraints
- Native Git transport only; no archive-based backups.
- Never force-push, delete or rewrite destination refs.
- Sync loops are detected and refused.

## Technology Stack (see 02-technology-evaluation.md D12)
- TypeScript (strict) everywhere; Node.js LTS.
- API: Express 5 + zod + helmet; serves the built React app (same origin).
- Frontend: React + Vite + Tailwind, TanStack Query, react-hook-form, React Router. Not Next.js. shadcn-*style* components written by hand (see Deviations).
- Git: real `git` CLI via `child_process.spawn` (args array, never a shell); credentials via env/askpass only.
- DB: SQLite (better-sqlite3, WAL) + Drizzle ORM / drizzle-kit migrations.
- Worker: separate Node process with its own scheduler loop and a DB-backed run queue.
- GitHub auth: fine-grained PATs (classic fallback), HTTPS only.
- Security: AES-256-GCM, master key as a mounted secret file, Argon2id, HttpOnly SameSite=Strict session cookie (hashed in DB), Origin + Host checks, login rate limit.
- Supply chain: few deps, `npm ci`, `ignore-scripts` with no exceptions, Dependabot, audit. Runtime image has only 2 native modules; everything else is bundled.
- Packaging: one image, two Compose services (web, worker), 127.0.0.1 bind, non-root, volumes `gitvault-data` / `gitvault-mirrors`.
- Layout: npm workspaces: `apps/web`, `apps/server`, `apps/worker`, `packages/core`.
- Testing: Vitest; real-Git integration tests on local bare repos.

## Architecture Decisions (Phase 5)
A1 modular monolith, web + worker processes · A2 ports and adapters in `packages/core` · A3 the DB is the only web↔worker channel (atomic claim) · A4 one bare mirror per source repo keyed by GitHub repo ID, one active run per source repo · A5 push without `+`, then verify with `ls-remote` · A6 only web runs migrations · A7 symmetric master key in both processes.

## Operational Defaults (approved with Phase 6)
- Login lockout 5 failures → 15 min · session 12 h idle / 7 d absolute · run history 180 d (latest success per job kept) · unused mirrors deleted after 30 d · run steps 30 d · audit log 2 years · retries 3 (1/5/15 min) · worker concurrency 2 · min free disk 1 GB.

## Working Mode (changed 2026-12-24)
- Owner asked Claude to run all remaining phases back to back without approval stops and to implement the project. This replaces the original "owner writes the code" split in AGENTS.md. Each phase's open questions take the proposed defaults; those are listed under "Decided by default" for later review.

## Decided by Default (owner may revisit)
- Local sources: the wizard defaults to "folder on this computer" + "git URL"; remote mode (`origin/*`) with fetch-first and watching on; watcher interval 60 s; `GITVAULT_LOCAL_ROOTS` defaults to the home folder.
- Phase 8: ISO-8601 timestamps in the API; only queued runs can be cancelled; backup download requires password re-entry.
- Phase 11: default schedule for new jobs is every 6 hours; the browser's time zone is used for daily/cron schedules; UI follows the OS light/dark setting.
- Phase 14: compose publishes on `127.0.0.1:8080`; worker concurrency 2; read-only containers.

## Deviations from the design (Phases 10–14)
- **Services use the concrete Drizzle stores** (no repository interfaces). They are tested against real SQLite, which is faster to write and catches more than mocks. Ports remain for everything external: git, GitHub, crypto, clock, disk.
- **No shadcn/ui CLI**: ~10 small Tailwind components in `apps/web/src/components/ui.tsx`, with the native `<dialog>` for modals. This avoids ~20 Radix packages for 8 screens.
- **`postinstall` removed**: better-sqlite3 13 ships prebuilt N-API binaries, so `ignore-scripts` needs no exception.
- **API error `details.reason` is now public** (was stripped) so the UI can tell `IDENTITY_CHANGE`, `STALE` and `IN_USE` apart. Reviewed in 09 F6.
- **Askpass helper ships in the image** (`dist/bin/git-askpass`) because `/tmp` is `noexec` in the hardened container. Outside Docker it is still written at startup.

## Pending Decisions
- Needs a real GitHub account: manual checks M1–M9 in 08-testing.md §5 (fine-grained PAT on collaborator repos, org approval, real stderr samples, LFS, >2 GB push).
- Needs a real git login: back up one of your own clones to a private GitHub repo over SSH (local source + git URL), and confirm the watcher picks up a `git pull`.
- Needs Docker: check M10 (`docker compose up -d --build`, health, persistence).
- Before exposing on a VPS: add a `GITVAULT_TRUST_PROXY` setting (10-deployment.md §7).
- Git: on `main`, pushed to https://github.com/jawadhossainmahi/GitVault (public).

## Change Log
- 2026-12-25: Local repository sources + git-URL destinations using the owner's git login; LocalWatcher; migration 0001 rebuilds repositories/jobs/runs (FKs off during migration, verified with foreign_key_check).
- 2026-12-24: Phases 10–14 done. The E2E test found and fixed a first-run crash (missing mirrors folder), unlogged error causes, and 5 UI issues (08-testing.md §4).
- 2026-12-24: Single-process design → web + worker processes (isolates the UI from backups).
- 2026-12-24: Backend switched Python/Django → TypeScript/Node/Express + React/Vite, based on the owner's demonstrated expertise.
- 2026-12-24: Agent instructions moved from CLAUDE.md to AGENTS.md (tool-neutral). CLAUDE.md is now a two-line import shim. Status moved to docs/PROJECT_STATUS.md. SRS renamed to docs/01-srs.md.
