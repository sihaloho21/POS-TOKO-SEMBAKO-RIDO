import React, { useState } from 'react';
import {
  Wifi,
  WifiOff,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  Cloud,
  CloudOff,
  Clock,
  ChevronDown,
} from 'lucide-react';
import { useFirestoreConnection } from '@/hooks/useFirestoreConnection';
import { useCloudAuthStore, CloudAuthService } from '@/core/services/cloud-auth-service';
import { useDevModeStore } from '@/core/dev-mode-store';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/core/database';

export function ConnectionStatusIndicator() {
  const {
    state,
    isBrowserOnline,
    isCloudAuthenticated,
    isRetrying,
    latencyMs,
    lastConnectedAt,
    errorMessage,
    retryConnection,
  } = useFirestoreConnection();
  const { firebaseUser } = useCloudAuthStore();
  const { isDevMode } = useDevModeStore();
  const [showDetails, setShowDetails] = useState(false);
  const [isLoggingInGoogle, setIsLoggingInGoogle] = useState(false);

  const failedSyncCount = useLiveQuery(
    async () => {
      try {
        return await db.syncQueue.where('status').equals('FAILED').count();
      } catch {
        return 0;
      }
    },
    [],
    0
  );

  const handleConnectGoogle = async () => {
    setIsLoggingInGoogle(true);
    try {
      await CloudAuthService.loginWithGoogle();
    } catch (err: any) {
      console.warn('Google connection notice:', err?.message || err);
    } finally {
      setIsLoggingInGoogle(false);
    }
  };

  const formattedLastTime = lastConnectedAt
    ? lastConnectedAt.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : '-';

  const isLocalOnlyMode = isBrowserOnline && !isCloudAuthenticated;

  const badgeTone =
    state === 'ONLINE' && failedSyncCount === 0
      ? 'bg-emerald-50/80 border-emerald-200 text-emerald-800 hover:bg-emerald-100'
      : failedSyncCount > 0 || !isBrowserOnline
      ? 'bg-amber-50 border-amber-300 text-amber-900 hover:bg-amber-100'
      : state === 'RECONNECTING'
      ? 'bg-amber-50 border-amber-200 text-amber-800 hover:bg-amber-100'
      : 'bg-slate-100 border-slate-200 text-slate-700 hover:bg-slate-200/70';

  const statusLabel =
    state === 'ONLINE'
      ? 'Sinkron'
      : state === 'RECONNECTING'
      ? 'Menyambung'
      : isLocalOnlyMode
      ? 'Mode Lokal'
      : 'Terputus';

  return (
    <div className="relative inline-block text-left">
      <button
        type="button"
        onClick={() => setShowDetails(!showDetails)}
        className={`flex items-center gap-1.5 px-2.5 py-1.5 min-h-[34px] rounded-xl text-xs font-bold transition-all border cursor-pointer select-none whitespace-nowrap ${badgeTone}`}
        title={
          state === 'ONLINE'
            ? `Cloud tersinkron${latencyMs && isDevMode ? ` (${latencyMs}ms)` : ''} — Klik untuk detail`
            : isLocalOnlyMode
            ? 'Aplikasi berjalan di penyimpanan perangkat lokal — Klik untuk hubungkan Cloud'
            : 'Koneksi internet terputus — Data aman tersimpan di perangkat'
        }
      >
        {state === 'ONLINE' ? (
          <>
            <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
            <Wifi size={13} className="text-emerald-600 shrink-0" />
            <span className="text-[11px] font-bold tracking-tight">{statusLabel}</span>
          </>
        ) : state === 'RECONNECTING' ? (
          <>
            <RefreshCw size={12} className="animate-spin text-amber-600 shrink-0" />
            <span className="text-[11px] font-bold tracking-tight hidden sm:inline">{statusLabel}</span>
          </>
        ) : isLocalOnlyMode ? (
          <>
            <CloudOff size={13} className="text-slate-600 shrink-0" />
            <span className="text-[11px] font-bold tracking-tight hidden sm:inline">{statusLabel}</span>
          </>
        ) : (
          <>
            <WifiOff size={13} className="text-amber-700 shrink-0" />
            <span className="text-[11px] font-bold tracking-tight">{statusLabel}</span>
          </>
        )}

        <ChevronDown size={11} className="text-slate-500 shrink-0" />
      </button>

      {showDetails && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setShowDetails(false)} />

          <div className="absolute right-0 mt-2 w-72 max-w-[calc(100vw-24px)] bg-white rounded-2xl shadow-xl border border-slate-200 p-4 z-50 text-xs space-y-3 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between pb-2 border-b border-slate-100">
              <span className="font-extrabold text-slate-900 text-xs flex items-center gap-1.5">
                <Cloud size={14} className={state === 'ONLINE' ? 'text-emerald-600' : 'text-slate-500'} />
                Status Sinkronisasi
              </span>
              <span
                className={`px-2 py-0.5 rounded-lg text-[10px] font-black uppercase tracking-wider ${
                  state === 'ONLINE'
                    ? 'bg-emerald-100 text-emerald-800'
                    : state === 'RECONNECTING'
                    ? 'bg-amber-100 text-amber-800'
                    : isLocalOnlyMode
                    ? 'bg-slate-100 text-slate-700'
                    : 'bg-rose-100 text-rose-800'
                }`}
              >
                {statusLabel}
              </span>
            </div>

            <div className="space-y-2 text-[11px]">
              <div className="flex justify-between items-center text-slate-600">
                <span>Jaringan Internet:</span>
                <span className="font-bold flex items-center gap-1">
                  {isBrowserOnline ? (
                    <span className="text-emerald-700 flex items-center gap-1">
                      <CheckCircle2 size={12} /> Aktif
                    </span>
                  ) : (
                    <span className="text-rose-700 flex items-center gap-1">
                      <AlertCircle size={12} /> Terputus
                    </span>
                  )}
                </span>
              </div>

              <div className="flex justify-between items-center text-slate-600">
                <span>Cloud Database:</span>
                <span className="font-bold">
                  {state === 'ONLINE' ? (
                    <span className="text-emerald-700">Terhubung</span>
                  ) : state === 'RECONNECTING' ? (
                    <span className="text-amber-700">Menyambung...</span>
                  ) : isLocalOnlyMode ? (
                    <span className="text-slate-700">Penyimpanan Lokal</span>
                  ) : (
                    <span className="text-rose-700">Terputus</span>
                  )}
                </span>
              </div>

              <div className="flex justify-between items-center text-slate-600">
                <span>Akun Google Cloud:</span>
                <span className="font-bold">
                  {firebaseUser ? (
                    <span
                      className="text-emerald-700 truncate max-w-[140px] inline-block"
                      title={firebaseUser.email || firebaseUser.uid}
                    >
                      {firebaseUser.email || 'Terhubung'}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={handleConnectGoogle}
                      disabled={isLoggingInGoogle}
                      className="px-2.5 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-[10px] font-bold cursor-pointer disabled:opacity-50"
                    >
                      {isLoggingInGoogle ? 'Menghubungkan...' : 'Hubungkan Google'}
                    </button>
                  )}
                </span>
              </div>

              {latencyMs !== null && state === 'ONLINE' && isDevMode && (
                <div className="flex justify-between items-center text-slate-600">
                  <span>Respon Server:</span>
                  <span className="font-mono font-bold text-blue-700">{latencyMs} ms</span>
                </div>
              )}

              <div className="flex justify-between items-center text-slate-600">
                <span>Sinkron Terakhir:</span>
                <span className="font-mono text-slate-700 flex items-center gap-1">
                  <Clock size={11} className="text-slate-500" />
                  {formattedLastTime} WIB
                </span>
              </div>
            </div>

            {state !== 'ONLINE' && (
              <div className="p-2.5 bg-slate-50 rounded-xl border border-slate-200 text-[11px] text-slate-700 space-y-1">
                <div className="flex items-start gap-1.5 font-bold text-slate-800">
                  <AlertCircle size={14} className="text-slate-600 shrink-0 mt-0.5" />
                  <span>{isLocalOnlyMode ? 'Data Aman di Perangkat' : 'Koneksi Cloud Tertunda'}</span>
                </div>
                <p className="text-[10px] text-slate-600 leading-relaxed pl-5">
                  {errorMessage || 'Semua transaksi tetap tersimpan aman di perangkat dan akan otomatis tersinkron saat terhubung.'}
                </p>
              </div>
            )}

            <div className="pt-2 border-t border-slate-100 space-y-2">
              <button
                type="button"
                onClick={async () => {
                  try {
                    const result = await (await import('@/core/services/cloud-migration-service')).CloudMigrationService.syncAllBiDirectional();
                    if (result.success) {
                      const toast = (await import('@/core/toast-store')).useToastStore.getState().addToast;
                      toast(
                        `Sinkronisasi selesai! ${result.totalDownloaded} data diunduh, ${result.totalUploaded} data dikirim.`,
                        'success'
                      );
                    }
                  } catch (e: any) {
                    const toast = (await import('@/core/toast-store')).useToastStore.getState().addToast;
                    toast('Sinkronisasi gagal: ' + (e?.message || ''), 'error');
                  }
                }}
                className="w-full py-2.5 px-3 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold text-xs flex items-center justify-center gap-1.5 shadow-sm transition-all cursor-pointer"
              >
                <RefreshCw size={12} />
                <span>Sinkronkan Semua Data</span>
              </button>

              <div className="flex items-center justify-between text-[10px] text-slate-500">
                <span>Sinkron otomatis aktif</span>
                <button
                  type="button"
                  onClick={() => retryConnection()}
                  disabled={isRetrying}
                  className="flex items-center gap-1 text-blue-700 hover:text-blue-900 font-bold hover:underline cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw size={11} className={isRetrying ? 'animate-spin' : ''} />
                  <span>{isRetrying ? 'Menyambungkan...' : 'Coba Sambung Ulang'}</span>
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
