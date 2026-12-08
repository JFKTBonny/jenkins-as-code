const http = require('node:http');

function createServer() {
    return http.createServer((req, res) => {
        if (req.url === '/health' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'healthy' }));
            return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
    });
}

if (require.main === module) {
    const PORT = process.env.PORT || 3000;
    createServer().listen(PORT, '0.0.0.0', () => {
        console.log(`Node.js service listening on port ${PORT}`);
    });
}

module.exports = { createServer };
