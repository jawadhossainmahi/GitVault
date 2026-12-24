# GitVault — Technology Evaluation (Phase 4)

| Field | Value |
|---|---|
| Version | 1.1 |
| Date | 2026-12-24 |
| Status | Decided 2026-12-24. v1.1: D2/D5 re-decided from the owner's actual expertise (D12 supersedes D11) |
| Input | [SRS v1.0](01-srs.md) |

Each decision below lists the options considered, how they compare against SRS requirements, a recommendation, and its trade-offs. Decisions marked **⏳ depends on owner** need information only the owner has (mainly which languages they know).

---

## 0. Decision criteria

Weighted from the SRS and the owner's priorities (daily-reliance tool, single user, local Docker):

| Criterion | Why it matters | Weight |
|---|---|---|
| **Correctness of Git operations** | FR-SYNC-2/3/6, NFR-REL-1: a wrong push can destroy history | Very high |
| **Reliability / crash safety** | NFR-REL-3, FR-RETRY-4 | Very high |
| **Security** | NFR-SEC-1..8: tokens for company repos | High |
| **Owner's familiarity** | The owner writes and maintains all code | High |
| **Simplicity / few moving parts** | Single user; project rule: avoid overengineering | High |
| **Testability** | NFR-MNT-2: every §6 sync rule must be tested | High |
| **Footprint** | Runs on a personal PC all the time | Medium |
| **Future growth** | NFR-MNT-1 (other providers), possible move to a server | Medium |

---

## D1. How GitVault performs Git operations

This is the most important decision: the sync engine's correctness depends on it.

| Option | Description | Pros | Cons |
|---|---|---|---|
| **A. Git CLI** (call the `git` program) | Run `git fetch`, `git push`, `git merge-base` as subprocesses | The reference implementation: complete, battle-tested, exactly the behaviour GitHub expects. Supports every feature we need (fast-forward checks, `--atomic` push, protocol v2, partial pushes for chunking). Easy to debug: you can run the same command by hand. LFS detection via `git-lfs` later | Must parse text output; subprocess management; must pass credentials carefully (never in argv or URL) |
| **B. libgit2 bindings** (pygit2, git2-rs, LibGit2Sharp) | A C library with language bindings | In-process, structured API | Lags behind the CLI on features and edge cases; native dependency complicates builds; credential callbacks vary by binding |
| **C. Pure-language re-implementations** (go-git, dulwich, JGit, isomorphic-git) | Git rewritten in another language | No external binary; structured API | Not the reference implementation. Gaps and performance issues show up in exactly the edge cases a backup tool must get right (large pushes, unusual repos). A subtle bug here can silently produce a wrong backup |

**Recommendation: A, the Git CLI**, wrapped in a small adapter module (`GitRunner`) that:
- runs a pinned Git version installed in the Docker image
- passes credentials through the environment to a Git credential/askpass helper, **never** in URLs, command arguments or `.git/config` (NFR-SEC-2)
- sets `GIT_TERMINAL_PROMPT=0` so Git can never hang waiting for input
- enforces timeouts and captures exit codes and stderr for failure classification (§7 of the SRS)

**Trade-off accepted:** output parsing. This is mitigated by using machine-friendly commands (`git rev-parse`, `git merge-base --is-ancestor`, `git ls-remote`, `git push --porcelain`) whose output is stable and designed for scripts.

**Why this matters:** with option C, if the library has a bug in push negotiation, your backup may be wrong and you won't know. With the CLI, GitVault behaves exactly like the Git you use every day.

---

## D2. Backend language and framework ⏳ depends on owner

All three candidates below can meet the SRS. The deciding factor is **which one you already know**: you will write, debug and maintain this code for years.

| Criterion | **Python** (FastAPI or Django) | **Go** (standard library + small router) | **TypeScript / Node.js** (Fastify or NestJS) |
|---|---|---|---|
| Running `git` subprocesses | Good (`subprocess`, `asyncio`) | Excellent (`os/exec`, context timeouts) | Good (`child_process`) |
| Background work + web server in one process | Good (asyncio or threads) | Excellent (goroutines) | Good (event loop) |
| Database + migrations | Excellent (SQLAlchemy + Alembic, or Django ORM) | Good (sqlc / database/sql + goose or migrate) | Good (Drizzle, Prisma, Kysely) |
| Crypto (AES-GCM, Argon2id) | `cryptography`, `argon2-cffi` | Standard library + `x/crypto` | Node `crypto` + `argon2` |
| Docker image size | ~60–150 MB | ~20–40 MB (static binary + git) | ~80–200 MB |
| Memory when idle | ~50–100 MB | ~10–30 MB | ~50–100 MB |
| Dependencies needed | Moderate | Fewest | Most (npm ecosystem) |
| Speed of development | Fastest | Moderate (more verbose) | Fast |
| Type safety | Optional (type hints + mypy) | Strong, compile-time | Strong (TypeScript) |
| Shares a language with the frontend | No | No | Yes |

**Recommendation, conditional on your experience:**
- **You know Python well → Python + FastAPI.** Fastest to build, excellent database tooling. Use type hints and mypy from day one.
- **You know Go, or want a very lean, robust daemon → Go.** Best fit technically for a long-running background service: tiny footprint, strong concurrency, single binary, very few dependencies.
- **You mostly know JavaScript/TypeScript → TypeScript + Fastify.** One language across backend and frontend.
- **You know none of these well:** pick **Python**. It has the gentlest learning curve, and the architecture still fits.

Not recommended for this project: **Java/Spring** and **C#/.NET**. Both are capable, but heavier in memory and image size than this personal tool needs, unless you already know one of them deeply.

---

## D3. Database

| Option | Pros | Cons |
|---|---|---|
| **A. SQLite** (WAL mode) | No extra container; the database is one file in a volume; transactional (ACID), so it meets NFR-REL-3; backing it up is a file copy (NFR-POR-2); easily handles 50 jobs and years of run history | One writer at a time (fine for one user and a handful of background runs); not suited to multi-user scale |
| **B. PostgreSQL** | Industry standard; excellent concurrency; rich types | A second container to run, update and back up; more memory; overkill for a single user |
| **C. MySQL / MariaDB** | Widely used | Same overhead as Postgres with no advantage here |
| **D. JSON/YAML files** | Simplest | No transactions or crash safety; run history and queries become painful. Fails NFR-REL-3 |

**Recommendation: A, SQLite**, with WAL mode, foreign keys enforced and versioned migrations (NFR-MNT-3).

**Future-proofing:** keep SQL standard and go through a data-access layer. If GitVault ever becomes multi-user, moving to PostgreSQL is a contained change.

---

## D4. Scheduling and background execution

| Option | Pros | Cons |
|---|---|---|
| **A. In-process scheduler loop + database-backed run table** | No extra services. Schedule state (`next_run_at`) lives in the database, so restarts and catch-up (FR-SCHED-3) come naturally. One active run per job is enforced in the database (FR-SYNC-10) | We write ~100–200 lines of scheduling code ourselves |
| **B. Scheduling library** (APScheduler, robfig/cron, node-cron) | Ready-made cron parsing | Most keep schedule state in memory or their own store; catch-up semantics differ from our "run once" rule; another dependency to understand |
| **C. External queue** (Redis + Celery / BullMQ / Asynq) | Scales to many workers | Extra container and failure modes; solves a scale problem we don't have |
| **D. Host cron / systemd timers** | Battle-tested | Lives outside the container (breaks CON-2 portability); no UI integration |
| **E. Workflow engine** (Temporal) | Durable workflows | Massive overengineering for this project |

**Recommendation: A.** In simplified form, every ~30 seconds the loop runs:

```
1. SELECT jobs WHERE enabled AND next_run_at <= now AND no active run
2. For each: insert a run (state=Queued), set next_run_at = next slot AFTER now
   (this is what makes catch-up run once, not once per missed slot)
3. A small worker pool (FR-SCHED-4) takes Queued runs and executes them
4. On startup: mark any run still "Running" as Interrupted (FR-RETRY-4)
```

A small cron-expression parsing library is acceptable if custom schedules need cron syntax. The *state* still stays in our database.

---

## D5. Frontend approach

| Option | Pros | Cons |
|---|---|---|
| **A. Server-rendered HTML + HTMX** (plus a small CSS framework) | One codebase and one deployable; no JavaScript build toolchain; session cookies + CSRF are simple and secure (NFR-SEC-4); live status updates via partial refreshes; very few dependencies | Less suited to highly interactive UIs; fewer ready-made components |
| **B. SPA** (React, Vue or Svelte) + JSON API | Rich interactivity; large ecosystems; strong portfolio value | Two codebases and a build pipeline; more security surface (API auth, CORS, CSRF for cookie auth); many npm dependencies to keep updated |
| **C. SPA without a framework (vanilla JS)** | No dependencies | Becomes hard to maintain as the UI grows |

GitVault's UI is mostly forms (credentials, jobs, mappings), tables (runs) and a status dashboard. That is exactly where option A shines.

**Recommendation: A, server-rendered + HTMX**, *unless* you already know a SPA framework well and want to practise it. Either way, business logic lives in a service layer independent of the UI, and Phase 8 still defines a clear HTTP contract.

---

## D6. GitHub authentication method

| Option | Fits GitVault? | Notes |
|---|---|---|
| **A. Fine-grained Personal Access Token** | ✅ Best | Least privilege: per-repo selection, read-only for sources, contents write for destinations (NFR-SEC-7). Expiry dates support FR-CRED-4. Scoped to one owner, which is why the SRS allows multiple credentials (CON-8). Orgs may require approval (CON-9) |
| **B. Classic PAT** | ⚠️ Fallback | Broad scopes (the `repo` scope covers all your repos). Supported for orgs that don't allow fine-grained tokens, with a warning in the UI |
| **C. GitHub App** | ❌ Not for sources | Must be installed on the source org by an org admin, which you usually aren't for employer/client orgs |
| **D. OAuth App** | ❌ Not for v1 | Also needs org approval for org repos; adds an OAuth flow and callback handling with no benefit over A for a single user |
| **E. SSH deploy keys** | ❌ | Per-repo, needs admin rights on the source repo; no API access for discovery |

**Recommendation: A, with B as a documented fallback.** HTTPS transport only (no SSH key management in v1).

---

## D7. Security building blocks

| Need | Recommendation | Alternatives rejected |
|---|---|---|
| Encrypt tokens at rest (NFR-SEC-1) | **AES-256-GCM** (authenticated encryption) via the language's standard or most trusted crypto library. Each stored secret records a key ID so the master key can be rotated later | Homemade crypto (never); AES-CBC without authentication (tamperable); OS keyring (not available inside a container) |
| Master key storage | **Docker secret / file mounted read-only**, path given by environment variable; generated at first setup; never in the image, database or Git | Hard-coded key; key stored in the same database it protects |
| Password hashing (NFR-SEC-5) | **Argon2id** | bcrypt (acceptable fallback); SHA-256 (too fast, unsafe for passwords) |
| Sessions | Server-side session, cookie `HttpOnly`, `SameSite=Strict`, CSRF token on every form, `Host`/`Origin` allow-list (NFR-SEC-4) | JWT in localStorage (vulnerable to XSS theft; no benefit for a single server) |

---

## D8. Packaging and runtime

| Decision | Recommendation |
|---|---|
| Container build | Multi-stage Dockerfile; slim base image (Debian-slim; Alpine is acceptable but has occasional Git/locale quirks); pinned Git version |
| Orchestration | Docker Compose: one service, named volumes `gitvault-data` and `gitvault-mirrors`, secret file for the master key |
| Network | `ports: ["127.0.0.1:8080:8080"]` (NFR-SEC-3) |
| User | Non-root user inside the container (NFR-SEC-6) |
| Health | Built-in `/healthz` endpoint + Docker `HEALTHCHECK` (NFR-OBS-2) |
| Restart | `restart: unless-stopped`, so GitVault comes back after a PC reboot and catch-up runs |

---

## D9. Testing strategy and tools

Tool names depend on D2; the strategy does not.

| Layer | What is tested | How |
|---|---|---|
| Unit | Sync decision logic (§6 rules), failure classification, scheduling math, branch-mapping validation, loop detection | Pure functions, no network |
| Git integration | Every §6 scenario against **real Git** | Local bare repositories created in temp directories act as "GitHub". The tests force-push, delete branches and so on, then assert GitVault's behaviour. Fast, offline, deterministic |
| GitHub API | Discovery, permission checks, error mapping (401/403/404/429/5xx) | Recorded/mocked HTTP responses |
| End-to-end (manual or optional) | Full flow against a throwaway GitHub account and test repos | Before each release; covers SRS §10 acceptance criteria |
| Security | Secrets never in logs or DB in plain text | Automated test that greps logs and the DB file for a known fake token |

**Key insight:** because D1 uses the real Git CLI, the integration tests exercise exactly the code paths used in production.

---

## D10. Logging

**Recommendation:** structured (JSON) logs to stdout, which Docker collects, plus run step logs stored per run in the database for the UI (FR-MON-4). A central redaction filter scrubs anything that looks like a token (`ghp_`, `github_pat_`, `Authorization:` headers) as defence in depth.

---

## Summary

| # | Decision | Recommendation | Status |
|---|---|---|---|
| D1 | Git operations | Git CLI behind a `GitRunner` adapter | Decided |
| D2 | Backend language | **TypeScript on Node.js LTS + Express 5** (see D12) | Decided |
| D3 | Database | SQLite (WAL) + versioned migrations | Decided |
| D4 | Scheduling | In-process loop + DB-backed run table | Decided |
| D5 | Frontend | **React + Vite SPA (Tailwind, shadcn/ui)** (see D12) | Decided |
| D6 | GitHub auth | Fine-grained PAT (classic PAT fallback), HTTPS | Decided |
| D7 | Security primitives | AES-256-GCM, Argon2id, server sessions + CSRF | Decided |
| D8 | Packaging | Multi-stage Docker, Compose, localhost bind, non-root | Decided |
| D9 | Testing | Real-Git integration tests on local bare repos | Decided |
| D10 | Logging | Structured logs + per-run DB logs + redaction | Decided |

**Resulting shape (preview of Phase 5):** one Docker image run as two Compose services: `web` (Express API that also serves the built React app) and `worker` (scheduler loop, worker pool and sync engine driving the Git CLI). They share SQLite and the master key; only the worker mounts the mirror cache. No Redis, no separate database server, no message broker.

---

## D11. ~~Decision on D2 and D5 (delegated by owner)~~ (superseded by D12)

**Chosen: Python + Django, with server-rendered templates + HTMX.**

The owner's language experience is unknown, so the choice optimizes for the lowest learning curve and the fewest security components the owner must build themselves.

**Why Python:** the gentlest learning curve of the candidates, excellent subprocess and crypto libraries, and readable code for a tool the owner will maintain for years.

**Why Django over FastAPI.** FastAPI was the D2 default, but D5 chose server-rendered pages, which changes the balance:

| Needed by SRS | Django | FastAPI |
|---|---|---|
| Login, sessions (FR-ACC-1..3) | Built in | Assemble from third-party pieces |
| CSRF protection (NFR-SEC-4) | Built in, on by default | Build yourself |
| `ALLOWED_HOSTS` / Host-header check (DNS rebinding) | Built in | Build yourself |
| Argon2id password hashing (NFR-SEC-5) | Built in (enable `Argon2PasswordHasher`) | Add a library and wire it up |
| Migrations (NFR-MNT-3) | Built in | Add Alembic |
| HTML templates + forms with validation | Built in | Add Jinja2 + a forms library |

Every "build yourself" row in the FastAPI column is a place a security mistake can happen. Django ships those parts written and reviewed by experts.

**Costs accepted:**
- Django is heavier than FastAPI. That doesn't matter for one user.
- Django is synchronous by default. That doesn't matter either: slow Git work happens in the worker process, not in web requests.
- The scheduler runs as a **separate process** (a Django management command) instead of inside the web server. This is better: a web-server restart never kills a running backup, and a crashing backup never takes down the UI. D4's design is unchanged; the DB-backed run table already works across processes.

**Adjustments to other decisions:**
- **D3:** SQLite is shared by two processes. Use WAL mode and a busy timeout. Supported and fine at this scale.
- **D8:** Docker Compose runs the same image as two services, `web` and `worker`. Both read the master key; only `worker` mounts `gitvault-mirrors`.

**Supporting libraries (kept minimal, versions pinned in Phase 10):** `httpx` (GitHub API), `cryptography` (AES-256-GCM), `argon2-cffi` (used by Django's hasher), `pytest` + `pytest-django` (tests), `ruff` (lint/format), `mypy` + `django-stubs` (type checking), `gunicorn` (production web server). HTMX is one JavaScript file served locally, with no build step.

**Revisit trigger:** if the owner turns out to know Go or TypeScript well and strongly prefers it, revisit before Phase 10. Phases 5–9 are language-neutral enough that switching would cost little before then.


---

## D12. Revised decision on D2 and D5, based on the owner's expertise (supersedes D11)

**Owner's instruction:** use the technology I'm expert in, unless it is unsafe or unsuitable long-term; in that case choose the best alternative.

### Evidence (owner's GitHub, reviewed 2026-12-24)

| Skill | Evidence | Level |
|---|---|---|
| TypeScript + React | React 19, Next.js 16, Vite, Tailwind, shadcn/ui, zod, react-hook-form, TanStack Table, Vitest. Most recent and most numerous projects | **Strongest, current** |
| Node.js + Express + MongoDB | MERN projects, Express REST APIs with validation and JWT (2023–2024) | Solid, somewhat older |
| PHP / Laravel | Laravel 12 + Livewire + Reverb (2026); older PHP MVC | Solid, secondary |
| Python | Small FastAPI practice projects | Beginner |
| C++, Flutter | Coursework / practice | Not relevant here |

### Each known technology, checked for safety and long-term fit

| Technology | Verdict | Reasoning |
|---|---|---|
| **TypeScript** | ✅ Use | Strong typing suits a correctness-critical sync engine. One language across the whole project |
| **Node.js (LTS)** | ✅ Use | Reliable for long-running processes; good `child_process` support for the Git CLI; built-in `crypto` covers AES-256-GCM. Use only LTS releases |
| **Express 5** | ✅ Use | Stable, extremely widely deployed, long-lived; the owner knows it. Security pieces are added explicitly (see the hardening list below) |
| **React + Vite + Tailwind + shadcn/ui** | ✅ Use | The owner's strongest skill; Vite builds static files that Express serves, with no extra server at runtime |
| **zod, react-hook-form, TanStack Table/Query, Vitest** | ✅ Use | Already known; fit forms, run tables, validation and tests |
| **Next.js** | ❌ Not for this project | (1) Designed around serverless/edge request handling; GitVault's core is long-running background work and Git subprocesses, which belong outside it anyway. (2) Fast-moving majors and router changes create long-term maintenance churn. (3) Its server-side features (middleware, React Server Components) have had critical security vulnerabilities, including an authorization bypass and a remote-code-execution flaw in 2025. That is attack surface a local tool holding company tokens doesn't need. A plain Vite SPA avoids it |
| **MongoDB** | ❌ Replace with SQLite | Needs a separate server container. GitVault's data is relational (credential → job → mapping → run → branch result) and needs transactions. SQLite fits better (D3) |
| **Supabase** | ❌ | Hosted service: tokens and backup metadata would leave the owner's machine. Contradicts the local, self-hosted design |
| **JWT in localStorage** (used in MERN projects) | ❌ Replace | Can be stolen by any XSS. Use an HttpOnly, SameSite=Strict session cookie backed by a session table instead |
| **bcryptjs** (used in MERN projects) | ⚠️ Replace | Pure-JS bcrypt is acceptable but slower and weaker than the SRS target; use **Argon2id** (`@node-rs/argon2` or `argon2`) |
| **Laravel** | ✅ Safe, but runner-up | Excellent and batteries-included (auth, CSRF, scheduler, database queues). Not chosen because the owner's depth in TypeScript is clearly greater, and PHP in Docker needs extra pieces (PHP-FPM + web server + queue worker) |

### Final stack

| Layer | Choice |
|---|---|
| Language | TypeScript (strict mode) everywhere |
| Runtime | Node.js, current LTS, pinned in the Docker image |
| API server | Express 5 + zod request validation + `helmet` |
| Frontend | React + Vite + Tailwind + shadcn/ui; TanStack Query for data fetching and live status polling; react-hook-form + zod for forms |
| Database | SQLite via `better-sqlite3` (WAL, busy timeout, foreign keys on) |
| Data access + migrations | Drizzle ORM + drizzle-kit (TypeScript-first, lightweight, plain SQL migrations), so no heavy ORM |
| Worker | Separate Node process running the D4 scheduler loop, worker pool and sync engine |
| Git | `git` CLI via `child_process.spawn` (never `exec` with a shell string), wrapped in `GitRunner` (D1) |
| GitHub API | Built-in `fetch` (no SDK required); `@octokit/rest` only if it saves significant code |
| Crypto | Node `crypto` AES-256-GCM; Argon2id for the password |
| Tests | Vitest (unit + real-Git integration on local bare repos) |
| Code layout | npm workspaces monorepo, e.g. `apps/web`, `apps/server`, `apps/worker`, `packages/core` (sync engine, domain, DB schema). Finalized in Phase 5/6 |

### Hardening the owner must build in (Express has fewer built-ins than Django)

1. **Sessions:** random 256-bit session ID in an `HttpOnly; SameSite=Strict; Path=/` cookie; only a hash of it stored in SQLite; expiry and rotation on login.
2. **CSRF:** SameSite=Strict cookie, plus `Origin` header verification on every state-changing request, plus JSON-only bodies. This is OWASP's recommended approach for same-origin SPAs.
3. **DNS rebinding:** reject requests whose `Host` header isn't an allow-listed localhost name.
4. **Input validation:** every request body, query and parameter goes through a zod schema.
5. **Subprocess safety:** always `spawn(cmd, argsArray)`, never a shell. Validate branch names and repo URLs before they reach Git.
6. **Login rate limiting** for the single account.

### Main risk of this stack: npm supply chain

The npm ecosystem has had several large malicious-package incidents. Mitigations, required from day one:
- keep dependencies few (the list above is close to complete)
- commit `package-lock.json`; install with `npm ci` in Docker
- disable install scripts by default (`ignore-scripts=true` in `.npmrc`), allowing them only for packages that need native builds
- enable Dependabot/Renovate alerts; run `npm audit` in CI
- review any new dependency before adding it

### Consequences

- D3, D4, D6–D10 are unchanged.
- D8: the `web` service is the Express server, which also serves the built React files from the same origin (no CORS needed).
- D9: Vitest replaces pytest. The real-Git integration strategy is unchanged.
