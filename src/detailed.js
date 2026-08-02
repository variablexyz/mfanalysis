/* ============================================================
   Detailed CAS parser + FIFO lot engine.

   The detailed statement (MFCentralDetailCAS / CAMS / KFintech) carries every
   transaction, which is what makes real cost basis, real holding periods and
   real XIRR possible. Layout per scheme block:

     <AMC> Mutual Fund
     FOLIO NO: 1001135254
     <Scheme name> (Advisor: ...) ISIN: INF174V01788
     KYC : OK
     Opening Unit Balance: 0.000
     23-APR-2024 Purchase Systematic Instalment No - 1  4,999.75  197.341  25.34  197.341
     ...
     Closing Unit Balance: 167.528 Nav as on 31-JUL-2026: INR 30.5850 Valuation on 02-Aug-2026 : INR 5,123.84
   ============================================================ */

const D_FOLIO = /FOLIO\s*NO\s*:?\s*([A-Za-z0-9\/-]+)/i;
const D_AMC = /^(.{2,60}?)\s+Mutual\s+Fund\s*$/i;
const D_SCHEME = /^(.{4,120}?)\s*(?:\(\s*Advisor\s*:[^)]*\))?\s*ISIN\s*:?\s*([A-Z]{2}[A-Z0-9]{8,12})\s*$/i;
const D_OPEN = /Opening\s+Unit\s+Balance\s*:?\s*\(?(-?[\d,]+\.\d+)\)?/i;
const D_CLOSE = /Closing\s+Unit\s+Balance\s*:?\s*\(?(-?[\d,]+\.\d+)\)?/i;
const D_NAVON = /Nav\s+as\s+on\s+(\d{1,2}-[A-Za-z]{3}-\d{2,4})\s*:?\s*(?:INR|Rs\.?)?\s*([\d,]+\.?\d*)/i;
const D_VALON = /Valuation\s+on\s+(\d{1,2}-[A-Za-z]{3}-\d{2,4})\s*:?\s*(?:INR|Rs\.?)?\s*([\d,]+\.?\d*)/i;

/* date | description | amount | units | price | running balance */
const D_TXN = new RegExp(
  '^(\\d{1,2}-[A-Za-z]{3}-\\d{2,4})\\s+' +
  '(.*?)\\s+' +
  '(\\(?-?[\\d,]+\\.\\d{2}\\)?)\\s+' +          // amount
  '(\\(?-?[\\d,]+\\.\\d{3,4}\\)?)\\s+' +        // units
  '(\\(?-?[\\d,]+\\.\\d{2,6}\\)?)\\s+' +        // price / NAV
  '(\\(?-?[\\d,]+\\.\\d{3,4}\\)?)$'             // running unit balance
);

function txnKind(desc, units) {
  const d = String(desc || '');
  if (/reversal|insufficient|cancell?ed|rejected|dishonou?r/i.test(d)) return 'reversal';
  if (/switch[\s-]*out/i.test(d)) return 'switch_out';
  if (/redemption|redeem/i.test(d)) return 'redemption';
  if (/switch[\s-]*in/i.test(d)) return 'purchase';
  if (/purchase|sip|systematic|investment|nfo|instal/i.test(d)) return units < 0 ? 'reversal' : 'purchase';
  if (/idcw|dividend/i.test(d)) return 'idcw';
  if (/segregat|merger|bonus/i.test(d)) return 'adjust';
  return units > 0 ? 'purchase' : (units < 0 ? 'redemption' : 'info');
}

const NOISE = /^(Consolidated Account Statement|Page \d+ of \d+|SoA Holdings|Demat Holdings|Transaction Amount|Unit Balance Date|KYC\s*:|PAN\s*:|Price|\(INR\)|Units$|Date$|No Folios Found|To Date\s*:|From Date\s*:|-{2,})/i;
const DATE_START = /^\d{1,2}-[A-Za-z]{3}-\d{2,4}\b/;

/** Parse the whole detailed statement into scheme blocks with transactions. */
function parseDetailedCAS(rawText) {
  const lines = String(rawText || '').replace(/\r/g, '').split('\n').map(l => l.replace(/\s+/g, ' ').trim());
  const blocks = [];
  let amc = '', folio = '', cur = null;

  const flush = () => { if (cur) { blocks.push(cur); cur = null; } };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || NOISE.test(line)) continue;

    // A transaction may wrap over several lines when its description is long:
    //   "19-MAR-2026" / "*REDEMPTION - … - HDFCH00880493783" / "less STT" /
    //   "(1,099.91) (12.541) 87.71 1,630.925"
    // so buffer forward until the numeric tail completes the row.
    if (cur && DATE_START.test(line)) {
      let buf = line, j = i, t = buf.match(D_TXN);
      while (!t && j - i < 6 && j + 1 < lines.length) {
        const nxt = lines[++j];
        if (!nxt || NOISE.test(nxt)) continue;
        if (DATE_START.test(nxt) || /Closing\s+Unit\s+Balance|FOLIO\s*NO|ISIN\s*:|Opening\s+Unit\s+Balance/i.test(nxt)) { j--; break; }
        buf += ' ' + nxt;
        t = buf.match(D_TXN);
      }
      if (t) {
        i = j;
        const units = num(t[4]);
        const tx = {
          date: normDate(t[1]),
          desc: t[2].replace(/\s+/g, ' ').trim(),
          amount: num(t[3]),
          units,
          price: Math.abs(num(t[5])),
          balance: num(t[6]),
        };
        tx.kind = txnKind(tx.desc, units);
        // pdf.js repeats the last row of a page as the first row of the next one
        const prev = cur.txns[cur.txns.length - 1];
        if (!(prev && prev.date === tx.date && prev.desc === tx.desc
          && prev.amount === tx.amount && prev.units === tx.units && prev.balance === tx.balance)) {
          cur.txns.push(tx);
        }
        continue;
      }
    }

    const a = line.match(D_AMC);
    if (a && !/fund\s*-|plan|growth|idcw/i.test(a[1])) { amc = a[1].trim(); continue; }

    const f = line.match(D_FOLIO);
    if (f) { folio = f[1]; continue; }

    const s = line.match(D_SCHEME);
    if (s) {
      flush();
      cur = {
        amc, folio, isin: s[2].toUpperCase(),
        scheme: s[1].replace(/\(\s*Advisor\s*:[^)]*\)/ig, '')
          .replace(/\(\s*(formerly|erstwhile)[^)]*\)/ig, '')   // same fund, old name
          .replace(/\s+/g, ' ').trim(),
        openingUnits: 0, closingUnits: 0, nav: 0, navDate: '', valuation: 0, valuationDate: '',
        txns: [],
      };
      continue;
    }
    if (!cur) continue;

    const o = line.match(D_OPEN); if (o) { cur.openingUnits = num(o[1]); continue; }
    const c = line.match(D_CLOSE);
    if (c) {
      cur.closingUnits = num(c[1]);
      const n = line.match(D_NAVON); if (n) { cur.navDate = normDate(n[1]); cur.nav = num(n[2]); }
      const v = line.match(D_VALON); if (v) { cur.valuationDate = normDate(v[1]); cur.valuation = num(v[2]); }
      flush();
      continue;
    }
  }
  flush();

  // merge blocks that the page break split in two (same folio + ISIN)
  const merged = new Map();
  for (const b of blocks) {
    const k = b.folio + '|' + b.isin;
    if (!merged.has(k)) { merged.set(k, b); continue; }
    const m = merged.get(k);
    b.txns.forEach(t => {
      if (!m.txns.some(x => x.date === t.date && x.desc === t.desc && x.amount === t.amount && x.units === t.units && x.balance === t.balance)) m.txns.push(t);
    });
    if (b.closingUnits) { m.closingUnits = b.closingUnits; m.nav = b.nav || m.nav; m.navDate = b.navDate || m.navDate; m.valuation = b.valuation || m.valuation; m.valuationDate = b.valuationDate || m.valuationDate; }
  }
  const out = [...merged.values()];
  out.forEach(b => b.txns.sort((x, y) => x.date.localeCompare(y.date)));
  return out;
}

/* ============================================================
   FIFO lot engine
   ============================================================ */
/**
 * @param {object} b  a parsed scheme block
 * @param {string} fromDate  statement start — the date stamped on the opening lot
 * @param {number|null} openingCostPerUnit  cost of pre-window units, if known
 * @returns {{lots, realised, heldUnits, heldCost, costKnown, firstDate, flows}}
 */
function buildLots(b, fromDate, openingCostPerUnit) {
  const lots = [];
  const realised = [];
  const flows = [];                                  // cash flows for XIRR

  if (b.openingUnits > 0) {
    lots.push({
      date: fromDate || (b.txns[0] ? b.txns[0].date : ''),
      units: b.openingUnits,
      cpu: openingCostPerUnit == null ? null : openingCostPerUnit,
      opening: true,
    });
    if (openingCostPerUnit != null) flows.push({ date: fromDate, amount: -(b.openingUnits * openingCostPerUnit) });
  }

  for (const t of b.txns) {
    if (!t.units) {
      if (t.kind === 'idcw' && t.amount > 0) flows.push({ date: t.date, amount: t.amount });
      continue;
    }
    if (t.units > 0) {
      lots.push({ date: t.date, units: t.units, cpu: t.units ? Math.abs(t.amount) / t.units : 0 });
      flows.push({ date: t.date, amount: -Math.abs(t.amount) });
      continue;
    }

    // negative units — consume the oldest lots first
    let need = Math.abs(t.units);
    const isSale = t.kind === 'redemption' || t.kind === 'switch_out';
    if (isSale) flows.push({ date: t.date, amount: Math.abs(t.amount) });
    while (need > 1e-6 && lots.length) {
      const lot = lots[0];
      const take = Math.min(lot.units, need);
      if (isSale) {
        realised.push({
          buyDate: lot.date, sellDate: t.date, units: take,
          consideration: take * t.price,                    // gross, for capital gains
          netProceeds: take * (Math.abs(t.amount) / Math.abs(t.units)),
          cost: lot.cpu == null ? null : take * lot.cpu,
          costKnown: lot.cpu != null,
          kind: t.kind, desc: t.desc, price: t.price,
        });
      }
      lot.units -= take; need -= take;
      if (lot.units <= 1e-6) lots.shift();
    }
  }

  const heldUnits = lots.reduce((a, l) => a + l.units, 0);
  const heldCost = lots.reduce((a, l) => a + (l.cpu == null ? 0 : l.units * l.cpu), 0);
  const costKnown = lots.every(l => l.cpu != null);
  const firstBuy = b.txns.find(t => t.units > 0);
  return {
    lots, realised, flows,
    heldUnits, heldCost, costKnown,
    unknownUnits: lots.filter(l => l.cpu == null).reduce((a, l) => a + l.units, 0),
    firstDate: b.openingUnits > 0 ? (fromDate || '') : (firstBuy ? firstBuy.date : ''),
  };
}

/** Solve the opening lot's cost per unit so total held cost matches a known figure.
 *  Returns null when no pre-window units are still held — then there is no equation
 *  to solve and the opening cost is simply not recoverable from this statement. */
function solveOpeningCPU(b, fromDate, targetHeldCost) {
  const trial = buildLots(b, fromDate, 0);            // price the opening lot at zero…
  const known = trial.heldCost;                       // …so this is the in-window cost alone
  const openUnitsHeld = trial.lots.filter(l => l.opening).reduce((a, l) => a + l.units, 0);
  if (openUnitsHeld <= 1e-6) return null;
  const cpu = (targetHeldCost - known) / openUnitsHeld;
  return cpu > 0 && isFinite(cpu) ? cpu : null;
}

function parseDetailedStatement(rawText) {
  const blocks = parseDetailedCAS(rawText);
  const meta = {};
  const pan = rawText.match(/PAN\s*:?\s*([A-Z]{5}\d{4}[A-Z])/i); if (pan) meta.pan = pan[1].toUpperCase();
  const from = rawText.match(/From\s*Date\s*:?\s*(\d{1,2}-[A-Za-z]{3}-\d{2,4})/i);
  const to = rawText.match(/To\s*Date\s*:?\s*(\d{1,2}-[A-Za-z]{3}-\d{2,4})/i);
  if (from) meta.fromDate = normDate(from[1]);
  if (to) meta.asOn = normDate(to[1]);
  if (!meta.asOn) {
    const d = blocks.map(b => b.valuationDate || b.navDate).filter(Boolean).sort();
    if (d.length) meta.asOn = d[d.length - 1];
  }
  meta.detailed = true;

  const holdings = blocks.map(b => {
    const f = buildLots(b, meta.fromDate, null);
    const units = b.closingUnits || f.heldUnits;
    const market = b.valuation || (units * b.nav);
    return {
      scheme: b.scheme, folio: b.folio, isin: b.isin, source: 'SoA',
      units, nav: b.nav, navDate: b.navDate,
      invested: f.heldCost, market,
      gain: market - f.heldCost,
      gainPct: f.heldCost ? ((market - f.heldCost) / f.heldCost) * 100 : 0,
      purchaseDate: f.firstDate,
      openingUnits: b.openingUnits,
      costKnown: f.costKnown,
      unknownUnits: f.unknownUnits,
      txns: b.txns,
      realised: f.realised,
      flows: f.flows,
    };
  }).filter(h => h.units > 1e-6 || h.txns.length);

  return { holdings, meta, blocks };
}

if (typeof module !== 'undefined')
  module.exports = { parseDetailedCAS, parseDetailedStatement, buildLots, solveOpeningCPU, txnKind };
