import { Router } from 'express';
import { IdParam, runsQuery, stepsQuery } from '@gitvault/contracts';
import { GitVaultError, type Container } from '@gitvault/core';
import { parse } from '../http';

export function runRoutes(c: Container): Router {
  const r = Router();

  r.get('/runs', (req, res) => {
    const q = parse(runsQuery, req.query);
    res.json(c.queries.listRuns({
      limit: q.limit,
      ...(q.jobId ? { jobId: q.jobId } : {}),
      ...(q.state ? { states: q.state } : {}),
      ...(q.before ? { before: q.before } : {}),
    }));
  });

  r.get('/runs/:id', (req, res) => {
    res.json(c.queries.runDetail(parse(IdParam, req.params.id)));
  });

  r.get('/runs/:id/steps', (req, res) => {
    const { afterSeq } = parse(stepsQuery, req.query);
    res.json(c.queries.runSteps(parse(IdParam, req.params.id), afterSeq));
  });

  r.post('/runs/:id/cancel', (req, res) => {
    const id = parse(IdParam, req.params.id);
    c.queries.runDetail(id); // 404 if unknown
    if (!c.stores.runs.cancelIfQueued(id, c.deps.clock.now())) {
      throw new GitVaultError('CONFLICT', "Only queued backups can be cancelled; a running backup will finish or time out safely.");
    }
    res.json(c.queries.runDetail(id));
  });

  return r;
}
