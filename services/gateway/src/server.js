'use strict';

const { createClient } = require('redis');
const { Pool } = require('pg');
const { createApp } = require('./app');
const { createStore } = require('./store');
const { createServices } = require('./services');
const { createAccounts } = require('./accounts');

const env = process.env;
const port = Number(env.PORT) || 8080;

/** Service addresses come from the environment (compose, Kubernetes); there are no defaults to get wrong. */
function required(name) {
  if (!env[name]) {
    console.error(`${name} is required`);
    process.exit(1);
  }
  return env[name];
}

/** Express "trust proxy" from the environment: unset means trust no proxy. */
function trustProxySetting(value) {
  if (!value || value === 'false') return false;
  return /^\d+$/.test(value) ? Number(value) : value;
}

const redis = createClient({ url: required('REDIS_URL') });
redis.on('error', (err) => console.warn(`redis: ${err.message}`));

const pool = new Pool({ connectionString: required('GATEWAY_DB_URL'), max: 5 });
pool.on('error', (err) => console.warn(`postgres: ${err.message}`));
const accounts = createAccounts(pool);

const app = createApp({
  store: createStore(redis),
  accounts,
  services: createServices({
    catalogUrl: required('CATALOG_URL'),
    inventoryUrl: required('INVENTORY_URL'),
    ordersUrl: required('ORDERS_URL'),
    adminToken: env.INTERNAL_API_TOKEN || '',
  }),
  adminPassword: env.ADMIN_PASSWORD || '',
  secureCookies: env.COOKIE_SECURE === 'true',
  // e.g. "uniquelocal" (compose: the cloudflared container), "loopback", a hop count or a CIDR list
  trustProxy: trustProxySetting(env.TRUST_PROXY),
});

/** Retries until Postgres answers: in compose and Kubernetes it may start after the gateway. */
async function initAccounts(attempts = 30) {
  for (let i = 1; ; i++) {
    try {
      return await accounts.init();
    } catch (err) {
      if (i >= attempts) throw err;
      console.warn(`postgres not ready (${err.message}), retrying`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

let server;
Promise.all([redis.connect(), initAccounts()])
  .then(() => {
    server = app.listen(port, () => console.log(`gateway listening on port ${port}`));
  })
  .catch((err) => {
    console.error(`cannot start: ${err.message}`);
    process.exit(1);
  });

// Graceful shutdown for Kubernetes rolling updates
process.on('SIGTERM', () => {
  if (!server) process.exit(0);
  server.close(() => Promise.allSettled([redis.quit(), pool.end()]).finally(() => process.exit(0)));
});
