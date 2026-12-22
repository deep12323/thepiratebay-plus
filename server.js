import http from 'node:http';
import { onRequest } from './functions/[[path]].js';

const PORT = Number(process.env.PORT) || 7860;

const server = http.createServer(async (req, res) => {
  try {
    const proto = (req.headers['x-forwarded-proto'] || 'http').toString().split(',')[0].trim();
    const host = (req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${PORT}`).toString().split(',')[0].trim();
    const url = `${proto}://${host}${req.url || '/'}`;

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) {
        headers.set(k, Array.isArray(v) ? v.join(', ') : v);
      }
    }

    const request = new Request(url, {
      method: req.method || 'GET',
      headers,
    });

    const response = await onRequest({ request });
    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const buf = Buffer.from(await response.arrayBuffer());
    res.end(buf);
  } catch (err) {
    console.error('[TPB+] Unhandled server error:', err?.stack || err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json; charset=utf-8');
    }
    res.end(JSON.stringify({ streams: [], err: 'internal' }));
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[ThePirateBay+] Listening on http://0.0.0.0:${PORT}`);
});
