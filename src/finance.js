/* ============================================================
   Finance engine — XIRR, CAGR, capital-gains tax, expense drag.
   Tax rules as per Finance Act 2024 (effective 23-Jul-2024) and
   s.50AA. All rates live in TAX_RULES and are editable in Settings.
   ============================================================ */

const TAX_RULES = {
  equity: {                       // >65% domestic equity
    label: 'Equity-oriented',
    ltHoldingMonths: 12,
    stcgRate: 0.20,               // s.111A
    ltcgRate: 0.125,              // s.112A
    ltcgExemptPerFY: 125000,      // aggregate across all equity LTCG
    stcgAtSlab: false,
  },
  hybrid: {                       // 35–65% equity (incl. most FoFs, multi-asset)
    label: 'Hybrid / FoF (35–65% equity)',
    ltHoldingMonths: 24,
    stcgRate: null,               // slab
    ltcgRate: 0.125,              // s.112
    ltcgExemptPerFY: 0,
    stcgAtSlab: true,
  },
  debt: {                         // ≤35% equity — Specified Mutual Fund, s.50AA
    label: 'Debt / Specified MF (≤35% equity)',
    ltHoldingMonths: null,        // no long-term treatment for units bought on/after 01-Apr-2023
    stcgRate: null,
    ltcgRate: null,
    ltcgExemptPerFY: 0,
    stcgAtSlab: true,
    grandfatherDate: '2023-04-01',// bought before this -> 24m holding, 12.5% LTCG
    grandfatheredLtMonths: 24,
    grandfatheredLtcgRate: 0.125,
  },
};

const CESS = 0.04;                // health & education cess on tax

function monthsBetween(a, b) {
  const d1 = new Date(a), d2 = new Date(b);
  if (isNaN(d1) || isNaN(d2)) return null;
  let m = (d2.getFullYear() - d1.getFullYear()) * 12 + (d2.getMonth() - d1.getMonth());
  if (d2.getDate() < d1.getDate()) m -= 1;
  return m;
}

function daysBetween(a, b) {
  const d1 = new Date(a), d2 = new Date(b);
  if (isNaN(d1) || isNaN(d2)) return null;
  return Math.round((d2 - d1) / 86400000);
}

/** Indian FY label for a date: 2026-05-10 -> 'FY 2026-27' */
function fyOf(dateStr) {
  const d = new Date(dateStr);
  if (isNaN(d)) return '';
  const y = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
  return `FY ${y}-${String((y + 1) % 100).padStart(2, '0')}`;
}

/**
 * Classify & tax one redemption.
 * @param {object} o {taxBucket, purchaseDate, saleDate, proceeds, cost, slabRate, ltcgExemptionUsedThisFY}
 */
function taxOnRedemption(o) {
  const rule = TAX_RULES[o.taxBucket] || TAX_RULES.equity;
  const gain = (o.proceeds || 0) - (o.cost || 0);
  const slab = o.slabRate ?? 0.30;
  const held = o.purchaseDate && o.saleDate ? monthsBetween(o.purchaseDate, o.saleDate) : null;

  let term = 'Unknown', rate = null, atSlab = false, taxable = gain, exemptionUsed = 0, note = '';

  if (held === null) {
    return { gain, term, taxable: null, tax: null, rate: null, note: 'Add a purchase date to compute holding period and tax.', exemptionUsed: 0, heldMonths: null };
  }

  if (o.taxBucket === 'debt') {
    const beforeCutoff = o.purchaseDate < rule.grandfatherDate;
    if (beforeCutoff && held >= rule.grandfatheredLtMonths) {
      term = 'LTCG'; rate = rule.grandfatheredLtcgRate;
      note = 'Units bought before 01-Apr-2023 — grandfathered: 12.5% without indexation.';
    } else {
      term = 'STCG (deemed)'; atSlab = true; rate = slab;
      note = 'Specified Mutual Fund u/s 50AA — always taxed at slab, no long-term benefit.';
    }
  } else {
    const isLT = held >= rule.ltHoldingMonths;
    if (isLT) {
      term = 'LTCG'; rate = rule.ltcgRate;
      if (rule.ltcgExemptPerFY > 0 && gain > 0) {
        const room = Math.max(0, rule.ltcgExemptPerFY - (o.ltcgExemptionUsedThisFY || 0));
        exemptionUsed = Math.min(room, gain);
        taxable = gain - exemptionUsed;
        note = exemptionUsed > 0
          ? `₹${Math.round(exemptionUsed).toLocaleString('en-IN')} of the ₹1,25,000 equity LTCG exemption applied.`
          : 'The ₹1,25,000 equity LTCG exemption is already fully used this FY.';
      }
    } else {
      term = 'STCG';
      if (rule.stcgAtSlab) { atSlab = true; rate = slab; note = 'Hybrid/FoF STCG is taxed at your slab rate.'; }
      else { rate = rule.stcgRate; }
    }
  }

  if (taxable < 0) taxable = 0;
  const baseTax = taxable * rate;
  const tax = baseTax * (1 + CESS);
  return {
    gain, term, taxable, tax, rate, atSlab, note, exemptionUsed,
    heldMonths: held,
    monthsToLongTerm: rule.ltHoldingMonths ? Math.max(0, rule.ltHoldingMonths - held) : null,
  };
}

/* ---------- XIRR (Newton with bisection fallback) ---------- */
function xnpv(rate, flows) {
  const t0 = new Date(flows[0].date).getTime();
  return flows.reduce((s, f) =>
    s + f.amount / Math.pow(1 + rate, (new Date(f.date).getTime() - t0) / (365 * 86400000)), 0);
}

function xirr(flows) {
  const f = flows.filter(x => x.date && isFinite(x.amount) && x.amount !== 0)
                 .sort((a, b) => new Date(a.date) - new Date(b.date));
  if (f.length < 2) return null;
  if (!(f.some(x => x.amount > 0) && f.some(x => x.amount < 0))) return null;
  let r = 0.1;
  for (let i = 0; i < 100; i++) {
    const v = xnpv(r, f);
    const d = (xnpv(r + 1e-6, f) - v) / 1e-6;
    if (!isFinite(d) || Math.abs(d) < 1e-12) break;
    const nr = r - v / d;
    if (!isFinite(nr)) break;
    if (Math.abs(nr - r) < 1e-9) { r = nr; break; }
    r = Math.max(-0.9999, Math.min(nr, 1e4));
  }
  if (Math.abs(xnpv(r, f)) < 1) return r;
  let lo = -0.9999, hi = 100;
  if (xnpv(lo, f) * xnpv(hi, f) > 0) return null;
  for (let i = 0; i < 300; i++) {
    const mid = (lo + hi) / 2;
    if (xnpv(lo, f) * xnpv(mid, f) <= 0) hi = mid; else lo = mid;
  }
  return (lo + hi) / 2;
}

function cagr(invested, current, fromDate, toDate) {
  const d = daysBetween(fromDate, toDate);
  if (!d || d <= 0 || !invested || invested <= 0) return null;
  const yrs = d / 365.25;
  if (yrs < 0.08) return null;
  return Math.pow(current / invested, 1 / yrs) - 1;
}

/** Estimated annual cost of holding a Regular plan instead of its Direct twin. */
const TER_GAP = {           // Regular minus Direct, typical, % p.a.
  'Equity':        1.05,
  'Hybrid':        0.90,
  'Debt':          0.55,
  'Commodity':     0.35,
  'International': 0.60,
};
const TER_GAP_INDEX = 0.55;

function regularDrag(h, cls, years = 10, assumedReturn = 0.12) {
  if (cls.plan !== 'Regular') return null;
  const isIndex = /Index|ETF/i.test(cls.category);
  const gapPct = isIndex ? TER_GAP_INDEX : (TER_GAP[cls.assetClass] ?? 0.90);
  const gap = gapPct / 100;
  const annual = h.market * gap;
  // future value gap if left untouched for `years`
  const fvDirect = h.market * Math.pow(1 + assumedReturn, years);
  const fvRegular = h.market * Math.pow(1 + assumedReturn - gap, years);
  return { gapPct, annual, tenYearCost: fvDirect - fvRegular, fvDirect, fvRegular };
}

if (typeof module !== 'undefined')
  module.exports = { TAX_RULES, CESS, taxOnRedemption, xirr, xnpv, cagr, monthsBetween, daysBetween, fyOf, regularDrag, TER_GAP };
