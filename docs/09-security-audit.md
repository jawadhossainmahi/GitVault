# GitVault — Security Audit (Phase 13)

Version 1.0 · 2026-12-24 · Scope: the code at this date (`packages/core`, `packages/contracts`, `apps/server`, `apps/worker`, `apps/web`, Dockerfile, compose.yaml)
Method: threat-model review against the code, a targeted grep sweep, the automated tests that enforce each control, and the dependency audit.

## 1. What we protect, and from whom

| Asset | Why it matters |
|---|---|
| GitHub tokens | Read access to company code; write access to backup repos |
| Source code in mirrors and backups | Confidential company/client code |
| Backup history | Losing it defeats the purpose of the tool |
| GitVault login | Gives control of all of the above |

| Threat actor | Realistic? | Main defence |
|---|---|---|
| A malicious website open in the owner's browser (CSRF, DNS rebinding) | **Yes**: the main remote risk for a localhost app | SameSite=Strict cookie, Origin check, Host allow-list, JSON-only API |
| Other users or devices on the LAN | Yes | Port bound to `127.0.0.1` only |
| A compromised npm dependency | Yes | Few deps, exact versions, lockfile, `ignore-scripts` with no exceptions, bundling |
| Someone who reads a log, screenshot or support paste | Yes | Token redaction everywhere; tokens never in argv, URLs or config |
| Malware running as the owner on the PC | Out of scope | It can read the master key file. Documented as an accepted risk (A7) |
| GitHub itself, or a force-push upstream | Yes (by accident) | Fast-forward-only engine; never `+`, `--force`, `--delete` |

## 2. Controls verified

| Area | Control | Where | Enforced by test |
|---|---|---|---|
| **History safety** | Only *create* / *fast-forward*; force-push, deleted branch and modified destination stop with *Needs attention* | `domain/sync-decision.ts`, `services/sync-engine.ts` | sync-decision (12), sync-engine (15), E2E step 7 |
| | Push refspecs never contain `+`; `--force`, `--delete` and `--mirror` are refused by a guard | `assertNoForce`, `buildPushRefspec` | git-cli-ops tests |
| | Fetch only writes to `refs/vault/src/*` in the local mirror | `assertSafeFetchRefspec` | git-cli-ops tests |
| | Shared destinations only receive `gitvault/*` refs | `domain/mapping.ts`, re-checked by the run executor | mapping tests |
| | Sync loops (A→B→A) refused | `domain/loop-detection.ts` | mapping-and-loops tests |
| **Git process** | `spawn` with an args array, never a shell | `GitCliOps` | grep: no `shell: true`, `exec(` or `execSync(` in `src` |
| | Credentials via askpass + per-process env only; `credential.helper=` empty; no tokens in URLs or `.git/config` | `GitCliOps`, `git-askpass` | git-cli-ops tests (inspects config and argv) |
| | Hooks disabled (`core.hooksPath=/dev/null`); system/global git config ignored; `GIT_TERMINAL_PROMPT=0`; `GIT_ALLOW_PROTOCOL=https` | `GitCliOps.env` | git-cli-ops tests |
| | Timeouts kill the whole process group; output capped | `GitCliOps.run` | git-cli-ops tests |
| **Secrets at rest** | Tokens AES-256-GCM with a random IV and AAD `credential:<public id>` (a ciphertext can't be swapped between rows); key id in the envelope for rotation | `aes-gcm-cipher.ts` | services tests |
| | Master key = 32 random bytes from a mounted secret file; validated at startup | `AesGcmCipher.fromFile` | — |
| | Token is shown only as `…last4`; never returned by the API | `serialize.ts` | API test "never returns the token"; E2E checks the page HTML |
| | Database backup download needs password re-entry; the temp copy goes in a private (0700) folder and is deleted after sending | `routes/system.ts` | API test |
| **Auth** | Argon2id (64 MiB, t=3, p=1) | `argon2-hasher.ts` | — |
| | Session token: 32 random bytes; only its SHA-256 is stored; idle 12 h / absolute 7 d; rotated on login and password change | `auth-service.ts` | services tests |
| | Cookie `HttpOnly; SameSite=Strict; Path=/` (`Secure` when served over HTTPS) | `http.ts` | API test |
| | Login lockout: 5 failures / 15 min per IP → 429 + `Retry-After`. An unknown username still runs a dummy hash, so response timing doesn't reveal valid names | `auth-service.ts` | services + API tests |
| | `trust proxy` off, so `X-Forwarded-For` can't spoof the IP used for the lockout | `app.ts` (Express default) | grep |
| **Browser** | Host allow-list (DNS rebinding) → 400 | `middleware.ts` | API test |
| | Origin check on POST/PUT/PATCH/DELETE (CSRF) → 403 | `middleware.ts` | API test |
| | JSON-only bodies (415), 100 kB limit, zod validation of every body/query/param | `app.ts`, `http.ts`, contracts | API tests |
| | CSP `default-src 'self'; script-src 'self'; frame-ancestors 'none'; object-src 'none'; …` and no inline scripts. `style-src` allows `'unsafe-inline'` (see R4) | `app.ts` | API test; E2E checks there are no console errors |
| | `Cache-Control: no-store` on the API; `X-Powered-By` removed; `Referrer-Policy: no-referrer` | `app.ts`, `index.html` | API test |
| | React escapes all output; no `dangerouslySetInnerHTML` | `apps/web` | grep |
| | A 401 means only "GitVault session expired"; a bad GitHub token is a 502, so GitHub problems never log the owner out | `errors.ts` | API test |
| **Logging** | Token patterns (`github_pat_…`, `ghp_…`, `x-access-token:…`, `Bearer …`) redacted in run steps, audit details and error logs | `logging/redact.ts` | redaction tests |
| | Unexpected errors log the redacted stack (finding F3) | `sync-engine.ts`, `run-executor.ts` | — |
| | Audit log of security events (login, failed login, credential add/rotate/delete, job changes, backup download), kept 2 years | `system-store.ts` | services tests |
| **GitHub API** | The token is only sent to the configured API origin, including in pagination `Link` URLs | `github-rest-provider.ts` `request()` | — |
| | Responses parsed with zod; at most 50 pages; 15-second timeout | same | — |
| **Container** | Non-root `node` user; read-only root fs; `cap_drop: ALL`; `no-new-privileges`; `tini` as PID 1 | Dockerfile, compose.yaml | not executed here (no Docker) |
| | Published on `127.0.0.1:8080` only | compose.yaml | — |
| | Mirrors folder mode 0700 | Dockerfile, worker `main.ts` | runtime smoke test |
| **Supply chain** | `ignore-scripts=true` and **no exceptions** (better-sqlite3 13 ships prebuilt N-API binaries; the old postinstall rebuild was removed) | `.npmrc`, `package.json` | clean-room `npm ci --ignore-scripts` + tests pass |
| | Exact versions + lockfile; runtime image has only 2 native modules, everything else bundled | Dockerfile | — |

## 3. Findings

| # | Severity | Finding | Status |
|---|---|---|---|
| F1 | **High** (reliability) | The first backup on a fresh install crashed (`statfs` on a missing mirrors folder) | **Fixed**: see 08-testing.md D1 |
| F2 | Medium | `requireAuth` checked `req.path` inside the `/api` router, so it would have wrongly refused the public endpoints (fail-closed, not a bypass) | **Fixed** (D3) |
| F3 | Medium (operability) | Unexpected errors were logged without their cause, which makes incidents impossible to diagnose | **Fixed** (D2): redacted stack logged |
| F4 | Low | The backup download copy was written to the shared temp folder with default permissions. It holds only encrypted tokens, but it's still sensitive | **Fixed**: private `mkdtemp` folder (0700), deleted after the download |
| F5 | Low | `/tmp` is `noexec` in the hardened container, so an askpass script written at runtime couldn't run | **Fixed**: the askpass helper ships in the image (`dist/bin/git-askpass`, mode 0500), generated from the same code |
| F6 | Info | The API now returns `details.reason` (e.g. `IDENTITY_CHANGE`, `STALE`, `IN_USE`, `BAD_CREDENTIALS`). Reviewed: every `details` payload in the code holds only categories, git operation names, exit codes, logins and job references. `BAD_CREDENTIALS` is the same for an unknown user and a wrong password, so it doesn't reveal valid usernames | Accepted |

## 4. Dependency audit

`npm audit --omit=dev`: **0 vulnerabilities** in runtime dependencies.
`npm audit` (including dev): 4 moderate, all in one dev-only chain: `drizzle-kit → @esbuild-kit/* → esbuild <0.25` (GHSA-67mh-4wv8-2f99, the esbuild dev server answers cross-origin requests). GitVault never runs that dev server: drizzle-kit is only used to *generate* migration SQL on the developer's machine, and it isn't in the image. **Accepted**; re-check when drizzle-kit updates.

## 5. Accepted risks

| # | Risk | Why accepted | Mitigation |
|---|---|---|---|
| R1 | Anyone with access to the host and the master key file can decrypt the tokens (A7) | Single-user self-hosted tool; the key has to be readable by the app | Key file `chmod 600`, kept outside the data volume; use fine-grained, expiring, least-privilege tokens |
| R2 | Mirrors and backups contain source code in plain form on disk | Git needs plain objects | Full-disk encryption on the PC (BitLocker / FileVault / LUKS) is recommended in the deployment guide |
| R3 | Plain HTTP on localhost | Traffic never leaves the machine | For a VPS/NAS, put HTTPS in front (reverse proxy). Not in v1: a `trust proxy` setting, so the `Secure` cookie flag and the per-IP lockout work behind a proxy (see 10-deployment.md §7) |
| R4 | CSP allows inline styles (`style-src 'unsafe-inline'`) | Needed by React `style` props and some libraries; inline *scripts* stay blocked, which is what matters for XSS | — |
| R5 | During a git command, the token is in that one process's environment (`/proc/<pid>/environ`, readable only by the same user) | Standard askpass pattern; much better than argv or URLs | Container runs as a dedicated non-root user |
| R6 | No rate limiting on endpoints other than login | Single user; every endpoint needs a session | Login lockout |
| R7 | The GitHub client follows redirects | GitHub uses 301s for renamed repos. Node's `fetch` drops `Authorization` on cross-origin redirects | Pagination URLs are host-checked |

## 6. Before daily use

1. Use **fine-grained tokens with an expiry**: read-only for sources, write only on the backup repos.
2. Keep `secrets/master_key` backed up **separately** from the database backup. Without it the stored tokens can't be decrypted. Recovery: re-add the tokens.
3. Leave the port bound to `127.0.0.1`. To reach GitVault from other devices, use an HTTPS reverse proxy and add its host name to `GITVAULT_ALLOWED_HOSTS`.
4. Do the manual checks in 08-testing.md §5.

## 7. Addendum (2026-12-25): local sources and the owner's git login

See [11-local-sources.md](11-local-sources.md) §4. New accepted risks:

| # | Risk | Why accepted | Mitigation |
|---|---|---|---|
| R8 | Jobs without tokens use the owner's whole git login (SSH keys, credential manager), which is broader than a scoped PAT | The owner asked for it; nothing secret is stored in GitVault | Only URLs the owner typed are contacted; credentials in URLs are refused; folders limited to `GITVAULT_LOCAL_ROOTS`; same login/CSRF protection on the API |
| R9 | `git fetch` inside the owner's clone honours that repository's config (`core.sshCommand`, credential helpers) | Same as the owner running `git fetch`; needed for SSH setups | Hooks and fsmonitor disabled; `safe.directory` ownership check kept; docs say to add only trusted folders |
| R10 | Visibility of a git-URL destination can't be checked | No API for arbitrary servers | `VISIBILITY_UNKNOWN` warning on every such job |

Verified by tests: paths outside the roots and relative paths refused; URLs with user/password/token, `http://`, `ext::` and a leading `-` refused; a folder backed up into its own remote refused; remote URLs shown with credentials stripped; `fetchInRepository` refuses option-like remote names and changes only `refs/remotes/*`.
