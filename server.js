'use strict';
/**
 * Zero-dependency HTTP server for the double-auction simulator.
 *
 *   GET    /                    static UI from ./public
 *   GET    /api/stream          Server-Sent Events: a full snapshot every tick
 *   GET    /api/state           current snapshot (JSON)
 *   POST   /api/orders          { side, type, price, qty }
 *   DELETE /api/orders/:id      cancel one order
 *   POST   /api/orders/cancel-all
 *   POST   /api/control         { action: 'pause' | 'resume' | 'reset' | 'step', volatility? }
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Market } = require('./src/engine');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const market = new Market();
const clients = new Set();

function broadcast() {
  const data = `data: ${JSON.stringify(market.snapshot())}\n\n`;
  for (const res of clients) res.write(data);
}

market.on('tick', broadcast);
market.on('change', broadcast);
market.start();

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1e5) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res) {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, buf) => {
    if (err) return sendJson(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');

  try {
    if (req.method === 'GET' && pathname === '/api/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`data: ${JSON.stringify(market.snapshot({ drainEvents: false }))}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      return sendJson(res, 200, market.snapshot({ drainEvents: false }));
    }

    if (req.method === 'POST' && pathname === '/api/orders') {
      const result = market.placeOrder(await readBody(req));
      return sendJson(res, result.ok ? 201 : 400, result);
    }

    if (req.method === 'POST' && pathname === '/api/orders/cancel-all') {
      return sendJson(res, 200, market.cancelAll());
    }

    const cancel = pathname.match(/^\/api\/orders\/(\d+)$/);
    if (req.method === 'DELETE' && cancel) {
      const result = market.cancelOrder(cancel[1]);
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (req.method === 'POST' && pathname === '/api/control') {
      const body = await readBody(req);
      if (body.volatility !== undefined) market.setVolatility(body.volatility);
      switch (body.action) {
        case 'pause': market.stop(); break;
        case 'resume': market.start(); break;
        case 'step': market.step(); return sendJson(res, 200, { ok: true });
        case 'reset': market.reset(); break;
        default: break;
      }
      broadcast();
      return sendJson(res, 200, { ok: true, running: market.running });
    }

    if (req.method === 'GET') return serveStatic(req, res);
    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`Double auction simulator running at http://localhost:${PORT}`);
});
