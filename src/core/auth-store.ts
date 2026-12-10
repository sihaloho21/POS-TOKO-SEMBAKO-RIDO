import { create } from 'zustand';
import type { User, UserRole } from './types';
import { db } from './database';
import { cloudSetDoc } from './firestore-realtime';
import { CloudAuthService, isVerifiedGoogleOwner } from './services/cloud-auth-service';
import { AuditEngine } from './audit-engine';
import {
  hashPin,
  isValidPinFormat,
  verifyPinAgainstStored,
  isLegacyPlaintextPin,
  matchesLegacyPlaintextPin,
  getPinLockoutRemainingSecondsAsync,
  enforcePinAttemptDelay,
  recordPinFailure,
  resetPinFailures,
} from './utils/pin-crypto';

export const LEGACY_PIN_RESET_MESSAGE =
  'PIN perlu direset oleh Owner via login Google terverifikasi.';

interface AuthState {
  currentUser: User | null;
  isAuthenticated: boolean;
  login: (pin: string) => Promise<boolean>;
  logout: () => void;
  hasConfiguredOwner: () => Promise<boolean>;
  setupInitialAccounts: (params: {
    ownerName: string;
    ownerPin: string;
    kasirName?: string;
    kasirPin?: string;
  }) => Promise<User>;
  verifyRolePin: (allowedRoles: UserRole[], pin: string, scope?: string) => Promise<User>;
  changeUserPin: (params: {
    targetUserId: string;
    currentPin?: string;
    newPin: string;
    ownerOverridePin?: string;
  }) => Promise<void>;
  /**
   * Reset PIN akun yang PIN-nya masih plaintext / rusak. HANYA boleh
   * dijalankan setelah login Google terverifikasi sebagai Owner — PIN lokal
   * saja tidak cukup, dan PIN lama tidak perlu diketahui.
   */
  resetPinAfterGoogleAuth: (params: { targetUserId: string; newPin: string }) => Promise<void>;
  /** True bila masih ada akun lokal dengan pinHash plaintext (perlu direset). */
  hasLegacyPlaintextPin: () => Promise<boolean>;
  initializeAuth: () => Promise<void>;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  currentUser: null,
  isAuthenticated: false,

  initializeAuth: async () => {
    try {
      await CloudAuthService.ensureAuthenticated();
    } catch (error) {
      console.warn('Cloud Auth initialize warning:', error);
    }
  },

  hasConfiguredOwner: async () => {
    const owner = await db.users
      .where('role')
      .equals('OWNER')
      .filter(u => u.status === 'ACTIVE' && !!u.pinHash)
      .first();
    return !!owner;
  },

  setupInitialAccounts: async ({ ownerName, ownerPin, kasirName, kasirPin }) => {
    // FAIL-CLOSED: pembuatan Owner lokal pertama HANYA setelah login Google
    // terverifikasi sebagai Owner. Tanpa itu, siapa pun di browser/profil baru
    // bisa membuat OWNER lokal sendiri. Offline / belum Google login = ditolak.
    const googleUser = await CloudAuthService.ensureAuthenticated();
    if (!googleUser || !isVerifiedGoogleOwner()) {
      throw new Error(
        'Pembuatan akun Owner awal memerlukan login Google terverifikasi sebagai Owner terlebih dahulu. Hubungkan akun Google Owner, lalu ulangi.'
      );
    }

    const existingOwner = await db.users
      .where('role')
      .equals('OWNER')
      .filter(u => u.status === 'ACTIVE' && !!u.pinHash)
      .first();

    if (existingOwner) {
      throw new Error('Akun Owner sudah dikonfigurasi. Silakan masuk menggunakan PIN Owner.');
    }

    const cleanOwnerName = ownerName.trim() || 'Owner Rido';
    if (!isValidPinFormat(ownerPin)) {
      throw new Error('PIN Owner harus terdiri dari tepat 6 digit angka.');
    }

    const now = new Date().toISOString();
    const ownerPinHash = await hashPin(ownerPin);

    const owner: User = {
      userId: 'owner-1',
      name: cleanOwnerName,
      role: 'OWNER',
      pinHash: ownerPinHash,
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    };

    await cloudSetDoc('users', owner.userId, owner);

    if (kasirPin && kasirPin.trim().length > 0) {
      if (!isValidPinFormat(kasirPin)) {
        throw new Error('PIN Kasir harus terdiri dari tepat 6 digit angka.');
      }
      if (kasirPin.trim() === ownerPin.trim()) {
        throw new Error('PIN Kasir tidak boleh sama dengan PIN Owner.');
      }
      const kasirPinHash = await hashPin(kasirPin);
      const kasir: User = {
        userId: 'kasir-1',
        name: (kasirName || '').trim() || 'Kasir Romuel',
        role: 'KASIR',
        pinHash: kasirPinHash,
        status: 'ACTIVE',
        createdAt: now,
        updatedAt: now,
      };
      await cloudSetDoc('users', kasir.userId, kasir);
    }

    await AuditEngine.log({
      userId: owner.userId,
      role: 'OWNER',
      deviceId: localStorage.getItem('harapan_jaya_device_id') || 'device-local',
      action: 'INITIAL_ACCOUNT_SETUP',
      module: 'AUTH',
      referenceId: owner.userId,
      after: { ownerName: owner.name, hasKasir: !!(kasirPin && kasirPin.trim()) },
    }).catch(() => {});

    return owner;
  },

  login: async (pin: string) => {
    const remainingSec = await getPinLockoutRemainingSecondsAsync('login');
    if (remainingSec > 0) {
      throw new Error(`Terlalu banyak percobaan PIN salah. Coba lagi dalam ${remainingSec} detik.`);
    }
    // Jeda paksa sebelum percobaan berikutnya (mitigasi brute-force lokal).
    await enforcePinAttemptDelay('login');

    const cleanPin = pin.trim();
    if (!isValidPinFormat(cleanPin)) {
      await recordPinFailure('login', 'invalid_format');
      return false;
    }

    const activeUsers = await db.users.filter(u => u.status !== 'INACTIVE').toArray();
    for (const user of activeUsers) {
      // FAIL-CLOSED: PIN plaintext lama TIDAK PERNAH diterima. Bila PIN yang
      // dimasukkan cocok dengan nilai plaintext yang tersimpan, tolak dengan
      // instruksi reset — jangan login, jangan auto-upgrade hash-nya.
      if (isLegacyPlaintextPin(user.pinHash)) {
        if (matchesLegacyPlaintextPin(cleanPin, user.pinHash)) {
          await recordPinFailure('login', 'legacy_plaintext_pin');
          throw new Error(LEGACY_PIN_RESET_MESSAGE);
        }
        continue;
      }
      const { valid } = await verifyPinAgainstStored(cleanPin, user.pinHash);
      if (valid) {
        resetPinFailures('login');
        set({ currentUser: user, isAuthenticated: true });
        return true;
      }
    }

    const lockSec = await recordPinFailure('login', 'pin_mismatch');
    if (lockSec > 0) {
      throw new Error(`Terlalu banyak percobaan PIN salah. Terkunci selama ${lockSec} detik.`);
    }
    return false;
  },

  logout: () => {
    set({ currentUser: null, isAuthenticated: false });
  },

  verifyRolePin: async (allowedRoles: UserRole[], pin: string, scope: string = 'owner_pin') => {
    const remainingSec = await getPinLockoutRemainingSecondsAsync(scope);
    if (remainingSec > 0) {
      throw new Error(`Verifikasi PIN terkunci sementara. Coba lagi dalam ${remainingSec} detik.`);
    }
    await enforcePinAttemptDelay(scope);

    const cleanPin = pin.trim();
    if (!isValidPinFormat(cleanPin)) {
      await recordPinFailure(scope, 'invalid_format');
      throw new Error('PIN harus berupa 6 digit angka.');
    }

    const candidates = await db.users
      .filter(u => allowedRoles.includes(u.role) && u.status !== 'INACTIVE')
      .toArray();

    for (const user of candidates) {
      // PIN plaintext lama tidak pernah diterima di sini juga.
      if (isLegacyPlaintextPin(user.pinHash)) {
        if (matchesLegacyPlaintextPin(cleanPin, user.pinHash)) {
          await recordPinFailure(scope, 'legacy_plaintext_pin');
          throw new Error(LEGACY_PIN_RESET_MESSAGE);
        }
        continue;
      }
      const { valid } = await verifyPinAgainstStored(cleanPin, user.pinHash);
      if (valid) {
        resetPinFailures(scope);
        return user;
      }
    }

    const lockSec = await recordPinFailure(scope, `roles:${allowedRoles.join(',')}`);
    if (lockSec > 0) {
      throw new Error(`Terlalu banyak percobaan PIN salah. Terkunci selama ${lockSec} detik.`);
    }
    throw new Error('PIN otorisasi salah atau tidak memiliki hak akses.');
  },

  changeUserPin: async ({ targetUserId, currentPin, newPin, ownerOverridePin }) => {
    const actor = get().currentUser;
    if (!actor) {
      throw new Error('Sesi pengguna tidak aktif.');
    }

    const target = await db.users.get(targetUserId);
    if (!target) {
      throw new Error('Akun pengguna tidak ditemukan.');
    }

    const isSelf = actor.userId === target.userId;
    if (!isSelf && actor.role !== 'OWNER') {
      throw new Error('Hanya OWNER yang dapat mengubah PIN pengguna lain.');
    }

    if (!isValidPinFormat(newPin)) {
      throw new Error('PIN baru harus terdiri dari tepat 6 digit angka.');
    }

    if (isSelf) {
      if (!currentPin) {
        throw new Error('Masukkan PIN saat ini untuk konfirmasi.');
      }
      // Akun legacy (PIN plaintext) tidak bisa ganti PIN lewat jalur ini —
      // PIN lamanya tidak lagi diterima. Reset lewat Google terverifikasi.
      if (isLegacyPlaintextPin(target.pinHash)) {
        throw new Error(LEGACY_PIN_RESET_MESSAGE);
      }
      const { valid } = await verifyPinAgainstStored(currentPin, target.pinHash);
      if (!valid) {
        await recordPinFailure('change_pin', targetUserId);
        throw new Error('PIN saat ini salah.');
      }
    } else {
      if (!ownerOverridePin) {
        throw new Error('Masukkan PIN Owner untuk mengubah PIN staf.');
      }
      await get().verifyRolePin(['OWNER'], ownerOverridePin, 'change_pin');
    }

    // Ensure uniqueness across active users so login(pin) remains unambiguous
    const activeUsers = await db.users.filter(u => u.status !== 'INACTIVE' && u.userId !== targetUserId).toArray();
    for (const other of activeUsers) {
      const { valid } = await verifyPinAgainstStored(newPin, other.pinHash);
      if (valid) {
        throw new Error('PIN baru sudah digunakan oleh akun lain. Gunakan kombinasi 6 digit yang berbeda.');
      }
    }

    const newPinHash = await hashPin(newPin);
    const updatedAt = new Date().toISOString();
    const updatedTarget: User = {
      ...target,
      userId: target.userId,
      name: target.name || (target.role === 'OWNER' ? 'Owner Rido' : 'Staff'),
      role: target.role,
      status: target.status || 'ACTIVE',
      pinHash: newPinHash,
      createdAt: target.createdAt || updatedAt,
      updatedAt,
    };
    await cloudSetDoc('users', targetUserId, updatedTarget);

    if (actor.userId === targetUserId) {
      set({ currentUser: updatedTarget });
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: localStorage.getItem('harapan_jaya_device_id') || 'device-local',
      action: 'CHANGE_PIN',
      module: 'AUTH',
      referenceId: targetUserId,
      after: { targetUserId, targetRole: target.role, updatedAt },
    }).catch(() => {});
  },

  resetPinAfterGoogleAuth: async ({ targetUserId, newPin }) => {
    // Gerbang: hanya Owner Google terverifikasi. PIN lokal / sesi PIN saja
    // tidak cukup — inilah satu-satunya jalan keluar untuk akun legacy.
    const googleUser = await CloudAuthService.ensureAuthenticated();
    if (!googleUser || !isVerifiedGoogleOwner()) {
      throw new Error(
        'Reset PIN memerlukan login Google terverifikasi sebagai Owner terlebih dahulu.'
      );
    }
    if (!isValidPinFormat(newPin)) {
      throw new Error('PIN baru harus terdiri dari tepat 6 digit angka.');
    }
    const target = await db.users.get(targetUserId);
    if (!target) {
      throw new Error('Akun pengguna tidak ditemukan.');
    }
    // PIN baru tidak boleh sama dengan PIN aktif akun lain.
    const others = await db.users.filter(u => u.status !== 'INACTIVE' && u.userId !== targetUserId).toArray();
    for (const other of others) {
      if (isLegacyPlaintextPin(other.pinHash)) continue; // legacy tidak bisa diverifikasi
      const { valid } = await verifyPinAgainstStored(newPin, other.pinHash);
      if (valid) {
        throw new Error('PIN baru sudah digunakan oleh akun lain. Gunakan kombinasi 6 digit yang berbeda.');
      }
    }
    const updatedTarget: User = {
      ...target,
      pinHash: await hashPin(newPin),
      updatedAt: new Date().toISOString(),
    };
    // Tulis lokal saja. cloudSetDoc('users', ...) sengaja TIDAK dipanggil
    // dengan objek user utuh di sini — pinHash tidak boleh keluar dari
    // perangkat (lihat strip di firestore-realtime.ts). Dokumen cloud user
    // tidak memerlukan pinHash.
    await db.users.put(updatedTarget);
    resetPinFailures('login');
    await AuditEngine.log({
      userId: googleUser.uid,
      role: 'OWNER',
      deviceId: localStorage.getItem('harapan_jaya_device_id') || 'device-local',
      action: 'RESET_PIN_AFTER_GOOGLE_AUTH',
      module: 'AUTH',
      referenceId: targetUserId,
      after: { targetUserId, targetRole: target.role, wasLegacy: isLegacyPlaintextPin(target.pinHash) },
    }).catch(() => {});
  },

  hasLegacyPlaintextPin: async () => {
    const users = await db.users.toArray();
    return users.some((u) => isLegacyPlaintextPin(u.pinHash));
  },
}));
