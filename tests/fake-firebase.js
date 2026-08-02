/* An in-memory stand-in for the slice of Firebase that cloud.js uses.
 * Same shape as src/firebase-entry.js exposes, so cloud.js cannot tell the
 * difference — which is the point: the tests exercise our logic, not Google's. */
(function () {
  const listeners = [];
  const FAKE = {
    db: new Map(),
    sentLinks: [],
    writes: 0,
    reads: 0,
    failNext: false,
    user: null,
    async signIn(email) {
      FAKE.user = { uid: 'uid-' + email.replace(/\W/g, ''), email };
      listeners.forEach(fn => fn(FAKE.user));
      await new Promise(r => setTimeout(r, 30));
    },
    reset() { FAKE.db.clear(); FAKE.sentLinks = []; FAKE.writes = 0; FAKE.reads = 0; FAKE.user = null; },
  };
  window.FAKE = FAKE;

  const auth = {
    getAuth: () => ({ _fake: true }),
    setPersistence: async () => {},
    browserLocalPersistence: 'local',
    connectAuthEmulator: () => {},
    onAuthStateChanged: (a, fn) => { listeners.push(fn); fn(FAKE.user); return () => {}; },
    isSignInWithEmailLink: () => false,
    signInWithEmailLink: async (a, email) => { await FAKE.signIn(email); return { user: FAKE.user }; },
    sendSignInLinkToEmail: async (a, email, settings) => { FAKE.sentLinks.push({ email, settings }); },
    signInWithPopup: async () => { await FAKE.signIn('google-user@example.com'); return { user: FAKE.user }; },
    GoogleAuthProvider: function () {},
    signOut: async () => { FAKE.user = null; listeners.forEach(fn => fn(null)); },
  };

  const store = {
    getFirestore: () => ({ _fake: true }),
    connectFirestoreEmulator: () => {},
    doc: (db, col, id) => ({ path: col + '/' + id }),
    getDoc: async ref => {
      FAKE.reads++;
      if (FAKE.failNext) { FAKE.failNext = false; throw new Error('permission-denied'); }
      const d = FAKE.db.get(ref.path);
      return { exists: () => !!d, data: () => d };
    },
    setDoc: async (ref, data) => {
      if (FAKE.failNext) { FAKE.failNext = false; throw new Error('permission-denied'); }
      FAKE.writes++;
      FAKE.db.set(ref.path, JSON.parse(JSON.stringify(data)));
    },
    deleteDoc: async ref => { FAKE.db.delete(ref.path); },
  };

  window.__FB = { initializeApp: () => ({ _fake: true }), auth, store };
})();
