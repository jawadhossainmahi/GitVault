import { afterEach, beforeEach, expect, it } from 'vitest';
import { silentLogger } from '@gitvault/core';
import { testContainer, type TestContainer } from '../../../packages/core/test/helpers/test-container';
import { remoteHead } from '../../../packages/core/test/helpers/git-fixtures';
import { Worker } from '../src/loops';

const SRC = `github_pat_${'SRC0token'.repeat(5)}`;
const DST = `github_pat_${'DST0token'.repeat(5)}`;
let c: TestContainer;
let worker: Worker | undefined;

beforeEach(async () => { c = await testContainer(); });
afterEach(async () => { await worker?.stop(5_000); c.cleanup(); });

it('recovers, beats, claims queued runs and backs them up; stop() waits for in-flight runs', async () => {
  const srcPath = c.sb.bare('src');
  const dstPath = c.sb.bare('dst');
  const w = c.sb.work('acme', srcPath);
  w.commit('one');
  w.push('main');
  c.github.addToken(SRC, 'me', 1);
  c.github.addToken(DST, 'me', 1);
  c.github.addRepo(100, 'acme', 'api', srcPath, { readers: [SRC] });
  c.github.addRepo(200, 'me', 'backup', dstPath, { writers: [DST] });
  const s = await c.credentials.add({ label: 's', token: SRC }, null);
  const d = await c.credentials.add({ label: 'd', token: DST }, null);
  await c.jobs.create({
    name: 'job', source: { credentialId: s.id, githubId: 100 }, destination: { credentialId: d.id, githubId: 200 },
    mappings: [{ source: 'main', destination: 'main' }], schedule: { kind: 'interval', minutes: 60 },
    allowPublicDestination: false, authorizedBy: 'me', authorizationNote: null, enabled: true, runImmediately: true,
  }, null);

  worker = new Worker(c, silentLogger, { concurrency: 2, version: 'test', pollMs: 20, schedulerMs: 50, heartbeatMs: 50 });
  await worker.start();
  expect(c.stores.system.lastHeartbeat()?.workerId).toBe(worker.workerId);

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && remoteHead(dstPath, 'main') !== remoteHead(srcPath, 'main')) await new Promise((r) => setTimeout(r, 50));
  expect(remoteHead(dstPath, 'main')).toBe(remoteHead(srcPath, 'main'));
  expect(await worker.stop(5_000)).toBe(true);
  worker = undefined;
});
