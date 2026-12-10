'use strict';

const { createApp } = require('./app');

const port = Number(process.env.PORT) || 8080;
const server = createApp().listen(port, () => {
  console.log(`gateway listening on port ${port}`);
});

// Graceful shutdown for Kubernetes rolling updates
process.on('SIGTERM', () => server.close(() => process.exit(0)));
