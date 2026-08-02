#!/usr/bin/env node
/**
 * Zero-dependency static server for local + Replit development.
 * Serves dist/index.html at /, the live source at /src, and the npm-installed
 * pdf.js / SheetJS builds at /vendor — so editing src/*.js needs only a refresh.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.pdf': 'application/pdf',
  '.svg': 'image/svg+xml',
  '.map': 'application/json',
};

const VENDOR = {
  '/vendor/pdf.min.js': 'node_modules/pdfjs-dist/build/pdf.min.js',
  '/vendor/pdf.worker.min.js': 'node_modules/pdfjs-dist/build/pdf.worker.min.js',
  '/vendor/xlsx.full.min.js': 'node_modules/xlsx/dist/xlsx.full.min.js',
};

function send(res, code, body, type) {
  res.writeHead(code, {
    'Content-Type': type || 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',           // always pick up your latest edit
  });
  res.end(body);
}

function serveFile(res, abs) {
  fs.readFile(abs, (err, buf) => {
    if (err) return send(res, 404, 'Not found');
    send(res, 200, buf, TYPES[path.extname(abs)] || 'application/octet-stream');
  });
}

http.createServer((req, res) => {
  const url = decodeURIComponent((req.url || '/').split('?')[0]);

  // built by scripts/build.js, not an npm file
  if (url === '/vendor/firebase.js') {
    const abs = path.join(ROOT, 'dist', 'vendor', 'firebase.js');
    if (!fs.existsSync(abs)) return send(res, 503, 'Run `npm run build` — the sync bundle is missing.');
    return serveFile(res, abs);
  }

  if (VENDOR[url]) {
    const abs = path.join(ROOT, VENDOR[url]);
    if (!fs.existsSync(abs)) return send(res, 503, 'Run `npm install` first — ' + VENDOR[url] + ' is missing.');
    return serveFile(res, abs);
  }

  if (url === '/firebase-config.js') {
    const abs = path.join(ROOT, 'firebase-config.js');
    if (fs.existsSync(abs)) return serveFile(res, abs);
    return send(res, 200, 'window.MFT_FIREBASE = null;', TYPES['.js']);   // sync simply stays off
  }
  let rel = url === '/' ? 'dist/index.html' : url.replace(/^\/+/, '');
  const abs = path.join(ROOT, rel);

  // never serve anything outside the project
  if (!abs.startsWith(ROOT)) return send(res, 403, 'Forbidden');

  fs.stat(abs, (err, st) => {
    if (err) return send(res, 404, 'Not found: ' + rel);
    if (st.isDirectory()) return serveFile(res, path.join(abs, 'index.html'));
    serveFile(res, abs);
  });
}).listen(PORT, HOST, () => {
  console.log(`MF Tracker dev server → http://localhost:${PORT}`);
  if (!fs.existsSync(path.join(ROOT, 'dist/index.html'))) {
    console.log('dist/index.html missing — run `npm run build` first.');
  }
});
