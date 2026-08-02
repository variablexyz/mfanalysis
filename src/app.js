/* ============================================================
   MF Tracker — application
   ============================================================ */

const LS_KEY = 'mftracker.v3';
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const today = () => new Date().toISOString().slice(0, 10);

const DEFAULTS = {
  version: 3,
  meta: {},
  holdings: [],
  sales: [],
  pool: [],
  deployments: [],
  snapshots: [],
  settings: {
    slabRate: 0.30,
    assumedReturn: 0.12,
    idleAlertDays: 30,
    concentrationPct: 25,
    smallHoldingRs: 10000,
    maxFundsTarget: 12,
    inflation: 6,
    projYears: 20,
    projStepUp: 10,
    projMonthly: null,      // null = use the detected SIP figure
    projReturn: null,       // null = derive from the asset mix
  },
};

let DB = load();
let TAB = 'dashboard';
let SORT = { key: 'market', dir: -1 };
let FILTER = { q: '', cat: '', plan: '', status: 'held' };
let POOLVIEW = 'cash';        // 'cash' | 'exits'

function load() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return structuredClone(DEFAULTS);
    const d = JSON.parse(raw);
    return Object.assign(structuredClone(DEFAULTS), d, { settings: Object.assign({}, DEFAULTS.settings, d.settings || {}) });
  } catch (e) { return structuredClone(DEFAULTS); }
}
function save() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(DB)); }
  catch (e) { toast('Could not save — storage full or blocked.'); }
  if (typeof cloudQueueSave === 'function') cloudQueueSave();
}

/* ---------------- formatting ---------------- */
const inr = n => (n < 0 ? '-' : '') + '₹' + Math.abs(Math.round(n)).toLocaleString('en-IN');
function inrC(n) {
  const a = Math.abs(n), s = n < 0 ? '-' : '';
  if (a >= 1e7) return s + '₹' + (a / 1e7).toFixed(2) + ' Cr';
  if (a >= 1e5) return s + '₹' + (a / 1e5).toFixed(2) + ' L';
  if (a >= 1e3) return s + '₹' + (a / 1e3).toFixed(1) + 'K';
  return s + '₹' + a.toFixed(0);
}
const pct = (n, d = 2) => (n >= 0 ? '+' : '') + n.toFixed(d) + '%';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dstr = s => s ? new Date(s + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';

/* ---------------- derived ---------------- */
function cls(h) { return Object.assign(classify(h.scheme), h.clsOverride || {}); }
/* A holding created from a reinvestment has value but no units until the next
   statement fills them in — it must still count towards the portfolio. */
function live() { return DB.holdings.filter(h => h.status !== 'sold' && (h.units > 0.0001 || h.market > 0.5)); }
function marked() { return live().filter(h => h.sellIntent); }
function clsPlus(h) { const c = cls(h); c.fundKey = fundKey(h.scheme); return c; }
function lotsFor(h) { return openLots(h); }

function poolBalance() {
  return DB.pool.reduce((s, p) => s + p.amount, 0) - DB.deployments.reduce((s, p) => s + p.amount, 0);
}
function totals(list) {
  const t = { invested: 0, market: 0, n: list.length };
  list.forEach(h => { t.invested += h.invested; t.market += h.market; });
  t.gain = t.market - t.invested;
  t.gainPct = t.invested ? (t.gain / t.invested) * 100 : 0;
  return t;
}
function ltcgUsedInFY(fy, excludeSaleId) {
  return DB.sales.filter(s => s.taxBucket === 'equity' && s.term === 'LTCG' && fyOf(s.saleDate) === fy && s.id !== excludeSaleId)
    .reduce((a, s) => a + (s.exemptionUsed || 0), 0);
}
function hasTxns() { return DB.holdings.some(h => h.txns && h.txns.length); }

function portfolioXIRR() {
  const flows = [];
  let covered = 0;
  const all = live().concat(DB.holdings.filter(h => h.status === 'sold'));
  all.forEach(h => {
    if (h.flows && h.flows.length) {
      // real cash flows straight from the statement — every SIP instalment counted
      h.flows.forEach(f => flows.push(f));
      if (h.status !== 'sold') covered += h.invested;
    } else if (h.purchaseDate && h.invested > 0 && h.status !== 'sold') {
      flows.push({ date: h.purchaseDate, amount: -h.invested });
      covered += h.invested;
    }
  });
  // sales the user recorded by hand (statement-derived ones are already in h.flows)
  DB.sales.forEach(s => { if (s.saleDate && s.src !== 'cas' && s.proceeds) flows.push({ date: s.saleDate, amount: s.proceeds }); });
  const mv = totals(live()).market + poolBalance();
  if (mv > 0) flows.push({ date: DB.meta.asOn || today(), amount: mv });
  if (!covered) return { rate: null, coverage: 0, exact: false };
  return { rate: xirr(flows), coverage: covered / (totals(live()).invested || 1), exact: hasTxns() };
}

/* ---------------- tiny SVG charts ---------------- */
function hbar(rows, opt = {}) {
  // rows: [{label, value, sub}]  single series → no legend needed
  if (!rows.length) return '<p class="muted xs">No data.</p>';
  const max = Math.max(...rows.map(r => Math.abs(r.value)), 1);
  const H = 30, PAD = 6, LW = opt.labelWidth || 160, W = 520, bw = 20;
  const h = rows.length * H + PAD * 2;
  let s = `<svg class="chart" viewBox="0 0 ${W} ${h}" role="img" aria-label="${esc(opt.aria || 'bar chart')}" preserveAspectRatio="xMinYMin meet">`;
  rows.forEach((r, i) => {
    const y = PAD + i * H, w = Math.max(2, (Math.abs(r.value) / max) * (W - LW - 96));
    const col = opt.color || 'var(--series-1)';
    s += `<g class="hit"><title>${esc(r.label)} — ${esc(r.disp || inr(r.value))}${r.sub ? ' · ' + esc(r.sub) : ''}</title>`;
    s += `<text class="lbl" x="0" y="${y + H / 2 + 4}">${esc(trunc(r.label, opt.labelChars || 26))}</text>`;
    s += `<rect class="mark" x="${LW}" y="${y + (H - bw) / 2}" width="${w}" height="${bw}" rx="4" fill="${col}"/>`;
    s += `<rect x="${LW}" y="${y + (H - bw) / 2}" width="${Math.min(4, w)}" height="${bw}" fill="${col}"/>`;
    s += `<text class="val" x="${LW + w + 8}" y="${y + H / 2 + 4}">${esc(r.disp || inrC(r.value))}</text></g>`;
  });
  return s + '</svg>';
}

function divbar(rows, opt = {}) {
  if (!rows.length) return '<p class="muted xs">No data.</p>';
  const max = Math.max(...rows.map(r => Math.abs(r.value)), 1);
  const H = 28, PAD = 6, LW = opt.labelWidth || 190, W = 560, bw = 18;
  const zero = LW + (W - LW - 70) / 2, half = (W - LW - 70) / 2;
  const h = rows.length * H + PAD * 2;
  let s = `<svg class="chart" viewBox="0 0 ${W} ${h}" role="img" aria-label="${esc(opt.aria || 'diverging bar chart')}">`;
  s += `<line class="baseline" x1="${zero}" y1="${PAD}" x2="${zero}" y2="${h - PAD}"/>`;
  rows.forEach((r, i) => {
    const y = PAD + i * H, w = Math.max(2, (Math.abs(r.value) / max) * half * .92);
    const posv = r.value >= 0, col = posv ? 'var(--pos)' : 'var(--neg)';
    const x = posv ? zero : zero - w;
    s += `<g class="hit"><title>${esc(r.label)} — ${esc(r.disp || inr(r.value))}</title>`;
    s += `<text class="lbl" x="0" y="${y + H / 2 + 4}">${esc(trunc(r.label, opt.labelChars || 30))}</text>`;
    s += `<rect class="mark" x="${x}" y="${y + (H - bw) / 2}" width="${w}" height="${bw}" rx="4" fill="${col}"/>`;
    s += `<rect x="${posv ? zero : zero - Math.min(4, w)}" y="${y + (H - bw) / 2}" width="${Math.min(4, w)}" height="${bw}" fill="${col}"/>`;
    s += `<text class="val" x="${posv ? x + w + 7 : x - 7}" y="${y + H / 2 + 4}" text-anchor="${posv ? 'start' : 'end'}">${esc(r.disp || inrC(r.value))}</text></g>`;
  });
  return s + '</svg>';
}

function lineChart(pts, opt = {}) {
  if (pts.length < 2) return '<p class="muted xs">Upload at least two statements to see the trend.</p>';
  const W = 620, H = 210, L = 62, R = 16, T = 14, B = 30;
  const xs = pts.map(p => new Date(p.date).getTime());
  const ys = pts.map(p => p.value);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  let y0 = Math.min(...ys), y1 = Math.max(...ys);
  const padY = (y1 - y0) * .15 || y1 * .1 || 1; y0 = Math.max(0, y0 - padY); y1 = y1 + padY;
  const px = t => L + ((t - x0) / ((x1 - x0) || 1)) * (W - L - R);
  const py = v => T + (1 - (v - y0) / ((y1 - y0) || 1)) * (H - T - B);
  let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opt.aria || 'portfolio value over time')}">`;
  for (let i = 0; i <= 3; i++) {
    const v = y0 + (y1 - y0) * i / 3, y = py(v);
    s += `<line class="gridline" x1="${L}" y1="${y}" x2="${W - R}" y2="${y}"/><text x="${L - 8}" y="${y + 4}" text-anchor="end">${inrC(v)}</text>`;
  }
  const d = pts.map((p, i) => (i ? 'L' : 'M') + px(new Date(p.date).getTime()).toFixed(1) + ' ' + py(p.value).toFixed(1)).join(' ');
  s += `<path d="${d} L${px(x1).toFixed(1)} ${py(y0)} L${px(x0).toFixed(1)} ${py(y0)} Z" fill="var(--series-1)" opacity=".10"/>`;
  s += `<path d="${d}" fill="none" stroke="var(--series-1)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  pts.forEach(p => {
    s += `<g class="hit"><title>${dstr(p.date)} — ${inr(p.value)}</title><circle cx="${px(new Date(p.date).getTime())}" cy="${py(p.value)}" r="4.5" fill="var(--series-1)" stroke="var(--surface-1)" stroke-width="2"/><circle cx="${px(new Date(p.date).getTime())}" cy="${py(p.value)}" r="11" fill="transparent"/></g>`;
  });
  const last = pts[pts.length - 1];
  s += `<text class="val" x="${px(new Date(last.date).getTime()) - 6}" y="${py(last.value) - 12}" text-anchor="end">${inrC(last.value)}</text>`;
  s += `<line class="baseline" x1="${L}" y1="${py(y0)}" x2="${W - R}" y2="${py(y0)}"/>`;
  s += `<text x="${L}" y="${H - 8}">${dstr(pts[0].date)}</text><text x="${W - R}" y="${H - 8}" text-anchor="end">${dstr(last.date)}</text>`;
  return s + '</svg>';
}

/** Two-series line chart — portfolio value against money put in. */
function lineChart2(a, b, opt = {}) {
  if (!a || a.length < 2) return '<p class="muted xs">Not enough history yet.</p>';
  const W = 660, H = 230, L = 66, R = 58, T = 16, B = 30;
  const all = a.concat(b || []);
  const xs = all.map(p => new Date(p.date).getTime());
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  let y0 = Math.min(0, ...all.map(p => p.value)), y1 = Math.max(...all.map(p => p.value));
  y1 += (y1 - y0) * 0.12 || 1;
  const px = t => L + ((t - x0) / ((x1 - x0) || 1)) * (W - L - R);
  const py = v => T + (1 - (v - y0) / ((y1 - y0) || 1)) * (H - T - B);
  const path = pts => pts.map((p, i) => (i ? 'L' : 'M') + px(new Date(p.date).getTime()).toFixed(1) + ' ' + py(p.value).toFixed(1)).join(' ');

  let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opt.aria || 'portfolio value against amount invested')}">`;
  for (let i = 0; i <= 3; i++) {
    const v = y0 + (y1 - y0) * i / 3, y = py(v);
    s += `<line class="gridline" x1="${L}" y1="${y}" x2="${W - R}" y2="${y}"/><text x="${L - 8}" y="${y + 4}" text-anchor="end">${inrC(v)}</text>`;
  }
  if (b && b.length) {
    s += `<path d="${path(b)}" fill="none" stroke="var(--series-2)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  }
  s += `<path d="${path(a)} L${px(x1).toFixed(1)} ${py(y0)} L${px(x0).toFixed(1)} ${py(y0)} Z" fill="var(--series-1)" opacity=".10"/>`;
  s += `<path d="${path(a)}" fill="none" stroke="var(--series-1)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;

  // hover targets over the whole column, so thin lines are still easy to hit
  const step = (W - L - R) / Math.max(1, a.length - 1);
  a.forEach((p, i) => {
    const x = px(new Date(p.date).getTime());
    const inv = b && b[i] ? b[i].value : null;
    s += `<g class="hit"><title>${dstr(p.date)}\nValue ${inr(p.value)}${inv !== null ? '\nInvested ' + inr(inv) : ''}${inv ? '\nGain ' + inr(p.value - inv) : ''}</title>`
      + `<rect x="${x - step / 2}" y="${T}" width="${step}" height="${H - T - B}" fill="transparent"/></g>`;
  });
  [[a, 'var(--series-1)'], [b, 'var(--series-2)']].forEach(([ser, col]) => {
    if (!ser || !ser.length) return;
    const last = ser[ser.length - 1];
    s += `<circle cx="${px(new Date(last.date).getTime())}" cy="${py(last.value)}" r="4.5" fill="${col}" stroke="var(--surface-1)" stroke-width="2"/>`;
    s += `<text class="val" x="${px(new Date(last.date).getTime()) + 9}" y="${py(last.value) + 4}">${inrC(last.value)}</text>`;
  });
  s += `<line class="baseline" x1="${L}" y1="${py(y0)}" x2="${W - R}" y2="${py(y0)}"/>`;
  s += `<text x="${L}" y="${H - 8}">${dstr(a[0].date)}</text><text x="${W - R}" y="${H - 8}" text-anchor="end">${dstr(a[a.length - 1].date)}</text>`;
  s += '</svg>';
  s += `<div class="legend"><span><i style="background:var(--series-1)"></i>${esc(opt.aLabel || 'Portfolio value')}</span><span><i style="background:var(--series-2)"></i>${esc(opt.bLabel || 'Money invested')}</span></div>`;
  return s;
}

/** Monthly columns, diverging above and below a zero line. */
function colChart(rows, opt = {}) {
  if (!rows.length) return '<p class="muted xs">No data.</p>';
  const W = 660, H = 190, L = 60, R = 12, T = 12, B = 26;
  const max = Math.max(...rows.map(r => Math.abs(r.value)), 1);
  const bw = Math.min(24, Math.max(3, (W - L - R) / rows.length - 2));
  const mid = T + (H - T - B) / 2;
  const half = (H - T - B) / 2;
  const px = i => L + (i + 0.5) * ((W - L - R) / rows.length);
  let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opt.aria || 'monthly cash flow')}">`;
  [max, 0, -max].forEach(v => {
    const y = mid - (v / max) * half;
    s += `<line class="gridline" x1="${L}" y1="${y}" x2="${W - R}" y2="${y}"/><text x="${L - 8}" y="${y + 4}" text-anchor="end">${v === 0 ? '0' : inrC(v)}</text>`;
  });
  rows.forEach((r, i) => {
    const h = Math.max(2, (Math.abs(r.value) / max) * half * 0.95);
    const up = r.value >= 0;
    const y = up ? mid - h : mid;
    s += `<g class="hit"><title>${esc(r.label)} — ${esc(r.disp || inr(r.value))}</title>`
      + `<rect class="mark" x="${px(i) - bw / 2}" y="${y}" width="${bw}" height="${h}" rx="4" fill="${up ? 'var(--pos)' : 'var(--neg)'}"/>`
      + `<rect x="${px(i) - bw / 2}" y="${up ? mid - Math.min(4, h) : mid}" width="${bw}" height="${Math.min(4, h)}" fill="${up ? 'var(--pos)' : 'var(--neg)'}"/>`
      + `<rect x="${px(i) - bw / 2 - 1}" y="${T}" width="${bw + 2}" height="${H - T - B}" fill="transparent"/></g>`;
  });
  s += `<line class="baseline" x1="${L}" y1="${mid}" x2="${W - R}" y2="${mid}"/>`;
  s += `<text x="${L}" y="${H - 6}">${esc(rows[0].label)}</text><text x="${W - R}" y="${H - 6}" text-anchor="end">${esc(rows[rows.length - 1].label)}</text>`;
  return s + '</svg>' + `<div class="legend"><span><i style="background:var(--pos)"></i>Invested</span><span><i style="background:var(--neg)"></i>Redeemed</span></div>`;
}

/** Projection fan — a band between the conservative and optimistic cases,
 *  the base case as a line, and what you actually put in as a second line. */
function fanChart(sc, opt = {}) {
  const pts = sc.base.points;
  if (pts.length < 2) return '<p class="muted xs">Nothing to project yet.</p>';
  const W = 680, H = 260, L = 70, R = 70, T = 18, B = 32;
  // round the top of the scale to a clean number so the gridlines read well
  const rawMax = Math.max(...sc.optimistic.points.map(p => p.nominal)) * 1.06;
  const mag = Math.pow(10, Math.floor(Math.log10(rawMax)));
  const y1 = Math.ceil(rawMax / (mag / 2)) * (mag / 2);
  const y0 = 0;
  const px = y => L + (y / (pts.length - 1)) * (W - L - R);
  const py = v => T + (1 - (v - y0) / ((y1 - y0) || 1)) * (H - T - B);
  const path = (arr, key) => arr.map((p, i) => (i ? 'L' : 'M') + px(i).toFixed(1) + ' ' + py(p[key]).toFixed(1)).join(' ');

  let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opt.aria || 'projected corpus over time under three return scenarios')}">`;
  for (let i = 0; i <= 4; i++) {
    const v = y1 * i / 4, y = py(v);
    s += `<line class="gridline" x1="${L}" y1="${y}" x2="${W - R}" y2="${y}"/><text x="${L - 8}" y="${y + 4}" text-anchor="end">${inrC(v)}</text>`;
  }
  // the band: optimistic out, conservative back
  const up = sc.optimistic.points.map((p, i) => (i ? 'L' : 'M') + px(i).toFixed(1) + ' ' + py(p.nominal).toFixed(1)).join(' ');
  const down = sc.conservative.points.slice().reverse().map((p, i) => 'L' + px(sc.conservative.points.length - 1 - i).toFixed(1) + ' ' + py(p.nominal).toFixed(1)).join(' ');
  s += `<path d="${up} ${down} Z" fill="var(--series-1)" opacity=".12"/>`;
  s += `<path d="${path(pts, 'invested')}" fill="none" stroke="var(--series-2)" stroke-width="2" stroke-linejoin="round"/>`;
  s += `<path d="${path(pts, 'nominal')}" fill="none" stroke="var(--series-1)" stroke-width="2" stroke-linejoin="round"/>`;

  const step = (W - L - R) / Math.max(1, pts.length - 1);
  pts.forEach((p, i) => {
    s += `<g class="hit"><title>Year ${p.year}\nOptimistic ${inr(sc.optimistic.points[i].nominal)}\nBase ${inr(p.nominal)}\nConservative ${inr(sc.conservative.points[i].nominal)}\nYou put in ${inr(p.invested)}\nIn today's money ${inr(p.real)}</title>`
      + `<rect x="${px(i) - step / 2}" y="${T}" width="${step}" height="${H - T - B}" fill="transparent"/></g>`;
  });
  const lastI = pts.length - 1;
  s += `<circle cx="${px(lastI)}" cy="${py(pts[lastI].nominal)}" r="4.5" fill="var(--series-1)" stroke="var(--surface-1)" stroke-width="2"/>`;
  s += `<text class="val" x="${px(lastI) + 9}" y="${py(pts[lastI].nominal) + 4}">${inrC(pts[lastI].nominal)}</text>`;
  s += `<circle cx="${px(lastI)}" cy="${py(pts[lastI].invested)}" r="4.5" fill="var(--series-2)" stroke="var(--surface-1)" stroke-width="2"/>`;
  s += `<text class="val" x="${px(lastI) + 9}" y="${py(pts[lastI].invested) + 4}">${inrC(pts[lastI].invested)}</text>`;
  s += `<line class="baseline" x1="${L}" y1="${py(0)}" x2="${W - R}" y2="${py(0)}"/>`;
  s += `<text x="${L}" y="${H - 8}">now</text><text x="${W - R}" y="${H - 8}" text-anchor="end">${pts[lastI].year} years</text>`;
  s += '</svg>';
  s += `<div class="legend">
    <span><i style="background:var(--series-1)"></i>Base case, ${sc.rates.base.toFixed(1)}% a year</span>
    <span><i style="background:var(--series-1);opacity:.3"></i>Range, ${sc.rates.conservative.toFixed(1)}% to ${sc.rates.optimistic.toFixed(1)}%</span>
    <span><i style="background:var(--series-2)"></i>Money you put in</span>
  </div>`;
  return s;
}

/** Score meter — fill carries severity, track is a lighter step of the same ramp. */
function meter(score, status) {
  const col = { good: 'var(--good)', warning: 'var(--warning)', serious: 'var(--serious)', critical: 'var(--critical)' }[status] || 'var(--series-1)';
  return `<div class="meter" role="img" aria-label="score ${score} out of 100"><div class="meter-fill" style="width:${Math.max(2, score)}%;background:${col}"></div></div>`;
}

function stackbar(segs) {
  const tot = segs.reduce((a, s) => a + s.value, 0) || 1;
  const cols = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)', 'var(--series-4)'];
  let h = '<div class="stackbar">';
  segs.forEach((s, i) => {
    const p = (s.value / tot) * 100;
    h += `<div style="width:${p}%;background:${cols[i % 4]}" title="${esc(s.label)} ${p.toFixed(1)}%">${p > 11 ? p.toFixed(0) + '%' : ''}</div>`;
  });
  h += '</div><div class="legend">';
  segs.forEach((s, i) => { h += `<span><i style="background:${cols[i % 4]}"></i>${esc(s.label)} — <b>${((s.value / tot) * 100).toFixed(1)}%</b> · ${inrC(s.value)}</span>`; });
  return h + '</div>';
}

const trunc = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s));

/* ---------------- grouping ---------------- */
function groupBy(list, fn) {
  const m = new Map();
  list.forEach(h => {
    const k = fn(h) || 'Other';
    if (!m.has(k)) m.set(k, { label: k, value: 0, invested: 0, n: 0, items: [] });
    const g = m.get(k); g.value += h.market; g.invested += h.invested; g.n++; g.items.push(h);
  });
  return [...m.values()].sort((a, b) => b.value - a.value);
}

/* ============================================================
   INSIGHTS ENGINE
   ============================================================ */
function buildInsights() {
  const L = live(), T = totals(L), out = [];
  const S = DB.settings;
  if (!L.length) return out;

  // 1. Regular vs Direct leakage
  const reg = L.filter(h => cls(h).plan === 'Regular');
  if (reg.length) {
    let annual = 0, tenY = 0;
    reg.forEach(h => { const d = regularDrag(h, cls(h), 10, S.assumedReturn); if (d) { annual += d.annual; tenY += d.tenYearCost; } });
    const assumed = reg.filter(h => !cls(h).planCertain).length;
    out.push({
      sev: annual > T.market * 0.006 ? 'critical' : 'warning', ic: '⚠',
      title: `${reg.length} Regular-plan holdings are costing you about ${inr(annual)} a year`,
      body: `${inrC(totals(reg).market)} (${((totals(reg).market / T.market) * 100).toFixed(0)}% of your portfolio) sits in Regular plans. On typical expense-ratio gaps that is roughly <b>${inr(annual)} p.a.</b> in extra commission, and about <b>${inrC(tenY)}</b> of forgone corpus over 10 years at ${(S.assumedReturn * 100).toFixed(0)}% assumed returns. Switching to Direct is a redemption plus a fresh purchase, so price in exit load, ELSS lock-in and capital-gains tax first — the Analytics tab has the fund-by-fund cost.${assumed ? ` <b>${assumed} of these</b> carry no plan marker in the statement and were assumed Regular; confirm them in the Holdings tab.` : ''}`,
    });
  }

  // 2. Same fund held in both plans
  const byKey = new Map();
  L.forEach(h => { const k = fundKey(h.scheme); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(h); });
  const dupes = [...byKey.values()].filter(g => g.length > 1);
  dupes.forEach(g => {
    const plans = [...new Set(g.map(h => cls(h).plan))];
    out.push({
      sev: plans.length > 1 ? 'serious' : 'warning', ic: '⧉',
      title: `Duplicate holding: ${g[0].scheme.split(/ - |-Direct|-Regular/)[0]}`,
      body: plans.length > 1
        ? `You hold the same scheme in <b>${plans.join(' and ')}</b> plans across ${g.length} folios (${g.map(h => inrC(h.market)).join(' + ')}). Consolidating into the Direct plan removes the commission drag and simplifies tracking.`
        : `Held across ${g.length} folios (${g.map(h => h.folio).join(', ')}). Consider consolidating folios with the AMC — it's a free operation and makes redemption and tax reporting much easier.`,
    });
  });

  // 3. Category concentration
  const byCat = groupBy(L, h => cls(h).category);
  byCat.forEach(g => {
    const p = (g.value / T.market) * 100;
    if (p >= S.concentrationPct && g.n >= 2) {
      out.push({
        sev: p >= 40 ? 'critical' : 'warning', ic: '◪',
        title: `${p.toFixed(0)}% of the portfolio is in one category: ${g.label}`,
        body: `${g.n} funds, ${inrC(g.value)}. Funds in the same category own broadly the same stocks, so this is a single concentrated bet rather than diversification. A common guideline is no more than ~25–30% in any one category outside your core allocation.`,
      });
    }
  });

  // 4. Thematic / sectoral exposure
  const them = L.filter(h => /Thematic|Sectoral/i.test(cls(h).category));
  if (them.length) {
    const v = totals(them).market, p = (v / T.market) * 100;
    if (p > 15) out.push({
      sev: p > 30 ? 'critical' : 'warning', ic: '◈',
      title: `Sectoral & thematic funds are ${p.toFixed(0)}% of your portfolio`,
      body: `${them.length} funds, ${inrC(v)} — ${them.map(h => trunc(h.scheme, 34)).join('; ')}. Thematic funds are timing bets: they need you to be right about both entry and exit, and SEBI category data shows most investors enter them after the run-up. Many advisers cap them at 10–15% of the equity book.`,
    });
  }

  // 5. Number of funds
  if (L.length > S.maxFundsTarget) out.push({
    sev: 'warning', ic: '≡',
    title: `${L.length} funds is more than a portfolio this size needs`,
    body: `Past roughly 8–12 funds you own so much of the market that you have built an expensive index fund. Every extra fund adds tracking effort and rarely adds diversification. Consider trimming to your best 8–10 across large / flexi / mid / small / hybrid.`,
  });

  // 6. Small clutter holdings
  const small = L.filter(h => h.market < S.smallHoldingRs);
  if (small.length >= 2) out.push({
    sev: 'warning', ic: '·',
    title: `${small.length} holdings are under ${inr(S.smallHoldingRs)} each`,
    body: `Together they are ${inrC(totals(small).market)} — ${((totals(small).market / T.market) * 100).toFixed(1)}% of the portfolio. Positions this small cannot move your outcome but they do add tracking and tax-filing work: ${small.map(h => trunc(h.scheme, 30)).join('; ')}.`,
  });

  // 7a. Units whose cost predates the statement window
  const unk = L.filter(h => h.costKnown === false || h.realisedUnknown > 0);
  if (unk.length) out.push({
    sev: 'serious', ic: '⌗',
    title: `${unk.length} fund${unk.length > 1 ? 's have' : ' has'} units bought before your statement window`,
    body: `${unk.map(h => trunc(h.scheme, 30)).join('; ')}. Your detailed CAS starts ${dstr(DB.meta.fromDate)}, so the purchase price of units you already held then is not in the file, and their cost basis is a gap. Fix it in one step: request a detailed CAS on MFCentral for <b>01-Jan-2000 to today</b> and re-upload — every lot will then have a real cost. Until then, importing a summary CAS lets the tracker infer the missing opening cost from the invested value.`,
  });

  // 7b. Missing purchase dates
  const noDate = L.filter(h => !h.purchaseDate);
  if (noDate.length) out.push({
    sev: 'serious', ic: '⏱',
    title: `${noDate.length} of ${L.length} holdings have no purchase date`,
    body: `Without it the app cannot compute XIRR, tell you whether a sale is short- or long-term, or estimate your tax. You can type them in the Holdings tab, but there is a far better fix: upload a <b>detailed</b> CAS from MFCentral and every date, every SIP instalment and every past redemption fills itself in.`,
  });

  // 8. Idle money pool
  const bal = poolBalance();
  if (bal > 0) {
    const oldest = DB.pool.filter(p => p.amount > 0).map(p => p.date).sort()[0];
    const days = oldest ? daysBetween(oldest, today()) : 0;
    if (days >= S.idleAlertDays) out.push({
      sev: days >= 90 ? 'critical' : 'warning', ic: '⏳',
      title: `${inr(bal)} has been sitting uninvested for ${days} days`,
      body: `Redemption proceeds parked in a bank account earn ~3% while your equity allocation drifts down. Either deploy it (Money Pool tab → Deploy) or move it into a liquid/arbitrage fund so it at least earns something while you decide.`,
    });
  }

  // 9. ELSS lock-in
  L.forEach(h => {
    const c = cls(h);
    if (c.lockInDays && h.purchaseDate) {
      const d = daysBetween(h.purchaseDate, today());
      if (d !== null && d < c.lockInDays) out.push({
        sev: 'warning', ic: '🔒',
        title: `${trunc(h.scheme, 40)} is still in ELSS lock-in`,
        body: `Locked until ${dstr(new Date(new Date(h.purchaseDate).getTime() + c.lockInDays * 86400000).toISOString().slice(0, 10))} — ${c.lockInDays - d} days to go. ELSS units cannot be redeemed or switched before 3 years from each instalment.`,
      });
    }
  });

  // 10. Approaching long-term
  L.forEach(h => {
    const c = cls(h);
    if (!h.purchaseDate) return;
    const rule = TAX_RULES[c.taxBucket];
    if (!rule || !rule.ltHoldingMonths) return;
    const m = monthsBetween(h.purchaseDate, today());
    const left = rule.ltHoldingMonths - m;
    if (left > 0 && left <= 3 && h.market > h.invested) out.push({
      sev: 'good', ic: '⏲',
      title: `${trunc(h.scheme, 40)} turns long-term in ${left} month${left > 1 ? 's' : ''}`,
      body: `Unrealised gain is ${inr(h.market - h.invested)}. Selling today is STCG at ${c.taxBucket === 'equity' ? '20%' : 'your slab rate'}; waiting ${left} month${left > 1 ? 's' : ''} drops it to 12.5% with the ₹1.25L annual exemption in play. Worth waiting unless you need the money now.`,
    });
  });

  // 11. Unused LTCG exemption harvesting
  const fy = fyOf(today()), used = ltcgUsedInFY(fy);
  const room = 125000 - used;
  const ltEligible = L.filter(h => {
    const c = cls(h); if (c.taxBucket !== 'equity' || !h.purchaseDate) return false;
    return monthsBetween(h.purchaseDate, today()) >= 12 && h.market > h.invested;
  });
  if (room > 20000 && ltEligible.length) {
    const avail = ltEligible.reduce((a, h) => a + (h.market - h.invested), 0);
    out.push({
      sev: 'good', ic: '✦',
      title: `You have ${inr(room)} of tax-free LTCG headroom left in ${fy}`,
      body: `You are holding ${inr(avail)} of long-term unrealised equity gains. Selling enough units to realise up to ${inr(Math.min(room, avail))} and buying back the next day resets your cost base at zero tax — the standard "LTCG harvesting" move. Watch out for exit loads, ELSS lock-in, and the 1-day out-of-market risk.`,
    });
  }

  // 12. Losers running
  const losers = L.filter(h => h.invested > 0 && (h.market - h.invested) / h.invested < -0.10);
  if (losers.length) out.push({
    sev: 'serious', ic: '▽',
    title: `${losers.length} holding${losers.length > 1 ? 's are' : ' is'} down more than 10%`,
    body: `${losers.map(h => `${trunc(h.scheme, 32)} (${pct(((h.market - h.invested) / h.invested) * 100)})`).join('; ')}. If the fund still fits your plan, a drawdown is not a reason to sell. If it does not, realising the loss lets you set it off against other capital gains this year and carry the balance forward for 8 years.`,
  });

  // 13. Zero-cost demat rows
  const zeroCost = L.filter(h => h.market > 0 && h.invested === 0);
  if (zeroCost.length) out.push({
    sev: 'serious', ic: '⌗',
    title: `${zeroCost.length} holding${zeroCost.length > 1 ? 's have' : ' has'} no cost data in the statement`,
    body: `${zeroCost.map(h => trunc(h.scheme, 34)).join('; ')} — demat/ETF rows in a CAS summary often carry no invested value, so gains and XIRR for them are wrong until you enter the cost. Edit the holding to add it.`,
  });

  const order = { critical: 0, serious: 1, warning: 2, good: 3 };
  return out.sort((a, b) => order[a.sev] - order[b.sev]);
}

/* ============================================================
   RENDER
   ============================================================ */
function renderCloudSlot() {
  const el = document.getElementById('cloudSlot');
  if (el && typeof cloudChipHTML === 'function') { el.innerHTML = cloudChipHTML(); wireCloudChip(); }
}

function updateTabs() {
  const badge = poolBalance() > 0 || marked().length ? ' •' : '';
  document.getElementById('tabs').innerHTML = ['dashboard', 'holdings', 'analytics', 'sales', 'pool', 'upload', 'settings']
    .map(t => `<button class="${TAB === t ? 'on' : ''}" data-tab="${t}">${({ dashboard: 'Dashboard', holdings: 'Holdings', analytics: 'Analytics', sales: 'Sales & tax', pool: 'Money pool', upload: 'Upload', settings: 'Settings' })[t]}${t === 'pool' ? badge : ''}</button>`).join('');
  document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => { TAB = b.dataset.tab; render(); window.scrollTo(0, 0); });
}

function render() {
  const el = document.getElementById('view');

  // Sign-in screen, when sync is configured and nobody is signed in.
  // authPending() covers the moment before Firebase has restored a session —
  // without it, a signed-in user sees the landing page flash on every load.
  if (typeof authPending === 'function' && authPending()) {
    document.body.classList.add('gate');
    el.innerHTML = '<div class="landing"><div class="landing-card" style="text-align:center"><div class="spinner"></div><p class="sec">Checking your session…</p></div></div>';
    return;
  }
  if (typeof needsLanding === 'function' && needsLanding()) {
    document.body.classList.add('gate');
    el.innerHTML = landingHTML();
    wireLanding();
    return;
  }
  document.body.classList.remove('gate');

  updateTabs();
  renderCloudSlot();
  el.innerHTML = ({ dashboard: viewDashboard, holdings: viewHoldings, analytics: viewAnalytics, sales: viewSales, pool: viewPool, upload: viewUpload, settings: viewSettings })[TAB]();
  wire();
}

/* ---------- Dashboard ---------- */
function viewDashboard() {
  const L = live(), T = totals(L);
  if (!L.length) return emptyState();
  const bal = poolBalance();
  const realised = DB.sales.reduce((a, s) => a + (s.gain || 0), 0);
  const taxPaid = DB.sales.reduce((a, s) => a + (s.tax || 0), 0);
  const x = portfolioXIRR();
  const snaps = DB.snapshots.slice().sort((a, b) => a.date.localeCompare(b.date));
  const ins = buildInsights();
  const byCat = groupBy(L, h => cls(h).category);
  const byAsset = groupBy(L, h => cls(h).assetClass);

  let h = `<div class="sechead"><h2>Portfolio</h2><span class="sub">${DB.meta.asOn ? 'Statement as on ' + dstr(DB.meta.asOn) : ''}${DB.meta.pan ? ' · PAN ' + DB.meta.pan : ''}</span></div>`;

  h += `<div class="card mb"><div class="lab sec xs">Total portfolio value</div>
    <div class="hero">${inr(T.market + bal)}</div>
    <div class="mb" style="margin-top:8px;font-size:13px">
      <span class="${T.gain >= 0 ? 'up' : 'down'}">${T.gain >= 0 ? '▲' : '▼'} ${inr(T.gain)} (${pct(T.gainPct)})</span>
      <span class="muted"> unrealised on ${inr(T.invested)} invested across ${T.n} funds</span>
      ${bal > 0 ? `<span class="muted"> · plus ${inr(bal)} in the money pool</span>` : ''}
    </div></div>`;

  h += `<div class="grid g4 mb">
    ${tile('Invested', inr(T.invested), `${T.n} live holdings`)}
    ${tile('Market value', inr(T.market), 'Latest statement NAVs')}
    ${tile('Unrealised gain', inr(T.gain), pct(T.gainPct), T.gain >= 0)}
    ${tile('Portfolio XIRR', x.rate === null ? '—' : pct(x.rate * 100, 1), x.rate === null ? 'Add purchase dates' : (x.exact ? 'From actual transactions' : `${(x.coverage * 100).toFixed(0)}% of corpus dated`), x.rate === null ? undefined : x.rate >= 0)}
    ${tile('Realised gain', inr(realised), `${DB.sales.length} exit${DB.sales.length === 1 ? '' : 's'} recorded`, realised >= 0)}
    ${tile('Estimated tax on exits', inr(taxPaid), 'Incl. 4% cess')}
    ${tile('Money pool', inr(bal), bal > 0 ? 'Awaiting deployment' : 'Fully deployed')}
    ${tile('Funds / AMCs', `${T.n} / ${new Set(L.map(l => cls(l).amc)).size}`, 'Concentration check in Analytics')}
  </div>`;

  if (ins.length) {
    h += `<div class="sechead"><h2>What needs your attention</h2><span class="sub">${ins.length} finding${ins.length > 1 ? 's' : ''}, most urgent first</span></div>`;
    h += ins.slice(0, 5).map(alertHTML).join('');
    if (ins.length > 5) h += `<button class="btn sm" data-goto="analytics">See all ${ins.length} findings →</button>`;
  }

  /* ---------------- growth ---------------- */
  const vs = valueSeries(L, DB.meta.asOn);
  const tw = vs ? twrIndex(vs.value, vs.invested) : null;
  const dd = tw ? drawdown(tw.series) : null;

  h += `<div class="card mb"><h3>Asset class mix</h3><div class="sub">Equity / hybrid / debt / commodity split by value</div>${stackbar(byAsset.map(g => ({ label: g.label, value: g.value })))}</div>`;

  h += `<div class="sechead"><h2>Growth</h2><span class="sub">${vs ? `rebuilt month by month from ${vs.value.length} months of transactions` : 'one point per statement you upload'}</span></div>`;
  h += `<div class="card mb">`;
  if (vs) {
    h += `<h3>Portfolio value against money invested</h3><div class="sub">NAVs are carried forward between transactions, so the middle of the curve is close rather than exact; today's figure is exact. Covers the ${vs.value[vs.value.length - 1].funds} funds with transaction history.</div>`;
    h += lineChart2(vs.value, vs.invested, { aria: 'Portfolio value against cumulative amount invested' });
    h += `<div class="grid g4" style="margin-top:18px">
      ${tile('Time-weighted return', tw && tw.annualPct !== null ? pct(tw.annualPct, 1) + ' p.a.' : '—', 'How the funds performed', tw && tw.annualPct >= 0)}
      ${tile('Your XIRR', x.rate === null ? '—' : pct(x.rate * 100, 1) + ' p.a.', x.rate !== null && tw && tw.annualPct !== null ? (x.rate * 100 > tw.annualPct ? 'Your timing added ' + (x.rate * 100 - tw.annualPct).toFixed(1) + 'pp' : 'Your timing cost ' + (tw.annualPct - x.rate * 100).toFixed(1) + 'pp') : 'Money-weighted', x.rate >= 0)}
      ${tile('Worst drawdown', dd ? pct(dd.maxPct, 1) : '—', dd && dd.fromDate ? `${dstr(dd.fromDate)} → ${dstr(dd.toDate)}` : '')}
      ${tile('Off peak now', dd ? pct(dd.currentPct, 1) : '—', dd && dd.currentPct > -0.5 ? 'At or near an all-time high' : 'Recovering')}
    </div>
    <p class="muted xs" style="margin-top:10px">Time-weighted return strips out the effect of when you put money in, so it measures the funds. XIRR keeps it in, so it measures you. Drawdown is computed on the time-weighted index — a redemption is not a loss.</p>`;
  } else {
    h += `<h3>Portfolio value over time</h3><div class="sub">One point per statement you upload. Upload a <b>detailed</b> CAS and this becomes a real monthly curve rebuilt from your transactions.</div>`;
    h += lineChart(snaps.map(v => ({ date: v.date, value: v.market })), { aria: 'Portfolio market value per uploaded statement' });
  }
  h += `</div>`;

  /* ---------------- diversification ---------------- */
  const con = concentration(L, cls, fundKey, {
    idealMax: DB.settings.maxFundsTarget, catIdeal: DB.settings.concentrationPct,
  });
  if (con) {
    h += `<div class="sechead"><h2>Diversification</h2><span class="sub">a heuristic, not a verdict — it moves when you act on it</span></div>`;
    h += `<div class="grid g2 mb">
      <div class="card">
        <h3>Concentration score</h3><div class="sub">Weighted from the five checks below</div>
        <div class="scorebox"><span class="n">${con.score}</span><span class="muted">/100</span><span class="g" style="color:var(--${con.status === 'good' ? 'success-text' : con.status})">${con.grade}</span></div>
        ${meter(con.score, con.status)}
        <div class="parts">
          ${con.parts.map(p => `<div class="part" title="${esc(p.note)}">
            <div class="prow"><span class="pl">${esc(p.label)}</span><span class="pv">${p.score.toFixed(0)}</span></div>
            <div class="pd">${esc(p.detail)}</div>
            <div class="bar"><i style="width:${p.score}%;background:${p.score >= 75 ? 'var(--good)' : p.score >= 50 ? 'var(--warning)' : 'var(--critical)'}"></i></div>
          </div>`).join('')}
        </div>
      </div>
      <div class="card">
        <h3>Spread of the money</h3><div class="sub">Effective number of funds is ${con.effectiveFunds.toFixed(1)} — what ${L.length} holdings actually amount to once weights are counted</div>
        ${hbar(con.cats.slice(0, 9).map(g => ({ label: g.label, value: g.value, disp: g.pct.toFixed(1) + '%  ' + inrC(g.value) })), { aria: 'Market value by category' })}
        <div class="grid g3" style="margin-top:16px">
          ${tile('Top 3 funds', con.top3.toFixed(0) + '%', 'of the portfolio')}
          ${tile('Herfindahl index', String(con.hhi), con.hhi < 1500 ? 'Well spread' : con.hhi < 2500 ? 'Moderately concentrated' : 'Concentrated')}
          ${tile('Duplicate schemes', String(con.duplicates), con.duplicates ? 'Consolidate these' : 'None')}
        </div>
        ${tableView(con.cats.map(g => [g.label, inr(g.value), g.pct.toFixed(1) + '%']), ['Category', 'Value', 'Share'])}
      </div>
    </div>`;
  }

  /* ---------------- cash flow & SIPs ---------------- */
  const cf = cashflow(L, DB.meta.asOn);
  const sips = sipHealth(L, DB.meta.asOn);
  if (cf) {
    h += `<div class="sechead"><h2>How you invest</h2><span class="sub">from ${cf.series.length} months of real transactions</span></div>`;
    h += `<div class="card mb">
      <h3>Money in and out, by month</h3><div class="sub">Purchases and SIP instalments above the line, redemptions below</div>
      ${colChart(cf.series.map(m => ({ label: m.month, value: m.invested - m.redeemed, disp: `in ${inrC(m.invested)} · out ${inrC(m.redeemed)}` })), { aria: 'Net monthly cash flow' })}
      <p class="muted xs" style="margin-top:8px">The scale is set by your largest months, so routine SIP instalments look small — that is the honest shape of this portfolio: a few big lumps and a steady dribble. Biggest: ${cf.series.slice().sort((a, b) => (b.invested - b.redeemed) - (a.invested - a.redeemed)).slice(0, 3).map(m => `<b>${m.month}</b> ${inrC(m.invested - m.redeemed)}`).join(' · ')}. Hover any column for its exact figures.</p>
      <div class="grid g4" style="margin-top:16px">
        ${tile('Average month', inr(cf.avgMonthly), `across ${cf.activeMonths} months you invested`)}
        ${tile('Total put in', inr(cf.totalIn), 'gross of redemptions')}
        ${tile('Taken out', inr(cf.totalOut), 'redemptions and switches')}
        ${tile('Net invested', inr(cf.net), 'currently worth ' + inrC(T.market))}
      </div>
    </div>`;

    if (sips.length) {
      const su = sips.summary;
      h += `<div class="card mb">
        <h3>SIP discipline</h3><div class="sub">${su.total} SIPs detected · ${su.running} still running · ${inr(su.monthlyCommitted)} a month currently committed</div>
        ${su.stopped ? `<div class="alert ${su.stopped >= su.total / 2 ? 'critical' : 'warning'}"><span class="ic">⏸</span><div><b>${su.stopped} of ${su.total} SIPs have stopped</b><span class="sec">${sips.filter(v => v.stopped).slice(0, 4).map(v => `${trunc(v.scheme, 30)} (${v.monthsSinceLast} mo)`).join('; ')}. Stopping a SIP mid-cycle is the single most common way a good plan quietly stops working — it removes exactly the buying you would have done into weakness. If you paused deliberately, ignore this; if a mandate lapsed, it is worth restarting.</span></div></div>` : ''}
        ${su.failed ? `<div class="alert warning"><span class="ic">⚠</span><div><b>${su.failed} instalments failed or were reversed</b><span class="sec">Usually insufficient balance on the debit date. Each miss is a month of compounding you do not get back, and repeated failures can get the mandate cancelled.</span></div></div>` : ''}
        <div class="tblwrap"><table><thead><tr><th class="nos">Fund</th><th class="nos n">Instalment</th><th class="nos n">Paid</th><th class="nos n">Missed</th><th class="nos n">Failed</th><th class="nos">Consistency</th><th class="nos">Last</th></tr></thead><tbody>
        ${sips.map(v => `<tr><td class="name">${esc(trunc(v.scheme, 42))}</td>
          <td class="n">${inr(v.typical)}</td><td class="n">${v.count}</td>
          <td class="n ${v.missed ? 'down' : ''}">${v.missed || '—'}</td>
          <td class="n ${v.failed ? 'down' : ''}">${v.failed || '—'}</td>
          <td><span class="bar-mini"><i style="width:${v.consistency}%;background:${v.consistency >= 95 ? 'var(--good)' : v.consistency >= 80 ? 'var(--warning)' : 'var(--critical)'}"></i></span> ${v.consistency.toFixed(0)}%</td>
          <td>${dstr(v.last)}${v.stopped ? ` <span class="pill">stopped</span>` : ''}</td></tr>`).join('')}
        </tbody></table></div>
      </div>`;
    }
  }

  /* ---------------- attribution ---------------- */
  const at = attribution(L, DB.sales, holdingXIRR);
  if (at.rows.length > 2) {
    const top = at.rows.slice(0, 6), bottom = at.rows.slice(-4).filter(r => r.total < 0);
    h += `<div class="sechead"><h2>What actually made the money</h2><span class="sub">realised plus unrealised gain, in rupees</span></div>`;
    h += `<div class="grid g2 mb">
      <div class="card"><h3>Contribution by fund</h3><div class="sub">Weight in the portfolio is not the same as contribution to its gains</div>
        ${divbar(at.rows.map(r => ({ label: trunc(r.scheme, 32), value: r.total, disp: inrC(r.total) })), { aria: 'Rupee gain or loss by fund' })}
        ${tableView(at.rows.map(r => [trunc(r.scheme, 44), r.weight.toFixed(1) + '%', inr(r.total), r.share.toFixed(0) + '%', r.xirr == null ? '—' : pct(r.xirr * 100, 1)]), ['Fund', 'Weight', 'Gain', 'Share of gains', 'XIRR'])}
      </div>
      <div class="card"><h3>The short version</h3><div class="sub">Where the outcome came from</div>
        <div class="grid g2" style="gap:12px">
          ${tile('Top 3 funds gave', at.topShare.toFixed(0) + '%', 'of every rupee of gain')}
          ${tile('Losers cost', inr(at.dragged), `${at.losers.length} fund${at.losers.length === 1 ? '' : 's'} in the red`, false)}
        </div>
        <div style="margin-top:16px"><div class="switch-h">Pulling their weight</div>
        ${top.filter(r => r.total > 0).map(r => `<div class="switch-row"><div><b>${esc(trunc(r.scheme, 40))}</b><div class="sec xs">${r.weight.toFixed(1)}% of the portfolio, ${r.share.toFixed(0)}% of the gains${r.xirr != null ? ` · XIRR ${pct(r.xirr * 100, 1)}` : ''}</div></div><div class="up" style="font-weight:600;white-space:nowrap">${inrC(r.total)}</div></div>`).join('')}
        </div>
        ${bottom.length ? `<div style="margin-top:16px"><div class="switch-h">Dragging</div>
        ${bottom.map(r => `<div class="switch-row"><div><b>${esc(trunc(r.scheme, 40))}</b><div class="sec xs">${r.weight.toFixed(1)}% of the portfolio${r.xirr != null ? ` · XIRR ${pct(r.xirr * 100, 1)}` : ''}</div></div><div class="down" style="font-weight:600;white-space:nowrap">${inrC(r.total)}</div></div>`).join('')}
        </div>` : ''}
      </div>
    </div>`;
  }

  /* ---------------- projection ---------------- */
  const S = DB.settings;
  const er = expectedReturn(L, cls);
  const cm = currentMonthly(sips, cf);
  const monthly = S.projMonthly === null || S.projMonthly === undefined ? Math.round(cm.amount) : S.projMonthly;
  const retPct = S.projReturn === null || S.projReturn === undefined ? er.pct : S.projReturn;
  const sc = projectScenarios({
    start: T.market + poolBalance(), monthly, stepUpPct: S.projStepUp,
    returnPct: retPct, years: S.projYears, inflationPct: S.inflation,
  });
  const f = sc.base.final;

  h += `<div class="sechead"><h2>If this carries on</h2><span class="sub">arithmetic, not a forecast — change any assumption below and the chart moves</span></div>`;
  h += `<div class="card mb">
    <div class="proj-controls">
      <div class="pc-years">
        <span class="pc-lab">Horizon</span>
        <div class="seg sm">${[5, 10, 15, 20, 25, 30].map(y => `<button class="${S.projYears === y ? 'on' : ''}" data-projyears="${y}">${y}y</button>`).join('')}</div>
      </div>
      <label class="pc-f"><span class="pc-lab">Monthly investment</span><input id="p_monthly" type="number" step="500" value="${monthly}"><span class="pc-hint">${S.projMonthly === null || S.projMonthly === undefined ? esc(cm.source) : 'your figure'}</span></label>
      <label class="pc-f"><span class="pc-lab">Annual step-up %</span><input id="p_step" type="number" step="1" value="${S.projStepUp}"></label>
      <label class="pc-f"><span class="pc-lab">Return % a year</span><input id="p_ret" type="number" step="0.5" value="${retPct.toFixed(1)}"></label>
      <label class="pc-f"><span class="pc-lab">Inflation %</span><input id="p_infl" type="number" step="0.5" value="${S.inflation}"></label>
      <div class="pc-f" style="align-self:end"><button class="btn sm" id="p_reset">Reset to my data</button></div>
    </div>

    ${fanChart(sc, { aria: `Projected corpus over ${S.projYears} years under three return scenarios` })}

    <div class="grid g4" style="margin-top:18px">
      ${tile(`Corpus in ${S.projYears} years`, inrC(f.nominal), `${inrC(sc.conservative.final.nominal)} to ${inrC(sc.optimistic.final.nominal)} across the range`)}
      ${tile("In today's money", inrC(f.real), `at ${S.inflation}% inflation — what it would actually buy`)}
      ${tile('You will have put in', inrC(f.invested), monthly ? `${inr(monthly)}/month growing to ${inr(Math.round(f.monthlyAtEnd))}` : 'no fresh contributions')}
      ${tile('Growth on top', inrC(f.growth), `${f.multiple.toFixed(1)}× what you contributed`, true)}
    </div>

    <div class="alert" style="margin-top:16px"><span class="ic">ℹ</span><div><b>Where the ${retPct.toFixed(1)}% comes from</b><span class="sec">${S.projReturn === null || S.projReturn === undefined
      ? `Weighted from your own asset mix: ${er.mix.filter(m => m.weight >= 0.5).map(m => `${m.weight.toFixed(0)}% ${m.assetClass.toLowerCase()} at ${m.assumed}%`).join(', ')}. These are long-run assumptions, not your past returns — your own time-weighted return has been ${tw && tw.annualPct !== null ? tw.annualPct.toFixed(1) + '%' : 'too short to annualise'}. Override the figure above if you disagree.`
      : `You set this manually. Clear it with <b>Reset to my data</b> to go back to the mix-weighted ${er.pct.toFixed(1)}%.`}</span></div></div>

    ${sips.length && sips.summary.stopped ? (() => {
      const all = sips.reduce((a, v) => a + v.typical, 0);
      const alt = projectScenarios({ start: T.market + poolBalance(), monthly: Math.round(all), stepUpPct: S.projStepUp, returnPct: retPct, years: S.projYears, inflationPct: S.inflation });
      const gap = alt.base.final.nominal - f.nominal;
      return gap > 1000 ? `<div class="alert warning" style="margin-top:12px"><span class="ic">⏸</span><div><b>Restarting your ${sips.summary.stopped} stopped SIPs would add about ${inrC(gap)}</b><span class="sec">You are currently contributing ${inr(monthly)} a month. All ${sips.length} SIPs running together came to ${inr(Math.round(all))} — over ${S.projYears} years at ${retPct.toFixed(1)}% that difference compounds into ${inrC(gap)}, or ${inrC(gap / Math.pow(1 + S.inflation / 100, S.projYears))} in today's money. That is the real cost of a lapsed mandate.</span></div></div>` : '';
    })() : ''}

    <p class="muted xs" style="margin-top:10px">A projection compounds one assumption for ${S.projYears} years, so small changes in it swing the answer enormously — that is why this shows a range rather than a number. It assumes you keep investing, never redeem, and that returns arrive smoothly, which they will not: the order of good and bad years matters as much as the average. Treat the shape as the message, not the rupees.</p>
    ${tableView(sc.base.points.filter(p => p.year % Math.max(1, Math.round(S.projYears / 10)) === 0).map(p => [
      'Year ' + p.year, inr(p.invested), inr(sc.conservative.points[p.year].nominal), inr(p.nominal), inr(sc.optimistic.points[p.year].nominal), inr(p.real),
    ]), ['', 'Put in', 'Conservative', 'Base', 'Optimistic', "Base, today's money"])}
  </div>`;

  return h;
}

function tile(lab, val, delta, good) {
  const c = good === undefined ? '' : (good ? 'up' : 'down');
  return `<div class="tile"><div class="lab">${esc(lab)}</div><div class="val ${c}">${esc(val)}</div><div class="delta">${esc(delta || '')}</div></div>`;
}
function alertHTML(a) {
  return `<div class="alert ${a.sev}"><span class="ic">${a.ic}</span><div><b>${esc(a.title)}</b><span class="sec">${a.body}</span></div></div>`;
}
function tableView(rows, head) {
  return `<details class="tbl"><summary>Table view</summary><div class="tblwrap" style="margin-top:8px"><table><thead><tr>${head.map((h, i) => `<th class="nos ${i ? 'n' : ''}">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map((c, i) => `<td class="${i ? 'n' : ''}">${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div></details>`;
}
function emptyState() {
  return `<div class="empty"><div style="font-size:40px;margin-bottom:12px">◷</div>
    <h2 style="margin-bottom:8px">No holdings yet</h2>
    <p class="sec" style="max-width:440px;margin:0 auto 20px">Upload your Consolidated Account Statement (PDF) from MFCentral, CAMS or KFintech — or an Excel/CSV of your holdings — and the tracker fills itself in.</p>
    <button class="btn primary" data-goto="upload">Upload a statement</button></div>`;
}

/* ---------- Holdings ---------- */
function viewHoldings() {
  if (!DB.holdings.length) return emptyState();
  let list = DB.holdings.slice();
  if (FILTER.status === 'held') list = list.filter(h => h.status !== 'sold');
  if (FILTER.status === 'sold') list = list.filter(h => h.status === 'sold');
  if (FILTER.status === 'marked') list = list.filter(h => h.sellIntent && h.status !== 'sold');
  if (FILTER.q) { const q = FILTER.q.toLowerCase(); list = list.filter(h => (h.scheme + h.folio).toLowerCase().includes(q)); }
  if (FILTER.cat) list = list.filter(h => cls(h).category === FILTER.cat);
  if (FILTER.plan) list = list.filter(h => cls(h).plan === FILTER.plan);

  const key = SORT.key;
  list.sort((a, b) => {
    const va = key === 'scheme' ? a.scheme : key === 'category' ? cls(a).category : key === 'gainPct' ? (a.invested ? (a.market - a.invested) / a.invested : 0) : a[key];
    const vb = key === 'scheme' ? b.scheme : key === 'category' ? cls(b).category : key === 'gainPct' ? (b.invested ? (b.market - b.invested) / b.invested : 0) : b[key];
    return (typeof va === 'string' ? va.localeCompare(vb) : (va - vb)) * SORT.dir;
  });

  const T = totals(list.filter(h => h.status !== 'sold'));
  const cats = [...new Set(DB.holdings.map(h => cls(h).category))].sort();

  const th = (k, l, n) => `<th class="${n ? 'n' : ''}" data-sort="${k}">${l}${SORT.key === k ? (SORT.dir > 0 ? ' ↑' : ' ↓') : ''}</th>`;

  const flagged = marked();
  let h = `<div class="sechead"><h2>Holdings</h2><span class="sub">${list.length} shown · click a column to sort · ⚑ marks a fund to sell · purchase dates are editable inline</span></div>`;
  h += `<div id="markBanner">${flagged.length ? markBannerHTML(flagged) : ''}</div>`;
  h += `
  <div class="row mb">
    <div style="flex:2"><input id="fq" placeholder="Search scheme or folio…" value="${esc(FILTER.q)}"></div>
    <div><select id="fcat"><option value="">All categories</option>${cats.map(c => `<option ${FILTER.cat === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
    <div><select id="fplan"><option value="">All plans</option><option ${FILTER.plan === 'Direct' ? 'selected' : ''}>Direct</option><option ${FILTER.plan === 'Regular' ? 'selected' : ''}>Regular</option></select></div>
    <div><select id="fstat"><option value="held" ${FILTER.status === 'held' ? 'selected' : ''}>Live only</option><option value="marked" ${FILTER.status === 'marked' ? 'selected' : ''}>Marked to sell</option><option value="all" ${FILTER.status === 'all' ? 'selected' : ''}>All incl. sold</option><option value="sold" ${FILTER.status === 'sold' ? 'selected' : ''}>Sold only</option></select></div>
    <div style="flex:none"><button class="btn sm" id="addManual">+ Add fund</button></div>
  </div>`;

  h += `<div class="tblwrap"><table><thead><tr>
    ${th('scheme', 'Scheme')}<th class="nos">Category</th><th class="nos">Plan</th>
    ${th('units', 'Units', 1)}${th('nav', 'NAV', 1)}${th('invested', 'Invested', 1)}${th('market', 'Market value', 1)}
    ${th('gain', 'Gain / loss', 1)}${th('gainPct', '%', 1)}<th class="nos">Purchase date</th><th class="nos n">CAGR p.a.</th><th class="nos">Actions</th>
  </tr></thead><tbody>`;

  list.forEach(h2 => {
    const c = cls(h2), g = h2.market - h2.invested, gp = h2.invested ? (g / h2.invested) * 100 : 0;
    const xr = holdingXIRR(h2);
    const r = xr !== null ? xr : (h2.purchaseDate ? cagr(h2.invested, h2.market, h2.purchaseDate, today()) : null);
    const nTx = (h2.txns || []).length;
    void nTx;
    h += `<tr class="${h2.status === 'sold' ? 'is-sold' : ''}${h2.sellIntent ? ' is-marked' : ''}">
      <td class="name">${esc(h2.scheme)}${h2.source === 'Demat' ? ' <span class="pill">demat</span>' : ''}${h2.status === 'sold' ? ' <span class="pill sold">sold</span>' : ''}${h2.sellIntent ? ' <span class="pill mark">to sell</span>' : ''}<div class="muted xs" style="font-weight:400">${h2.folio ? 'Folio ' + esc(h2.folio) : 'Awaiting next statement'}${nTx ? ` · <button class="linkbtn" data-txns="${h2.id}">${nTx} transactions</button>` : ''}</div></td>
      <td><span class="pill">${esc(c.category)}</span></td>
      <td><span class="pill ${c.plan === 'Direct' ? 'direct' : c.plan === 'Regular' ? 'regular' : ''}">${esc(c.plan)}${c.planCertain ? '' : '?'}</span></td>
      <td class="n">${h2.units.toLocaleString('en-IN', { maximumFractionDigits: 3 })}</td>
      <td class="n">${h2.nav ? h2.nav.toFixed(4) : '—'}</td>
      <td class="n">${inr(h2.invested)}${h2.costKnown === false ? ' <span class="pill" title="Some units predate the statement window, so their cost is not in the file.">?</span>' : ''}</td>
      <td class="n">${inr(h2.market)}</td>
      <td class="n ${g >= 0 ? 'up' : 'down'}">${inr(g)}</td>
      <td class="n ${g >= 0 ? 'up' : 'down'}">${pct(gp)}</td>
      <td><input type="date" class="pdate" data-id="${h2.id}" value="${h2.purchaseDate || ''}" style="width:116px;padding:4px 4px;font-size:11.5px"></td>
      <td class="n">${r === null ? '<span class="muted">—</span>' : `<span title="${xr !== null ? 'XIRR from ' + nTx + ' actual transactions' : 'CAGR from the purchase date you entered'}">${pct(r * 100, 1)}${xr !== null ? '' : '<span class="muted"> ~</span>'}</span>`}</td>
      <td style="white-space:nowrap">${h2.status === 'sold' ? '' : `<button class="btn sm flag ${h2.sellIntent ? 'on' : ''}" data-flag="${h2.id}" title="${h2.sellIntent ? 'Marked to sell — click to unmark' : 'Mark this fund to sell'}" aria-pressed="${!!h2.sellIntent}">⚑</button> <button class="btn sm" data-sell="${h2.id}">Sell</button> `}<button class="btn sm" data-edit="${h2.id}">Edit</button></td>
    </tr>`;
  });

  h += `</tbody><tfoot><tr><td>Total (live holdings)</td><td colspan="4"></td>
    <td class="n">${inr(T.invested)}</td><td class="n">${inr(T.market)}</td>
    <td class="n ${T.gain >= 0 ? 'up' : 'down'}">${inr(T.gain)}</td><td class="n ${T.gain >= 0 ? 'up' : 'down'}">${pct(T.gainPct)}</td><td colspan="3"></td></tr></tfoot></table></div>
    <p class="muted xs" style="margin-top:10px">${hasTxns() ? 'Where a detailed statement supplied transactions, the return column is a true XIRR over every instalment. A <b>~</b> marks the rest, which fall back to CAGR from the purchase date you entered' : 'CAGR is the annualised return on the whole position from the purchase date you enter'} — accurate for a lump sum, an underestimate for a fund you have been SIPing into.</p>`;
  return h;
}

/* ---------- Analytics ---------- */
function viewAnalytics() {
  const L = live(), T = totals(L);
  if (!L.length) return emptyState();
  const ins = buildInsights();
  const byCat = groupBy(L, h => cls(h).category);
  const byAmc = groupBy(L, h => cls(h).amc);
  const byCap = groupBy(L.filter(h => cls(h).assetClass === 'Equity'), h => cls(h).cap || 'Other');
  const perf = L.filter(h => h.invested > 0).map(h => ({ label: h.scheme, value: ((h.market - h.invested) / h.invested) * 100, disp: pct(((h.market - h.invested) / h.invested) * 100) })).sort((a, b) => b.value - a.value);
  const contrib = L.map(h => ({ label: h.scheme, value: h.market - h.invested, disp: inrC(h.market - h.invested) })).sort((a, b) => b.value - a.value);

  const reg = L.filter(h => cls(h).plan === 'Regular').map(h => ({ h, d: regularDrag(h, cls(h), 10, DB.settings.assumedReturn) })).filter(x => x.d).sort((a, b) => b.d.annual - a.d.annual);
  const regAnnual = reg.reduce((a, x) => a + x.d.annual, 0);
  const regTen = reg.reduce((a, x) => a + x.d.tenYearCost, 0);

  let h = `<div class="sechead"><h2>Portfolio X-ray</h2><span class="sub">${L.length} funds · ${new Set(L.map(l => cls(l).amc)).size} AMCs · ${byCat.length} categories</span></div>`;

  h += `<div class="grid g2 mb">
    <div class="card"><h3>Category allocation</h3><div class="sub">Overlapping categories are the fastest way to accidentally concentrate</div>${hbar(byCat.map(g => ({ label: g.label, value: g.value, disp: ((g.value / T.market) * 100).toFixed(1) + '%  ' + inrC(g.value) })), { aria: 'Market value by category' })}${tableView(byCat.map(g => [g.label, g.n, inr(g.value), ((g.value / T.market) * 100).toFixed(1) + '%']), ['Category', 'Funds', 'Value', 'Share'])}</div>
    <div class="card"><h3>Fund house concentration</h3><div class="sub">One AMC dominating adds process risk on top of market risk</div>${hbar(byAmc.map(g => ({ label: g.label, value: g.value, disp: ((g.value / T.market) * 100).toFixed(1) + '%  ' + inrC(g.value) })), { aria: 'Market value by AMC' })}${tableView(byAmc.map(g => [g.label, g.n, inr(g.value), ((g.value / T.market) * 100).toFixed(1) + '%']), ['AMC', 'Funds', 'Value', 'Share'])}</div>
    <div class="card"><h3>Market-cap tilt (equity only)</h3><div class="sub">Where your equity risk actually sits</div>${hbar(byCap.map(g => ({ label: g.label, value: g.value, disp: ((g.value / (totals(L.filter(x => cls(x).assetClass === 'Equity')).market || 1)) * 100).toFixed(1) + '%' })), { aria: 'Equity market value by market-cap bucket' })}</div>
    <div class="card"><h3>Return by fund</h3><div class="sub">Absolute gain since purchase — not annualised, so newer funds look flatter</div>${divbar(perf.map(p => ({ label: trunc(p.label, 34), value: p.value, disp: p.disp })), { aria: 'Absolute return percentage by fund' })}</div>
    <div class="card"><h3>Rupee contribution to gains</h3><div class="sub">Which funds actually moved the needle</div>${divbar(contrib.map(p => ({ label: trunc(p.label, 34), value: p.value, disp: p.disp })), { aria: 'Rupee gain or loss by fund' })}</div>
    <div class="card"><h3>Direct vs Regular</h3><div class="sub">Share of corpus paying trail commission</div>
      ${stackbar([{ label: 'Direct', value: totals(L.filter(x => cls(x).plan === 'Direct')).market }, { label: 'Regular', value: totals(L.filter(x => cls(x).plan === 'Regular')).market }, { label: 'ETF / other', value: totals(L.filter(x => !['Direct', 'Regular'].includes(cls(x).plan))).market }].filter(s => s.value > 0))}
      ${reg.length ? `<div class="calcbox" style="margin-top:18px"><div><span>Estimated extra cost this year</span><span>${inr(regAnnual)}</span></div><div><span>Forgone corpus over 10 years @ ${(DB.settings.assumedReturn * 100).toFixed(0)}%</span><span>${inr(regTen)}</span></div></div>
      <div class="tblwrap"><table><thead><tr><th class="nos">Regular-plan fund</th><th class="nos n">Value</th><th class="nos n">TER gap</th><th class="nos n">Cost / yr</th><th class="nos n">10-yr cost</th></tr></thead><tbody>
      ${reg.map(x => `<tr><td class="name">${esc(trunc(x.h.scheme, 44))}</td><td class="n">${inrC(x.h.market)}</td><td class="n">${x.d.gapPct.toFixed(2)}%</td><td class="n">${inr(x.d.annual)}</td><td class="n">${inrC(x.d.tenYearCost)}</td></tr>`).join('')}
      </tbody></table></div><p class="muted xs" style="margin-top:8px">TER gaps are category typicals, editable in Settings. Check the actual Direct vs Regular expense ratio on the AMC factsheet before switching, and price in exit load, lock-in and capital-gains tax.</p>` : '<p class="muted xs" style="margin-top:14px">No Regular-plan holdings — nothing leaking to commissions.</p>'}
    </div>
  </div>`;

  h += `<div class="sechead"><h2>All findings</h2><span class="sub">${ins.length} item${ins.length === 1 ? '' : 's'}</span></div>`;
  h += ins.length ? ins.map(alertHTML).join('') : '<div class="alert good"><span class="ic">✓</span><div><b>Nothing flagged</b><span class="sec">No concentration, duplication or cost issues detected on the current rules.</span></div></div>';
  return h;
}

/* ---------- Sales ---------- */
function viewSales() {
  const fy = fyOf(today()), used = ltcgUsedInFY(fy);
  const byFY = {};
  DB.sales.forEach(s => { const f = fyOf(s.saleDate); (byFY[f] = byFY[f] || []).push(s); });
  const fys = Object.keys(byFY).sort().reverse();

  let h = `<div class="sechead"><h2>Sales &amp; tax</h2><span class="sub">Every exit you record, classified and taxed</span></div>`;
  h += `<div class="grid g4 mb">
    ${tile('Realised gain (all time)', inr(DB.sales.reduce((a, s) => a + (s.gain || 0), 0)))}
    ${tile('Estimated tax (all time)', inr(DB.sales.reduce((a, s) => a + (s.tax || 0), 0)), 'Incl. 4% cess')}
    ${tile(`Equity LTCG exemption used, ${fy}`, inr(used), inr(Math.max(0, 125000 - used)) + ' of ₹1.25L left')}
    ${tile('Proceeds reinvested', inr(DB.sales.reduce((a, s) => a + (s.reinvestAmount || 0), 0)), inr(poolBalance()) + ' still in pool')}
  </div>`;
  const fromCas = DB.sales.filter(s => s.src === 'cas');
  if (fromCas.length) h += `<div class="alert good"><span class="ic">✓</span><div><b>${fromCas.length} redemptions imported from your detailed statement</b><span class="sec">Each one is FIFO-matched to the specific units it sold, so the holding period and the STCG/LTCG split are the real ones rather than an average. These rows refresh on re-import and cannot be edited by hand — record anything the statement does not cover with the <b>Sell</b> button in Holdings.${fromCas.some(s => s.cost === null) ? ' A few show <b>unknown</b> cost because the units were bought before your statement window starts.' : ''}</span></div></div>`;

  if (!DB.sales.length) return h + `<div class="empty"><p class="sec">No exits recorded yet. Go to <b>Holdings</b> and hit <b>Sell</b> on any fund — the app will work out the holding period, whether it is STCG or LTCG, the tax, and where the money went.</p><button class="btn primary" data-goto="holdings">Go to Holdings</button></div>`;

  fys.forEach(f => {
    const groups = groupSales(byFY[f]);
    const g = groups.reduce((x, r) => x + (r.gain || 0), 0), t = groups.reduce((x, r) => x + (r.tax || 0), 0);
    h += `<div class="sechead"><h2>${f}</h2><span class="sub">${groups.length} exit${groups.length > 1 ? 's' : ''} · realised ${inr(g)} · estimated tax ${inr(t)}</span></div>`;
    h += `<div class="tblwrap mb"><table><thead><tr><th class="nos">Date</th><th class="nos">Scheme</th><th class="nos n">Units</th><th class="nos n">Proceeds</th><th class="nos n">Cost</th><th class="nos n">Gain</th><th class="nos">Short vs long term</th><th class="nos n">Taxable</th><th class="nos n">Tax</th><th class="nos">Money went to</th><th class="nos"></th></tr></thead><tbody>`;
    groups.forEach(r => {
      const split = [];
      if (r.stcgGain !== null && r.stcgUnits) split.push(`<span class="pill">STCG ${inrC(r.stcgGain)}</span>`);
      if (r.ltcgGain !== null && r.ltcgUnits) split.push(`<span class="pill">LTCG ${inrC(r.ltcgGain)}</span>`);
      if (r.unknownUnits) split.push(`<span class="pill" title="${r.unknownUnits.toFixed(3)} of these units were bought before your statement window, so their cost is not in the file.">${r.unknownUnits.toFixed(0)} units unpriced</span>`);
      h += `<tr><td>${dstr(r.saleDate)}</td><td class="name">${esc(trunc(r.scheme, 40))}${r.lots.length > 1 ? `<div class="muted xs" style="font-weight:400">${r.lots.length} purchase lots, oldest first</div>` : ''}</td>
        <td class="n">${r.units.toLocaleString('en-IN', { maximumFractionDigits: 3 })}</td>
        <td class="n">${inr(r.proceeds)}</td>
        <td class="n">${r.costUnknown && !r.partial ? '<span class="muted">unknown</span>' : inr(r.cost) + (r.partial ? ' <span class="muted" title="plus lots whose cost predates your statement">+?</span>' : '')}</td>
        <td class="n ${r.gain >= 0 ? 'up' : 'down'}">${r.costUnknown && !r.partial ? '—' : inr(r.gain)}</td>
        <td>${split.join(' ') || '—'}</td>
        <td class="n">${r.costUnknown && !r.partial ? '—' : inr(r.taxable)}</td>
        <td class="n">${r.costUnknown && !r.partial ? '—' : inr(r.tax)}</td>
        <td class="xs">${r.src === 'cas' ? '<span class="muted">From statement</span>' : r.reinvestAmount ? `<span class="up">Reinvested ${inrC(r.reinvestAmount)}</span>` : '<span class="muted">Money pool</span>'}</td>
        <td style="white-space:nowrap">${r.lots.length > 1 ? `<button class="btn sm" data-lots="${esc(r.key)}">Lots</button>` : ''}${r.src === 'cas' ? '' : ` <button class="btn sm danger" data-delsale="${r.ids[0]}">Undo</button>`}</td></tr>`;
    });
    h += `</tbody></table></div>`;
  });

  h += `<p class="muted xs">Tax figures are estimates for planning, computed from the rates in Settings and the ₹1.25 lakh equity LTCG exemption tracked across the financial year. They assume no surcharge and ignore set-off of carried-forward losses. Confirm with your CA before filing.</p>`;
  return h;
}

/** One row per redemption event rather than per FIFO slice — a single SIP-heavy
 *  exit can match 30 purchase lots, and nobody wants to read 30 rows. */
function groupSales(list) {
  const m = new Map();
  list.forEach(s => {
    const key = s.src === 'cas' ? (s.holdingId || s.scheme) + '|' + s.saleDate : s.id;
    if (!m.has(key)) m.set(key, {
      key, saleDate: s.saleDate, scheme: s.scheme, src: s.src, ids: [], lots: [],
      units: 0, proceeds: 0, cost: 0, gain: 0, taxable: 0, tax: 0,
      stcgGain: 0, ltcgGain: 0, stcgUnits: 0, ltcgUnits: 0, unknownUnits: 0,
      reinvestAmount: 0, costUnknown: false,
    });
    const g = m.get(key);
    g.ids.push(s.id); g.lots.push(s);
    g.units += s.units; g.proceeds += s.proceeds;
    g.reinvestAmount += s.reinvestAmount || 0;
    if (s.cost === null || s.cost === undefined) { g.costUnknown = true; g.unknownUnits += s.units; }
    else {
      g.cost += s.cost; g.gain += s.gain || 0;
      g.taxable += s.taxable || 0; g.tax += s.tax || 0;
      if (/LTCG/.test(s.term)) { g.ltcgGain += s.gain || 0; g.ltcgUnits += s.units; }
      else if (/STCG/.test(s.term)) { g.stcgGain += s.gain || 0; g.stcgUnits += s.units; }
    }
  });
  // A group can be partly priced: keep the known figures and flag the rest, rather
  // than throwing away gains we do know just because one lot predates the statement.
  const out = [...m.values()];
  out.forEach(g => { g.partial = g.costUnknown && g.unknownUnits < g.units - 1e-6; });
  return out.sort((a, b) => b.saleDate.localeCompare(a.saleDate));
}

function lotsModal(key) {
  const all = groupSales(DB.sales);
  const g = all.find(x => x.key === key); if (!g) return;
  const lots = g.lots.slice().sort((a, b) => (a.purchaseDate || '').localeCompare(b.purchaseDate || ''));
  modal(`<h3>${esc(trunc(g.scheme, 52))}</h3>
    <div class="sub">Sold ${dstr(g.saleDate)} · ${g.units.toLocaleString('en-IN', { maximumFractionDigits: 3 })} units matched against ${lots.length} purchase lots, oldest first (FIFO, as the Income Tax Act requires)</div>
    <div class="tblwrap" style="max-height:400px"><table><thead><tr><th class="nos">Bought</th><th class="nos n">Units</th><th class="nos n">Cost</th><th class="nos n">Proceeds</th><th class="nos n">Gain</th><th class="nos">Held</th><th class="nos">Term</th><th class="nos n">Tax</th></tr></thead><tbody>
    ${lots.map(l => `<tr><td>${dstr(l.purchaseDate)}</td><td class="n">${l.units.toFixed(3)}</td><td class="n">${l.cost === null ? '<span class="muted">?</span>' : inr(l.cost)}</td><td class="n">${inr(l.proceeds)}</td><td class="n ${(l.gain || 0) >= 0 ? 'up' : 'down'}">${l.gain === null ? '—' : inr(l.gain)}</td><td>${l.heldMonths === null || l.heldMonths === undefined ? '—' : l.heldMonths + ' mo'}</td><td><span class="pill">${esc(l.term || '—')}</span></td><td class="n">${l.tax === null ? '—' : inr(l.tax)}</td></tr>`).join('')}
    </tbody></table></div>
    <div class="modal-foot"><button class="btn primary" data-close>Close</button></div>`, true);
}

/* ---------- Money pool ---------- */
function viewPool() {
  const seg = `<div class="seg" role="tablist">
    <button role="tab" aria-selected="${POOLVIEW === 'cash'}" class="${POOLVIEW === 'cash' ? 'on' : ''}" data-poolview="cash">Cash pool${poolBalance() > 0 ? ` · ${inrC(poolBalance())}` : ''}</button>
    <button role="tab" aria-selected="${POOLVIEW === 'exits'}" class="${POOLVIEW === 'exits' ? 'on' : ''}" data-poolview="exits">Planned exits${marked().length ? ` · ${marked().length}` : ''}</button>
  </div>`;
  return seg + (POOLVIEW === 'exits' ? viewExitPlan() : viewCashPool());
}

function viewCashPool() {
  const bal = poolBalance();
  const credits = DB.pool.slice().sort((a, b) => b.date.localeCompare(a.date));
  const debits = DB.deployments.slice().sort((a, b) => b.date.localeCompare(a.date));
  const oldest = DB.pool.map(p => p.date).sort()[0];
  const days = oldest && bal > 0 ? daysBetween(oldest, today()) : 0;

  let h = `<div class="sechead"><h2>Money pool</h2><span class="sub">Redemption proceeds you have not put back to work yet</span></div>`;
  h += `<div class="card mb"><div class="lab sec xs">Uninvested balance</div><div class="hero">${inr(bal)}</div>
    <div class="sec" style="margin-top:6px;font-size:13px">${bal > 0 ? `Oldest rupee has been idle <b>${days} days</b>. At 6% inflation this pool loses about ${inr(bal * 0.06 / 365 * Math.max(days, 1))} of purchasing power over that period.` : 'Everything you have redeemed has been redeployed. Good.'}</div>
    ${bal > 0 ? `<div style="margin-top:16px"><button class="btn primary" id="deployBtn">Deploy this money</button> <button class="btn" id="addPool">Add cash manually</button></div>` : `<div style="margin-top:16px"><button class="btn" id="addPool">Add cash manually</button></div>`}
  </div>`;

  if (bal > 0 && days >= DB.settings.idleAlertDays) h += alertHTML({
    sev: days >= 90 ? 'critical' : 'warning', ic: '⏳',
    title: `Idle for ${days} days — past your ${DB.settings.idleAlertDays}-day threshold`,
    body: `Cash waiting for "the right time" is the most common silent drag on a portfolio. If you have not decided where it goes, park it in a liquid or arbitrage fund and STP it into equity over 4–8 weeks instead of leaving it in savings.`,
  });

  h += `<div class="grid g2">`;
  h += `<div class="card"><h3>Money in</h3><div class="sub">Credits from redemptions and manual additions</div>`;
  h += credits.length ? `<div class="tblwrap"><table><thead><tr><th class="nos">Date</th><th class="nos">Source</th><th class="nos n">Amount</th><th class="nos"></th></tr></thead><tbody>${credits.map(p => `<tr><td>${dstr(p.date)}</td><td class="name">${esc(trunc(p.sourceScheme || p.note || 'Manual', 40))}</td><td class="n">${inr(p.amount)}</td><td>${p.saleId ? '' : `<button class="btn sm danger" data-delpool="${p.id}">×</button>`}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted xs">Nothing yet.</p>';
  h += `</div><div class="card"><h3>Money out</h3><div class="sub">Deployments into funds</div>`;
  h += debits.length ? `<div class="tblwrap"><table><thead><tr><th class="nos">Date</th><th class="nos">Into</th><th class="nos n">Amount</th><th class="nos"></th></tr></thead><tbody>${debits.map(p => `<tr><td>${dstr(p.date)}</td><td class="name">${esc(trunc(p.toScheme, 40))}</td><td class="n">${inr(p.amount)}</td><td><button class="btn sm danger" data-deldep="${p.id}">×</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted xs">Nothing deployed from the pool yet.</p>';
  h += `</div></div>`;
  return h;
}

/* ---------- Planned exits ---------- */
function exitData() {
  const fy = fyOf(today());
  const opt = { slabRate: DB.settings.slabRate, exemptionUsed: ltcgUsedInFY(fy), today: today() };
  const costs = marked().map(h => exitCost(h, cls, lotsFor, taxOnRedemption, opt));
  const plan = stageExits(costs, { exemptionUsed: opt.exemptionUsed });
  return { costs, plan, fy, exemptionUsed: opt.exemptionUsed };
}

function viewExitPlan() {
  const flagged = marked();
  if (!flagged.length) {
    return `<div class="empty"><div style="font-size:38px;margin-bottom:10px">⚑</div>
      <h2 style="margin-bottom:8px">Nothing marked to sell</h2>
      <p class="sec" style="max-width:520px;margin:0 auto 20px">Go to <b>Holdings</b> and hit the <b>⚑</b> on any fund you are thinking of exiting. Nothing is sold and no tax is recorded — marking just collects them here, where the app works out what leaving each one actually costs, which units go first, and what you could switch into.</p>
      <button class="btn primary" data-goto="holdings">Go to Holdings</button></div>`;
  }

  const { costs, plan, fy, exemptionUsed } = exitData();
  const T = totals(flagged);
  const known = costs.filter(c => !c.unknown);
  const totalTax = sum_(known, c => c.tax);
  const totalGain = sum_(known, c => c.gain);
  const netNow = T.market - totalTax;
  const waitSave = sum_(known, c => c.waitSaving);

  let h = `<div class="sechead"><h2>Planned exits</h2><span class="sub">${flagged.length} fund${flagged.length > 1 ? 's' : ''} marked · nothing here is sold until you say so</span></div>`;

  h += `<div class="grid g4 mb">
    ${tile('Value to exit', inr(T.market), `${((T.market / (totals(live()).market || 1)) * 100).toFixed(0)}% of the portfolio`)}
    ${tile('Gain being realised', inr(totalGain), totalGain >= 0 ? 'Taxable event' : 'Loss — can be set off', totalGain >= 0)}
    ${tile('Tax if you sell today', inr(totalTax), totalTax === 0 && totalGain > 0 ? `Covered by the ₹1.25L exemption` : 'Incl. 4% cess')}
    ${tile('Net in your hand', inr(netNow), 'After tax, before exit load')}
  </div>`;

  /* ---- the staging plan ---- */
  h += `<div class="card mb"><h3>A cheaper way to do this</h3>
    <div class="sub">The ₹1.25 lakh equity LTCG exemption resets every 1 April. Splitting an exit across two financial years uses it twice.</div>`;

  if (plan.saving > 100 || plan.later.length) {
    h += `<div class="grid g2" style="gap:12px">
      <div class="calcbox" style="margin:0">
        <div><span><b>Sell now, in ${fy}</b></span><span><b>${plan.now.length} fund${plan.now.length === 1 ? '' : 's'}</b></span></div>
        <div><span>Proceeds</span><span>${inr(plan.proceedsNow)}</span></div>
        <div><span>Tax</span><span>${inr(plan.stagedTax)}</span></div>
        <div><span>Exemption headroom left</span><span>${inr(Math.max(0, plan.room - plan.spent))}</span></div>
      </div>
      <div class="calcbox" style="margin:0">
        <div><span><b>Wait</b></span><span><b>${plan.later.length} fund${plan.later.length === 1 ? '' : 's'}</b></span></div>
        <div><span>Proceeds</span><span>${inr(plan.proceedsLater)}</span></div>
        <div><span>Tax once deferred</span><span>${inr(plan.deferredTax)}</span></div>
        <div><span>Reason</span><span>${plan.later.some(c => c.soonMonths) ? 'Units turning long-term' : 'Next year&rsquo;s exemption'}</span></div>
      </div>
    </div>`;
    const saving = Math.max(plan.saving, waitSave);
    h += `<div class="alert ${saving > 1000 ? 'good' : ''}" style="margin-top:14px"><span class="ic">${saving > 1000 ? '✦' : 'ℹ'}</span><div>
      <b>${saving > 1000 ? `Staging this saves about ${inr(saving)} in tax` : 'Staging saves little here'}</b>
      <span class="sec">${saving > 1000
        ? `You have used ${inr(exemptionUsed)} of this year's ₹1,25,000 equity LTCG exemption. Selling the smaller long-term gains now fills the remaining ${inr(plan.room)} tax-free, and everything deferred past 31 March gets a fresh ₹1.25 lakh. ${plan.later.some(c => c.soonMonths) ? 'Some units also turn long-term shortly, which cuts their rate from 20% to 12.5%.' : ''}`
        : `Either the gains are small, already long-term, or the exemption is spent. Sell when the decision is right rather than optimising a few hundred rupees of tax.`}</span></div></div>`;
  } else {
    h += `<p class="sec xs">Everything marked can go this year without wasting the exemption.</p>`;
  }
  h += `</div>`;

  /* ---- per fund ---- */
  h += `<div class="sechead"><h2>Fund by fund</h2><span class="sub">what each exit costs, and what you could move into</span></div>`;

  costs.forEach(c => {
    const hold = DB.holdings.find(x => x.id === c.id);
    if (c.unknown) {
      h += `<div class="card mb"><div class="exit-head"><div><h3>${esc(c.scheme)}</h3><div class="sub">${inr(c.market)} · no purchase date, so tax cannot be computed</div></div>
        <div><button class="btn sm" data-unflag="${c.id}">Unmark</button></div></div>
        <div class="alert warning"><span class="ic">⏱</span><div><b>Add a purchase date first</b><span class="sec">Without it there is no holding period, so no STCG/LTCG split and no tax estimate. Uploading a detailed CAS fills this in automatically.</span></div></div></div>`;
      return;
    }
    const cands = switchCandidates(hold, live().filter(x => !x.sellIntent), cls, holdingXIRR, fundKey);
    const gainPct = c.invested ? (c.gain / c.invested) * 100 : 0;

    h += `<div class="card mb">
      <div class="exit-head">
        <div>
          <h3>${esc(c.scheme)}</h3>
          <div class="sub">${esc(c.category)} · <span class="pill ${c.plan === 'Direct' ? 'direct' : c.plan === 'Regular' ? 'regular' : ''}">${esc(c.plan)}</span> · ${c.units.toLocaleString('en-IN', { maximumFractionDigits: 3 })} units at ${c.nav ? c.nav.toFixed(4) : '—'}</div>
        </div>
        <div style="white-space:nowrap">
          <button class="btn sm" data-note="${c.id}">Note</button>
          <button class="btn sm" data-unflag="${c.id}">Unmark</button>
          <button class="btn sm primary" data-sell="${c.id}">Sell now</button>
        </div>
      </div>

      <div class="exit-grid">
        <div><span class="k">Value</span><span class="v">${inr(c.market)}</span></div>
        <div><span class="k">Gain</span><span class="v ${c.gain >= 0 ? 'up' : 'down'}">${inr(c.gain)} <small>(${pct(gainPct)})</small></span></div>
        <div><span class="k">Tax today</span><span class="v">${inr(c.tax)}</span></div>
        <div><span class="k">Net to you</span><span class="v">${inr(c.net)}</span></div>
        <div><span class="k">Long-term</span><span class="v">${c.ltcgUnits ? `${((c.ltcgUnits / c.units) * 100).toFixed(0)}% of units` : 'none yet'}</span></div>
        <div><span class="k">Effective tax rate</span><span class="v">${c.gain > 0 ? ((c.tax / c.gain) * 100).toFixed(1) + '% of gain' : '—'}</span></div>
      </div>

      ${c.lockUntil ? `<div class="alert critical"><span class="ic">🔒</span><div><b>Locked until ${dstr(c.lockUntil)}</b><span class="sec">ELSS units cannot be redeemed or switched before three years from each instalment. This fund cannot be exited yet whatever the plan says.</span></div></div>` : ''}

      ${c.soonMonths && c.waitSaving > 200 ? `<div class="alert good"><span class="ic">⏲</span><div><b>Waiting ${c.soonMonths} more month${c.soonMonths > 1 ? 's' : ''} saves about ${inr(c.waitSaving)}</b><span class="sec">${inrC(c.soonGain)} of gain on ${c.soonUnits.toFixed(2)} units is still short-term. Once those units cross the line the rate drops from ${c.taxBucket === 'equity' ? '20%' : 'your slab'} to 12.5%, with the ₹1.25 lakh exemption in play.</span></div></div>` : ''}

      ${c.note ? `<p class="sec xs" style="margin:10px 0 0"><b>Your note:</b> ${esc(c.note)}</p>` : ''}

      <details class="tbl"${c.slices.length > 1 ? '' : ' hidden'}><summary>Which units go first (FIFO, ${c.slices.length} lots)</summary>
        <div class="tblwrap" style="margin-top:8px;max-height:220px"><table><thead><tr><th class="nos">Bought</th><th class="nos n">Units</th><th class="nos n">Cost</th><th class="nos n">Value</th><th class="nos">Term</th><th class="nos n">Tax</th></tr></thead><tbody>
        ${c.slices.map(sl => `<tr><td>${dstr(sl.date)}</td><td class="n">${sl.units.toFixed(3)}</td><td class="n">${inr(sl.cost)}</td><td class="n">${inr(sl.proceeds)}</td><td><span class="pill">${esc(sl.term)}${sl.monthsToLT ? ` · ${sl.monthsToLT}mo to LT` : ''}</span></td><td class="n">${inr(sl.tax)}</td></tr>`).join('')}
        </tbody></table></div></details>

      <div class="switch">
        <div class="switch-h">Where the money could go</div>
        ${cands.map(x => `<div class="switch-row">
          <div><b>${esc(trunc(x.label, 52))}</b> <span class="pill conf-${x.confidence}">${x.confidence === 'certain' ? 'mechanical' : x.confidence === 'measured' ? 'from your data' : x.confidence === 'weak' ? 'no return data' : 'none'}</span>
            <div class="sec xs" style="margin-top:3px">${x.why}</div></div>
          ${x.holding ? `<div><button class="btn sm" data-goholding="${x.holding.id}">View</button></div>` : ''}
        </div>`).join('')}
      </div>
    </div>`;
  });

  h += `<p class="muted xs">Suggestions come only from funds you already own plus rules that are always true — this app has no fund database and will not invent a recommendation. Exit load is not modelled: check the scheme document before redeeming inside its exit-load window. Tax figures are planning estimates, not advice.</p>`;
  return h;
}

const sum_ = (a, f) => a.reduce((s, x) => s + (f(x) || 0), 0);

/* ---------- Upload ---------- */
function viewUpload() {
  return `<div class="sechead"><h2>Upload a statement</h2><span class="sub">CAS PDF from MFCentral / CAMS / KFintech, or an Excel or CSV of holdings</span></div>
  <div class="drop" id="drop"><div class="big">Drop your file here, or click to browse</div>
    <p class="sec xs" style="margin:6px 0 0">PDF · XLSX · XLS · CSV — everything is parsed inside your browser. Nothing is uploaded anywhere.</p>
    <input type="file" id="file" accept=".pdf,.xlsx,.xls,.csv,.txt" style="display:none"></div>
  <div id="parsestatus" style="margin-top:14px"></div>

  <div class="alert good" style="margin-top:18px"><span class="ic">✦</span><div><b>Use the detailed CAS if you can</b><span class="sec">On <a href="https://mfcentral.com" target="_blank" rel="noopener">MFCentral</a> ask for a <b>detailed</b> statement covering <b>01-Jan-2000 to today</b>. It lists every purchase, SIP instalment, switch and redemption — which is what lets this app compute real FIFO cost basis, true XIRR, actual holding periods and the STCG/LTCG split on gains you have already realised. A summary statement gives holdings only, and leaves you typing purchase dates by hand.</span></div></div>

  <div class="grid g2" style="margin-top:20px">
    <div class="card"><h3>How merging works</h3><div class="sub">Upload every month — the tracker keeps your history</div>
      <ul class="sec xs" style="padding-left:18px;line-height:1.85;margin:0">
        <li>Funds are matched on <b>scheme + folio</b>. Matched rows have their units, NAV, invested and market value refreshed.</li>
        <li>Your <b>purchase dates, notes, category overrides, sales and money-pool entries survive</b> every re-upload.</li>
        <li>New funds in the statement are added. Funds that vanish are flagged, not deleted — you decide whether they were redeemed.</li>
        <li>Each upload writes a dated snapshot, which is what draws the portfolio-value trend on the dashboard.</li>
        <li>A detailed statement always wins over a summary one: it replaces guessed cost basis with FIFO from real transactions. A summary uploaded afterwards will not overwrite it.</li>
      </ul></div>
    <div class="card"><h3>If your CAS is password-protected</h3><div class="sub">CAMS and KFintech detailed statements usually are</div>
      <p class="sec xs">You will be prompted for the password when you drop the file. It is used once, in your browser, and never stored.</p>
      <h3 style="margin-top:18px">No file handy?</h3><div class="sub">Paste the text of your statement instead</div>
      <textarea id="pastebox" rows="4" placeholder="Paste CAS text here…"></textarea>
      <button class="btn sm" id="parsePaste" style="margin-top:8px">Parse pasted text</button>
    </div>
  </div>`;
}

/* ---------- Settings ---------- */
function viewSettings() {
  const s = DB.settings;
  return `<div class="sechead"><h2>Settings</h2><span class="sub">Everything the analysis assumes, in one place</span></div>
  <div class="grid g2">
    <div class="card"><h3>Tax assumptions</h3><div class="sub">Used for every sale calculation</div>
      <label class="fld"><span>Your marginal income-tax slab rate (for debt & hybrid STCG)</span><select id="s_slab">${[0, .05, .1, .15, .2, .25, .3].map(r => `<option value="${r}" ${Math.abs(s.slabRate - r) < 1e-9 ? 'selected' : ''}>${(r * 100).toFixed(0)}%</option>`).join('')}</select></label>
      <div class="calcbox"><div><span>Equity STCG (&lt;12 mo)</span><span>20% + cess</span></div><div><span>Equity LTCG (&gt;12 mo)</span><span>12.5% above ₹1.25L / FY</span></div><div><span>Hybrid & FoF (35–65% equity)</span><span>slab &lt;24 mo · 12.5% after</span></div><div><span>Debt / specified MF</span><span>slab, any holding period</span></div><hr><div><span>Health &amp; education cess</span><span>4% on tax</span></div></div>
      <p class="muted xs">Rates reflect the Finance Act 2024 regime effective 23-Jul-2024 and s.50AA. Surcharge is not modelled. This is a planning tool, not tax advice.</p>
    </div>
    <div class="card"><h3>Analysis thresholds</h3><div class="sub">Tune when the tracker nags you</div>
      <label class="fld"><span>Assumed long-run return, for cost projections</span><input id="s_ret" type="number" step="0.5" value="${(s.assumedReturn * 100).toFixed(1)}"></label>
      <label class="fld"><span>Flag idle money-pool cash after (days)</span><input id="s_idle" type="number" value="${s.idleAlertDays}"></label>
      <label class="fld"><span>Flag a category above (% of portfolio)</span><input id="s_conc" type="number" value="${s.concentrationPct}"></label>
      <label class="fld"><span>Treat holdings below this as clutter (₹)</span><input id="s_small" type="number" value="${s.smallHoldingRs}"></label>
      <label class="fld"><span>Target maximum number of funds</span><input id="s_max" type="number" value="${s.maxFundsTarget}"></label>
      <button class="btn primary" id="saveSettings">Save settings</button>
    </div>
    <div class="card"><h3>Your data</h3><div class="sub">Stored only in this browser, on this machine</div>
      <p class="sec xs">Back up regularly — clearing browser data wipes it. The backup file is plain JSON and restores everything: holdings, purchase dates, sales, tax history and the money pool.</p>
      <div class="row" style="margin-top:14px">
        <button class="btn" id="exportJson">Download backup</button>
        <button class="btn" id="importJson">Restore backup</button>
        <button class="btn" id="exportCsv">Export holdings CSV</button>
      </div>
      <div style="margin-top:16px"><button class="btn danger" id="wipe">Erase everything</button></div>
      <input type="file" id="importFile" accept=".json" style="display:none">
    </div>
    ${typeof cloudConfigured === 'function' && cloudConfigured() ? `<div class="card"><h3>Sync across devices</h3><div class="sub">Optional, and end-to-end encrypted</div>
      <p class="sec xs">Sign in, choose an encryption passphrase, and this browser encrypts your portfolio before uploading it. The server stores an unreadable blob — a breach of the database, or of whoever runs this app, exposes nothing. The trade-off is real: lose the passphrase and the cloud copy is gone, so keep downloading backups.</p>
      <div class="row" style="margin-top:14px"><button class="btn primary" id="openCloud">${CLOUD && CLOUD.user ? 'Account &amp; sync' : 'Set up sync'}</button></div>
    </div>` : `<div class="card"><h3>Sync across devices</h3><div class="sub">Not configured in this build</div>
      <p class="sec xs">This copy stores everything in this browser only. That is the safest default: no PAN, no holdings and no transactions leave the machine. To add optional encrypted sync, deploy the web build with a Firebase config — see the README.</p></div>`}

    <div class="card"><h3>Appearance</h3><div class="sub"></div>
      <div class="row"><button class="btn" data-theme-set="light">Light</button><button class="btn" data-theme-set="dark">Dark</button><button class="btn" data-theme-set="auto">Match system</button></div>
    </div>
  </div>`;
}

/* ============================================================
   MODALS
   ============================================================ */
function modal(html, wide) {
  const m = document.createElement('div'); m.className = 'mask';
  m.innerHTML = `<div class="modal${wide ? ' wide' : ''}">${html}</div>`;
  m.addEventListener('click', e => { if (e.target === m) m.remove(); });
  document.body.appendChild(m);
  return m;
}
function toast(msg) {
  const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg;
  document.body.appendChild(t); setTimeout(() => t.remove(), 2600);
}

/** Remaining lots for a holding, oldest first. */
function openLots(h) {
  if (h.lots) return h.lots.map(l => Object.assign({}, l));
  if (!h.txns || !h.txns.length) return [];
  const b = { openingUnits: h.openingUnits || 0, txns: h.txns, closingUnits: h.units };
  const f = buildLots(b, DB.meta.fromDate || h.purchaseDate, h.openingCPU != null ? h.openingCPU : null);
  return f.lots.filter(l => l.cpu != null).length === f.lots.length
    ? f.lots.map(l => ({ date: l.date, units: l.units, cpu: l.cpu }))
    : [];
}

/** Consume `want` units from the front of `lots`. Returns slices, or the remainder if asked. */
function takeFIFO(lots, want, returnRemainder) {
  const rest = lots.map(l => Object.assign({}, l));
  const out = [];
  let need = want;
  while (need > 1e-6 && rest.length) {
    const l = rest[0];
    const take = Math.min(l.units, need);
    out.push({ date: l.date, units: take, cpu: l.cpu, cost: take * l.cpu });
    l.units -= take; need -= take;
    if (l.units <= 1e-6) rest.shift();
  }
  return returnRemainder ? rest : out;
}

/** Read-only transaction ledger for one holding. */
function txnsModal(id) {
  const h = DB.holdings.find(x => x.id === id); if (!h || !h.txns) return;
  const rows = h.txns.slice().reverse();
  const bought = h.txns.filter(t => t.units > 0).reduce((a, t) => a + Math.abs(t.amount), 0);
  const sold = h.txns.filter(t => t.units < 0 && /redemption|switch_out/.test(t.kind)).reduce((a, t) => a + Math.abs(t.amount), 0);
  const xr = holdingXIRR(h);
  modal(`<h3>${esc(trunc(h.scheme, 54))}</h3>
    <div class="sub">${h.txns.length} transactions from your detailed statement · folio ${esc(h.folio)}${h.isin ? ' · ISIN ' + esc(h.isin) : ''}</div>
    <div class="calcbox">
      <div><span>Total put in</span><span>${inr(bought)}</span></div>
      <div><span>Total taken out</span><span>${inr(sold)}</span></div>
      <div><span>Cost of units still held ${h.costKnown === false ? '(partly unknown)' : h.costSolved ? '(opening lot inferred)' : ''}</span><span>${inr(h.invested)}</span></div>
      <div><span>Value today</span><span>${inr(h.market)}</span></div>
      <hr>
      <div><span><b>XIRR</b></span><span><b>${xr === null ? '—' : pct(xr * 100, 1)}</b></span></div>
    </div>
    ${h.costKnown === false ? `<div class="alert warning"><span class="ic">⚠</span><div><b>${h.unknownUnits ? h.unknownUnits.toFixed(3) : ''} units predate this statement</b><span class="sec">Your statement starts ${dstr(DB.meta.fromDate)}, but you already held units then, so their purchase price is not in the file. Request a detailed CAS from 01-Jan-2000 on MFCentral and every lot will have a known cost.</span></div></div>` : ''}
    <div class="tblwrap" style="max-height:340px"><table><thead><tr><th class="nos">Date</th><th class="nos">Transaction</th><th class="nos n">Amount</th><th class="nos n">Units</th><th class="nos n">NAV</th><th class="nos n">Balance</th></tr></thead><tbody>
    ${rows.map(t => `<tr><td>${dstr(t.date)}</td><td class="name xs">${esc(trunc(t.desc, 54))}</td><td class="n ${t.amount < 0 ? 'down' : ''}">${t.amount ? inr(t.amount) : '—'}</td><td class="n ${t.units < 0 ? 'down' : ''}">${t.units ? t.units.toFixed(3) : '—'}</td><td class="n">${t.price ? t.price.toFixed(4) : '—'}</td><td class="n">${t.balance.toFixed(3)}</td></tr>`).join('')}
    </tbody></table></div>
    <div class="modal-foot"><button class="btn primary" data-close>Close</button></div>`, true);
}

function sellModal(id) {
  const h = DB.holdings.find(x => x.id === id); if (!h) return;
  const c = cls(h);
  const others = live().filter(x => x.id !== id).sort((a, b) => a.scheme.localeCompare(b.scheme));
  const m = modal(`
    <h3>Sell — ${esc(trunc(h.scheme, 52))}</h3>
    <div class="sub">${esc(c.category)} · ${esc(c.plan)} · folio ${esc(h.folio)} · ${TAX_RULES[c.taxBucket].label}</div>
    <div class="row">
      <label class="fld"><span>Units to redeem (you hold ${h.units.toLocaleString('en-IN', { maximumFractionDigits: 3 })})</span><input id="m_units" type="number" step="0.001" value="${h.units}"></label>
      <label class="fld"><span>Sale NAV</span><input id="m_nav" type="number" step="0.0001" value="${h.nav || ''}"></label>
    </div>
    <div class="row">
      <label class="fld"><span>Sale date</span><input id="m_sdate" type="date" value="${today()}"></label>
      <label class="fld"><span>Purchase date (drives STCG / LTCG)</span><input id="m_pdate" type="date" value="${h.purchaseDate || ''}"></label>
    </div>
    <div id="m_calc"></div>
    <label class="fld"><span>What happens to the money?</span>
      <select id="m_disp">
        <option value="pool">Park it in the money pool for now</option>
        <option value="reinvest">Reinvest it into a fund</option>
      </select></label>
    <div id="m_reinvest" style="display:none">
      <div class="row">
        <label class="fld"><span>Into which fund?</span><select id="m_target"><option value="">— new fund (type below) —</option>${others.map(o => `<option value="${o.id}">${esc(trunc(o.scheme, 46))}</option>`).join('')}</select></label>
        <label class="fld"><span>Amount reinvested</span><input id="m_ramt" type="number" step="1"></label>
      </div>
      <label class="fld" id="m_newwrap"><span>New fund name</span><input id="m_new" placeholder="e.g. Parag Parikh Flexi Cap Fund - Direct Plan - Growth"></label>
      <p class="muted xs">Any part of the proceeds you do not reinvest is credited to the money pool automatically.</p>
    </div>
    <div class="modal-foot"><button class="btn" data-close>Cancel</button><button class="btn primary" id="m_go">Record this exit</button></div>`);

  const $ = s => m.querySelector(s);
  const LOTS = openLots(h);
  function recalc() {
    const u = Math.min(parseFloat($('#m_units').value) || 0, h.units);
    const nav = parseFloat($('#m_nav').value) || 0;
    const proceeds = u * nav;
    const sd = $('#m_sdate').value, pd = $('#m_pdate').value;
    const fy = fyOf(sd);
    // FIFO where the statement gave us lots; proportional average cost otherwise
    let cost, slices = null;
    if (LOTS.length) {
      slices = takeFIFO(LOTS, u);
      cost = slices.reduce((a, x) => a + x.cost, 0);
    } else {
      cost = h.units ? h.invested * (u / h.units) : 0;
    }
    let r;
    if (slices && slices.length) {
      // tax each lot on its own holding period, then aggregate
      let used = ltcgUsedInFY(fy), gain = 0, taxable = 0, tax = 0, exUsed = 0;
      const terms = new Set();
      slices.forEach(sl => {
        const t = taxOnRedemption({ taxBucket: c.taxBucket, purchaseDate: sl.date, saleDate: sd, proceeds: sl.units * nav, cost: sl.cost, slabRate: DB.settings.slabRate, ltcgExemptionUsedThisFY: used });
        gain += t.gain; taxable += t.taxable || 0; tax += t.tax || 0;
        used += t.exemptionUsed || 0; exUsed += t.exemptionUsed || 0; terms.add(t.term);
      });
      const oldest = slices[0].date, newest = slices[slices.length - 1].date;
      r = { gain, taxable, tax, exemptionUsed: exUsed, term: [...terms].join(' + '),
            heldMonths: monthsBetween(oldest, sd), rate: null,
            note: `FIFO across ${slices.length} lot${slices.length > 1 ? 's' : ''} bought ${dstr(oldest)}${slices.length > 1 ? ' to ' + dstr(newest) : ''} — the oldest units go first, as the Income Tax Act requires.`,
            monthsToLongTerm: null };
    } else {
      r = taxOnRedemption({ taxBucket: c.taxBucket, purchaseDate: pd, saleDate: sd, proceeds, cost, slabRate: DB.settings.slabRate, ltcgExemptionUsedThisFY: ltcgUsedInFY(fy) });
    }
    $('#m_calc').innerHTML = `<div class="calcbox">
      <div><span>Redemption proceeds</span><span>${inr(proceeds)}</span></div>
      <div><span>Cost of those units (proportional)</span><span>${inr(cost)}</span></div>
      <div><span>Capital gain</span><span class="${r.gain >= 0 ? 'up' : 'down'}">${inr(r.gain)}</span></div>
      <hr>
      <div><span>Holding period</span><span>${r.heldMonths === null ? '—' : r.heldMonths + ' months'}</span></div>
      <div><span>Classification</span><span>${esc(r.term)}${r.rate ? ' @ ' + (r.rate * 100).toFixed(1) + '%' : ''}</span></div>
      <div><span>Taxable gain</span><span>${r.taxable === null ? '—' : inr(r.taxable)}</span></div>
      <div><span>Estimated tax (incl. 4% cess)</span><span>${r.tax === null ? '—' : inr(r.tax)}</span></div>
      <hr>
      <div><span><b>Net in your hand</b></span><span><b>${r.tax === null ? inr(proceeds) : inr(proceeds - r.tax)}</b></span></div>
      ${r.note ? `<div style="display:block;margin-top:7px" class="muted xs">${r.note}</div>` : ''}
      ${r.monthsToLongTerm ? `<div style="display:block;margin-top:5px" class="xs"><b>Waiting ${r.monthsToLongTerm} more month${r.monthsToLongTerm > 1 ? 's' : ''} would make this long-term.</b></div>` : ''}
    </div>
    ${slices && slices.length ? `<details class="tbl" open><summary>Which units get sold (FIFO)</summary><div class="tblwrap" style="margin-top:8px;max-height:190px"><table><thead><tr><th class="nos">Bought</th><th class="nos n">Units</th><th class="nos n">Cost</th><th class="nos n">Value now</th><th class="nos">Held</th></tr></thead><tbody>${slices.map(sl => { const m = monthsBetween(sl.date, sd); return `<tr><td>${dstr(sl.date)}</td><td class="n">${sl.units.toFixed(3)}</td><td class="n">${inr(sl.cost)}</td><td class="n">${inr(sl.units * nav)}</td><td>${m === null ? '—' : m + ' mo'}</td></tr>`; }).join('')}</tbody></table></div></details>` : ''}`;
    if (!$('#m_ramt').value) $('#m_ramt').value = Math.round(proceeds - (r.tax || 0));
    m._calc = { u, nav, proceeds, cost, r, sd, pd };
  }
  ['#m_units', '#m_nav', '#m_sdate', '#m_pdate'].forEach(s => $(s).addEventListener('input', recalc));
  $('#m_disp').addEventListener('change', e => { $('#m_reinvest').style.display = e.target.value === 'reinvest' ? 'block' : 'none'; });
  $('#m_target').addEventListener('change', e => { $('#m_newwrap').style.display = e.target.value ? 'none' : 'block'; });
  recalc();

  $('#m_go').addEventListener('click', () => {
    const { u, nav, proceeds, cost, r, sd, pd } = m._calc;
    if (!u || u <= 0) return toast('Enter the number of units.');
    if (!nav || nav <= 0) return toast('Enter the sale NAV.');
    const saleId = uid();
    let reinvestAmount = 0, reinvestTo = '';
    if ($('#m_disp').value === 'reinvest') {
      reinvestAmount = Math.min(parseFloat($('#m_ramt').value) || 0, proceeds);
      const tid = $('#m_target').value;
      if (tid) {
        const t = DB.holdings.find(x => x.id === tid);
        t.invested += reinvestAmount; t.market += reinvestAmount; reinvestTo = t.scheme;
        t.notes = (t.notes || '') + `\n+${inr(reinvestAmount)} on ${sd} from ${h.scheme}`;
      } else {
        const name = ($('#m_new').value || '').trim();
        if (!name) return toast('Name the fund you reinvested into.');
        reinvestTo = name;
        DB.holdings.push({ id: uid(), scheme: name, folio: '', source: 'SoA', units: 0, nav: 0, navDate: '', invested: reinvestAmount, market: reinvestAmount, purchaseDate: sd, status: 'held', notes: `Created from redemption of ${h.scheme}. Units/NAV fill in on your next statement upload.` });
      }
      DB.deployments.push({ id: uid(), date: sd, amount: reinvestAmount, toScheme: reinvestTo, saleId });
      DB.pool.push({ id: uid(), date: sd, amount: proceeds, sourceScheme: h.scheme, saleId });
    } else {
      DB.pool.push({ id: uid(), date: sd, amount: proceeds, sourceScheme: h.scheme, saleId });
    }

    DB.sales.push({
      id: saleId, holdingId: h.id, scheme: h.scheme, taxBucket: c.taxBucket,
      units: u, saleNav: nav, saleDate: sd, purchaseDate: pd,
      proceeds, cost, gain: r.gain, term: r.term, taxable: r.taxable, tax: r.tax,
      heldMonths: r.heldMonths, exemptionUsed: r.exemptionUsed || 0,
      reinvestAmount, reinvestTo,
    });

    if (LOTS.length) { h.lots = takeFIFO(LOTS, u, true); }
    h.units = Math.max(0, h.units - u);
    h.invested = Math.max(0, h.invested - cost);
    h.market = Math.max(0, h.market - proceeds);
    if (h.units < 0.001) { h.status = 'sold'; h.units = 0; h.invested = 0; h.market = 0; }
    save(); m.remove(); render();
    toast(`Exit recorded — ${inr(proceeds)} ${reinvestAmount ? 'reinvested' : 'added to the money pool'}.`);
  });
}

function editModal(id) {
  const h = id ? DB.holdings.find(x => x.id === id) : null;
  const c = h ? cls(h) : classify('');
  const cats = [...new Set(CATEGORIES.map(x => x[0]).concat(['Unclassified', 'Index — Thematic']))].sort();
  const m = modal(`<h3>${h ? 'Edit holding' : 'Add a fund manually'}</h3>
    <div class="sub">${h ? 'Overrides here stick through future statement uploads.' : 'For funds not in your CAS — PMS, NPS tier-2, an offline folio.'}</div>
    <label class="fld"><span>Scheme name</span><input id="e_name" value="${esc(h ? h.scheme : '')}"></label>
    <div class="row">
      <label class="fld"><span>Folio</span><input id="e_folio" value="${esc(h ? h.folio : '')}"></label>
      <label class="fld"><span>Purchase date</span><input id="e_pdate" type="date" value="${h ? (h.purchaseDate || '') : ''}"></label>
    </div>
    <div class="row">
      <label class="fld"><span>Units</span><input id="e_units" type="number" step="0.001" value="${h ? h.units : 0}"></label>
      <label class="fld"><span>NAV</span><input id="e_nav" type="number" step="0.0001" value="${h ? h.nav : 0}"></label>
    </div>
    <div class="row">
      <label class="fld"><span>Invested (cost)</span><input id="e_inv" type="number" step="1" value="${h ? Math.round(h.invested) : 0}"></label>
      <label class="fld"><span>Market value</span><input id="e_mkt" type="number" step="1" value="${h ? Math.round(h.market) : 0}"></label>
    </div>
    <div class="row">
      <label class="fld"><span>Category override</span><select id="e_cat"><option value="">Auto — ${esc(c.category)}</option>${cats.map(x => `<option ${h && h.clsOverride && h.clsOverride.category === x ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select></label>
      <label class="fld"><span>Plan override</span><select id="e_plan"><option value="">Auto — ${esc(c.plan)}</option><option ${h && h.clsOverride && h.clsOverride.plan === 'Direct' ? 'selected' : ''}>Direct</option><option ${h && h.clsOverride && h.clsOverride.plan === 'Regular' ? 'selected' : ''}>Regular</option></select></label>
      <label class="fld"><span>Tax treatment override</span><select id="e_tax"><option value="">Auto — ${esc(TAX_RULES[c.taxBucket].label)}</option><option value="equity" ${h && h.clsOverride && h.clsOverride.taxBucket === 'equity' ? 'selected' : ''}>Equity-oriented</option><option value="hybrid" ${h && h.clsOverride && h.clsOverride.taxBucket === 'hybrid' ? 'selected' : ''}>Hybrid / FoF</option><option value="debt" ${h && h.clsOverride && h.clsOverride.taxBucket === 'debt' ? 'selected' : ''}>Debt / specified MF</option></select></label>
    </div>
    <label class="fld"><span>Notes</span><textarea id="e_notes" rows="2">${esc(h ? (h.notes || '') : '')}</textarea></label>
    <label class="chk"><input type="checkbox" id="e_flag" ${h && h.sellIntent ? 'checked' : ''}> <span>Mark this fund to sell — collects it in the exit plan without selling anything</span></label>
    <div class="modal-foot">${h ? '<button class="btn danger" id="e_del">Delete holding</button>' : ''}<span class="spacer"></span><button class="btn" data-close>Cancel</button><button class="btn primary" id="e_save">Save</button></div>`);
  const $ = s => m.querySelector(s);
  $('#e_save').addEventListener('click', () => {
    const name = $('#e_name').value.trim(); if (!name) return toast('Scheme name is required.');
    const ov = {};
    if ($('#e_cat').value) { ov.category = $('#e_cat').value; }
    if ($('#e_plan').value) { ov.plan = $('#e_plan').value; ov.planCertain = true; }
    if ($('#e_tax').value) ov.taxBucket = $('#e_tax').value;
    const rec = h || { id: uid(), source: 'SoA', status: 'held' };
    Object.assign(rec, {
      scheme: name, folio: $('#e_folio').value.trim(),
      units: parseFloat($('#e_units').value) || 0, nav: parseFloat($('#e_nav').value) || 0,
      invested: parseFloat($('#e_inv').value) || 0, market: parseFloat($('#e_mkt').value) || 0,
      purchaseDate: $('#e_pdate').value, notes: $('#e_notes').value,
      clsOverride: Object.keys(ov).length ? ov : undefined,
      sellIntent: $('#e_flag').checked,
    });
    if (rec.sellIntent && !rec.sellMarkedAt) rec.sellMarkedAt = today();
    if (!h) DB.holdings.push(rec);
    save(); m.remove(); render(); toast('Saved.');
  });
  if (h) $('#e_del').addEventListener('click', () => {
    if (!confirm('Delete this holding? Recorded sales for it are kept.')) return;
    DB.holdings = DB.holdings.filter(x => x.id !== id); save(); m.remove(); render();
  });
}

function deployModal() {
  const bal = poolBalance();
  const opts = live().sort((a, b) => a.scheme.localeCompare(b.scheme));
  const m = modal(`<h3>Deploy from the money pool</h3><div class="sub">${inr(bal)} available</div>
    <div class="row">
      <label class="fld"><span>Into which fund?</span><select id="d_t"><option value="">— new fund (type below) —</option>${opts.map(o => `<option value="${o.id}">${esc(trunc(o.scheme, 46))}</option>`).join('')}</select></label>
      <label class="fld"><span>Amount</span><input id="d_a" type="number" value="${Math.round(bal)}"></label>
    </div>
    <label class="fld" id="d_nw"><span>New fund name</span><input id="d_n" placeholder="Scheme name"></label>
    <label class="fld"><span>Date</span><input id="d_d" type="date" value="${today()}"></label>
    <div class="modal-foot"><button class="btn" data-close>Cancel</button><button class="btn primary" id="d_go">Deploy</button></div>`);
  const $ = s => m.querySelector(s);
  $('#d_t').addEventListener('change', e => { $('#d_nw').style.display = e.target.value ? 'none' : 'block'; });
  $('#d_go').addEventListener('click', () => {
    const amt = parseFloat($('#d_a').value) || 0;
    if (amt <= 0 || amt > bal + 0.5) return toast('Amount must be between 0 and the pool balance.');
    const tid = $('#d_t').value; let name;
    if (tid) { const t = DB.holdings.find(x => x.id === tid); t.invested += amt; t.market += amt; name = t.scheme; }
    else {
      name = ($('#d_n').value || '').trim(); if (!name) return toast('Name the fund.');
      DB.holdings.push({ id: uid(), scheme: name, folio: '', source: 'SoA', units: 0, nav: 0, invested: amt, market: amt, purchaseDate: $('#d_d').value, status: 'held', notes: 'Deployed from money pool. Units/NAV fill in on your next statement upload.' });
    }
    DB.deployments.push({ id: uid(), date: $('#d_d').value, amount: amt, toScheme: name });
    save(); m.remove(); render(); toast(`${inr(amt)} deployed into ${trunc(name, 30)}.`);
  });
}

/* ============================================================
   IMPORT / MERGE
   ============================================================ */
function reviewModal(parsed) {
  const rows = parsed.holdings;
  if (!rows.length) { modal(`<h3>Nothing recognised</h3><div class="sub">The parser could not find holding rows in that file.</div><p class="sec xs">If this is a detailed CAS, try the summary CAS from MFCentral instead, or paste the text into the box on the Upload tab. You can also add funds manually from the Holdings tab.</p><div class="modal-foot"><button class="btn primary" data-close>OK</button></div>`); return; }
  const existing = new Map(DB.holdings.map(h => [(h.scheme + '|' + h.folio).toLowerCase(), h]));
  const t = rows.reduce((a, r) => ({ i: a.i + r.invested, m: a.m + r.market }), { i: 0, m: 0 });
  const newCount = rows.filter(r => !existing.has((r.scheme + '|' + r.folio).toLowerCase())).length;
  const missing = DB.holdings.filter(h => h.status !== 'sold' && !rows.some(r => (r.scheme + '|' + r.folio).toLowerCase() === (h.scheme + '|' + h.folio).toLowerCase()));

  const nTx = rows.reduce((a, r) => a + ((r.txns || []).length), 0);
  const nSales = rows.reduce((a, r) => a + ((r.realised || []).length), 0);
  const unknown = rows.filter(r => r.costKnown === false);
  const m = modal(`<h3>Review before importing</h3>
    <div class="sub">${parsed.meta.detailed ? 'Detailed statement' : 'Summary statement'} · ${rows.length} holdings${parsed.meta.asOn ? ' · as on ' + dstr(parsed.meta.asOn) : ''}. Check the totals against your PDF.</div>
    ${parsed.meta.detailed ? `<div class="alert good"><span class="ic">✦</span><div><b>${nTx} transactions found</b><span class="sec">This is the good statement. Purchase dates, FIFO cost basis, true XIRR and ${nSales} already-realised gain${nSales === 1 ? '' : 's'} will all be filled in automatically — no manual data entry.${unknown.length ? ` <b>${unknown.length} fund${unknown.length > 1 ? 's' : ''}</b> had units before ${dstr(parsed.meta.fromDate)}, so their opening cost is not in this file; ask MFCentral for a statement from 01-Jan-2000 to close that gap.` : ''}</span></div></div>` : ''}
    <div class="calcbox"><div><span>Holdings parsed</span><span>${rows.length}</span></div><div><span>Total invested</span><span>${inr(t.i)}</span></div><div><span>Total market value</span><span>${inr(t.m)}</span></div><hr><div><span>New funds</span><span>${newCount}</span></div><div><span>Existing funds to refresh</span><span>${rows.length - newCount}</span></div>${missing.length ? `<div><span class="down">In your tracker but not in this statement</span><span class="down">${missing.length}</span></div>` : ''}</div>
    ${missing.length ? `<p class="xs sec"><b>Not in this statement:</b> ${missing.map(h => esc(trunc(h.scheme, 34))).join('; ')}. They are kept and left untouched — if you redeemed them, record the exit from the Holdings tab so the tax and money pool are right.</p>` : ''}
    <div class="tblwrap" style="max-height:280px;margin-top:12px"><table><thead><tr><th class="nos">Scheme</th><th class="nos n">Units</th><th class="nos n">NAV</th><th class="nos n">Invested</th><th class="nos n">Market</th>${parsed.meta.detailed ? '<th class="nos n">Txns</th>' : ''}</tr></thead><tbody>
    ${rows.map(r => `<tr><td class="name">${esc(r.scheme)}${r.costKnown === false ? ' <span class="pill">cost ?</span>' : ''}</td><td class="n">${r.units.toLocaleString('en-IN', { maximumFractionDigits: 3 })}</td><td class="n">${r.nav ? r.nav.toFixed(4) : '—'}</td><td class="n">${inr(r.invested)}</td><td class="n">${inr(r.market)}</td>${parsed.meta.detailed ? `<td class="n">${(r.txns || []).length}</td>` : ''}</tr>`).join('')}
    </tbody></table></div>
    <div class="modal-foot"><button class="btn" data-close>Cancel</button><button class="btn primary" id="i_go">Import ${rows.length} holdings</button></div>`);
  m.querySelector('#i_go').addEventListener('click', () => { mergeImport(parsed); m.remove(); TAB = 'dashboard'; render(); });
}

function mergeImport(parsed) {
  const detailed = !!parsed.meta.detailed;
  const idx = new Map(DB.holdings.map(h => [(h.scheme + '|' + h.folio).toLowerCase(), h]));
  const byIsin = new Map(DB.holdings.filter(h => h.isin).map(h => [h.isin + '|' + h.folio, h]));
  const claimed = new Set();                       // one existing holding per imported row
  parsed.holdings.forEach(r => {
    const k = (r.scheme + '|' + r.folio).toLowerCase();
    const rPlan = classify(r.scheme).plan;
    let e = idx.get(k) || (r.isin ? byIsin.get(r.isin + '|' + r.folio) : null)
      // AMCs rename schemes ("… (formerly …)"), so fall back to folio + normalised name.
      // The plan must match too — one folio often holds both Direct and Regular of the
      // same fund, and those normalise to the same name.
      || DB.holdings.find(x => !claimed.has(x.id) && x.folio === r.folio && x.status !== 'sold'
        && (!r.isin || !x.isin || x.isin === r.isin)
        && fundKey(x.scheme) === fundKey(r.scheme)
        && cls(x).plan === rPlan);
    if (e) claimed.add(e.id);
    // A placeholder created by a reinvestment / pool deployment has no folio and no
    // units yet. When the real statement arrives, fold it in rather than duplicating.
    if (!e) {
      e = DB.holdings.find(h => !h.folio && h.units < 0.0001 && h.status !== 'sold'
        && fundKey(h.scheme) === fundKey(r.scheme));
      if (e) { e.folio = r.folio; e.scheme = r.scheme; idx.set(k, e); }
    }
    if (e) {
      e.units = r.units; e.nav = r.nav; e.navDate = r.navDate; e.market = r.market;
      if (r.isin) e.isin = r.isin;
      if (e.status === 'sold' && r.units > 0) e.status = 'held';
      if (detailed) {
        // a transaction-level statement is authoritative: it replaces guesses
        e.txns = r.txns; e.realised = r.realised; e.flows = r.flows;
        e.openingUnits = r.openingUnits; e.costKnown = r.costKnown; e.unknownUnits = r.unknownUnits;
        e.purchaseDate = r.purchaseDate || e.purchaseDate;
        e.invested = r.costKnown ? r.invested : (e.invested || r.invested);
        e.fifoCost = r.invested;
      } else {
        // never let a summary statement overwrite a FIFO cost derived from transactions
        if (r.invested) e.investedFromSummary = r.invested;
        if (!e.txns) e.invested = r.invested || e.invested;
        else if (e.costKnown !== false && !e.openingUnits) e.invested = r.invested || e.invested;
        if (!e.purchaseDate && r.purchaseDate) e.purchaseDate = r.purchaseDate;
      }
    } else {
      DB.holdings.push(Object.assign({ id: uid(), status: 'held', purchaseDate: r.purchaseDate || '' }, r));
    }
  });

  resolveUnknownCosts();
  importRealised();
  // Fold any leftover placeholder (no folio, no units — created by a reinvestment or a
  // pool deployment) into the real holding the statement now reports for that fund.
  const imported = new Set(parsed.holdings.map(r => (r.scheme + '|' + r.folio).toLowerCase()));
  DB.holdings.filter(h => !h.folio && h.units < 0.0001 && h.status !== 'sold').forEach(ph => {
    const real = DB.holdings.find(h => h !== ph && h.folio && h.status !== 'sold'
      && imported.has((h.scheme + '|' + h.folio).toLowerCase())
      && fundKey(h.scheme) === fundKey(ph.scheme));
    if (!real) return;
    if (!real.purchaseDate && ph.purchaseDate) real.purchaseDate = ph.purchaseDate;
    real.notes = [real.notes, ph.notes].filter(Boolean).join('\n');
    ph.status = 'merged'; ph.market = 0; ph.invested = 0;
  });
  DB.holdings = DB.holdings.filter(h => h.status !== 'merged');

  Object.assign(DB.meta, parsed.meta);
  const T = totals(live());
  const d = parsed.meta.asOn || today();
  DB.snapshots = DB.snapshots.filter(s => s.date !== d);
  DB.snapshots.push({ date: d, invested: T.invested, market: T.market, n: T.n });
  save();
  toast(`Imported — ${parsed.holdings.length} holdings, ${inr(T.market)} tracked.`);
}

/** Units held before the statement window have no cost in the file. When a summary
 *  statement supplies the total invested value, back out what those units must have
 *  cost so the whole ledger becomes complete. Works whichever order you upload in. */
function resolveUnknownCosts() {
  DB.holdings.forEach(h => {
    if (h.costKnown !== false || !h.txns || !h.openingUnits) return;
    const target = h.investedFromSummary;
    if (!target) return;
    const b = { openingUnits: h.openingUnits, txns: h.txns, closingUnits: h.units };
    const cpu = solveOpeningCPU(b, DB.meta.fromDate || h.purchaseDate, target);
    if (cpu == null) return;
    const f = buildLots(b, DB.meta.fromDate || h.purchaseDate, cpu);
    h.invested = f.heldCost; h.realised = f.realised; h.flows = f.flows;
    h.costKnown = true; h.openingCPU = cpu; h.costSolved = true; h.unknownUnits = 0;
  });
  // Past redemptions that sold pre-window units keep an unknowable cost even when the
  // units still held are fully priced — flag those separately.
  DB.holdings.forEach(h => {
    h.realisedUnknown = (h.realised || []).filter(r => !r.costKnown).length;
  });
}

/** Turn FIFO-matched redemptions from a detailed CAS into taxed sale records.
 *  Ids are deterministic, so re-importing the same statement never duplicates. */
function importRealised() {
  const existing = new Set(DB.sales.map(s => s.id));
  const rows = [];
  live().concat(DB.holdings.filter(h => h.status === 'sold')).forEach(h => {
    (h.realised || []).forEach(r => {
      rows.push({ h, r, id: 'cas:' + h.folio + ':' + (h.isin || h.scheme).slice(0, 14) + ':' + r.sellDate + ':' + r.buyDate + ':' + r.units.toFixed(3) });
    });
  });
  rows.sort((a, b) => a.r.sellDate.localeCompare(b.r.sellDate));

  const usedByFY = {};
  DB.sales.filter(s => !String(s.id).startsWith('cas:')).forEach(s => {
    if (s.taxBucket === 'equity' && s.term === 'LTCG') {
      const f = fyOf(s.saleDate); usedByFY[f] = (usedByFY[f] || 0) + (s.exemptionUsed || 0);
    }
  });

  let added = 0;
  rows.forEach(({ h, r, id }) => {
    const c = cls(h);
    const fy = fyOf(r.sellDate);
    const t = taxOnRedemption({
      taxBucket: c.taxBucket, purchaseDate: r.buyDate, saleDate: r.sellDate,
      proceeds: r.consideration, cost: r.cost == null ? 0 : r.cost,
      slabRate: DB.settings.slabRate, ltcgExemptionUsedThisFY: usedByFY[fy] || 0,
    });
    if (t.exemptionUsed) usedByFY[fy] = (usedByFY[fy] || 0) + t.exemptionUsed;
    const rec = {
      id, src: 'cas', holdingId: h.id, scheme: h.scheme, taxBucket: c.taxBucket,
      units: r.units, saleNav: r.price, saleDate: r.sellDate, purchaseDate: r.buyDate,
      proceeds: r.consideration, netProceeds: r.netProceeds,
      cost: r.cost == null ? null : r.cost, costKnown: r.costKnown,
      gain: r.cost == null ? null : t.gain, term: r.cost == null ? 'Cost unknown' : t.term,
      taxable: r.cost == null ? null : t.taxable, tax: r.cost == null ? null : t.tax,
      heldMonths: t.heldMonths, exemptionUsed: t.exemptionUsed || 0,
      reinvestAmount: 0, reinvestTo: '', note: r.desc,
    };
    const at = DB.sales.findIndex(s => s.id === id);
    if (at >= 0) DB.sales[at] = Object.assign({}, DB.sales[at], rec);
    else { DB.sales.push(rec); if (!existing.has(id)) added++; }
  });
  return added;
}

/** Per-fund XIRR from real transactions, when we have them. */
function holdingXIRR(h) {
  if (!h.flows || h.flows.length < 1) return null;
  const f = h.flows.slice();
  if (h.market > 0) f.push({ date: DB.meta.asOn || today(), amount: h.market });
  return xirr(f);
}

async function handleFile(f) {
  const st = document.getElementById('parsestatus');
  const say = (h) => { if (st) st.innerHTML = h; };
  say('<div class="alert"><span class="ic">◌</span><div><b>Reading ' + esc(f.name) + '…</b><span class="sec">Parsing locally in your browser.</span></div></div>');
  try {
    const ext = f.name.split('.').pop().toLowerCase();
    if (ext === 'pdf') {
      if (!window.pdfjsLib) throw new Error('The PDF engine did not load. It comes from a CDN, so you need to be online the first time. Alternatively paste the statement text into the box below.');
      const buf = await f.arrayBuffer();
      let doc;
      try { doc = await pdfjsLib.getDocument({ data: buf }).promise; }
      catch (e) {
        if (String(e && e.name) === 'PasswordException') {
          const pw = prompt('This statement is password-protected. Enter the password:');
          if (pw === null) { say(''); return; }
          doc = await pdfjsLib.getDocument({ data: buf, password: pw }).promise;
        } else throw e;
      }
      let text = '';
      for (let p = 1; p <= doc.numPages; p++) {
        const pg = await doc.getPage(p);
        const c = await pg.getTextContent();
        let last = null, line = '';
        c.items.forEach(it => {
          const y = it.transform[5];
          if (last !== null && Math.abs(y - last) > 2) { text += line + '\n'; line = ''; }
          line += (line && !line.endsWith(' ') && !it.str.startsWith(' ') ? ' ' : '') + it.str;
          last = y;
        });
        text += line + '\n\n';
      }
      const parsed = parseCASText(text);
      say('');
      reviewModal(parsed);
    } else if (ext === 'csv' || ext === 'txt') {
      const txt = await f.text();
      const parsed = ext === 'txt' && !txt.includes(',') ? parseCASText(txt) : parseTable(parseCSV(txt));
      say(parsed.error ? `<div class="alert critical"><span class="ic">✕</span><div><b>Could not read that file</b><span class="sec">${esc(parsed.error)}</span></div></div>` : '');
      if (!parsed.error) reviewModal(parsed);
    } else if (ext === 'xlsx' || ext === 'xls') {
      if (!window.XLSX) throw new Error('The spreadsheet engine did not load — it comes from a CDN, so you need to be online the first time. Save the sheet as CSV and try again.');
      const wb = XLSX.read(await f.arrayBuffer(), { type: 'array', cellDates: true });
      let best = { holdings: [] };
      for (const n of wb.SheetNames) {
        const rows = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: '', raw: true });
        const p = parseTable(rows);
        if (p.holdings.length > best.holdings.length) best = p;
      }
      say(best.holdings.length ? '' : '<div class="alert critical"><span class="ic">✕</span><div><b>No holdings found</b><span class="sec">The sheet needs a header row with at least a scheme/fund-name column plus units, NAV or market value.</span></div></div>');
      if (best.holdings.length) reviewModal(best);
    } else throw new Error('Unsupported file type: .' + ext);
  } catch (e) {
    say(`<div class="alert critical"><span class="ic">✕</span><div><b>Could not read that file</b><span class="sec">${esc(e.message || String(e))}</span></div></div>`);
  }
}

/* ============================================================
   EVENT WIRING
   ============================================================ */
function wire() {
  const V = document.getElementById('view');
  V.querySelectorAll('[data-goto]').forEach(b => b.onclick = () => {
    TAB = b.dataset.goto;
    if (b.dataset.poolview) POOLVIEW = b.dataset.poolview;
    render(); window.scrollTo(0, 0);
  });
  V.querySelectorAll('[data-poolview]:not([data-goto])').forEach(b => b.onclick = () => { POOLVIEW = b.dataset.poolview; render(); });
  // Toggling in place rather than re-rendering: a 22-row table would otherwise
  // jump back to the top every time you flag something.
  V.querySelectorAll('[data-flag]').forEach(b => b.onclick = () => {
    const h = DB.holdings.find(x => x.id === b.dataset.flag); if (!h) return;
    h.sellIntent = !h.sellIntent;
    if (h.sellIntent) h.sellMarkedAt = today(); else delete h.sellNote;
    save();
    b.classList.toggle('on', !!h.sellIntent);
    b.setAttribute('aria-pressed', String(!!h.sellIntent));
    b.title = h.sellIntent ? 'Marked to sell — click to unmark' : 'Mark this fund to sell';
    const row = b.closest('tr'); if (row) row.classList.toggle('is-marked', !!h.sellIntent);
    const nameCell = row && row.querySelector('td.name');
    if (nameCell) {
      const pill = nameCell.querySelector('.pill.mark');
      if (h.sellIntent && !pill) {
        const sub = nameCell.querySelector('div');
        const el = document.createElement('span'); el.className = 'pill mark'; el.textContent = 'to sell';
        if (sub) nameCell.insertBefore(el, sub); else nameCell.appendChild(el);
      }
      if (!h.sellIntent && pill) pill.remove();
    }
    refreshMarkBanner();
    updateTabs();
  });
  V.querySelectorAll('[data-unflag]').forEach(b => b.onclick = () => {
    const h = DB.holdings.find(x => x.id === b.dataset.unflag); if (!h) return;
    h.sellIntent = false; delete h.sellNote; save(); render(); toast('Unmarked');
  });
  V.querySelectorAll('[data-note]').forEach(b => b.onclick = () => {
    const h = DB.holdings.find(x => x.id === b.dataset.note); if (!h) return;
    const m = modal(`<h3>Why are you selling this?</h3><div class="sub">${esc(trunc(h.scheme, 54))}</div>
      <label class="fld"><span>Your reason — it shows on the exit plan so future-you remembers</span><textarea id="n_t" rows="3" placeholder="e.g. Regular plan, switching to Direct; or duplicate of my other flexi cap">${esc(h.sellNote || '')}</textarea></label>
      <div class="modal-foot"><button class="btn" data-close>Cancel</button><button class="btn primary" id="n_go">Save</button></div>`);
    m.querySelector('#n_go').onclick = () => { h.sellNote = m.querySelector('#n_t').value.trim(); save(); m.remove(); render(); };
  });
  V.querySelectorAll('[data-goholding]').forEach(b => b.onclick = () => {
    FILTER = { q: '', cat: '', plan: '', status: 'held' };
    const h = DB.holdings.find(x => x.id === b.dataset.goholding);
    if (h) FILTER.q = h.scheme.slice(0, 24);
    TAB = 'holdings'; render(); window.scrollTo(0, 0);
  });
  V.querySelectorAll('th[data-sort]').forEach(t => t.onclick = () => { const k = t.dataset.sort; SORT = { key: k, dir: SORT.key === k ? -SORT.dir : -1 }; render(); });
  V.querySelectorAll('[data-sell]').forEach(b => b.onclick = () => sellModal(b.dataset.sell));
  V.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => editModal(b.dataset.edit));
  V.querySelectorAll('[data-txns]').forEach(b => b.onclick = () => txnsModal(b.dataset.txns));
  V.querySelectorAll('[data-lots]').forEach(b => b.onclick = () => lotsModal(b.dataset.lots));
  // purchase date edits update in place — re-rendering here would steal focus mid-typing
  V.querySelectorAll('.pdate').forEach(i => i.onchange = () => {
    const h = DB.holdings.find(x => x.id === i.dataset.id); if (!h) return;
    h.purchaseDate = i.value; save();
    const row = i.closest('tr'), cell = row && row.children[10];
    if (cell) {
      const r = h.purchaseDate ? cagr(h.invested, h.market, h.purchaseDate, today()) : null;
      cell.innerHTML = r === null ? '<span class="muted">—</span>' : pct(r * 100, 1);
    }
  });
  V.querySelectorAll('[data-delsale]').forEach(b => b.onclick = () => {
    if (!confirm('Undo this exit? The units are NOT restored to the holding — re-import your statement or edit the holding to fix units.')) return;
    const id = b.dataset.delsale;
    DB.sales = DB.sales.filter(s => s.id !== id);
    DB.pool = DB.pool.filter(p => p.saleId !== id);
    DB.deployments = DB.deployments.filter(p => p.saleId !== id);
    save(); render();
  });
  V.querySelectorAll('[data-delpool]').forEach(b => b.onclick = () => { DB.pool = DB.pool.filter(p => p.id !== b.dataset.delpool); save(); render(); });
  V.querySelectorAll('[data-deldep]').forEach(b => b.onclick = () => { DB.deployments = DB.deployments.filter(p => p.id !== b.dataset.deldep); save(); render(); });
  document.querySelectorAll('[data-theme-set]').forEach(b => b.onclick = () => {
    const v = b.dataset.themeSet;
    if (v === 'auto') { document.documentElement.removeAttribute('data-theme'); localStorage.removeItem('mft.theme'); }
    else { document.documentElement.setAttribute('data-theme', v); localStorage.setItem('mft.theme', v); }
  });

  V.querySelectorAll('[data-projyears]').forEach(b => b.onclick = () => { DB.settings.projYears = +b.dataset.projyears; save(); render(); });

  const g = id => V.querySelector('#' + id);
  const projField = (id, key, transform) => {
    const el = g(id); if (!el) return;
    el.onchange = () => { DB.settings[key] = transform ? transform(el.value) : (parseFloat(el.value) || 0); save(); render(); };
  };
  projField('p_monthly', 'projMonthly', v => Math.max(0, parseFloat(v) || 0));
  projField('p_step', 'projStepUp', v => Math.max(0, Math.min(50, parseFloat(v) || 0)));
  projField('p_ret', 'projReturn', v => Math.max(0, Math.min(40, parseFloat(v) || 0)));
  projField('p_infl', 'inflation', v => Math.max(0, Math.min(25, parseFloat(v) || 0)));
  if (g('p_reset')) g('p_reset').onclick = () => {
    DB.settings.projMonthly = null; DB.settings.projReturn = null; save(); render();
    toast('Back to your detected SIP and asset-mix return.');
  };
  if (g('fq')) { g('fq').oninput = e => { FILTER.q = e.target.value; clearTimeout(window._t); window._t = setTimeout(render, 260); }; }
  ['fcat:cat', 'fplan:plan', 'fstat:status'].forEach(p => { const [id, k] = p.split(':'); if (g(id)) g(id).onchange = e => { FILTER[k] = e.target.value; render(); }; });
  if (g('addManual')) g('addManual').onclick = () => editModal(null);
  if (g('deployBtn')) g('deployBtn').onclick = deployModal;
  if (g('addPool')) g('addPool').onclick = () => {
    const m = modal(`<h3>Add cash to the money pool</h3><div class="sub">Bonus, dividend, matured FD, or a redemption you did outside this tracker.</div>
      <div class="row"><label class="fld"><span>Amount</span><input id="p_a" type="number"></label><label class="fld"><span>Date</span><input id="p_d" type="date" value="${today()}"></label></div>
      <label class="fld"><span>Where it came from</span><input id="p_n" placeholder="e.g. Annual bonus"></label>
      <div class="modal-foot"><button class="btn" data-close>Cancel</button><button class="btn primary" id="p_go">Add</button></div>`);
    m.querySelector('#p_go').onclick = () => {
      const a = parseFloat(m.querySelector('#p_a').value) || 0; if (a <= 0) return toast('Enter an amount.');
      DB.pool.push({ id: uid(), date: m.querySelector('#p_d').value, amount: a, note: m.querySelector('#p_n').value || 'Manual addition' });
      save(); m.remove(); render();
    };
  };

  // upload
  const drop = g('drop'), file = g('file');
  if (drop) {
    drop.onclick = () => file.click();
    file.onchange = e => { if (e.target.files[0]) handleFile(e.target.files[0]); };
    ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
    drop.addEventListener('drop', e => { if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]); });
  }
  if (g('parsePaste')) g('parsePaste').onclick = () => {
    const t = g('pastebox').value;
    if (!t.trim()) return toast('Paste the statement text first.');
    reviewModal(parseCASText(t));
  };

  // settings
  if (g('saveSettings')) g('saveSettings').onclick = () => {
    DB.settings.slabRate = parseFloat(g('s_slab').value);
    DB.settings.assumedReturn = (parseFloat(g('s_ret').value) || 12) / 100;
    DB.settings.idleAlertDays = parseInt(g('s_idle').value) || 30;
    DB.settings.concentrationPct = parseInt(g('s_conc').value) || 25;
    DB.settings.smallHoldingRs = parseInt(g('s_small').value) || 10000;
    DB.settings.maxFundsTarget = parseInt(g('s_max').value) || 12;
    save(); render(); toast('Settings saved.');
  };
  if (g('openCloud')) g('openCloud').onclick = () => cloudModal();
  if (g('exportJson')) g('exportJson').onclick = () => dl(new Blob([JSON.stringify(DB, null, 2)], { type: 'application/json' }), `mftracker-backup-${today()}.json`);
  if (g('exportCsv')) g('exportCsv').onclick = () => {
    const head = ['Scheme', 'Folio', 'Category', 'AMC', 'Plan', 'Asset class', 'Units', 'NAV', 'NAV date', 'Purchase date', 'Invested', 'Market value', 'Gain', 'Gain %', 'Status'];
    const rows = DB.holdings.map(h => { const c = cls(h); return [h.scheme, h.folio, c.category, c.amc, c.plan, c.assetClass, h.units, h.nav, h.navDate, h.purchaseDate || '', h.invested.toFixed(2), h.market.toFixed(2), (h.market - h.invested).toFixed(2), h.invested ? (((h.market - h.invested) / h.invested) * 100).toFixed(2) : '', h.status || 'held']; });
    const csv = [head, ...rows].map(r => r.map(c => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    dl(new Blob(['﻿' + csv], { type: 'text/csv' }), `mftracker-holdings-${today()}.csv`);
  };
  if (g('importJson')) g('importJson').onclick = () => g('importFile').click();
  if (g('importFile')) g('importFile').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const d = JSON.parse(await f.text());
      if (!d.holdings) throw new Error('Not a tracker backup.');
      if (!confirm('Replace everything currently in the tracker with this backup?')) return;
      DB = Object.assign(structuredClone(DEFAULTS), d, { settings: Object.assign({}, DEFAULTS.settings, d.settings || {}) });
      save(); render(); toast('Backup restored.');
    } catch (err) { toast('Could not read that backup: ' + err.message); }
  };
  if (g('wipe')) g('wipe').onclick = () => {
    if (!confirm('Erase every holding, sale and money-pool entry? This cannot be undone. Download a backup first.')) return;
    DB = structuredClone(DEFAULTS); save(); render(); toast('Cleared.');
  };

  document.querySelectorAll('[data-close]').forEach(b => b.onclick = e => e.target.closest('.mask').remove());
}
/** Keep the "N marked to sell" banner and the tab badge honest without a full re-render. */
function refreshMarkBanner() {
  const box = document.getElementById('markBanner');
  if (!box) return;
  const f = marked();
  box.innerHTML = f.length ? markBannerHTML(f) : '';
}
function markBannerHTML(f) {
  return `<div class="alert serious"><span class="ic">⚑</span><div><b>${f.length} fund${f.length > 1 ? 's' : ''} marked to sell — ${inrC(totals(f).market)}</b><span class="sec">Marking is just an intention; nothing is sold and no tax is recorded. The exit plan works out what each one costs to leave, which lots go first, and what to switch into.</span><div style="margin-top:9px"><button class="btn sm primary" id="gotoExits">Open the exit plan →</button></div></div></div>`;
}

function dl(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}

/* boot */
document.addEventListener('click', e => {
  if (e.target.matches('[data-close]')) { const m = e.target.closest('.mask'); if (m) m.remove(); }
  if (e.target.id === 'gotoExits') { TAB = 'pool'; POOLVIEW = 'exits'; render(); window.scrollTo(0, 0); }
});
(function boot() {
  const t = localStorage.getItem('mft.theme');
  if (t) document.documentElement.setAttribute('data-theme', t);
  if (!DB.holdings.length) TAB = 'upload';
  render();
  // optional, and only when a Firebase config was built in
  if (typeof cloudConfigured === 'function' && cloudConfigured()) cloudInit();
})();
