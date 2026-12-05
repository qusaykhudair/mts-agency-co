// Tiny redirect service for the old Railway address.
// Every request to the old *.up.railway.app link is sent on to the real site (Vercel).
// No dependencies. The target is fixed, so the path is only ever appended to it (no open redirect).
'use strict';
const http = require('http');

const TARGET = (process.env.TARGET_URL || 'https://mts-agency-co.vercel.app').replace(/\/+$/, '');
const PORT = Number(process.env.PORT) || 3000;

http
  .createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('redirect ok');
    }
    let path = req.url || '/';
    if (path[0] !== '/') path = '/' + path;
    // 301 for pages (browsers and search engines remember it); 308 keeps POST/PUT bodies for any old API caller.
    const status = req.method === 'GET' || req.method === 'HEAD' ? 301 : 308;
    res.writeHead(status, {
      Location: TARGET + path,
      'Cache-Control': 'public, max-age=86400',
      'Content-Type': 'text/plain; charset=utf-8',
    });
    res.end('Moved to ' + TARGET + path + '\n');
  })
  .listen(PORT, '0.0.0.0', () => console.log('[redirect] ' + PORT + ' -> ' + TARGET));
