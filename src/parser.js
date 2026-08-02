/* ============================================================
   CAS / statement parser
   Handles: MFCentral + CAMS/KFintech "Consolidated Account Summary" PDFs,
            CAMS/Karvy detailed CAS, and generic Excel/CSV holding sheets.
   ============================================================ */

const MONTHS = { jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11 };

function num(s) {
  if (s === undefined || s === null) return 0;
  if (typeof s === 'number') return s;
  let t = String(s).trim();
  let neg = /^\(.*\)$/.test(t) || /^-/.test(t);
  t = t.replace(/[()₹Rs.\s]/gi, m => (m === '.' ? '.' : '')).replace(/,/g, '').replace(/[^0-9.\-]/g, '');
  let v = parseFloat(t);
  if (!isFinite(v)) return 0;
  v = Math.abs(v);
  return neg ? -v : v;
}

/** '27-Jul-2026' | '27/07/2026' | '2026-07-27' -> 'YYYY-MM-DD' */
function normDate(s) {
  if (!s) return '';
  if (s instanceof Date && !isNaN(s)) return s.toISOString().slice(0, 10);
  const t = String(s).trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{1,2})[-\/\s]([A-Za-z]{3,})[-\/\s](\d{2,4})$/);
  if (m) {
    const mo = MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (mo === undefined) return '';
    let y = +m[3]; if (y < 100) y += 2000;
    return `${y}-${String(mo + 1).padStart(2, '0')}-${String(+m[1]).padStart(2, '0')}`;
  }
  m = t.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{2,4})$/);
  if (m) {
    let y = +m[3]; if (y < 100) y += 2000;
    return `${y}-${String(+m[2]).padStart(2, '0')}-${String(+m[1]).padStart(2, '0')}`;
  }
  return '';
}

/* ---------- scheme-name cleanup ---------- */
const NAME_ANCHORS = [
  /NAV\s*Date\s+NAV\b/gi,
  /Folio\s*No\.?\s*NAV\b/gi,
  /Client\s*Id\s*NAV\b/gi,
  /Scheme\s*Details/gi,
  /Client\s*Id/gi,
  /Folio\s*No\.?/gi,
  /Balance\s*Units/gi,
  /Page\s+\d+\s+of\s+\d+/gi,
  /Demat\s+Holdings/gi,
  /SoA\s+Holdings/gi,
  /Total\s+[\d,]+\.\d{2}/gi,
  /\(Absolute\)/gi,
  /\(INR\)/gi,
  /Gain\s*\/\s*Loss/gi,
  /Allocation by Asset Class/gi,
  /Consolidated Account Summary/gi,
  /MFCentralCASSummary\S*/gi,
  /Email\s*:\s*\S+/gi,
  /Mobile\s*:\s*\d+/gi,
  /PAN\s*:\s*[A-Z]{5}\d{4}[A-Z]/gi,
];

function cleanSchemeName(raw) {
  let s = String(raw || '').replace(/\s+/g, ' ').trim();
  let cut = 0;
  for (const re of NAME_ANCHORS) {
    re.lastIndex = 0; let m, last = -1;
    while ((m = re.exec(s)) !== null) { last = m.index + m[0].length; if (m.index === re.lastIndex) re.lastIndex++; }
    if (last > cut) cut = last;
  }
  s = s.slice(cut);
  s = s.replace(/^[\s\-–—:|,.]+/, '').replace(/[\s\-–—:|,]+$/, '').trim();
  // strip any header words left over from a column order the anchors didn't cover
  const LEFTOVER = /^(NAV\s*Date|NAV|Balance\s*Units|Units|Folio\s*No\.?|Client\s*Id|Scheme\s*Details|Date|Total|\(INR\)|\(Absolute\)|Invested\s*Value|Market\s*Value|Gain\s*\/\s*Loss|Balance)\b[\s:.\-]*/i;
  for (let i = 0; i < 12 && LEFTOVER.test(s); i++) s = s.replace(LEFTOVER, '');
  // drop a stray leading fragment of address / % noise
  s = s.replace(/^\d[\d.,%\s]*/, '').trim();
  return s.trim();
}

/* ---------- the record head ----------
   invested | market | gain(abs) | (gain%)   — this quartet is stable across CAS layouts.
   Everything after it (folio, units, NAV date, NAV) is emitted in a different column
   order by different CAS generators, so those are classified by token SHAPE below
   rather than by position.                                                         */
const HEAD_RE = new RegExp(
  '(?<![\\d,.\\-])([\\d,]+\\.\\d{2})' +        // invested
  '\\s+([\\d,]+\\.\\d{2})' +                    // market
  '\\s+(\\(?-?[\\d,]+\\.\\d{2}\\)?)' +          // gain, absolute
  '\\s*\\(\\s*([+-]?[\\d.]+)\\s*%\\s*\\)',      // gain, percent
  'g'
);

const T_DATE = /^\d{1,2}[-\/][A-Za-z]{3}[-\/]\d{2,4}$/;
const T_DEC = /^[\d,]*\.\d+$/;                  // units and NAV always carry decimals
const T_FOLIO = /^[A-Za-z0-9][A-Za-z0-9\/-]*$/; // folio / client id — no decimal point

/** Read the trailing fields of a row whatever order the CAS emits them in.
 *  Also reports how many characters it consumed, so the caller knows where the
 *  next scheme name starts. */
function readTail(after) {
  const re = /\S+/g;
  const nums = [], out = { folio: '', navDate: '', consumed: 0 };
  let m, taken = 0;
  while (taken < 4 && (m = re.exec(after)) !== null) {
    const t = m[0];
    if (T_DATE.test(t)) { if (out.navDate) break; out.navDate = t; }
    else if (T_DEC.test(t)) { if (nums.length >= 2) break; nums.push(t); }
    else if (T_FOLIO.test(t) && !/^[A-Za-z]+$/.test(t) && !out.folio) { out.folio = t; }
    else break;                                  // a word — we have run into the next row
    taken++; out.consumed = m.index + t.length;
  }
  if (nums.length < 2) return null;
  out.units = nums[0];                           // units always precede NAV
  out.nav = nums[nums.length - 1];
  return out;
}

function parseSummaryCAS(rawText) {
  const text = String(rawText || '').replace(/\r/g, '\n');
  const flat = text.replace(/[\t ]+/g, ' ').replace(/\n/g, ' \n ');
  const holdings = [];
  let lastEnd = 0, m;
  HEAD_RE.lastIndex = 0;
  while ((m = HEAD_RE.exec(flat)) !== null) {
    const tail = readTail(flat.slice(HEAD_RE.lastIndex, HEAD_RE.lastIndex + 160));
    if (!tail) continue;                         // not a holding row — leave lastEnd alone
    const name = cleanSchemeName(flat.slice(lastEnd, m.index));
    lastEnd = HEAD_RE.lastIndex + tail.consumed; // skip the tail we just consumed
    if (!name || name.length < 4) continue;
    if (/^(total|grand total)$/i.test(name)) continue;
    holdings.push({
      scheme: name,
      folio: tail.folio,
      source: /^\d{8}-\d{6,}$/.test(tail.folio) ? 'Demat' : 'SoA',
      units: num(tail.units),
      nav: num(tail.nav),
      navDate: normDate(tail.navDate),
      invested: num(m[1]),
      market: num(m[2]),
      gain: num(m[3]),
      gainPct: parseFloat(m[4]),
    });
  }
  return holdings;
}

/** Master entry point for raw PDF text. */
function parseCASText(rawText) {
  // A detailed (transaction-level) statement is worth far more than a summary,
  // so prefer it whenever the tell-tale balance lines are present.
  if (/Closing\s+Unit\s+Balance/i.test(rawText) && typeof parseDetailedStatement === 'function') {
    const d = parseDetailedStatement(rawText);
    if (d.holdings.length) return d;
  }
  let rows = parseSummaryCAS(rawText);
  // meta
  const meta = {};
  const pan = rawText.match(/PAN\s*:?\s*([A-Z]{5}\d{4}[A-Z])/i); if (pan) meta.pan = pan[1].toUpperCase();
  const asOn = rawText.match(/As on Date\s*:?\s*(\d{1,2}-[A-Za-z]{3}-\d{2,4})/i);
  if (asOn) meta.asOn = normDate(asOn[1]);
  else {
    const d = rows.map(r => r.navDate).filter(Boolean).sort();
    if (d.length) meta.asOn = d[d.length - 1];
  }
  // dedupe identical scheme+folio (same fund listed twice)
  const seen = new Map();
  for (const r of rows) {
    const k = (r.scheme + '|' + r.folio).toLowerCase();
    if (seen.has(k)) {
      const p = seen.get(k);
      p.units += r.units; p.invested += r.invested; p.market += r.market; p.gain += r.gain;
    } else seen.set(k, r);
  }
  return { holdings: [...seen.values()], meta };
}

/* ---------- generic table (Excel / CSV) ---------- */
const COLMAP = [
  ['scheme',   [/scheme/i, /fund\s*name/i, /^name$/i, /security/i, /instrument/i]],
  ['folio',    [/folio/i, /client\s*id/i, /account\s*no/i]],
  ['units',    [/unit/i, /balance\s*qty/i, /quantity/i, /^qty$/i]],
  ['nav',      [/^nav$/i, /nav\b(?!.*date)/i, /price/i]],
  ['navDate',  [/nav\s*date/i, /as\s*on/i, /valuation\s*date/i, /^date$/i]],
  ['invested', [/invest(ed)?\s*(value|amount|cost)?/i, /cost/i, /purchase\s*value/i, /amount\s*invested/i]],
  ['market',   [/market\s*(value|val)/i, /current\s*(value|val)/i, /valuation/i, /present\s*value/i]],
  ['purchaseDate', [/purchase\s*date/i, /buy\s*date/i, /investment\s*date/i, /first\s*(purchase|invest)/i]],
];

function detectHeaderRow(rows) {
  for (let i = 0; i < Math.min(rows.length, 30); i++) {
    const cells = (rows[i] || []).map(c => String(c ?? '').trim()).filter(Boolean);
    if (cells.length < 3) continue;
    let hits = 0;
    for (const [, pats] of COLMAP) if (cells.some(c => pats.some(p => p.test(c)))) hits++;
    if (hits >= 3) return i;
  }
  return -1;
}

function parseTable(rows) {
  const hIdx = detectHeaderRow(rows);
  if (hIdx < 0) return { holdings: [], meta: {}, error: 'Could not find a header row with recognisable columns.' };
  const header = (rows[hIdx] || []).map(c => String(c ?? '').trim());
  const map = {};
  for (const [key, pats] of COLMAP) {
    const j = header.findIndex(c => c && pats.some(p => p.test(c)));
    if (j >= 0 && map[key] === undefined) map[key] = j;
  }
  if (map.scheme === undefined) return { holdings: [], meta: {}, error: 'No scheme/fund-name column found.' };
  const holdings = [];
  for (let i = hIdx + 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const scheme = String(r[map.scheme] ?? '').replace(/\s+/g, ' ').trim();
    if (!scheme || /^(total|grand total|sub ?total)/i.test(scheme)) continue;
    if (!/[A-Za-z]{3}/.test(scheme)) continue;
    const h = {
      scheme,
      folio: map.folio !== undefined ? String(r[map.folio] ?? '').trim() : '',
      source: 'SoA',
      units: num(r[map.units]),
      nav: num(r[map.nav]),
      navDate: map.navDate !== undefined ? normDate(r[map.navDate]) : '',
      invested: num(r[map.invested]),
      market: num(r[map.market]),
      purchaseDate: map.purchaseDate !== undefined ? normDate(r[map.purchaseDate]) : '',
    };
    if (!h.market && h.units && h.nav) h.market = h.units * h.nav;
    if (!h.units && h.market && h.nav) h.units = h.market / h.nav;
    if (!h.market && !h.units && !h.invested) continue;
    h.gain = h.market - h.invested;
    h.gainPct = h.invested ? (h.gain / h.invested) * 100 : 0;
    holdings.push(h);
  }
  return { holdings, meta: {} };
}

function parseCSV(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c === '\r') { /* skip */ }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

if (typeof module !== 'undefined') module.exports = { parseCASText, parseSummaryCAS, parseTable, parseCSV, num, normDate, cleanSchemeName };
