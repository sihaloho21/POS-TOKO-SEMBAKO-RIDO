import React, { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/core/database';
import { useAuthStore } from '@/core/auth-store';
import { useToastStore } from '@/core/toast-store';
import { useDeviceId } from '@/core/device-store';
import { cloudDeleteDoc, cloudSetDoc } from '@/core/firestore-realtime';
import { getStaffInviteDocId, useCloudAuthStore } from '@/core/services/cloud-auth-service';
import { AuditEngine } from '@/core/audit-engine';
import { ShieldCheck, UserPlus, Users, Mail, CheckCircle2, Trash2, Power } from 'lucide-react';
import type { User, UserRole } from '@/core/types';

export default function AccountSettings() {
  const { currentUser } = useAuthStore();
  const firebaseUser = useCloudAuthStore((s) => s.firebaseUser);
  const { addToast } = useToastStore();
  const deviceId = useDeviceId();
  const users = useLiveQuery(() => db.users.toArray()) || [];

  // Add/invite new staff Google account (Owner only)
  const [newUserName, setNewUserName] = useState('');
  const [newUserEmail, setNewUserEmail] = useState('');
  const [newUserRole, setNewUserRole] = useState<UserRole>('KASIR');
  const [isCreatingUser, setIsCreatingUser] = useState(false);

  const isOwner = currentUser?.role === 'OWNER';

  // Deduplicate display: hide raw invite_ record if already claimed by an active UID user doc with the same email or invitedFromId
  const claimedInviteIds = new Set(
    users.map((u) => u.invitedFromId).filter((id): id is string => Boolean(id))
  );

  const handleInviteStaff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isOwner || !currentUser) return;

    const cleanName = newUserName.trim();
    const cleanEmail = newUserEmail.trim().toLowerCase();

    if (!cleanName) {
      addToast('Nama staf wajib diisi.', 'error');
      return;
    }
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      addToast('Masukkan alamat email Google yang valid.', 'error');
      return;
    }

    const inviteId = await getStaffInviteDocId(cleanEmail);
    const alreadyExists = users.some(
      (u) => (u.email || '').trim().toLowerCase() === cleanEmail && u.status === 'ACTIVE'
    );
    if (alreadyExists) {
      addToast('Email Google tersebut sudah terdaftar dan aktif di sistem.', 'error');
      return;
    }

    setIsCreatingUser(true);
    try {
      const now = new Date().toISOString();
      const inviteUser: User = {
        userId: inviteId,
        name: cleanName,
        email: cleanEmail,
        role: newUserRole,
        status: 'ACTIVE',
        createdAt: now,
        updatedAt: now,
      };
      await cloudSetDoc('users', inviteId, inviteUser);
      await AuditEngine.log({
        userId: currentUser.userId,
        role: currentUser.role,
        deviceId,
        action: 'INVITE_GOOGLE_USER',
        module: 'AUTH',
        referenceId: inviteId,
        after: { name: cleanName, email: cleanEmail, role: newUserRole },
      }).catch(() => {});

      addToast(
        `Akses Google untuk ${cleanName} (${cleanEmail} — ${newUserRole}) berhasil didaftarkan.`,
        'success'
      );
      setNewUserName('');
      setNewUserEmail('');
    } catch (err: any) {
      addToast(err?.message || 'Gagal mendaftarkan akun Google staf.', 'error');
    } finally {
      setIsCreatingUser(false);
    }
  };

  const handleToggleStatus = async (target: User) => {
    if (!isOwner || !currentUser || target.userId === currentUser.userId) return;
    const nextStatus = target.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
    try {
      const updated: User = {
        ...target,
        status: nextStatus,
        updatedAt: new Date().toISOString(),
      };
      await cloudSetDoc('users', target.userId, updated);
      await AuditEngine.log({
        userId: currentUser.userId,
        role: currentUser.role,
        deviceId,
        action: 'TOGGLE_USER_STATUS',
        module: 'AUTH',
        referenceId: target.userId,
        after: { email: target.email, role: target.role, status: nextStatus },
      }).catch(() => {});
      addToast(
        `Akun ${target.name} kini ${nextStatus === 'ACTIVE' ? 'AKTIF' : 'NONAKTIF'}.`,
        'success'
      );
    } catch (err: any) {
      addToast(err?.message || 'Gagal memperbarui status akun.', 'error');
    }
  };

  const handleDeleteUser = async (target: User) => {
    if (!isOwner || !currentUser || target.userId === currentUser.userId) return;
    try {
      await cloudDeleteDoc('users', target.userId);
      await AuditEngine.log({
        userId: currentUser.userId,
        role: currentUser.role,
        deviceId,
        action: 'DELETE_USER',
        module: 'AUTH',
        referenceId: target.userId,
        before: { name: target.name, email: target.email, role: target.role },
      }).catch(() => {});
      addToast(`Akses untuk ${target.name} telah dihapus.`, 'info');
    } catch (err: any) {
      addToast(err?.message || 'Gagal menghapus akun pengguna.', 'error');
    }
  };

  return (
    <div className="space-y-6">
      {/* Active Google Account */}
      <div className="bg-white rounded-3xl border border-slate-200 p-6 shadow-xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <div className="p-3 rounded-2xl bg-blue-50 text-blue-600 shrink-0">
              <ShieldCheck size={22} />
            </div>
            <div>
              <h3 className="text-base font-black text-slate-900 uppercase tracking-tight">
                Sesi Google Aktif
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Seluruh akses masuk ke website dilindungi penuh dengan Login Google Terverifikasi (tanpa PIN).
              </p>
            </div>
          </div>
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-black uppercase tracking-wider self-start sm:self-center">
            <CheckCircle2 size={14} />
            Google Terverifikasi
          </span>
        </div>

        <div className="mt-5 grid grid-cols-1 sm:grid-cols-3 gap-3 p-4 rounded-2xl bg-slate-50 border border-slate-200/80 text-xs">
          <div>
            <span className="text-[10px] font-black uppercase tracking-wider text-slate-400 block">
              Nama Pengguna
            </span>
            <span className="font-bold text-slate-900 mt-0.5 block">{currentUser?.name}</span>
          </div>
          <div>
            <span className="text-[10px] font-black uppercase tracking-wider text-slate-400 block">
              Email Google
            </span>
            <span className="font-mono font-bold text-slate-800 mt-0.5 block break-all">
              {currentUser?.email || firebaseUser?.email || '-'}
            </span>
          </div>
          <div>
            <span className="text-[10px] font-black uppercase tracking-wider text-slate-400 block">
              Peran Akses
            </span>
            <span
              className={`inline-block mt-1 px-2.5 py-0.5 rounded-lg text-[10px] font-black uppercase tracking-wider ${
                currentUser?.role === 'OWNER'
                  ? 'bg-blue-100 text-blue-800'
                  : 'bg-emerald-100 text-emerald-800'
              }`}
            >
              {currentUser?.role || 'KASIR'}
            </span>
          </div>
        </div>
      </div>

      {/* Add Staff Google Account (Owner Only) */}
      {isOwner && (
        <div className="bg-white rounded-3xl border border-slate-200 p-6 shadow-xs">
          <div className="flex items-center gap-3 mb-5">
            <div className="p-2.5 rounded-2xl bg-emerald-50 text-emerald-600">
              <UserPlus size={20} />
            </div>
            <div>
              <h3 className="text-base font-black text-slate-900 uppercase tracking-tight">
                Daftarkan Email Google Staf / Kasir
              </h3>
              <p className="text-xs text-slate-500">
                Tambahkan email Google staf agar dapat masuk ke website sebagai KASIR atau OWNER tanpa PIN.
              </p>
            </div>
          </div>

          <form onSubmit={handleInviteStaff} className="grid grid-cols-1 sm:grid-cols-3 gap-3 max-w-3xl">
            <div>
              <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
                Nama Staf
              </label>
              <input
                type="text"
                value={newUserName}
                onChange={(e) => setNewUserName(e.target.value)}
                placeholder="Contoh: Kasir Romuel"
                className="w-full p-2.5 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-900 outline-none focus:border-emerald-500"
                required
              />
            </div>

            <div>
              <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
                Email Google
              </label>
              <div className="relative">
                <Mail size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  type="email"
                  value={newUserEmail}
                  onChange={(e) => setNewUserEmail(e.target.value)}
                  placeholder="nama@gmail.com"
                  className="w-full pl-9 pr-3 py-2.5 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-900 outline-none focus:border-emerald-500"
                  required
                />
              </div>
            </div>

            <div>
              <label className="text-[11px] font-black uppercase tracking-wider text-slate-500 block mb-1">
                Peran (Role)
              </label>
              <select
                value={newUserRole}
                onChange={(e) => setNewUserRole(e.target.value as UserRole)}
                className="w-full p-2.5 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-900 outline-none focus:border-emerald-500"
              >
                <option value="KASIR">KASIR</option>
                <option value="OWNER">OWNER</option>
              </select>
            </div>

            <div className="sm:col-span-3 pt-1">
              <button
                type="submit"
                disabled={isCreatingUser}
                className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-black uppercase tracking-wider flex items-center gap-2 cursor-pointer disabled:opacity-50"
              >
                <UserPlus size={15} />
                <span>{isCreatingUser ? 'Mendaftarkan...' : 'Tambahkan Akses Google Staf'}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Registered Users & Pending Invitations List */}
      {isOwner && (
        <div className="bg-white rounded-3xl border border-slate-200 p-6 shadow-xs">
          <div className="flex items-center gap-3 mb-4">
            <div className="p-2.5 rounded-2xl bg-slate-100 text-slate-700">
              <Users size={20} />
            </div>
            <div>
              <h3 className="text-base font-black text-slate-900 uppercase tracking-tight">
                Daftar Akun Google Terdaftar
              </h3>
              <p className="text-xs text-slate-500">
                Hanya email Google berstatus AKTIF di daftar ini yang diizinkan membuka aplikasi.
              </p>
            </div>
          </div>

          <div className="divide-y divide-slate-100">
            {users
              .filter((u) => !(u.userId.startsWith('invite_') && claimedInviteIds.has(u.userId)))
              .map((u) => {
                const isSelf = u.userId === currentUser?.userId;
                const isPendingInvite = u.userId.startsWith('invite_');
                return (
                  <div
                    key={u.userId}
                    className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-sm text-slate-900">{u.name}</span>
                        <span
                          className={`px-2 py-0.5 rounded-md text-[10px] font-black uppercase tracking-wider ${
                            u.role === 'OWNER'
                              ? 'bg-blue-100 text-blue-800'
                              : 'bg-emerald-100 text-emerald-800'
                          }`}
                        >
                          {u.role}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-md text-[10px] font-black uppercase tracking-wider ${
                            u.status === 'ACTIVE'
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                              : 'bg-slate-100 text-slate-500 border border-slate-200'
                          }`}
                        >
                          {u.status === 'ACTIVE' ? 'Aktif' : 'Nonaktif'}
                        </span>
                        {isPendingInvite && (
                          <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-50 text-amber-700 border border-amber-200">
                            Menunggu Login Pertama
                          </span>
                        )}
                        {isSelf && (
                          <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-indigo-50 text-indigo-700">
                            Akun Anda
                          </span>
                        )}
                      </div>
                      <p className="text-xs font-mono text-slate-500 mt-0.5 truncate">
                        {u.email || 'Belum tertaut email Google'}
                      </p>
                    </div>

                    {!isSelf && (
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleToggleStatus(u)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-bold text-slate-700 cursor-pointer"
                        >
                          <Power size={13} />
                          <span>{u.status === 'ACTIVE' ? 'Nonaktifkan' : 'Aktifkan'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteUser(u)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-rose-200 hover:bg-rose-50 text-xs font-bold text-rose-700 cursor-pointer"
                          title="Hapus akses pengguna"
                        >
                          <Trash2 size={13} />
                          <span>Hapus</span>
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}

            {users.length === 0 && (
              <p className="text-xs text-slate-500 py-4 text-center">
                Belum ada data akun pengguna tersinkronisasi.
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
