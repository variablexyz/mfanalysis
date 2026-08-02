/* ============================================================
   Analytics — everything derived from holdings, transactions and sales.
   Pure functions, no DOM, no state: each takes what it needs and returns data.
   `clsOf` is passed in because classification is user-overridable in app state.
   ============================================================ */

/* ---------------------------------------------------------------- helpers */
function monthKey(d) { return String(d).slice(0, 7); }
function monthEnd(ym) {
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
function monthsRange(from, to) {
  const out = [];
  let y = +from.slice(0, 4), m = +from.slice(5, 7);
  const ey = +to.slice(0, 4), em = +to.slice(5, 7);
  while (y < ey || (y === ey && m <= em)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    if (++m > 12) { m = 1; y++; }
  }
  return out;
}
const sum = (a, f) => a.reduce((s, x) => s + (f ? f(x) : x), 0);

/* ============================================================
   1. Concentration & diversification
   ============================================================ */
/**
 * A heuristic 0–100 score. Not gospel — it encodes widely used rules of thumb
 * (no single category dominating, a handful of funds rather than dozens, no one
 * AMC holding everything) so the number moves when you actually act on them.
 */
function concentration(holdings, clsOf, fundKeyOf, opt) {
  const o = Object.assign({ idealMin: 6, idealMax: 12, countBad: 25,
    catIdeal: 25, catBad: 50, amcIdeal: 20, amcBad: 50, top3Ideal: 40, top3Bad: 75 }, opt || {});
  const total = sum(holdings, h => h.market);
  if (!total || !holdings.length) return null;

  const w = holdings.map(h => h.market / total).sort((a, b) => b - a);
  const top3 = sum(w.slice(0, 3)) * 100;
  const hhiRaw = sum(w, x => x * x);
  const hhi = Math.round(hhiRaw * 10000);
  const effectiveFunds = 1 / hhiRaw;

  const group = (fn) => {
    const m = new Map();
    holdings.forEach(h => { const k = fn(h) || 'Other'; m.set(k, (m.get(k) || 0) + h.market); });
    return [...m.entries()].map(([label, v]) => ({ label, pct: (v / total) * 100, value: v }))
      .sort((a, b) => b.pct - a.pct);
  };
  const cats = group(h => clsOf(h).category);
  const amcs = group(h => clsOf(h).amc);
  const caps = group(h => clsOf(h).cap || clsOf(h).assetClass);

  // same scheme held under two plans or two folios
  const keys = new Map();
  holdings.forEach(h => {
    const k = (fundKeyOf ? fundKeyOf(h.scheme) : h.scheme).toLowerCase();
    keys.set(k, (keys.get(k) || 0) + 1);
  });
  const duplicates = [...keys.values()].filter(n => n > 1).length;

  const clamp = v => Math.max(0, Math.min(100, v));
  /** 100 at `ideal` or better, 0 at `bad`, straight line between. */
  const ramp = (actual, ideal, bad) => clamp(((bad - actual) / (bad - ideal)) * 100);

  const parts = [
    { key: 'top3', label: 'Top 3 funds', detail: `${top3.toFixed(0)}% of the portfolio`,
      score: ramp(top3, o.top3Ideal, o.top3Bad), weight: 0.22,
      note: `Under ${o.top3Ideal}% is comfortable; past ${o.top3Bad}% three funds are the portfolio.` },
    { key: 'category', label: 'Largest category', detail: `${cats[0].label} at ${cats[0].pct.toFixed(0)}%`,
      score: ramp(cats[0].pct, o.catIdeal, o.catBad), weight: 0.26,
      note: `Funds in one category own broadly the same stocks, so this is one bet rather than diversification.` },
    { key: 'amc', label: 'Largest fund house', detail: `${amcs[0].label} at ${amcs[0].pct.toFixed(0)}%`,
      score: ramp(amcs[0].pct, o.amcIdeal, o.amcBad), weight: 0.16,
      note: `One AMC dominating adds process and key-person risk on top of market risk.` },
    { key: 'count', label: 'Number of funds', detail: `${holdings.length} funds`,
      score: holdings.length < o.idealMin ? ramp(o.idealMin - holdings.length, 0, o.idealMin)
           : ramp(holdings.length, o.idealMax, o.countBad),
      weight: 0.20,
      note: `${o.idealMin}\u2013${o.idealMax} is the usual sweet spot. Past that you own the market at active prices.` },
    { key: 'dupes', label: 'Duplicate schemes', detail: duplicates ? `${duplicates} held twice` : 'none',
      score: ramp(duplicates, 0, 4), weight: 0.16,
      note: `The same fund in two plans or folios is pure tracking overhead.` },
  ];

  const score = Math.round(sum(parts, p => p.score * p.weight));
  const grade = score >= 80 ? 'A' : score >= 65 ? 'B' : score >= 50 ? 'C' : 'D';
  const status = score >= 80 ? 'good' : score >= 65 ? 'warning' : score >= 50 ? 'serious' : 'critical';

  return { score, grade, status, parts, top3, hhi, effectiveFunds, duplicates, cats, amcs, caps, total };
}

/* ============================================================
   2. Reconstructed value history
   ============================================================ */
/**
 * A detailed CAS carries a NAV with every transaction, and the exact unit balance
 * after it. That is enough to rebuild the portfolio's value month by month —
 * carrying the last observed NAV forward between transactions — rather than
 * plotting one dot per statement upload.
 */
function valueSeries(holdings, asOn) {
  const withTx = holdings.filter(h => h.txns && h.txns.length);
  if (!withTx.length) return null;

  const first = withTx.map(h => h.txns[0].date).sort()[0];
  const end = asOn || new Date().toISOString().slice(0, 10);
  if (!first || first > end) return null;
  const months = monthsRange(monthKey(first), monthKey(end));
  if (months.length < 2) return null;

  // per fund: NAV observations and the running unit balance
  const series = withTx.map(h => {
    const navs = h.txns.filter(t => t.price > 0).map(t => ({ date: t.date, nav: t.price }));
    if (h.navDate && h.nav) navs.push({ date: h.navDate, nav: h.nav });
    navs.sort((a, b) => a.date.localeCompare(b.date));
    const bal = [];
    let u = h.openingUnits || 0;
    h.txns.forEach(t => { u += t.units; bal.push({ date: t.date, units: t.balance || u }); });
    return { h, navs, bal, opening: h.openingUnits || 0 };
  });

  const atOrBefore = (arr, date, field) => {
    let v = null;
    for (const x of arr) { if (x.date <= date) v = x[field]; else break; }
    return v;
  };

  const out = months.map(ym => {
    const d = ym === monthKey(end) ? end : monthEnd(ym);
    let value = 0, known = 0;
    series.forEach(s => {
      const units = atOrBefore(s.bal, d, 'units');
      const u = units === null ? s.opening : units;
      if (u <= 0) return;
      const nav = atOrBefore(s.navs, d, 'nav') || (s.navs[0] ? s.navs[0].nav : 0);
      if (!nav) return;
      value += u * nav; known++;
    });
    return { date: d, month: ym, value, funds: known };
  });
  // NAVs are carried forward between transactions, so the reconstructed tail drifts.
  // The current value is known exactly — pin the last point to it.
  const trueNow = sum(withTx, h => h.market);
  if (out.length && trueNow > 0) out[out.length - 1].value = trueNow;

  return { value: out, invested: investedSeries(withTx, months, end), months, end };
}

/** Cumulative net cash you have put in, at each month end.
 *  Sign convention here is "money in is positive" — the opposite of the XIRR
 *  flows on a holding, which is what twrIndex expects for contributions. */
function investedSeries(holdings, months, end) {
  const flows = [];
  holdings.forEach(h => (h.txns || []).forEach(t => { if (t.units) flows.push({ date: t.date, amount: t.amount }); }));
  flows.sort((a, b) => a.date.localeCompare(b.date));
  let i = 0, cum = 0;
  return months.map(ym => {
    const d = ym === months[months.length - 1] ? end : monthEnd(ym);
    while (i < flows.length && flows[i].date <= d) { cum += flows[i].amount; i++; }
    return { date: d, value: cum };
  });
}

/**
 * A NAV-like index for the whole portfolio: Modified Dietz per month, chained.
 * This is the only honest basis for drawdown — raw portfolio value falls when you
 * redeem money, which is not a loss. It also yields a time-weighted return, which
 * answers "how did the funds do", where XIRR answers "how did I do".
 */
function twrIndex(valuePoints, investedPoints) {
  if (!valuePoints || valuePoints.length < 3) return null;
  const idx = [{ date: valuePoints[0].date, value: 100 }];
  let level = 100;
  for (let i = 1; i < valuePoints.length; i++) {
    const v0 = valuePoints[i - 1].value, v1 = valuePoints[i].value;
    const flow = (investedPoints[i].value - investedPoints[i - 1].value);   // net cash in
    const denom = v0 + flow / 2;
    const r = denom > 0 ? (v1 - v0 - flow) / denom : 0;
    level *= (1 + Math.max(-0.95, Math.min(r, 5)));
    idx.push({ date: valuePoints[i].date, value: level });
  }
  const years = (new Date(idx[idx.length - 1].date) - new Date(idx[0].date)) / (365.25 * 86400000);
  const total = idx[idx.length - 1].value / 100 - 1;
  return { series: idx, totalPct: total * 100, annualPct: years > 0.3 ? (Math.pow(1 + total, 1 / years) - 1) * 100 : null, years };
}

/** Peak-to-trough on an index series (never on raw value — see twrIndex). */
function drawdown(points) {
  if (!points || points.length < 3) return null;
  let peak = -Infinity, peakDate = '', worst = 0, worstFrom = '', worstTo = '';
  points.forEach(p => {
    if (p.value > peak) { peak = p.value; peakDate = p.date; }
    const dd = peak > 0 ? (p.value - peak) / peak : 0;
    if (dd < worst) { worst = dd; worstFrom = peakDate; worstTo = p.date; }
  });
  const last = points[points.length - 1];
  return { maxPct: worst * 100, fromDate: worstFrom, toDate: worstTo, peak, peakDate,
           currentPct: peak > 0 ? ((last.value - peak) / peak) * 100 : 0 };
}

/* ============================================================
   3. Cash flow & SIP behaviour
   ============================================================ */
function cashflow(holdings, asOn) {
  const rows = [];
  holdings.forEach(h => (h.txns || []).forEach(t => {
    if (!t.units) return;
    rows.push({ month: monthKey(t.date), amount: -t.amount, kind: t.kind, desc: t.desc, fund: h.scheme, date: t.date });
  }));
  if (!rows.length) return null;

  const first = rows.map(r => r.date).sort()[0];
  const end = asOn || new Date().toISOString().slice(0, 10);
  const months = monthsRange(monthKey(first), monthKey(end));

  const byMonth = new Map(months.map(m => [m, { month: m, invested: 0, redeemed: 0, net: 0 }]));
  rows.forEach(r => {
    const b = byMonth.get(r.month); if (!b) return;
    if (r.amount < 0) b.invested += -r.amount; else b.redeemed += r.amount;
    b.net = b.invested - b.redeemed;
  });
  const series = [...byMonth.values()];

  const active = series.filter(m => m.invested > 0);
  const avgMonthly = active.length ? sum(active, m => m.invested) / active.length : 0;
  const totalIn = sum(series, m => m.invested);
  const totalOut = sum(series, m => m.redeemed);

  return { series, months, avgMonthly, totalIn, totalOut, net: totalIn - totalOut, activeMonths: active.length, invested: investedSeries(holdings, months, end) };
}

/** SIP registration, consistency and failed debits, inferred from descriptions. */
function sipHealth(holdings, asOn) {
  const end = asOn || new Date().toISOString().slice(0, 10);
  const out = [];
  holdings.forEach(h => {
    const sips = (h.txns || []).filter(t => t.units > 0 && /systematic|sip|instal/i.test(t.desc));
    if (sips.length < 3) return;
    const failed = (h.txns || []).filter(t => t.kind === 'reversal' || /insufficient|dishonou?r|rejected|cancell?ed/i.test(t.desc));
    const first = sips[0].date, last = sips[sips.length - 1].date;
    const span = monthsRange(monthKey(first), monthKey(last)).length;
    const hit = new Set(sips.map(t => monthKey(t.date))).size;
    const missed = Math.max(0, span - hit);
    const amounts = sips.map(t => Math.abs(t.amount));
    const typical = amounts.sort((a, b) => a - b)[Math.floor(amounts.length / 2)];
    const monthsSinceLast = monthsRange(monthKey(last), monthKey(end)).length - 1;
    out.push({
      scheme: h.scheme, id: h.id, count: sips.length, first, last, typical,
      span, missed, failed: failed.length,
      consistency: span ? (hit / span) * 100 : 100,
      stopped: monthsSinceLast >= 2,
      monthsSinceLast,
    });
  });
  out.sort((a, b) => b.typical - a.typical);
  const running = out.filter(s => !s.stopped);
  out.summary = {
    total: out.length,
    running: running.length,
    stopped: out.length - running.length,
    monthlyCommitted: sum(running, s => s.typical),
    failed: sum(out, s => s.failed),
  };
  return out;
}

/* ============================================================
   4. Performance attribution
   ============================================================ */
/**
 * Where the portfolio's money actually came from. Contribution is realised plus
 * unrealised gain in rupees; the return figure is XIRR where transactions exist.
 */
function attribution(holdings, sales, xirrOf) {
  const totalMkt = sum(holdings, h => h.market) || 1;
  const totalInv = sum(holdings, h => h.invested) || 1;
  const realisedBy = new Map();
  (sales || []).forEach(s => {
    if (s.gain == null) return;
    realisedBy.set(s.holdingId, (realisedBy.get(s.holdingId) || 0) + s.gain);
  });

  const rows = holdings.map(h => {
    const unreal = h.market - h.invested;
    const real = realisedBy.get(h.id) || 0;
    return {
      id: h.id, scheme: h.scheme,
      weight: (h.market / totalMkt) * 100,
      invested: h.invested, market: h.market,
      unrealised: unreal, realised: real, total: unreal + real,
      pct: h.invested ? (unreal / h.invested) * 100 : 0,
      xirr: xirrOf ? xirrOf(h) : null,
    };
  });
  const totalGain = sum(rows, r => r.total);
  rows.forEach(r => { r.share = totalGain ? (r.total / totalGain) * 100 : 0; });
  rows.sort((a, b) => b.total - a.total);

  const winners = rows.filter(r => r.total > 0);
  const losers = rows.filter(r => r.total < 0);
  return {
    rows, totalGain,
    winners, losers,
    // how much of all the gains came from the best few
    topShare: totalGain > 0 ? (sum(winners.slice(0, 3), r => r.total) / totalGain) * 100 : 0,
    dragged: sum(losers, r => r.total),
    totalInv, totalMkt,
  };
}

/* ============================================================
   5. Exit planning for funds marked "to sell"
   ============================================================ */
/**
 * For each flagged fund: what selling it today actually costs, which FIFO lots
 * go, and what waiting would save. `taxFn` is finance.js's taxOnRedemption,
 * `lotsOf` returns remaining lots oldest-first.
 */
function exitCost(h, clsOf, lotsOf, taxFn, opt) {
  const c = clsOf(h);
  const o = Object.assign({ slabRate: 0.30, exemptionUsed: 0, today: new Date().toISOString().slice(0, 10) }, opt || {});
  const lots = lotsOf(h) || [];
  const nav = h.nav || (h.units ? h.market / h.units : 0);

  let gain = 0, taxable = 0, tax = 0, exUsed = 0;
  let stcgUnits = 0, ltcgUnits = 0, stcgGain = 0, ltcgGain = 0;
  let used = o.exemptionUsed;
  let soonUnits = 0, soonGain = 0, soonMonths = null;   // units close to turning long-term
  const slices = [];

  if (lots.length) {
    lots.forEach(l => {
      const proceeds = l.units * nav;
      const t = taxFn({ taxBucket: c.taxBucket, purchaseDate: l.date, saleDate: o.today,
        proceeds, cost: l.units * l.cpu, slabRate: o.slabRate, ltcgExemptionUsedThisFY: used });
      gain += t.gain; taxable += t.taxable || 0; tax += t.tax || 0;
      used += t.exemptionUsed || 0; exUsed += t.exemptionUsed || 0;
      if (/LTCG/.test(t.term)) { ltcgUnits += l.units; ltcgGain += t.gain; }
      else { stcgUnits += l.units; stcgGain += t.gain;
        if (t.monthsToLongTerm != null && t.monthsToLongTerm > 0) {
          soonUnits += l.units; soonGain += t.gain;
          soonMonths = soonMonths === null ? t.monthsToLongTerm : Math.max(soonMonths, t.monthsToLongTerm);
        }
      }
      slices.push({ date: l.date, units: l.units, cost: l.units * l.cpu, proceeds, term: t.term, tax: t.tax || 0, monthsToLT: t.monthsToLongTerm });
    });
  } else if (h.purchaseDate) {
    const t = taxFn({ taxBucket: c.taxBucket, purchaseDate: h.purchaseDate, saleDate: o.today,
      proceeds: h.market, cost: h.invested, slabRate: o.slabRate, ltcgExemptionUsedThisFY: used });
    gain = t.gain; taxable = t.taxable || 0; tax = t.tax || 0; exUsed = t.exemptionUsed || 0;
    if (/LTCG/.test(t.term)) { ltcgUnits = h.units; ltcgGain = t.gain; }
    else { stcgUnits = h.units; stcgGain = t.gain; soonMonths = t.monthsToLongTerm; soonUnits = h.units; soonGain = t.gain; }
  } else {
    return { unknown: true, scheme: h.scheme, id: h.id, market: h.market, invested: h.invested };
  }

  // savings from waiting for the short-term units to season
  let waitSaving = 0;
  if (soonUnits > 0 && soonGain > 0) {
    const nowRate = c.taxBucket === 'equity' ? 0.20 : o.slabRate;
    const laterRate = 0.125;
    waitSaving = Math.max(0, soonGain * (nowRate - laterRate) * 1.04);
  }

  // lock-in still running?
  let lockUntil = '';
  if (c.lockInDays && h.purchaseDate) {
    const d = new Date(new Date(h.purchaseDate).getTime() + c.lockInDays * 86400000).toISOString().slice(0, 10);
    if (d > o.today) lockUntil = d;
  }

  return {
    id: h.id, scheme: h.scheme, category: c.category, plan: c.plan, taxBucket: c.taxBucket,
    units: h.units, nav, market: h.market, invested: h.invested,
    gain, taxable, tax, exemptionUsed: exUsed, net: h.market - tax,
    stcgUnits, ltcgUnits, stcgGain, ltcgGain,
    soonUnits, soonGain, soonMonths, waitSaving,
    lockUntil, slices, note: h.sellNote || '',
  };
}

/**
 * Stage the exits across financial years so the ₹1.25 L equity LTCG exemption
 * gets used twice instead of once. Greedy: fill this year's headroom with the
 * cheapest gains first, defer the rest.
 */
function stageExits(costs, opt) {
  const o = Object.assign({ exemptionLimit: 125000, exemptionUsed: 0 }, opt || {});
  const room = Math.max(0, o.exemptionLimit - o.exemptionUsed);

  const eligible = costs.filter(c => !c.unknown && !c.lockUntil);
  const now = [], later = [], blocked = costs.filter(c => c.lockUntil);

  // long-term equity gains are what the exemption applies to — spend it there first
  const ltFirst = eligible.filter(c => c.taxBucket === 'equity' && c.ltcgGain > 0)
    .sort((a, b) => a.ltcgGain - b.ltcgGain);
  let spent = 0;
  ltFirst.forEach(c => {
    if (spent + c.ltcgGain <= room) { now.push(c); spent += c.ltcgGain; }
    else later.push(c);
  });
  // anything with no gain, a loss, or non-equity: no exemption benefit in waiting
  eligible.filter(c => !ltFirst.includes(c)).forEach(c => {
    // but short-term units close to seasoning are worth deferring
    if (c.soonMonths && c.waitSaving > 500) later.push(c); else now.push(c);
  });

  const totalTaxNow = sum(costs.filter(c => !c.unknown), c => c.tax);
  const stagedTax = sum(now, c => c.tax);
  const deferredTax = sum(later, c => Math.max(0, c.tax - c.waitSaving));
  return {
    room, spent, now, later, blocked,
    totalTaxNow,
    stagedTax, deferredTax,
    saving: Math.max(0, totalTaxNow - (stagedTax + deferredTax)),
    proceedsNow: sum(now, c => c.market),
    proceedsLater: sum(later, c => c.market),
  };
}

/* ============================================================
   6. Switch candidates — from the portfolio you already own
   ============================================================ */
/**
 * No external fund database, so nothing is invented. Candidates come from two
 * places only: mechanical facts (a Regular plan has a Direct twin; a duplicate
 * scheme can be consolidated) and funds you already hold in the same category
 * with a better measured return.
 */
function switchCandidates(target, holdings, clsOf, xirrOf, fundKeyOf) {
  const tc = clsOf(target);
  const out = [];

  // 1. the same fund's Direct plan, when you're in Regular
  if (tc.plan === 'Regular') {
    const twin = holdings.find(h => h.id !== target.id && fundKeyOf(h.scheme) === fundKeyOf(target.scheme) && clsOf(h).plan === 'Direct');
    out.push({
      kind: 'direct-twin', rank: 0,
      label: twin ? twin.scheme : target.scheme.replace(/regular/ig, 'Direct'),
      holding: twin || null,
      why: twin
        ? 'You already hold the Direct plan of this exact fund. Same portfolio, same manager, no commission — consolidating is the lowest-risk switch there is.'
        : 'The Direct plan of this same fund holds an identical portfolio with no distributor commission. It is the one switch that changes nothing except cost.',
      confidence: 'certain',
    });
  }

  // 2. duplicate holding — fold it in
  const dupe = holdings.find(h => h.id !== target.id && fundKeyOf(h.scheme) === fundKeyOf(target.scheme));
  if (dupe && tc.plan !== 'Regular') {
    out.push({
      kind: 'consolidate', rank: 1,
      label: dupe.scheme, holding: dupe,
      why: `You hold this same scheme in another folio (${dupe.folio || 'no folio'}). Consolidating removes duplicate tracking and makes redemption and tax reporting simpler.`,
      confidence: 'certain',
    });
  }

  // 3. funds you already own in the same category that are actually doing better.
  //    Suggesting a switch into something performing worse would be actively harmful,
  //    so peers must clear the fund being exited.
  const monthsHeld = h => {
    const d = h.purchaseDate; if (!d) return null;
    const ms = Date.parse(new Date().toISOString().slice(0, 10)) - Date.parse(d);
    return ms / (30.44 * 86400000);
  };
  const tgtPct = target.invested ? (target.market - target.invested) / target.invested : 0;
  const tgtXirr = xirrOf ? xirrOf(target) : null;

  const seen = new Set(out.map(o => o.holding && o.holding.id).filter(Boolean));
  const peers = holdings
    .filter(h => h.id !== target.id && !seen.has(h.id) && clsOf(h).category === tc.category && h.market > 0)
    .map(h => {
      const m = monthsHeld(h);
      const x = xirrOf ? xirrOf(h) : null;
      return {
        h, months: m,
        // annualising a few months of data produces nonsense — fall back to absolute
        xirr: (m !== null && m >= 12) ? x : null,
        pct: h.invested ? (h.market - h.invested) / h.invested : 0,
        shortHistory: m !== null && m < 12,
      };
    })
    .filter(p => (p.xirr !== null && tgtXirr !== null) ? p.xirr > tgtXirr : p.pct > tgtPct)
    .sort((a, b) => (b.xirr ?? b.pct) - (a.xirr ?? a.pct));

  peers.slice(0, 3).forEach((p, i) => {
    const pc = clsOf(p.h);
    const perf = p.xirr !== null
      ? `Its XIRR is ${(p.xirr * 100).toFixed(1)}%${tgtXirr !== null ? ` against ${(tgtXirr * 100).toFixed(1)}% on the one you are leaving` : ''}.`
      : `It is up ${(p.pct * 100).toFixed(1)}% against ${(tgtPct * 100).toFixed(1)}% on the one you are leaving${p.shortHistory ? ', though over less than a year — too short to annualise or to judge a manager on' : ''}.`;
    out.push({
      kind: 'peer', rank: 2 + i,
      label: p.h.scheme, holding: p.h,
      why: `Same category (${tc.category}) and already in your portfolio, so switching adds nothing new to track. ${perf}`
        + (pc.plan === 'Direct' ? ' Direct plan.' : ' Note this is a Regular plan.'),
      confidence: p.xirr !== null ? 'measured' : 'weak',
      xirr: p.xirr,
    });
  });

  // 4. nothing to suggest — say so plainly rather than inventing one
  if (!out.length) {
    out.push({
      kind: 'none', rank: 9, label: 'No candidate in your own portfolio',
      why: `Nothing else you own in ${tc.category} is doing better. This app has no external fund database and will not invent a recommendation — compare shortlisted funds on Value Research or Morningstar, check the Direct-plan expense ratio, and add the winner from the Holdings tab once you have switched.`,
      confidence: 'none',
    });
  }
  return out.sort((a, b) => a.rank - b.rank);
}

if (typeof module !== 'undefined')
  module.exports = { concentration, valueSeries, investedSeries, twrIndex, drawdown, cashflow, sipHealth,
                     attribution, exitCost, stageExits, switchCandidates, monthsRange, monthKey, monthEnd };
