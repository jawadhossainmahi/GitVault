import { Router } from 'express';
import { createCredentialRequest, discoveryQuery, IdParam, resolveRequest, rotateCredentialRequest, updateCredentialRequest } from '@gitvault/contracts';
import type { Container } from '@gitvault/core';
import { clientIp, parse, toDate } from '../http';
import { credentialDto, repositoryDto } from '../serialize';

export function credentialRoutes(c: Container): Router {
  const r = Router();

  r.get('/credentials', (_req, res) => {
    res.json({ items: c.credentials.list().map(credentialDto) });
  });

  r.post('/credentials', async (req, res) => {
    const body = parse(createCredentialRequest, req.body);
    res.status(201).json(credentialDto(await c.credentials.add(body, clientIp(req))));
  });

  r.patch('/credentials/:id', (req, res) => {
    const id = parse(IdParam, req.params.id);
    const body = parse(updateCredentialRequest, req.body);
    res.json(credentialDto(c.credentials.rename(id, body.label, toDate(body.expectedUpdatedAt))));
  });

  r.post('/credentials/:id/rotate', async (req, res) => {
    const id = parse(IdParam, req.params.id);
    const body = parse(rotateCredentialRequest, req.body);
    const { view, identityChanged } = await c.credentials.rotate(id, body.token, body.confirmIdentityChange, clientIp(req));
    c.discovery.invalidate(id);
    const disabledJobs = identityChanged ? c.jobs.afterCredentialIdentityChange(id, view.githubLogin) : [];
    res.json({ credential: credentialDto(view), disabledJobs });
  });

  r.post('/credentials/:id/revalidate', async (req, res) => {
    const id = parse(IdParam, req.params.id);
    res.json(credentialDto(await c.credentials.revalidate(id)));
  });

  r.delete('/credentials/:id', (req, res) => {
    c.credentials.remove(parse(IdParam, req.params.id), clientIp(req));
    c.discovery.invalidate(parse(IdParam, req.params.id));
    res.status(204).end();
  });

  // ---------- discovery ----------
  r.get('/credentials/:id/repositories', async (req, res) => {
    const id = parse(IdParam, req.params.id);
    const { refresh } = parse(discoveryQuery, req.query);
    const { items, cachedAt } = await c.discovery.listRepositories(id, refresh);
    res.json({ items: items.map(repositoryDto), cachedAt });
  });

  r.get('/credentials/:id/repositories/:githubId/branches', async (req, res) => {
    const id = parse(IdParam, req.params.id);
    const githubId = parse(IdParam, req.params.githubId);
    const { refresh } = parse(discoveryQuery, req.query);
    res.json(await c.discovery.listBranches(id, githubId, refresh));
  });

  r.post('/discovery/resolve', async (req, res) => {
    const body = parse(resolveRequest, req.body);
    res.json(repositoryDto(await c.discovery.resolveUrl(body.credentialId, body.url)));
  });

  return r;
}
