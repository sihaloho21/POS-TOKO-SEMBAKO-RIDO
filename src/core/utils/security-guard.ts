import { db } from '../database';
import { useAuthStore } from '../auth-store';
import type { User, UserRole } from '../types';

export interface ResolvedActor {
  userId: string;
  name: string;
  role: UserRole;
  user: User;
}

/**
 * Resolves the authoritative user & role from active auth session and persisted DB record.
 * Never trusts client-supplied `role` strings.
 */
export async function resolveAuthenticatedActor(explicitUserId?: string): Promise<ResolvedActor> {
  const sessionUser = useAuthStore.getState().currentUser;
  const targetId = explicitUserId || sessionUser?.userId;

  if (!targetId) {
    throw new Error('Akses ditolak: Sesi pengguna tidak aktif. Silakan login terlebih dahulu.');
  }

  const dbUser = await db.users.get(targetId);
  if (!dbUser || dbUser.status !== 'ACTIVE') {
    throw new Error('Akses ditolak: Akun pengguna tidak ditemukan atau tidak aktif.');
  }

  // If a session user exists, verify consistency so a low-privilege user cannot spoof another userId
  if (sessionUser && sessionUser.userId !== targetId && sessionUser.role !== 'OWNER') {
    throw new Error('Akses ditolak: Identitas pengguna tidak cocok dengan sesi aktif.');
  }

  return {
    userId: dbUser.userId,
    name: dbUser.name,
    role: dbUser.role,
    user: dbUser,
  };
}

/**
 * Enforces that the active/resolved actor holds one of the allowed roles in persisted user store.
 */
export async function assertSessionRole(
  allowedRoles: UserRole[],
  explicitUserId?: string,
  errorMessage?: string
): Promise<ResolvedActor> {
  const actor = await resolveAuthenticatedActor(explicitUserId);
  if (!allowedRoles.includes(actor.role)) {
    throw new Error(
      errorMessage ||
        `Akses ditolak: Tindakan ini hanya diizinkan untuk peran ${allowedRoles.join(' / ')} (peran Anda: ${actor.role}).`
    );
  }
  return actor;
}

export async function assertOwnerSession(
  explicitUserId?: string,
  errorMessage?: string
): Promise<ResolvedActor> {
  return assertSessionRole(
    ['OWNER'],
    explicitUserId,
    errorMessage || 'Akses ditolak: Operasi ini hanya diizinkan untuk OWNER.'
  );
}
