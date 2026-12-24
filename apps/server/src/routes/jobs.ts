import { Router } from 'express';
import { createJobRequest, gitCheckRequest, IdParam, localInspectRequest, jobsQuery, updateJobRequest, validateJobRequest } from '@gitvault/contracts';
import type { Container } from '@gitvault/core';
import { clientIp, parse, toDate } from '../http';

export function jobRoutes(c: Container): Router {
  const r = Router();

  r.get('/jobs', (req, res) => {
    const { includeArchived } = parse(jobsQuery, req.query);
    res.json({ items: c.queries.listJobs(includeArchived) });
  });

  // Wizard dry run: issues are data (200), not errors.
  r.post('/jobs/validate', async (req, res) => {
    const draft = parse(validateJobRequest, req.body);
    const v = await c.jobs.validateDraft(draft, { forSave: false });
    res.json({ valid: v.valid, issues: v.issues, warnings: v.warnings, derived: v.derived });
  });

  // Wizard: read a clone on this computer (branches, remotes). Only inside GITVAULT_LOCAL_ROOTS.
  r.post('/local/inspect', async (req, res) => {
    const { path } = parse(localInspectRequest, req.body);
    const { info, name } = await c.jobs.inspectLocalFolder(path);
    res.json({
      path: info.path, name, bare: info.bare, currentBranch: info.currentBranch, remotes: info.remotes,
      localBranches: [...info.localBranches].map(([n, sha]) => ({ name: n, sha })),
      remoteBranches: [...info.remoteBranches].map(([key, sha]) => {
        const slash = key.indexOf('/');
        return { remote: key.slice(0, slash), name: key.slice(slash + 1), sha };
      }),
    });
  });

  // Wizard: can the owner's own git login reach this URL?
  r.post('/git/check', async (req, res) => {
    const { url } = parse(gitCheckRequest, req.body);
    const out = await c.jobs.checkGitDestination(url);
    res.json({ url: out.url, name: out.name, branches: [...out.branches].map(([n, sha]) => ({ name: n, sha })) });
  });

  r.post('/jobs', async (req, res) => {
    const body = parse(createJobRequest, req.body);
    const { job } = await c.jobs.create(body, clientIp(req));
    res.status(201).json(c.queries.jobDetail(job.id));
  });

  r.get('/jobs/:id', (req, res) => {
    res.json(c.queries.jobDetail(parse(IdParam, req.params.id)));
  });

  r.patch('/jobs/:id', async (req, res) => {
    const id = parse(IdParam, req.params.id);
    const body = parse(updateJobRequest, req.body);
    await c.jobs.update(id, { ...body, expectedUpdatedAt: toDate(body.expectedUpdatedAt) }, clientIp(req));
    res.json(c.queries.jobDetail(id));
  });

  r.post('/jobs/:id/enable', async (req, res) => {
    const id = parse(IdParam, req.params.id);
    await c.jobs.enable(id, clientIp(req));
    res.json(c.queries.jobDetail(id));
  });

  r.post('/jobs/:id/disable', (req, res) => {
    const id = parse(IdParam, req.params.id);
    c.jobs.disable(id, clientIp(req));
    res.json(c.queries.jobDetail(id));
  });

  r.delete('/jobs/:id', (req, res) => {
    c.jobs.archive(parse(IdParam, req.params.id), clientIp(req));
    res.status(204).end();
  });

  r.post('/jobs/:id/runs', (req, res) => {
    const id = parse(IdParam, req.params.id);
    const { run, created } = c.jobs.requestRun(id);
    const summary = c.queries.listRuns({ jobId: id, limit: 1 }).items.find((x) => x.id === run.id) ?? c.queries.runDetail(run.id);
    res.status(created ? 202 : 200).json({ run: summary, created });
  });

  r.get('/jobs/:id/restore', (req, res) => {
    res.json(c.queries.restore(parse(IdParam, req.params.id)));
  });

  return r;
}
