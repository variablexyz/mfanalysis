#!/usr/bin/env node
/**
 * Guards the promises the two builds make.
 *   - the offline file talks to nothing
 *   - the web build wires up sync but still runs without a config
 *   - the Firestore rules stay restrictive
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); console.log('  \x1b[32m✓\x1b[0m ' + name); pass++; }
  catch (e) { console.log('  \x1b[31m✗ ' + name + '\x1b[0m\n      ' + e.message); fail++; } };
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w}: expected ${b}, got ${a}`); };
const need = f => { const p = path.join(ROOT, f); if (!fs.existsSync(p)) throw new Error(f + ' missing — run `npm run build`'); return fs.readFileSync(p, 'utf8'); };

console.log('\nOffline build');
t('exists and is self-contained', () => {
  const off = need('dist/mf-tracker.html');
  eq(off.length > 2_000_000, true, 'the engines are inlined');
  eq(/src=["']https?:/.test(off), false, 'no remote script tags');
  eq(/\bfetch\s*\(/.test(off), false, 'no fetch calls');
  eq(/\bimport\s*\(/.test(off), false, 'no dynamic imports');
  eq(/XMLHttpRequest/.test(off), false, 'no XHR');
});
t('carries no cloud or crypto code', () => {
  const off = need('dist/mf-tracker.html');
  eq(/function cloudInit/.test(off), false, 'cloud.js excluded');
  eq(/function encryptJSON/.test(off), false, 'crypto.js excluded');
  eq(/gstatic|firebasejs/.test(off), false, 'no Firebase CDN reference');
});
t('the only outbound URL is a link the user clicks', () => {
  const off = need('dist/mf-tracker.html');
  const urls = [...new Set(off.match(/https?:\/\/[^"'\s<>)]+/g) || [])]
    // the SVG namespace inside the inline data: favicon is an identifier, not a fetch
    .filter(u => !u.startsWith('http://www.w3.org/'));
  eq(urls.length, 1, 'exactly one URL, got: ' + urls.join(', '));
  eq(urls[0], 'https://mfcentral.com', 'and it is where you fetch your statement');
});

console.log('\nWeb build');
t('loads every module including sync', () => {
  const web = need('public/index.html');
  ['parser', 'detailed', 'classify', 'finance', 'analytics', 'projection', 'crypto', 'cloud', 'app']
    .forEach(m => eq(web.includes(`/app/${m}.js`), true, m + '.js is linked'));
  eq(web.includes('/firebase-config.js'), true, 'config is loaded before the app');
  eq(web.indexOf('/firebase-config.js') < web.indexOf('/app/cloud.js'), true, 'config comes first');
});
t('ships a config placeholder that keeps sync off', () => {
  const cfg = need('public/firebase-config.js');
  eq(/window\.MFT_FIREBASE/.test(cfg), true, 'global is defined');
  if (!process.env.FIREBASE_API_KEY) eq(/YOUR_API_KEY/.test(cfg), true, 'placeholder present when no env vars are set');
});
t('the offline file is downloadable from the site', () => {
  eq(fs.existsSync(path.join(ROOT, 'public/mf-tracker.html')), true, 'copied into public/');
});

console.log('\nFirestore rules');
t('are restrictive by default', () => {
  const r = need('firestore.rules');
  eq(/allow read, write: if false/.test(r), true, 'everything else is denied');
  eq(/request\.auth\.uid == uid/.test(r), true, 'a vault belongs to exactly one account');
  eq(/AES-256-GCM/.test(r), true, 'only the encrypted shape is accepted');
});

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
