import { create } from 'zustand';
import type { User, UserRole } from './types';
import { db } from './database';
import { cloudSetDoc } from './firestore-realtime';
import { CloudAuthService } from './services/cloud-auth-service';
import { AuditEngine } from './audit-engine';
import {
  hashPin,
  isValidPinFormat,
  verifyPinAgainstStored,
  getPinLockoutRemainingSeconds,
  recordPinFailure,
  resetPinFailures,
} from './utils/pin-crypto';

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
    const remainingSec = getPinLockoutRemainingSeconds('login');
    if (remainingSec > 0) {
      throw new Error(`Terlalu banyak percobaan PIN salah. Coba lagi dalam ${remainingSec} detik.`);
    }

    const cleanPin = pin.trim();
    if (!isValidPinFormat(cleanPin)) {
      await recordPinFailure('login', 'invalid_format');
      return false;
    }

    const activeUsers = await db.users.filter(u => u.status !== 'INACTIVE').toArray();
    for (const user of activeUsers) {
      const { valid, needsUpgrade } = await verifyPinAgainstStored(cleanPin, user.pinHash);
      if (valid) {
        let finalUser = user;
        if (needsUpgrade) {
          const upgradedHash = await hashPin(cleanPin);
          const updatedAt = new Date().toISOString();
          finalUser = {
            ...user,
            userId: user.userId,
            name: user.name || (user.role === 'OWNER' ? 'Owner Rido' : 'Staff'),
            role: user.role,
            status: user.status || 'ACTIVE',
            pinHash: upgradedHash,
            createdAt: user.createdAt || updatedAt,
            updatedAt,
          };
          await cloudSetDoc('users', user.userId, finalUser);
        }
        resetPinFailures('login');
        set({ currentUser: finalUser, isAuthenticated: true });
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
    const remainingSec = getPinLockoutRemainingSeconds(scope);
    if (remainingSec > 0) {
      throw new Error(`Verifikasi PIN terkunci sementara. Coba lagi dalam ${remainingSec} detik.`);
    }

    const cleanPin = pin.trim();
    if (!isValidPinFormat(cleanPin)) {
      await recordPinFailure(scope, 'invalid_format');
      throw new Error('PIN harus berupa 6 digit angka.');
    }

    const candidates = await db.users
      .filter(u => allowedRoles.includes(u.role) && u.status !== 'INACTIVE')
      .toArray();

    for (const user of candidates) {
      const { valid, needsUpgrade } = await verifyPinAgainstStored(cleanPin, user.pinHash);
      if (valid) {
        let finalUser = user;
        if (needsUpgrade) {
          const upgradedHash = await hashPin(cleanPin);
          const updatedAt = new Date().toISOString();
          finalUser = {
            ...user,
            userId: user.userId,
            name: user.name || (user.role === 'OWNER' ? 'Owner Rido' : 'Staff'),
            role: user.role,
            status: user.status || 'ACTIVE',
            pinHash: upgradedHash,
            createdAt: user.createdAt || updatedAt,
            updatedAt,
          };
          await cloudSetDoc('users', user.userId, finalUser);
        }
        resetPinFailures(scope);
        return finalUser;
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
}));
