# GitVault — Detailed Module Design (Phase 6)

| Field | Value |
|---|---|
| Version | 1.0 |
| Date | 2026-12-24 |
| Status | Approved by owner (2026-12-24), including §14 defaults |
| Inputs | [SRS v1.0](01-srs.md), [Technology Evaluation v1.1](02-technology-evaluation.md), [High-Level Architecture v1.0](03-high-level-architecture.md) |

This document specifies every module: its responsibility, public interface (TypeScript signatures), internal behaviour, errors and tests. Signatures show the **shape** of the code. Implementations are written in Phase 9–11. Database tables are only referenced here; their exact schema is Phase 7. HTTP routes are only listed here; their exact contract is Phase 8.

---

## 0. Resolved open questions (from architecture §13)

| Question | Decision |
|---|---|
| Retry limits / backoff | 3 retries after the first attempt, waiting 1 min, 5 min, 15 min. `RATE_LIMITED` waits until GitHub's reset time instead |
| Worker pool size | 2 concurrent runs (env `GITVAULT_WORKER_CONCURRENCY`, range 1–8) |
| Chunked push for >2 GB histories | Designed and prototyped in Phase 9. The `GitOps.push` interface below already allows multiple pushes per branch |
| Minimum free disk before fetch | 1024 MB (env `GITVAULT_MIN_FREE_DISK_MB`) |

---

## 1. Module map

```
packages/core/src/
├── domain/          pure logic: types, validation, sync decision, schedule, state machine, loop detection
├── errors/          GitVaultError, categories, classifiers
├── ports/           interfaces: Clock, SecretCipher, PasswordHasher, GitProvider, GitOps, repositories, Logger
├── adapters/
│   ├── git/         GitCliOps (spawns git), askpass helper, porcelain parsers
│   ├── github/      GitHubRestProvider
│   ├── crypto/      AesGcmCipher, Argon2Hasher
│   ├── db/          Drizzle schema + repository implementations (Phase 7)
│   └── system/      SystemClock, DiskSpace
├── services/        AuthService, CredentialService, DiscoveryService, JobService,
│                    Scheduler, RunQueue, SyncEngine, Recovery, Housekeeping
├── config/          env parsing (zod)
└── logging/         logger + redaction
apps/server/         Express app: middleware, routes, composition root
apps/worker/         worker main: loops, shutdown, composition root
apps/web/            React UI
```

**Rule of thumb when coding:** if a function needs no I/O, it belongs in `domain/`. Most bugs that could destroy data would live in `domain/sync-decision.ts`, so that file gets the most tests.

---

## 2. `domain/`: pure logic

### 2.1 Core types

Branded types stop you from passing a branch name where a SHA is expected. The compiler catches it.

```ts
type Brand<T, B extends string> = T & { readonly __brand: B };

export type Sha        = Brand<string, 'Sha'>;         // 40 lowercase hex chars (SHA-1 repos)*
export type BranchName = Brand<string, 'BranchName'>;  // validated by parseBranchName()
export type JobId = Brand<number, 'JobId'>;
export type RunId = Brand<number, 'RunId'>;
export type CredentialId = Brand<number, 'CredentialId'>;

export interface RepoRef {
  provider: 'github';
  githubId: number;   // stable across renames; mirror key
  owner: string;      // login, may change
  name: string;       // may change
}

export type Ownership = 'owned' | 'shared';  // owned = repo owner === credential's GitHub user

export interface BranchMapping {
  source: BranchName;
  destination: BranchName;
}

export type Schedule =
  | { kind: 'interval'; minutes: number }                     // >= 15 (SRS OI-3)
  | { kind: 'daily'; time: `${number}:${number}`; tz: string }
  | { kind: 'cron'; expression: string; tz: string };
```

\* GitHub repos use SHA-1 today. `parseSha` accepts 40 **or** 64 hex chars so SHA-256 repos don't break the type later.

### 2.2 Branch-name validation: `domain/branch-name.ts`

```ts
export function parseBranchName(input: string): Result<BranchName, ValidationIssue>;
```

Implements Git's `check-ref-format` rules **plus** GitVault safety rules:

| Rule | Why |
|---|---|
| Not empty, ≤ 255 bytes | Sanity |
| Must **not start with `-`** | Prevents argument injection (`--upload-pack=...`) |
| No `..`, `@{`, `\`, space, `~ ^ : ? * [`, ASCII control chars | Git rules; several have special meaning in refspecs |
| No component starting with `.` or ending with `.lock`; no `//`; no leading/trailing `/`; not exactly `@` | Git rules |
| Must not start with `refs/` | GitVault adds `refs/heads/` itself; this stops users from targeting other ref namespaces |

The worker also uses this to **re-validate** source branch names returned by GitHub before they reach a git command (defence in depth).

### 2.3 Mapping rules: `domain/mapping.ts`

```ts
export const SHARED_PREFIX = 'gitvault/';

export function defaultDestination(source: BranchName, ownership: Ownership): BranchName;
//  owned  → same name             (FR-JOB-3)
//  shared → "gitvault/<source>"   (FR-JOB-4)

export function validateMappings(
  mappings: BranchMapping[],
  ownership: Ownership,
): ValidationIssue[];
//  - at least 1 mapping
//  - no duplicate source branch, no duplicate destination branch inside the job
//  - shared → every destination starts with "gitvault/" and has something after it
```

### 2.4 Loop detection: `domain/loop-detection.ts`

```ts
export interface SyncEdge { from: { repoId: number; branch: BranchName }; to: { repoId: number; branch: BranchName } }

export function findCycle(existing: SyncEdge[], proposed: SyncEdge[]): SyncEdge[] | null;
```

- Nodes are `(repoId, branch)` pairs; each mapping of each **enabled** job is an edge.
- Add the proposed edges and run a DFS looking for a cycle. Return the cycle so the UI can explain it ("A:main → B:gitvault/main → A:main").
- A self-edge (same repo **and** same branch) is a cycle. Same repo with a different branch (`A:main → A:gitvault/main`) is allowed.
- Also runs when a disabled job is **re-enabled**.

### 2.5 The sync decision: `domain/sync-decision.ts` (most critical file)

The engine gathers facts with Git; this function decides. It performs no I/O, so all eight SRS §6 rules are unit-testable in milliseconds.

```ts
export type Ancestry =
  | 'equal'
  | 'dst-behind'      // dstTip is an ancestor of srcTip → fast-forward possible
  | 'dst-ahead'       // srcTip is an ancestor of dstTip → destination has extra commits
  | 'diverged';       // neither is an ancestor of the other

export interface BranchFacts {
  srcTip: Sha | null;          // null = source branch does not exist
  dstTip: Sha | null;          // null = destination branch does not exist
  ancestry: Ancestry | null;   // null when either tip is null
}

export type BranchAction =
  | { kind: 'create'; sha: Sha }                                   // rule 1
  | { kind: 'noop' }                                               // rule 2
  | { kind: 'fast-forward'; from: Sha; to: Sha }                   // rule 3
  | { kind: 'needs-attention'; reason: 'dst-ahead' | 'diverged' | 'source-missing' }; // rules 4–6

export function decideBranchAction(f: BranchFacts): BranchAction;
```

Decision table (identical to SRS §6 rules 1–6; rules 7–8 happen during push/verify):

| srcTip | dstTip | ancestry | → action |
|---|---|---|---|
| null | any | — | needs-attention / source-missing |
| set | null | — | create |
| set | set | equal | noop |
| set | set | dst-behind | fast-forward |
| set | set | dst-ahead | needs-attention / dst-ahead |
| set | set | diverged | needs-attention / diverged |

**Invariant, asserted in tests:** no input ever produces an action that removes a commit from the destination.

### 2.6 Run state machine: `domain/run-state.ts`

**Each attempt is its own run row.** A retry creates a new row linked to the previous one (`attempt`, `previous_run_id`). History then shows exactly what happened on each attempt.

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running : claimed
    queued --> cancelled : job disabled/deleted
    running --> succeeded
    running --> succeeded_with_warnings
    running --> needs_attention
    running --> failed
    running --> retrying : transient error, attempts left (spawns new queued run)
    running --> interrupted : process died (spawns new queued run)
    succeeded --> [*]
    succeeded_with_warnings --> [*]
    needs_attention --> [*]
    failed --> [*]
    retrying --> [*]
    interrupted --> [*]
    cancelled --> [*]
```

```ts
export type RunState = 'queued' | 'running' | 'succeeded' | 'succeeded_with_warnings'
  | 'needs_attention' | 'failed' | 'retrying' | 'interrupted' | 'cancelled';

export function assertTransition(from: RunState, to: RunState): void; // throws on illegal transition
export function aggregateRunState(results: BranchResult[]): RunState;
// priority: failed > needs_attention > succeeded_with_warnings > succeeded
```

**Job health** (what the dashboard shows) is derived, not stored:

```ts
export type JobHealth = 'healthy' | 'warning' | 'needs_attention' | 'failing' | 'stale' | 'never_run' | 'disabled';
export function deriveJobHealth(input: { enabled: boolean; lastRun?: RunSummary; lastSuccessAt?: Date;
  schedule: Schedule; now: Date }): JobHealth;
```

### 2.7 Scheduling math: `domain/schedule.ts`

```ts
export function validateSchedule(s: Schedule): ValidationIssue[];  // interval >= 15, valid tz, valid cron
export function nextRunAfter(s: Schedule, anchor: Date, now: Date): Date;
export function staleThreshold(s: Schedule): number; // ms = max(2 × typical interval, 24 h)  (FR-MON-3)
```

- **Interval** slots are anchored to the job's creation time (`anchor + k × interval`), so they stay stable across restarts. "Every hour" stays at :07 if the job was created at :07.
- **daily/cron** use one small dependency, **croner** (zero dependencies, TypeScript, handles time zones and DST).
- `nextRunAfter` always returns a time **strictly after `now`**. That's what makes catch-up run exactly once.

---

## 3. `errors/`

```ts
export type FailureCategory =
  | 'NETWORK' | 'GITHUB_UNAVAILABLE' | 'RATE_LIMITED'
  | 'AUTH_INVALID' | 'AUTH_EXPIRED' | 'ORG_APPROVAL_REQUIRED' | 'PERMISSION_DENIED'
  | 'REPO_NOT_FOUND' | 'DIVERGED' | 'SOURCE_BRANCH_MISSING' | 'PROTECTED_BRANCH'
  | 'PUSH_TOO_LARGE' | 'FILE_TOO_LARGE' | 'VERIFICATION_FAILED' | 'DISK_FULL'
  | 'TIMEOUT' | 'VALIDATION' | 'INTERNAL';

export class GitVaultError extends Error {
  constructor(
    readonly category: FailureCategory,
    readonly userMessage: string,          // plain language, safe to show (NFR-USE-1)
    readonly details?: Record<string, unknown>, // redacted before logging
    options?: { cause?: unknown },
  ) { super(userMessage, options); }
  get retryable(): boolean;               // NETWORK, GITHUB_UNAVAILABLE, RATE_LIMITED, TIMEOUT
  retryAfter?: Date;                       // set for RATE_LIMITED
}
```

Four categories were added to SRS §7 during design: `FILE_TOO_LARGE` (GitHub rejects files over 100 MB, error GH001), `DISK_FULL`, `TIMEOUT` and `VALIDATION` (bad user input). They refine existing rows; no requirement changes.

### 3.1 Git error classifier: `errors/classify-git.ts`

```ts
export function classifyGitFailure(input: { exitCode: number | null; stderr: string; timedOut: boolean;
  operation: 'ls-remote' | 'fetch' | 'push' }): GitVaultError;
```

Git always runs with `LC_ALL=C`, so messages are in English and patterns stay stable.

| stderr pattern (case-insensitive) | Category |
|---|---|
| `timedOut === true` | TIMEOUT |
| `Authentication failed`, `Invalid username or password` | AUTH_INVALID |
| `SAML`, `SSO` | ORG_APPROVAL_REQUIRED |
| `Repository not found` | REPO_NOT_FOUND (GitHub also says this for *no access*; message says "not found or no access") |
| `Permission to .* denied`, `403` | PERMISSION_DENIED |
| `GH006`, `protected branch` | PROTECTED_BRANCH |
| `GH001`, `Large files detected` | FILE_TOO_LARGE |
| `pack exceeds maximum allowed size`, `HTTP 413` | PUSH_TOO_LARGE |
| `non-fast-forward`, `fetch first`, `[rejected]` | DIVERGED |
| `Could not resolve host`, `Connection timed out`, `Connection reset`, `early EOF`, `unexpected disconnect` | NETWORK |
| `HTTP 5\d\d`, `The requested URL returned error: 5` | GITHUB_UNAVAILABLE |
| `No space left on device` | DISK_FULL |
| anything else | INTERNAL (raw stderr kept in redacted run log) |

The patterns table lives in one file with one test per row, using real stderr samples collected in Phase 9.

### 3.2 HTTP error classifier: `errors/classify-http.ts`

| Response | Category |
|---|---|
| 401 | AUTH_INVALID (or AUTH_EXPIRED if the stored expiry is in the past) |
| 403 + header `X-GitHub-SSO` | ORG_APPROVAL_REQUIRED (the header contains the authorization URL; show it) |
| 403/429 + `x-ratelimit-remaining: 0` or `retry-after` | RATE_LIMITED (`retryAfter` from `x-ratelimit-reset` / `retry-after`) |
| 403 other | PERMISSION_DENIED |
| 404 | REPO_NOT_FOUND |
| 5xx | GITHUB_UNAVAILABLE |
| fetch() network error / abort | NETWORK / TIMEOUT |

---

## 4. `ports/`: interfaces

```ts
export interface Clock { now(): Date }

export interface SecretCipher {
  encrypt(plaintext: string, aad: string): string;   // returns an opaque envelope string
  decrypt(envelope: string, aad: string): string;    // throws if tampered or wrong aad
}

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(hash: string, password: string): Promise<boolean>;
}

export interface Logger {
  debug(msg: string, ctx?: object): void; info(...): void; warn(...): void; error(...): void;
  child(bindings: object): Logger;   // e.g. logger.child({ runId })
}

export interface DiskSpace { freeBytes(path: string): Promise<number> }
```

### 4.1 `GitProvider` (GitHub API)

```ts
export interface TokenInfo {
  login: string; userId: number;
  tokenType: 'fine-grained' | 'classic' | 'unknown';   // from prefix github_pat_ / ghp_
  expiresAt: Date | null;                               // header github-authentication-token-expiration
  scopes: string[] | null;                              // classic only: header x-oauth-scopes
}

export interface RepoInfo {
  ref: RepoRef;
  visibility: 'public' | 'private' | 'internal';
  ownerType: 'User' | 'Organization';
  permissions: { pull: boolean; push: boolean; admin: boolean };
  defaultBranch: string;
  archived: boolean;                                    // archived repos reject pushes
}

export interface GitProvider {
  inspectToken(token: string): Promise<TokenInfo>;
  listRepositories(token: string): Promise<RepoInfo[]>;                // paginated internally
  getRepository(token: string, owner: string, name: string): Promise<RepoInfo>;
  getRepositoryById(token: string, githubId: number): Promise<RepoInfo>; // follows renames
  listBranches(token: string, repo: RepoRef): Promise<{ name: string; sha: Sha }[]>;
  cloneUrl(repo: RepoRef): string;                                     // https://github.com/<owner>/<name>.git
}
```

Tokens are passed per call, never stored inside the provider, so the provider holds no state and can't leak a token between jobs.

### 4.2 `GitOps` (Git CLI)

```ts
export interface GitAuth { username: string; password: string }        // password = token

export interface GitOps {
  ensureMirror(path: string): Promise<void>;                           // git init --bare if missing
  lsRemote(url: string, auth: GitAuth, opts?: { heads?: boolean }): Promise<Map<string, Sha>>; // ref → sha
  fetch(mirror: string, url: string, auth: GitAuth, refspecs: string[]): Promise<void>;
  hasCommit(mirror: string, sha: Sha): Promise<boolean>;
  isAncestor(mirror: string, ancestor: Sha, descendant: Sha): Promise<boolean>;
  push(mirror: string, url: string, auth: GitAuth, updates: { sha: Sha; dstRef: string }[]):
    Promise<PushRefResult[]>;                                         // parsed from --porcelain
  pathExistsAt(mirror: string, sha: Sha, path: string): Promise<boolean>;
  grepAt(mirror: string, sha: Sha, pattern: string, pathspecs: string[]): Promise<boolean>;
  fsck(mirror: string): Promise<{ ok: boolean; output: string }>;
  removeStaleLocks(mirror: string): Promise<number>;
}

export interface PushRefResult {
  dstRef: string;
  status: 'created' | 'fast-forwarded' | 'up-to-date' | 'rejected' | 'error';
  message?: string;    // e.g. "non-fast-forward", "protected branch hook declined"
}
```

There's deliberately **no** `force` option and no delete operation anywhere in this interface. If the method doesn't exist, it can't be called by mistake.

### 4.3 Repositories (data access)

Interfaces only; Drizzle implementations come in Phase 7.

```ts
OwnerRepo        get(), create(username, passwordHash), updatePassword(...)
SessionRepo      create(tokenHash, expiresAt), findValid(tokenHash, now), touch(id, now), delete(id), deleteExpired(now)
LoginAttemptRepo record(ip, success, at), recentFailures(ip, since)
CredentialRepo   create(...), get(id), list(), update(...), delete(id), jobsUsing(id)
JobRepo          create(job + mappings), get(id), list(), update(...), setEnabled(...), archive(id),
                 dueJobs(now), allEnabledEdges(), setNextRunAt(id, at), lastSuccessAt(id)
RunRepo          enqueue(...), claimNext(now, workerId), get(id), listByJob(jobId, page),
                 finish(id, state, results), markInterrupted(now), deleteOlderThan(date),
                 hasActiveRun(jobId), appendStep(runId, step)
MirrorRepo       get(githubId), upsert(githubId, path, lastFetchAt), markCorrupt(githubId)
SettingsRepo     get<K>(key), set<K>(key, value)
AuditRepo        record(action, target, details, at)
WorkerHeartbeat  beat(workerId, at), last()
```

**Transactions:** services that change several rows (e.g. the scheduler enqueuing a run *and* moving `next_run_at`) call `uow.transaction(() => { ... })`. better-sqlite3 transactions are synchronous, which suits SQLite's single-writer model.

---

## 5. `adapters/`

### 5.1 `git/GitCliOps`

**Every git invocation goes through one private method:**

```ts
private run(args: string[], opts: { cwd?: string; auth?: GitAuth; timeoutMs: number;
  maxOutputBytes?: number }): Promise<{ stdout: string; stderr: string; exitCode: number }>
```

What it does, and why:

| Setting | Value | Reason |
|---|---|---|
| `spawn('git', args, { shell: false })` | — | Arguments are never interpreted by a shell (no injection) |
| `GIT_TERMINAL_PROMPT=0` | env | Git fails instead of hanging for a password |
| `GIT_ASKPASS=/app/bin/git-askpass` | env | Git asks this tiny script for credentials |
| `GITVAULT_GIT_USERNAME`, `GITVAULT_GIT_PASSWORD` | env, **only for this child** | The askpass script prints them; the token never touches argv, a URL or a file |
| `-c credential.helper=` | arg | Disables any credential store so tokens are never saved |
| `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null` | env | Ignore host/user git config: reproducible behaviour |
| `-c core.hooksPath=/dev/null` | arg | No hooks can run inside mirrors |
| `GIT_ALLOW_PROTOCOL=https` | env | Git refuses `file://`, `ssh://`, `ext::` and other transports, even if a malicious URL got in |
| `LC_ALL=C` | env | English, stable error messages for the classifier |
| Timeout | AbortSignal → SIGTERM, then SIGKILL after 5 s | No stuck runs |
| Output cap | 10 MB default | A misbehaving command can't exhaust memory |
| Redaction | stderr passed through `redact()` before logging | Defence in depth |

The **askpass script** (`docker/git-askpass`, ~5 lines of POSIX sh):

```sh
#!/bin/sh
case "$1" in
  Username*) printf '%s\n' "$GITVAULT_GIT_USERNAME" ;;
  *)         printf '%s\n' "$GITVAULT_GIT_PASSWORD" ;;
esac
```

For GitHub PATs the username is `x-access-token`; the token is the password.

**Commands each method runs:**

| Method | Command |
|---|---|
| `ensureMirror` | `git init --bare <path>` |
| `lsRemote` | `git ls-remote --heads -- <url>` |
| `fetch` | `git -C <mirror> fetch --no-tags --no-write-fetch-head --prune=false -- <url> <refspecs…>`. Refspecs are built by the engine, e.g. `+refs/heads/main:refs/vault/src/main` (forced update of the **local cache only**) |
| `hasCommit` | `git -C <mirror> cat-file -e <sha>^{commit}` |
| `isAncestor` | `git -C <mirror> merge-base --is-ancestor <a> <b>` (exit 0 = yes, 1 = no, anything else = error) |
| `push` | `git -C <mirror> push --porcelain --no-verify -- <url> <sha>:refs/heads/<branch> …` (never `+`, never `--force`, never `--delete`, never `--mirror`) |
| `pathExistsAt` | `git -C <mirror> cat-file -e <sha>:<path>` |
| `grepAt` | `git -C <mirror> grep -l -F -e <pattern> <sha> -- <pathspecs>` |
| `fsck` | `git -C <mirror> fsck --no-dangling --connectivity-only` |

A unit test asserts that **no** argument list built by `GitCliOps.push` ever contains `+`-prefixed refspecs, `-f`, `--force*`, `--delete`, `--mirror` or `--prune`.

### 5.2 `github/GitHubRestProvider`

- Uses Node's built-in `fetch`; base URL `https://api.github.com`.
- Headers: `Authorization: Bearer <token>`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: <pinned>`, `User-Agent: GitVault`.
- 15 s timeout per request (AbortSignal).
- **Pagination:** follows the `Link: rel="next"` header, 100 items per page, hard cap of 50 pages (5,000 repos) so a bug can't loop forever.
- **Every response is parsed with zod.** If GitHub changes a field, we get a clear error instead of `undefined` deep in the code.
- Reads `x-ratelimit-remaining`; below 100, logs a warning.
- Endpoints: `GET /user` (token info), `GET /user/repos?affiliation=owner,collaborator,organization_member`, `GET /repos/{owner}/{repo}`, `GET /repositories/{id}`, `GET /repos/{owner}/{repo}/branches`.
- **Known GitHub limitation to test early (Phase 9):** a fine-grained token may not reach a repo owned by *another personal account* where you're only a collaborator. If so, the UI suggests a classic PAT for that credential (allowed by D6).

### 5.3 `crypto/AesGcmCipher`

```
Envelope format:  v1.<keyId>.<iv base64url>.<ciphertext base64url>.<tag base64url>
Algorithm:        AES-256-GCM, 12-byte random IV per encryption, 16-byte tag
AAD:              "credential:<public_id>". Binds the ciphertext to its row
Key source:       file at GITVAULT_MASTER_KEY_FILE, 32 random bytes, base64-encoded
```

- **Why AAD:** without it, someone who can edit the database could swap the encrypted token of credential A into credential B's row. With AAD, decryption of a moved ciphertext fails. `public_id` is a random UUID generated *before* insert, so it's known when encrypting.
- **Key ID:** the first 8 hex chars of SHA-256(key). It supports future key rotation (the keyring is a map of keyId → key) and detects a wrong key file at startup with a clear error.
- Startup check: file exists, is readable, decodes to exactly 32 bytes. Otherwise the process exits with a message explaining how to generate one.

### 5.4 `crypto/Argon2Hasher`

- Package `@node-rs/argon2`: ships prebuilt binaries, so it needs **no install scripts** (fits `ignore-scripts=true`).
- Parameters: Argon2id, memory 64 MiB, iterations 3, parallelism 1 (OWASP-recommended range). Stored as the standard encoded string, so parameters can be raised later without breaking old hashes.

### 5.5 `system/`

`SystemClock` returns `new Date()`. `NodeDiskSpace` uses `fs.promises.statfs(path)` → `bavail × bsize`.

---

## 6. `services/`

### 6.1 AuthService

```ts
class AuthService {
  isSetupComplete(): boolean;
  setupOwner(username: string, password: string): Promise<void>;        // only if no owner exists
  login(username: string, password: string, ip: string): Promise<{ sessionToken: string; expiresAt: Date }>;
  validateSession(sessionToken: string): Session | null;
  logout(sessionToken: string): void;
  changePassword(sessionId: number, current: string, next: string): Promise<void>;
}
```

| Rule | Value |
|---|---|
| Password policy | ≥ 12 characters; no complexity rules (NIST guidance); rejected if equal to the username |
| Session token | 32 random bytes (base64url) sent in the cookie; **only SHA-256(token) is stored** |
| Idle timeout | 12 h (env), refreshed at most once per minute to limit DB writes |
| Absolute lifetime | 7 days, then a new login is required |
| Login rate limit | 5 failures per IP per 15 min → locked for 15 min; every failure audited |
| Timing | On an unknown username, still run a dummy Argon2 verify so response time doesn't reveal valid usernames |
| On login / password change | Delete all other sessions (session fixation protection) |

### 6.2 CredentialService

```ts
class CredentialService {
  add(input: { label: string; token: string }): Promise<CredentialView>;
  rotate(id: CredentialId, newToken: string): Promise<CredentialView>;
  remove(id: CredentialId): void;                 // throws VALIDATION if used by an enabled job
  list(): CredentialView[];                        // never includes the token
  revealForUse(id: CredentialId): string;          // internal; never exposed over HTTP
  expiringWithin(days: number): CredentialView[];
}

interface CredentialView {
  id: CredentialId; label: string; githubLogin: string; tokenType: TokenInfo['tokenType'];
  last4: string; expiresAt: Date | null; createdAt: Date; lastValidatedAt: Date;
}
```

`add` flow: trim and sanity-check the token (length, no whitespace) → `provider.inspectToken` (failure = nothing stored) → generate `public_id` → encrypt with AAD → store ciphertext, last 4 chars, login, type, expiry → audit `credential.add`.

`rotate` validates the new token first. If it belongs to a **different GitHub user**, the UI requires confirmation, because ownership calculations (owned vs shared) depend on the login.

### 6.3 DiscoveryService

```ts
class DiscoveryService {
  listRepositories(credId: CredentialId, opts?: { refresh?: boolean }): Promise<RepoInfo[]>;   // cache 5 min
  listBranches(credId: CredentialId, repo: RepoRef, opts?: { refresh?: boolean }): Promise<BranchInfo[]>; // cache 60 s
  resolveUrl(credId: CredentialId, url: string): Promise<RepoInfo>;   // FR-DISC-3: parses github.com URLs only
}
```

In-memory LRU cache in the web process, keyed by `credId + repo`. It's cleared when a credential is rotated or removed.

### 6.4 JobService

```ts
class JobService {
  create(input: JobInput): Promise<Job>;              // full validation (below)
  update(id: JobId, input: JobUpdate): Promise<Job>;  // re-validates; source/destination repos cannot change
  setEnabled(id: JobId, enabled: boolean): Promise<void>;   // enabling re-runs loop + permission checks
  archive(id: JobId): void;                           // soft delete: hidden, history kept, nothing touched on GitHub
  requestRun(id: JobId): RunId;                       // "Run now": enqueue, or return the active run if there is one
  get(id: JobId): JobDetail; list(): JobSummary[];
}
```

**Validation pipeline:** collects all issues, then returns them together.

| # | Check | Requirement | How |
|---|---|---|---|
| 1 | Input shape, branch-name syntax, schedule | — | zod + `parseBranchName` + `validateSchedule` |
| 2 | Source readable | FR-JOB-5 | `getRepository` with the source credential; `permissions.pull` |
| 3 | Destination writable, not archived | FR-JOB-5 | `getRepository` with the destination credential; `permissions.push && !archived` |
| 4 | Ownership | FR-JOB-3/4 | `owned` if `repo.owner === destinationCredential.githubLogin` |
| 5 | Mapping rules | FR-JOB-4 | `validateMappings` |
| 6 | Public destination | FR-JOB-7 | refuse unless `allowPublicDestination === true` (audited) |
| 7 | Same source and destination repo with the same branch | FR-JOB-6 | part of loop detection |
| 8 | Loops across jobs | FR-JOB-6 | `findCycle(allEnabledEdges, proposed)` |
| 9 | Destination branch used by another job | FR-JOB-5 | DB lookup on `(dst repo id, dst branch)` |
| 10 | Destination branch already exists | FR-JOB-10 | see note below |
| 11 | Authorization statement present | FR-JOB-8 | non-empty `authorizedBy` |

**Design refinement for FR-JOB-10.** Checking whether an existing destination branch is "related" needs Git history, and the web process has no mirrors. A source repo and a separate backup repo also can't be compared through the GitHub API. But the danger FR-JOB-10 guards against (overwriting unrelated work) is **already impossible**, because GitVault never force-pushes. So:
- **At save:** if the destination branch exists, show a warning: "This branch already exists. GitVault will only add commits if its history is part of the source; otherwise the first run will stop with Needs attention."
- **At first run:** the §6 rules enforce it (rules 4/5 → Needs attention, no change).

This satisfies the requirement's intent with no extra machinery.

### 6.5 Scheduler (worker)

```ts
class Scheduler {
  tick(): { enqueued: RunId[] };   // called every 30 s
}
```

Inside **one transaction**:

```
for job in jobRepo.dueJobs(now):                  // enabled, not archived, next_run_at <= now
    if runRepo.hasActiveRun(job.id): skip          // queued or running: no pile-up
    trigger = (now - job.nextRunAt > 2 min) ? 'catch_up' : 'scheduled'
    runRepo.enqueue({ jobId, trigger, attempt: 1, notBefore: now })
    jobRepo.setNextRunAt(job.id, nextRunAfter(job.schedule, job.anchor, now))
```

### 6.6 RunQueue (worker)

```ts
class RunQueue {
  claimNext(workerId: string): ClaimedRun | null;     // atomic UPDATE … RETURNING (architecture §4)
  complete(run: ClaimedRun, outcome: RunOutcome): void;
  // complete() also handles retry: on a retryable failure with attempts left,
  // marks this run 'retrying' and enqueues attempt+1 with notBefore = now + backoff
}

const BACKOFF_MS = [60_000, 300_000, 900_000];         // attempts 2, 3, 4
```

`ClaimedRun` includes the job, its mappings, both credentials' IDs and the mirror path. Everything the engine needs is loaded at claim time, so mid-run edits to the job don't affect a running backup.

### 6.7 SyncEngine (worker): the core

```ts
class SyncEngine {
  constructor(deps: { git: GitOps; provider: GitProvider; creds: CredentialService; mirrors: MirrorRepo;
                      runs: RunRepo; disk: DiskSpace; clock: Clock; logger: Logger; config: EngineConfig });
  execute(run: ClaimedRun): Promise<RunOutcome>;   // never throws; every error becomes an outcome
}

interface BranchResult {
  mapping: BranchMapping;
  action: BranchAction['kind'];
  oldDstTip: Sha | null;
  newDstTip: Sha | null;
  commitsAdded: number | null;
  verified: boolean;
  warnings: ('LFS_DETECTED' | 'SUBMODULES_DETECTED')[];
  error?: { category: FailureCategory; message: string };
}

interface RunOutcome { state: RunState; branches: BranchResult[]; error?: GitVaultError }
```

**Step-by-step.** Each step is logged with `runs.appendStep(...)` so the UI can show progress.

```
PREPARE
 1. srcAuth, dstAuth ← creds.revealForUse(...)                       (memory only)
 2. repo-level checks via provider.getRepositoryById (source, destination):
      handles renames (update stored owner/name), archived destination → fail PERMISSION_DENIED
 3. disk.freeBytes(mirrorsDir) >= minFree          else DISK_FULL (no retry)
 4. git.ensureMirror(mirrorPath)

READ STATE
 5. srcRefs ← git.lsRemote(srcUrl, srcAuth)                         → which source branches exist
 6. dstRefs ← git.lsRemote(dstUrl, dstAuth)                         → current destination tips
 7. re-validate every source branch name with parseBranchName       (defence in depth)

FETCH
 8. git.fetch(mirror, srcUrl, srcAuth, ["+refs/heads/<b>:refs/vault/src/<b>" for each mapped b present])
 9. for each existing dst tip not in the mirror (hasCommit = false):
        git.fetch(mirror, dstUrl, dstAuth, ["+refs/heads/<d>:refs/vault/dst/<jobId>/<d>"])

DECIDE + APPLY (each mapping independently; one failing mapping doesn't stop the others)
10. facts ← { srcTip, dstTip, ancestry via git.isAncestor (both directions if needed) }
11. action ← decideBranchAction(facts)
12. create / fast-forward:
        res ← git.push(mirror, dstUrl, dstAuth, [{ sha: srcTip, dstRef: "refs/heads/<d>" }])
        rejected(non-fast-forward) → needs-attention/diverged   (race: someone pushed meanwhile)
        rejected(protected)        → error PROTECTED_BRANCH
        other errors               → classify
    noop / needs-attention: nothing is pushed

VERIFY
13. after all pushes: verifyRefs ← git.lsRemote(dstUrl, dstAuth)
    each pushed mapping: verifyRefs[d] === srcTip   else VERIFICATION_FAILED

INSPECT (local only, never fails the run)
14. for each mapping with a srcTip:
        LFS:        git.grepAt(mirror, srcTip, "filter=lfs", [".gitattributes", ":(glob)**/.gitattributes"])
        submodules: git.pathExistsAt(mirror, srcTip, ".gitmodules")
15. commitsAdded via `git rev-list --count <old>..<new>` (create: count of all commits)

FINISH
16. state ← aggregateRunState(results); mirrors.upsert(lastFetchAt)
17. drop references to srcAuth/dstAuth
```

**Run-level vs branch-level failures:**
- Failures in steps 1–9 (auth, network, disk, fetch) affect the **whole run**. The run state comes from the error, which may lead to a retry.
- Failures in steps 12–13 affect **only that branch** (`BranchResult.error`). The run aggregates them: any branch `failed` → run `failed`. If that error is retryable, the run retries as a whole. Already-synced branches are then `noop`, so retrying is safe (NFR-REL-2).

**Timeouts (configurable):** `ls-remote` 60 s, fetch 30 min, push 30 min, local commands 2 min.

### 6.8 Recovery (worker startup)

```ts
class Recovery { run(): { interrupted: number; locksRemoved: number } }
```
1. `runRepo.markInterrupted(now)` for every `running` row; enqueue attempt+1 (`trigger='recovery'`, counts toward the retry limit).
2. For each mirror: `git.removeStaleLocks` (deletes `*.lock` files; safe because no git process runs before the worker pool starts).

### 6.9 Housekeeping (worker, daily + 5 min after start)

- Delete runs older than the retention period (default 180 days), keeping each job's latest successful run regardless of age.
- Delete expired sessions and login attempts older than 30 days.
- `git fsck` on each mirror (staggered, one per hour). On failure: mark corrupt, delete the directory; the next run re-clones.
- Delete mirrors not referenced by any job for 30 days.

---

## 7. `config/` and `logging/`

### 7.1 Environment variables (validated with zod at startup)

| Variable | Default | Used by |
|---|---|---|
| `GITVAULT_PORT` | 8080 | web |
| `GITVAULT_ALLOWED_HOSTS` | `localhost:8080,127.0.0.1:8080` | web |
| `GITVAULT_DB_PATH` | `/data/db/gitvault.sqlite` | both |
| `GITVAULT_MIRRORS_DIR` | `/data/mirrors` | worker |
| `GITVAULT_MASTER_KEY_FILE` | `/run/secrets/master_key` | both |
| `GITVAULT_WORKER_CONCURRENCY` | 2 | worker |
| `GITVAULT_MIN_FREE_DISK_MB` | 1024 | worker |
| `GITVAULT_SESSION_IDLE_HOURS` | 12 | web |
| `GITVAULT_RUN_RETENTION_DAYS` | 180 | worker |
| `GITVAULT_LOG_LEVEL` | info | both |

Invalid configuration → the process exits with code 1 and a message naming the variable.

### 7.2 Logging

- **pino** (fast JSON logger, small dependency tree) to stdout.
- A redaction function runs on every log line **and** every run step. It masks:
  - `github_pat_[A-Za-z0-9_]+`, `gh[pousr]_[A-Za-z0-9]+`
  - `Authorization: …`, `x-access-token:…@`
  - any field named `token`, `password`, `secret`, `authorization`
- **Test:** inject a fake token, run a full sync against local bare repos, then grep all logs, run steps and the SQLite file for it. Expect zero matches.

---

## 8. `apps/server` (Express)

### 8.1 Middleware order

```
1. helmet()                 CSP: default-src 'self'; frame-ancestors 'none'; no inline scripts
2. hostCheck                Host header must be in GITVAULT_ALLOWED_HOSTS     → 421/400
3. express.json({ limit: '100kb' })  (JSON only; other content types → 415 on mutating routes)
4. loadSession              cookie "gv_session" → AuthService.validateSession
5. originCheck              POST/PUT/PATCH/DELETE: Origin must match an allowed host → 403
6. requireAuth              everything under /api except /api/auth/setup, /api/auth/login, /api/health
7. routes                   each handler: zod-parse input → call service → map to DTO
8. static SPA               serve apps/web/dist; unknown non-/api paths → index.html
9. errorHandler             GitVaultError → status + { category, message }; unknown → 500 "Internal error" (stack logged, never sent)
```

Cookie: `gv_session=<token>; HttpOnly; SameSite=Strict; Path=/; Max-Age=…`. No `Secure` flag, because the app is served over plain HTTP on localhost. It will be added automatically if GitVault is ever served over HTTPS (Phase 14).

### 8.2 Route groups (contract in Phase 8)

| Group | Purpose |
|---|---|
| `/api/health` | Liveness + worker heartbeat age |
| `/api/auth/*` | setup, login, logout, me, change password |
| `/api/credentials/*` | list, add, rotate, delete |
| `/api/discovery/*` | repositories, branches, resolve URL |
| `/api/jobs/*` | CRUD, enable/disable, run now, restore commands |
| `/api/runs/*` | list (filter by job/state), detail, steps |
| `/api/dashboard` | aggregated job health in one request |
| `/api/settings` | retention, notifications (later) |

### 8.3 Composition root (`apps/server/src/main.ts`)

All dependencies are wired here by hand, with no DI framework:

```ts
const config  = loadConfig();
const db      = openDatabase(config.dbPath);   runMigrations(db);   // A6: only web migrates
const cipher  = AesGcmCipher.fromFile(config.masterKeyFile);
const github  = new GitHubRestProvider({ logger });
const creds   = new CredentialService({ repo: new DrizzleCredentialRepo(db), cipher, provider: github, ... });
// ... JobService, DiscoveryService, AuthService
const app     = createApp({ auth, creds, jobs, discovery, runs, config });
app.listen(config.port, '0.0.0.0');   // inside the container; Compose publishes on 127.0.0.1 only
```

`createApp(deps)` takes its dependencies as a parameter, so route tests build the app with fakes and call it with `supertest`.

---

## 9. `apps/worker`

```ts
async function main() {
  const config = loadConfig();
  const db = openDatabase(config.dbPath);
  await waitForSchema(db, EXPECTED_SCHEMA_VERSION);      // polls up to 60 s (A6)
  // wire services…
  recovery.run();
  const stop = new AbortController();
  every(15_000, () => heartbeat.beat(workerId, clock.now()), stop.signal);
  every(30_000, () => scheduler.tick(), stop.signal);
  for (let i = 0; i < config.concurrency; i++) workerLoop(i, stop.signal);   // poll claimNext every 2 s
  daily(() => housekeeping.run(), stop.signal);

  process.on('SIGTERM', async () => {
    stop.abort();                     // stop claiming new runs
    await activeRunsSettled(50_000);  // let in-flight git commands finish
    process.exit(0);                  // anything still running → recovered as 'interrupted' next start
  });
}
```

`docker compose` sets `stop_grace_period: 60s` for the worker. Docker's default of 10 s would kill a push midway. That would still be safe (git updates refs atomically), but it's wasteful.

**Each loop body is wrapped in try/catch with logging.** An unexpected error in one tick must never kill the worker.

---

## 10. `apps/web` (React)

### 10.1 Pages

| Route | Page | Key content |
|---|---|---|
| `/setup` | First-run setup | Create owner account; shown only while no owner exists |
| `/login` | Login | — |
| `/` | Dashboard | One card per job: health badge, last success ("3 h ago"), next run, warnings; worker heartbeat banner if it's > 2 min old; expiring-token banner |
| `/credentials` | Credentials | List (label, login, type, `…abcd`, expiry), add/rotate dialogs with token-creation guidance |
| `/jobs/new` | Job wizard | Steps: Source → Branches → Destination → Mappings → Schedule → Authorization → Review (validation errors shown per step) |
| `/jobs/:id` | Job detail | Mappings with current tips, run history table, Run now, enable/disable, restore commands (FR-REC-1/2) |
| `/runs/:id` | Run detail | Per-branch results, live step log while running, error explanation + suggested action |
| `/settings` | Settings | Change password, retention |

### 10.2 Frontend structure and rules

```
apps/web/src/
├── api/          typed fetch client + TanStack Query hooks (useJobs, useRun, …)
├── components/   shadcn/ui-based building blocks (HealthBadge, RelativeTime, CommandBlock, …)
├── features/     dashboard/, credentials/, jobs/, runs/, auth/
├── routes/       React Router route definitions
└── lib/          formatting, error-message mapping
```

- **Polling, not WebSockets:** TanStack Query refetches every 3 s while a run is `queued`/`running` and every 30 s on the dashboard otherwise. Simple and reliable for one user.
- **Never store tokens client-side.** The token field is cleared after submit and never kept in state or query caches.
- **Errors:** the API's `category` maps to a friendly message + action (from SRS §7), in one place (`lib/errors.ts`).
- Routing via **React Router**. No other state library; server state lives in TanStack Query, form state in react-hook-form.

---

## 11. Testing plan per module

| Module | Test type | Must cover |
|---|---|---|
| `domain/sync-decision` | Unit (table-driven) | All 6 decision rows; invariant "never removes commits" (property-style test over random inputs) |
| `domain/branch-name` | Unit | Every Git rule, leading `-`, `refs/` prefix, unicode, length limits |
| `domain/loop-detection` | Unit | Direct loop, 3-hop loop, self-edge, same repo with different branch allowed, disabled jobs ignored |
| `domain/schedule` | Unit with fixed clock | Interval anchoring, catch-up returns a time strictly after now, DST transitions for daily/cron |
| `domain/run-state` | Unit | Legal/illegal transitions, aggregation priority |
| `errors/classify-*` | Unit | One case per pattern row, using real captured stderr |
| `adapters/git` | **Integration with real git + local bare repos** | Every SRS §6 rule end to end: create, noop, FF, dst-ahead, diverged (force-push), source deleted; push argument audit (no force flags); askpass works; token never in argv (inspect spawned args) |
| `adapters/github` | Unit with recorded HTTP fixtures | Pagination, rate-limit headers, SSO header, 401/403/404/5xx mapping, zod failure on unexpected shapes |
| `adapters/crypto` | Unit | Round-trip; tampered ciphertext fails; wrong AAD fails; wrong key fails; key file validation |
| `services/SyncEngine` | Integration (real git, fake provider) | Multi-branch independence, race (push to destination between check and push → DIVERGED), retry idempotence, LFS/submodule warnings, verification failure |
| `services/Scheduler`, `RunQueue` | Integration (real SQLite in a temp dir) | Catch-up once, no pile-up, atomic claim with 2 competing loops, one run per source repo, backoff timing |
| `services/AuthService` | Unit + integration | Rate limit, session expiry, session rotation, timing-safe unknown user |
| `apps/server` | HTTP tests (supertest) | Host check, Origin check, auth required, validation errors, no stack traces leaked |
| Whole system | Secret-leak test | §7.2 |
| `apps/web` | Component tests (Vitest + Testing Library) | Wizard validation flow, health badges, token field cleared |

**Coverage target:** 95%+ branch coverage for `domain/` and `errors/`; integration tests for every SRS §10 acceptance criterion that can run offline.

---

## 12. Dependencies introduced in this phase

| Package | Purpose | Why this one |
|---|---|---|
| `croner` | cron/daily schedules with time zones | Zero dependencies, TypeScript |
| `pino` | JSON logging | Fast, small, built-in redaction support |
| `@node-rs/argon2` | Password hashing | Prebuilt binaries, no install scripts |
| `better-sqlite3` | SQLite driver | Mature, synchronous transactions. Needs a native build → the one allow-listed install script |
| `drizzle-orm`, `drizzle-kit` | Schema, queries, migrations | (D12) |
| `express`, `helmet`, `zod` | Server | (D12) |
| `react-router`, `@tanstack/react-query`, `react-hook-form` | Frontend | (D12) |
| Dev: `vitest`, `supertest`, `@testing-library/react`, `typescript`, `eslint` | Tooling | Known to the owner |

Nothing else should be added without a short justification in `PROJECT_STATUS.md`.

---

## 13. Suggested build order (preview of Phases 9–11)

1. `domain/` + its tests: pure TypeScript, no setup needed. **Start here.**
2. `errors/` + `adapters/git` + integration tests against local bare repos → **this is the Phase 9 engine prototype**.
3. `SyncEngine` with a fake provider: a working backup from the command line.
4. Database (Phase 7 schema) + `Scheduler` + `RunQueue` + worker app.
5. `crypto` + `CredentialService` + `GitHubRestProvider`.
6. Express server + auth.
7. React UI.
8. Docker packaging.

## 14. Open questions for the owner

None are blocking. Defaults are already chosen above. Flag any you disagree with:

1. Login lockout: 5 failures → 15 min lock.
2. Session: 12 h idle / 7 days absolute.
3. Run history retention: 180 days (latest success per job kept forever).
4. Unused mirrors are deleted after 30 days.
