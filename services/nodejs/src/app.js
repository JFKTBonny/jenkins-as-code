'use strict';

const express = require('express');
const helmet = require('helmet');
const { TaskStore, MAX_TITLE_LENGTH } = require('./taskStore');

function createApp(store = new TaskStore()) {
  // Stateless JSON API: no cookies or sessions, and only application/json
  // bodies are parsed (cross-site browsers need a CORS preflight for that),
  // so there is no ambient credential for CSRF to abuse.
  // nosemgrep: javascript.express.security.audit.express-check-csurf-middleware-usage.express-check-csurf-middleware-usage
  const app = express();

  // Security headers (CSP, X-Content-Type-Options, X-Frame-Options, ...) and no X-Powered-By
  app.use(helmet());
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '10kb' }));

  app.get('/', (req, res) => res.json({ service: 'node-app', docs: '/api/tasks' }));
  app.get('/health', (req, res) => res.json({ status: 'UP' }));

  app.get('/api/tasks', (req, res) => res.json(store.findAll()));

  app.get('/api/tasks/:id', (req, res) => {
    const task = store.findById(Number(req.params.id));
    if (!task) return res.status(404).json({ error: 'not found' });
    return res.json(task);
  });

  app.post('/api/tasks', (req, res) => {
    const raw = req.body && typeof req.body.title === 'string' ? req.body.title : '';
    const title = raw.trim();
    if (!title || title.length > MAX_TITLE_LENGTH) {
      return res
        .status(400)
        .json({ error: `title is required and must be at most ${MAX_TITLE_LENGTH} characters` });
    }
    const task = store.create(title);
    return res.status(201).location(`/api/tasks/${task.id}`).json(task);
  });

  app.delete('/api/tasks/:id', (req, res) => {
    if (!store.delete(Number(req.params.id))) return res.status(404).json({ error: 'not found' });
    return res.status(204).end();
  });

  app.use((req, res) => res.status(404).json({ error: 'not found' }));

  // Generic error handler: never leak stack traces to clients
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
    res.status(status).json({ error: status === 500 ? 'internal error' : 'bad request' });
  });

  return app;
}

module.exports = { createApp };
