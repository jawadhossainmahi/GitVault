# GitVault — Local Sources & Git-Login Destinations (addendum, 2026-12-25)

Requested by the owner after the first run: *"Instead of calling GitHub APIs, back up from the clone on my PC. When a selected branch gets new commits, back it up automatically. Use my existing git login."*

This changes a confirmed requirement ("GitHub only, tokens only"). GitHub-with-token jobs keep working unchanged. Both kinds can be mixed in one job (for example a local folder → a GitHub repository chosen with a token).

## 1. What was added

| | Before | Now (additional) |
|---|---|---|
| Source | GitHub repo + read token | **A folder on this computer** (a normal clone) |
| Destination | GitHub repo + write token | **Any git URL** (`git@github.com:me/backup.git`, `https://…`, `ssh://…`, `file:///…`) |
| Auth | Encrypted PATs | **The owner's own git login**: SSH keys/agent, credential manager, `~/.gitconfig` |
| Trigger | Schedule, manual, retry | + **`change`**: a watched branch moved |

### Source modes

- **The server's branches (recommended)**: backs up `refs/remotes/<remote>/*`, such as `origin/main`, from the clone. That's everyone's pushed work, and unpushed experiments, rebases or resets on local branches don't affect it.
  - **Fetch first** (default on): runs `git fetch <remote>` in the clone before each *scheduled/manual* backup, so teammates' commits are included. It updates only `refs/remotes/<remote>/*`. It never touches the working tree, local branches or the index. There's no `--prune`, so nothing is deleted.
- **My local branches**: backs up `refs/heads/*`, including unpushed commits. If the owner rewrites a branch (rebase, reset, amend after a backup), the job stops with *Needs attention*, like a force-push. The backup is never overwritten.

### Watching for new commits

The worker's `LocalWatcher` runs every 60 s. For each enabled job with `watch_changes` and a local source, it reads the selected refs with `git for-each-ref`: local only, no network, no fetch. When a tip moves, it queues a run with trigger `change`. Change runs skip "fetch first", because they react to refs already in the clone.

New commits are noticed after the owner commits (local mode), or pulls, fetches or pushes (remote mode). The schedule remains the safety net and does the fetching.

After a worker restart, the first look queues a run only if a tip differs from the last *verified* backup. Jobs whose latest run needs attention are left alone, because repeating the run would give the same answer.

Why polling instead of inotify or git hooks: hooks would mean writing into the owner's repositories, and file watchers on `.git` are fragile (packed refs, many platforms, Docker bind mounts). Polling `for-each-ref` once a minute costs a few milliseconds per job.

## 2. Design

- **Ports** (`packages/core/src/ports`):
  - `GitAuth = TokenAuth | SystemAuth`.
  - New `GitOps` methods: `inspectRepository`, `localRefs`, `fetchInRepository`, and `lsRemoteHeads(url, auth, refPrefix?)`.
- **GitCliOps system mode**:
  - Doesn't add `-c credential.helper=` or `GIT_CONFIG_GLOBAL=/dev/null`. Passes through `SSH_AUTH_SOCK`, `GIT_SSH(_COMMAND)`, `XDG_*`, `DBUS_SESSION_BUS_ADDRESS`, `DISPLAY`, `SSL_CERT_FILE` and `GCM_CREDENTIAL_STORE`.
  - Allowed protocols: `file:https:ssh`.
  - Unchanged in system mode: hooks disabled (`core.hooksPath=/dev/null`), `core.fsmonitor=false` (a repo config can't run a program), no prompts, args array with no shell, and push without `+`/`--force` followed by `ls-remote` verification.
- **Engine**: `SyncEndpoint.refPrefix`. The source fetch refspec becomes `+<prefix><branch>:refs/vault/src/<branch>`. The `+` applies only to GitVault's private mirror, never to the destination.
- **Domain** (`domain/git-location.ts`):
  - `checkGitUrl`: https/ssh/scp-like/file only; refuses credentials in the URL, `?`/`#`, a leading `-` and whitespace.
  - `checkLocalPath`: absolute, inside `GITVAULT_LOCAL_ROOTS`. It's checked again on the repository top level git reports, so a parent folder outside the roots is refused.
  - `sameRemote`, `refPrefixFor` / `parseRefPrefix`.
- **Loop guard**: a job is refused when the folder's selected remote is the backup URL ("copy the backup into itself"). If another remote of the folder points at the backup, a warning is shown.
- **Ownership of git URLs**: GitVault can't ask an arbitrary server who owns a repository, so the owner states *owned/shared*. Shared destinations still get only `gitvault/<branch>` writes. Visibility can't be checked either, so validation always shows `VISIBILITY_UNKNOWN`.
- **Mirrors**: `<githubId>.git` for GitHub, `<provider>-<repositoryId>.git` for the others.
- **API**:
  - `POST /api/local/inspect {path}` and `POST /api/git/check {url}`.
  - Job `source`/`destination` accept `{kind:'local',…}` / `{kind:'git',…}`.
  - `PATCH` accepts `sourceFetchFirst` and `watchChanges`.
  - Views: `repo.kind`; nullable `githubId`, `visibility` and credentials; `localSource`.

## 3. Database (migration `0001_local_sources`)

- `repositories`:
  - `provider ∈ {github, local, git}` and a new `location` column (folder or URL). `github_id`, `owner_type` and `visibility` become nullable.
  - CHECK `repositories_shape`: GitHub rows need `github_id`; the others need `location`.
  - Partial unique indexes on `(provider, github_id)` and `(provider, location)`.
- `jobs`:
  - `source_credential_id` and `destination_credential_id` become nullable (null = the owner's git login).
  - New columns: `source_ref_prefix` (CHECK: `refs/heads/` or `refs/remotes/<name>/`), `source_fetch_first` and `watch_changes`.
- `runs.trigger` gains `change`.

SQLite can't alter columns, so drizzle-kit rebuilds `repositories`, `jobs` and `runs`. Two safeguards:

1. `runMigrations` turns `foreign_keys` OFF around the migration, because dropping the old table with them ON would cascade-delete runs, mappings and mirrors. It runs `PRAGMA foreign_key_check` before turning them back ON. A pre-migration copy (`VACUUM INTO`) is taken as before.
2. The generated SQL copied the *new* columns from the old tables, which would fail. It was hand-edited so they take their defaults.

`test/db/migration.test.ts` builds a 0000 database with jobs, runs (with a retry chain), mappings, mirrors, results and steps. It migrates the database and checks that every row and reference survives.

## 4. Security trade-offs (see also 09 §7)

- **Broader access than a scoped token.** The worker can use everything the owner's git login can reach. Mitigations:
  - Only URLs the owner typed are contacted.
  - Credentials in URLs are refused.
  - Remote URLs shown from a clone have credentials stripped.
  - Folders must be inside `GITVAULT_LOCAL_ROOTS` (default: the home folder).
  - The UI requires login and same-origin requests, as before.
- **Reading the owner's repositories.** GitVault reads refs and objects and runs `git fetch` in remote mode, the same as the owner running `git fetch` there.
  - Hooks and fsmonitor are disabled.
  - The repository's own config still applies, as it does for the owner: `core.sshCommand`, credential helpers, `url.*.insteadOf`. **Only add folders you trust**, meaning your own clones, not an untrusted download.
  - Git's `safe.directory` ownership check stays on. A clone owned by another user is refused with git's own "dubious ownership" message.
- **No secrets stored** for these jobs: nothing to leak from the database.
- **Visibility unknown** for git URLs: always warned.

## 5. Deployment notes

Local sources are designed for the **native** setup (`node dist/server/main.mjs` + `node dist/worker/main.mjs` as your user), which already has your SSH agent, keys and credential manager.

In Docker, the containers don't have your git login or your folders. Using local sources there needs:

- the project folders bind-mounted at the same paths;
- `GITVAULT_LOCAL_ROOTS` set to them;
- `~/.ssh` (or `SSH_AUTH_SOCK`) mounted read-only.

That's possible but defeats some of the container isolation. GitHub-with-token jobs remain the recommended setup for Docker.

## 6. Tests added

- Core: 19 service tests (local folder → git URL, fetch-first, local mode, rewrite → needs attention, read models, validation, watcher), 3 adapter tests and 1 migration test.
- API: 1 test.
- E2E steps 9–10: the real wizard creates a folder job, and the real worker's watcher backs up a new commit within a minute.

Totals: 199 Vitest tests and the browser E2E.
