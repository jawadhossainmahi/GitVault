# GitVault — Integration & Testing (Phase 12)

Version 1.0 · 2026-12-24 · Status: done, apart from the manual checks that need a real GitHub account (§5)

## 1. How to run the tests

| Command | What it runs | Needs |
|---|---|---|
| `npm test` | 174 unit and integration tests (Vitest) | Node 24, git |
| `npm run typecheck` | `tsc --noEmit` for all packages, including the web app | — |
| `npm run build && npm run test:e2e` | Browser end-to-end test against the real bundled processes | Chrome (or `CHROME_PATH`), git |
| `node tests/e2e/run.mjs --screenshots <dir>` | The same, and saves a screenshot of every step | — |

## 2. Test levels

| Level | Files | Tests | What is real / what is faked |
|---|---|---|---|
| Domain rules | `packages/core/test/domain/*` | 65 | Pure functions: branch names, mappings, loop detection, sync decision, schedules, run states |
| Error classification | `test/errors/classifiers.test.ts` | 21 | git stderr samples and HTTP responses → failure categories |
| Git adapter | `test/adapters/git-cli-ops.test.ts` | 21 | **Real git** on local bare repos: askpass, refspec guards, no `+` / `--force`, timeouts, output cap, free disk space |
| Sync engine | `test/services/sync-engine.test.ts` | 15 | **Real git**: create, fast-forward, force-push, deleted branch, modified destination, push race, chunked push, LFS/submodule detection |
| Database | `test/db/database.test.ts` | 8 | **Real SQLite** with the generated migration: constraints, partial unique indexes, atomic claim, retention |
| Services | `test/services/services.test.ts` | 21 | Real SQLite + real git + fake GitHub API: auth, credentials, jobs, run queue, retries, recovery, housekeeping |
| HTTP API | `apps/server/test/api.test.ts` | 22 | Express app via supertest: Host/Origin/auth checks, 401 vs 502, 409 on stale edits, idempotent run-now, no token in any response, backup download |
| Worker | `apps/worker/test/worker.test.ts` | 1 | Real worker loops: recovery → heartbeat → claim → backup → graceful stop |
| **End to end** | `tests/e2e/run.mjs` | 10 steps | **Everything real except GitHub**: bundled `dist/` web + worker processes, real git over `file://`, real headless Chrome driven over the DevTools protocol, and a small fake GitHub REST server |

The fake GitHub server (`tests/e2e/fake-github.mjs`) implements only the 5 REST endpoints GitVault calls. Git traffic goes to local bare repos through `GITVAULT_GITHUB_WEB_URL=file://…` and `GITVAULT_GIT_ALLOWED_PROTOCOLS=file`. Production only allows `https`.

## 3. The end-to-end scenario

1. Web and worker start from `dist/`. Web migrates the database; the worker waits for the schema.
2. First-run setup creates the owner account; the dashboard appears.
3. A token is added and validated. The test also checks that the token never appears in the page HTML.
4. A job is created through the wizard: token, then source repo, destination repo, branches (`main`, `develop`), authorization. The server validates the draft live; **Create job** stays disabled until validation passes.
5. The worker backs up both branches. The test confirms the destination refs equal the source refs, and the UI shows *Healthy* and *Backed up*.
6. A new source commit + **Run now** → fast-forwarded to the backup.
7. **Source force-push** + **Run now** → the job shows *Needs attention* and **the destination ref is unchanged**. This is the core safety requirement.
8. The run detail page shows the plain-language explanation and *What to do*.
9. Restore commands, settings and logout work.
10. The browser console has no errors, so no CSP violations, failed requests or React exceptions.

## 4. Defects found by integration testing (all fixed)

| # | Found by | Defect | Fix |
|---|---|---|---|
| D1 | E2E | **First backup on a fresh install crashed**: the free-disk check ran `statfs` on a mirrors folder that didn't exist yet. Unit tests always created it first, and a Docker volume would have hidden it. | `nodeDiskSpace` measures the nearest existing parent folder (the same filesystem); the worker creates the mirrors folder (mode 0700) at startup. Regression test added. |
| D2 | E2E | Unexpected exceptions were reported as "An unexpected error occurred" and **the real cause was never logged** | The engine and executor log the redacted stack for `INTERNAL` errors |
| D3 | Review while writing API tests | `requireAuth` compared `req.path` inside the `/api` router (prefix stripped), so public endpoints like `/api/health` would have required login | Compare `req.baseUrl + req.path` |
| D4 | E2E | The job page never refreshed after a run finished | Poll the job while its latest run is queued or running |
| D5 | E2E screenshots | Restore commands for several branches cloned into the same folder | One folder per branch (`<repo>-<branch>`) |
| D6 | E2E screenshots | "Running…" button stayed on because it read the run list (refreshes every 3 s) instead of the job's own latest run | Use `job.lastRun`; refetch the run list when it changes |
| D7 | E2E console check | Logging out while a poll was in flight produced a 401 and could show "session expired" | Cancel queries and mark the session logged out before clearing the cache |
| D8 | Server review | `main.ts` picked the web folder with `.find((p) => p)`, which always returns the first path | Check `existsSync(index.html)` |
| D9 | Writing the UI | The API removed `details.reason`, so the UI couldn't tell an identity-change conflict apart from a stale edit | Pass `reason` through (none of the values are secret; reviewed in 09-security-audit.md) |

## 5. Manual checks that need a real GitHub account

These can't be automated without real accounts. Run them once before relying on GitVault daily, and again after GitHub changes token behaviour.

| # | Check | Expected |
|---|---|---|
| M1 | Add a fine-grained PAT with *Contents: read*, *Metadata: read* for an organization repo | Saved; the repo appears in the source list. If the org needs approval: a clear "organization approval required" message, shown as a 502, and you stay logged in |
| M2 | A fine-grained PAT for a repo of **another user** where you are a collaborator | Record whether GitHub lists it. If not, a classic PAT with `repo` scope is the documented fallback |
| M3 | Back up a real repo to a new empty private repo you own | Run succeeds; `git clone` of the backup shows the same `git log` |
| M4 | Back up into a repo where you are a collaborator (shared destination) | Only `gitvault/<branch>` refs are created; other branches untouched |
| M5 | Force-push on the source, then run | *Needs attention*; the backup on GitHub is unchanged |
| M6 | Revoke the token on GitHub, then run | Run fails as *auth invalid*; dashboard banner; no retry storm |
| M7 | A repo with Git LFS | Run is *Succeeded (warnings)* with the LFS warning, never a plain success |
| M8 | A repository over 2 GB (if available) | Chunked push succeeds, or a clear size error |
| M9 | Collect real stderr from failures (SSO enforcement, GH006 protected branch, rate limit) | Add them as samples in `classifiers.test.ts` |
| M10 | `docker compose up -d --build` on the target PC | Both containers healthy; UI at `http://127.0.0.1:8080`; data survives `docker compose down && up` |

## 6. Coverage gaps (known, accepted for v1)

- Real GitHub behaviour (§5). GitHub-specific error texts come from documentation, not live samples.
- The Docker image is not built in this environment (Docker isn't installed). To check the runtime layout, `dist/` plus only the two native modules was run from an empty folder (§ 10-deployment.md).
- No unit tests for individual React components. The E2E test covers the user flows; component tests can be added if the UI grows.
