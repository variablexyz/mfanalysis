/* ============================================================
   Wealth projection.

   This is arithmetic, not a forecast. Compounding is deterministic; markets are
   not. Everything here is driven by assumptions the user can see and change, and
   the output is always a band rather than a single confident line.
   ============================================================ */

/** Long-run nominal return assumptions by asset class, % p.a. Editable in Settings. */
const RETURN_ASSUMPTIONS = {
  Equity: 11.0,
  Hybrid: 9.0,
  Debt: 6.5,
  Commodity: 8.0,
  International: 9.0,
};
const SPREAD_PP = 3.0;          // conservative / optimistic offset, percentage points
const DEFAULT_INFLATION = 6.0;  // India long-run CPI, roughly

/**
 * Weight the assumptions by what the portfolio actually holds, so the base case
 * comes from the user's own asset mix rather than a number picked out of the air.
 */
function expectedReturn(holdings, clsOf, assumptions) {
  const A = Object.assign({}, RETURN_ASSUMPTIONS, assumptions || {});
  const total = holdings.reduce((a, h) => a + h.market, 0);
  if (!total) return { pct: A.Equity, mix: [] };
  const byClass = new Map();
  holdings.forEach(h => {
    const k = clsOf(h).assetClass || 'Equity';
    byClass.set(k, (byClass.get(k) || 0) + h.market);
  });
  let pct = 0;
  const mix = [];
  byClass.forEach((v, k) => {
    const w = v / total;
    const r = A[k] !== undefined ? A[k] : A.Equity;
    pct += w * r;
    mix.push({ assetClass: k, weight: w * 100, assumed: r, value: v });
  });
  mix.sort((a, b) => b.weight - a.weight);
  return { pct, mix };
}

/**
 * Grow a corpus month by month.
 * @param {object} o
 *   start      current corpus
 *   monthly    SIP amount in month 1
 *   stepUpPct  annual increase applied to the SIP, %
 *   returnPct  nominal annual return, %
 *   years      horizon
 *   inflationPct  for the today's-money figure
 * @returns {{points:[{year,invested,nominal,real}], final:object}}
 */
function project(o) {
  const years = Math.max(1, Math.round(o.years || 10));
  const r = (o.returnPct || 0) / 100 / 12;
  const stepUp = (o.stepUpPct || 0) / 100;
  const infl = (o.inflationPct === undefined ? DEFAULT_INFLATION : o.inflationPct) / 100;

  let corpus = o.start || 0;
  let sip = o.monthly || 0;
  let invested = o.start || 0;
  const points = [{ year: 0, invested, nominal: corpus, real: corpus }];

  for (let y = 1; y <= years; y++) {
    for (let m = 0; m < 12; m++) {
      corpus = corpus * (1 + r) + sip;   // contribution at month end
      invested += sip;
    }
    sip *= (1 + stepUp);
    points.push({
      year: y,
      invested,
      nominal: corpus,
      real: corpus / Math.pow(1 + infl, y),
    });
  }
  const last = points[points.length - 1];
  return {
    points,
    final: {
      invested: last.invested,
      nominal: last.nominal,
      real: last.real,
      growth: last.nominal - last.invested,
      multiple: last.invested ? last.nominal / last.invested : 0,
      monthlyAtEnd: sip / (1 + stepUp),
    },
  };
}

/** Base case plus a conservative and an optimistic band. */
function projectScenarios(o) {
  const base = o.returnPct;
  const spread = o.spreadPP === undefined ? SPREAD_PP : o.spreadPP;
  const mk = pct => project(Object.assign({}, o, { returnPct: pct }));
  return {
    conservative: mk(Math.max(0, base - spread)),
    base: mk(base),
    optimistic: mk(base + spread),
    rates: { conservative: Math.max(0, base - spread), base, optimistic: base + spread },
    inflationPct: o.inflationPct === undefined ? DEFAULT_INFLATION : o.inflationPct,
  };
}

/**
 * What the user is currently contributing every month, from live SIPs.
 * Falls back to their average investing month when no SIP is detected.
 */
function currentMonthly(sips, cashflow) {
  if (sips && sips.summary && sips.summary.monthlyCommitted > 0) {
    return { amount: sips.summary.monthlyCommitted, source: `${sips.summary.running} running SIP${sips.summary.running === 1 ? '' : 's'}` };
  }
  if (cashflow && cashflow.avgMonthly > 0) {
    // recent behaviour is a better guide than a three-year average
    const last12 = cashflow.series.slice(-12).filter(m => m.invested > 0);
    const avg = last12.length ? last12.reduce((a, m) => a + m.invested, 0) / last12.length : cashflow.avgMonthly;
    return { amount: Math.round(avg), source: 'average of the last 12 months you invested' };
  }
  return { amount: 0, source: 'no contributions detected' };
}

/** Years needed to reach a target corpus at the base rate. Null if never. */
function yearsToTarget(o, target) {
  if (!target || target <= (o.start || 0)) return 0;
  for (let y = 1; y <= 60; y++) {
    const p = project(Object.assign({}, o, { years: y }));
    if (p.final.nominal >= target) return y;
  }
  return null;
}

if (typeof module !== 'undefined')
  module.exports = { RETURN_ASSUMPTIONS, SPREAD_PP, DEFAULT_INFLATION,
                     expectedReturn, project, projectScenarios, currentMonthly, yearsToTarget };
