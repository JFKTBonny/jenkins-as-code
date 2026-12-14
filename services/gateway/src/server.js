'use strict';

const { createClient } = require('redis');
const { createApp } = require('./app');
const { createStore } = require('./store');
const { createServices } = require('./services');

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

const redis = createClient({ url: required('REDIS_URL') });
redis.on('error', (err) => console.warn(`redis: ${err.message}`));

const app = createApp({
  store: createStore(redis),
  services: createServices({
    catalogUrl: required('CATALOG_URL'),
    inventoryUrl: required('INVENTORY_URL'),
    ordersUrl: required('ORDERS_URL'),
    adminToken: env.INTERNAL_API_TOKEN || '',
  }),
  adminPassword: env.ADMIN_PASSWORD || '',
  secureCookies: env.COOKIE_SECURE === 'true',
});

let server;
redis
  .connect()
  .then(() => {
    server = app.listen(port, () => console.log(`gateway listening on port ${port}`));
  })
  .catch((err) => {
    console.error(`cannot reach redis: ${err.message}`);
    process.exit(1);
  });

// Graceful shutdown for Kubernetes rolling updates
process.on('SIGTERM', () => {
  if (!server) process.exit(0);
  server.close(() => redis.quit().finally(() => process.exit(0)));
});
