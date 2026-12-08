const { test } = require('node:test');
const assert = require('node:assert');
const { createServer } = require('../src/server');

test('health endpoint returns healthy status', async () => {
    const server = createServer();

    await new Promise(resolve => server.listen(0, resolve));

    try {
        const address = server.address();
        const response = await fetch(`http://localhost:${address.port}/health`);

        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(await response.json(), {
            status: 'healthy'
        });
    } finally {
        await new Promise((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
        });
    }
});
