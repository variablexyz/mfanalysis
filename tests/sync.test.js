#!/usr/bin/env node
/**
 * Sync logic tests.
 *
 * These drive the real src/cloud.js in a browser, against an in-memory stand-in
 * for the small slice of Firebase it uses. The point is to test *our* logic —
 * unlock, reconcile, push, debounce, sign-out — not Google's SDK, and to do it
 * without a network or a Firebase project.
 *
 *   npm run test:sync
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const ROOT = path.join(__dirname, '..');

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping sync tests'); process.exit(0); }

let pass = 0, fail = 0;
const A = (c, m) => { if (c) { console.log('  \x1b[32m✓\x1b[0m ' + m); pass++; } else { console.log('  \x1b[31m✗ ' + m + '\x1b[0m'); fail++; } };

function launchOpts() {
  const cands = [process.env.CHROMIUM_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].filter(Boolean);
  const pool = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers';
  try { for (const d of fs.readdirSync(pool).filter(d => /^chromium-\d+$/.test(d))) cands.push(path.join(pool, d, 'chrome-linux', 'chrome')); } catch {}
  const found = cands.find(p => fs.existsSync(p));
  return found ? { executablePath: found } : {};
}

/* A tiny static server over src/ so cloud.js runs as a real script, not a string. */
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
function serve(port) {
  return new Promise(res => {
    const s = http.createServer((q, r) => {
      const url = q.url.split('?')[0];
      const abs = path.join(ROOT, url === '/' ? '/tests/sync-harness.html' : url);
      fs.readFile(abs, (e, b) => {
        if (e) { r.writeHead(404); return r.end('nf'); }
        r.writeHead(200, { 'Content-Type': TYPES[path.extname(abs)] || 'application/octet-stream' });
        r.end(b);
      });
    });
    s.listen(port, '127.0.0.1', () => res(s));
  });
}

const HARNESS = `<!DOCTYPE html><meta charset="utf-8"><title>sync harness</title><link rel="icon" href="data:,">
<header class="top"><div class="top-in"><nav id="tabs"></nav><span id="cloudSlot"></span></div></header>
<div class="wrap"><main id="view"></main></div>
<script src="/tests/fake-firebase.js"></script>
<script>window.MFT_FIREBASE = { apiKey: 'test-key', projectId: 'test', authDomain: 'test.firebaseapp.com' };</script>
<script src="/src/crypto.js"></script>
<script src="/src/cloud.js"></script>
<script>
/* the handful of app.js globals cloud.js reaches for */
var DEFAULTS = { version: 3, meta: {}, holdings: [], sales: [], pool: [], deployments: [], snapshots: [], settings: {} };
var DB = structuredClone(DEFAULTS);
var RENDERS = 0, TOASTS = [];
function render() { RENDERS++; }
function toast(m) { TOASTS.push(m); }
function esc(s) { return String(s == null ? '' : s); }
function inr(n) { return '₹' + Math.round(n); }
function dstr(s) { return String(s); }
function totals(l) { return { n: l.length, market: l.reduce(function (a, h) { return a + (h.market || 0); }, 0) }; }
function modal(html) { var d = document.createElement('div'); d.className = 'mask'; d.innerHTML = '<div class="modal">' + html + '</div>'; document.body.appendChild(d); return d; }
function save() { localStorage.setItem('mftracker.v3', JSON.stringify(DB)); cloudQueueSave(); }
<\/script>`;

(async () => {
  fs.writeFileSync(path.join(ROOT, 'tests', 'sync-harness.html'), HARNESS);
  const server = await serve(4399);
  const browser = await chromium.launch(launchOpts());
  const page = await browser.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push('PAGEERR ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errs.push('CONSOLE ' + m.text()); });
  await page.goto('http://127.0.0.1:4399/');
  await page.waitForTimeout(400);
  if (process.env.DEBUG_SYNC) {
    console.log('errors so far:', errs);
    console.log('globals:', await page.evaluate(() => ['cloudConfigured','cloudInit','encryptJSON','CLOUD','__FB','FAKE'].map(k => k + '=' + typeof window[k]).join(' ')));
  }

  console.log('\nSign-in gate');
  A(await page.evaluate(() => authPending() === true), 'shows a placeholder until Firebase reports back — no landing-page flash for signed-in users');
  await page.evaluate(async () => { await cloudInit(); });
  await page.waitForTimeout(100);
  A(await page.evaluate(() => CLOUD.authResolved === true), 'auth resolves');
  A(await page.evaluate(() => needsLanding() === true), 'signed out and not a guest → sign-in screen');
  A(await page.evaluate(() => { localStorage.setItem('mft.guest', '1'); return needsLanding() === false; }), 'choosing "without an account" dismisses it');
  A(await page.evaluate(() => { localStorage.removeItem('mft.guest'); return needsLanding(); }), 'and it comes back if that choice is cleared');

  console.log('\nStartup');
  A(await page.evaluate(() => cloudConfigured()), 'a config turns sync on');
  A(await page.evaluate(async () => { await cloudInit(); return CLOUD.ready; }), 'initialises against the SDK surface');
  A(await page.evaluate(() => CLOUD.status) === 'signed-out', 'starts signed out');

  console.log('\nSign-in');
  A(await page.evaluate(async () => {
    await cloudSendLink('someone@example.com');
    return FAKE.sentLinks.length === 1 && FAKE.sentLinks[0].email === 'someone@example.com';
  }), 'magic link is requested for the right address');
  A(await page.evaluate(() => localStorage.getItem('mft.emailForSignIn')) === 'someone@example.com',
    'the address is remembered so the return trip does not have to ask');

  await page.evaluate(async () => { await FAKE.signIn('someone@example.com'); });
  await page.waitForTimeout(200);
  A(await page.evaluate(() => !!CLOUD.user), 'signed in');
  A(await page.evaluate(() => CLOUD.status) === 'locked', 'locked until a passphrase is given');
  A(await page.evaluate(() => FAKE.db.size) === 0, 'nothing written yet');

  console.log('\nFirst vault');
  await page.evaluate(() => { DB.holdings = [{ id: 'a', scheme: 'Private Fund - Direct Growth', market: 250000, invested: 200000 }]; DB.meta.pan = 'AAAPZ1234A'; });
  const created = await page.evaluate(async () => {
    const r = await cloudUnlock('four random words here', 'create');
    return { existed: r.existed, status: CLOUD.status, docs: FAKE.db.size };
  });
  A(created.existed === false, 'recognised as a new vault');
  A(created.docs === 1, 'one document written');
  A(created.status === 'synced', 'status is synced');

  const stored = await page.evaluate(() => JSON.stringify([...FAKE.db.values()][0]));
  A(!/Private Fund|AAAPZ1234A/.test(stored), 'the stored document contains no plaintext');
  A(/AES-256-GCM/.test(stored), 'it is an AES-GCM blob');
  const shape = await page.evaluate(() => Object.keys([...FAKE.db.values()][0]).sort().join(','));
  A(shape === 'blob,client,schema,updatedAt', 'only the declared fields are sent — got ' + shape);
  const blobShape = await page.evaluate(() => Object.keys([...FAKE.db.values()][0].blob).sort().join(','));
  A(blobShape === 'alg,ct,iterations,iv,kdf,salt,v', 'blob matches what the Firestore rules allow — got ' + blobShape);

  console.log('\nDebounced writes');
  const writes0 = await page.evaluate(() => FAKE.writes);
  await page.evaluate(() => { for (let i = 0; i < 5; i++) { DB.holdings[0].market += 1000; save(); } });
  await page.waitForTimeout(300);
  A(await page.evaluate(() => FAKE.writes) === writes0, 'a burst of edits does not write immediately');
  await page.waitForTimeout(2800);
  A(await page.evaluate(() => FAKE.writes) === writes0 + 1, 'they coalesce into a single write');

  console.log('\nUnlocking on another device');
  await page.evaluate(() => localStorage.setItem('mft.guest', '1'));
  await page.evaluate(async () => { await cloudSignOut(); });
  A(await page.evaluate(() => localStorage.getItem('mft.guest') === null), 'signing out clears guest mode, so you land back on the sign-in screen');
  await page.waitForTimeout(150);
  A(await page.evaluate(() => CLOUD.passphrase === null), 'signing out drops the key from memory');
  await page.evaluate(() => { localStorage.removeItem('mftracker.v3'); DB = structuredClone(DEFAULTS); });
  await page.evaluate(async () => { await FAKE.signIn('someone@example.com'); });
  await page.waitForTimeout(250);

  const wrong = await page.evaluate(async () => {
    try { await cloudUnlock('not the passphrase', 'unlock'); return 'accepted'; }
    catch (e) { return 'rejected'; }
  });
  A(wrong === 'rejected', 'a wrong passphrase cannot open the vault');
  A(await page.evaluate(() => CLOUD.passphrase === null), 'and leaves no key behind');

  const right = await page.evaluate(async () => {
    const r = await cloudUnlock('four random words here', 'unlock');
    return { existed: r.existed, scheme: r.data.holdings[0].scheme, market: r.data.holdings[0].market };
  });
  A(right.existed === true, 'the existing vault is recognised');
  A(right.scheme === 'Private Fund - Direct Growth', 'data decrypts intact');
  A(right.market === 255000, 'including the debounced edits');

  console.log('\nTwo copies of the data');
  await page.evaluate(() => { DB.holdings = [{ id: 'x', scheme: 'Local Only Fund', market: 999, invested: 999 }]; });
  await page.evaluate(() => { reconcileModal({ holdings: [{ id: 'a', scheme: 'Cloud Fund', market: 250000, status: 'held' }], sales: [] }); });
  await page.waitForTimeout(150);
  A(!!(await page.$('.mask')), 'the user is asked rather than one side silently winning');
  A((await page.textContent('.modal')).includes('Two versions'), 'both sides are shown');
  await page.click('#r_keep');
  await page.waitForTimeout(200);
  A(await page.evaluate(() => DB.holdings[0].scheme) === 'Local Only Fund', 'keeping the local copy leaves it alone');

  console.log('\nEmpty device adopts the cloud without asking');
  await page.evaluate(() => { DB.holdings = []; reconcileModal({ holdings: [{ id: 'a', scheme: 'Cloud Fund', market: 250000 }], sales: [], settings: {} }); });
  await page.waitForTimeout(200);
  A(await page.evaluate(() => DB.holdings.length === 1 && DB.holdings[0].scheme === 'Cloud Fund'), 'adopted straight away');

  console.log('\nFailure handling');
  await page.evaluate(() => { FAKE.failNext = true; });
  await page.evaluate(async () => { await cloudPush(true); });
  await page.waitForTimeout(150);
  A(await page.evaluate(() => CLOUD.status) === 'error', 'a failed write surfaces as an error, not silence');
  A(await page.evaluate(() => /Sync failed/.test(CLOUD.message)), 'with a message the user can act on');

  console.log('\n' + (errs.length ? '\x1b[31mJS errors:\x1b[0m\n' + errs.join('\n') : 'No JS errors.'));
  if (errs.length) fail++;
  console.log(`\n${pass} passed, ${fail} failed\n`);
  await browser.close();
  server.close();
  fs.unlinkSync(path.join(ROOT, 'tests', 'sync-harness.html'));
  process.exit(fail ? 1 : 0);
})();
