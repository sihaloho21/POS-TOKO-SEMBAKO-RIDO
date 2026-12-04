import { useState, useEffect, useCallback } from 'react';
import { doc, onSnapshot, enableNetwork, getDocFromServer } from 'firebase/firestore';
import { db as firestoreDb, auth } from '@/firebase/config';

export type FirestoreConnectionState = 'ONLINE' | 'RECONNECTING' | 'OFFLINE';

export interface FirestoreConnectionInfo {
  state: FirestoreConnectionState;
  isOnline: boolean;
  isRetrying: boolean;
  latencyMs: number | null;
  lastConnectedAt: Date | null;
  errorMessage: string | null;
  isFromCache: boolean;
  retryConnection: () => Promise<boolean>;
}

export function useFirestoreConnection(): FirestoreConnectionInfo {
  const [isBrowserOnline, setIsBrowserOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [state, setState] = useState<FirestoreConnectionState>(
    typeof navigator !== 'undefined' && !navigator.onLine ? 'OFFLINE' : 'RECONNECTING'
  );
  const [isRetrying, setIsRetrying] = useState<boolean>(false);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [lastConnectedAt, setLastConnectedAt] = useState<Date | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isFromCache, setIsFromCache] = useState<boolean>(false);

  const measureServerPing = useCallback(async (): Promise<boolean> => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setState('OFFLINE');
      setErrorMessage('Koneksi internet perangkat terputus.');
      return false;
    }
    if (!auth.currentUser || auth.currentUser.isAnonymous || !auth.currentUser.emailVerified) {
      setState('OFFLINE');
      setErrorMessage('Akun Google Cloud belum terhubung/terverifikasi.');
      return false;
    }

    try {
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
        setErrorMessage('Izin Firestore ditolak (permission-denied). Periksa akun/rules.');
      } else if (!navigator.onLine) {
        setState('OFFLINE');
        setErrorMessage('Koneksi internet perangkat terputus.');
      } else {
        setState('RECONNECTING');
        setErrorMessage('Server Firestore belum merespons (mode cache/reconnect).');
      }
      return false;
    }
  }, []);

  const retryConnection = useCallback(async (): Promise<boolean> => {
    setIsRetrying(true);
    setState('RECONNECTING');
    setErrorMessage('Menyambungkan kembali ke database cloud Firestore...');

    try {
      await enableNetwork(firestoreDb);
      return await measureServerPing();
    } catch (err: any) {
      console.warn('Firestore enableNetwork retry error:', err);
      setState(navigator.onLine ? 'RECONNECTING' : 'OFFLINE');
      setErrorMessage(err?.message || 'Gagal menyambungkan kembali ke Firestore');
      return false;
    } finally {
      setIsRetrying(false);
    }
  }, [measureServerPing]);

  useEffect(() => {
    const handleOnline = async () => {
      setIsBrowserOnline(true);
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
      setErrorMessage('Koneksi internet perangkat terputus');
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [measureServerPing]);

  useEffect(() => {
    if (!isBrowserOnline) {
      setState('OFFLINE');
      return;
    }

    let isMounted = true;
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
            setErrorMessage('Koneksi internet terputus (data dari cache lokal)');
          } else if (snapshot.metadata.fromCache) {
            setState('RECONNECTING');
            setErrorMessage('Menampilkan cache lokal — menunggu konfirmasi server Cloud.');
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
            setErrorMessage('Akses Firestore ditolak (login Google / cek Security Rules).');
          } else if (!navigator.onLine) {
            setState('OFFLINE');
            setErrorMessage('Koneksi internet terputus');
          } else {
            setState('RECONNECTING');
            setErrorMessage('Menyambungkan kembali ke database cloud...');
          }
        }
      );

      return () => {
        isMounted = false;
        unsubscribe();
      };
    } catch (err: any) {
      setState('RECONNECTING');
      setErrorMessage(err?.message || 'Menghubungkan ke cloud...');
    }
  }, [isBrowserOnline, measureServerPing]);

  return {
    state,
    isOnline: state === 'ONLINE',
    isRetrying,
    latencyMs,
    lastConnectedAt,
    errorMessage,
    isFromCache,
    retryConnection,
  };
}
