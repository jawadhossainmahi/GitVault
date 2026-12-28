// End-to-end test: real bundled web + worker processes, real git, real Chrome, fake GitHub API.
// Usage: npm run build && node tests/e2e/run.mjs [--screenshots <dir>]
// Requires: google-chrome (or CHROME_PATH), git.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launchChrome } from './cdp.mjs';
import { startFakeGitHub } from './fake-github.mjs';

const root = resolve(import.meta.dirname, '../..');
const shotsArg = process.argv.indexOf('--screenshots');
const shots = shotsArg > 0 ? resolve(process.argv[shotsArg + 1]) : null;
if (shots) mkdirSync(shots, { recursive: true });
const chromePath = process.env.CHROME_PATH ?? ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(existsSync);
if (!chromePath) { console.error('Chrome not found (set CHROME_PATH).'); process.exit(2); }
if (!existsSync(join(root, 'dist/server/main.mjs')) || !existsSync(join(root, 'dist/web/index.html'))) { console.error('Run `npm run build` first.'); process.exit(2); }

const tmp = mkdtempSync(join(tmpdir(), 'gitvault-e2e-'));
// A throwaway MySQL database on the local server (DB_HOST/DB_PORT/DB_USERNAME/DB_PASSWORD, default root@127.0.0.1).
const dbEnv = {
  DB_HOST: process.env.DB_HOST ?? '127.0.0.1', DB_PORT: process.env.DB_PORT ?? '3306',
  DB_USERNAME: process.env.DB_USERNAME ?? 'root', DB_PASSWORD: process.env.DB_PASSWORD ?? '',
  DB_DATABASE: `gitvault_e2e_${process.pid}`,
};
async function dropE2eDatabase() {
  const { default: mysql } = await import('mysql2/promise');
  const conn = await mysql.createConnection({ host: dbEnv.DB_HOST, port: Number(dbEnv.DB_PORT), user: dbEnv.DB_USERNAME, password: dbEnv.DB_PASSWORD });
  try { await conn.query('DROP DATABASE IF EXISTS ??', [dbEnv.DB_DATABASE]); } finally { await conn.end(); }
}
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'dev@example.test', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'dev@example.test', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
const head = (bare, branch) => { try { return execFileSync('git', ['rev-parse', '--verify', '-q', `refs/heads/${branch}`], { cwd: bare, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } };
const procs = [];
let chrome;
let step = 0;
const log = (m) => console.log(`  ${++step}. ${m}`);
const shot = async (name) => { if (shots && chrome) await chrome.screenshot(join(shots, `${String(step).padStart(2, '0')}-${name}.png`)); };

async function main() {
  // ---- world: GitHub repos as local bare repositories (served via file://)
  const gh = join(tmp, 'github');
  mkdirSync(join(gh, 'acme'), { recursive: true });
  mkdirSync(join(gh, 'me'), { recursive: true });
  const src = join(gh, 'acme', 'api.git');
  const dst = join(gh, 'me', 'api-backup.git');
  git(tmp, 'init', '--bare', '-b', 'main', src);
  git(tmp, 'init', '--bare', '-b', 'main', dst);
  const work = join(tmp, 'work');
  git(tmp, 'clone', src, work);
  writeFileSync(join(work, 'README.md'), '# api\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'initial');
  git(work, 'push', 'origin', 'HEAD:main');
  git(work, 'checkout', '-b', 'develop');
  writeFileSync(join(work, 'dev.txt'), 'wip\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'dev work');
  git(work, 'push', 'origin', 'develop');
  git(work, 'checkout', 'main');

  const TOKEN = `github_pat_${randomBytes(24).toString('hex')}`;
  const branchesOf = (bare) => () => git(bare, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads').split('\n').filter(Boolean).map((l) => { const [name, sha] = l.split(' '); return { name, sha }; });
  const fake = await startFakeGitHub({
    tokens: { [TOKEN]: { login: 'me', id: 1 } },
    repos: [
      { id: 100, owner: 'acme', ownerType: 'Organization', name: 'api', access: { [TOKEN]: 'pull' }, branches: branchesOf(src) },
      { id: 200, owner: 'me', name: 'api-backup', access: { [TOKEN]: 'push' }, branches: branchesOf(dst) },
    ],
  });

  // ---- GitVault: bundled web + worker, exactly as in the Docker image
  const port = 18000 + Math.floor(Math.random() * 1000);
  const keyFile = join(tmp, 'master.key');
  writeFileSync(keyFile, randomBytes(32).toString('base64'), { mode: 0o600 });
  const env = {
    ...process.env,
    GITVAULT_PORT: String(port), GITVAULT_BIND_HOST: '127.0.0.1', GITVAULT_ALLOWED_HOSTS: `127.0.0.1:${port}`,
    ...dbEnv, GITVAULT_MIRRORS_DIR: join(tmp, 'mirrors'),
    GITVAULT_MASTER_KEY_FILE: keyFile, GITVAULT_MIN_FREE_DISK_MB: '0', GITVAULT_LOG_LEVEL: 'warn',
    GITVAULT_GITHUB_API_URL: `http://127.0.0.1:${fake.port}`, GITVAULT_GITHUB_WEB_URL: `file://${gh}`, GITVAULT_GIT_ALLOWED_PROTOCOLS: 'file', GITVAULT_LOCAL_ROOTS: tmp,
  };
  mkdirSync(join(tmp, 'data'), { recursive: true });
  for (const p of ['server', 'worker']) {
    const child = spawn(process.execPath, [join(root, `dist/${p}/main.mjs`)], { env, cwd: tmp, stdio: ['ignore', 'inherit', 'inherit'] });
    procs.push(child);
  }
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 200)); }
  log('GitVault web + worker started');

  chrome = await launchChrome(chromePath, join(tmp, 'chrome'), 19000 + Math.floor(Math.random() * 1000));
  const c = chrome;
  if (process.env.E2E_COLOR_SCHEME) await c.colorScheme(process.env.E2E_COLOR_SCHEME); // light | dark

  // ---- 1. first-run setup
  await c.goto(base);
  await c.waitText('Create the owner account');
  await shot('setup');
  await c.type('#username', 'owner');
  await c.type('#password', 'correct horse battery staple');
  await c.type('#confirm', 'correct horse battery staple');
  await c.click('Create account');
  await c.waitText('Protect your first repository'); // first run: a welcome panel, not empty charts
  const wantDark = process.env.E2E_COLOR_SCHEME === 'dark';
  if (await c.evaluate(`document.documentElement.classList.contains('dark')`) !== wantDark) throw new Error('theme does not follow the OS colour scheme');
  log('owner account created, overview shown in the OS colour scheme');
  await shot('dashboard-empty');

  // ---- 2. add a token (first: the modal's unsaved-changes guard, Escape handling and focus return)
  await c.click('GitHub accounts');
  await c.waitText('No GitHub tokens yet');
  // Focus, then activate (as a keyboard user does): element.click() alone does not move focus.
  await c.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find(e => e.innerText.trim() === 'Add token'); b.focus(); b.click(); })()`);
  await c.type('#label', 'draft');
  await c.press('Escape');
  await c.waitText('Discard your unsaved changes?');
  await c.click('Keep editing');
  if (!(await c.evaluate(`!!document.querySelector('dialog[open]')`))) throw new Error('"Keep editing" closed the dialog');
  await c.press('Escape');
  await c.click('Discard');
  await c.waitFor(`!document.querySelector('dialog[open]')`, 'the dialog to close after Discard');
  await c.waitFor(`document.activeElement?.innerText?.trim() === 'Add token'`, 'focus to return to the Add token button');
  log('modal: Escape asks before discarding typed input; focus returns to the opener');
  await c.click('Add token');
  await c.type('#label', 'Personal');
  await c.type('#token', TOKEN);
  await c.click('Check and save');
  await c.waitText('GitHub user me');
  if (await c.evaluate(`document.body.innerHTML.includes(${JSON.stringify(TOKEN)})`)) throw new Error('token leaked into the page');
  log('token validated against (fake) GitHub and saved; never shown again');
  await shot('credentials');

  // ---- 3. create a job with the wizard
  await c.goto(`${base}/jobs/new`);
  await c.click('GitHub, with a token');
  await c.select('#src-cred', 1);
  await c.click('acme/api');
  await c.waitText('Selected acme/api');
  await shot('wizard-source');
  await c.click('Next');
  await c.click('GitHub, with a token');
  await c.select('#dst-cred', 1);
  await c.click('me/api-backup');
  await c.waitText('Selected me/api-backup');
  await c.click('Next');
  await c.check('main');
  await c.check('develop');
  await shot('wizard-branches');
  await c.click('Next');
  // "Whose code": someone else's needs a note of who allowed it; Create stays off until it's filled in.
  await c.waitText('Whose code is this?');
  await c.check("Someone else's code");
  await c.waitFor(`[...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Create job').disabled`, 'Create job disabled without a permission note');
  await c.type('#auth-by', 'Team lead, e2e test');
  await c.waitFor(`![...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Create job').disabled`, 'server validation to pass');
  await shot('wizard-confirm');
  await c.click('Create job');
  await c.waitText('Recent runs');
  await c.waitText('Permission: Team lead, e2e test');
  log('job created via the wizard (server-validated, permission recorded), first run queued');

  // ---- 4. the worker backs it up
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && (head(dst, 'main') !== head(src, 'main') || head(dst, 'develop') !== head(src, 'develop'))) await new Promise((r) => setTimeout(r, 300));
  if (head(dst, 'main') !== head(src, 'main') || head(dst, 'develop') !== head(src, 'develop')) throw new Error('backup did not arrive');
  await c.waitText('Backed up', 15_000);
  await c.waitText('Healthy', 15_000);
  log(`backup pushed: main=${head(dst, 'main').slice(0, 8)} develop=${head(dst, 'develop').slice(0, 8)}; UI shows Healthy`);
  await shot('job-healthy');
  const jobUrl = await c.evaluate('location.href');
  // Addresses carry encrypted refs, never database ids; an old numeric link is rewritten to the ref.
  if (!/\/jobs\/[A-Za-z0-9_-]{22}$/.test(jobUrl)) throw new Error(`job URL shows a raw id: ${jobUrl}`);
  await c.goto(`${base}/jobs/1`);
  await c.waitFor(`location.pathname === ${JSON.stringify(new URL(jobUrl).pathname)}`, 'numeric job link rewritten to its ref');
  await c.waitText('Recent runs');
  await c.click('Overview');
  await c.waitText('Recent backup activity');
  await c.waitText('Healthy');
  await c.waitFor(`!/Backing up|Pending/.test(document.body.innerText)`, 'overview to show the finished run');
  await shot('dashboard');

  // ---- dashboard panels can be dragged anywhere (snap preview, saved per browser) and moved with the keyboard
  const order = () => c.evaluate(`JSON.stringify([...document.querySelectorAll('[data-widget]')].map((e) => e.dataset.widget))`);
  const saved = () => c.evaluate(`localStorage.getItem('gitvault-dashboard-layout')`);
  await c.evaluate('window.scrollTo(0, 0)');
  const handle = await c.evaluate(`(() => { const r = document.querySelector('[data-widget="upcoming"] [data-drag-handle]').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  const kpis = await c.evaluate(`(() => { const r = document.querySelector('[data-widget="kpis"]').getBoundingClientRect(); return [r.right - r.width * 0.1, r.top + r.height / 2]; })()`);
  await c.drag(handle[0], handle[1], kpis[0], kpis[1], async () => {
    await new Promise((r) => setTimeout(r, 250));
    await shot('dashboard-dragging');
  });
  await c.waitFor(`${JSON.stringify(JSON.stringify([['kpis', 'upcoming'], ['runs'], ['commits', 'attention'], ['activity', 'outcomes'], ['repos']]))} === localStorage.getItem('gitvault-dashboard-layout')`, 'panel dropped next to the key figures');
  await c.goto(`${base}/`);
  await c.waitText('Recent backup activity');
  if (!(await order()).startsWith('["kpis","upcoming"')) throw new Error(`layout not kept after reload: ${await order()}`);
  await c.evaluate(`document.querySelector('[data-widget="upcoming"] [data-drag-handle]').focus()`);
  await c.press('ArrowDown');
  await c.waitFor(`JSON.parse(localStorage.getItem('gitvault-dashboard-layout'))[1].join() === 'upcoming'`, 'keyboard move to its own row');
  await c.click('Reset layout');
  await c.waitFor(`localStorage.getItem('gitvault-dashboard-layout') === null`, 'layout reset');
  if (await saved() !== null) throw new Error('reset did not clear the saved layout');
  log('dashboard panels: mouse drag with snap preview, keyboard move, kept after reload, reset');
  await c.goto(jobUrl);
  await c.waitText('Recent runs');

  // ---- 5. a new commit is picked up by "Run now"
  writeFileSync(join(work, 'feature.txt'), 'feature\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'feature');
  git(work, 'push', 'origin', 'main');
  await c.click('Run now');
  const d2 = Date.now() + 30_000;
  while (Date.now() < d2 && head(dst, 'main') !== head(src, 'main')) await new Promise((r) => setTimeout(r, 300));
  if (head(dst, 'main') !== head(src, 'main')) throw new Error('fast-forward did not arrive');
  log('new commit fast-forwarded to the backup');

  // ---- 6. force-push on the source: GitVault must stop and leave the backup untouched
  const before = head(dst, 'main');
  git(work, 'reset', '--hard', 'HEAD~1'); // drop the 'feature' commit that is already backed up
  writeFileSync(join(work, 'rewrite.txt'), 'rewritten history\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'rewritten');
  git(work, 'push', '--force', 'origin', 'main');
  await new Promise((r) => setTimeout(r, 2500)); // let the UI notice the previous run finished
  await c.click('Run now');
  await c.waitText('This backup needs your attention', 30_000);
  if (head(dst, 'main') !== before) throw new Error('backup was modified after a force-push!');
  log('source force-push detected: job "Needs attention", backup left untouched');
  await shot('job-needs-attention');

  // ---- 7. run detail explains what happened
  await c.evaluate(`[...document.querySelectorAll('a')].find(a => /^#\\d+$/.test(a.innerText.trim())).click()`);
  await c.waitText('What to do');
  await c.waitText('Needs attention');
  await c.waitText('Change branch mapping'); // the problem comes with its fixes
  await c.waitText('backup kept at');
  if (!/^\/runs\/[A-Za-z0-9_-]{22}$/.test(await c.evaluate('location.pathname'))) throw new Error('run URL shows a raw id');
  log('run detail shows the explanation, the fixes and where the backup was kept');
  await shot('run-detail');

  // ---- 8. restore instructions
  await c.evaluate('history.back()');
  await c.click('Restore');
  await c.waitText('git clone');
  await shot('restore');

  // ---- 9. local folder → git URL with the owner's own git login (no token), then auto-backup on new commits
  const localBackup = join(tmp, 'local-backup.git');
  git(tmp, 'init', '--bare', '-b', 'main', localBackup);
  git(work, 'fetch', '--quiet', 'origin');
  await c.goto(`${base}/jobs/new`);
  await c.type('#local-path', work);
  await c.click('Check');
  await c.waitText('Found');
  await shot('wizard-local-source');
  await c.click('Next');
  await c.type('#git-url', `file://${localBackup}`);
  await c.click('Check');
  await c.waitText('Your git login can reach');
  await c.click('Next');
  await c.check('main');
  await c.click('Next');
  // "My own code" is the default: nothing to type.
  await c.waitFor(`![...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Create job').disabled`, 'server validation to pass (local job)');
  await c.click('Create job');
  await c.waitText('Recent runs');
  await c.waitText('My own code');
  const originMain = () => git(work, 'rev-parse', 'refs/remotes/origin/main');
  const d3 = Date.now() + 30_000;
  while (Date.now() < d3 && head(localBackup, 'main') !== originMain()) await new Promise((r) => setTimeout(r, 300));
  if (head(localBackup, 'main') !== originMain()) throw new Error('local-folder backup did not arrive');
  await c.waitText('Healthy', 15_000);
  log('local folder backed up to a git URL with the owner\'s git login (no token)');
  await shot('job-local');
  writeFileSync(join(work, 'watched.txt'), 'watched\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'watched');
  git(work, 'push', 'origin', 'main'); // moves origin/main in the clone: the watcher sees it
  const d4 = Date.now() + 90_000;
  while (Date.now() < d4 && head(localBackup, 'main') !== originMain()) await new Promise((r) => setTimeout(r, 500));
  if (head(localBackup, 'main') !== originMain()) throw new Error('watcher did not back up the new commit');
  await c.waitText('New commits', 15_000);
  log('new commit in the folder backed up automatically by the watcher (trigger "New commits")');

  // ---- 9b. live progress. Real test backups take ~100 ms, too fast to watch, so a running backup
  // with progress is placed in the database (as the worker writes it) and the screens must follow it.
  {
    const { default: mysql } = await import('mysql2/promise');
    const db = await mysql.createConnection({ host: dbEnv.DB_HOST, port: Number(dbEnv.DB_PORT), user: dbEnv.DB_USERNAME, password: dbEnv.DB_PASSWORD, database: dbEnv.DB_DATABASE, timezone: 'Z' });
    try {
      const [[job]] = await db.query("SELECT id, source_repository_id AS src FROM jobs WHERE name = 'acme/api backup'");
      const progress = (p) => JSON.stringify({ branch: null, branchIndex: null, branchTotal: null, transfer: null, ...p });
      const started = new Date(Date.now() - 75_000);
      const [ins] = await db.query(
        "INSERT INTO runs (job_id, source_repository_id, attempt, `trigger`, state, not_before, queued_at, started_at, progress_json) VALUES (?, ?, 1, 'manual', 'running', ?, ?, ?, ?)",
        [job.id, job.src, started, started, started, progress({ phase: 'pushing', branch: 'main', branchIndex: 1, branchTotal: 2,
          transfer: { label: 'Uploading', percent: 62, done: 1240, total: 2000, bytes: '18.4 MiB', rate: '2.10 MiB/s' } })]);
      await c.click('Repositories');
      await c.click('acme/api backup');
      await c.waitText('Backing up now');
      await c.waitText('Backing up main (1 of 2)');
      await shot('job-live');
      await c.evaluate(`document.querySelector('[aria-label="Open the running backup"]').click()`);
      await c.waitText('1,240 of 2,000 objects');
      await c.waitText('Uploading 62%');
      if (!(await c.evaluate(`!!document.querySelector('[role=progressbar][aria-valuenow]')`))) throw new Error('live progress bar has no value');
      await shot('run-live');
      await db.query('UPDATE runs SET progress_json = ? WHERE id = ?', [progress({ phase: 'verifying' }), ins.insertId]);
      await c.waitText('Verifying the backup', 5_000); // the page follows the worker within a few seconds
      await db.query('DELETE FROM runs WHERE id = ?', [ins.insertId]);
    } finally {
      await db.end();
    }
    log('live progress: stages, bar, git transfer numbers; the page follows updates by itself');
  }

  // ---- 10b. search jobs and runs, then delete a job (its backup repository must stay intact)
  await c.click('Repositories');
  await c.waitText('acme/api backup');
  await c.type('input[aria-label="Search jobs"]', 'work');
  await c.evaluate(`new Promise((r) => setTimeout(r, 300))`);
  if (await c.hasText('acme/api backup')) throw new Error('job search did not filter the list');
  await c.waitText('work backup');
  await shot('jobs-search');
  const backupBefore = head(localBackup, 'main');
  await c.evaluate(`document.querySelector('[aria-label="Delete work backup"]').click()`);
  await c.waitText('to confirm');
  await c.type('#confirm-delete', 'work backup');
  await new Promise((r) => setTimeout(r, 400)); // let the dialog's entry animation finish
  await shot('delete-job');
  await c.click('Delete job');
  await c.waitText('No jobs match', 15_000);
  if (head(localBackup, 'main') !== backupBefore) throw new Error('deleting the job changed the backup repository!');
  await c.click('Backup history');
  await c.type('input[aria-label="Search runs"]', 'acme');
  await c.waitText('acme/api backup');
  // Only the page content: the "work backup was deleted" toast may still be showing.
  if (await c.evaluate(`document.querySelector('main').innerText.includes('work backup')`)) throw new Error('runs of the deleted job are still listed');
  log('job search, run search and job delete work; the backup repository was left intact');

  // ---- 10. activity, policies, security, mobile layout, logout
  await c.click('Activity monitor');
  await c.waitText('Audit log');
  const activeTab = await c.evaluate(`document.querySelector('nav [aria-current=page]')?.innerText.trim()`);
  if (activeTab !== 'Activity monitor') throw new Error(`the nav marks "${activeTab}" as the current page on Activity monitor`);
  await shot('activity');
  await c.click('Backup policies');
  await c.waitText('Safety rules');
  await c.click('Security');
  await c.waitText('How your data is protected');
  await shot('security');
  await c.viewport(390, 844);
  await c.goto(`${base}/jobs`);
  await c.waitText('acme/api backup');
  await shot('mobile-repositories');
  // Every screen fits a small phone, and no control is too small for a finger.
  for (const path of ['/', '/jobs', new URL(jobUrl).pathname, '/runs', '/activity', '/credentials', '/policies', '/security', '/preferences', '/jobs/new']) {
    await c.viewport(360, 740);
    await c.goto(base + path);
    await c.waitFor(`!!document.querySelector('main h1') && !document.querySelector('main .skeleton')`, `${path} to load on a phone`);
    const wide = await c.evaluate('document.documentElement.scrollWidth - window.innerWidth');
    if (wide > 0) throw new Error(`${path} overflows a 360 px phone by ${wide} px`);
    const small = await c.evaluate(`[...document.querySelectorAll('main button, main input:not([type=checkbox]):not([type=radio]), main select')]
      .filter((e) => e.offsetParent !== null && !e.closest('figure') && !e.classList.contains('tap') && e.offsetHeight < 40) // layout size: the page's entry animation scales it
      .map((e) => e.getAttribute('aria-label') || e.innerText || e.id).join(', ')`);
    if (small) throw new Error(`${path} has controls that are too small to tap: ${small}`);
  }
  await c.evaluate(`document.querySelector('nav[aria-label="Quick navigation"] a[href="/runs"]').click()`);
  await c.waitFor(`location.pathname === '/runs' && document.querySelector('nav[aria-label="Quick navigation"] [aria-current=page]')?.innerText.trim() === 'History'`, 'the phone tab bar to open Backup history');
  await c.viewport(820, 1100);
  await c.goto(`${base}/jobs`);
  await c.waitText('acme/api backup');
  if (await c.evaluate('document.documentElement.scrollWidth > window.innerWidth')) throw new Error('the repositories page overflows on a tablet');
  await c.viewport(390, 844);
  await c.evaluate(`document.querySelector('[aria-label="Open navigation"]').click()`);
  await c.waitFor(`!!document.querySelector('dialog[open] nav[aria-label=Main]')`, 'the mobile navigation drawer');
  await new Promise((r) => setTimeout(r, 400)); // drawer slide-in
  await shot('mobile-nav');
  await c.press('Escape');
  await c.waitFor(`!document.querySelector('dialog[open]')`, 'the drawer to close on Escape');
  await c.viewport();
  await c.goto(`${base}/`);
  await c.waitText('Recent backup activity');
  await c.evaluate(`document.querySelector('button[aria-label="Account"]').click()`);
  await c.click('Log out');
  await c.waitText('Sign in to GitVault');
  log('activity, policies, security, phone and tablet layout (no overflow, tap sizes, tab bar, drawer) and logout work');

  if (c.consoleErrors.length) throw new Error(`browser console errors:\n${c.consoleErrors.join('\n')}`);
  log('no browser console errors (CSP violations would appear here)');
}

main()
  .then(() => { console.log('\nE2E PASSED'); process.exitCode = 0; })
  .catch(async (e) => { console.error('\nE2E FAILED:', e.message); await shot('failure').catch(() => {}); process.exitCode = 1; if (process.env.E2E_KEEP) console.error(`kept ${tmp}`); })
  .finally(() => {
    chrome?.close();
    for (const p of procs) p.kill('SIGTERM');
    setTimeout(async () => {
      if (!(process.env.E2E_KEEP && process.exitCode)) {
        rmSync(tmp, { recursive: true, force: true });
        await dropE2eDatabase().catch((e) => console.error('could not drop the e2e database:', e.message));
      }
      process.exit();
    }, 1500);
  });
