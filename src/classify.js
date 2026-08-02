/* ============================================================
   Scheme classifier — AMC, category, market-cap, asset class,
   plan (Direct/Regular), option (Growth/IDCW), tax bucket.
   Rules are name-based; every field is user-overridable in the UI.
   ============================================================ */

const AMCS = [
  ['SBI', /\bSBI\b/i], ['HDFC', /\bHDFC\b/i], ['ICICI Prudential', /ICICI/i],
  ['Nippon India', /nippon|reliance mf/i], ['Axis', /\baxis\b/i], ['Kotak', /\bkotak\b/i],
  ['Aditya Birla SL', /aditya birla|\bABSL\b|birla sun/i], ['UTI', /\bUTI\b/i],
  ['DSP', /\bDSP\b/i], ['Mirae Asset', /mirae/i], ['Franklin Templeton', /franklin|templeton/i],
  ['Tata', /\btata\b/i], ['Canara Robeco', /canara/i], ['Invesco', /invesco/i],
  ['quant', /\bquant\b/i], ['PPFAS', /parag parikh|PPFAS/i], ['Motilal Oswal', /motilal/i],
  ['Bandhan', /bandhan|\bIDFC\b/i], ['Edelweiss', /edelweiss/i], ['HSBC', /\bHSBC\b/i],
  ['Union', /\bunion\b/i], ['Mahindra Manulife', /mahindra/i], ['PGIM India', /\bPGIM\b/i],
  ['Sundaram', /sundaram/i], ['LIC MF', /\bLIC\b/i], ['JM Financial', /\bJM\b/i],
  ['Baroda BNP Paribas', /baroda|BNP/i], ['Quantum', /quantum/i], ['WhiteOak', /whiteoak|white oak/i],
  ['360 ONE', /360 ?ONE|IIFL/i], ['Groww', /\bgroww\b/i], ['Navi', /\bnavi\b/i],
  ['Bajaj Finserv', /bajaj/i], ['ITI', /\bITI\b/i], ['Samco', /samco/i],
  ['Trust MF', /\btrust\b/i], ['Shriram', /shriram/i], ['NJ', /\bNJ\b/i], ['Helios', /helios/i],
  ['Zerodha', /zerodha/i], ['Old Bridge', /old bridge/i], ['Unifi', /unifi/i], ['Angel One', /angel one/i],
];

/* order matters — most specific first */
const CATEGORIES = [
  // Commodity / international
  ['Silver ETF/FoF',      /silver/i,                                   'Commodity', '',        'debt'],
  ['Gold ETF/FoF',        /\bgold\b/i,                                 'Commodity', '',        'debt'],
  ['International',       /\b(US|global|international|nasdaq|s&p 500|world|china|emerging market|greater china|hang seng|europe)\b/i, 'International', '', 'debt'],
  // Debt
  ['Liquid / Overnight',  /liquid|overnight|money market|ultra short/i,'Debt', '',              'debt'],
  ['Debt — Gilt',         /\bgilt\b|\bg-?sec\b|government securit/i,   'Debt', '',              'debt'],
  ['Debt — Credit Risk',  /credit risk/i,                              'Debt', '',              'debt'],
  ['Debt — Corp Bond',    /corporate bond|banking (and|&) psu|psu debt/i,'Debt','',             'debt'],
  ['Debt — Duration',     /(short|low|medium|long|dynamic) duration|short term|income fund|floater|floating rate/i, 'Debt', '', 'debt'],
  // Hybrid
  ['Arbitrage',           /arbitrage/i,                                'Hybrid', '',            'equity'],
  ['Equity Savings',      /equity savings/i,                           'Hybrid', '',            'hybrid'],
  ['Aggressive Hybrid',   /aggressive hybrid|equity (and|&) debt|balanced fund/i, 'Hybrid','',  'equity'],
  ['Balanced Advantage',  /balanced advantage|\bBAF\b|dynamic asset alloc/i, 'Hybrid','',       'equity'],
  ['Conservative Hybrid', /conservative hybrid|regular savings|MIP\b/i,'Hybrid','',             'debt'],
  ['Multi Asset',         /multi ?asset/i,                             'Hybrid', '',            'hybrid'],
  // Solution / passive
  ['Retirement / Children',/retirement|children|child/i,               'Equity', 'Multi',       'equity'],
  ['Index — Broad',        /nifty (50|100|200|500|next 50|midcap|smallcap)|sensex|BSE (100|200|500|select)|index fund|index plan/i, 'Equity', 'Index', 'equity'],
  ['ETF',                 /\bETF\b/i,                                  'Equity', 'Index',       'equity'],
  // Equity — sectoral/thematic
  ['Sectoral / Thematic', /defence|pharma|health ?care|banking (and|&) financial|financial services|technology|\bIT fund\b|digital|infrastructure|\bPSU\b|manufactur|consumption|business cycle|transport|energy|power|auto|realty|housing|innovation|special opportunit|\bMNC\b|\bESG\b|quality|rural|tourism|EV\b|commodit/i, 'Equity', 'Thematic', 'equity'],
  // Equity — style/cap
  ['ELSS (Tax Saver)',    /\bELSS\b|tax saver|tax ?relief|long term equity/i, 'Equity','Multi', 'equity'],
  ['Small Cap',           /small ?cap/i,                               'Equity', 'Small',       'equity'],
  ['Mid Cap',             /mid ?cap(?! ?& ?small)/i,                   'Equity', 'Mid',         'equity'],
  ['Large & Mid Cap',     /large ?(and|&) ?mid|\bemerging equit/i,     'Equity', 'Large & Mid', 'equity'],
  ['Large Cap',           /large ?cap|bluechip|blue ?chip|top 100/i,   'Equity', 'Large',       'equity'],
  ['Flexi Cap',           /flexi ?cap/i,                               'Equity', 'Flexi',       'equity'],
  ['Multi Cap',           /multi ?cap/i,                               'Equity', 'Multi',       'equity'],
  ['Focused',             /focus/i,                                    'Equity', 'Multi',       'equity'],
  ['Value / Contra',      /\bvalue\b|contra|dividend yield/i,          'Equity', 'Multi',       'equity'],
  ['Factor / Smart Beta', /multi ?factor|momentum|alpha|low vol|quality 30/i, 'Equity','Multi', 'equity'],
  ['Opportunities',       /opportunit/i,                               'Equity', 'Multi',       'equity'],
  ['Fund of Funds',       /\bFOF\b|fund of fund/i,                     'Hybrid', '',            'hybrid'],
];

function classify(scheme) {
  const s = String(scheme || '');
  let amc = 'Other';
  for (const [n, re] of AMCS) if (re.test(s)) { amc = n; break; }

  let category = 'Unclassified', assetClass = 'Equity', cap = '', taxBucket = 'equity';
  for (const [name, re, ac, cp, tb] of CATEGORIES) {
    if (re.test(s)) { category = name; assetClass = ac; cap = cp; taxBucket = tb; break; }
  }
  // FoF override: an equity FoF stays equity-taxed only if it's a domestic-equity FoF
  if (/\bFOF\b|fund of fund/i.test(s) && category !== 'Fund of Funds') {
    if (/aggressive hybrid|equity/i.test(s)) { taxBucket = 'hybrid'; }
  }

  // a thematic/sectoral index fund is not a broad-market index fund
  const SECTORAL = CATEGORIES.find(c => c[0] === 'Sectoral / Thematic')[1];
  if ((category === 'Index — Broad' || category === 'ETF') && SECTORAL.test(s)
      && !/nifty (50|100|200|500|next 50)|sensex/i.test(s)) {
    category = 'Index — Thematic'; cap = 'Thematic';
  }

  let plan = 'Regular', planCertain = false;
  if (/\bdirect\b/i.test(s)) { plan = 'Direct'; planCertain = true; }
  else if (/\bregular\b/i.test(s)) { plan = 'Regular'; planCertain = true; }
  if (/\bETF\b/i.test(s)) { plan = 'N/A'; planCertain = true; }

  let option = 'Growth';
  if (/\bIDCW\b|dividend|payout|reinvest/i.test(s) && !/dividend yield/i.test(s)) option = 'IDCW';

  const lockIn = /\bELSS\b|tax saver|tax ?relief/i.test(s) ? 1095 : 0; // 3 yrs in days

  return { amc, category, assetClass, cap, taxBucket, plan, planCertain, option, lockInDays: lockIn };
}

/** Normalised key for detecting the *same* fund held under two plans/folios. */
function fundKey(scheme) {
  return String(scheme || '')
    .toLowerCase()
    .replace(/\b(direct|regular)\b/g, '')
    .replace(/\bplan\b|\bgrowth\b|\bidcw\b|\bdividend\b|\boption\b|\bpayout\b|\breinvestment\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

if (typeof module !== 'undefined') module.exports = { classify, fundKey, AMCS, CATEGORIES };
