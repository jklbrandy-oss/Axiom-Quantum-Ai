// AXIOM QUANTUM AI - Express server bootstrap.
// PAPER TRADING ONLY: this server never places live orders and holds no
// exchange credentials. It serves the REST/SSE API and the built web dashboard.
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config/index.js';
import { createLogger } from './core/logger.js';
import { securityHeaders, assertNoSecretMaterial } from './core/security.js';
import { logEvent } from './core/activity.js';
import { migrate, closeDb } from './db/index.js';
import { seedCore } from './services/registry.js';
import { bootstrapEngine, startEngine, stopEngine } from './services/tradingEngine.js';
import apiRouter from './api/index.js';

const log = createLogger('server');

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use(securityHeaders);
  app.use(express.json({ limit: '256kb' }));

  // Reject payloads that look like secret key material before any handler runs.
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    try {
      assertNoSecretMaterial(req.body ?? {});
      return next();
    } catch (error) {
      return next(error);
    }
  });

  app.use('/api', apiRouter);

  // Serve the built dashboard (web/dist) with SPA fallback when present.
  const distDir = config.paths.webDist;
  const indexHtml = path.join(distDir, 'index.html');
  if (config.dashboard.built) {
    app.use(express.static(distDir, { index: false, maxAge: '1h' }));
    app.use((req, res, next) => {
      if (req.method !== 'GET') return next();
      return res.sendFile(indexHtml);
    });
  } else {
    app.get('/', (req, res) => {
      res
        .type('text/plain')
        .send(
          `${config.appName} v${config.version} API is running (PAPER TRADING ONLY).\n` +
            `API base: /api  |  Health: /api/health\n` +
            `Dashboard build not found - run "npm run build" and restart, or use "npm run dev".\n`
        );
    });
  }

  // 404 for anything that fell through.
  app.use((req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.originalUrl}` } });
  });

  // Central error handler.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    let status = Number(err?.status);
    if (!Number.isFinite(status) || status < 400 || status > 599) {
      if (err?.type === 'entity.too.large') status = 413;
      else if (err instanceof SyntaxError && 'body' in err) status = 400;
      else status = 500;
    }
    const code =
      err?.code && typeof err.code === 'string'
        ? err.code
        : status === 413
          ? 'PAYLOAD_TOO_LARGE'
          : status === 400
            ? 'BAD_REQUEST'
            : 'INTERNAL_ERROR';
    if (status >= 500) {
      log.error(`Unhandled API error on ${req.method} ${req.originalUrl}: ${err?.message}`, {
        stack: err?.stack?.split('\n').slice(0, 4),
      });
    }
    if (res.headersSent) return;
    res.status(status).json({
      error: { code, message: status >= 500 ? 'Internal server error' : String(err?.message || 'Request failed') },
    });
  });

  return app;
}

// Migrate, seed and prepare the simulated market / paper account.
export function bootstrap() {
  migrate();
  seedCore();
  bootstrapEngine();
}

export function startServer() {
  bootstrap();
  const app = createApp();
  const server = app.listen(config.port, config.host, () => {
    log.info(`${config.appName} v${config.version} listening on http://${config.host}:${config.port} (PAPER TRADING ONLY)`);
  });
  logEvent({
    level: 'info',
    category: 'system',
    message: `${config.appName} v${config.version} server started on port ${config.port} (paper trading only)`,
    meta: { port: config.port, env: config.env, dataSource: config.engine.dataSource },
  });
  if (process.env.AXIOM_DISABLE_ENGINE !== '1') startEngine();

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`Received ${signal}, shutting down...`);
    try {
      stopEngine();
    } catch {
      /* ignore */
    }
    server.close(() => {
      closeDb();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return server;
}

// Start only when this file is the entry point (`node server/src/server.js` from
// the repo root, or `node src/server.js` from server/). Real paths are compared
// so launching through a symlinked checkout still starts the server instead of
// silently exiting after the imports.
const realPath = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const isDirectRun =
  Boolean(process.argv[1]) && realPath(process.argv[1]) === realPath(fileURLToPath(import.meta.url));
if (isDirectRun) {
  startServer();
}
