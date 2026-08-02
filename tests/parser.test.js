#!/usr/bin/env node
/**
 * Pure-node tests for the parsing, classification, FIFO and tax layers.
 * No browser, no network — these are the ones to run on every change.
 *   npm test
 */
const fs = require('fs');
const path = require('path');

const FIX = f => fs.readFileSync(path.join(__dirname, '..', 'fixtures', f), 'utf8');

/* The src modules are plain scripts that share a global scope in the browser.
   Load them the same way here so we test exactly what ships. */
const P = require('../src/parser.js');
global.num = P.num; global.normDate = P.normDate;
const D = require('../src/detailed.js');
global.parseDetailedStatement = D.parseDetailedStatement;
const C = require('../src/classify.js');
const F = require('../src/finance.js');
const AN = require('../src/analytics.js');
const PJ = require('../src/projection.js');
const CR = require('../src/crypto.js');

let pass = 0, fail = 0;
const near = (a, b, tol = 0.5) => Math.abs(a - b) <= tol;
function t(name, fn) {
  try { fn(); console.log('  \x1b[32m✓\x1b[0m ' + name); pass++; }
  catch (e) { console.log('  \x1b[31m✗ ' + name + '\x1b[0m\n      ' + e.message); fail++; }
}
function eq(actual, expected, what) {
  if (actual !== expected) throw new Error(`${what}: expected ${expected}, got ${actual}`);
}
function close(actual, expected, what, tol) {
  if (!near(actual, expected, tol)) throw new Error(`${what}: expected ~${expected}, got ${actual}`);
}

/* ------------------------------------------------------- summary statements */
console.log('\nSummary CAS — both column orders');
for (const file of ['summary-cas.txt', 'summary-cas-altcols.txt']) {
  t(file, () => {
    const r = P.parseCASText(FIX(file));
    eq(r.holdings.length, 5, 'holdings');
    eq(r.meta.pan, 'AAAPZ1234A', 'PAN');
    eq(r.meta.asOn, '2026-07-31', 'as-on date');
    const soa = r.holdings.filter(h => h.source === 'SoA');
    const demat = r.holdings.filter(h => h.source === 'Demat');
    eq(soa.length, 4, 'SoA rows');
    eq(demat.length, 1, 'demat rows');
    close(soa.reduce((a, h) => a + h.market, 0), 183800, 'SoA total');
    close(demat[0].market, 5000, 'demat total');
    const alpha = r.holdings.find(h => /Alpha/.test(h.scheme));
    eq(alpha.scheme, 'Alpha Flexi Cap Fund - Direct Plan - Growth', 'scheme name is clean');
    eq(alpha.folio, '1111111', 'folio');
    close(alpha.units, 800, 'units');
    close(alpha.nav, 125, 'NAV');
    eq(alpha.navDate, '2026-07-30', 'NAV date');
    // a scheme name that wrapped onto a second line must still come through whole
    const gamma = r.holdings.find(h => /Gamma/.test(h.scheme));
    eq(gamma.scheme, 'Gamma ELSS Tax Saver Fund - Direct Plan Growth', 'wrapped scheme name');
  });
}

t('negative gains are read as negative', () => {
  const r = P.parseCASText(FIX('summary-cas.txt'));
  const beta = r.holdings.find(h => /Beta/.test(h.scheme));
  close(beta.gain, -23000, 'Beta gain');
});

/* ------------------------------------------------------ detailed statements */
console.log('\nDetailed CAS');
const det = P.parseCASText(FIX('detailed-cas.txt'));

t('routes to the detailed parser', () => {
  eq(det.meta.detailed, true, 'detailed flag');
  eq(det.meta.fromDate, '2024-01-01', 'from date');
  eq(det.meta.asOn, '2026-07-31', 'to date');
  eq(det.holdings.length, 5, 'schemes');
});

t('"(formerly …)" is stripped so the fund matches across statements', () => {
  const a = det.holdings.find(h => /Alpha/.test(h.scheme));
  eq(a.scheme, 'Alpha Flexi Cap Fund - Direct Plan - Growth', 'scheme name');
  eq(a.isin, 'INF000A01001', 'ISIN');
});

t('a transaction wrapped over four lines is captured', () => {
  const a = det.holdings.find(h => /Alpha/.test(h.scheme));
  const red = a.txns.filter(x => x.kind === 'redemption');
  eq(red.length, 1, 'redemptions');
  close(red[0].units, -200, 'redeemed units');
  close(red[0].amount, -24000, 'redemption amount');
  close(red[0].price, 120, 'redemption NAV');
});

t('a row repeated across a page break is deduped', () => {
  const a = det.holdings.find(h => /Alpha/.test(h.scheme));
  const buys = a.txns.filter(x => x.units > 0);
  eq(buys.length, 2, 'purchases (the duplicated row must collapse)');
});

t('unit balances reconcile against the statement for every scheme', () => {
  det.holdings.forEach(h => {
    const derived = h.txns.reduce((a, x) => a + x.units, h.openingUnits);
    close(derived, h.units, h.scheme + ' closing balance', 0.001);
  });
});

t('FIFO prices the units still held', () => {
  const a = det.holdings.find(h => /Alpha/.test(h.scheme));
  // 200 units sold from the ₹100 lot; 300 @ 100 + 500 @ 120 remain
  close(a.invested, 90000, 'Alpha held cost');
  eq(a.costKnown, true, 'Alpha cost fully known');
  eq(a.purchaseDate, '2024-01-10', 'first purchase date');
});

t('FIFO matches the redemption to the oldest lot', () => {
  const a = det.holdings.find(h => /Alpha/.test(h.scheme));
  eq(a.realised.length, 1, 'realised slices');
  const r = a.realised[0];
  eq(r.buyDate, '2024-01-10', 'oldest lot went first');
  close(r.cost, 20000, 'cost of sold units');
  close(r.consideration, 24000, 'sale consideration');
  eq(F.monthsBetween(r.buyDate, r.sellDate) >= 12, true, 'long-term by holding period');
});

t('units predating the statement window are flagged, not guessed', () => {
  const b = det.holdings.find(h => /Beta/.test(h.scheme));
  eq(b.costKnown, false, 'Beta cost incomplete');
  close(b.unknownUnits, 200, 'unpriced units');
  close(b.invested, 10000, 'only the in-window lot is priced');
});

t('the opening cost can be solved from a summary statement', () => {
  const b = det.holdings.find(h => /Beta/.test(h.scheme));
  const block = D.parseDetailedCAS(FIX('detailed-cas.txt')).find(x => x.folio === '2222222');
  const cpu = D.solveOpeningCPU(block, det.meta.fromDate, 50000);   // 50,000 from the summary
  close(cpu, 200, 'inferred cost per unit');
  const f = D.buildLots(block, det.meta.fromDate, cpu);
  close(f.heldCost, 50000, 'total held cost now matches the summary');
});

t('a scheme with no activity still produces a holding', () => {
  const g = det.holdings.find(h => /Gamma/.test(h.scheme));
  eq(g.txns.length, 0, 'no transactions');
  close(g.units, 300, 'units from the closing balance');
  close(g.market, 36000, 'valuation');
});

/* ------------------------------------------------------------ classifier */
console.log('\nClassifier');
t('category, plan and tax bucket', () => {
  const a = C.classify('Alpha Flexi Cap Fund - Direct Plan - Growth');
  eq(a.category, 'Flexi Cap', 'flexi cap'); eq(a.plan, 'Direct', 'direct'); eq(a.taxBucket, 'equity', 'equity');
  const b = C.classify('Beta Small Cap Fund - Regular Plan - Growth');
  eq(b.category, 'Small Cap', 'small cap'); eq(b.plan, 'Regular', 'regular');
  const g = C.classify('Gamma ELSS Tax Saver Fund - Direct Plan Growth');
  eq(g.category, 'ELSS (Tax Saver)', 'ELSS'); eq(g.lockInDays, 1095, 'three-year lock-in');
  const d = C.classify('Delta Liquid Fund - Direct Plan - Growth');
  eq(d.assetClass, 'Debt', 'debt'); eq(d.taxBucket, 'debt', 'specified MF');
  eq(C.classify('ZETA MF-ZETA SILVER ETF').plan, 'N/A', 'an ETF has no plan');
});

t('a thematic index fund is not a broad index fund', () => {
  eq(C.classify('Motilal Oswal Nifty India Defence Index Fund - Direct Growth').category, 'Index — Thematic', 'thematic index');
  eq(C.classify('UTI Nifty 50 Index Fund - Direct Plan').category, 'Index — Broad', 'broad index');
});

t('the same fund in two plans shares a fund key', () => {
  eq(C.fundKey('DSP Flexi Cap Fund - Direct Plan - Growth'),
     C.fundKey('DSP Flexi Cap Fund - Regular Plan - Growth'), 'plan-independent key');
});

/* ------------------------------------------------------------------- tax */
console.log('\nTax engine');
const tax = o => F.taxOnRedemption(Object.assign({ slabRate: 0.30 }, o));

t('equity STCG at 20% + cess', () => {
  const r = tax({ taxBucket: 'equity', purchaseDate: '2025-11-01', saleDate: '2026-07-01', proceeds: 150000, cost: 100000 });
  eq(r.term, 'STCG', 'term'); close(r.tax, 50000 * 0.20 * 1.04, 'tax');
});
t('equity LTCG uses the ₹1.25L exemption', () => {
  const a = tax({ taxBucket: 'equity', purchaseDate: '2025-01-01', saleDate: '2026-07-01', proceeds: 300000, cost: 200000 });
  eq(a.term, 'LTCG', 'term'); close(a.tax, 0, 'fully exempt'); close(a.exemptionUsed, 100000, 'exemption used');
  const b = tax({ taxBucket: 'equity', purchaseDate: '2025-01-01', saleDate: '2026-07-01', proceeds: 300000, cost: 200000, ltcgExemptionUsedThisFY: 125000 });
  close(b.tax, 100000 * 0.125 * 1.04, 'taxed once the exemption is spent');
});
t('hybrid: 24-month line, slab below it', () => {
  eq(tax({ taxBucket: 'hybrid', purchaseDate: '2025-07-01', saleDate: '2026-07-01', proceeds: 200000, cost: 150000 }).term, 'STCG', 'under 24 months');
  eq(tax({ taxBucket: 'hybrid', purchaseDate: '2024-01-01', saleDate: '2026-07-01', proceeds: 200000, cost: 150000 }).term, 'LTCG', 'over 24 months');
});
t('debt is slab-taxed however long you hold it (s.50AA)', () => {
  const r = tax({ taxBucket: 'debt', purchaseDate: '2024-01-01', saleDate: '2026-07-01', proceeds: 120000, cost: 100000 });
  eq(r.term, 'STCG (deemed)', 'deemed short-term'); close(r.tax, 20000 * 0.30 * 1.04, 'tax at slab');
});
t('debt bought before 01-Apr-2023 is grandfathered', () => {
  const r = tax({ taxBucket: 'debt', purchaseDate: '2022-01-01', saleDate: '2026-07-01', proceeds: 120000, cost: 100000 });
  eq(r.term, 'LTCG', 'long-term'); close(r.tax, 20000 * 0.125 * 1.04, '12.5%');
});
t('no purchase date means no guess', () => {
  eq(tax({ taxBucket: 'equity', saleDate: '2026-07-01', proceeds: 120000, cost: 100000 }).tax, null, 'tax withheld');
});

/* ------------------------------------------------------------------ XIRR */
console.log('\nReturns');
t('XIRR on a doubling over two years', () => {
  close(F.xirr([{ date: '2024-07-01', amount: -100000 }, { date: '2026-07-01', amount: 200000 }]) * 100, 41.421, 'XIRR', 0.01);
});
t('XIRR handles a monthly SIP', () => {
  const flows = Array.from({ length: 12 }, (_, i) => ({ date: `2025-${String(i + 1).padStart(2, '0')}-01`, amount: -10000 }));
  flows.push({ date: '2026-01-01', amount: 135000 });
  const r = F.xirr(flows);
  eq(r > 0.15 && r < 0.35, true, 'plausible SIP XIRR, got ' + (r * 100).toFixed(2) + '%');
});
t('CAGR', () => close(F.cagr(100000, 200000, '2021-07-01', '2026-07-01') * 100, 14.87, 'CAGR', 0.05));
t('financial year boundary is 1 April', () => {
  eq(F.fyOf('2026-04-05'), 'FY 2026-27', 'April');
  eq(F.fyOf('2026-03-05'), 'FY 2025-26', 'March');
});


/* ------------------------------------------------------------- analytics */
console.log('\nAnalytics');
const cls = h => C.classify(h.scheme);
const H = det.holdings.map((h, i) => Object.assign({ id: 'h' + i }, h));

t('concentration scores and grades', () => {
  const c = AN.concentration(H, cls, C.fundKey);
  eq(c.parts.length, 5, 'components');
  close(c.parts.reduce((a, p) => a + p.weight, 0), 1, 'weights sum to 1', 0.001);
  eq(c.score >= 0 && c.score <= 100, true, 'score in range, got ' + c.score);
  eq('ABCD'.includes(c.grade), true, 'grade ' + c.grade);
  // a portfolio that is one fund must score worse than a spread one
  const one = AN.concentration([{ id: 'a', market: 100000, scheme: 'Solo Flexi Cap Direct Growth' }], cls, C.fundKey);
  eq(one.score < c.score, true, `single-fund ${one.score} should score below spread ${c.score}`);
});

t('value series is rebuilt monthly and pinned to today', () => {
  const vs = AN.valueSeries(H, det.meta.asOn);
  eq(vs.value.length >= 12, true, vs.value.length + ' monthly points');
  const trueNow = H.filter(h => h.txns && h.txns.length).reduce((a, h) => a + h.market, 0);
  close(vs.value[vs.value.length - 1].value, trueNow, 'last point equals the exact current value', 1);
});

t('invested series counts contributions as positive', () => {
  const vs = AN.valueSeries(H, det.meta.asOn);
  eq(vs.invested[vs.invested.length - 1].value > 0, true, 'cumulative invested is positive');
});

t('time-weighted return is plausible and ignores redemptions', () => {
  const vs = AN.valueSeries(H, det.meta.asOn);
  const tw = AN.twrIndex(vs.value, vs.invested);
  eq(tw.annualPct > -50 && tw.annualPct < 60, true, 'annualised TWR ' + tw.annualPct.toFixed(1) + '% is in a sane band');
  const dd = AN.drawdown(tw.series);
  eq(dd.maxPct > -60 && dd.maxPct <= 0, true, 'max drawdown ' + dd.maxPct.toFixed(1) + '% is a real drawdown, not a withdrawal');
});

t('cash flow splits money in from money out', () => {
  const cf = AN.cashflow(H, det.meta.asOn);
  eq(cf.totalIn > 0 && cf.totalOut > 0, true, 'both directions present');
  close(cf.net, cf.totalIn - cf.totalOut, 'net reconciles');
});

t('SIP health finds instalments, gaps and stoppages', () => {
  const sh = AN.sipHealth(H, '2026-07-31');
  eq(sh.length, 1, sh.length + ' SIP detected');
  const e = sh[0];
  eq(/Epsilon/.test(e.scheme), true, 'the SIP fund');
  eq(e.count, 6, '6 successful instalments (the reversed one does not count)');
  eq(e.missed, 1, 'April is a missed month');
  eq(e.failed, 1, 'one failed debit');
  close(e.consistency, 6 / 7 * 100, 'consistency', 0.5);
  eq(e.stopped, true, 'flagged as stopped — last instalment was a year ago');
  eq(sh.summary.running + sh.summary.stopped, sh.length, 'running + stopped = total');
});

t('a reversed SIP debit consumes units but realises nothing', () => {
  const e = det.holdings.find(h => /Epsilon/.test(h.scheme));
  close(e.units, 100, 'closing units');
  close(e.invested, 10000, 'six paid instalments minus the reversed one');
  eq(e.realised.length, 0, 'a reversal is not a redemption');
});

t('attribution shares sum to 100% of the gain', () => {
  const at = AN.attribution(H, [], null);
  close(at.rows.reduce((a, r) => a + r.total, 0), at.totalGain, 'contributions sum to total gain', 1);
  close(at.rows.reduce((a, r) => a + r.share, 0), 100, 'shares sum to 100%', 0.5);
});

t('exit cost prices a redemption without performing it', () => {
  const target = H.find(h => h.txns && h.txns.length && h.costKnown && h.market > 0);
  const lotsOf = h => {
    const f = D.buildLots({ openingUnits: h.openingUnits || 0, txns: h.txns }, det.meta.fromDate, h.openingCPU ?? null);
    return f.lots.every(l => l.cpu != null) ? f.lots.map(l => ({ date: l.date, units: l.units, cpu: l.cpu })) : [];
  };
  const c = AN.exitCost(target, cls, lotsOf, F.taxOnRedemption, { slabRate: 0.3, today: '2026-08-02' });
  eq(c.unknown, undefined, 'priced');
  close(c.stcgUnits + c.ltcgUnits, target.units, 'every unit classified short or long term', 0.01);
  eq(c.tax >= 0, true, 'tax is never negative');
  close(c.net, c.market - c.tax, 'net = value minus tax');
});

t('staging never invents a saving', () => {
  const costs = [
    { id: 'a', taxBucket: 'equity', ltcgGain: 50000, tax: 0, market: 200000, waitSaving: 0, soonMonths: null },
    { id: 'b', taxBucket: 'equity', ltcgGain: 400000, tax: 40000, market: 900000, waitSaving: 0, soonMonths: null },
  ];
  const p = AN.stageExits(costs, { exemptionUsed: 0 });
  eq(p.now.length + p.later.length, 2, 'every fund is placed');
  eq(p.saving >= 0, true, 'saving is never negative');
});

t('switch candidates never suggest a worse fund', () => {
  const xirrOf = h => h.flows && h.flows.length ? F.xirr(h.flows.concat([{ date: det.meta.asOn, amount: h.market }])) : null;
  H.forEach(target => {
    const cands = AN.switchCandidates(target, H, cls, xirrOf, C.fundKey);
    const tx = xirrOf(target);
    cands.filter(c => c.kind === 'peer').forEach(c => {
      const px = xirrOf(c.holding);
      if (px !== null && tx !== null && c.xirr !== null) {
        eq(px > tx, true, `${c.label.slice(0, 24)} must beat ${target.scheme.slice(0, 24)}`);
      }
    });
    // and never the same fund twice
    const ids = cands.map(c => c.holding && c.holding.id).filter(Boolean);
    eq(new Set(ids).size, ids.length, 'no duplicate candidate for ' + target.scheme.slice(0, 24));
  });
});

t('switch candidates decline to invent when nothing fits', () => {
  const solo = { id: 'z', scheme: 'Lonely Thematic Fund - Direct Growth', market: 10000, invested: 9000, units: 100 };
  const cands = AN.switchCandidates(solo, [solo], cls, null, C.fundKey);
  eq(cands.length, 1, 'one entry');
  eq(cands[0].kind, 'none', 'says there is no candidate rather than making one up');
});


/* ------------------------------------------------------------ projection */
console.log('\nProjection');
t('SIP growth matches the closed-form future value', () => {
  const p = PJ.project({ start: 0, monthly: 10000, stepUpPct: 0, returnPct: 12, years: 10, inflationPct: 0 });
  const r = 0.12 / 12, n = 120;
  close(p.final.nominal, 10000 * ((Math.pow(1 + r, n) - 1) / r), 'FV of a 10-year SIP', 1);
});
t('lump sum matches monthly compounding', () => {
  const p = PJ.project({ start: 100000, monthly: 0, returnPct: 12, years: 10, inflationPct: 0 });
  close(p.final.nominal, 100000 * Math.pow(1 + 0.12 / 12, 120), 'FV of a lump sum', 1);
});
t('a step-up raises both contributions and corpus', () => {
  const flat = PJ.project({ start: 0, monthly: 10000, stepUpPct: 0, returnPct: 12, years: 10 });
  const up = PJ.project({ start: 0, monthly: 10000, stepUpPct: 10, returnPct: 12, years: 10 });
  eq(up.final.invested > flat.final.invested, true, 'more contributed');
  eq(up.final.nominal > flat.final.nominal, true, 'larger corpus');
  close(up.final.monthlyAtEnd, 10000 * Math.pow(1.1, 9), 'final instalment after 9 step-ups', 1);
});
t('inflation adjustment is a real discount', () => {
  const p = PJ.project({ start: 1000000, monthly: 0, returnPct: 10, years: 20, inflationPct: 6 });
  close(p.final.real, p.final.nominal / Math.pow(1.06, 20), "today's money", 1);
  eq(p.final.real < p.final.nominal, true, 'real is below nominal');
});
t('zero return still returns exactly what went in', () => {
  const p = PJ.project({ start: 0, monthly: 5000, stepUpPct: 0, returnPct: 0, years: 5, inflationPct: 0 });
  close(p.final.nominal, 5000 * 60, 'no growth');
  close(p.final.growth, 0, 'no gain');
});
t('scenarios bracket the base case', () => {
  const sc = PJ.projectScenarios({ start: 100000, monthly: 5000, stepUpPct: 5, returnPct: 11, years: 15, inflationPct: 6 });
  eq(sc.conservative.final.nominal < sc.base.final.nominal, true, 'conservative below base');
  eq(sc.optimistic.final.nominal > sc.base.final.nominal, true, 'optimistic above base');
  eq(sc.rates.conservative >= 0, true, 'the conservative rate never goes negative');
});
t('expected return is weighted by the actual asset mix', () => {
  const mix = [
    { market: 800000, scheme: 'A Flexi Cap Direct Growth' },      // equity
    { market: 200000, scheme: 'B Liquid Fund Direct Growth' },    // debt
  ];
  const er = PJ.expectedReturn(mix, h => C.classify(h.scheme));
  const want = 0.8 * PJ.RETURN_ASSUMPTIONS.Equity + 0.2 * PJ.RETURN_ASSUMPTIONS.Debt;
  close(er.pct, want, 'blended rate', 0.01);
});
t('years-to-target is monotonic and bounded', () => {
  const o = { start: 2000000, monthly: 20000, stepUpPct: 10, returnPct: 11, inflationPct: 6 };
  const y = PJ.yearsToTarget(o, 10000000);
  eq(y > 0 && y < 60, true, y + ' years to a crore');
  eq(PJ.yearsToTarget(o, 1000000), 0, 'already past a smaller target');
});

/* ---------------------------------------------------------------- crypto */
console.log('\nEncryption');
const CRT = [];
CRT.push(['a vault round-trips', async () => {
  const blob = await CR.encryptJSON({ holdings: [{ scheme: 'Secret Fund', units: 12.5 }] }, 'correct horse battery staple');
  eq(blob.alg, 'AES-256-GCM', 'algorithm');
  eq(blob.iterations, CR.KDF_ITERATIONS, 'iteration count');
  eq(/Secret Fund/.test(JSON.stringify(blob)), false, 'no plaintext survives in the blob');
  const back = await CR.decryptJSON(blob, 'correct horse battery staple');
  eq(back.holdings[0].scheme, 'Secret Fund', 'decrypts to the original');
}]);
CRT.push(['a wrong passphrase fails rather than returning garbage', async () => {
  const blob = await CR.encryptJSON({ a: 1 }, 'right passphrase here');
  let threw = false;
  try { await CR.decryptJSON(blob, 'wrong passphrase here'); } catch (e) { threw = true; }
  eq(threw, true, 'decryption rejected');
}]);
CRT.push(['tampering with the ciphertext is detected', async () => {
  const blob = await CR.encryptJSON({ a: 1 }, 'a passphrase for tamper test');
  const bytes = CR.unb64(blob.ct); bytes[0] ^= 0xff;
  blob.ct = CR.b64(bytes);
  let threw = false;
  try { await CR.decryptJSON(blob, 'a passphrase for tamper test'); } catch (e) { threw = true; }
  eq(threw, true, 'GCM authentication caught it');
}]);
CRT.push(['each encryption uses a fresh IV', async () => {
  const a = await CR.encryptJSON({ x: 1 }, 'same passphrase every time');
  const b = await CR.encryptJSON({ x: 1 }, 'same passphrase every time');
  eq(a.iv === b.iv, false, 'IVs differ');
  eq(a.ct === b.ct, false, 'ciphertexts differ for identical input');
}]);

t('passphrase strength ranks sensibly', () => {
  eq(CR.passphraseStrength('abc').status, 'critical', 'short is critical');
  const weak = CR.passphraseStrength('password1');
  const strong = CR.passphraseStrength('correct horse battery staple');
  eq(strong.bits > weak.bits, true, `four words (${strong.bits} bits) beats one word (${weak.bits} bits)`);
});

(async () => {
  for (const [name, fn] of CRT) {
    try { await fn(); console.log('  \x1b[32m✓\x1b[0m ' + name); pass++; }
    catch (e) { console.log('  \x1b[31m✗ ' + name + '\x1b[0m\n      ' + e.message); fail++; }
  }
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})();

