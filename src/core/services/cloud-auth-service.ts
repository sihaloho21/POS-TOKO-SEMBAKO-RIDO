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
import { db as localDb } from '../database';
import { create } from 'zustand';
import type { User, UserRole } from '../types';

export const ALLOWED_OWNER_EMAILS = new Set([
  'ridohaloho1@gmail.com',
  'ridohaloho@gmail.com',
]);

/**
 * Computes lowercase SHA-256 hex digest using WebCrypto for deterministic
 * per-email staff invitation document IDs (`invite_<sha256>`).
 */
export async function getStaffInviteDocId(email: string): Promise<string> {
  const normalized = email.trim().toLowerCase();
  const data = new TextEncoder().encode(normalized);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hex = Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `invite_${hex}`;
}

/**
 * True when the active session is a verified Google Owner.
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
  isAuthInitialized: boolean;
  cloudError: string | null;
  setFirebaseUser: (user: FirebaseUser | null, role?: UserRole | null) => void;
  setIsAuthenticating: (val: boolean) => void;
  setIsAuthInitialized: (val: boolean) => void;
  setCloudError: (err: string | null) => void;
}

export const useCloudAuthStore = create<CloudAuthState>((set) => ({
  firebaseUser: auth.currentUser && !auth.currentUser.isAnonymous ? auth.currentUser : null,
  cloudRole: null,
  isCloudConnected: !!(auth.currentUser && !auth.currentUser.isAnonymous),
  isAuthenticating: false,
  isAuthInitialized: false,
  cloudError: null,
  setFirebaseUser: (user, role = null) =>
    set({
      firebaseUser: user,
      cloudRole: role,
      isCloudConnected: !!(user && !user.isAnonymous && user.emailVerified && Boolean(role)),
      cloudError: null,
    }),
  setIsAuthenticating: (val) => set({ isAuthenticating: val }),
  setIsAuthInitialized: (val) => set({ isAuthInitialized: val }),
  setCloudError: (err) => set({ cloudError: err }),
}));

async function resolveVerifiedCloudUser(user: FirebaseUser): Promise<{ role: UserRole; userRecord: User } | null> {
  if (user.isAnonymous) {
    return null;
  }
  const email = (user.email || '').trim().toLowerCase();
  if (!user.emailVerified || !email) {
    return null;
  }

  const now = new Date().toISOString();
  const userRef = doc(firestoreDb, 'users', user.uid);
  const snap = await getDoc(userRef);

  if (snap.exists()) {
    const data = snap.data();
    if (data?.status === 'INACTIVE') {
      return null;
    }
    if (data?.email !== email) {
      await setDoc(userRef, { email, updatedAt: now }, { merge: true }).catch(() => {});
    }
    const existingRole = data?.role;
    if (existingRole === 'OWNER' || existingRole === 'KASIR') {
      const userRecord: User = {
        userId: user.uid,
        name: String(data?.name || user.displayName || (existingRole === 'OWNER' ? 'Owner Rido' : 'Kasir')),
        email,
        role: existingRole,
        status: 'ACTIVE',
        invitedFromId: typeof data?.invitedFromId === 'string' ? data.invitedFromId : undefined,
        createdAt: String(data?.createdAt || now),
        updatedAt: now,
      };
      return { role: existingRole, userRecord };
    }
    return null;
  }

  // Bootstrap first verified owner only for explicitly allowlisted owner email
  if (ALLOWED_OWNER_EMAILS.has(email)) {
    const ownerDoc: User = {
      userId: user.uid,
      name: user.displayName || 'Owner Rido',
      email,
      role: 'OWNER',
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    };
    await setDoc(userRef, ownerDoc);
    return { role: 'OWNER', userRecord: ownerDoc };
  }

  // Check if this Google email has an active staff invitation created by Owner
  const inviteId = await getStaffInviteDocId(email);
  try {
    const inviteSnap = await getDoc(doc(firestoreDb, 'users', inviteId));
    if (inviteSnap.exists()) {
      const inv = inviteSnap.data();
      const invEmail = String(inv?.email || '').trim().toLowerCase();
      const invRole = inv?.role;
      if (
        inv?.status === 'ACTIVE' &&
        invEmail === email &&
        (invRole === 'OWNER' || invRole === 'KASIR')
      ) {
        const claimedDoc: User = {
          userId: user.uid,
          name: String(inv?.name || user.displayName || (invRole === 'OWNER' ? 'Owner' : 'Kasir')),
          email,
          role: invRole,
          status: 'ACTIVE',
          invitedFromId: inviteId,
          createdAt: now,
          updatedAt: now,
        };
        await setDoc(userRef, claimedDoc);
        return { role: invRole, userRecord: claimedDoc };
      }
    }
  } catch {
    // Expected permission-denied when no invite document exists for this email
  }

  return null;
}

async function syncAuthenticatedSession(userRecord: User | null): Promise<void> {
  const { useAuthStore } = await import('../auth-store');
  if (!userRecord) {
    useAuthStore.setState({ currentUser: null, isAuthenticated: false });
    return;
  }
  await localDb.users.put(userRecord).catch((err) => {
    console.warn('Local Dexie user sync warning:', err);
  });
  useAuthStore.setState({ currentUser: userRecord, isAuthenticated: true });
}

let authReadyPromise: Promise<void> | null = null;
let resolveAuthReady: (() => void) | null = null;

function ensureAuthReadyPromise(): Promise<void> {
  if (!authReadyPromise) {
    authReadyPromise = new Promise<void>((resolve) => {
      resolveAuthReady = resolve;
    });
  }
  return authReadyPromise;
}

ensureAuthReadyPromise();

// Listen to Firebase auth state changes (single source of truth for website access)
onAuthStateChanged(auth, async (user) => {
  const store = useCloudAuthStore.getState();

  try {
    if (!user) {
      await syncAuthenticatedSession(null);
      store.setFirebaseUser(null, null);
      return;
    }

    if (user.isAnonymous) {
      await signOut(auth).catch(() => {});
      await syncAuthenticatedSession(null);
      store.setFirebaseUser(null, null);
      return;
    }

    const resolved = await resolveVerifiedCloudUser(user);
    if (!resolved) {
      await signOut(auth).catch(() => {});
      await syncAuthenticatedSession(null);
      store.setFirebaseUser(null, null);
      store.setCloudError(
        'Akses ditolak: Akun Google Anda belum terverifikasi atau tidak terdaftar sebagai staf toko.'
      );
      return;
    }

    await syncAuthenticatedSession(resolved.userRecord);
    store.setFirebaseUser(user, resolved.role);

    // Trigger cloud migration once verified authenticated session is available
    import('./cloud-migration-service').then(({ CloudMigrationService }) => {
      CloudMigrationService.migrateLocalToCloud().catch((err) =>
        console.warn('Cloud migration on auth change notice:', err)
      );
    });
  } catch (e: any) {
    console.warn('Cloud role verification warning:', e?.message || e);
    await syncAuthenticatedSession(null);
    store.setFirebaseUser(null, null);
    store.setCloudError(e?.message || 'Gagal memverifikasi hak akses akun Cloud.');
  } finally {
    store.setIsAuthInitialized(true);
    if (resolveAuthReady) {
      resolveAuthReady();
      resolveAuthReady = null;
    }
  }
});

export class CloudAuthService {
  static async waitForAuthInit(): Promise<void> {
    if (useCloudAuthStore.getState().isAuthInitialized) return;
    await ensureAuthReadyPromise();
  }

  /**
   * Returns current verified non-anonymous Firebase user, or null if not connected.
   */
  static async ensureAuthenticated(): Promise<FirebaseUser | null> {
    await this.waitForAuthInit();
    const user = auth.currentUser;
    if (!user || user.isAnonymous || !user.emailVerified) {
      return null;
    }
    return user;
  }

  /**
   * Signs in using Google Popup provider and verifies email + allowlist/Firestore role.
   */
  static async loginWithGoogle(): Promise<{ user: FirebaseUser; role: UserRole; userRecord: User }> {
    const store = useCloudAuthStore.getState();
    store.setIsAuthenticating(true);
    store.setCloudError(null);

    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      const cred = await signInWithPopup(auth, provider, browserPopupRedirectResolver);

      const resolved = await resolveVerifiedCloudUser(cred.user);
      if (!resolved) {
        await signOut(auth).catch(() => {});
        await syncAuthenticatedSession(null);
        throw new Error(
          'Akses ditolak: Akun Google Anda belum terverifikasi atau belum didaftarkan oleh Pemilik toko.'
        );
      }

      await syncAuthenticatedSession(resolved.userRecord);
      store.setFirebaseUser(cred.user, resolved.role);
      store.setIsAuthInitialized(true);
      return { user: cred.user, role: resolved.role, userRecord: resolved.userRecord };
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
   * Disconnects/signs out from Firebase Cloud and clears active session.
   */
  static async logout(): Promise<void> {
    await signOut(auth);
    await syncAuthenticatedSession(null);
    useCloudAuthStore.getState().setFirebaseUser(null, null);
  }
}
