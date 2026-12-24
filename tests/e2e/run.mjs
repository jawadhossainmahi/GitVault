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
    GITVAULT_DB_PATH: join(tmp, 'data', 'gitvault.sqlite'), GITVAULT_MIRRORS_DIR: join(tmp, 'mirrors'),
    GITVAULT_MASTER_KEY_FILE: keyFile, GITVAULT_MIN_FREE_DISK_MB: '0', GITVAULT_LOG_LEVEL: 'warn',
    GITVAULT_GITHUB_API_URL: `http://127.0.0.1:${fake.port}`, GITVAULT_GITHUB_WEB_URL: `file://${gh}`, GITVAULT_GIT_ALLOWED_PROTOCOLS: 'file', GITVAULT_LOCAL_ROOTS: tmp,
  };
  mkdirSync(join(tmp, 'data'), { recursive: true });
  for (const p of ['server', 'worker']) {
    const child = spawn(process.execPath, [join(root, `dist/${p}/main.mjs`)], { env, stdio: ['ignore', 'inherit', 'inherit'] });
    procs.push(child);
  }
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 200)); }
  log('GitVault web + worker started');

  chrome = await launchChrome(chromePath, join(tmp, 'chrome'), 19000 + Math.floor(Math.random() * 1000));
  const c = chrome;

  // ---- 1. first-run setup
  await c.goto(base);
  await c.waitText('Create the owner account');
  await shot('setup');
  await c.type('#username', 'owner');
  await c.type('#password', 'correct horse battery staple');
  await c.type('#confirm', 'correct horse battery staple');
  await c.click('Create account');
  await c.waitText('Are my backups safe right now?');
  log('owner account created, dashboard shown');
  await shot('dashboard-empty');

  // ---- 2. add a token
  await c.click('Credentials');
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
  await c.type('#auth', 'Me, e2e test');
  await c.waitFor(`![...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Create job').disabled`, 'server validation to pass');
  await shot('wizard-confirm');
  await c.click('Create job');
  await c.waitText('Recent runs');
  log('job created via the wizard (server-validated), first run queued');

  // ---- 4. the worker backs it up
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && (head(dst, 'main') !== head(src, 'main') || head(dst, 'develop') !== head(src, 'develop'))) await new Promise((r) => setTimeout(r, 300));
  if (head(dst, 'main') !== head(src, 'main') || head(dst, 'develop') !== head(src, 'develop')) throw new Error('backup did not arrive');
  await c.waitText('Backed up', 15_000);
  await c.waitText('Healthy', 15_000);
  log(`backup pushed: main=${head(dst, 'main').slice(0, 8)} develop=${head(dst, 'develop').slice(0, 8)}; UI shows Healthy`);
  await shot('job-healthy');
  const jobUrl = await c.evaluate('location.href');
  await c.click('Dashboard');
  await c.waitText('Backup jobs');
  await c.waitText('Healthy');
  await c.waitFor(`!document.body.innerText.includes('Running')`, 'dashboard to show the finished run');
  await shot('dashboard');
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
  log('run detail shows the explanation and suggested action');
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
  await c.type('#auth', 'Me, my own clone');
  await c.waitFor(`![...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Create job').disabled`, 'server validation to pass (local job)');
  await c.click('Create job');
  await c.waitText('Recent runs');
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

  // ---- 10. settings + logout
  await c.click('Settings');
  await c.waitText('Audit log');
  await shot('settings');
  await c.click('Log out');
  await c.waitText('Sign in to GitVault');
  log('restore commands, settings and logout work');

  if (c.consoleErrors.length) throw new Error(`browser console errors:\n${c.consoleErrors.join('\n')}`);
  log('no browser console errors (CSP violations would appear here)');
}

main()
  .then(() => { console.log('\nE2E PASSED'); process.exitCode = 0; })
  .catch(async (e) => { console.error('\nE2E FAILED:', e.message); await shot('failure').catch(() => {}); process.exitCode = 1; if (process.env.E2E_KEEP) console.error(`kept ${tmp}`); })
  .finally(() => {
    chrome?.close();
    for (const p of procs) p.kill('SIGTERM');
    setTimeout(() => { if (!(process.env.E2E_KEEP && process.exitCode)) rmSync(tmp, { recursive: true, force: true }); process.exit(); }, 1500);
  });
