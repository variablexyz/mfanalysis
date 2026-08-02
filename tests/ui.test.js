#!/usr/bin/env node
/**
 * End-to-end UI test against the built bundle.
 * Requires playwright:  npm i -D playwright && npx playwright install chromium
 * Run with:             npm run test:ui
 *
 * Drives the app through its paste-text path, so it needs no PDF fixtures and no
 * network. Drop your own CAS PDFs in fixtures/ to exercise the pdf.js path too —
 * see the bottom of this file.
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping UI tests (npm i -D playwright)'); process.exit(0); }

const BUNDLE = path.join(ROOT, 'dist', 'mf-tracker.html');
if (!fs.existsSync(BUNDLE)) { console.error('dist/mf-tracker.html missing — run `npm run build`'); process.exit(1); }

let pass = 0, fail = 0;
const A = (c, m) => { if (c) { console.log('  \x1b[32m✓\x1b[0m ' + m); pass++; } else { console.log('  \x1b[31m✗ ' + m + '\x1b[0m'); fail++; } };
const FIX = f => fs.readFileSync(path.join(ROOT, 'fixtures', f), 'utf8');

/** Use a system/pre-installed Chromium when playwright's own download is absent
 *  (Replit, CI images, this sandbox). Set CHROMIUM_PATH to override. */
function launchOpts() {
  const candidates = [process.env.CHROMIUM_PATH,
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].filter(Boolean);
  // any chromium-<build> playwright already unpacked
  const pool = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers';
  try {
    for (const d of fs.readdirSync(pool).filter(d => /^chromium-\d+$/.test(d)))
      candidates.push(path.join(pool, d, 'chrome-linux', 'chrome'));
  } catch {}
  const found = candidates.find(p => fs.existsSync(p));
  return found ? { executablePath: found } : {};
}

(async () => {
  const browser = await chromium.launch(launchOpts());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errs = [];
  page.on('pageerror', e => errs.push('PAGEERROR ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errs.push('CONSOLE ' + m.text()); });
  await page.goto('file://' + BUNDLE);
  await page.waitForTimeout(1200);

  const paste = async (text) => {
    await page.click('[data-tab=upload]').catch(() => {});
    await page.waitForTimeout(200);
    await page.fill('#pastebox', text);
    await page.click('#parsePaste');
    await page.waitForSelector('#i_go', { timeout: 10000 });
    await page.click('#i_go');
    await page.waitForTimeout(600);
  };

  console.log('\nEngines');
  A(await page.evaluate(() => !!window.pdfjsLib), 'pdf.js loaded from the inlined bundle');
  A(await page.evaluate(() => !!window.XLSX), 'SheetJS loaded from the inlined bundle');

  console.log('\nDetailed statement import');
  await paste(FIX('detailed-cas.txt'));
  let db = await page.evaluate(() => JSON.parse(localStorage.getItem('mftracker.v3')));
  A(db.holdings.length === 5, `${db.holdings.length} holdings`);
  A(db.holdings.every(h => h.purchaseDate), 'every purchase date auto-filled');
  A(db.sales.filter(s => s.src === 'cas').length === 1, 'the past redemption was imported and taxed');
  A(db.holdings.filter(h => h.costKnown === false).length === 2, 'both pre-window funds flagged, not guessed');

  console.log('\nSummary statement afterwards');
  await paste(FIX('summary-cas.txt'));
  db = await page.evaluate(() => JSON.parse(localStorage.getItem('mftracker.v3')));
  A(db.holdings.length === 6, `${db.holdings.length} holdings — the demat ETF was added, nothing duplicated`);
  A(db.holdings.filter(h => h.txns && h.txns.length).length === 4, 'transaction ledgers survived');
  A(db.holdings.filter(h => h.costKnown === false).length === 0, 'opening costs inferred from the summary');
  const beta = db.holdings.find(h => /Beta/.test(h.scheme));
  A(Math.abs(beta.invested - 50000) < 1, `Beta cost solved to ₹${Math.round(beta.invested)}`);

  console.log('\nApp surfaces');
  const xirr = await page.$$eval('.tile', ns => { const t = ns.find(v => v.querySelector('.lab').textContent.includes('XIRR')); return t.querySelector('.val').textContent; });
  A(!xirr.startsWith('—'), 'portfolio XIRR computed: ' + xirr);
  for (const tab of ['holdings', 'analytics', 'sales', 'pool', 'settings']) {
    await page.click(`[data-tab=${tab}]`); await page.waitForTimeout(300);
    A(await page.$eval('#view', el => el.children.length > 0), `${tab} renders`);
  }

  console.log('\nSell-intent marking and the exit plan');
  await page.click('[data-tab=holdings]'); await page.waitForTimeout(300);
  const flags = await page.$$('[data-flag]');
  A(flags.length > 0, `${flags.length} funds can be marked`);
  await flags[0].click(); await page.waitForTimeout(250);
  await flags[1].click(); await page.waitForTimeout(250);
  db = await page.evaluate(() => JSON.parse(localStorage.getItem('mftracker.v3')));
  A(db.holdings.filter(h => h.sellIntent).length === 2, 'two funds marked');
  A(!!(await page.$('#markBanner .alert')), 'banner appears without a full re-render');
  A(await page.$eval('[data-flag]', el => el.classList.contains('on')), 'the flag button reflects state in place');
  await page.click('[data-tab=pool]'); await page.waitForTimeout(300);
  await page.click('[data-poolview=exits]'); await page.waitForTimeout(500);
  const exitTxt = await page.textContent('#view');
  A(/Planned exits/.test(exitTxt), 'exit plan view renders');
  A(/Where the money could go/.test(exitTxt), 'switch suggestions render');
  A(/Tax if you sell today/.test(exitTxt), 'exit cost shown');
  A((await page.$$('[data-unflag]')).length === 2, 'one card per marked fund');
  // marking must never move money or record a sale
  const before = db.sales.length, poolBefore = db.pool.length;
  db = await page.evaluate(() => JSON.parse(localStorage.getItem('mftracker.v3')));
  A(db.sales.length === before && db.pool.length === poolBefore, 'marking records no sale and no cash movement');
  await page.click('[data-unflag]'); await page.waitForTimeout(400);
  db = await page.evaluate(() => JSON.parse(localStorage.getItem('mftracker.v3')));
  A(db.holdings.filter(h => h.sellIntent).length === 1, 'unmarking works');
  await page.click('[data-poolview=cash]'); await page.waitForTimeout(300);
  A(/Money pool|Uninvested balance/.test(await page.textContent('#view')), 'cash pool view still intact');

  console.log('\nDashboard analytics');
  await page.click('[data-tab=dashboard]'); await page.waitForTimeout(700);
  const dash = await page.textContent('#view');
  for (const section of ['Concentration score', 'How you invest', 'What actually made the money', 'Time-weighted return'])
    A(dash.includes(section), `${section} renders`);
  const score = await page.$eval('.scorebox .n', el => +el.textContent).catch(() => null);
  A(score !== null && score >= 0 && score <= 100, 'diversification score in range: ' + score);

  console.log('\nSell flow');
  await page.click('[data-tab=holdings]'); await page.waitForTimeout(300);
  await page.click('[data-sell]'); await page.waitForSelector('#m_go'); await page.waitForTimeout(300);
  A(/FIFO across \d+ lot/.test(await page.textContent('.modal')), 'sale priced by FIFO lots');
  await page.click('[data-close]'); await page.waitForTimeout(200);

  console.log('\nPersistence');
  const backup = await page.evaluate(() => localStorage.getItem('mftracker.v3'));
  await page.reload(); await page.waitForTimeout(700);
  A((await page.textContent('.hero')).length > 3, 'state survives a reload');
  await page.evaluate(() => localStorage.removeItem('mftracker.v3'));
  await page.reload(); await page.waitForTimeout(600);
  A(!!(await page.$('#drop')), 'empty state lands on Upload');
  await page.evaluate(s => localStorage.setItem('mftracker.v3', s), backup);
  await page.reload(); await page.waitForTimeout(700);
  A((await page.textContent('.hero')).length > 3, 'backup restores');

  /* Optional: drop your own CAS PDFs in fixtures/ to test the pdf.js path.
     Any *.pdf there is imported and simply checked for a non-empty result. */
  const pdfs = fs.existsSync(path.join(ROOT, 'fixtures'))
    ? fs.readdirSync(path.join(ROOT, 'fixtures')).filter(f => f.endsWith('.pdf')) : [];
  if (pdfs.length) {
    console.log('\nYour own PDFs');
    for (const f of pdfs) {
      await page.click('[data-tab=upload]'); await page.waitForTimeout(200);
      await page.setInputFiles('#file', path.join(ROOT, 'fixtures', f));
      const ok = await page.waitForSelector('#i_go', { timeout: 40000 }).then(() => true).catch(() => false);
      const summary = ok ? (await page.textContent('.calcbox')).replace(/\s+/g, ' ') : '';
      A(ok, `${f} parsed — ${summary.slice(0, 90)}`);
      if (ok) { await page.click('[data-close]'); await page.waitForTimeout(200); }
    }
  }

  console.log('\n' + (errs.length ? '\x1b[31mJS errors:\x1b[0m\n' + errs.join('\n') : 'No JS errors.'));
  if (errs.length) fail++;
  console.log(`\n${pass} passed, ${fail} failed\n`);
  await browser.close();
  process.exit(fail ? 1 : 0);
})();
