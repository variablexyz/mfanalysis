/* Entry point bundled by esbuild into public/vendor/firebase.js.
 *
 * Vendored from npm rather than loaded from Google's CDN: the version is pinned
 * in package-lock, the page makes no third-party request just to boot, and it
 * still works behind proxies that block gstatic. Only the pieces below are
 * pulled in, so tree-shaking keeps the bundle to what sync actually needs. */
import { initializeApp } from 'firebase/app';
import {
  getAuth, setPersistence, browserLocalPersistence, onAuthStateChanged,
  signInWithPopup, GoogleAuthProvider, signOut,
  sendSignInLinkToEmail, isSignInWithEmailLink, signInWithEmailLink,
  connectAuthEmulator,
} from 'firebase/auth';
import {
  getFirestore, doc, getDoc, setDoc, deleteDoc, connectFirestoreEmulator,
} from 'firebase/firestore';

globalThis.__FB = {
  initializeApp,
  auth: {
    getAuth, setPersistence, browserLocalPersistence, onAuthStateChanged,
    signInWithPopup, GoogleAuthProvider, signOut,
    sendSignInLinkToEmail, isSignInWithEmailLink, signInWithEmailLink,
    connectAuthEmulator,
  },
  store: { getFirestore, doc, getDoc, setDoc, deleteDoc, connectFirestoreEmulator },
};
