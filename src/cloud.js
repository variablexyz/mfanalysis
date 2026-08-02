/* ============================================================
   Optional cloud sync.

   Loads only when a Firebase config is present (window.MFT_FIREBASE). The
   offline single-file build ships without one, so everything below stays
   dormant and the app behaves exactly as it does on disk.

   What reaches the server: an AES-GCM blob, a timestamp, and the account's uid.
   Not the PAN, not the holdings, not the transactions. See crypto.js.
   ============================================================ */

const CLOUD = {
  ready: false,
  enabled: false,
  user: null,
  passphrase: null,       // held in memory for the session only
  salt: null,
  status: 'local',        // local | signed-out | locked | synced | syncing | error
  authResolved: false,    // has Firebase told us yet whether a session was restored?
  message: '',
  lastSync: null,
  remoteUpdatedAt: null,
  _sdk: null,
  _timer: null,
};

/** Sync is dormant unless a real config was built in. The placeholder that
 *  scripts/build.js emits keeps this false, which is the safe default. */
function cloudConfigured() {
  const c = window.MFT_FIREBASE;
  return !!(c && c.apiKey && c.projectId && !/YOUR_/.test(c.apiKey));
}

/** Firebase is vendored into /vendor/firebase.js by the web build, which sets
 *  window.__FB. The offline build never loads it, so this stays inert there. */
async function cloudInit() {
  if (CLOUD.ready || !cloudConfigured()) return CLOUD.ready;
  if (!window.__FB) { cloudFail('The sync bundle did not load (/vendor/firebase.js).'); return false; }
  try {
    const { initializeApp, auth, store } = window.__FB;
    const a = initializeApp(window.MFT_FIREBASE);
    CLOUD._sdk = { auth, store, a, auth_: auth.getAuth(a), db: store.getFirestore(a) };

    // Local development against the Firebase emulators — see `npm run emulate`.
    const em = window.MFT_FIREBASE.emulator;
    if (em) {
      auth.connectAuthEmulator(CLOUD._sdk.auth_, em.auth || 'http://127.0.0.1:9099', { disableWarnings: true });
      const [host, port] = em.firestore || ['127.0.0.1', 8080];
      store.connectFirestoreEmulator(CLOUD._sdk.db, host, port);
      CLOUD.emulated = true;
    }

    await auth.setPersistence(CLOUD._sdk.auth_, auth.browserLocalPersistence).catch(() => {});
    CLOUD.ready = true;
    CLOUD.enabled = true;
    CLOUD.status = 'signed-out';

    // finish a magic-link sign-in if we arrived from the email
    if (auth.isSignInWithEmailLink(CLOUD._sdk.auth_, window.location.href)) {
      let email = localStorage.getItem('mft.emailForSignIn');
      if (!email) email = prompt('Confirm the email address you requested the link for:');
      if (email) {
        try {
          await auth.signInWithEmailLink(CLOUD._sdk.auth_, email, window.location.href);
          localStorage.removeItem('mft.emailForSignIn');
          history.replaceState({}, '', window.location.pathname);
        } catch (e) { cloudFail('That sign-in link did not work: ' + e.message); }
      }
    }

    auth.onAuthStateChanged(CLOUD._sdk.auth_, async u => {
      CLOUD.authResolved = true;
      CLOUD.user = u || null;
      if (!u) { CLOUD.status = 'signed-out'; CLOUD.passphrase = null; render(); return; }
      CLOUD.status = 'locked';
      render();
      await cloudPull();
    });
  } catch (e) {
    CLOUD.enabled = false;
    CLOUD.authResolved = true;
    cloudFail('Could not load Firebase: ' + e.message);
  }
  return CLOUD.ready;
}

function cloudFail(msg) { CLOUD.status = 'error'; CLOUD.message = msg; try { render(); } catch (e) {} }

/* ---------------------------------------------------------------- sign in */
async function cloudSendLink(email) {
  await cloudInit();
  const { auth } = CLOUD._sdk;
  await auth.sendSignInLinkToEmail(CLOUD._sdk.auth_, email, {
    url: window.location.origin + window.location.pathname,
    handleCodeInApp: true,
  });
  localStorage.setItem('mft.emailForSignIn', email);
}

async function cloudGoogle() {
  await cloudInit();
  const { auth } = CLOUD._sdk;
  await auth.signInWithPopup(CLOUD._sdk.auth_, new auth.GoogleAuthProvider());
}

async function cloudSignOut() {
  if (!CLOUD._sdk) return;
  await CLOUD._sdk.auth.signOut(CLOUD._sdk.auth_);
  CLOUD.passphrase = null; CLOUD.salt = null; CLOUD.status = 'signed-out';
  localStorage.removeItem(GUEST_KEY);      // back to the sign-in screen
  render();
}

/* ------------------------------------------------------------ vault access */
function vaultRef() {
  const { store, db } = CLOUD._sdk;
  return store.doc(db, 'vaults', CLOUD.user.uid);
}

/** Fetch the blob and, if we have the passphrase, decrypt and reconcile. */
async function cloudPull() {
  if (!CLOUD.user) return;
  try {
    const { store } = CLOUD._sdk;
    const snap = await store.getDoc(vaultRef());
    CLOUD.remote = snap.exists() ? snap.data() : null;
    CLOUD.remoteUpdatedAt = CLOUD.remote ? CLOUD.remote.updatedAt : null;
    CLOUD.status = 'locked';
    render();
  } catch (e) { cloudFail('Could not reach your vault: ' + e.message); }
}

/** Unlock with a passphrase: decrypt the remote blob, or create a new vault. */
async function cloudUnlock(passphrase, mode) {
  if (!CLOUD.user) throw new Error('Not signed in.');
  if (CLOUD.remote && CLOUD.remote.blob) {
    const data = await decryptJSON(CLOUD.remote.blob, passphrase);   // throws if wrong
    CLOUD.passphrase = passphrase;
    CLOUD.salt = CLOUD.remote.blob.salt;
    CLOUD.status = 'synced';
    CLOUD.lastSync = CLOUD.remote.updatedAt || null;
    return { data, existed: true };
  }
  CLOUD.passphrase = passphrase;
  CLOUD.salt = null;
  CLOUD.status = 'synced';
  await cloudPush(true);
  return { data: null, existed: false };
}

/** Encrypt the current state and write it. Debounced by cloudQueueSave. */
async function cloudPush(immediate) {
  if (!CLOUD.user || !CLOUD.passphrase) return;
  try {
    CLOUD.status = 'syncing'; renderStatusChip();
    const { store } = CLOUD._sdk;
    const blob = await encryptJSON(DB, CLOUD.passphrase, CLOUD.salt);
    CLOUD.salt = blob.salt;
    const stamp = new Date().toISOString();
    await store.setDoc(vaultRef(), {
      blob, updatedAt: stamp, schema: DB.version || 3,
      // deliberately no email, no PAN, no scheme names — nothing identifying
      client: 'mf-tracker',
    });
    CLOUD.lastSync = stamp; CLOUD.remoteUpdatedAt = stamp;
    CLOUD.status = 'synced'; CLOUD.message = '';
    renderStatusChip();
  } catch (e) { cloudFail('Sync failed: ' + e.message); }
}

/** Called from save() — coalesces bursts of edits into one write. */
function cloudQueueSave() {
  if (!CLOUD.user || !CLOUD.passphrase) return;
  clearTimeout(CLOUD._timer);
  CLOUD.status = 'syncing'; renderStatusChip();
  CLOUD._timer = setTimeout(() => cloudPush(), 2500);
}

/* --------------------------------------------------------------- landing */
const GUEST_KEY = 'mft.guest';
const isGuest = () => localStorage.getItem(GUEST_KEY) === '1';

/** Show the sign-in screen only when we know nobody is signed in and the
 *  visitor has not chosen to carry on without an account. */
function needsLanding() {
  if (!cloudConfigured()) return false;         // offline build, or sync not set up
  if (isGuest()) return false;
  return !CLOUD.user;
}

/** True while Firebase is still restoring a session — render a placeholder
 *  rather than flashing the sign-in page at someone who is already logged in. */
function authPending() {
  return cloudConfigured() && !CLOUD.authResolved && !isGuest();
}

function landingHTML() {
  return `<div class="landing">
    <div class="landing-card">
      <div class="landing-brand"><span class="dot"></span><span>MF Tracker</span></div>
      <h1>Your mutual funds, worked out properly.</h1>
      <p class="lead">Upload the statement you already get from MFCentral. It reads every
      transaction and gives you real cost basis, true XIRR, the tax on any exit before you
      make it, and what twenty more years of this looks like.</p>

      <ul class="landing-points">
        <li><b>FIFO, not averages.</b> Cost basis and the short/long-term split are computed per purchase lot, the way the Income Tax Act requires.</li>
        <li><b>Encrypted before it leaves your device.</b> Sync across your phone and laptop without us ever being able to read a holding, a folio or your PAN.</li>
        <li><b>No fund database, no recommendations.</b> Everything it tells you traces back to your own statement.</li>
      </ul>

      <div class="landing-auth">
        <button class="btn primary big" id="l_google">
          <svg viewBox="0 0 18 18" width="17" height="17" aria-hidden="true"><path fill="#4285F4" d="M17.6 9.2c0-.6-.05-1.2-.16-1.7H9v3.3h4.8a4.1 4.1 0 0 1-1.8 2.7v2.2h2.9c1.7-1.6 2.7-3.9 2.7-6.5z"/><path fill="#34A853" d="M9 18c2.4 0 4.5-.8 6-2.2l-2.9-2.2c-.8.5-1.8.9-3.1.9-2.4 0-4.4-1.6-5.1-3.8H.9v2.3A9 9 0 0 0 9 18z"/><path fill="#FBBC05" d="M3.9 10.7a5.4 5.4 0 0 1 0-3.4V5H.9a9 9 0 0 0 0 8l3-2.3z"/><path fill="#EA4335" d="M9 3.6c1.3 0 2.5.5 3.4 1.3l2.6-2.6A9 9 0 0 0 .9 5l3 2.3C4.6 5.2 6.6 3.6 9 3.6z"/></svg>
          Continue with Google
        </button>
        <div class="or"><span>or</span></div>
        <label class="fld"><span>Email address</span><input id="l_email" type="email" placeholder="you@example.com" autocomplete="email"></label>
        <button class="btn big" id="l_link" style="width:100%">Email me a sign-in link</button>
        <div id="l_msg" class="xs sec" style="margin-top:12px;min-height:18px"></div>
      </div>

      <div class="landing-guest">
        <button class="linkbtn" id="l_guest">Try it without an account</button>
        <span class="muted xs">— everything works, saved in this browser only</span>
      </div>

      <p class="landing-foot">Planning estimates, not financial or tax advice. Your statement is
      parsed in your browser; nothing is uploaded unless you sign in and set a passphrase.</p>
    </div>
  </div>`;
}

function wireLanding() {
  const $ = q => document.querySelector(q);
  const msg = t => { const e = $('#l_msg'); if (e) e.innerHTML = t; };

  if ($('#l_google')) $('#l_google').onclick = async () => {
    msg('Opening Google…');
    try { await cloudGoogle(); } catch (e) { msg(`<span class="down">${esc(e.message)}</span>`); }
  };

  const sendLink = async () => {
    const email = ($('#l_email').value || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { msg('<span class="down">Enter a valid email address.</span>'); return; }
    $('#l_link').disabled = true; msg('Sending…');
    try {
      await cloudSendLink(email);
      msg(`<b>Link sent to ${esc(email)}.</b> Open it in this browser to finish signing in.`);
    } catch (e) { msg(`<span class="down">${esc(e.message)}</span>`); $('#l_link').disabled = false; }
  };
  if ($('#l_link')) $('#l_link').onclick = sendLink;
  if ($('#l_email')) $('#l_email').onkeydown = e => { if (e.key === 'Enter') sendLink(); };

  if ($('#l_guest')) $('#l_guest').onclick = () => {
    localStorage.setItem(GUEST_KEY, '1');
    if (!DB.holdings.length) TAB = 'upload';
    render();
  };
}

/** Leaving guest mode — from the header chip. */
function exitGuest() { localStorage.removeItem(GUEST_KEY); render(); }

/* ------------------------------------------------------------------- UI */
function cloudChipHTML() {
  if (!cloudConfigured()) return '';
  const m = {
    'local': ['Local only', ''],
    'signed-out': ['Sign in to sync', ''],
    'locked': ['Locked', 'warn'],
    'syncing': ['Syncing…', ''],
    'synced': ['Synced', 'ok'],
    'error': ['Sync problem', 'bad'],
  }[CLOUD.status] || ['', ''];
  if (!CLOUD.user && isGuest()) {
    return `<button class="chip" id="cloudChip" title="Sign in to sync across devices"><span class="dotstat"></span>No account · sign in</button>`;
  }
  const who = CLOUD.user ? (CLOUD.user.email || 'signed in') : '';
  return `<button class="chip ${m[1]}" id="cloudChip" title="${esc(CLOUD.message || who)}"><span class="dotstat"></span>${esc(m[0])}${who && CLOUD.status === 'synced' ? ` · ${esc(who.split('@')[0])}` : ''}</button>`;
}

function renderStatusChip() {
  const el = document.getElementById('cloudSlot');
  if (el) { el.innerHTML = cloudChipHTML(); wireCloudChip(); }
}

function wireCloudChip() {
  const c = document.getElementById('cloudChip');
  if (c) c.onclick = cloudModal;
}

function cloudModal() {
  if (!CLOUD.user && isGuest()) return exitGuest();
  if (!CLOUD.user) return signInModal();
  if (!CLOUD.passphrase) return passphraseModal();
  return accountModal();
}

function signInModal() {
  const m = modal(`<h3>Sign in to sync</h3>
    <div class="sub">Your portfolio is encrypted in this browser before it is uploaded. The server stores an unreadable blob — no one operating this app can see your holdings or PAN.</div>
    <div class="row" style="margin-bottom:14px"><button class="btn" id="c_google" style="flex:1">Continue with Google</button></div>
    <div class="or"><span>or</span></div>
    <label class="fld"><span>Email address</span><input id="c_email" type="email" placeholder="you@example.com" autocomplete="email"></label>
    <button class="btn primary" id="c_link" style="width:100%">Email me a sign-in link</button>
    <div id="c_msg" class="xs sec" style="margin-top:12px"></div>
    <div class="modal-foot"><button class="btn" data-close>Cancel</button></div>`);
  const $ = q => m.querySelector(q);
  $('#c_google').onclick = async () => {
    try { await cloudGoogle(); m.remove(); } catch (e) { $('#c_msg').innerHTML = `<span class="down">${esc(e.message)}</span>`; }
  };
  $('#c_link').onclick = async () => {
    const email = ($('#c_email').value || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { $('#c_msg').innerHTML = '<span class="down">Enter a valid email address.</span>'; return; }
    $('#c_link').disabled = true; $('#c_msg').textContent = 'Sending…';
    try {
      await cloudSendLink(email);
      $('#c_msg').innerHTML = `<b>Link sent to ${esc(email)}.</b> Open it in this browser to finish signing in. You can close this window.`;
    } catch (e) { $('#c_msg').innerHTML = `<span class="down">${esc(e.message)}</span>`; $('#c_link').disabled = false; }
  };
}

function passphraseModal() {
  const existing = !!(CLOUD.remote && CLOUD.remote.blob);
  const m = modal(`<h3>${existing ? 'Unlock your data' : 'Choose an encryption passphrase'}</h3>
    <div class="sub">${existing
      ? 'This decrypts your portfolio in the browser. It is not your login password and was never sent anywhere.'
      : 'This encrypts everything before it leaves your device. It is separate from your login — that is what stops anyone with server access, including whoever runs this app, from reading your portfolio.'}</div>
    ${existing ? '' : `<div class="alert critical"><span class="ic">⚠</span><div><b>There is no reset for this</b><span class="sec">Nobody can recover it — that is the point of encrypting on your own device. Put it in a password manager now, and keep using <b>Settings → Download backup</b> as well.</span></div></div>`}
    <label class="fld"><span>Passphrase${existing ? '' : ' — four unrelated words beats one clever word'}</span><input id="c_p1" type="password" autocomplete="${existing ? 'current-password' : 'new-password'}"></label>
    ${existing ? '' : `<div class="meter"><div class="meter-fill" id="c_bar" style="width:0"></div></div><div class="xs sec" id="c_str" style="margin-top:-4px;margin-bottom:12px"></div>
    <label class="fld"><span>Type it again</span><input id="c_p2" type="password" autocomplete="new-password"></label>`}
    <div id="c_msg" class="xs" style="margin-bottom:6px"></div>
    <div class="modal-foot"><button class="btn" id="c_signout">Sign out</button><span class="spacer"></span><button class="btn" data-close>Later</button><button class="btn primary" id="c_go">${existing ? 'Unlock' : 'Encrypt and sync'}</button></div>`);
  const $ = q => m.querySelector(q);

  if (!existing) {
    $('#c_p1').oninput = () => {
      const s = passphraseStrength($('#c_p1').value);
      $('#c_bar').style.width = s.score + '%';
      $('#c_bar').style.background = `var(--${s.status === 'good' ? 'good' : s.status})`;
      $('#c_str').textContent = s.label ? `${s.label} — about ${s.bits} bits of entropy` : '';
    };
  }
  $('#c_signout').onclick = () => { m.remove(); cloudSignOut(); };
  $('#c_go').onclick = async () => {
    const p1 = $('#c_p1').value;
    if (!existing) {
      if (p1.length < 10) { $('#c_msg').innerHTML = '<span class="down">Use at least 10 characters.</span>'; return; }
      if (p1 !== $('#c_p2').value) { $('#c_msg').innerHTML = '<span class="down">The two entries do not match.</span>'; return; }
    }
    $('#c_go').disabled = true; $('#c_msg').textContent = 'Working…';
    try {
      const r = await cloudUnlock(p1, existing ? 'unlock' : 'create');
      m.remove();
      if (r.existed && r.data) reconcileModal(r.data);
      else { render(); toast('Encrypted and synced.'); }
    } catch (e) {
      $('#c_msg').innerHTML = `<span class="down">${existing ? 'That passphrase does not decrypt this vault.' : esc(e.message)}</span>`;
      $('#c_go').disabled = false;
    }
  };
}

/** Local and cloud both have data — let the user choose, never guess. */
function reconcileModal(remoteData) {
  const localT = totals(DB.holdings.filter(h => h.status !== 'sold'));
  const rl = (remoteData.holdings || []).filter(h => h.status !== 'sold');
  const remoteT = { n: rl.length, market: rl.reduce((a, h) => a + h.market, 0) };
  const localEmpty = !DB.holdings.length;

  if (localEmpty) { adoptRemote(remoteData); return; }

  const m = modal(`<h3>Two versions of your data</h3>
    <div class="sub">This browser and your cloud vault both have holdings. Nothing is overwritten until you choose.</div>
    <div class="grid g2" style="gap:12px">
      <div class="calcbox" style="margin:0"><div><span><b>In this browser</b></span><span></span></div>
        <div><span>Holdings</span><span>${localT.n}</span></div>
        <div><span>Value</span><span>${inr(localT.market)}</span></div>
        <div><span>Exits recorded</span><span>${DB.sales.length}</span></div></div>
      <div class="calcbox" style="margin:0"><div><span><b>In the cloud</b></span><span>${CLOUD.remoteUpdatedAt ? dstr(String(CLOUD.remoteUpdatedAt).slice(0, 10)) : ''}</span></div>
        <div><span>Holdings</span><span>${remoteT.n}</span></div>
        <div><span>Value</span><span>${inr(remoteT.market)}</span></div>
        <div><span>Exits recorded</span><span>${(remoteData.sales || []).length}</span></div></div>
    </div>
    <p class="xs sec" style="margin-top:12px">Download a backup first if you are unsure — Settings → Download backup saves whatever is in this browser right now.</p>
    <div class="modal-foot"><button class="btn" id="r_keep">Keep this browser's copy</button><button class="btn primary" id="r_use">Use the cloud copy</button></div>`);
  m.querySelector('#r_use').onclick = () => { m.remove(); adoptRemote(remoteData); };
  m.querySelector('#r_keep').onclick = () => { m.remove(); cloudPush(true); toast('Cloud vault overwritten with this browser’s data.'); };
}

function adoptRemote(data) {
  DB = Object.assign(structuredClone(DEFAULTS), data, { settings: Object.assign({}, DEFAULTS.settings, data.settings || {}) });
  save();
  render();
  toast('Loaded your cloud data.');
}

function accountModal() {
  const m = modal(`<h3>Account &amp; sync</h3>
    <div class="sub">${esc(CLOUD.user.email || CLOUD.user.uid)}</div>
    <div class="calcbox">
      <div><span>Status</span><span>${CLOUD.status === 'synced' ? 'Synced' : esc(CLOUD.status)}</span></div>
      <div><span>Last upload</span><span>${CLOUD.lastSync ? new Date(CLOUD.lastSync).toLocaleString('en-IN') : 'never'}</span></div>
      <div><span>Encryption</span><span>AES-256-GCM</span></div>
      <div><span>Key derivation</span><span>PBKDF2-SHA256, ${KDF_ITERATIONS.toLocaleString('en-IN')} rounds</span></div>
    </div>
    <p class="xs sec">What the server holds is a single encrypted blob and a timestamp. Your passphrase is never transmitted or stored, so a breach of the database — or of the account running it — exposes nothing readable.</p>
    <div class="modal-foot"><button class="btn danger" id="a_out">Sign out</button><span class="spacer"></span><button class="btn" data-close>Close</button><button class="btn primary" id="a_sync">Sync now</button></div>`);
  m.querySelector('#a_out').onclick = () => { m.remove(); cloudSignOut(); };
  m.querySelector('#a_sync').onclick = async () => { await cloudPush(true); m.remove(); toast('Synced.'); };
}

if (typeof module !== 'undefined') module.exports = { CLOUD, cloudConfigured };
