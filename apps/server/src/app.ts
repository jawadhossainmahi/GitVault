import { existsSync } from 'node:fs';
import { join } from 'node:path';
import express, { type Express } from 'express';
import helmet from 'helmet';
import type { Container, Logger } from '@gitvault/core';
import { errorHandler, HttpError } from './errors';
import { hostCheck, jsonOnly, loadSession, noStore, originCheck, requestId, requireAuth } from './middleware';
import { authRoutes } from './routes/auth';
import { credentialRoutes } from './routes/credentials';
import { jobRoutes } from './routes/jobs';
import { runRoutes } from './routes/runs';
import { systemRoutes } from './routes/system';

export interface AppOptions {
  allowedHosts: string[];
  appVersion: string;
  webDist?: string | undefined;
  logger: Logger;
}

/** Builds the Express app. Dependencies come in as arguments so tests can pass fakes. */
export function createApp(c: Container, opts: AppOptions): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);

  // 1. Security headers. No HSTS / upgrade-insecure-requests: GitVault is served over plain HTTP on localhost.
  app.use(helmet({
    strictTransportSecurity: false,
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  }));
  app.use(requestId);
  app.use(hostCheck(opts.allowedHosts)); // 2. DNS-rebinding protection

  // API
  const api = express.Router();
  api.use(noStore);
  api.use(jsonOnly);
  api.use(express.json({ limit: '100kb' })); // 3.
  api.use(loadSession(c.auth)); // 4.
  api.use(originCheck(opts.allowedHosts)); // 5. CSRF
  api.use(requireAuth); // 6.
  api.use(authRoutes(c, opts.appVersion)); // 7. routes
  api.use(credentialRoutes(c));
  api.use(jobRoutes(c));
  api.use(runRoutes(c));
  api.use(systemRoutes(c));
  api.use((_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'Unknown API endpoint.')));
  app.use('/api', api);

  // 8. React app (built files) with client-side routing fallback
  if (opts.webDist && existsSync(join(opts.webDist, 'index.html'))) {
    app.use(express.static(opts.webDist, { index: false, maxAge: '1h' }));
    app.get(/^(?!\/api\/).*/, (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(join(opts.webDist!, 'index.html'));
    });
  }

  app.use(errorHandler(opts.logger)); // 9.
  return app;
}
