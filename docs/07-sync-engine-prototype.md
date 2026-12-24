# GitVault — Git Sync Engine Prototype (Phase 9)

| Field | Value |
|---|---|
| Version | 1.0 |
| Date | 2026-12-24 |
| Status | Done |
| Inputs | [Module Design](04-module-design.md) §2, §3, §5.1, §6.7 |

## 1. What was built

| Module | File | Purpose |
|---|---|---|
| Domain | `packages/core/src/domain/*` | Branded types, branch-name rules, mapping rules, loop detection, **sync decision**, run state machine, scheduling math, job health |
| Errors | `packages/core/src/errors/*` | `GitVaultError`, git stderr classifier, GitHub HTTP classifier |
| Ports | `packages/core/src/ports/index.ts` | `GitOps`, `GitProvider`, `SecretCipher`, `Clock`, `Logger`, … |
| Git adapter | `packages/core/src/adapters/git/*` | `GitCliOps` (the only code that runs git), askpass helper, porcelain parser, argument guards |
| Logging | `packages/core/src/logging/*` | pino logger with redaction |
| Engine | `packages/core/src/services/sync-engine.ts` | `SyncEngine.execute(task)`: read state → fetch → decide → push → verify → inspect |

The engine takes a `SyncTask` (URLs, credentials, mirror path, mappings) and returns a `SyncOutcome`. It has no database and no GitHub API dependency. Phase 10 wraps it in a `RunExecutor` that loads jobs, decrypts tokens and records results.

## 2. Test results

**121 tests, all passing** (`npm test`, ~2 s). TypeScript strict typecheck is clean.

| Area | Tests | Highlights |
|---|---|---|
| Sync decision | 12 | All SRS §6 rules + an exhaustive invariant check: no input ever moves the destination except create/fast-forward |
| Branch names | 32 | Every git rule, `--upload-pack=` injection, `refs/` prefix |
| Mappings + loops | 9 | Prefix rule, duplicates, direct/3-hop/self loops, reverse direction allowed |
| Schedule + state + health | 12 | Catch-up runs once after 3 days off, DST-aware daily schedules, state machine, health derivation |
| Classifiers + redaction | 23 | 16 real stderr samples, HTTP headers (SSO, rate limit), token masking |
| Git adapter | 22 | Force/delete flags impossible, token only in env (verified with a fake git binary), parent env not inherited, `GIT_ALLOW_PROTOCOL` enforced, remote rejects non-fast-forward |
| **Engine (real git)** | 14 | Rules 1–6 end to end, multi-branch independence, **concurrent-push race**, LFS (incl. nested) and submodule detection, chunked push, protected branch, verification failure, unreachable source, low disk |

## 3. Findings and design refinements

| # | Finding | Resolution |
|---|---|---|
| F1 | Tests need local bare repos, but production restricts git to HTTPS | `allowedProtocols` option on `GitCliOps`: `"https"` in production (default), `"file"` only in tests. A test proves HTTPS-only mode refuses local paths |
| F2 | Passing the parent environment to git would leak unrelated secrets (e.g. `GITVAULT_MASTER_KEY_FILE` paths, other env vars) | git gets a **minimal** environment: PATH, HOME, locale and git settings only. Test-verified |
| F3 | Killing only the `git` process on timeout leaves `git-remote-https` running | git is spawned in its own process group (`detached`) and the whole group is killed |
| F4 | A push that GitHub rejects as too large must not leave the branch in a bad state | Chunked push along the first-parent chain: each intermediate push is itself a fast-forward, so the destination is always a valid prefix of the source history. Chunk size halves on each rejection |
| F5 | `git push` exits non-zero when *any* ref is rejected, even if porcelain lists per-ref results | The adapter parses per-ref results first and raises a run-level error only when git reported no refs at all |
| F6 | An "up to date" push result (someone pushed the same commit already) | Treated as success and still verified |
| F7 | `--connectivity-only` fsck is fast enough for routine checks | Used in housekeeping. A full fsck can be added as a manual action later |

## 4. Not verifiable without a real GitHub account

These items stay open and are listed in `PROJECT_STATUS.md`. They need a manual end-to-end check with throwaway repos (Phase 12 checklist):

1. Whether **fine-grained PATs** can access a personal repo owned by another user where you're a collaborator (fallback: classic PAT).
2. GitHub's exact stderr wording for SSO, protected branches and the 2 GB limit. The classifier patterns come from known messages; real samples should be added to the tests when observed.
3. Askpass authentication over HTTPS against github.com. The mechanism is tested with a fake git binary and a local askpass run, but not against GitHub itself.

## 5. How to run

```bash
npm install
npm test            # all tests
npx vitest run packages/core/test/services/sync-engine.test.ts   # engine scenarios only
```
