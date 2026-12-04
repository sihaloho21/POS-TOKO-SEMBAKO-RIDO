import { useState, useEffect, useCallback } from 'react';
import { doc, onSnapshot, enableNetwork, getDocFromServer } from 'firebase/firestore';
import { db as firestoreDb, auth } from '@/firebase/config';
import { useCloudAuthStore } from '@/core/services/cloud-auth-service';

export type FirestoreConnectionState = 'ONLINE' | 'RECONNECTING' | 'OFFLINE';

export interface FirestoreConnectionInfo {
  state: FirestoreConnectionState;
  isOnline: boolean;
  isBrowserOnline: boolean;
  isCloudAuthenticated: boolean;
  isRetrying: boolean;
  latencyMs: number | null;
  lastConnectedAt: Date | null;
  errorMessage: string | null;
  isFromCache: boolean;
  retryConnection: () => Promise<boolean>;
}

export function useFirestoreConnection(): FirestoreConnectionInfo {
  const { isCloudConnected, firebaseUser } = useCloudAuthStore();
  const isCloudAuthenticated = Boolean(
    isCloudConnected &&
      firebaseUser &&
      !firebaseUser.isAnonymous &&
      firebaseUser.emailVerified
  );

  const [isBrowserOnline, setIsBrowserOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [state, setState] = useState<FirestoreConnectionState>(() => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return 'OFFLINE';
    return isCloudAuthenticated ? 'RECONNECTING' : 'OFFLINE';
  });
  const [isRetrying, setIsRetrying] = useState<boolean>(false);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [lastConnectedAt, setLastConnectedAt] = useState<Date | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isFromCache, setIsFromCache] = useState<boolean>(false);

  const measureServerPing = useCallback(async (): Promise<boolean> => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setState('OFFLINE');
      setErrorMessage('Koneksi internet terputus. Data tetap tersimpan aman di perangkat.');
      return false;
    }

    const current = auth.currentUser;
    if (!current || current.isAnonymous || !current.emailVerified || !isCloudAuthenticated) {
      setState('OFFLINE');
      setErrorMessage('Mode lokal aktif (akun Google Cloud belum terhubung). Data tersimpan aman di perangkat.');
      return false;
    }

    try {
      await enableNetwork(firestoreDb);
      const start = performance.now();
      await getDocFromServer(doc(firestoreDb, 'settings', 'store'));
      const ping = Math.max(1, Math.round(performance.now() - start));
      setLatencyMs(ping);
      setIsFromCache(false);
      setState('ONLINE');
      setErrorMessage(null);
      setLastConnectedAt(new Date());
      return true;
    } catch (err: any) {
      const msg = err?.message || String(err);
      if (msg.includes('permission-denied') || msg.includes('Missing or insufficient permissions')) {
        setState('OFFLINE');
        setErrorMessage('Izin sinkronisasi cloud ditolak. Periksa akun Google yang terhubung.');
      } else if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setState('OFFLINE');
        setErrorMessage('Koneksi internet terputus. Data tetap tersimpan aman di perangkat.');
      } else {
        setState('RECONNECTING');
        setErrorMessage('Menunggu respons server Cloud Firestore...');
      }
      return false;
    }
  }, [isCloudAuthenticated]);

  const retryConnection = useCallback(async (): Promise<boolean> => {
    setIsRetrying(true);
    setState('RECONNECTING');
    setErrorMessage('Menyambungkan kembali ke Cloud Firestore...');

    try {
      await enableNetwork(firestoreDb);
      return await measureServerPing();
    } catch (err: any) {
      console.warn('Firestore enableNetwork retry error:', err);
      const online = typeof navigator !== 'undefined' ? navigator.onLine : true;
      setState(online ? 'RECONNECTING' : 'OFFLINE');
      setErrorMessage(err?.message || 'Gagal menyambungkan kembali ke Cloud Firestore.');
      return false;
    } finally {
      setIsRetrying(false);
    }
  }, [measureServerPing]);

  useEffect(() => {
    const handleOnline = async () => {
      setIsBrowserOnline(true);
      if (!isCloudAuthenticated) return;
      setState('RECONNECTING');
      try {
        await enableNetwork(firestoreDb);
        await measureServerPing();
      } catch (err) {
        console.warn('Auto enableNetwork upon online event error:', err);
      }
    };

    const handleOffline = () => {
      setIsBrowserOnline(false);
      setState('OFFLINE');
      setErrorMessage('Koneksi internet terputus. Data tetap tersimpan aman di perangkat.');
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [isCloudAuthenticated, measureServerPing]);

  useEffect(() => {
    if (!isBrowserOnline) {
      setState('OFFLINE');
      setErrorMessage('Koneksi internet terputus. Data tetap tersimpan aman di perangkat.');
      return;
    }

    if (!isCloudAuthenticated) {
      setState('OFFLINE');
      setErrorMessage('Mode lokal aktif (akun Google Cloud belum terhubung).');
      return;
    }

    let isMounted = true;
    setState('RECONNECTING');
    measureServerPing();

    try {
      const settingsRef = doc(firestoreDb, 'settings', 'store');
      const unsubscribe = onSnapshot(
        settingsRef,
        { includeMetadataChanges: true },
        (snapshot) => {
          if (!isMounted) return;
          setIsFromCache(snapshot.metadata.fromCache);

          if (!navigator.onLine) {
            setState('OFFLINE');
            setErrorMessage('Koneksi internet terputus. Data tetap tersimpan aman di perangkat.');
          } else if (snapshot.metadata.fromCache) {
            setState('RECONNECTING');
            setErrorMessage('Menunggu sinkronisasi dengan server Cloud...');
          } else {
            setState('ONLINE');
            setErrorMessage(null);
            setLastConnectedAt(new Date());
          }
        },
        (error) => {
          if (!isMounted) return;
          console.warn('Firestore connection listener error:', error);
          const msg = error?.message || '';
          if (msg.includes('permission-denied') || msg.includes('Missing or insufficient permissions')) {
            setState('OFFLINE');
            setErrorMessage('Akses Cloud Firestore ditolak. Periksa login Google Anda.');
          } else if (!navigator.onLine) {
            setState('OFFLINE');
            setErrorMessage('Koneksi internet terputus.');
          } else {
            setState('RECONNECTING');
            setErrorMessage('Menyambungkan kembali ke Cloud Firestore...');
          }
        }
      );

      return () => {
        isMounted = false;
        unsubscribe();
      };
    } catch (err: any) {
      setState('RECONNECTING');
      setErrorMessage(err?.message || 'Menghubungkan ke Cloud...');
    }
  }, [isBrowserOnline, isCloudAuthenticated, measureServerPing]);

  return {
    state,
    isOnline: state === 'ONLINE',
    isBrowserOnline,
    isCloudAuthenticated,
    isRetrying,
    latencyMs,
    lastConnectedAt,
    errorMessage,
    isFromCache,
    retryConnection,
  };
}
