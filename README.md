# MF Tracker

An offline Indian mutual fund portfolio tracker. Upload a CAS statement from MFCentral /
CAMS / KFintech and it works out holdings, FIFO cost basis, true XIRR, capital-gains tax on
every exit, and what to do with redemption money you haven't reinvested.

Everything runs in the browser. Ships two ways: a **single offline file** that talks to
nothing, and a **deployable web app** with optional sync where the portfolio is encrypted on
your device before it is uploaded — so the server holds ciphertext, not holdings.

---

## Running it

There are three ways to run this, in increasing order of setup.

### 1. Just open the file — no install, no login

Build once, then double-click `dist/mf-tracker.html`. It works from `file://`, offline,
with no server. This is the fastest way to check a change, and it is what most people
should actually use.

```bash
npm install
npm run build:offline
```

### 2. Local dev server — live editing, still no login

```bash
npm run dev          # http://localhost:3000
```

Edit anything in `src/`, hit refresh. No rebuild, no watcher. Sync stays off because no
Firebase config exists, so this is identical to the offline file plus fast iteration.

On Replit, press **Run** — `.replit` points at `npm start`.

### 3. Local dev *with* login and sync — using the Firebase emulators

You do **not** need a Firebase project to test sign-in and sync. The emulators run both
locally. You do need Java installed (the Firestore emulator is a JVM process).

```bash
# terminal 1 — starts fake auth on :9099 and Firestore on :8080, UI on :4000
npm run emulate

# terminal 2 — writes a config pointing at those emulators, builds, serves
npm run dev:sync
```

Then open http://localhost:3000 and use the **Sign in to sync** chip. In the emulator,
magic-link emails are not sent anywhere — the link is printed in the emulator's Auth tab at
http://localhost:4000, and you paste it into the browser. Google sign-in shows a fake
account picker. Firestore contents are visible in the same UI, where you can confirm for
yourself that the stored document is an unreadable blob.

`npm run dev:sync` overwrites `firebase-config.js` with emulator settings. It is gitignored,
and it points at 127.0.0.1, so it can never reach production data.

### Testing

```bash
npm test           # 87 checks: parsing, FIFO, tax, analytics, projection,
                   # encryption, build guarantees, sync logic. No browser needed
                   # for most; no network for any of it.
npm run test:ui    # the full app driven through a real browser (needs playwright)
```

`tests/sync.test.js` runs the real `cloud.js` against an in-memory stand-in for Firebase
(`tests/fake-firebase.js`). That covers unlock, wrong-passphrase rejection, debounced
writes, the two-copies reconciliation, sign-out clearing the key, and failure surfacing —
without a network or a project. It has already caught one bug that would have shipped.

## Three build outputs

| Output | What it is |
|---|---|
| `dist/index.html` | Dev build. Loads `src/*.js` as separate `<script>` tags. Edit a file, hit refresh. |
| `dist/mf-tracker.html` | **Offline single file.** ~3 MB with pdf.js and SheetJS base64'd inside. No network, no accounts, no sync code at all — a build test asserts the only URL in it is the mfcentral.com link you click. Hand this to anyone. |
| `public/` | **Static site for Vercel.** Same app plus optional encrypted sync. Serves the offline file too, so visitors can download and keep a copy. |

All three render the same `src/shell.html`, so they never drift.

---

## Architecture

Plain ES5-ish JavaScript, no framework, no bundler, no transpile step. Each file in `src/`
becomes one `<script>` tag and shares a global scope — that is deliberate: it keeps the
build trivial and the ship artifact a single file. Load order matters and is fixed in
`scripts/build.js`.

```
src/
  parser.js     Summary CAS + Excel/CSV. Detects statement type and routes.
  detailed.js   Detailed (transaction-level) CAS + the FIFO lot engine.
  classify.js   Scheme name → AMC, category, market cap, plan, tax bucket.
  finance.js    XIRR, CAGR, capital-gains tax rules, expense-ratio drag.
  analytics.js  Pure functions: concentration score, reconstructed value history,
                time-weighted return, cash flow, SIP health, attribution,
                exit costing, exit staging, switch candidates. No DOM — testable.
  projection.js Forward projection: mix-weighted return, SIP step-up, scenario
                bands, inflation adjustment. Pure maths, verified against the
                closed-form future-value formula.
  crypto.js     WebCrypto: PBKDF2 600k + AES-256-GCM. Web build only.
  cloud.js      Firebase auth and encrypted Firestore sync. Web build only, and
                dormant unless a config is present.
  firebase-entry.js  bundled by esbuild into public/vendor/firebase.js — the SDK
                is vendored from npm, not loaded from Google's CDN, so the page
                makes no third-party request and the version is pinned.
  app.js        State, merge logic, insights engine, all views, SVG charts.
  style.css     Design tokens (light/dark), components.
  shell.html    HTML template with <!--@STYLE--> and <!--@SCRIPTS--> markers.

scripts/build.js  Builds all three outputs.
scripts/local-firebase-config.js   points firebase-config.js at the emulators
server.js         Zero-dependency static server (dev + Replit).
vercel.json       Build command, output dir, security headers.
firebase.json     Emulator ports and the rules file.
firestore.rules   One encrypted vault per account; everything else denied.
tests/            parser.test.js  parsing, FIFO, tax, analytics, projection, crypto
                  build.test.js   what each build must and must not contain
                  sync.test.js    cloud.js against an in-memory Firebase fake
                  ui.test.js      the whole app in a real browser
                  fake-firebase.js  the stand-in the sync tests drive
fixtures/         Anonymised CAS text fixtures the tests run against.
```

### Data model

Everything lives under one `localStorage` key, `mftracker.v3`:

```js
{
  meta:        { pan, asOn, fromDate, detailed },
  holdings:    [{ id, scheme, folio, isin, units, nav, navDate, invested, market,
                  purchaseDate, openingUnits, costKnown, txns[], realised[], flows[],
                  lots[], clsOverride, status, notes }],
  sales:       [{ id, src, scheme, units, saleDate, purchaseDate, proceeds, cost,
                  gain, term, taxable, tax, exemptionUsed, reinvestAmount, reinvestTo }],
  pool:        [{ id, date, amount, sourceScheme, saleId }],   // money in
  deployments: [{ id, date, amount, toScheme, saleId }],       // money out
  snapshots:   [{ date, invested, market, n }],                // one per upload
  settings:    { slabRate, assumedReturn, idleAlertDays, ... }
}
```

Sales imported from a statement get a **deterministic id** (`cas:folio:isin:sell:buy:units`)
so re-importing updates in place instead of duplicating.

### Sell intent and the exit plan

Marking a fund with the ⚑ sets `h.sellIntent` — an *intention*, nothing more. No units
move, no sale is recorded, no tax is written. Marked funds collect under
**Money pool → Planned exits**, which prices each exit from its real FIFO lots, stages the
sales across financial years to use the ₹1.25 L LTCG exemption twice, and suggests where
the money could go.

Switch suggestions come from exactly two places and nowhere else:

1. **Mechanical facts** — a Regular plan has a Direct twin; a scheme held in two folios can
   be consolidated. Always true, labelled `mechanical`.
2. **Funds you already own** in the same category *that are measurably doing better*.
   Labelled `from your data`. A peer that underperforms the fund being exited is never
   suggested, and XIRR under twelve months of history is not annualised.

There is no fund database, no ratings feed, no peer universe. When nothing qualifies the
app says so plainly rather than inventing a recommendation. Keep it that way.

### The parts worth understanding before you change them

**Statement parsing is shape-based, not position-based.** Different CAS generators emit the
trailing columns in different orders (`Folio · Units · NAV Date · NAV` vs
`Units · NAV Date · Folio · NAV`). `parser.js` anchors on the one stable thing — the
`invested · market · gain · (gain%)` quartet — then identifies the rest by token shape: a
date looks like `27-Jul-2026`, units and NAV always carry decimals (units first, NAV last),
the folio is the token without a decimal point. Don't reintroduce fixed column positions.

**Detailed-CAS transactions can wrap across four lines** when the description is long, and
pdf.js repeats the last row of a page at the top of the next. `detailed.js` buffers forward
until the numeric tail completes a row, and dedupes identical consecutive rows. Both cases
are covered by fixtures — keep them passing.

**FIFO is the core.** `buildLots()` turns transactions into lots, consumes the oldest first
on redemption, and returns `{ lots, realised, flows, heldCost, costKnown }`. Cost basis,
holding period and STCG/LTCG are computed per lot, then aggregated. Reversals and failed SIP
debits consume units without producing a realised gain.

**Pre-window units.** If the statement starts after the first purchase, those units have no
cost in the file. They're flagged (`costKnown: false`), never guessed. `solveOpeningCPU()`
back-solves them when a summary statement supplies the total invested value.

**Tax rules live in one place** — `TAX_RULES` in `finance.js`, reflecting the Finance Act
2024 regime and s.50AA. Change rates there, nowhere else.

**Drawdown runs on a time-weighted index, never on raw portfolio value.** A redemption
makes value fall without anything being lost. `analytics.twrIndex()` chains monthly
Modified-Dietz returns to strip contributions and withdrawals out; drawdown and the
"how the funds performed" figure both come from that. XIRR deliberately keeps the timing
in, which is why the two are shown side by side — the gap between them is the cost or
benefit of when you invested.

**The value curve is reconstructed, not stored.** A detailed CAS carries a NAV with every
transaction and the exact unit balance after it, so `valueSeries()` walks a monthly grid
carrying the last observed NAV forward. The middle of the curve is close rather than exact;
the final point is pinned to the true current value. Say so in any UI that shows it.

**Projections are labelled arithmetic, not forecasts.** `projection.js` compounds one
assumption, so the UI always shows a band rather than a line, states where the base rate
came from (weighted from the user's own asset mix), and shows the inflation-adjusted figure
next to the nominal one. Don't let a single confident number creep back in.

**The concentration score is a heuristic and is labelled as one.** Each component ramps
linearly from an ideal to a "bad" threshold, all tunable via the options argument. If you
change the weights, keep them summing to 1 — a test asserts it.

---

## Adding to it

- **A new statement format** → add a parse function, route to it in `parseCASText`, add a
  text fixture and assertions. Fixtures are plain `.txt` matching pdf.js output, so you
  never need a PDF to write a test.
- **A new analytic** → add a pure function to `analytics.js` and a test. Views should
  contain no maths.
- **A new insight** → push onto the array in `buildInsights()` with a severity
  (`critical` / `serious` / `warning` / `good`). It appears on the dashboard and Analytics
  automatically.
- **A new chart** → `hbar`, `divbar`, `lineChart` and `stackbar` in `app.js` are ~20 lines
  each and emit plain SVG. No chart library.
- **A new tab** → add to the array in `render()` and write a `viewX()` returning an HTML
  string. Wire any buttons in `wire()`.

## Roadmap

Next, in order of value: Schedule 112A / capital-gains CSV export · 31-Jan-2018
grandfathering under s.112A · daily NAV refresh from AMFI's free ISIN-keyed feed · goal
tagging (the projection engine already does the maths) · stock-level overlap from AMC
portfolio disclosures · tax-aware rebalancing.

## Going to production

### Step 0 — put it on GitHub

The repo is already initialised with a first commit, a `.gitignore` that keeps your
statements and Firebase config out, and a CI workflow that runs the tests on every push.
Create an empty repo on GitHub (no README, no .gitignore — this one has both), then:

```bash
git remote add origin https://github.com/YOUR-USERNAME/mf-tracker.git
git branch -M main
git push -u origin main
```

Check before you make it public: `git ls-files | grep -i pdf` should return nothing, and
`fixtures/` should contain only the three synthetic `.txt` files. Your own CAS PDFs are
gitignored — drop them in `fixtures/` and `npm run test:ui` will parse them without ever
committing them.

### Step 1 — deploy with sync off (5 minutes)

Do this first. It gives you a working URL, and it is a perfectly good end state if the
tracker is for you and a few people who each keep their own data.

Easiest path is to connect the GitHub repo — Vercel then redeploys on every push:

**vercel.com → Add New → Project → import your repo.** It reads `vercel.json`, so leave
every setting alone; the framework preset should stay **Other**. Deploy.

Or from the terminal:

```bash
npm i -g vercel
vercel            # first run links the project — accept the defaults
vercel --prod
```

`vercel.json` already sets the build command (`npm run build:web`), the output directory
(`public/`), and security headers. With no Firebase environment variables set, the build
emits a placeholder config, `cloudConfigured()` returns false, and every visitor gets a
private tracker whose data never leaves their browser. Nothing to secure, nothing to leak.

Visitors can also download the offline file from `/mf-tracker.html`.

### Step 2 — turn on accounts and sync

1. **Create a Firebase project** — console.firebase.google.com → Add project. The free
   Spark plan is enough; Firestore's free tier is far past what one encrypted blob per user
   costs.

2. **Authentication → Get started → Sign-in method**
   - Enable **Email/Password**, and inside it switch on **Email link (passwordless sign-in)**.
   - Enable **Google**. Set a support email when prompted.

3. **Authentication → Settings → Authorized domains** — add your Vercel domain
   (`your-app.vercel.app`, plus any custom domain). Magic links refuse to complete on a
   domain that is not listed, and the error is unhelpful. This is the step people miss.

4. **Firestore Database → Create database** — pick a region near your users
   (`asia-south1` for India) and start in **production mode**, which denies everything.

5. **Publish the rules — before anyone signs in.**

   ```bash
   npx firebase login
   npx firebase use --add          # pick your project
   npx firebase deploy --only firestore:rules
   ```

   Or paste `firestore.rules` into Firestore → Rules → Publish. The default template rules
   are wide open; the shipped rules restrict each account to its own vault and reject any
   document that is not the expected encrypted shape.

6. **Project settings → Your apps → Web** — register a web app and copy the config values.

7. **Set the six environment variables.** Copy `.env.example` to `.env`, paste your values
   in, then either drop that file into Vercel or push it up from the terminal.

   In the dashboard: **vercel.com → your project → Environment Variables** (it is its own
   item in the left sidebar, not under a Settings tab). The page only exists once the
   project has been imported.

   From the terminal:

   ```bash
   vercel link
   for K in FIREBASE_API_KEY FIREBASE_AUTH_DOMAIN FIREBASE_PROJECT_ID \
            FIREBASE_STORAGE_BUCKET FIREBASE_MESSAGING_SENDER_ID FIREBASE_APP_ID; do
     vercel env add $K production
     vercel env add $K preview
   done
   ```

   Then **redeploy** — `vercel --prod`, or push to `main`. Vercel bakes these in at build
   time, so an existing deployment will not pick them up.

   These are **not secrets**. Firebase web config is public by design; every visitor's
   browser receives it. Access is enforced by the rules in step 5, which is why that step
   matters and hiding these does not. `.env` is still gitignored — not because the values
   are sensitive, but because a committed copy goes stale against your Vercel settings.

### What visitors see

With sync configured, the first thing a visitor gets is a **sign-in screen** — Google, or an
email link. Underneath it is a quiet **"Try it without an account"** link that drops them
straight into the tracker with everything saved in their own browser.

That escape hatch is deliberate. Nobody can tell whether a portfolio tool is any good until
they have loaded their own statement into it, and asking for an email first costs you most
of the people who would have stayed. Guests get a *"No account · sign in"* chip in the header
whenever they want to upgrade, and signing out returns them to the sign-in screen.

With sync **not** configured — the offline file, or a deploy with no env vars — there is no
sign-in screen at all and the app opens straight into the tracker. That is the default.

### Step 3 — check it before telling anyone

- Sign in with a magic link on a phone and a laptop. The same passphrase should unlock the
  same portfolio on both.
- In the Firestore console, open your own `vaults/{uid}` document and confirm you cannot
  read a single scheme name. If you can, the encryption is not running — stop and fix it.
- Try a deliberately wrong passphrase. It must fail, not silently create a second vault.
- Sign out, clear the browser, sign back in, and restore. Then check
  **Settings → Download backup** still works — it is the only recovery path.
- In the Firebase console, set a **budget alert** on the project.

### What the server can and cannot see

`src/crypto.js` encrypts the whole portfolio in the browser with AES-256-GCM, using a key
stretched from a passphrase via PBKDF2-HMAC-SHA256 at 600,000 iterations (the current OWASP
figure). Firestore receives `{ blob, updatedAt, schema, client }` and nothing else — no
email, no PAN, no scheme names. The passphrase is never transmitted or stored.

A breach of the database, or of your own Google account, therefore exposes ciphertext. That
is the whole design: **you cannot read your users' portfolios, which means you cannot leak
them.**

The cost is real and the UI says so plainly: lose the passphrase and that vault is gone.
There is no reset, because a reset would mean you held the key. Backups remain the safety net.

### Before you let other people use it

Even encrypted, running this for others makes you a data fiduciary under India's DPDP Act
2023. At minimum: a privacy notice saying what is stored and that it is encrypted
client-side, a way to delete an account and its vault, and a named contact. Encryption
reduces breach impact dramatically; it does not remove the obligations.

If it is just for you, keep sync off and none of this applies.

## Privacy

`.gitignore` excludes `fixtures/*.pdf` — your real CAS contains your PAN, address and full
portfolio. Drop your own statements in `fixtures/` to test against them; they will not be
committed. The checked-in `.txt` fixtures are synthetic.

## Disclaimer

Tax figures are planning estimates, not advice. Surcharge, carried-forward loss set-off and
31-Jan-2018 grandfathering are not modelled. Confirm with a CA before filing.
