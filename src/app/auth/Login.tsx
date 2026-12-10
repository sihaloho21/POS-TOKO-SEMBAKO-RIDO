import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { db } from '@/core/database';
import { ShieldCheck, UserCheck, AlertCircle, Lock, HelpCircle } from 'lucide-react';
import { StoreStatusService } from '@/core/services/store-status-service';
import { CloudAuthService, useCloudAuthStore } from '@/core/services/cloud-auth-service';
import FirebaseAuthGuideModal from '@/app/settings/FirebaseAuthGuideModal';

export default function Login() {
  const [isInitializing, setIsInitializing] = useState(true);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [googleError, setGoogleError] = useState<string | null>(null);
  const [isGuideOpen, setIsGuideOpen] = useState(false);

  const cloudError = useCloudAuthStore((s) => s.cloudError);

  useEffect(() => {
    async function init() {
      try {
        const paymentMethodCount = await db.paymentMethods.count();
        if (paymentMethodCount === 0) {
          await db.paymentMethods.bulkAdd([
            { id: 'CASH', name: 'Tunai (Cash)', type: 'CASH', mdrPercent: 0, status: 'ACTIVE' },
            { id: 'QRIS', name: 'BCA QRIS', type: 'QRIS', mdrPercent: 0.7, status: 'ACTIVE' },
            { id: 'DEBIT', name: 'Debit Card', type: 'CARD', mdrPercent: 0.15, status: 'ACTIVE' },
          ]);
        }

        await StoreStatusService.ensureInitialized().catch((e) =>
          console.warn('Store status init error:', e)
        );
      } catch (err) {
        console.warn('Login init warning:', err);
      } finally {
        setIsInitializing(false);
      }
    }
    init();
  }, []);

  const handleGoogleLogin = async () => {
    setGoogleLoading(true);
    setGoogleError(null);
    try {
      await CloudAuthService.loginWithGoogle();
    } catch (err: any) {
      console.warn('Google sign-in attempt notice:', err?.message || err);
      setGoogleError(err?.message || 'Gagal login dengan akun Google');
    } finally {
      setGoogleLoading(false);
    }
  };

  if (isInitializing) return null;

  const displayedError = googleError || cloudError;

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 select-none">
      <motion.div
        initial={{ opacity: 0, y: 18 }}
        animate={{ opacity: 1, y: 0 }}
        className="w-full max-w-md bg-white rounded-3xl shadow-xl p-8 border border-slate-200 relative"
      >
        <div className="text-center mb-6">
          <div className="w-16 h-16 bg-white rounded-2xl flex items-center justify-center mx-auto mb-3.5 shadow-md border border-slate-100 p-2">
            <img
              src="/assets/aistudio/LOGO_PS_0fc4cc95.png"
              alt="Logo Toko Sembako Riama"
              className="w-full h-full object-contain"
            />
          </div>
          <h1 className="text-2xl font-black text-slate-900 tracking-tight uppercase">
            TOKO SEMBAKO RIAMA
          </h1>
          <p className="text-xs text-slate-500 font-bold uppercase tracking-wider mt-1">
            Akses Khusus Akun Google Terdaftar
          </p>
        </div>

        <div className="mb-6 bg-slate-50 border border-slate-200/80 rounded-2xl p-3.5">
          <p className="text-[10px] font-black uppercase tracking-widest text-slate-500 text-center mb-2.5">
            PERAN AKSES TOKO
          </p>
          <div className="grid grid-cols-2 gap-2.5">
            <div className="flex flex-col items-center p-3 bg-white border border-blue-200 rounded-xl text-center">
              <div className="flex items-center gap-1.5 text-blue-700 font-black text-xs uppercase tracking-wider mb-0.5">
                <ShieldCheck size={14} />
                OWNER
              </div>
              <span className="text-[11px] font-semibold text-slate-500">Pemilik Toko</span>
            </div>

            <div className="flex flex-col items-center p-3 bg-white border border-emerald-200 rounded-xl text-center">
              <div className="flex items-center gap-1.5 text-emerald-700 font-black text-xs uppercase tracking-wider mb-0.5">
                <UserCheck size={14} />
                KASIR
              </div>
              <span className="text-[11px] font-semibold text-slate-500">Staf Kasir</span>
            </div>
          </div>
        </div>

        <AnimatePresence>
          {displayedError && (
            <motion.div
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              className="mb-4 p-3.5 bg-rose-50 border border-rose-200 rounded-2xl flex items-start gap-2.5 text-xs text-rose-800 font-semibold leading-relaxed"
            >
              <AlertCircle size={16} className="text-rose-600 shrink-0 mt-0.5" />
              <span>{displayedError}</span>
            </motion.div>
          )}
        </AnimatePresence>

        <button
          type="button"
          onClick={handleGoogleLogin}
          disabled={googleLoading}
          className="w-full flex items-center justify-center gap-3 py-3.5 px-5 bg-white hover:bg-slate-50 border-2 border-slate-200 hover:border-blue-400 rounded-2xl text-sm font-extrabold text-slate-800 shadow-sm transition-all active:scale-98 disabled:opacity-60 cursor-pointer"
        >
          <svg className="w-5 h-5 shrink-0" viewBox="0 0 24 24">
            <path
              fill="#4285F4"
              d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
            />
            <path
              fill="#34A853"
              d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
            />
            <path
              fill="#FBBC05"
              d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
            />
            <path
              fill="#EA4335"
              d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
            />
          </svg>
          <span>{googleLoading ? 'Memverifikasi Akun Google...' : 'Masuk dengan Google'}</span>
        </button>

        <div className="mt-5 p-3.5 rounded-2xl bg-blue-50/70 border border-blue-100 text-[11px] text-slate-600 leading-relaxed flex items-start gap-2.5">
          <Lock size={15} className="text-blue-600 shrink-0 mt-0.5" />
          <div>
            <p className="font-bold text-slate-800 mb-0.5">Login PIN Dinonaktifkan</p>
            <p>
              Demi keamanan toko, seluruh akses ke website hanya menggunakan akun Google
              terverifikasi yang didaftarkan oleh Owner di menu Pengaturan.
            </p>
          </div>
        </div>

        <div className="mt-5 pt-3 border-t border-slate-100 flex flex-col items-center gap-2 text-center">
          <button
            type="button"
            onClick={() => setIsGuideOpen(true)}
            className="inline-flex items-center gap-1.5 text-[11px] font-bold text-blue-600 hover:text-blue-800 cursor-pointer"
          >
            <HelpCircle size={13} />
            <span>Kendala pop-up atau domain Google Login?</span>
          </button>
          <p className="text-[11px] text-slate-400 font-medium">
            © 2026 Rido Alpredo Sihaloho. All rights reserved.
          </p>
        </div>
      </motion.div>

      <FirebaseAuthGuideModal isOpen={isGuideOpen} onClose={() => setIsGuideOpen(false)} />
    </div>
  );
}
