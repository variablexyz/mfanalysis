/* ============================================================
   Client-side encryption.

   The whole point: the server stores an opaque blob. Neither the person running
   this app nor Google can read anyone's holdings, PAN or transaction history.
   The passphrase never leaves the browser and is never stored anywhere.

   PBKDF2-HMAC-SHA256 at 600,000 iterations, per the OWASP Password Storage
   Cheat Sheet, then AES-256-GCM. GCM is authenticated, so a wrong passphrase
   fails to decrypt rather than returning garbage — that is how we detect it.
   ============================================================ */

const KDF_ITERATIONS = 600000;
const KDF_HASH = 'SHA-256';

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64(bytes) {
  let s = '';
  const a = new Uint8Array(bytes);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s);
}
function unb64(str) {
  const bin = atob(str);
  const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return a;
}
function randomBytes(n) { return crypto.getRandomValues(new Uint8Array(n)); }

/** Stretch a passphrase into an AES-GCM key. Deliberately slow. */
async function deriveKey(passphrase, saltBytes, iterations) {
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: saltBytes, iterations: iterations || KDF_ITERATIONS, hash: KDF_HASH },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/** @returns {{v,alg,kdf,iterations,salt,iv,ct}} — safe to hand to any store. */
async function encryptJSON(obj, passphrase, existingSaltB64) {
  const salt = existingSaltB64 ? unb64(existingSaltB64) : randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveKey(passphrase, salt, KDF_ITERATIONS);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj)));
  return {
    v: 1,
    alg: 'AES-256-GCM',
    kdf: `PBKDF2-${KDF_HASH}`,
    iterations: KDF_ITERATIONS,
    salt: b64(salt),
    iv: b64(iv),
    ct: b64(ct),
  };
}

/** Throws on a wrong passphrase or tampered ciphertext — GCM authenticates. */
async function decryptJSON(blob, passphrase) {
  const key = await deriveKey(passphrase, unb64(blob.salt), blob.iterations || KDF_ITERATIONS);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(blob.iv) }, key, unb64(blob.ct));
  return JSON.parse(dec.decode(pt));
}

/** Rough strength meter for the passphrase field. Not a policy, just feedback. */
function passphraseStrength(p) {
  const s = String(p || '');
  if (!s) return { score: 0, label: '', status: 'critical' };
  let bits = 0;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(r => r.test(s)).length;
  const pool = [0, 26, 52, 62, 95][Math.min(classes, 4)] || 26;
  bits = Math.log2(pool) * s.length;
  const words = s.trim().split(/\s+/).length;
  if (words >= 4) bits = Math.max(bits, words * 12.9);      // a passphrase of real words
  const score = Math.max(0, Math.min(100, Math.round((bits / 90) * 100)));
  const label = bits < 40 ? 'Too easy to guess' : bits < 60 ? 'Workable' : bits < 80 ? 'Good' : 'Strong';
  const status = bits < 40 ? 'critical' : bits < 60 ? 'serious' : bits < 80 ? 'warning' : 'good';
  return { score, label, status, bits: Math.round(bits) };
}

if (typeof module !== 'undefined')
  module.exports = { encryptJSON, decryptJSON, deriveKey, passphraseStrength, b64, unb64, KDF_ITERATIONS };
