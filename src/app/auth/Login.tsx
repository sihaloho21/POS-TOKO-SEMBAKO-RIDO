import React, { useState, useEffect, useRef } from 'react';
import { useAuthStore } from '@/core/auth-store';
import { motion, AnimatePresence } from 'motion/react';
import { db } from '@/core/database';
import { Keypad } from '@/components/Keypad';
import { Lock, ShieldCheck, UserCheck, Keyboard, KeyRound, CheckCircle2 } from 'lucide-react';
import { StoreStatusService } from '@/core/services/store-status-service';
import { CloudAuthService, useCloudAuthStore } from '@/core/services/cloud-auth-service';
import { getPinLockoutRemainingSeconds } from '@/core/utils/pin-crypto';

export default function Login() {
  const [pin, setPin] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isInitializing, setIsInitializing] = useState(true);
  const [needsInitialSetup, setNeedsInitialSetup] = useState(false);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [googleError, setGoogleError] = useState<string | null>(null);
  const [lockoutSeconds, setLockoutSeconds] = useState(0);

  // First-run setup form state (when no Owner exists in DB yet)
  const [setupOwnerName, setSetupOwnerName] = useState('Owner Rido');
  const [setupOwnerPin, setSetupOwnerPin] = useState('');
  const [setupOwnerPinConfirm, setSetupOwnerPinConfirm] = useState('');
  const [setupKasirName, setSetupKasirName] = useState('Kasir Romuel');
  const [setupKasirPin, setSetupKasirPin] = useState('');
  const [setupError, setSetupError] = useState<string | null>(null);
  const [isSavingSetup, setIsSavingSetup] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const { login, hasConfiguredOwner, setupInitialAccounts } = useAuthStore();
  // Gerbang setup awal: pembuatan Owner lokal HANYA setelah login Google
  // terverifikasi sebagai Owner. Tanpa itu form PIN awal dinonaktifkan.
  const { firebaseUser, cloudRole } = useCloudAuthStore();
  const isGoogleOwnerVerified = Boolean(
    firebaseUser && !firebaseUser.isAnonymous && firebaseUser.emailVerified && cloudRole === 'OWNER'
  );

  useEffect(() => {
    async function init() {
      try {
        const ownerExists = await hasConfiguredOwner();
        setNeedsInitialSetup(!ownerExists);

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
        setLockoutSeconds(getPinLockoutRemainingSeconds('login'));
        setIsInitializing(false);
      }
    }
    init();
  }, [hasConfiguredOwner]);

  useEffect(() => {
    if (lockoutSeconds <= 0) return;
    const timer = setInterval(() => {
      const rem = getPinLockoutRemainingSeconds('login');
      setLockoutSeconds(rem);
      if (rem <= 0) {
        setErrorMsg(null);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [lockoutSeconds]);

  useEffect(() => {
    if (!isInitializing && !needsInitialSetup) {
      inputRef.current?.focus();
    }
  }, [isInitializing, needsInitialSetup]);

  const handleInputDigit = (digit: string) => {
    if (isLoggingIn || needsInitialSetup || lockoutSeconds > 0) return;
    if (errorMsg) setErrorMsg(null);
    setPin((prev) => {
      if (prev.length >= 6) return prev;
      const newPin = prev + digit;
      if (newPin.length === 6) {
        triggerLogin(newPin);
      }
      return newPin;
    });
  };

  const handleBackspace = () => {
    if (isLoggingIn || needsInitialSetup) return;
    if (errorMsg) setErrorMsg(null);
    setPin((prev) => prev.slice(0, -1));
  };

  const handleClear = () => {
    if (isLoggingIn || needsInitialSetup) return;
    if (errorMsg) setErrorMsg(null);
    setPin('');
  };

  const triggerLogin = async (finalPin: string) => {
    setIsLoggingIn(true);
    try {
      const success = await login(finalPin);
      if (!success) {
        const rem = getPinLockoutRemainingSeconds('login');
        setLockoutSeconds(rem);
        setErrorMsg(
          rem > 0
            ? `Terlalu banyak percobaan salah. Coba lagi dalam ${rem} detik.`
            : 'PIN salah. Silakan coba lagi.'
        );
        setPin('');
        inputRef.current?.focus();
      }
    } catch (err: any) {
      const rem = getPinLockoutRemainingSeconds('login');
      setLockoutSeconds(rem);
      setErrorMsg(err?.message || 'PIN salah. Silakan coba lagi.');
      setPin('');
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleInitialSetupSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSetupError(null);
    if (!isGoogleOwnerVerified) {
      setSetupError(
        'Login Google terverifikasi sebagai Owner dulu (tombol di bawah), baru PIN awal bisa dibuat. Pembuatan Owner lokal tanpa Google tidak diizinkan.'
      );
      return;
    }
    if (!/^\d{6}$/.test(setupOwnerPin)) {
      setSetupError('PIN Owner harus tepat 6 digit angka.');
      return;
    }
    if (setupOwnerPin !== setupOwnerPinConfirm) {
      setSetupError('Konfirmasi PIN Owner tidak cocok.');
      return;
    }
    if (setupKasirPin && !/^\d{6}$/.test(setupKasirPin)) {
      setSetupError('PIN Kasir harus tepat 6 digit angka (atau kosongkan jika belum perlu).');
      return;
    }

    setIsSavingSetup(true);
    try {
      const owner = await setupInitialAccounts({
        ownerName: setupOwnerName,
        ownerPin: setupOwnerPin,
        kasirName: setupKasirName,
        kasirPin: setupKasirPin || undefined,
      });
      useAuthStore.setState({ currentUser: owner, isAuthenticated: true });
    } catch (err: any) {
      setSetupError(err?.message || 'Gagal menyimpan pengaturan PIN awal.');
    } finally {
      setIsSavingSetup(false);
    }
  };

  const handleGoogleLogin = async () => {
    setGoogleLoading(true);
    setGoogleError(null);
    try {
      const { user: fbUser, role } = await CloudAuthService.loginWithGoogle();
      let localUser = await db.users.get(fbUser.uid);

      if (!localUser) {
        const now = new Date().toISOString();
        localUser = {
          userId: fbUser.uid,
          name: fbUser.displayName || (role === 'OWNER' ? 'Owner Rido' : 'Kasir'),
          role,
          pinHash: '', // Cloud-authenticated user without local PIN until configured in Settings
          status: 'ACTIVE',
          createdAt: now,
          updatedAt: now,
        };
        await db.users.put(localUser);
      } else if (localUser.role !== role) {
        localUser = {
          ...localUser,
          role,
          updatedAt: new Date().toISOString(),
        };
        await db.users.put(localUser);
      }

      if (localUser.status === 'INACTIVE') {
        throw new Error('Akun pengguna berstatus nonaktif.');
      }

      useAuthStore.setState({ currentUser: localUser, isAuthenticated: true });
    } catch (err: any) {
      console.warn('Google sign-in attempt notice:', err?.message || err);
      setGoogleError(err?.message || 'Gagal login dengan akun Google');
    } finally {
      setGoogleLoading(false);
    }
  };

  const handleKeyPress = (val: string) => {
    if (val === 'clear') {
      handleBackspace();
    } else if (/^[0-9]$/.test(val)) {
      handleInputDigit(val);
    }
  };

  useEffect(() => {
    if (needsInitialSetup) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.altKey || e.metaKey) return;

      if (/^[0-9]$/.test(e.key)) {
        e.preventDefault();
        handleInputDigit(e.key);
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        handleBackspace();
      } else if (e.key === 'Escape' || e.key === 'Delete') {
        e.preventDefault();
        handleClear();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (pin.length === 6 && !isLoggingIn) {
          triggerLogin(pin);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [pin, isLoggingIn, errorMsg, needsInitialSetup, lockoutSeconds]);

  if (isInitializing) return null;

  if (needsInitialSetup) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          className="w-full max-w-md bg-white rounded-3xl shadow-xl p-8 border border-slate-200"
        >
          <div className="text-center mb-6">
            <div className="w-14 h-14 bg-blue-600 rounded-2xl flex items-center justify-center mx-auto mb-3 shadow-lg shadow-blue-200">
              <KeyRound className="text-white w-7 h-7" />
            </div>
            <h1 className="text-xl font-black text-slate-900 tracking-tight uppercase">
              Aktivasi Keamanan Awal
            </h1>
            <p className="text-xs text-slate-500 font-medium mt-1">
              Belum ada akun Owner di perangkat ini. Login Google Owner terverifikasi
              dulu, baru buat PIN 6-digit lokal Anda.
            </p>
          </div>

          {!isGoogleOwnerVerified ? (
            <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-[11px] text-amber-900 font-medium leading-relaxed">
              <strong>Langkah 0 — wajib:</strong> hubungkan akun Google Owner
              terverifikasi lewat tombol di bawah. Pembuatan akun Owner lokal tanpa
              verifikasi Google tidak diizinkan, agar perangkat baru tidak bisa
              membuat Owner sendiri.
            </div>
          ) : (
            <div className="p-3 rounded-2xl bg-emerald-50 border border-emerald-200 text-[11px] text-emerald-900 font-medium leading-relaxed">
              Akun Google Owner terverifikasi: <strong>{firebaseUser?.email}</strong>.
              Sekarang buat PIN lokal Anda.
            </div>
          )}

          <form onSubmit={handleInitialSetupSubmit} className="space-y-4">
            <div className="p-4 rounded-2xl bg-blue-50/70 border border-blue-100 space-y-3">
              <p className="text-[11px] font-black uppercase tracking-wider text-blue-700">
                1. Akun Owner (Wajib)
              </p>
              <div>
                <label className="text-[10px] font-bold uppercase text-slate-500 block mb-1">
                  Nama Owner
                </label>
                <input
                  type="text"
                  value={setupOwnerName}
                  onChange={(e) => setSetupOwnerName(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-900 outline-none focus:border-blue-500"
                  required
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[10px] font-bold uppercase text-slate-500 block mb-1">
                    PIN Owner (6 Digit)
                  </label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={6}
                    value={setupOwnerPin}
                    onChange={(e) => setSetupOwnerPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="••••••"
                    className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-xs font-mono font-bold text-slate-900 outline-none focus:border-blue-500"
                    required
                  />
                </div>
                <div>
                  <label className="text-[10px] font-bold uppercase text-slate-500 block mb-1">
                    Ulangi PIN Owner
                  </label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={6}
                    value={setupOwnerPinConfirm}
                    onChange={(e) =>
                      setSetupOwnerPinConfirm(e.target.value.replace(/\D/g, '').slice(0, 6))
                    }
                    placeholder="••••••"
                    className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-xs font-mono font-bold text-slate-900 outline-none focus:border-blue-500"
                    required
                  />
                </div>
              </div>
            </div>

            <div className="p-4 rounded-2xl bg-emerald-50/70 border border-emerald-100 space-y-3">
              <p className="text-[11px] font-black uppercase tracking-wider text-emerald-700">
                2. Akun Kasir (Opsional)
              </p>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[10px] font-bold uppercase text-slate-500 block mb-1">
                    Nama Kasir
                  </label>
                  <input
                    type="text"
                    value={setupKasirName}
                    onChange={(e) => setSetupKasirName(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-900 outline-none focus:border-emerald-500"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-bold uppercase text-slate-500 block mb-1">
                    PIN Kasir (6 Digit)
                  </label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={6}
                    value={setupKasirPin}
                    onChange={(e) => setSetupKasirPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="Opsional"
                    className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-xs font-mono font-bold text-slate-900 outline-none focus:border-emerald-500"
                  />
                </div>
              </div>
            </div>

            {setupError && (
              <p className="text-xs font-bold text-rose-600 text-center bg-rose-50 border border-rose-200 rounded-xl py-2 px-3">
                {setupError}
              </p>
            )}

            <button
              type="submit"
              disabled={isSavingSetup || !isGoogleOwnerVerified}
              className="w-full py-3 bg-blue-600 hover:bg-blue-500 text-white rounded-2xl font-black text-xs uppercase tracking-widest shadow-lg shadow-blue-200 transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
            >
              <CheckCircle2 size={16} />
              <span>{isSavingSetup ? 'Menyimpan...' : 'Aktifkan & Masuk'}</span>
            </button>
          </form>

          <div className="mt-4 pt-4 border-t border-slate-100">
            <button
              type="button"
              onClick={handleGoogleLogin}
              disabled={googleLoading}
              className="w-full flex items-center justify-center gap-2 py-2.5 px-4 bg-white hover:bg-slate-50 border border-slate-200 rounded-2xl text-xs font-bold text-slate-700 cursor-pointer"
            >
              <span>
                {googleLoading
                  ? 'Menghubungkan Akun Google...'
                  : 'Login Google Cloud Owner Terverifikasi (wajib dulu)'}
              </span>
            </button>
            {googleError && (
              <p className="text-[10px] text-amber-700 text-center mt-1.5 font-medium">
                {googleError}
              </p>
            )}
          </div>
        </motion.div>
      </div>
    );
  }

  return (
    <div
      className="min-h-screen bg-slate-50 flex items-center justify-center p-4 cursor-default select-none"
      onClick={() => inputRef.current?.focus()}
    >
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        className="w-full max-w-md bg-white rounded-3xl shadow-xl p-8 border border-slate-200 relative"
      >
        <input
          ref={inputRef}
          type="password"
          inputMode="numeric"
          pattern="[0-9]*"
          maxLength={6}
          autoFocus
          value={pin}
          onChange={(e) => {
            const clean = e.target.value.replace(/\D/g, '').slice(0, 6);
            if (errorMsg) setErrorMsg(null);
            setPin(clean);
            if (clean.length === 6 && !isLoggingIn && lockoutSeconds <= 0) {
              triggerLogin(clean);
            }
          }}
          className="absolute -top-[9999px] -left-[9999px] opacity-0 pointer-events-none"
          tabIndex={-1}
          aria-label="Input PIN Angka"
        />

        <div className="text-center mb-6">
          <div className="w-14 h-14 bg-blue-600 rounded-2xl flex items-center justify-center mx-auto mb-3 shadow-lg shadow-blue-200">
            <Lock className="text-white w-7 h-7" />
          </div>
          <h1 className="text-2xl font-black text-slate-900 tracking-tight uppercase">
            TOKO SEMBAKO RIAMA
          </h1>
          <p className="text-xs text-slate-500 font-bold uppercase tracking-wider mt-1">
            Sistem Keamanan PIN 6-Digit
          </p>
        </div>

        <div className="mb-6 bg-slate-50 border border-slate-200/80 rounded-2xl p-3">
          <p className="text-[10px] font-black uppercase tracking-widest text-slate-400 text-center mb-2.5">
            PERAN AKSES TERDAFTAR
          </p>
          <div className="grid grid-cols-2 gap-2">
            <div className="flex flex-col items-center p-2.5 bg-white border border-blue-200 rounded-xl text-center">
              <div className="flex items-center gap-1.5 text-blue-600 font-black text-xs uppercase tracking-wider mb-0.5">
                <ShieldCheck size={14} />
                1. OWNER
              </div>
              <span className="text-[10px] font-bold text-slate-500">Owner Toko</span>
            </div>

            <div className="flex flex-col items-center p-2.5 bg-white border border-emerald-200 rounded-xl text-center">
              <div className="flex items-center gap-1.5 text-emerald-600 font-black text-xs uppercase tracking-wider mb-0.5">
                <UserCheck size={14} />
                2. KASIR
              </div>
              <span className="text-[10px] font-bold text-slate-500">Staf Kasir</span>
            </div>
          </div>
        </div>

        <div
          onClick={() => inputRef.current?.focus()}
          className="flex justify-center gap-3 mb-6 cursor-pointer py-2 focus:outline-none"
          title="Klik untuk mengetik via keyboard fisik"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              inputRef.current?.focus();
            }
          }}
        >
          {[...Array(6)].map((_, i) => (
            <div
              key={i}
              className={`w-4 h-4 rounded-full border-2 transition-all duration-200 ${
                pin.length > i
                  ? 'bg-blue-600 border-blue-600 scale-110 shadow-sm shadow-blue-300'
                  : pin.length === i && !errorMsg
                    ? 'border-blue-400 bg-blue-50/50 scale-105 animate-pulse'
                    : 'bg-transparent border-slate-300'
              } ${errorMsg ? 'border-red-500 bg-red-50' : ''}`}
            />
          ))}
        </div>

        <AnimatePresence>
          {(errorMsg || lockoutSeconds > 0) && (
            <motion.p
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="text-red-500 text-xs font-bold text-center mb-4 uppercase tracking-wider"
            >
              {lockoutSeconds > 0
                ? `Terkunci sementara (${lockoutSeconds} detik)`
                : errorMsg}
            </motion.p>
          )}
        </AnimatePresence>

        <Keypad onKeyPress={handleKeyPress} />

        <div className="mt-4">
          <button
            type="button"
            onClick={handleGoogleLogin}
            disabled={googleLoading || isLoggingIn}
            className="w-full flex items-center justify-center gap-2 py-2.5 px-4 bg-white hover:bg-slate-50 border border-slate-200 rounded-2xl text-xs font-bold text-slate-700 shadow-xs transition-all hover:border-slate-300 active:scale-98 disabled:opacity-60 cursor-pointer"
            title="Masuk menggunakan akun Google terverifikasi"
          >
            <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24">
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
            <span>
              {googleLoading ? 'Menghubungkan Akun Google...' : 'Login Google Cloud (Owner Terverifikasi)'}
            </span>
          </button>
          {googleError && (
            <p className="text-[10px] text-amber-700 text-center mt-1.5 font-medium">
              {googleError}
            </p>
          )}
        </div>

        <div className="mt-5 pt-3 border-t border-slate-100 flex flex-col items-center gap-1.5 text-center">
          <div className="inline-flex items-center gap-1.5 px-3 py-1 bg-slate-100 border border-slate-200/80 rounded-xl text-[11px] text-slate-600 font-medium">
            <Keyboard size={13} className="text-blue-600" />
            <span>
              Ketik PIN angka langsung via <strong>Keyboard</strong> / <strong>Numpad</strong>
            </span>
          </div>
          <p className="text-[11px] text-slate-400 font-medium mt-0.5">
            © 2026 Rido Alpredo Sihaloho. All rights reserved.
          </p>
        </div>
      </motion.div>
    </div>
  );
}
