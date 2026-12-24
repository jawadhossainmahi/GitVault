# GitVault — High-Level Architecture (Phase 5)

| Field | Value |
|---|---|
| Version | 1.0 |
| Date | 2026-12-24 |
| Status | Approved by owner (2026-12-24); §13 questions resolved in 04-module-design.md |
| Inputs | [SRS v1.0](01-srs.md), [Technology Evaluation v1.1](02-technology-evaluation.md) |

Diagrams use Mermaid. They render on GitHub; in VS Code, install "Markdown Preview Mermaid Support".

---

## 1. Architectural style

**A modular monolith split into two processes, built with ports and adapters.**

| Term | What it means here | Why |
|---|---|---|
| **Modular monolith** | One codebase, one Docker image, cleanly separated modules. No microservices | Single user, single machine. Microservices would add network calls, deployments and failure modes with no benefit |
| **Two processes** | `web` (HTTP API + UI) and `worker` (scheduler + backups) | A UI crash never stops a backup, and a stuck backup never freezes the UI |
| **Ports and adapters** (hexagonal) | Core logic talks to the outside world (Git, GitHub, database, clock, crypto) only through interfaces ("ports"). Concrete implementations ("adapters") plug in | The sync rules can be unit-tested with fakes, and integration-tested against real Git, without GitHub. It also satisfies NFR-MNT-1: GitLab later means a new adapter, not a rewrite |

**Practical example of ports and adapters:**

```ts
// Port: what the sync engine needs, defined in core
interface GitProvider {
  getRepository(ref: RepoRef, cred: Credential): Promise<RepoInfo>; // visibility, permissions, owner
  listBranches(ref: RepoRef, cred: Credential): Promise<Branch[]>;
}

// Adapter: the real implementation, kept outside the domain logic
class GitHubProvider implements GitProvider { /* calls api.github.com */ }

// In tests
class FakeProvider implements GitProvider { /* returns canned data */ }
```

The sync engine only knows `GitProvider`. It has no idea GitHub exists.

---

## 2. System context (C4 level 1)

Who and what GitVault interacts with.

```mermaid
flowchart LR
    owner([Owner<br/>browser on own PC])
    gv[["GitVault<br/>(Docker on owner's PC)"]]
    ghapi[(GitHub REST API<br/>api.github.com)]
    ghsrc[(Source repos<br/>orgs / own account)]
    ghdst[(Destination repos<br/>own / shared)]

    owner -- "HTTP on 127.0.0.1<br/>session cookie" --> gv
    gv -- "HTTPS + token<br/>discovery, permissions,<br/>token validation" --> ghapi
    gv -- "git fetch (HTTPS, read-only token)" --> ghsrc
    gv -- "git push, fast-forward only<br/>(HTTPS, write token)" --> ghdst
```

GitVault has **no inbound access from the network**. Everything is outbound to GitHub, and the UI is reachable only from the same PC.

---

## 3. Containers (C4 level 2)

What runs inside Docker.

```mermaid
flowchart TB
    browser([Browser])

    subgraph compose["docker compose (one image, two services)"]
        subgraph web["web service (Node)"]
            spa["React app (static files)"]
            api["Express API<br/>auth · credentials · repos · jobs · runs"]
        end
        subgraph worker["worker service (Node)"]
            sched["Scheduler loop<br/>(every 30 s)"]
            pool["Worker pool<br/>(claims queued runs)"]
            engine["Sync engine"]
            gitcli["git CLI<br/>(child processes)"]
        end
        db[("SQLite<br/>volume: gitvault-data")]
        mirrors[("Bare mirror repos<br/>volume: gitvault-mirrors")]
        key{{"Master key<br/>read-only secret file"}}
    end

    github[(GitHub)]

    browser -- "127.0.0.1:8080" --> api
    api -- serves --> spa
    api <--> db
    sched <--> db
    pool <--> db
    pool --> engine --> gitcli
    gitcli <--> mirrors
    gitcli -- HTTPS --> github
    api -- "discovery / validation" --> github
    api -. reads .-> key
    worker -. reads .-> key
```

| Container | Responsibilities | Writes to DB | Network |
|---|---|---|---|
| **web** | Serves the React app; REST API; login and sessions; credential encryption on save; repo and branch discovery; job validation; "Run now" requests a run | Config (credentials, jobs, mappings), sessions, audit log, **queued** runs | Inbound from 127.0.0.1; outbound to `api.github.com` |
| **worker** | Scheduler; claiming and executing runs; the sync engine; retries; crash recovery; history cleanup | Run state, run results, step logs, `next_run_at` | Outbound to `github.com` and `api.github.com` only |
| **SQLite** | All persistent state except mirrors | — | — |
| **Mirrors** | One bare Git repo per *source repository*, used as a fetch cache | — | — |
| **Master key** | 32-byte key for AES-256-GCM | — | — |

---

## 4. How web and worker communicate

**Through the database only. No direct calls, no message broker.**

```mermaid
sequenceDiagram
    participant U as Owner
    participant W as web
    participant D as SQLite
    participant K as worker

    U->>W: Click "Run now" on job 7
    W->>D: INSERT run (job 7, state=queued, trigger=manual)
    W-->>U: 202 Accepted (run id)
    loop every 2 s
        K->>D: Atomically claim one queued run
    end
    K->>D: state=running, steps…, state=succeeded
    loop UI polls every 2–3 s while a run is active
        U->>W: GET /api/runs/:id
        W->>D: SELECT run
        W-->>U: current state
    end
```

**Why the database is the "queue":**
- **Crash-safe:** a queued run survives restarts of either process.
- **No extra infrastructure:** polling an indexed SQLite table every 2 seconds costs almost nothing.
- **One source of truth:** the UI reads exactly what the worker wrote.

**Atomic claiming.** Two worker threads must never take the same run. One SQL statement does the claim, so it can't race:

```sql
UPDATE runs SET state = 'running', started_at = :now
WHERE id = (
  SELECT r.id FROM runs r
  WHERE r.state = 'queued' AND r.not_before <= :now
    AND NOT EXISTS (                       -- FR-SYNC-10 + shared-mirror lock (§7)
      SELECT 1 FROM runs a JOIN jobs ja ON ja.id = a.job_id
      WHERE a.state = 'running'
        AND (a.job_id = r.job_id OR ja.source_repo_id = (SELECT source_repo_id FROM jobs WHERE id = r.job_id))
    )
  ORDER BY r.not_before LIMIT 1
)
RETURNING *;
```

Exact SQL comes in Phase 7. The point is that claiming is a single atomic database operation.

---

## 5. Components (C4 level 3)

### 5.1 Code layout (npm workspaces)

```
gitvault/
├── apps/
│   ├── web/        React + Vite UI (pages, components, API client)
│   ├── server/     Express: routes, middleware, wiring
│   └── worker/     Entry point: scheduler loop, worker pool, crash recovery
├── packages/
│   └── core/       All business logic, shared by server and worker
│       ├── domain/        Entities, rules, the §6 sync decision. Pure, no I/O
│       ├── ports/         Interfaces: GitProvider, GitRunner, Clock, SecretCipher, repositories
│       ├── adapters/      github/, git/ (GitRunner + askpass), crypto/, db/ (Drizzle)
│       ├── services/      Use cases: CredentialService, JobService, SyncEngine, Scheduler, ...
│       ├── errors/        Failure categories (SRS §7) + classifiers
│       └── logging/       Structured logger + secret redaction
├── docker/         Dockerfile, compose.yaml, askpass helper
└── docs/
```

### 5.2 Dependency rule

```mermaid
flowchart LR
    webapp[apps/web] -- "HTTP only" --> server[apps/server]
    server --> services
    workerapp[apps/worker] --> services
    services --> domain
    services --> ports
    adapters -. implements .-> ports
    server -. wires .-> adapters
    workerapp -. wires .-> adapters
    domain:::pure
    classDef pure fill:#e8f5e9,stroke:#2e7d32
```

- **`domain` depends on nothing.** Sync decisions, mapping validation and loop detection are pure functions, which makes them the easiest code to test thoroughly.
- **`services` depend on `domain` + `ports`**, never on concrete adapters.
- **Apps wire it together** (dependency injection by hand: plain constructors, no DI framework).
- **`apps/web` never imports `core`.** It talks to the server over HTTP. Shared zod schemas for API types live in a tiny `packages/contracts` package if needed (decided in Phase 8).

### 5.3 Core components

| Component | Responsibility | SRS |
|---|---|---|
| **AuthService** | Owner setup, login, Argon2id verification, session create/expire, login rate limiting | FR-ACC-*, NFR-SEC-5 |
| **CredentialService** | Validate a token with GitHub, encrypt/decrypt via `SecretCipher`, expiry warnings, rotation | FR-CRED-* |
| **DiscoveryService** | List repos and branches through `GitProvider`, with short-lived caching | FR-DISC-* |
| **JobService** | Create/edit jobs; validation: permissions, visibility, prefix rule, loop detection, duplicate destinations | FR-JOB-* |
| **Scheduler** | Tick loop: find due jobs, enqueue one run each, compute the next slot after now | FR-SCHED-1,3 |
| **RunQueue** | Atomic claim, concurrency limits, retry scheduling (`not_before`) | FR-SYNC-10, FR-SCHED-4, FR-RETRY-1 |
| **SyncEngine** | Executes a run: fetch, decide per mapping (§6), push, verify, detect LFS/submodules, record | FR-SYNC-*, FR-VER-* |
| **GitRunner** (adapter) | Spawns `git` safely: args array, env-only credentials, timeouts, captured output | D1, NFR-SEC-2 |
| **GitHubProvider** (adapter) | REST calls: repo info, permissions, branches, token metadata, rate-limit headers | D6 |
| **SecretCipher** (adapter) | AES-256-GCM encrypt/decrypt with key ID | NFR-SEC-1 |
| **ErrorClassifier** | Maps git stderr / HTTP status to SRS §7 categories and retry decisions | FR-RETRY-2,3 |
| **Recovery** | On worker start, marks orphaned `running` runs as `interrupted` and re-queues them | FR-RETRY-4 |
| **Housekeeping** | Deletes run history past retention; periodic mirror integrity check (`git fsck`) | FR-MON-5, FR-VER-3 |

---

## 6. Key flows

### 6.1 The backup run (core flow)

```mermaid
sequenceDiagram
    autonumber
    participant Q as RunQueue
    participant E as SyncEngine
    participant C as SecretCipher
    participant G as GitRunner (git CLI)
    participant M as Mirror (bare repo)
    participant S as Source repo (GitHub)
    participant T as Destination repo (GitHub)
    participant D as SQLite

    Q->>E: run claimed (job, mappings)
    E->>C: decrypt source + destination tokens (memory only)
    E->>G: ls-remote source (which branches exist, tips)
    G->>S: read refs
    E->>G: fetch mapped source branches into mirror
    G->>S: download new objects only
    G->>M: refs/vault/src/<branch> = source tip
    E->>G: ls-remote destination (current tips)
    G->>T: read refs
    E->>G: fetch destination tips into mirror (if objects missing)
    loop each branch mapping (independent)
        E->>E: decide(srcTip, dstTip, ancestry), SRS §6
        alt fast-forward or create
            E->>G: push <srcSha>:refs/heads/<dstBranch> (NO "+", never force)
            G->>T: upload missing objects, update ref
            E->>G: ls-remote destination → verify tip == srcSha
        else no change
            E->>E: record "up to date"
        else diverged / source branch missing / destination ahead
            E->>E: no push, mark Needs attention
        end
        E->>G: detect LFS / submodules at srcSha (local, mirror only)
    end
    E->>D: write per-branch results, final run state
    E->>E: discard plaintext tokens
```

**Three layers of protection against destroying history (NFR-REL-1):**

1. **Our decision logic** pushes only when the destination tip is an ancestor of the source tip (`git merge-base --is-ancestor`).
2. **The push itself has no `+` and no `--force`.** Even if our logic were wrong, GitHub rejects any non-fast-forward update.
3. **A race is still safe.** If a teammate pushes to the destination between our check and our push, GitHub rejects our push as non-fast-forward. We classify that as `DIVERGED`, and nothing is overwritten.

**About the `+` in the fetch step.** Fetching into the mirror uses a forced refspec (`+refs/heads/main:refs/vault/src/main`). That only affects GitVault's **private local cache**, which must reflect the source exactly, even after a force-push. That's how divergence gets detected. A `+` never appears in any command that writes to GitHub.

### 6.2 Creating a job (validation)

```mermaid
sequenceDiagram
    participant U as Owner
    participant W as web (JobService)
    participant P as GitHubProvider
    participant D as SQLite

    U->>W: Save job (source, destination, mappings, schedule, authorization note)
    W->>W: zod validation (shapes, branch-name syntax)
    W->>P: source repo info (source token): readable?
    W->>P: destination repo info (destination token): push permission? visibility? owner?
    W->>W: owned vs shared → enforce "gitvault/" prefix (FR-JOB-4)
    W->>W: public destination? → require explicit override (FR-JOB-7)
    W->>D: load all jobs → loop detection on repo+branch graph (FR-JOB-6)
    W->>D: duplicate destination branch across jobs? (FR-JOB-5)
    W->>P: does each destination branch already exist? If yes, is it related to the source? (FR-JOB-10)
    W->>D: INSERT job + mappings, next_run_at
    W-->>U: saved / validation errors (plain language)
```

Write permission is checked through the GitHub API (`permissions.push` on the repository). The first real push confirms it for certain, and a failure there is reported as `PERMISSION_DENIED`.

### 6.3 Scheduler tick and catch-up

```
every 30 s:
  due = jobs WHERE enabled AND next_run_at <= now
  for each job in due:
      if job has a queued/running run → skip (no pile-up)
      INSERT run(state=queued, trigger = (next_run_at < now - grace) ? 'catch_up' : 'scheduled')
      next_run_at = first schedule slot strictly AFTER now   ← why catch-up runs once
```

If the PC was off for three days with an hourly job, the first tick after start finds the job overdue, queues **one** run, and moves `next_run_at` to the next future hour.

### 6.4 Worker startup (crash recovery)

```
1. Open DB, run pending migrations? → NO: only the web process runs migrations
   (the worker waits until the schema version matches what it expects)
2. UPDATE runs SET state='interrupted' WHERE state='running'
3. For each interrupted run: INSERT a new queued run (trigger='recovery')
4. Remove stale lock files in mirrors (git *.lock left by a killed git process)
5. Start scheduler loop + worker pool
```

### 6.5 Retry

```
failure → ErrorClassifier → category
  transient (NETWORK, GITHUB_UNAVAILABLE, RATE_LIMITED):
      attempt < max → state='retrying', new queued attempt with not_before = now + backoff
                      (1 min, 5 min, 15 min; RATE_LIMITED waits until GitHub's reset time)
      else          → state='failed'
  permanent (AUTH_*, PERMISSION_DENIED, DIVERGED, ...):
      → 'failed' or 'needs_attention' immediately, no retry
```

---

## 7. Mirror cache design

| Decision | Choice | Reason |
|---|---|---|
| Granularity | One bare repo per **source repository**, shared by every job that uses it | Backing up the same source to two destinations downloads it once |
| Path | `/data/mirrors/<github-repo-id>.git` | GitHub's numeric repo ID survives repo renames and transfers; names don't |
| Ref layout | `refs/vault/src/<branch>` for source tips; `refs/vault/dst/<job-id>/<branch>` for destination tips | Separate namespaces: source and destination tips can never be confused |
| Concurrency | At most one active run per source repo (enforced in the claim query, §4) | Two `git fetch` processes on one repo can corrupt or lock it |
| Corruption | `git fsck` in housekeeping; on failure, delete and re-clone the mirror | The mirror is a disposable cache; GitHub is the source of truth |
| Backups of GitVault | Mirrors are **excluded**; back up only SQLite + master key | Mirrors can always be rebuilt |

---

## 8. Security architecture

### 8.1 Trust boundaries

```mermaid
flowchart LR
    subgraph host["Owner's PC"]
        subgraph browserz["Browser (untrusted: other sites can send requests)"]
            b([GitVault tab])
            evil([Malicious site in another tab])
        end
        subgraph container["Containers (trusted)"]
            web[web]
            wk[worker]
            git[git child process]
        end
        vol[("SQLite<br/>tokens encrypted")]
        keyf{{"master key file<br/>(read-only)"}}
    end
    gh[(GitHub)]

    b -- "B1: session cookie + Origin/Host checks" --> web
    evil -. "blocked: SameSite=Strict, Origin check" .-> web
    web --- vol
    wk --- vol
    keyf -.-> web
    keyf -.-> wk
    wk -- "B2: token via env to askpass only" --> git
    git -- "B3: TLS" --> gh
    web -- "B3: TLS" --> gh
```

| Boundary | Threat | Control |
|---|---|---|
| **B1** Browser → web | CSRF from malicious sites; DNS rebinding; XSS; brute-force login | SameSite=Strict cookie + Origin check + JSON-only API; Host allow-list; React escaping + strict Content-Security-Policy via helmet; login rate limit |
| **B2** worker → git process | Token leaking through argv (`ps`), URLs, `.git/config`, logs | Token passed only in the child's environment and read by an askpass helper; `GIT_TERMINAL_PROMPT=0`; output redaction |
| **B3** Containers → GitHub | Interception | HTTPS with certificate verification (never disabled) |
| **At rest** SQLite volume | Someone copies the database file | AES-256-GCM-encrypted tokens; master key stored in a separate file |
| **Port exposure** | LAN access to the UI | Published on `127.0.0.1` only |

### 8.2 Where plaintext tokens exist

| Place | When | Duration |
|---|---|---|
| Browser → web request | When the owner pastes a token | One request |
| web memory | Validation on save; discovery and job-validation calls | Per request |
| worker memory | During a run | Per run |
| git child-process environment | During a fetch/push | Per git command |
| **Never** | Database (plain), logs, URLs, command arguments, mirror config, API responses, the UI after saving | — |

### 8.3 Alternative considered: worker-only decryption

**Idea:** web holds only a *public* key (it can encrypt but not decrypt); only the worker can decrypt. A compromised web process could then not read stored tokens.

**Rejected for v1:** web needs plaintext tokens for repo discovery and job validation. Routing those through the worker would make the UI slow and complicated. Recorded here in case the threat model changes, for example if GitVault ever becomes reachable from a network.

### 8.4 STRIDE summary

| Threat | Example | Primary mitigation |
|---|---|---|
| **S**poofing | Another site acts as the owner | Session cookie (SameSite=Strict), Origin check, login |
| **T**ampering | Edited DB ciphertext | GCM authentication tag fails → decryption refused |
| **R**epudiation | "I never deleted that job" | Audit log (NFR-SEC-8) |
| **I**nformation disclosure | Token in logs or `ps` output | Redaction, env-only tokens, encryption at rest |
| **D**enial of service | Huge repo fills the disk | Disk-space check before fetch; per-command timeouts; concurrency limits |
| **E**levation of privilege | Branch name like `--upload-pack=evil` injected into git | `spawn` with an args array (no shell); strict branch-name validation; `--end-of-options` before user-provided refs where supported |

---

## 9. Deployment view

```mermaid
flowchart TB
    subgraph pc["Owner's Linux PC"]
        subgraph docker["Docker Engine"]
            webc["gitvault-web<br/>node dist/server.js<br/>user: gitvault (non-root)"]
            wkc["gitvault-worker<br/>node dist/worker.js<br/>user: gitvault (non-root)"]
            v1[("volume: gitvault-data<br/>/data/db/gitvault.sqlite")]
            v2[("volume: gitvault-mirrors<br/>/data/mirrors")]
            sec{{"secret: master.key"}}
        end
        port["127.0.0.1:8080"]
    end
    port --> webc
    webc --- v1
    wkc --- v1
    wkc --- v2
    sec -.-> webc
    sec -.-> wkc
```

- Both services use **restart: unless-stopped**, so they come back after a reboot and catch-up runs start.
- **Health checks:** web exposes `GET /healthz`; the worker writes a heartbeat timestamp to the DB, which web shows on the dashboard ("worker last seen 10 s ago"). If the worker dies, the owner sees it.
- **Migrations:** run only by web at startup. The worker refuses to start until the schema version matches.

---

## 10. Cross-cutting concerns

| Concern | Approach |
|---|---|
| **Configuration** | Environment variables validated with zod at startup; the process exits immediately with a clear message if anything is invalid |
| **Logging** | JSON to stdout with `runId`/`jobId`; a central redaction step for anything token-like; human-readable run steps stored in the DB for the UI |
| **Errors** | One `GitVaultError` type carrying an SRS §7 `category`, a safe user message and internal details; Express error middleware never leaks stack traces |
| **Time** | All timestamps stored in UTC; a `Clock` port so tests can control time (scheduler, retries, staleness) |
| **IDs** | Internal auto-increment IDs in the DB; GitHub numeric IDs stored for repos |
| **Validation** | zod at every boundary: HTTP input, env config, GitHub API responses |

---

## 11. How the architecture meets key requirements

| Requirement | Architectural answer |
|---|---|
| NFR-REL-1 (destination is old tip or new tip only) | Decision logic + no-force push + GitHub's server-side fast-forward check (§6.1) |
| NFR-REL-3 (crash safety) | DB-backed queue, atomic claim, startup recovery, SQLite transactions |
| NFR-REL-4 (no silent success) | Verification by `ls-remote` after every push; success only after verification |
| FR-SCHED-3 (catch-up once) | `next_run_at` advanced to the first slot after now (§6.3) |
| FR-SYNC-10 (one run per job) | Claim query (§4) |
| NFR-SEC-1/2 (secrets) | §8 |
| NFR-PERF-4 (responsive UI) | Backups run in a different process |
| NFR-MNT-1 (more providers later) | `GitProvider` port; the engine uses plain Git URLs |
| NFR-MNT-2 (testability) | Pure domain, ports for I/O, real-Git integration tests |

---

## 12. Decisions made in this phase

| ID | Decision | Alternatives rejected |
|---|---|---|
| A1 | Modular monolith, two processes | Single process (UI and backups affect each other); microservices (overkill) |
| A2 | Ports and adapters in `packages/core` | Logic in Express route handlers (untestable, ties logic to HTTP) |
| A3 | Database as the only web↔worker channel | HTTP between processes; Redis queue |
| A4 | One shared mirror per source repo, keyed by GitHub repo ID | Fresh clone per run (slow); a mirror per job (duplicate downloads) |
| A5 | Fast-forward-only push without `+`, plus verification | Decision logic alone (no defence in depth) |
| A6 | Only web runs migrations | Both processes (risk of racing migrations) |
| A7 | Symmetric master key shared by web and worker | Public-key split (§8.3), deferred |

## 13. Open questions for Phase 6 (detailed module design)

1. Exact retry limits and backoff values (proposed: 3 attempts at 1, 5 and 15 minutes).
2. Worker pool size default (proposed: 2 concurrent runs).
3. Chunked-push strategy for histories over 2 GB (detailed in Phase 9 with the engine prototype).
4. Disk-space threshold before fetching (proposed: refuse below 1 GB free).
