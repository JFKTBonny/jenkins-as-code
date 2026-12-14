'use strict';

const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const { sessionMiddleware } = require('./session');
const { shopRoutes } = require('./shop');
const { adminRoutes } = require('./admin');
const { authRoutes } = require('./auth');
const { UpstreamError } = require('./services');

/** Express middleware that answers 429 once `max` hits per window are used up. */
function rateLimit(store, { name, max, windowSeconds, keyOf }) {
  return async (req, res, next) => {
    try {
      const count = await store.hit(`${name}:${keyOf(req)}`, windowSeconds);
      if (count > max) {
        res.set('Retry-After', String(windowSeconds));
        return res.status(429).json({ error: 'too many requests, slow down' });
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * The storefront: the web UI (public/) and the /api the UI calls. Only the
 * gateway is published; it talks to catalog, inventory and orders inside
 * the network, keeps sessions, carts and caches in Redis, and shopper
 * accounts in Postgres.
 */
function createApp({
  store,
  services,
  accounts,
  adminPassword = '',
  secureCookies = false,
  trustProxy = false,
  logger = console,
}) {
  // Session cookies are SameSite=Strict, and every POST/PUT/DELETE must carry
  // the session's X-CSRF-Token header (checked in session.js), which a
  // cross-site form can neither read nor send.
  // nosemgrep: javascript.express.security.audit.express-check-csurf-middleware-usage.express-check-csurf-middleware-usage
  const app = express();
  app.disable('x-powered-by');
  // Behind a proxy (the Cloudflare tunnel), req.ip comes from X-Forwarded-For
  // sent by the trusted hops only, so rate limits count each visitor, not the proxy.
  app.set('trust proxy', trustProxy);

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          fontSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
        },
      },
      strictTransportSecurity: secureCookies,
    }),
  );
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('Permissions-Policy', 'geolocation=(), camera=(), microphone=()');
    next();
  });

  app.get('/health', (req, res) => res.json({ status: 'UP' }));
  app.get('/ready', async (req, res) => {
    try {
      await store.ping();
    } catch {
      return res.status(503).json({ status: 'REDIS_DOWN' });
    }
    try {
      await accounts.ping();
    } catch {
      return res.status(503).json({ status: 'DATABASE_DOWN' });
    }
    return res.json({ status: 'READY' });
  });

  app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html', maxAge: 0 }));

  const limits = {
    api: rateLimit(store, { name: 'api', max: 300, windowSeconds: 60, keyOf: (req) => req.ip }),
    checkout: rateLimit(store, { name: 'checkout', max: 10, windowSeconds: 60, keyOf: (req) => req.sid }),
    login: rateLimit(store, { name: 'login', max: 5, windowSeconds: 60, keyOf: (req) => req.ip }),
    auth: rateLimit(store, { name: 'auth', max: 10, windowSeconds: 60, keyOf: (req) => req.ip }),
  };

  const api = express.Router();
  api.use(limits.api);
  api.use(express.json({ limit: '10kb' }));
  api.use(sessionMiddleware(store, { secureCookies }));
  api.use(shopRoutes({ store, services, limits }));
  api.use('/auth', authRoutes({ store, accounts, secureCookies, limits }));
  api.use('/admin', adminRoutes({ store, services, adminPassword, secureCookies, limits }));
  app.use('/api', api);

  app.use((req, res) => res.status(404).json({ error: 'not found' }));

  // Generic error handler: never leak stack traces to clients
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof UpstreamError || err.status === 502) {
      logger.warn(err.message);
      return res.status(503).json({ error: 'the shop is busy, try again in a moment' });
    }
    const status = err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) logger.error(err);
    return res.status(status).json({ error: status === 500 ? 'internal error' : 'bad request' });
  });

  return app;
}

module.exports = { createApp, rateLimit };
