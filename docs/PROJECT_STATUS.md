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
| + | MySQL, glass UI, job delete, search | Done (2026-12-27): tests + E2E (light & dark) on MySQL | [12-mysql.md](12-mysql.md) |
| + | UI/UX redesign: design system, new navigation, modal system | Done (2026-12-27): E2E (light & dark, phone viewport, modal behaviour) | this file, Deviations |
| + | Live progress of running backups | Done (2026-12-28): 242 tests + E2E (light & dark) | [06-api-contract.md](06-api-contract.md) §9.4b |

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
- Phone access (2026-12-28, owner's request): `GITVAULT_LAN=true` opens GitVault to the home network; `npm start` prints the PC's LAN addresses. Off by default; accepted risk R11 in 09-security-audit.md.
- Self-hosted web app on the owner's PC, run with Node.js (`npm run setup` + `npm start`, settings in `.env`) or Docker, used in a browser at `127.0.0.1:<port>`.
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
- DB: **MySQL 8.0.16+ / MariaDB** (mysql2, pure JS) + Drizzle ORM / drizzle-kit migrations, configured Laravel-style (`DB_CONNECTION`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME`, `DB_PASSWORD`). Changed from SQLite 2026-12-27 at the owner's request; see 12-mysql.md.
- Worker: separate Node process with its own scheduler loop and a DB-backed run queue.
- GitHub auth: fine-grained PATs (classic fallback), HTTPS only.
- Security: AES-256-GCM, master key as a mounted secret file, Argon2id, HttpOnly SameSite=Strict session cookie (hashed in DB), Origin + Host checks, login rate limit.
- Supply chain: few deps, `npm ci`, `ignore-scripts` with no exceptions, Dependabot, audit. Runtime image has 1 native module (argon2); everything else is bundled.
- Packaging: one image, Compose services mysql + web + worker (+ phpMyAdmin with `--profile tools`), 127.0.0.1 bind, non-root, volumes `gitvault-mysql` / `gitvault-data` / `gitvault-mirrors`.
- Layout: npm workspaces: `apps/web`, `apps/server`, `apps/worker`, `packages/core`.
- Testing: Vitest; real-Git integration tests on local bare repos; a real local MySQL (throwaway `gitvault_test_*` databases).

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
- **UI design system** (2026-12-27, owner's design brief; replaces the earlier all-glass UI): semantic colour tokens per theme in `apps/web/src/index.css` (`bg-surface`, `text-muted`, `border-line`, `text-accent`, ...), Inter + JetBrains Mono self-hosted (`@fontsource-variable/*`, CSP `font-src 'self'`; Vite never inlines fonts as `data:`), **frosted-glass panels** (2026-12-27, owner's follow-up): translucent `glass` / `glass-strong` / `glass-side` / `glass-bar` utilities over a fixed soft colour field (`body::before`), solid fallback when blur is unsupported or the OS asks for reduced transparency. Radii 8/10/14 px controls, 16 px cards, 20 px dialogs. Icons are Lucide (`lucide-react`) behind the existing `<Icon name>` API (GitHub mark stays a custom path: Lucide ships no brand icons). Page changes animate with Motion (`AnimatePresence mode="wait"`, `domAnimation` only, honours reduced motion); nav, tab and filter highlights slide via a measured indicator (`useSlidingIndicator`), not Motion's shared layout, so they never lag behind content that moves. Note: list `-webkit-backdrop-filter` before `backdrop-filter`, or the CSS minifier drops the standard one and Chrome shows no blur. Theme: system / light / dark, saved in localStorage, applied before first paint by `public/theme-init.js` (external file: the CSP forbids inline scripts). Light secondary text darkened from the brief's #747A75 to #6A706B to pass WCAG AA.
- **Movable Overview panels** (2026-12-28, owner's request): `components/dashboard-grid.tsx`, no drag-and-drop library. The layout is rows of 1–3 panels, saved in localStorage (`gitvault-dashboard-layout`). Panels in a row share the width by weight and wrap onto their own row when the window is too narrow for their minimum widths, so a split-screen window rearranges itself. Drag starts from the grab handle (mouse, touch, pen) or the panel's title strip (mouse). A dashed preview shows where the panel will land (beside a panel, or a new row). Escape cancels; the page auto-scrolls near the edges. Drops animate with FLIP (Web Animations API), skipped under reduced motion. Keyboard: arrow keys on the handle, with moves announced to screen readers. A *Reset layout* button appears once the layout differs from the default. Entrance: cards and page headers rise in with a short stagger (CSS only, `.animate-rise-in` + `--stagger`).
- **Navigation** follows the brief, mapped onto existing features only: Overview (`/`), Repositories (`/jobs`), Backup history (`/runs`), Activity monitor (`/activity`: worker, running backups, audit log), GitHub accounts (`/credentials`), Backup policies (`/policies`: retention + the fixed safety rules), Security (`/security`: password, database export), Preferences (`/preferences`: theme, sidebar). `/settings` redirects to `/security`.
- **Modals stay on the native `<dialog>`** (not Radix): top layer (no z-index or clipping issues), inert background, Escape. `Modal` in `ui.tsx` adds sizes (380/520/720/900 px), sticky footer, backdrop rules (off for destructive dialogs), a busy lock, an unsaved-changes guard and focus restoration. `ConfirmDialog` replaced every `window.confirm()`; toasts (top-layer popover) replaced `alert()`. Menus are portalled with fixed positioning so tables can't clip them.
- **API addition**: job summaries include `branches` (source branch names) for the Repository table's Branch column.
- **API addition (charts)**: `GET /api/dashboard` gains `stats` (14-day finished runs, run totals, archived count) and there is a new `GET /api/jobs/:id/stats` (30 days). Read-only, additive. Charts are plain HTML/CSS (no chart library); outcome colours validated for colour-vision deficiency in both themes; every chart has a tooltip per day and a screen-reader table.
- **Encrypted ids in addresses** (2026-12-28, owner's request): jobs and runs carry a `ref` (`IdCodec`, AES-256 single block, key = HKDF of the master key); the UI links only with refs, and old numeric links are rewritten to the ref. The API still accepts numeric ids in paths (API clients, tests). This hides ids and counts; it is not access control. Run numbers ("Run #3") are still shown as human labels.
- **Job delete is permanent** (2026-12-27, owner's request): `DELETE /api/jobs/:id` removes the job and its history (refused while running); archive moved to `POST /api/jobs/:id/archive`. Destination repos are never touched.
- **No automatic pre-migration copy** since the MySQL switch: export before updating (documented).
- **Services use the concrete Drizzle stores** (no repository interfaces). They are tested against real SQLite, which is faster to write and catches more than mocks. Ports remain for everything external: git, GitHub, crypto, clock, disk.
- **No shadcn/ui CLI**: ~10 small Tailwind components in `apps/web/src/components/ui.tsx`, with the native `<dialog>` for modals. This avoids ~20 Radix packages for 8 screens.
- **`postinstall` removed**: better-sqlite3 13 ships prebuilt N-API binaries, so `ignore-scripts` needs no exception.
- **API error `details.reason` is now public** (was stripped) so the UI can tell `IDENTITY_CHANGE`, `STALE` and `IN_USE` apart. Reviewed in 09 F6.
- **Askpass helper ships in the image** (`dist/bin/git-askpass`) because `/tmp` is `noexec` in the hardened container. Outside Docker it is still written at startup.

## Pending Decisions
- Needs a real GitHub account: manual checks M1–M9 in 08-testing.md §5 (fine-grained PAT on collaborator repos, org approval, real stderr samples, LFS, >2 GB push).
- Needs a real git login: back up one of your own clones to a private GitHub repo over SSH (local source + git URL), and confirm the watcher picks up a `git pull`.
- Needs Docker: check M10 (`docker compose up -d --build`, health, persistence). **Expected to fail first:** `DB_HOST=mysql` is not loopback, so mysql2 refuses `caching_sha2_password` without TLS. Decide between TLS to the MySQL container and an explicit opt-in setting.
- Needs a Mac and a Windows PC: try the README setup and `docs/guide/autostart.md` (launchd agent; WSL2 + Startup script). Native Windows is unsupported (git env variables, process-group kill, graceful stop, case-sensitive local roots).
- Before exposing on a VPS: add a `GITVAULT_TRUST_PROXY` setting (10-deployment.md §7).
- Git: on `main`, pushed to https://github.com/jawadhossainmahi/GitVault (public).

## Change Log
- 2026-12-28: **Live progress while a backup runs.** The worker reports the stage (prepare, read branches, download, back up, verify), which branch ("main, 1 of 2") and git's own `--progress` numbers (objects, size, speed) into a new `runs.progress_json` column (migration 0001, display only, cleared when the run ends, late writes ignored, written at most every 0.8 s unless the stage changes). The DB stays the only web↔worker channel: the UI polls faster while a run is active. Run page: a stage stepper, a bar marked "about N%" (an estimate) and an elapsed clock. Repository page, repository list, history and Overview: a compact bar. Progress lines are kept out of stored error messages; a failing progress write never affects the backup. Tests: git progress parsing, the writer's throttling, phase order in the engine, the store and the CHECK constraint; E2E drives a running run from the database and watches the page follow it.
- 2026-12-28: **UI polish pass.** First run: a welcome panel (three steps, one button) replaces empty tiles and charts until the first job exists. Problem runs: amber *What to do* with *Change branch mapping* / *Run again* / *Open repository*; one timing line instead of four timestamps; a *Backup commit* column ("backup kept at X, source now at Y" for refused branches). Wizard: max ~900 px wide, summary beside the last step on wide screens, one schedule menu with *Custom…*. One date style everywhere (`date()`/`time()` in format.ts). Sentences in detail cards stack under their label. E2E checks the welcome panel and the run actions.
- 2026-12-28: **MariaDB fixed** (found on a friend's Windows PC with XAMPP's MariaDB 10.11). `REGEXP_LIKE()` in two CHECK constraints doesn't exist in MariaDB, so the first start created 3 tables and stopped; every later start then failed on `audit_log`. Now: portable `REGEXP` (column is utf8mb4_bin, so still case-sensitive); a half-finished first setup is detected and explained (never dropped automatically); MariaDB < 10.5 is refused with a clear message; startup prints the database's own error instead of just the failed SQL; MariaDB's CHECK error (errno 4025) is mapped to `ER_CHECK_CONSTRAINT_VIOLATED`. All tests pass on MySQL 8.0 and MariaDB 10.11.
- 2026-12-28: **"Whose code is this?"** replaces the free-text *Who authorized this backup?* in the wizard and the edit form: *My own code* (default, nothing to type) or *Someone else's code* with a required "who gave permission". The API is unchanged: own code is stored as `Me (my own code)`, and older jobs whose note starts with "Me" count as own code.
- 2026-12-28: **README shortened** (830 → about 280 lines): introduction, setup and a described list of all documents. The rest moved to one-topic pages in `docs/guide/` (first backup, autostart, GitHub access, phone, settings, updating and troubleshooting, Docker, how it works, security, development). User-facing instructions go in `docs/guide/`; the numbered documents stay design records.
- 2026-12-28: **Phone-friendly UI.** Below 768 px: bottom tab bar (Overview, Repos, New, History, More = the drawer), dialogs as bottom sheets, tables as cards (repositories open on a tap anywhere; edit/delete in a menu), one-line wizard progress with Back/Next always visible, two-column key figures. Touch screens get 40–48 px controls and 16 px inputs through the `touch:` variant and `tap` utility in `index.css`. Dashboard panels can't be dragged on phones. Fixed: Overview and repository pages were wider than the phone (hidden chart tables), and wide tables widened the page on tablets. E2E checks every screen at 360 px for overflow and control size.
- 2026-12-28: **Phone access.** `GITVAULT_LAN=true` (opt-in) listens on every interface and accepts this PC's own LAN addresses and `<hostname>.local` (re-read as they change). Any other host name is still refused. `npm start` prints the phone addresses and firewall help. Tests: config, address detection, Host/Origin policy. README section *Opening GitVault on your phone*.
- 2026-12-28: **README setup guide for Linux, macOS and Windows (WSL2)**, from an empty PC to automatic start (systemd user service, launchd agent, WSL Startup script). Recommends a dedicated `gitvault` MySQL user. Linux path verified on a fresh clone: install, service start, crash restart, clean stop. That test found that MySQL 8's default login failed on new installs: `allowPublicKeyRetrieval` is now on, for loopback hosts only (`isLoopbackHost`).
- 2026-12-28: **Movable Overview panels and entrance animation.** Drag any Overview panel beside another or onto its own row, with a snap preview and an animated drop. Widths adapt to the window, the layout is saved per browser, and *Reset layout* restores the default. Arrow keys work too. Cards and headers fade and rise in, staggered, after a page load. E2E: a real mouse drag, the layout kept after reload, a keyboard move, and reset.
- 2026-12-28: **Encrypted ids in URLs** (`/jobs/<22-char ref>`), codec + service tests, E2E checks that addresses never show a raw id. README: new section *How GitVault uses your GitHub credentials* (your PC's git login vs. a saved token, setup and checks; a URL alone is not enough).
- 2026-12-27: **Glass, motion, charts.** Frosted-glass panels, Lucide icons, softer radii, bolder titles; animated page transitions and sliding nav/tab/filter highlights. Overview: 8 KPIs (health, active/paused/archived, running/queued, next backup countdown, last success, commits backed up, success rate, needs attention), backups-per-day and commits-per-day charts, upcoming backups. Repository page: statistics strip + 30-day charts, and a "View details" action in the table. New stats queries tested; E2E full-page screenshots now grow the viewport so fixed layers cover the image.
- 2026-12-27: **UI/UX redesign** from the owner's design brief: design tokens (light/dark, Inter + JetBrains Mono), 232 px collapsible sidebar + 60 px top bar + mobile drawer, new sections (Activity monitor, Backup policies, Security, Preferences), compact Overview (system health, recent activity, needs attention, outcomes), fixed-layout tables where long paths truncate with tooltip + copy, one status vocabulary with icons (never colour alone), a modal system (sizes, sticky footer, unsaved-changes guard, busy lock, focus return), confirmation dialogs and toasts instead of browser dialogs, skeleton/empty/error states with retry. E2E extended: modal Escape/discard/focus, theme follows the OS, phone viewport without horizontal overflow, mobile drawer.
- 2026-12-27: **SQLite → MySQL** (owner's request; Laravel-style `DB_*` in `.env`, phpMyAdmin for browsing). The web process creates the database (utf8mb4_bin) and migrates; the worker waits for both. Partial indexes replaced by generated columns + unique indexes; writes serialized with `GET_LOCK` in transactions; all stores/services async. Settings backup is now a `.sql` data export. compose gains mysql + optional phpMyAdmin (untested). Old SQLite data and mirrors deleted with the owner's permission. **Glassmorphism UI** across all screens (light/dark checked in E2E screenshots). **Edit/Delete** on every job row and the job page (typed-name confirmation; backup repo untouched). **Search**: jobs (name/source/destination + health filter), runs (server-side: job name, error, `#id`), credentials.
- 2026-12-27: `.env` / `.env.example` for running without Docker (read automatically, never overrides real env vars), `npm run setup` (settings, data folder, master key) and `npm start` (web + worker together). Code defaults now suit a PC install (127.0.0.1, ./data); Docker keeps its own values. README rewritten with both ways to run. Verified on a fresh copy: setup → port change in .env → build → start → health → Ctrl+C.
- 2026-12-25: Local repository sources + git-URL destinations using the owner's git login; LocalWatcher; migration 0001 rebuilds repositories/jobs/runs (FKs off during migration, verified with foreign_key_check).
- 2026-12-24: Phases 10–14 done. The E2E test found and fixed a first-run crash (missing mirrors folder), unlogged error causes, and 5 UI issues (08-testing.md §4).
- 2026-12-24: Single-process design → web + worker processes (isolates the UI from backups).
- 2026-12-24: Backend switched Python/Django → TypeScript/Node/Express + React/Vite, based on the owner's demonstrated expertise.
- 2026-12-24: Agent instructions moved from CLAUDE.md to AGENTS.md (tool-neutral). CLAUDE.md is now a two-line import shim. Status moved to docs/PROJECT_STATUS.md. SRS renamed to docs/01-srs.md.
