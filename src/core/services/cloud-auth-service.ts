import {
  signInWithPopup,
  GoogleAuthProvider,
  signOut,
  onAuthStateChanged,
  browserPopupRedirectResolver,
  type User as FirebaseUser,
} from 'firebase/auth';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { auth, db as firestoreDb } from '../../firebase/config';
import { create } from 'zustand';
import type { UserRole } from '../types';

export const ALLOWED_OWNER_EMAILS = new Set([
  'ridohaloho1@gmail.com',
  'ridohaloho@gmail.com',
]);

/**
 * True bila sesi saat ini adalah Owner terverifikasi lewat Google (bukan PIN
 * lokal). Dipakai sebagai gerbang fail-closed untuk operasi sensitif seperti
 * pembuatan Owner pertama dan reset PIN legacy. PIN lokal saja tidak cukup.
 */
export function isVerifiedGoogleOwner(): boolean {
  const store = useCloudAuthStore.getState();
  const user = store.firebaseUser;
  return Boolean(
    user && !user.isAnonymous && user.emailVerified && store.cloudRole === 'OWNER'
  );
}

interface CloudAuthState {
  firebaseUser: FirebaseUser | null;
  cloudRole: UserRole | null;
  isCloudConnected: boolean;
  isAuthenticating: boolean;
  cloudError: string | null;
  setFirebaseUser: (user: FirebaseUser | null, role?: UserRole | null) => void;
  setIsAuthenticating: (val: boolean) => void;
  setCloudError: (err: string | null) => void;
}

export const useCloudAuthStore = create<CloudAuthState>((set) => ({
  firebaseUser: auth.currentUser && !auth.currentUser.isAnonymous ? auth.currentUser : null,
  cloudRole: null,
  isCloudConnected: !!(auth.currentUser && !auth.currentUser.isAnonymous),
  isAuthenticating: false,
  cloudError: null,
  setFirebaseUser: (user, role = null) =>
    set({
      firebaseUser: user,
      cloudRole: role,
      isCloudConnected: !!(user && !user.isAnonymous),
      cloudError: null,
    }),
  setIsAuthenticating: (val) => set({ isAuthenticating: val }),
  setCloudError: (err) => set({ cloudError: err }),
}));

async function resolveVerifiedCloudRole(user: FirebaseUser): Promise<UserRole | null> {
  if (user.isAnonymous) {
    return null;
  }
  const email = (user.email || '').toLowerCase();
  if (!user.emailVerified || !email) {
    return null;
  }

  const userRef = doc(firestoreDb, 'users', user.uid);
  const snap = await getDoc(userRef);

  if (snap.exists()) {
    const data = snap.data();
    if (data?.status === 'INACTIVE') {
      return null;
    }
    // Backfill email pada dokumen user lama yang belum memilikinya, agar
    // pemeriksaan email di firestore.rules (data.email == token.email) bisa
    // berlaku untuk staf sah. Tanpa ini dokumen lama akan ditolak rules.
    if (data?.email !== email) {
      await setDoc(userRef, { email, updatedAt: new Date().toISOString() }, { merge: true }).catch(() => {});
    }
    const existingRole = data?.role;
    if (existingRole === 'OWNER' || existingRole === 'KASIR' || existingRole === 'MANAGER' || existingRole === 'WAREHOUSE') {
      return existingRole;
    }
    return null;
  }

  // Bootstrap first verified owner only for explicitly allowlisted owner email
  if (ALLOWED_OWNER_EMAILS.has(email)) {
    const now = new Date().toISOString();
    await setDoc(userRef, {
      userId: user.uid,
      name: user.displayName || 'Owner Rido',
      email,
      role: 'OWNER',
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    });
    return 'OWNER';
  }

  return null;
}

// Listen to Firebase auth state changes
onAuthStateChanged(auth, async (user) => {
  const store = useCloudAuthStore.getState();

  if (!user) {
    store.setFirebaseUser(null, null);
    return;
  }

  if (user.isAnonymous) {
    // Reject anonymous sessions immediately
    try {
      await signOut(auth);
    } catch {
      // Ignore signOut failure
    }
    store.setFirebaseUser(null, null);
    return;
  }

  try {
    const verifiedRole = await resolveVerifiedCloudRole(user);
    if (!verifiedRole) {
      await signOut(auth).catch(() => {});
      store.setFirebaseUser(null, null);
      store.setCloudError('Akun Google belum terverifikasi atau tidak terdaftar sebagai staf toko.');
      return;
    }

    store.setFirebaseUser(user, verifiedRole);

    // Trigger cloud migration once verified authenticated session is available
    import('./cloud-migration-service').then(({ CloudMigrationService }) => {
      CloudMigrationService.migrateLocalToCloud().catch((err) =>
        console.warn('Cloud migration on auth change notice:', err)
      );
    });
  } catch (e: any) {
    console.warn('Cloud role verification warning:', e?.message || e);
    store.setFirebaseUser(null, null);
    store.setCloudError(e?.message || 'Gagal memverifikasi hak akses akun Cloud.');
  }
});

export class CloudAuthService {
  /**
   * Returns current verified non-anonymous Firebase user, or null if not connected.
   * Never creates anonymous sessions or assigns client-supplied roles.
   */
  static async ensureAuthenticated(): Promise<FirebaseUser | null> {
    const user = auth.currentUser;
    if (!user || user.isAnonymous || !user.emailVerified) {
      return null;
    }
    return user;
  }

  /**
   * Signs in using Google Popup provider and verifies email + allowlist/Firestore role.
   */
  static async loginWithGoogle(): Promise<{ user: FirebaseUser; role: UserRole }> {
    const store = useCloudAuthStore.getState();
    store.setIsAuthenticating(true);
    store.setCloudError(null);

    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      const cred = await signInWithPopup(auth, provider, browserPopupRedirectResolver);

      const verifiedRole = await resolveVerifiedCloudRole(cred.user);
      if (!verifiedRole) {
        await signOut(auth).catch(() => {});
        throw new Error(
          'Akses ditolak: Akun Google Anda belum terverifikasi atau tidak terdaftar sebagai pengguna toko.'
        );
      }

      store.setFirebaseUser(cred.user, verifiedRole);
      return { user: cred.user, role: verifiedRole };
    } catch (err: any) {
      console.warn('Google Sign-In Notice:', err?.code || err?.message || err);
      let userFriendlyMsg = err?.message || 'Gagal login dengan akun Google';
      if (err?.code === 'auth/popup-blocked') {
        userFriendlyMsg =
          'Jendela pop-up login Google diblokir oleh browser. Harap izinkan pop-up (Allow pop-ups) pada browser Anda.';
      } else if (err?.code === 'auth/popup-closed-by-user') {
        userFriendlyMsg = 'Login dibatalkan (jendela pop-up ditutup sebelum selesai).';
      } else if (err?.code === 'auth/unauthorized-domain') {
        userFriendlyMsg =
          'Domain aplikasi ini belum terdaftar di Firebase Console > Authentication > Settings > Authorized Domains.';
      }
      store.setCloudError(userFriendlyMsg);
      throw new Error(userFriendlyMsg);
    } finally {
      store.setIsAuthenticating(false);
    }
  }

  /**
   * Disconnects/signs out from Firebase Cloud.
   */
  static async logout(): Promise<void> {
    await signOut(auth);
    useCloudAuthStore.getState().setFirebaseUser(null, null);
  }
}
