#!/usr/bin/env node
/**
 * Three outputs from one shell template.
 *
 *   node scripts/build.js            all of the below
 *   node scripts/build.js --dev      dist/index.html      external assets, live-editable
 *   node scripts/build.js --offline  dist/mf-tracker.html single file, no network, no auth
 *   node scripts/build.js --web      public/              static site for Vercel, with sync
 *
 * The offline artifact deliberately omits cloud.js and crypto.js: with no
 * Firebase config they would be dead code, and leaving them out keeps the
 * promise that the file on your disk talks to nothing.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const DIST = path.join(ROOT, 'dist');
const PUB = path.join(ROOT, 'public');

/** Load order. app.js last — it boots on parse. */
const CORE = ['parser.js', 'detailed.js', 'classify.js', 'finance.js', 'analytics.js', 'projection.js'];
const CLOUD = ['crypto.js', 'cloud.js'];
const MAIN = 'app.js';

const FB_ENTRY = path.join(SRC, 'firebase-entry.js');

const VENDOR = {
  'pdf.min.js': 'pdfjs-dist/build/pdf.min.js',
  'pdf.worker.min.js': 'pdfjs-dist/build/pdf.worker.min.js',
  'xlsx.full.min.js': 'xlsx/dist/xlsx.full.min.js',
};
const vendorPath = f => path.join(ROOT, 'node_modules', VENDOR[f]);

function assertVendor() {
  const missing = Object.keys(VENDOR).filter(f => !fs.existsSync(vendorPath(f)));
  if (missing.length) {
    console.error('Missing vendor files — run `npm install` first.\n  ' + missing.join('\n  '));
    process.exit(1);
  }
}

const shell = () => fs.readFileSync(path.join(SRC, 'shell.html'), 'utf8');
const read = f => fs.readFileSync(path.join(SRC, f), 'utf8');

/* Replacer FUNCTIONS, never replacement strings: source containing $' or $&
   would otherwise be mangled by String.replace's substitution patterns.
   detailed.js ends a regex with `)$'` — this bit us once already. */
const fill = (style, scripts) => shell()
  .replace('<!--@STYLE-->', () => style)
  .replace('<!--@SCRIPTS-->', () => scripts);

/** Firebase config comes from env at build time, or a placeholder to edit. */
function firebaseConfigJS() {
  const camel = {
    API_KEY: 'apiKey', AUTH_DOMAIN: 'authDomain', PROJECT_ID: 'projectId',
    STORAGE_BUCKET: 'storageBucket', MESSAGING_SENDER_ID: 'messagingSenderId', APP_ID: 'appId',
  };
  const cfg = {};
  let anySet = false;
  Object.keys(camel).forEach(k => {
    const v = process.env['FIREBASE_' + k];
    cfg[camel[k]] = v || `YOUR_${k}`;
    if (v) anySet = true;
  });
  const note = anySet
    ? '// Generated at build time from FIREBASE_* environment variables.'
    : `// No FIREBASE_* environment variables were set at build time, so sync stays off
// and the app runs purely on this browser's storage. To enable it, set them in
// Vercel (Project -> Settings -> Environment Variables) and redeploy, or paste
// the values in here. These keys are NOT secrets: Firebase identifies your
// project with them and enforces access through Firestore rules, which live in
// firestore.rules and must be published.`;
  return `${note}\nwindow.MFT_FIREBASE = ${JSON.stringify(cfg, null, 2)};\n`;
}

/** Bundle the vendored Firebase SDK. Skipped with a clear note if esbuild or
 *  the firebase package is absent — the app then simply runs local-only. */
function bundleFirebase(outfile) {
  let esbuild;
  try { esbuild = require('esbuild'); } catch (e) {
    console.log('        (esbuild not installed — skipping the sync bundle, app runs local-only)');
    return false;
  }
  if (!fs.existsSync(path.join(ROOT, 'node_modules', 'firebase'))) {
    console.log('        (firebase not installed — skipping the sync bundle, app runs local-only)');
    return false;
  }
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  const r = esbuild.buildSync({
    entryPoints: [FB_ENTRY], bundle: true, format: 'iife', target: 'es2020',
    minify: true, outfile, legalComments: 'none', logLevel: 'warning',
  });
  if (r.errors && r.errors.length) throw new Error('firebase bundle failed');
  console.log(`        firebase → ${path.relative(ROOT, outfile)}  ${(fs.statSync(outfile).size / 1024).toFixed(0)} KB`);
  return true;
}

/* ---------------------------------------------------------------- dev build */
function buildDev() {
  const scripts = [
    '<script src="/vendor/pdf.min.js"></script>',
    '<script src="/vendor/xlsx.full.min.js"></script>',
    `<script>
if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.js';
</script>`,
    '<script src="/firebase-config.js"></script>',
    '<script src="/vendor/firebase.js"></script>',
    ...CORE.concat(CLOUD, MAIN).map(m => `<script src="/src/${m}"></script>`),
  ].join('\n');

  fs.mkdirSync(path.join(DIST, 'vendor'), { recursive: true });
  bundleFirebase(path.join(DIST, 'vendor', 'firebase.js'));
  fs.writeFileSync(path.join(DIST, 'index.html'), fill('<link rel="stylesheet" href="/src/style.css">', scripts));
  if (!fs.existsSync(path.join(ROOT, 'firebase-config.js'))) {
    fs.writeFileSync(path.join(ROOT, 'firebase-config.js'), firebaseConfigJS());
  }
  console.log('dev     -> dist/index.html');
}

/* ------------------------------------------------------------ offline build */
function buildOffline() {
  assertVendor();
  const b64 = f => fs.readFileSync(vendorPath(f)).toString('base64');
  const engines = `<script id="engines">
(function(){
  var B={pdf:"${b64('pdf.min.js')}",worker:"${b64('pdf.worker.min.js')}",xlsx:"${b64('xlsx.full.min.js')}"};
  function bytes(s){var b=atob(s),a=new Uint8Array(b.length);for(var i=0;i<b.length;i++)a[i]=b.charCodeAt(i);return a;}
  function run(s){try{(0,eval)(new TextDecoder().decode(bytes(s)));}catch(e){console.warn('engine load failed',e);}}
  run(B.pdf); run(B.xlsx);
  try{
    if(window.pdfjsLib){
      var blob=new Blob([bytes(B.worker)],{type:'text/javascript'});
      pdfjsLib.GlobalWorkerOptions.workerSrc=URL.createObjectURL(blob);
    }
  }catch(e){console.warn('pdf worker setup failed',e);}
  B=null;
})();
</script>`;
  const scripts = [engines, ...CORE.concat(MAIN).map(m => `<script>\n${read(m)}\n</script>`)].join('\n');
  const html = fill(`<style>\n${read('style.css')}\n</style>`, scripts);
  fs.mkdirSync(DIST, { recursive: true });
  fs.writeFileSync(path.join(DIST, 'mf-tracker.html'), html);
  console.log(`offline -> dist/mf-tracker.html  ${(html.length / 1024 / 1024).toFixed(2)} MB`);
}

/* ---------------------------------------------------------------- web build */
function buildWeb() {
  assertVendor();
  fs.rmSync(PUB, { recursive: true, force: true });
  fs.mkdirSync(path.join(PUB, 'app'), { recursive: true });
  fs.mkdirSync(path.join(PUB, 'vendor'), { recursive: true });

  CORE.concat(CLOUD, MAIN).forEach(m => fs.copyFileSync(path.join(SRC, m), path.join(PUB, 'app', m)));
  fs.copyFileSync(path.join(SRC, 'style.css'), path.join(PUB, 'app', 'style.css'));
  Object.keys(VENDOR).forEach(f => fs.copyFileSync(vendorPath(f), path.join(PUB, 'vendor', f)));
  fs.writeFileSync(path.join(PUB, 'firebase-config.js'), firebaseConfigJS());
  bundleFirebase(path.join(PUB, 'vendor', 'firebase.js'));

  const scripts = [
    '<script src="/vendor/pdf.min.js"></script>',
    '<script src="/vendor/xlsx.full.min.js"></script>',
    `<script>
if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.js';
</script>`,
    '<script src="/firebase-config.js"></script>',
    '<script src="/vendor/firebase.js"></script>',
    ...CORE.concat(CLOUD, MAIN).map(m => `<script src="/app/${m}"></script>`),
  ].join('\n');

  fs.writeFileSync(path.join(PUB, 'index.html'), fill('<link rel="stylesheet" href="/app/style.css">', scripts));
  // the offline copy travels with the site so people can download and keep it
  if (fs.existsSync(path.join(DIST, 'mf-tracker.html'))) {
    fs.copyFileSync(path.join(DIST, 'mf-tracker.html'), path.join(PUB, 'mf-tracker.html'));
  }
  console.log('web     -> public/  (this is what Vercel deploys)');
}

const argv = process.argv.slice(2);
if (argv.includes('--dev')) buildDev();
else if (argv.includes('--offline')) buildOffline();
else if (argv.includes('--web')) { buildOffline(); buildWeb(); }
else { buildDev(); buildOffline(); buildWeb(); }
