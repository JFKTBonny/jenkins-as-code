# Node.js Service

A basic HTTP service for Jenkins CI/CD and DevSecOps demonstrations.

## Requirements

- Node.js 18 or later
- npm

## Run locally

    npm start

The service listens on port 3000 by default.

## Health check

    curl http://localhost:3000/health

Expected response:

    {"status":"healthy"}

## Run tests

    npm test

## Build Docker image

    docker build -t santonix/service-node:local .

## Run Docker container

    docker run --rm -p 3000:3000 santonix/service-node:local
