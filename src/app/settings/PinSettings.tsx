import React, { useState, useEffect } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/core/database';
import { useAuthStore } from '@/core/auth-store';
import { useToastStore } from '@/core/toast-store';
import { useDeviceId } from '@/core/device-store';
import { cloudSetDoc } from '@/core/firestore-realtime';
import { hashPin, isValidPinFormat, verifyPinAgainstStored, isLegacyPlaintextPin } from '@/core/utils/pin-crypto';
import { AuditEngine } from '@/core/audit-engine';
import { KeyRound, ShieldCheck, UserPlus, CheckCircle2 } from 'lucide-react';
import type { User, UserRole } from '@/core/types';

export default function PinSettings() {
  const { currentUser, changeUserPin, verifyRolePin, resetPinAfterGoogleAuth, hasLegacyPlaintextPin } = useAuthStore();
  const { addToast } = useToastStore();
  const deviceId = useDeviceId();
  const users = useLiveQuery(() => db.users.toArray()) || [];

  // Akun dengan PIN plaintext lama: PIN-nya tidak lagi bisa dipakai login
  // maupun diganti lewat jalur biasa — hanya bisa direset setelah login
  // Google terverifikasi sebagai Owner (lihat resetPinAfterGoogleAuth).
  const legacyUsers = users.filter((u) => isLegacyPlaintextPin(u.pinHash));
  const [legacyDetected, setLegacyDetected] = useState(false);
  const [resetPin, setResetPin] = useState('');
  const [resetPinConfirm, setResetPinConfirm] = useState('');
  const [isResetting, setIsResetting] = useState(false);
  useEffect(() => {
    hasLegacyPlaintextPin().then(setLegacyDetected).catch(() => {});
  }, [hasLegacyPlaintextPin, users.length]);

  const [selectedUserId, setSelectedUserId] = useState<string>(currentUser?.userId || '');
  const [currentPin, setCurrentPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmNewPin, setConfirmNewPin] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  // Add new staff user (Owner only)
  const [newUserName, setNewUserName] = useState('');
  const [newUserRole, setNewUserRole] = useState<UserRole>('KASIR');
  const [newUserPin, setNewUserPin] = useState('');
  const [ownerAuthPin, setOwnerAuthPin] = useState('');
  const [isCreatingUser, setIsCreatingUser] = useState(false);

  const isOwner = currentUser?.role === 'OWNER';
  const targetUser = users.find((u) => u.userId === (selectedUserId || currentUser?.userId)) || currentUser;
  const isEditingSelf = !targetUser || targetUser.userId === currentUser?.userId;

  const handleSavePin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentUser || !targetUser) return;

    if (!isValidPinFormat(newPin)) {
      addToast('PIN baru harus 6 digit angka.', 'error');
      return;
    }
    if (newPin !== confirmNewPin) {
      addToast('Konfirmasi PIN baru tidak cocok.', 'error');
      return;
    }

    setIsSaving(true);
    try {
      await changeUserPin({
        targetUserId: targetUser.userId,
        currentPin: isEditingSelf ? currentPin : undefined,
        ownerOverridePin: !isEditingSelf ? currentPin : undefined,
        newPin,
      });
      addToast(`PIN untuk ${targetUser.name} berhasil diperbarui & dienkripsi.`, 'success');
      setCurrentPin('');
      setNewPin('');
      setConfirmNewPin('');
    } catch (err: any) {
      addToast(err?.message || 'Gagal mengganti PIN.', 'error');
    } finally {
      setIsSaving(false);
    }
  };

  const handleResetLegacyPin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetUser || !isLegacyPlaintextPin(targetUser.pinHash)) return;
    if (!isValidPinFormat(resetPin)) {
      addToast('PIN baru harus 6 digit angka.', 'error');
      return;
    }
    if (resetPin !== resetPinConfirm) {
      addToast('Konfirmasi PIN baru tidak cocok.', 'error');
      return;
    }
    setIsResetting(true);
    try {
      await resetPinAfterGoogleAuth({ targetUserId: targetUser.userId, newPin: resetPin });
      addToast(`PIN untuk ${targetUser.name} berhasil direset & dienkripsi.`, 'success');
      setResetPin('');
      setResetPinConfirm('');
    } catch (err: any) {
      addToast(err?.message || 'Gagal mereset PIN.', 'error');
    } finally {
      setIsResetting(false);
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isOwner || !currentUser) return;

    const cleanName = newUserName.trim();
    if (!cleanName) {
      addToast('Nama staf wajib diisi.', 'error');
      return;
    }
    if (users.some((u) => u.status === 'ACTIVE' && u.name.trim().toLowerCase() === cleanName.toLowerCase())) {
      addToast('Nama akun staf sudah digunakan oleh pengguna aktif lain.', 'error');
      return;
    }
    if (!isValidPinFormat(newUserPin)) {
      addToast('PIN staf harus 6 digit angka.', 'error');
      return;
    }

    setIsCreatingUser(true);
    try {
      for (const u of users.filter((u) => u.status === 'ACTIVE')) {
        const res = await verifyPinAgainstStored(newUserPin, u.pinHash);
        if (res.valid) {
          throw new Error('PIN tersebut sudah digunakan oleh akun staf lain. Gunakan kombinasi 6 digit lain.');
        }
      }

      await verifyRolePin(['OWNER'], ownerAuthPin, 'create_user');
      const pinHash = await hashPin(newUserPin);
      const now = new Date().toISOString();
      const newUser: User = {
        userId: `user-${Date.now()}`,
        name: cleanName,
        role: newUserRole,
        pinHash,
        status: 'ACTIVE',
        createdAt: now,
        updatedAt: now,
      };
      await cloudSetDoc('users', newUser.userId, newUser);
      await AuditEngine.log({
        userId: currentUser.userId,
        role: currentUser.role,
        deviceId,
        action: 'CREATE_USER',
        module: 'AUTH',
        referenceId: newUser.userId,
        after: { name: newUser.name, role: newUser.role },
      }).catch(() => {});

      addToast(`Akun ${cleanName} (${newUserRole}) berhasil dibuat.`, 'success');
      setNewUserName('');
      setNewUserPin('');
      setOwnerAuthPin('');
    } catch (err: any) {
      addToast(err?.message || 'Gagal menambahkan staf.', 'error');
    } finally {
      setIsCreatingUser(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="bg-white rounded-3xl border border-slate-200 p-6 shadow-xs">
        <div className="flex items-center gap-3 mb-5">
          <div className="p-2.5 rounded-2xl bg-blue-50 text-blue-600">
            <KeyRound size={20} />
          </div>
          <div>
            <h3 className="text-base font-black text-slate-900 uppercase tracking-tight">
              Ganti PIN Keamanan
            </h3>
            <p className="text-xs text-slate-500">
              PIN dienkripsi menggunakan PBKDF2-SHA256 dengan salt acak dan proteksi lockout 5x gagal.
            </p>
          </div>
        </div>

        <form onSubmit={handleSavePin} className="space-y-4 max-w-lg">
          {isOwner && users.length > 0 && (
            <div>
              <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
                Akun Target
              </label>
              <select
                value={targetUser?.userId || ''}
                onChange={(e) => setSelectedUserId(e.target.value)}
                className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800"
              >
                {users.map((u) => (
                  <option key={u.userId} value={u.userId}>
                    {u.name} ({u.role})
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
              {isEditingSelf ? 'PIN Saat Ini (6 Digit)' : 'PIN Owner Saat Ini (Untuk Otorisasi)'}
            </label>
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={currentPin}
              onChange={(e) => setCurrentPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="••••••"
              className="w-full p-2.5 bg-white border border-slate-200 rounded-xl text-xs font-mono font-bold text-slate-900"
              required
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
                PIN Baru (6 Digit)
              </label>
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                value={newPin}
                onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="••••••"
                className="w-full p-2.5 bg-white border border-slate-200 rounded-xl text-xs font-mono font-bold text-slate-900"
                required
              />
            </div>
            <div>
              <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
                Konfirmasi PIN Baru
              </label>
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                value={confirmNewPin}
                onChange={(e) => setConfirmNewPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="••••••"
                className="w-full p-2.5 bg-white border border-slate-200 rounded-xl text-xs font-mono font-bold text-slate-900"
                required
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={isSaving}
            className="px-5 py-2.5 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-black uppercase tracking-wider flex items-center gap-2 cursor-pointer"
          >
            <CheckCircle2 size={15} />
            <span>{isSaving ? 'Menyimpan...' : 'Simpan PIN Baru'}</span>
          </button>
        </form>
      </div>

      {legacyDetected && (
        <div className="bg-amber-50 rounded-3xl border border-amber-200 p-6 shadow-xs">
          <div className="flex items-center gap-3 mb-3">
            <div className="p-2.5 rounded-2xl bg-amber-100 text-amber-700">
              <KeyRound size={20} />
            </div>
            <div>
              <h3 className="text-base font-black text-amber-900 uppercase tracking-tight">
                PIN Lama Perlu Direset
              </h3>
              <p className="text-xs text-amber-800">
                Akun berikut masih menyimpan PIN dalam bentuk plaintext lama dan
                tidak bisa login: {legacyUsers.map((u) => `${u.name} (${u.role})`).join(', ')}.
                PIN lama tidak lagi diterima. Reset hanya bisa dilakukan setelah
                login Google terverifikasi sebagai Owner.
              </p>
            </div>
          </div>
          {targetUser && isLegacyPlaintextPin(targetUser.pinHash) && (
            <form onSubmit={handleResetLegacyPin} className="space-y-3 max-w-lg">
              <p className="text-xs font-bold text-amber-900">
                Reset PIN untuk {targetUser.name} ({targetUser.role}) — pilih akun target di atas bila perlu.
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-[11px] font-black uppercase tracking-wider text-amber-800 block mb-1">
                    PIN Baru (6 Digit)
                  </label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={6}
                    value={resetPin}
                    onChange={(e) => setResetPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="••••••"
                    className="w-full p-2.5 bg-white border border-amber-200 rounded-xl text-xs font-mono font-bold text-slate-900"
                    required
                  />
                </div>
                <div>
                  <label className="text-[11px] font-black uppercase tracking-wider text-amber-800 block mb-1">
                    Konfirmasi PIN Baru
                  </label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={6}
                    value={resetPinConfirm}
                    onChange={(e) => setResetPinConfirm(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="••••••"
                    className="w-full p-2.5 bg-white border border-amber-200 rounded-xl text-xs font-mono font-bold text-slate-900"
                    required
                  />
                </div>
              </div>
              <button
                type="submit"
                disabled={isResetting}
                className="px-5 py-2.5 bg-amber-600 hover:bg-amber-500 text-white rounded-xl text-xs font-black uppercase tracking-wider flex items-center gap-2 cursor-pointer"
              >
                <CheckCircle2 size={15} />
                <span>{isResetting ? 'Mereset...' : 'Reset PIN (butuh Google Owner)'}</span>
              </button>
            </form>
          )}
        </div>
      )}

      {isOwner && (
        <div className="bg-white rounded-3xl border border-slate-200 p-6 shadow-xs">
          <div className="flex items-center gap-3 mb-5">
            <div className="p-2.5 rounded-2xl bg-emerald-50 text-emerald-600">
              <UserPlus size={20} />
            </div>
            <div>
              <h3 className="text-base font-black text-slate-900 uppercase tracking-tight">
                Tambah Akun Staf / Kasir Baru
              </h3>
              <p className="text-xs text-slate-500">
                Memerlukan konfirmasi PIN Owner sebelum membuat akun baru.
              </p>
            </div>
          </div>

          <form onSubmit={handleCreateUser} className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-xl">
            <div>
              <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
                Nama Staf
              </label>
              <input
                type="text"
                value={newUserName}
                onChange={(e) => setNewUserName(e.target.value)}
                placeholder="Contoh: Kasir Budi"
                className="w-full p-2.5 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-900"
                required
              />
            </div>
            <div>
              <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
                Role
              </label>
              <select
                value={newUserRole}
                onChange={(e) => setNewUserRole(e.target.value as UserRole)}
                className="w-full p-2.5 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-900"
              >
                <option value="KASIR">KASIR</option>
                <option value="OWNER">OWNER</option>
              </select>
            </div>
            <div>
              <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
                PIN Akun Baru (6 Digit)
              </label>
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                value={newUserPin}
                onChange={(e) => setNewUserPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="••••••"
                className="w-full p-2.5 bg-white border border-slate-200 rounded-xl text-xs font-mono font-bold text-slate-900"
                required
              />
            </div>
            <div>
              <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
                PIN Owner (Verifikasi)
              </label>
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                value={ownerAuthPin}
                onChange={(e) => setOwnerAuthPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="••••••"
                className="w-full p-2.5 bg-white border border-slate-200 rounded-xl text-xs font-mono font-bold text-slate-900"
                required
              />
            </div>
            <div className="sm:col-span-2 pt-1">
              <button
                type="submit"
                disabled={isCreatingUser}
                className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-black uppercase tracking-wider flex items-center gap-2 cursor-pointer"
              >
                <ShieldCheck size={15} />
                <span>{isCreatingUser ? 'Membuat Akun...' : 'Tambah Akun Staf'}</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
