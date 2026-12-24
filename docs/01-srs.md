# GitVault — Software Requirements Specification (SRS)

| Field | Value |
|---|---|
| Version | 1.0 |
| Date | 2026-12-24 |
| Status | Approved by owner (2026-12-24) |
| Owner | Project owner (sole user) |

**Requirement status legend**

- **C — Confirmed:** explicitly agreed by the owner.
- **P — Proposed:** recommended by the architect. All P items in v1.0 were approved as-is by the owner on 2026-12-24 and are binding; the marker records where each requirement came from.

**Priority legend (MoSCoW):** **M** Must · **S** Should · **C** Could · **W** Won't (this release)

---

## 1. Introduction

### 1.1 Purpose
This document defines what GitVault v1 must do and the quality standards it must meet. It is the reference for architecture, database design, implementation and testing. It deliberately avoids technology choices (Phase 4).

### 1.2 Problem statement
The owner contributes to GitHub repositories they do not control (employer, client or team organizations). Access to that work can disappear at any time: contracts end, accounts get removed, repositories get deleted or history gets rewritten. The owner also sometimes needs to deliver their own repositories into repositories where they are only a collaborator.

GitVault keeps history-preserving copies of selected branches in GitHub repositories the owner chooses. It runs on a schedule, never destroys data on the destination, and makes every failure visible.

### 1.3 Scope of v1
**In scope:** GitHub-to-GitHub, one-way, fast-forward-only branch synchronization; scheduling; run history; retries; verification; secure credential storage; a browser UI served from a local Docker container.

**Out of scope for v1:** see §8.

### 1.4 Definitions

| Term | Meaning |
|---|---|
| **Job** | A saved backup rule: one source repo → one destination repo, a set of branch mappings and a schedule |
| **Run** | One execution of a job (manual, scheduled or catch-up) |
| **Branch mapping** | Pairing of a source branch with a destination branch name (e.g. `main` → `gitvault/main`) |
| **Fast-forward** | An update where the new commit history fully contains the old one: commits are only *added* |
| **Force-push** | An update that replaces history; commits can disappear. GitVault never does this |
| **Divergence** | The destination branch can no longer be fast-forwarded to the source (source rewritten, or destination changed by someone else) |
| **Owned repository** | A repository whose GitHub owner is the authenticated user's own account |
| **Shared repository** | Any destination repository not owned by the user (org repo, or another user's repo where the user is a collaborator) |
| **Mirror cache** | GitVault's local copy of a source repo, used to fetch only new data each run |
| **PAT** | GitHub Personal Access Token |
| **LFS** | Git Large File Storage: large files stored outside normal Git; not copied by a plain Git push |
| **Submodule** | A link from one repo to another repo; the linked repo is not copied with the parent |
| **Stale** | A job with no successful run within its expected window |

---

## 2. Overall Description

### 2.1 Product perspective
GitVault is a standalone, self-hosted web application packaged as a Docker container. It runs on the owner's Linux PC and is used through a browser at `http://localhost:<port>`. The same container must be able to move unchanged to an always-on machine (VPS, NAS) later.

It talks to:
- **GitHub Git endpoints** (HTTPS) to fetch and push commits.
- **GitHub REST API** to list repositories and branches, check permissions and visibility, and validate tokens.

### 2.2 Stakeholders

| Stakeholder | Role | Interests / concerns | How the SRS addresses them |
|---|---|---|---|
| **Owner** | Sole user, operator and developer | Never lose work; trust that backups are current; low daily effort | Fast-forward-only sync, verification, stale detection, clear alerts |
| **Future owner in a recovery situation** | Same person, after losing access | The backup must be complete and usable *without* the source | Full history preserved; plain GitHub repo; LFS/submodule warnings; restore guide |
| **Source repository owners** (employers, clients, orgs) | Indirect | Confidentiality; policy and contract compliance | Authorization record per job; private-destination enforcement |
| **Teammates in shared destination repos** | Indirect | Their branches and commits must never be touched | Prefix-only writes (`gitvault/…`); no force-push; no deletion |
| **GitHub (platform)** | External dependency | Terms of service, rate limits, push size limits | Rate-limit handling, chunked initial pushes, least-privilege tokens |

### 2.3 User characteristics
One technically capable user, comfortable with GitHub, not necessarily an expert in Git internals (LFS, refs). Error messages must be in plain language with a suggested action.

### 2.4 Operating environment
- Linux host with Docker (Docker Compose recommended).
- Browser on the same machine.
- Internet access to `github.com` and `api.github.com`.
- The host may be powered off or asleep for long periods.

### 2.5 Constraints

| ID | Constraint | Source |
|---|---|---|
| CON-1 | GitHub is the only supported provider in v1 (source and destination) | Owner (C) |
| CON-2 | Deployed as a Docker container, accessed via browser on localhost | Owner (C) |
| CON-3 | Single user | Owner (C) |
| CON-4 | Synchronization must use native Git transport; archive files (ZIP/tar) are not an acceptable substitute | Project rules |
| CON-5 | Never force-push, never delete or rewrite refs on a destination | Project rules |
| CON-6 | GitHub rejects pushes larger than ~2 GB and files larger than 100 MB | GitHub platform |
| CON-7 | GitHub REST API rate limit (~5,000 requests/hour per authenticated token) | GitHub platform |
| CON-8 | Fine-grained PATs are scoped to a single resource owner (one user *or* one org), so a source org and a personal destination may need different tokens | GitHub platform |
| CON-9 | Organizations may require token approval or SSO authorization before a token can access their repos | GitHub platform |

### 2.6 Assumptions and dependencies
- **A-1:** The owner is authorized to copy the source repositories to the chosen destinations. GitVault records this but cannot verify it.
- **A-2:** Destination repositories already exist on GitHub. GitVault does not create repositories in v1 (open issue OI-5).
- **A-3:** The host clock is reasonably accurate (for scheduling).

---

## 3. Use Cases

### UC-1 Connect a GitHub credential
1. Owner pastes a GitHub token and gives it a label (e.g. "Company org", "Personal").
2. GitVault validates it with GitHub: identity, accessible owners, permissions, expiry date.
3. GitVault stores it encrypted and shows only a masked form from then on.

**Alternatives:** the token is invalid, lacks required permissions, or needs org SSO/approval → an actionable message is shown and nothing is saved.

### UC-2 Create a backup job
1. Owner selects a source repository from the list (or enters its URL).
2. GitVault lists the source branches; the owner selects one or more.
3. Owner selects a destination repository.
4. GitVault proposes branch mappings (same names for owned destinations, `gitvault/<name>` for shared destinations). The owner may rename within the rules.
5. Owner sets a schedule and confirms the authorization statement.
6. GitVault validates the job (§4.4) and saves it.

### UC-3 Scheduled run (normal day, "Scenario 1")
1. The schedule triggers.
2. GitVault fetches new commits from the source.
3. For each mapping, if the destination can be fast-forwarded, GitVault pushes the new commits.
4. GitVault verifies that the destination tip equals the source tip.
5. The run is recorded as **Succeeded**, with commits added per branch.

### UC-4 Run cannot fast-forward (divergence)
1. During a run, GitVault detects that a destination branch cannot be fast-forwarded (source force-pushed, source branch deleted, or destination modified by someone else).
2. GitVault makes **no change** to that destination branch.
3. The run is marked **Needs attention**, with a plain-language explanation and the commit IDs involved.
4. The job stays in Needs attention until the owner acts.

### UC-5 Catch-up after downtime
1. The container starts after the PC was off.
2. GitVault finds jobs whose scheduled time passed.
3. Each overdue job runs **once** (not once per missed slot).

### UC-6 Monitor backups
1. Owner opens the dashboard.
2. For each job, GitVault shows the status, last successful backup time, next scheduled run and warnings (stale, LFS, token expiring).

### UC-7 Restore / use a backup
1. Owner opens a job and chooses "How to restore".
2. GitVault shows copyable Git commands to clone the backup repository and check out the backed-up branch (or a specific commit from a past run).

### UC-8 Deliver own repository into a shared repository
Same as UC-2/UC-3 with the owner's repo as source and a shared repo as destination. Writes are restricted to `gitvault/…` branches.

---

## 4. Functional Requirements

### 4.1 Application access

| ID | Requirement | Status | Priority |
|---|---|---|---|
| FR-ACC-1 | The UI and API require login with a single local owner account | P | M |
| FR-ACC-2 | The owner account is created on first start (setup screen); there is no default password | P | M |
| FR-ACC-3 | Sessions expire after a configurable period of inactivity | P | S |

### 4.2 Credential management

| ID | Requirement | Status | Priority |
|---|---|---|---|
| FR-CRED-1 | Store multiple labelled GitHub credentials (see CON-8) | C | M |
| FR-CRED-2 | Encrypt credentials at rest; never display a full token after saving | C | M |
| FR-CRED-3 | Validate a credential on save: identity, reachable owners, permissions, expiry date | P | M |
| FR-CRED-4 | Show a warning when a credential expires within a configurable number of days (default 14) | P | S |
| FR-CRED-5 | Replace (rotate) a credential without recreating the jobs that use it | P | S |
| FR-CRED-6 | Prevent deleting a credential used by an active job, or require disabling those jobs first | P | S |

### 4.3 Repository and branch discovery

| ID | Requirement | Status | Priority |
|---|---|---|---|
| FR-DISC-1 | List repositories accessible to a credential (personal and organization), with owner and visibility | C | M |
| FR-DISC-2 | List branches of a selected source repository on demand (dynamic, refreshable) | C | M |
| FR-DISC-3 | Add a repository by URL when it is not in the list | P | S |
| FR-DISC-4 | Cache discovery results briefly to respect rate limits (CON-7) | P | S |

### 4.4 Job management

| ID | Requirement | Status | Priority |
|---|---|---|---|
| FR-JOB-1 | Create, view, edit, enable/disable and delete jobs | C | M |
| FR-JOB-2 | A job has one source repo, one destination repo, one or more branch mappings, a schedule and the credential(s) to use | C | M |
| FR-JOB-3 | For **owned** destinations, the default destination branch name equals the source branch name | P | M |
| FR-JOB-4 | For **shared** destinations, destination branch names must start with `gitvault/`; GitVault refuses any other name | C | M |
| FR-JOB-5 | On save, validate: source readable, destination writable (non-destructive check), mappings valid, no duplicate destination branch across jobs | P | M |
| FR-JOB-6 | On save, refuse configurations that form a sync loop (A→B and B→A on the same branches, directly or through a chain) | C | M |
| FR-JOB-7 | Refuse a **public** destination by default; allow it only after an explicit per-job override with a warning | P | M |
| FR-JOB-8 | Require an authorization statement per job (who authorized the copy, optional note), stored with the job | P | M |
| FR-JOB-9 | Deleting a job never deletes or modifies anything on GitHub | C | M |
| FR-JOB-10 | Validate before saving that a new mapping will not overwrite an existing destination branch that is unrelated to the source | P | M |

### 4.5 Synchronization engine

| ID | Requirement | Status | Priority |
|---|---|---|---|
| FR-SYNC-1 | Synchronization is one-way, source → destination, per job | C | M |
| FR-SYNC-2 | Copy the complete history of each mapped branch; commit IDs in the destination are identical to the source | C | M |
| FR-SYNC-3 | Update a destination branch **only by fast-forward** | C | M |
| FR-SYNC-4 | If a fast-forward is impossible, change nothing on that destination branch and mark the run **Needs attention** with the reason and commit IDs | C | M |
| FR-SYNC-5 | If a mapped source branch no longer exists, keep the destination unchanged and mark **Needs attention** | C | M |
| FR-SYNC-6 | Never force-push; never delete, rename or rewrite any destination ref | C | M |
| FR-SYNC-7 | Never write to any destination ref other than the job's mapped branches | C | M |
| FR-SYNC-8 | If a destination branch does not exist yet, create it (first backup) | C | M |
| FR-SYNC-9 | Keep a local mirror cache per source repo and fetch only new data | P | S |
| FR-SYNC-10 | Allow at most one active run per job; a trigger arriving during a run is skipped and logged | P | M |
| FR-SYNC-11 | Push very large histories in chunks that stay under GitHub's push limit (CON-6) | P | S |
| FR-SYNC-12 | Detect Git LFS usage in mapped branches; mark the run **Succeeded with warnings** and explain that large files are not included | C | M |
| FR-SYNC-13 | Detect submodules in mapped branches; warn that linked repos are not included | C | M |
| FR-SYNC-14 | A run with no new commits completes successfully without pushing | P | M |

### 4.6 Scheduling

| ID | Requirement | Status | Priority |
|---|---|---|---|
| FR-SCHED-1 | Run jobs automatically on a configurable schedule (interval presets plus custom) | C | M |
| FR-SCHED-2 | Run a job manually ("Run now") | P | M |
| FR-SCHED-3 | On startup, run each overdue job once (catch-up) | C | M |
| FR-SCHED-4 | Limit how many runs execute at the same time (configurable) | P | S |

### 4.7 Failure handling and retry

| ID | Requirement | Status | Priority |
|---|---|---|---|
| FR-RETRY-1 | Retry **transient** failures (network errors, GitHub 5xx, rate limits) with increasing delays, up to a configurable limit | C | M |
| FR-RETRY-2 | Do **not** retry **permanent** failures (invalid or expired token, missing permission, divergence, missing branch); mark them immediately | P | M |
| FR-RETRY-3 | Classify every failure into a category from §7 and show a plain-language message with a suggested action | P | M |
| FR-RETRY-4 | If the container stops during a run, mark that run **Interrupted** on next start and schedule a new run | P | M |

### 4.8 Verification

| ID | Requirement | Status | Priority |
|---|---|---|---|
| FR-VER-1 | After pushing, confirm that each destination branch tip equals the source tip fetched in that run | C | M |
| FR-VER-2 | Mark a run successful only if verification passes for all mapped branches | C | M |
| FR-VER-3 | Periodically check the integrity of mirror caches and rebuild a corrupted cache automatically | P | C |
| FR-VER-4 | On-demand "Verify now": compare current source and destination tips without pushing | P | S |

### 4.9 History and monitoring

| ID | Requirement | Status | Priority |
|---|---|---|---|
| FR-MON-1 | Record every run: job, trigger type, start/end time, final state, and per branch: old tip, new tip, commits added, verification result, warnings, error category and message | C | M |
| FR-MON-2 | Dashboard showing every job's state, last successful backup time, next run and warnings | C | M |
| FR-MON-3 | Mark a job **Stale** when it has no successful run within a threshold (default: 2× its interval, minimum 24 h) | P | M |
| FR-MON-4 | Run detail view with a log of steps; secrets are always redacted | P | M |
| FR-MON-5 | Keep run history for a configurable period (default 180 days) | P | S |
| FR-MON-6 | Notify the owner outside the browser (e.g. desktop notification or email) on Needs attention, Failed or Stale | P | C |

### 4.10 Recovery

| ID | Requirement | Status | Priority |
|---|---|---|---|
| FR-REC-1 | For each job, show copyable Git commands to clone the backup and check out a mapped branch | P | M |
| FR-REC-2 | For any successful past run, show the commit ID that was backed up and the command to check it out | P | S |
| FR-REC-3 | Guided restore into a new empty repository | P | W (v2) |

### 4.11 Run states

| State | Meaning |
|---|---|
| Queued | Waiting to start |
| Running | In progress |
| Succeeded | All branches synced and verified |
| Succeeded with warnings | Synced and verified, but something is not included (LFS, submodules) |
| Needs attention | Stopped safely; owner decision required (divergence, missing branch) |
| Retrying | Transient failure; another attempt is scheduled |
| Failed | Permanent failure or retries exhausted |
| Interrupted | Container stopped mid-run |

---

## 5. Non-Functional Requirements

### 5.1 Security

| ID | Requirement | Status | Priority |
|---|---|---|---|
| NFR-SEC-1 | Encrypt credentials with authenticated encryption; keep the master key outside the database and the image (environment or secret file) | C | M |
| NFR-SEC-2 | Secrets never appear in logs, error messages, URLs, process arguments, Git config files or the browser after saving | P | M |
| NFR-SEC-3 | The container publishes its port on `127.0.0.1` only by default | P | M |
| NFR-SEC-4 | Protect against CSRF and DNS rebinding (CSRF tokens, strict `Host`/`Origin` checks) | P | M |
| NFR-SEC-5 | Passwords are stored with a slow, salted password hash | P | M |
| NFR-SEC-6 | The container runs as a non-root user | P | S |
| NFR-SEC-7 | Documentation recommends least-privilege tokens (read-only for sources; contents write only on destinations) | P | S |
| NFR-SEC-8 | Audit log of security-relevant actions (login, credential add/rotate/delete, job create/delete, public-destination override) | P | S |

### 5.2 Reliability and data integrity

| ID | Requirement | Status | Priority |
|---|---|---|---|
| NFR-REL-1 | After any run, every destination branch is either at its previous tip or at the new verified tip, never anything else | C | M |
| NFR-REL-2 | Running the same job twice in a row with no source changes produces no destination change (idempotent) | P | M |
| NFR-REL-3 | A crash, restart or power loss at any point never corrupts GitVault's database or leaves a destination in a non-fast-forward state | P | M |
| NFR-REL-4 | GitVault never reports success unless verification passed (no silent failures) | C | M |

### 5.3 Performance and capacity (initial targets)

| ID | Requirement | Status | Priority |
|---|---|---|---|
| NFR-PERF-1 | A run with no new commits completes within 15 s per job under normal network conditions | P | S |
| NFR-PERF-2 | Supports at least 50 jobs and 200 branch mappings on a typical PC | P | S |
| NFR-PERF-3 | Supports repositories with full histories of several GB (chunked initial push) | P | S |
| NFR-PERF-4 | The UI stays responsive while runs execute (runs happen in the background) | P | M |

### 5.4 Usability

| ID | Requirement | Status | Priority |
|---|---|---|---|
| NFR-USE-1 | Every error shows: what happened, whether the backup is still safe, and what to do next | P | M |
| NFR-USE-2 | The dashboard answers "Are my backups current?" at a glance | P | M |

### 5.5 Maintainability and portability

| ID | Requirement | Status | Priority |
|---|---|---|---|
| NFR-MNT-1 | GitHub-specific logic sits behind a provider interface so other providers can be added without changing the sync engine | P | M |
| NFR-MNT-2 | The sync engine has automated tests covering every scenario in §6 | P | M |
| NFR-MNT-3 | Database schema changes use versioned migrations | P | M |
| NFR-POR-1 | All persistent state lives in Docker volumes; the same image runs on a PC or server without changes | C | M |
| NFR-POR-2 | Documented procedure to back up and restore GitVault itself (database + master key) | P | S |

### 5.6 Observability

| ID | Requirement | Status | Priority |
|---|---|---|---|
| NFR-OBS-1 | Structured application logs with run and job identifiers | P | S |
| NFR-OBS-2 | A health endpoint for the container (used by Docker health checks) | P | S |

---

## 6. Synchronization Rules (decision table)

For each branch mapping in a run:

| # | Situation | Action on destination | Run state |
|---|---|---|---|
| 1 | Destination branch missing | Create it at the source tip | Succeeded |
| 2 | Destination tip = source tip | Nothing | Succeeded (no changes) |
| 3 | Destination tip is an ancestor of source tip (new commits only) | Fast-forward push | Succeeded |
| 4 | Source tip is an ancestor of destination tip (destination ahead) | Nothing | Needs attention ("destination has extra commits") |
| 5 | Histories diverged (source force-pushed, or destination modified) | Nothing | Needs attention ("history was rewritten") |
| 6 | Source branch deleted | Nothing | Needs attention ("source branch no longer exists") |
| 7 | Push rejected by GitHub branch protection | Nothing | Failed ("destination branch is protected") |
| 8 | Any branch verification mismatch after push | Nothing further | Failed ("verification failed") |

**Multi-branch jobs:** each mapping is evaluated independently. One mapping in Needs attention does not block the others (open issue OI-6 proposes optional all-or-nothing).

---

## 7. Failure Categories

| Category | Examples | Retried? | Suggested action shown |
|---|---|---|---|
| NETWORK | DNS failure, timeout, connection reset | Yes | None; automatic retry |
| GITHUB_UNAVAILABLE | HTTP 5xx | Yes | None; automatic retry |
| RATE_LIMITED | API or Git rate limit | Yes, after the reset time | None; automatic retry |
| AUTH_INVALID | Token revoked or wrong | No | Replace the credential |
| AUTH_EXPIRED | Token past expiry date | No | Create a new token and rotate it |
| ORG_APPROVAL_REQUIRED | SSO not authorized, or org requires token approval | No | Authorize the token for the org on GitHub |
| PERMISSION_DENIED | No read on source or no write on destination | No | Check repo access / token permissions |
| REPO_NOT_FOUND | Repo deleted, renamed or access removed | No | Check the repo; the backup is unaffected |
| DIVERGED | Rules 4–5 in §6 | No | Review the commits; decide manually |
| SOURCE_BRANCH_MISSING | Rule 6 in §6 | No | Remove the mapping or point it elsewhere |
| PROTECTED_BRANCH | Rule 7 in §6 | No | Change mapping or protection settings |
| PUSH_TOO_LARGE | Exceeds GitHub limits | No (after chunking fails) | See documentation |
| VERIFICATION_FAILED | Rule 8 in §6 | No | Run "Verify now"; report if repeated |
| INTERNAL | Unexpected error | No | See run log |

---

## 8. Out of Scope for v1

| Item | Reason / target |
|---|---|
| Providers other than GitHub | CON-1; architecture keeps the door open (NFR-MNT-1) |
| Automatic archiving on divergence | Owner chose stop-and-alert; manual "archive and continue" is a v2 candidate |
| Copying LFS objects | Detection and warning only in v1; copying is a v2 candidate |
| Backing up submodule repos automatically | Owner can create separate jobs |
| Tags, releases, issues, pull requests, wikis | Only branches in v1 (see OI-1 for tags) |
| Multi-user accounts, roles | CON-3 |
| Two-way sync / merging | Contradicts one-way design |
| Creating destination repos automatically | OI-5 |
| ZIP/tar archive backups | CON-4 |

---

## 9. Open Issues

| ID | Question | Proposed answer |
|---|---|---|
| OI-1 | Should tags be backed up? | v1: no. Revisit after the engine prototype |
| OI-2 | Which outside-the-browser notification (desktop, email, none)? | Decide in Phase 4 |
| OI-3 | Minimum schedule interval? | 15 minutes |
| OI-4 | Allow public destinations at all (FR-JOB-7)? | Yes, with explicit override |
| OI-5 | Should GitVault create the destination repo (private) if it doesn't exist? | v2 |
| OI-6 | Multi-branch jobs: independent or all-or-nothing? | Independent by default |
| OI-7 | Run-history retention default? | 180 days |

---

## 10. v1 Acceptance Criteria

v1 is accepted when all of the following are demonstrated:

1. A GitHub token is saved, validated and shown only masked; it never appears in logs or the database in plain text.
2. A job backing up two branches from an org repo to a private personal repo completes, and `git clone` of the destination shows identical commit IDs.
3. New source commits appear in the destination after the next scheduled run.
4. A source force-push results in **Needs attention**, with the destination branch unchanged.
5. A deleted source branch results in **Needs attention**, with the destination branch unchanged.
6. A job targeting a shared repo cannot write outside `gitvault/…`.
7. A loop configuration (A→B, B→A) is refused at save time.
8. Stopping Docker during a run, then restarting it, marks the run Interrupted and a new run succeeds.
9. Missed scheduled runs are caught up exactly once after restart.
10. A repo using LFS produces **Succeeded with warnings**.
11. An expired or revoked token produces a clear AUTH_* failure without retries.
12. The dashboard shows last successful backup time and flags stale jobs.

---

## 11. Traceability (core features → requirements)

| Core feature (project brief) | Requirements |
|---|---|
| Multiple Git provider integrations | CON-1, NFR-MNT-1 (deferred beyond GitHub) |
| Repository discovery and management | FR-DISC-1..4, FR-JOB-1 |
| External organization repository support with authorization | FR-CRED-1, FR-JOB-8, CON-8, CON-9 |
| Dynamic branch discovery and selection | FR-DISC-2, FR-JOB-2 |
| One-way repository synchronization | FR-SYNC-1, FR-JOB-6 |
| Git commit and history preservation | FR-SYNC-2, FR-SYNC-3, FR-SYNC-6, CON-4 |
| Branch mapping | FR-JOB-3, FR-JOB-4, FR-JOB-10 |
| Automatic and scheduled backups | FR-SCHED-1..4 |
| Backup execution history and monitoring | FR-MON-1..6 |
| Failure detection and retry | FR-RETRY-1..4, §7 |
| Backup verification and recovery | FR-VER-1..4, FR-REC-1..3 |
| Secure credential management | FR-CRED-1..6, NFR-SEC-1..2 |
