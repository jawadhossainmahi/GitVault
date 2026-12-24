# GitVault — Deployment & Operations (Phase 14)

Version 1.0 · 2026-12-24

> **Not yet run with Docker.** Docker wasn't available on the machine where this was written, so `docker compose build/up` has not been executed. Everything inside the image *was* checked without Docker: a clean `npm ci --ignore-scripts` → build → 174 tests, plus the exact runtime layout (`dist/` + the two native modules) started from an empty folder. Do check M10 in 08-testing.md the first time you run it.

## 1. What runs

```
browser ──http://127.0.0.1:8080──▶ web container ──┐            ┌── worker container ──▶ GitHub (HTTPS)
                                   (API + UI,       │  SQLite    │   (scheduler, backups,
                                    migrations)     └─ /data/db ─┘    git mirrors in /data/mirrors)
```

| Container | Command | Volumes | Notes |
|---|---|---|---|
| `web` | `node dist/server/main.mjs` | `gitvault-data:/data` | Only process that migrates the DB. Health check on `/api/health` |
| `worker` | `node dist/worker/main.mjs` | `gitvault-data:/data`, `gitvault-mirrors:/data/mirrors` | Waits for the schema; 60 s graceful stop so running backups can finish |

Both containers use the same image and run as the non-root `node` user with a read-only filesystem, no Linux capabilities, `no-new-privileges`, and `tini` as PID 1.

## 2. First install (on your PC)

Requires Docker Desktop (Windows/macOS) or Docker Engine + Compose v2 (Linux).

```bash
cd GitVault
mkdir -p secrets
head -c 32 /dev/urandom | base64 > secrets/master_key   # Windows: use Git Bash or WSL for this line
chmod 600 secrets/master_key
docker compose up -d --build
docker compose ps        # web should become "healthy" within ~20 s
```

Open **http://127.0.0.1:8080** and create the owner account. Then:

1. **Credentials → Add token.** Create the token on GitHub as the in-app help explains: *Contents: Read-only* for sources, *Contents: Read and write* for backup repos, *Metadata: Read-only* for both, with an expiry date.
2. On GitHub, create an **empty private repository** to receive the backup.
3. **Jobs → New backup job.** Pick source, destination, branches, schedule. The first backup starts immediately.

### The master key

`secrets/master_key` encrypts the stored GitHub tokens.
- **Back it up somewhere separate** (a password manager is ideal). If you lose it, your jobs and history survive, but you'll have to re-enter every token (Credentials → Replace token).
- Never commit it. `secrets/` is in `.gitignore` and `.dockerignore`.
- If the container logs say *Cannot read the master key file*, the file's owner UID doesn't match the container user (UID 1000). On Linux: `sudo chown 1000 secrets/master_key`.

## 3. Daily use and monitoring

- The **dashboard** answers "are my backups safe?" A red banner appears when the worker is down, a token expired or is expiring, or a job needs attention.
- **Needs attention** means a branch couldn't be fast-forwarded (force-push, deleted branch, or someone changed the backup). GitVault has left the backup untouched. Open the run to see what happened and what to do.
- Your backups are normal GitHub repos: **Job → Restore** shows the exact `git clone` commands.
- Logs: `docker compose logs -f worker` (JSON lines; tokens are redacted).

Missed schedules (PC off or asleep) are caught up **once** when GitVault starts again, not once per missed slot.

## 4. Updating

```bash
docker compose down              # waits up to 60 s for running backups
git pull                         # or copy the new source
docker compose up -d --build
```

Before applying new migrations, web saves a consistent copy of the database to `/data/db/backups/gitvault-<time>-pre-migration-<n>.sqlite` (the last 5 are kept).

## 5. Backing up GitVault itself

Your **code** is in the GitHub backup repos. GitVault's own state (jobs, history, encrypted tokens) is in the `gitvault-data` volume.

- **Settings → GitVault database backup** downloads a consistent SQLite copy (asks for your password).
- Restore: stop the stack, copy the file into the volume as `/data/db/gitvault.sqlite`, and start again with the **same** master key:

```bash
docker compose down
docker run --rm -v gitvault_gitvault-data:/data -v "$PWD":/in alpine \
  sh -c 'cp /in/gitvault-backup-*.sqlite /data/db/gitvault.sqlite && chown 1000:1000 /data/db/gitvault.sqlite && rm -f /data/db/gitvault.sqlite-wal /data/db/gitvault.sqlite-shm'
docker compose up -d
```

The mirrors volume doesn't need a backup: it's a cache, rebuilt by the next run.

## 6. Configuration

All settings are environment variables. The defaults in the image suit the compose file.

| Variable | Default (image) | Meaning |
|---|---|---|
| `GITVAULT_ALLOWED_HOSTS` | `localhost:8080,127.0.0.1:8080` | Host names you type in the browser. **Change it with the port** |
| `GITVAULT_PORT` / `GITVAULT_BIND_HOST` | `8080` / `0.0.0.0` (inside the container) | The host side is published on `127.0.0.1` only |
| `GITVAULT_WORKER_CONCURRENCY` | `2` | Parallel backups (different source repos) |
| `GITVAULT_MIN_FREE_DISK_MB` | `1024` | A backup refuses to start below this |
| `GITVAULT_SESSION_IDLE_HOURS` | `12` | Idle session timeout (absolute: 7 days) |
| `GITVAULT_RUN_RETENTION_DAYS` / `GITVAULT_STEP_RETENTION_DAYS` | `180` / `30` | Initial values; change later in Settings |
| `GITVAULT_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |
| `GITVAULT_DB_PATH`, `GITVAULT_MIRRORS_DIR`, `GITVAULT_MASTER_KEY_FILE`, `GITVAULT_MIGRATIONS_DIR`, `GITVAULT_WEB_DIST`, `GITVAULT_ASKPASS_PATH` | set in the Dockerfile | Paths; change only for a non-Docker install |
| `GITVAULT_GIT_ALLOWED_PROTOCOLS` | `https` | Leave as is (tests use `file`). Jobs using your own git login always allow `file`, `https` and `ssh` |
| `GITVAULT_LOCAL_ROOTS` | the home folder | Comma-separated absolute folders that local sources may be in |

Changing the port, e.g. to 9090: set `ports: ["127.0.0.1:9090:8080"]` and `GITVAULT_ALLOWED_HOSTS: localhost:9090,127.0.0.1:9090`.

## 7. Later: VPS or NAS

The same image works unchanged. Differences:
- Put an **HTTPS reverse proxy** in front (Caddy, Traefik, nginx) and keep the container port private to it.
- Add the public host name to `GITVAULT_ALLOWED_HOSTS`.
- Known v1 limitation: no `trust proxy` setting yet. Behind a proxy, every login attempt seems to come from the proxy's IP, so the lockout is shared, and the session cookie isn't marked `Secure` (it's still `HttpOnly` + `SameSite=Strict`). Add a `GITVAULT_TRUST_PROXY` setting before exposing GitVault to the internet.
- Keep the SQLite volume on a **local** disk; WAL mode doesn't work on network filesystems (NFS/SMB).

## 8. Development (without Docker)

```bash
npm ci --ignore-scripts
head -c 32 /dev/urandom | base64 > /tmp/gv.key
export GITVAULT_MASTER_KEY_FILE=/tmp/gv.key GITVAULT_DB_PATH=./.dev/gitvault.sqlite GITVAULT_MIRRORS_DIR=./.dev/mirrors \
       GITVAULT_ALLOWED_HOSTS=localhost:8080,127.0.0.1:8080,localhost:5173
mkdir -p .dev
npm run dev:server   # API on :8080 (migrates)
npm run dev:worker   # in a second terminal
npm run dev:web      # UI with hot reload on http://localhost:5173 (proxies /api)
```

Checks: `npm run typecheck && npm test && npm run build && npm run test:e2e`.

**Local sources** (backing up a clone on this PC with your own git login) are meant for this native setup: run the bundled `node dist/server/main.mjs` and `node dist/worker/main.mjs` as your user, from a shell that has your SSH agent. Docker containers don't have your folders or git login. See [11-local-sources.md](11-local-sources.md) §5.
Schema change: edit `packages/core/src/adapters/db/schema.ts`, then `npm run db:generate`, then commit the new SQL in `packages/core/drizzle/`.

## 9. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Browser shows `{"error":{"code":"BAD_HOST"…}}` | The address you typed isn't in `GITVAULT_ALLOWED_HOSTS` |
| Dashboard: "worker is offline" | `docker compose ps` / `logs worker`. The worker waits for web's migrations at startup |
| Credential add → "organization approval required" | An org owner must approve the fine-grained token (GitHub → org settings → Personal access tokens) |
| Repo of another user not listed for a fine-grained token | Fine-grained tokens may not cover collaborator repos; use a classic token with `repo` scope |
| Run *Failed: not enough disk space* | Free space, or lower `GITVAULT_MIN_FREE_DISK_MB` |
| Job *Succeeded (warnings)*: LFS / submodules | Large LFS files and submodule contents aren't in the backup. That's by design, and GitVault always flags it |
| *Needs attention* after someone force-pushed | Expected. Read the run's explanation. To keep both histories, map the branch to a new destination branch name |
