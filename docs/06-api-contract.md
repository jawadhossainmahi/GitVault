# GitVault — API Contract (Phase 8)

| Field | Value |
|---|---|
| Version | 1.0 |
| Date | 2026-12-24 |
| Status | Decided 2026-12-24 (owner delegated: proposed defaults in §15 adopted) |
| Inputs | [SRS v1.0](01-srs.md), [Module Design v1.0](04-module-design.md), [Database Design v1.0](05-database-design.md) |

This document defines the HTTP API between the React app and the Express server: every endpoint, request and response shape, status code and error. The **source of truth in code** will be the zod schemas in `packages/contracts` (§3). This document and those schemas must always agree.

---

## 1. Conventions

| Topic | Rule |
|---|---|
| Base path | `/api`. Everything else is the React app |
| Versioning | **None in the path.** The API and its only client ship together in one image, so they can't drift. If a third-party client ever appears, add `/api/v1` then |
| Format | JSON only. Mutating requests must send `Content-Type: application/json` (otherwise `415`). Max body 100 KB |
| Field names | `camelCase` |
| Timestamps | ISO 8601 UTC strings, e.g. `"2026-12-24T09:30:00.000Z"`. The DB stores epoch ms; conversion happens at the API boundary |
| IDs | Integers. GitHub repo IDs are integers called `githubId` |
| Commit IDs | 40 (or 64) lowercase hex chars, always in full. The UI shortens them for display |
| Empty values | `null` for "known to be absent" (e.g. `expiresAt: null` = no expiry). Fields are never omitted from responses |
| Pagination | **Keyset (cursor)** on list endpoints that grow: `?limit=50&before=<id>` → `{ items, nextBefore }`. Stable while new rows arrive, unlike page numbers |
| Caching | All `/api` responses send `Cache-Control: no-store` |
| Auth | Session cookie `gv_session` (HttpOnly, SameSite=Strict). No tokens in headers or local storage |
| Request ID | Every response has an `X-Request-Id` header; error bodies include it so logs can be matched |

**Why keyset pagination:** with page numbers, if new runs arrive while you're on page 2, items shift and you see duplicates. With `before=<id>` ("give me 50 runs older than run 812"), results stay stable.

---

## 2. Errors

### 2.1 Error body (every non-2xx response)

```json
{
  "error": {
    "code": "VALIDATION",
    "message": "Some fields are invalid.",
    "fields": [
      { "path": "mappings.0.destination", "message": "Shared repositories only accept branches starting with \"gitvault/\"." }
    ],
    "details": null,
    "requestId": "a1b2c3d4"
  }
}
```

- `code`: machine-readable; **the client switches on this, not on the HTTP status**.
- `message`: plain language, safe to show.
- `fields`: only for `VALIDATION`; `path` uses dot notation matching the request body, so the form can highlight the exact field (react-hook-form's `setError(path, …)`).
- `details`: optional structured extras, e.g. `{ "ssoUrl": "…" }` for `ORG_APPROVAL_REQUIRED`, `{ "cycle": [...] }` for a loop, `{ "retryAfter": "…" }` for rate limits.
- Stack traces and internal messages are **never** sent.

### 2.2 Error codes and HTTP status

**API errors**, caused by the request or the session:

| code | HTTP | When |
|---|---|---|
| `VALIDATION` | 400 | Body/query fails zod, or a business rule fails (mapping prefix, loop, public destination…) |
| `UNAUTHENTICATED` | 401 | No or expired session. **The only code that makes the UI redirect to login** |
| `FORBIDDEN` | 403 | Origin check failed, or setup attempted when an owner already exists |
| `NOT_FOUND` | 404 | Unknown resource ID |
| `CONFLICT` | 409 | Stale edit (§2.3), duplicate label, credential in use, run not cancellable |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | Not JSON |
| `TOO_MANY_ATTEMPTS` | 429 | Login lockout (`Retry-After` header set) |
| `BAD_HOST` | 400 | Host header not allowed (DNS-rebinding protection) |
| `INTERNAL` | 500 | Unexpected error |

**Upstream errors**, raised when GitHub refuses a call the server makes during a request (adding a credential, discovery, job validation). They reuse the SRS §7 categories:

| code | HTTP |
|---|---|
| `AUTH_INVALID`, `AUTH_EXPIRED`, `ORG_APPROVAL_REQUIRED`, `PERMISSION_DENIED`, `REPO_NOT_FOUND` | 502 |
| `RATE_LIMITED` | 503 + `Retry-After` |
| `GITHUB_UNAVAILABLE`, `NETWORK`, `TIMEOUT` | 503 |

**A trap this table avoids:** when GitHub says *your GitHub token* is invalid, the server must **not** return 401. The UI treats 401 as "your GitVault session expired" and would log you out. A bad GitHub token is an upstream problem, so it's a 502 with `code: "AUTH_INVALID"`, and the UI shows "This GitHub token is no longer valid. Rotate it."

### 2.3 Concurrent edits (optimistic concurrency)

You might have the same job open in two tabs. Every editable resource returns `updatedAt`; `PATCH` requests must send it back as `expectedUpdatedAt`. If the stored value differs, the server answers `409 CONFLICT` instead of silently overwriting. The UI then says "This job was changed elsewhere. Reload?"

---

## 3. Shared contracts package

```
packages/contracts/src/
├── common.ts        Id, IsoDate, Sha, BranchName, pagination, error schema
├── auth.ts
├── credentials.ts
├── discovery.ts
├── jobs.ts
├── runs.ts
├── dashboard.ts
├── settings.ts
└── index.ts
```

- **Server:** every route parses its input with the request schema and builds its output so it type-checks against the response type.
- **Web:** the same schemas feed react-hook-form (`zodResolver(createJobRequest)`), and response types type the TanStack Query hooks.
- The package depends **only on zod**. It has no server code, so importing it into the browser bundle is safe.
- `BranchName` here does the fast syntactic checks for instant form feedback; the server still runs the full `parseBranchName` from core.

### 3.1 Common schemas

```ts
import { z } from 'zod';

export const Id = z.number().int().positive();
export const IsoDate = z.iso.datetime();                      // "2026-12-24T09:30:00.000Z"
export const Sha = z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/);
export const BranchName = z.string().min(1).max(255)
  .refine((s) => !s.startsWith('-'), 'Branch names cannot start with "-".')
  .refine((s) => !/[\s~^:?*[\\]|\.\.|@\{|\/\/|^\/|\/$|\.lock$|^refs\//.test(s), 'Not a valid branch name.');

export const ApiError = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    fields: z.array(z.object({ path: z.string(), message: z.string() })).nullable(),
    details: z.record(z.string(), z.unknown()).nullable(),
    requestId: z.string(),
  }),
});

export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.coerce.number().int().positive().optional(),
});
export const page = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextBefore: z.number().int().nullable() });
```

### 3.2 Shared enums

```ts
export const RunState = z.enum(['queued', 'running', 'succeeded', 'succeeded_with_warnings',
  'needs_attention', 'failed', 'retrying', 'interrupted', 'cancelled']);
export const RunTrigger = z.enum(['scheduled', 'catch_up', 'manual', 'retry', 'recovery']);
export const BranchAction = z.enum(['create', 'noop', 'fast-forward', 'needs-attention', 'error']);
export const AttentionReason = z.enum(['dst-ahead', 'diverged', 'source-missing']);
export const JobHealth = z.enum(['healthy', 'warning', 'needs_attention', 'failing', 'stale', 'never_run', 'disabled']);
export const Ownership = z.enum(['owned', 'shared']);
export const Visibility = z.enum(['public', 'private', 'internal']);
export const TokenType = z.enum(['fine-grained', 'classic', 'unknown']);
```

---

## 4. Endpoint overview

**Job and run ids in paths** (`/api/jobs/:id/...`, `/api/runs/:id/...`) accept either the numeric id or the
encrypted `ref` that every job and run carries (`ref`, `jobRef`, `lastRun.ref`, `previousRunRef`,
`nextAttemptRunRef`). The web UI only ever puts refs in its addresses (`/jobs/<ref>`, `/runs/<ref>`). A ref is
one AES-256 block (magic, kind, id, zero padding) under a key derived from the master key with HKDF
(`gitvault/url-ids/v1`), base64url-encoded to 22 characters. It is stable per install, and an invalid,
edited or wrong-kind ref is a 404, like an unknown id.

| Method | Path | Auth | Purpose | Success |
|---|---|---|---|---|
| GET | `/api/health` | — | Liveness + worker heartbeat | 200 |
| GET | `/api/auth/status` | — | Setup done? Logged in? | 200 |
| POST | `/api/auth/setup` | — | Create the owner (first run only) | 201 |
| POST | `/api/auth/login` | — | Log in | 200 |
| POST | `/api/auth/logout` | ✔ | Log out | 204 |
| POST | `/api/auth/password` | ✔ | Change password | 204 |
| GET | `/api/credentials` | ✔ | List credentials | 200 |
| POST | `/api/credentials` | ✔ | Add (validates with GitHub) | 201 |
| PATCH | `/api/credentials/:id` | ✔ | Rename label | 200 |
| POST | `/api/credentials/:id/rotate` | ✔ | Replace token | 200 |
| POST | `/api/credentials/:id/revalidate` | ✔ | Re-check with GitHub | 200 |
| DELETE | `/api/credentials/:id` | ✔ | Delete (refused if in use) | 204 |
| GET | `/api/credentials/:id/repositories` | ✔ | Discover repos | 200 |
| GET | `/api/credentials/:id/repositories/:githubId/branches` | ✔ | Discover branches | 200 |
| POST | `/api/discovery/resolve` | ✔ | Repo from a URL | 200 |
| GET | `/api/jobs` | ✔ | List jobs with health | 200 |
| POST | `/api/jobs/validate` | ✔ | Dry-run validation for the wizard | 200 |
| POST | `/api/jobs` | ✔ | Create job | 201 |
| GET | `/api/jobs/:id` | ✔ | Job detail | 200 |
| PATCH | `/api/jobs/:id` | ✔ | Edit job | 200 |
| POST | `/api/jobs/:id/enable` | ✔ | Enable (re-validates) | 200 |
| POST | `/api/jobs/:id/disable` | ✔ | Disable | 200 |
| POST | `/api/jobs/:id/archive` | ✔ | Archive (hide, keep history) | 200 |
| DELETE | `/api/jobs/:id` | ✔ | Delete permanently (job, mappings, run history) | 204 |
| POST | `/api/jobs/:id/runs` | ✔ | Run now | 202 / 200 |
| GET | `/api/jobs/:id/stats` | ✔ | Run totals + last 30 days of finished runs (charts) | 200 |
| GET | `/api/jobs/:id/restore` | ✔ | Restore commands | 200 |
| GET | `/api/runs` | ✔ | List runs (filters, cursor) | 200 |
| GET | `/api/runs/:id` | ✔ | Run detail + branch results | 200 |
| GET | `/api/runs/:id/steps` | ✔ | Step log (incremental) | 200 |
| POST | `/api/runs/:id/cancel` | ✔ | Cancel a queued run | 200 |
| GET | `/api/dashboard` | ✔ | Everything the dashboard needs, one call | 200 |
| GET | `/api/settings` | ✔ | Read settings | 200 |
| PATCH | `/api/settings` | ✔ | Update settings | 200 |
| GET | `/api/audit` | ✔ | Audit log (cursor) | 200 |
| POST | `/api/system/backup` | ✔ + password | Download a data export (.sql) | 200 (file) |

---

## 5. Health and auth

### `GET /api/health` (no auth)

Used by Docker's health check and by the UI banner.

```json
{ "status": "ok", "version": "1.0.0",
  "worker": { "lastBeatAt": "2026-12-24T09:30:00.000Z", "healthy": true } }
```

`worker.healthy` = last beat less than 2 minutes ago. `lastBeatAt` is `null` if the worker has never started. It returns only liveness information, nothing sensitive.

### `GET /api/auth/status` (no auth)

```json
{ "setupComplete": true, "authenticated": true, "username": "owner" }
```

The React app calls this first: no owner → `/setup`; not authenticated → `/login`; otherwise → the app.

### `POST /api/auth/setup` (no auth, only while no owner exists)

```ts
export const setupRequest = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(12).max(256),
}).refine((v) => v.password !== v.username, { path: ['password'], message: 'Password must differ from username.' });
```

→ `201` + `Set-Cookie` (logged in immediately) + `{ "username": "owner" }`. If an owner exists → `403 FORBIDDEN`.

### `POST /api/auth/login`

```ts
export const loginRequest = z.object({ username: z.string().max(64), password: z.string().max(256) });
```

→ `200` + `Set-Cookie` + `{ "username": "owner" }`.
Wrong credentials → `401 UNAUTHENTICATED` with the message "Invalid username or password." (the same message for both cases). Locked → `429 TOO_MANY_ATTEMPTS` + `Retry-After`.

### `POST /api/auth/logout` → `204`, cookie cleared.

### `POST /api/auth/password`

```ts
export const changePasswordRequest = z.object({
  currentPassword: z.string().max(256),
  newPassword: z.string().min(12).max(256),
});
```

→ `204`. All other sessions are deleted; the current session is rotated (new cookie).

---

## 6. Credentials

### Credential object (never contains the token)

```ts
export const credential = z.object({
  id: Id,
  label: z.string(),
  githubLogin: z.string(),
  tokenType: TokenType,
  tokenLast4: z.string().length(4),
  scopes: z.array(z.string()).nullable(),        // classic tokens only
  expiresAt: IsoDate.nullable(),
  expiringSoon: z.boolean(),                     // within 14 days
  lastValidatedAt: IsoDate,
  usedByJobs: z.number().int(),                  // active jobs using it
  createdAt: IsoDate,
  updatedAt: IsoDate,
});
```

### `GET /api/credentials` → `{ "items": Credential[] }` (no pagination; a handful of rows)

### `POST /api/credentials`

```ts
export const createCredentialRequest = z.object({
  label: z.string().trim().min(1).max(100),
  token: z.string().trim().min(20).max(512).regex(/^\S+$/, 'Token must not contain spaces.'),
});
```

→ `201` + `Credential`.
Errors: `VALIDATION`, `CONFLICT` (label exists), and upstream `AUTH_INVALID` / `ORG_APPROVAL_REQUIRED` / `NETWORK` (**nothing is stored** if GitHub validation fails).

Example success:

```json
{ "id": 3, "label": "Company org (read)", "githubLogin": "jawad", "tokenType": "fine-grained",
  "tokenLast4": "x9Qa", "scopes": null, "expiresAt": "2027-06-24T00:00:00.000Z", "expiringSoon": false,
  "lastValidatedAt": "2026-12-24T09:30:00.000Z", "usedByJobs": 0,
  "createdAt": "2026-12-24T09:30:00.000Z", "updatedAt": "2026-12-24T09:30:00.000Z" }
```

### `PATCH /api/credentials/:id`

```ts
export const updateCredentialRequest = z.object({
  label: z.string().trim().min(1).max(100),
  expectedUpdatedAt: IsoDate,
});
```

### `POST /api/credentials/:id/rotate`

```ts
export const rotateCredentialRequest = z.object({
  token: createCredentialRequest.shape.token,
  confirmIdentityChange: z.boolean().default(false),
});
```

If the new token belongs to a different GitHub user and `confirmIdentityChange` is false → `409 CONFLICT` with `details: { currentLogin, newLogin }`. The UI asks, then resends with `true`. On success, affected jobs have their ownership recomputed. If that turns a job's destination from owned to shared and breaks the prefix rule, the job is **disabled** and listed in the response:

```json
{ "credential": { "...": "..." }, "disabledJobs": [ { "id": 7, "name": "API backup", "reason": "Destination is now shared; branch names must start with gitvault/." } ] }
```

### `POST /api/credentials/:id/revalidate` → `200` + `Credential` (fresh expiry and identity).

### `DELETE /api/credentials/:id`

→ `204`. If any job (active **or** archived) references it → `409 CONFLICT` with `details: { jobs: [{ id, name, archived }] }`. Archived jobs count because the database's RESTRICT foreign key protects them too.

---

## 7. Discovery

### `GET /api/credentials/:id/repositories?refresh=false`

```ts
export const repository = z.object({
  githubId: z.number().int(),
  owner: z.string(),
  name: z.string(),
  fullName: z.string(),                           // "owner/name"
  ownerType: z.enum(['User', 'Organization']),
  visibility: Visibility,
  defaultBranch: z.string().nullable(),
  archived: z.boolean(),
  permissions: z.object({ pull: z.boolean(), push: z.boolean(), admin: z.boolean() }),
  ownership: Ownership,                           // relative to this credential's GitHub user
});
```

→ `{ "items": Repository[], "cachedAt": IsoDate }`. Filtering and search happen client-side; even 1,000 repos is a small JSON payload.

### `GET /api/credentials/:id/repositories/:githubId/branches?refresh=false`

→ `{ "items": [{ "name": "main", "sha": "…", "isDefault": true }], "cachedAt": IsoDate }`

Branch names that fail GitVault's validation are still returned, with `"selectable": false` and a `reason`, so the UI can explain why a branch can't be backed up instead of silently hiding it.

### `POST /api/discovery/resolve`

```ts
export const resolveRequest = z.object({
  credentialId: Id,
  url: z.string().trim().max(500),               // https://github.com/owner/repo(.git) or owner/repo
});
```

→ `Repository`. Non-GitHub URLs → `VALIDATION` ("Only github.com repositories are supported in this version.").

---

## 8. Jobs

### 8.1 Shared pieces

```ts
export const schedule = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('interval'), minutes: z.number().int().min(15).max(10_080) }),
  z.object({ kind: z.literal('daily'), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), tz: z.string().min(1) }),
  z.object({ kind: z.literal('cron'), expression: z.string().min(9).max(100), tz: z.string().min(1) }),
]);

export const mapping = z.object({ source: BranchName, destination: BranchName });

export const repoSelection = z.object({ credentialId: Id, githubId: z.number().int().positive() });
```

### 8.2 `POST /api/jobs/validate`: wizard dry run

The wizard calls this after each step, so problems appear immediately rather than at the final Save. **Nothing is written.**

```ts
export const validateJobRequest = z.object({
  name: z.string().trim().max(100).optional(),
  source: repoSelection.optional(),
  destination: repoSelection.optional(),
  mappings: z.array(mapping).max(100).optional(),
  schedule: schedule.optional(),
  allowPublicDestination: z.boolean().optional(),
  authorizedBy: z.string().max(200).optional(),
});
```

All fields are optional: it validates whatever has been filled in so far.

```ts
export const validateJobResponse = z.object({
  valid: z.boolean(),                           // true only when everything needed to save is present and valid
  issues: z.array(z.object({ path: z.string(), message: z.string() })),     // blocking
  warnings: z.array(z.object({ path: z.string(), code: z.string(), message: z.string() })), // non-blocking
  derived: z.object({
    ownership: Ownership.nullable(),
    suggestedMappings: z.array(mapping).nullable(),   // e.g. gitvault/<branch> for shared destinations
    destinationVisibility: Visibility.nullable(),
    nextRuns: z.array(IsoDate).max(3).nullable(),     // preview: "next 3 runs"
  }),
});
```

**Warning codes:** `DESTINATION_BRANCH_EXISTS` (FR-JOB-10 refinement), `PUBLIC_DESTINATION_OVERRIDDEN`, `CREDENTIAL_EXPIRING`, `SOURCE_IS_PUBLIC` (informational).

It always returns `200`. Issues are data here, not errors, so the wizard can show them inline. Upstream GitHub failures still return 502/503 errors.

### 8.3 `POST /api/jobs`: create

```ts
export const createJobRequest = z.object({
  name: z.string().trim().min(1).max(100),
  source: repoSelection,
  destination: repoSelection,
  mappings: z.array(mapping).min(1).max(100),
  schedule,
  allowPublicDestination: z.boolean().default(false),
  authorizedBy: z.string().trim().min(1).max(200),
  authorizationNote: z.string().trim().max(2000).nullable().default(null),
  enabled: z.boolean().default(true),
  runImmediately: z.boolean().default(true),     // enqueue the first run right after creation
});
```

→ `201` + `JobDetail` (§8.5). Runs the same validation as `/validate`; any issue → `400 VALIDATION` with `fields`. A loop includes `details.cycle`:

```json
{ "error": { "code": "VALIDATION", "message": "This job would create a sync loop.",
  "fields": [{ "path": "mappings.0", "message": "acme/api:main → you/api-backup:main → acme/api:main" }],
  "details": { "cycle": [
    { "repo": "acme/api", "branch": "main" }, { "repo": "you/api-backup", "branch": "main" }, { "repo": "acme/api", "branch": "main" } ] },
  "requestId": "…" } }
```

### 8.4 `GET /api/jobs`: list

```ts
export const jobSummary = z.object({
  id: Id,
  name: z.string(),
  enabled: z.boolean(),
  health: JobHealth,
  source: z.object({ fullName: z.string(), visibility: Visibility }),
  destination: z.object({ fullName: z.string(), visibility: Visibility, ownership: Ownership }),
  branchCount: z.number().int(),
  branches: z.array(z.string()),       // source branch names, in mapping order (added 2026-12-27)
  schedule,
  nextRunAt: IsoDate.nullable(),                 // null when disabled
  lastSuccessAt: IsoDate.nullable(),
  lastRun: z.object({
    id: Id, state: RunState, startedAt: IsoDate.nullable(), finishedAt: IsoDate.nullable(),
    progress: RunProgress.nullable(),            // live progress while running (added 2026-12-28, §9.4b)
  }).nullable(),
  warnings: z.array(z.enum(['LFS_DETECTED', 'SUBMODULES_DETECTED', 'CREDENTIAL_EXPIRING', 'CREDENTIAL_EXPIRED'])),
});
```

→ `{ "items": JobSummary[] }`. Archived jobs are excluded unless `?includeArchived=true`.

### 8.5 `GET /api/jobs/:id`: detail

```ts
export const jobDetail = jobSummary.extend({
  source: jobSummary.shape.source.extend({ githubId: z.number().int(), credential: z.object({ id: Id, label: z.string() }) }),
  destination: jobSummary.shape.destination.extend({ githubId: z.number().int(), credential: z.object({ id: Id, label: z.string() }) }),
  mappings: z.array(mapping.extend({
    lastBackedUpSha: Sha.nullable(),            // from the latest successful result for this branch
    lastBackedUpAt: IsoDate.nullable(),
    status: z.enum(['ok', 'needs_attention', 'error', 'never_run']),
  })),
  allowPublicDestination: z.boolean(),
  authorizedBy: z.string(),
  authorizationNote: z.string().nullable(),
  archivedAt: IsoDate.nullable(),
  createdAt: IsoDate,
  updatedAt: IsoDate,
});
```

### 8.6 `PATCH /api/jobs/:id`: edit

```ts
export const updateJobRequest = z.object({
  expectedUpdatedAt: IsoDate,
  name: z.string().trim().min(1).max(100).optional(),
  mappings: z.array(mapping).min(1).max(100).optional(),
  schedule: schedule.optional(),
  sourceCredentialId: Id.optional(),
  destinationCredentialId: Id.optional(),
  allowPublicDestination: z.boolean().optional(),
  authorizedBy: z.string().trim().min(1).max(200).optional(),
  authorizationNote: z.string().trim().max(2000).nullable().optional(),
});
```

- **Source and destination repositories cannot change** (module design §6.4); create a new job instead. Sending `source`/`destination` → `400 VALIDATION`.
- Editing while a run is active is allowed; the running backup uses the settings it was claimed with.
- Changing the schedule recomputes `nextRunAt`.
- `409 CONFLICT` if `expectedUpdatedAt` is stale.

### 8.7 Enable / disable / archive / delete

| Request | Result |
|---|---|
| `POST /api/jobs/:id/enable` | Re-runs permission, prefix and loop checks → `200 JobDetail` or `400 VALIDATION`. `nextRunAt` is set to the next slot after now (no backlog of missed runs) |
| `POST /api/jobs/:id/disable` | `200 JobDetail`. A queued run is cancelled; a running run finishes normally |
| `POST /api/jobs/:id/archive` | `200 JobDetail`. Disables, cancels any queued run, hides from lists. **Nothing on GitHub is touched** (FR-JOB-9). History is kept |
| `DELETE /api/jobs/:id` | `204`. Deletes the job, its branch mappings and its run history (changed 2026-12-27, was archive). `409 CONFLICT` with `details.reason: RUN_ACTIVE` while a backup of the job is running. **The destination repository is never touched**. Audited as `job.delete` |

### 8.8 `POST /api/jobs/:id/runs`: run now

No body.

| Situation | Response |
|---|---|
| No active run | `202 Accepted` + `{ "run": RunSummary, "created": true }` |
| A run is already queued or running | `200 OK` + `{ "run": RunSummary, "created": false }`. **Idempotent**: double-clicking never creates two runs |
| Job disabled or archived | `409 CONFLICT` |

### 8.9 `GET /api/jobs/:id/restore`: FR-REC-1/2

```json
{
  "cloneUrl": "https://github.com/you/api-backup.git",
  "branches": [
    {
      "destination": "gitvault/main",
      "lastBackedUpSha": "3f9c…e21a",
      "lastBackedUpAt": "2026-12-24T08:00:00.000Z",
      "commands": [
        "git clone --branch gitvault/main https://github.com/you/api-backup.git api-restore",
        "cd api-restore",
        "git log -1 --format=%H   # should print 3f9c…e21a"
      ]
    }
  ],
  "notes": ["LFS was detected in main: large files are not included in this backup."]
}
```

Commands are generated server-side from validated data. Branch names are shell-quoted when they contain characters that need it. The UI shows them in a copy-able block.

---

## 9. Runs

### 9.1 Objects

```ts
export const runSummary = z.object({
  id: Id,
  jobId: Id,
  jobName: z.string(),
  attempt: z.number().int(),
  trigger: RunTrigger,
  state: RunState,
  queuedAt: IsoDate,
  startedAt: IsoDate.nullable(),
  finishedAt: IsoDate.nullable(),
  durationMs: z.number().int().nullable(),
  branchesTotal: z.number().int().nullable(),
  branchesChanged: z.number().int().nullable(),
  commitsAdded: z.number().int().nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  nextAttemptRunId: Id.nullable(),               // set when this run ended in 'retrying'/'interrupted'
  progress: RunProgress.nullable(),              // only while state = 'running' (added 2026-12-28, §9.4b)
});

export const branchResult = z.object({
  sourceBranch: z.string(),
  destinationBranch: z.string(),
  action: BranchAction,
  attentionReason: AttentionReason.nullable(),
  srcTip: Sha.nullable(),
  oldDstTip: Sha.nullable(),
  newDstTip: Sha.nullable(),
  commitsAdded: z.number().int().nullable(),
  verified: z.boolean(),
  warnings: z.array(z.enum(['LFS_DETECTED', 'SUBMODULES_DETECTED'])),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  explanation: z.string().nullable(),           // plain-language text for needs-attention / errors (§9.5)
});

export const runDetail = runSummary.extend({
  previousRunId: Id.nullable(),
  workerId: z.string().nullable(),
  branches: z.array(branchResult),
  suggestedAction: z.string().nullable(),
});
```

### 9.2 `GET /api/runs`

Query: `jobId?`, `state?` (comma-separated, e.g. `needs_attention,failed`), `search?` (max 200 chars; matches the job name or error message, or `#123` for a run id), `limit`, `before`.
→ `{ "items": RunSummary[], "nextBefore": 812 }`, newest first.

### 9.3 `GET /api/runs/:id` → `RunDetail`

### 9.4 `GET /api/runs/:id/steps?afterSeq=0`: incremental log

```json
{ "items": [
    { "seq": 1, "at": "2026-12-24T09:30:00.100Z", "level": "info", "message": "Checking repositories" },
    { "seq": 2, "at": "2026-12-24T09:30:01.200Z", "level": "info", "message": "Fetching 2 branches from acme/api" }
  ],
  "lastSeq": 2,
  "complete": false }
```

While a run is active, the UI polls every 2–3 s with `afterSeq=<lastSeq>`, so each poll returns only *new* lines. `complete: true` once the run reaches a final state; then polling stops. Steps older than 30 days return `{ "items": [], "complete": true, "expired": true }`.

### 9.4b Live progress (added 2026-12-28)

While a run is `running`, `progress` says what the worker is doing. It is display-only: nothing
decides anything from it, and it is `null` in every other state.

```ts
export const RunProgress = z.object({
  phase: z.enum(['preparing', 'reading', 'fetching', 'pushing', 'verifying', 'inspecting']),
  branch: z.string().nullable(),                 // destination branch being pushed
  branchIndex: z.number().int().nullable(),      // 1-based
  branchTotal: z.number().int().nullable(),
  transfer: z.object({                           // git's own --progress numbers, when it prints them
    label: z.string(),                           // Downloading, Unpacking, Uploading, Compressing, Counting
    percent: z.number().nullable(),
    done: z.number().nullable(),
    total: z.number().nullable(),
    bytes: z.string().nullable(),                // as git prints it, e.g. "18.4 MiB"
    rate: z.string().nullable(),
  }).nullable(),
});
```

The worker stores it in `runs.progress_json` (a phase, branch or transfer-label change at once, otherwise
at most every 0.8 s) and clears it when the run finishes; a write that arrives after that is ignored.
The web process only reads it, so the DB stays the only web↔worker channel (A3) and the UI simply polls
faster while a run is active (run 1 s, job 1 s, lists 1.5 s). `estimateProgressPercent()` in
`@gitvault/contracts` turns it into the "about N%" figure; git's own numbers are shown as they are.

### 9.5 `explanation` and `suggestedAction`

Generated server-side from categories and reasons, so wording lives in one place:

| Condition | explanation | suggestedAction |
|---|---|---|
| `needs-attention` / `diverged` | "The history of `main` in acme/api was rewritten (for example by a force-push). Your backup was **not changed** and still contains the old history." | "Review the commits. To keep both versions, back up the new history to a different destination branch." |
| `needs-attention` / `dst-ahead` | "`gitvault/main` in the destination has commits that aren't in the source. GitVault did **not** overwrite them." | "Check who pushed to the backup branch." |
| `needs-attention` / `source-missing` | "Branch `release/1.2` no longer exists in the source. Your backup of it is safe." | "Remove this mapping if the branch was deleted on purpose." |
| `AUTH_EXPIRED` | "The GitHub token \"Company org (read)\" expired on 20 Dec." | "Create a new token on GitHub and rotate it in Credentials." |

### 9.6 `POST /api/runs/:id/cancel`

Only `queued` runs can be cancelled → `200 RunSummary` (state `cancelled`). A running run → `409 CONFLICT` ("Running backups can't be cancelled; it will finish or time out safely"). Cancelling a git push midway gains nothing, and the worker design relies on runs finishing.

---

## 10. Dashboard

### `GET /api/dashboard`

One request returns everything for the home page, polled every 30 s (every 3 s while any run is active).

```ts
export const dashboard = z.object({
  worker: z.object({ lastBeatAt: IsoDate.nullable(), healthy: z.boolean(), version: z.string().nullable() }),
  counts: z.object({
    jobs: z.number().int(), healthy: z.number().int(), needsAttention: z.number().int(),
    failing: z.number().int(), stale: z.number().int(), running: z.number().int(),
  }),
  jobs: z.array(jobSummary),
  banners: z.array(z.object({
    kind: z.enum(['WORKER_DOWN', 'CREDENTIAL_EXPIRING', 'CREDENTIAL_EXPIRED', 'JOBS_NEED_ATTENTION', 'DISK_LOW']),
    message: z.string(),
    link: z.string().nullable(),                // in-app route, e.g. "/credentials"
  })),
  anyRunActive: z.boolean(),                    // tells the UI which polling speed to use
  stats: runStats.extend({ archivedJobs: z.number().int() }),   // last 14 days, all jobs
});

/** Also returned by GET /api/jobs/:id/stats (one job, last 30 days; 404 for an unknown job). */
export const runStats = z.object({
  days: z.number().int(),
  totals: z.object({                            // every run still in history (see run retention)
    runs, succeeded, problems /* failed + needs_attention */, queued, running, commitsAdded,
  }),
  recent: z.array(z.object({                    // finished runs, newest first, at most 3000
    jobId: Id, state: RunState, finishedAt: IsoDate, commitsAdded: z.number().int().nullable(), durationMs: z.number().int().nullable(),
  })),
});
```

The browser groups `recent` into local calendar days, so the charts follow the owner's time zone without the server knowing it.

---

## 11. Settings, audit, backup

### `GET /api/settings` / `PATCH /api/settings`

```ts
export const settingsSchema = z.object({
  runRetentionDays: z.number().int().min(30).max(3650),
  stepRetentionDays: z.number().int().min(7).max(365),
  credentialExpiryWarningDays: z.number().int().min(1).max(90),
  updatedAt: IsoDate,
});
export const updateSettingsRequest = settingsSchema.omit({ updatedAt: true }).partial()
  .extend({ expectedUpdatedAt: IsoDate });
```

### `GET /api/audit?limit&before`

→ `{ "items": [{ "id", "at", "action", "targetType", "targetId", "ip", "details" }], "nextBefore" }`. Read-only.

### `POST /api/system/backup`

```ts
export const backupRequest = z.object({ password: z.string().max(256) });
```

The backup contains encrypted tokens and all configuration, so the password is re-checked even with a valid session. This protects against someone using an unlocked, logged-in browser.

→ `200`, `Content-Type: application/sql`, `Content-Disposition: attachment; filename="gitvault-backup-2026-12-24.sql"`. A data-only SQL export of every table except sessions and login attempts, importable in phpMyAdmin (see 12-mysql.md §4). `Cache-Control: no-store`. Audited. Wrong password → `401`? **No**: that would log the user out (§2.2). It returns `400 VALIDATION` with `fields: [{ path: "password", … }]`.

---

## 12. Security requirements for every endpoint

| Requirement | Applies to |
|---|---|
| Host header allow-list | All requests |
| Origin check | All `POST`/`PATCH`/`PUT`/`DELETE` |
| Session required | All except `/api/health`, `/api/auth/status`, `/api/auth/setup`, `/api/auth/login` |
| zod parsing of params, query and body (`:id` → positive int) | All. Unknown body fields are **stripped** (zod default), never trusted |
| **Request bodies are never logged** | All. Additionally, `/api/credentials*`, `/api/auth/*` and `/api/system/backup` are excluded from any debug body logging |
| Tokens never appear in any response | Credentials endpoints return `tokenLast4` only |
| Login rate limit | `/api/auth/login`, also counting `/api/auth/password` and `/api/system/backup` password failures |
| `Cache-Control: no-store` | All `/api` |
| Audit entries | setup, login (success/failure), logout, password change, credential add/rotate/delete, job create/edit/enable/disable/archive, public-destination override, backup download |

---

## 13. Wizard ↔ API flow (how the pieces fit)

```mermaid
sequenceDiagram
    participant UI as Job wizard
    participant API as Server

    UI->>API: GET /credentials
    Note over UI: Step 1: pick source credential + repo
    UI->>API: GET /credentials/1/repositories
    UI->>API: POST /jobs/validate {source}
    Note over UI: Step 2: pick branches
    UI->>API: GET /credentials/1/repositories/123/branches
    Note over UI: Step 3: pick destination
    UI->>API: GET /credentials/2/repositories
    UI->>API: POST /jobs/validate {source, destination}
    API-->>UI: derived.ownership = shared, suggestedMappings = gitvault/*
    Note over UI: Step 4: mappings (prefilled), Step 5: schedule
    UI->>API: POST /jobs/validate {…, mappings, schedule}
    API-->>UI: nextRuns preview, warnings (DESTINATION_BRANCH_EXISTS)
    Note over UI: Step 6: authorization, Step 7: review
    UI->>API: POST /jobs {all fields, runImmediately: true}
    API-->>UI: 201 JobDetail
    UI->>API: poll GET /dashboard (3 s while the first run is active)
```

---

## 14. Testing the contract

| Test | How |
|---|---|
| Every route parses input with its contract schema | Route tests send invalid bodies → `400 VALIDATION` with correct `fields.path` |
| Every response matches its schema | In tests, a helper parses each response with the response schema; any mismatch fails the test |
| GitHub token errors never produce 401 | Fake provider returns `AUTH_INVALID` → assert 502 + code |
| Run now is idempotent | Two rapid calls → second returns 200 with the same run ID |
| Stale `expectedUpdatedAt` | → 409 |
| No token in any response | Response-body scan for the test token across the whole test suite |
| Auth matrix | Each protected route without a cookie → 401; with a bad Origin → 403; bad Host → 400 |

---

## 15. Open questions for the owner

1. **API timestamps as ISO strings** (DB keeps epoch ms). Easier to read and debug; costs one conversion at the boundary.
2. **Cancel only queued runs**, not running ones (§9.6).
3. **Backup download requires your password** even when logged in (§11).
