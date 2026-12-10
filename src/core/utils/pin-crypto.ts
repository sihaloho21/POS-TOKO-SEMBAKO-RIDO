import { AuditEngine } from '../audit-engine';
import { db } from '../database';

const PBKDF2_PREFIX = 'pbkdf2';
const PBKDF2_ITERATIONS = 100000;
const SALT_BYTES = 16;
const MAX_FAILED_ATTEMPTS = 5;
const BASE_LOCKOUT_MS = 60 * 1000; // 60 seconds

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function derivePbkdf2(pin: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(pin),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: salt.buffer.slice(salt.byteOffset, salt.byteOffset + salt.byteLength) as ArrayBuffer,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return new Uint8Array(derivedBits);
}

export function isValidPinFormat(pin: string): boolean {
  return /^\d{6}$/.test(pin.trim());
}

export async function hashPin(pin: string): Promise<string> {
  const clean = pin.trim();
  if (!isValidPinFormat(clean)) {
    throw new Error('PIN harus terdiri dari tepat 6 digit angka.');
  }
  const salt = new Uint8Array(SALT_BYTES);
  crypto.getRandomValues(salt);
  const derived = await derivePbkdf2(clean, salt, PBKDF2_ITERATIONS);
  return `${PBKDF2_PREFIX}$${PBKDF2_ITERATIONS}$${toHex(salt)}$${toHex(derived)}`;
}

export async function verifyPinAgainstStored(
  pin: string,
  storedHash: string | undefined | null
): Promise<{ valid: boolean; needsUpgrade: boolean; isLegacyPlaintext: boolean }> {
  const clean = pin.trim();
  if (!clean || !storedHash) {
    return { valid: false, needsUpgrade: false, isLegacyPlaintext: false };
  }

  if (storedHash.startsWith(`${PBKDF2_PREFIX}$`)) {
    const parts = storedHash.split('$');
    if (parts.length !== 4) {
      return { valid: false, needsUpgrade: false, isLegacyPlaintext: false };
    }
    const iterations = Number(parts[1]);
    if (!Number.isFinite(iterations) || iterations < 10000) {
      return { valid: false, needsUpgrade: false, isLegacyPlaintext: false };
    }
    const salt = fromHex(parts[2]);
    const expected = fromHex(parts[3]);
    const actual = await derivePbkdf2(clean, salt, iterations);
    return {
      valid: constantTimeEqual(actual, expected),
      // PBKDF2 hashes never need migration; the legacy path below is removed.
      needsUpgrade: false,
      isLegacyPlaintext: false,
    };
  }

  // FAIL-CLOSED: a stored value that is not a PBKDF2 hash is treated as a
  // legacy plaintext PIN. It is NEVER accepted as a credential, even when it
  // matches the entered PIN. `needsUpgrade` is always false here on purpose:
  // no silent auto-upgrade on login. The account must be reset by the Owner
  // after a verified Google login (see `resetPinAfterGoogleAuth` in
  // auth-store.ts). `isLegacyPlaintext` only lets callers show that reset
  // instruction instead of a generic "PIN salah".
  return { valid: false, needsUpgrade: false, isLegacyPlaintext: isLegacyPlaintextPin(storedHash) };
}

/** True when the stored value looks like a legacy plaintext PIN (6 digits, not PBKDF2). */
export function isLegacyPlaintextPin(storedHash: string | undefined | null): boolean {
  return !!storedHash && !storedHash.startsWith(`${PBKDF2_PREFIX}$`) && /^\d{6}$/.test(storedHash.trim());
}

/**
 * Detection ONLY, never an authentication decision: tells the caller whether
 * the entered PIN is the one stored in plaintext, so login can show the
 * "PIN perlu direset" instruction. Must never be used to grant access.
 */
export function matchesLegacyPlaintextPin(pin: string, storedHash: string | undefined | null): boolean {
  return isLegacyPlaintextPin(storedHash) && storedHash!.trim() === pin.trim();
}

interface LockoutState {
  failedAttempts: number;
  lockoutLevel: number;
  lockedUntil: number;
}

function getLockoutKey(scope: string): string {
  return `riama_pin_lockout_${scope}`;
}

function readLockoutState(scope: string): LockoutState {
  try {
    const raw = localStorage.getItem(getLockoutKey(scope));
    if (!raw) return { failedAttempts: 0, lockoutLevel: 0, lockedUntil: 0 };
    const parsed = JSON.parse(raw);
    return {
      failedAttempts: Number(parsed.failedAttempts) || 0,
      lockoutLevel: Number(parsed.lockoutLevel) || 0,
      lockedUntil: Number(parsed.lockedUntil) || 0,
    };
  } catch {
    return { failedAttempts: 0, lockoutLevel: 0, lockedUntil: 0 };
  }
}

function writeLockoutState(scope: string, state: LockoutState): void {
  try {
    localStorage.setItem(getLockoutKey(scope), JSON.stringify(state));
  } catch {
    // Non-blocking in restricted storage contexts
  }
}

// CATATAN KEAMANAN: lockout ini tetap enforcement lokal saja (bukan server).
// localStorage bisa dibersihkan pengguna, jadi hitungan gagal juga disimpan di
// Dexie (tabel `pinLockouts`) agar tidak hilang bersama localStorage dan
// bertahan antar sesi di perangkat yang sama. Ini hanya mitigasi: perangkat
// lain / profil browser lain punya hitungan sendiri, dan penyerang dengan
// akses penuh ke perangkat tetap bisa menghapus database lokal. Jangan
// jadikan ini satu-satunya pertahanan untuk akun sensitif.
async function writeLockoutStateDurable(scope: string, state: LockoutState): Promise<void> {
  writeLockoutState(scope, state);
  try {
    await db.pinLockouts.put({ scope, ...state });
  } catch {
    // Dexie unavailable — localStorage copy above is the fallback.
  }
}

async function readLockoutStateDurable(scope: string): Promise<LockoutState> {
  const local = readLockoutState(scope);
  try {
    const stored = await db.pinLockouts.get(scope);
    if (!stored) return local;
    // Ambil yang paling ketat dari kedua penyimpanan (fail-closed).
    return {
      failedAttempts: Math.max(local.failedAttempts, stored.failedAttempts),
      lockoutLevel: Math.max(local.lockoutLevel, stored.lockoutLevel),
      lockedUntil: Math.max(local.lockedUntil, stored.lockedUntil),
    };
  } catch {
    return local;
  }
}

export function getPinLockoutRemainingSeconds(scope: string = 'login'): number {
  const state = readLockoutState(scope);
  if (state.lockedUntil <= Date.now()) return 0;
  return Math.ceil((state.lockedUntil - Date.now()) / 1000);
}

/** Versi durable (Dexie + localStorage) dari pengecekan lockout. Pakai ini di jalur login. */
export async function getPinLockoutRemainingSecondsAsync(scope: string = 'login'): Promise<number> {
  const state = await readLockoutStateDurable(scope);
  if (state.lockedUntil <= Date.now()) return 0;
  return Math.ceil((state.lockedUntil - Date.now()) / 1000);
}

/**
 * Jeda paksa sebelum percobaan berikutnya: makin banyak gagal, makin lama
 * (250ms, 500ms, 1s, 2s, maks 3s). Memperlambat brute-force lokal tanpa
 * mengunci akun yang sah terlalu lama. Tetap mitigasi lokal, bukan server.
 */
export async function enforcePinAttemptDelay(scope: string = 'login'): Promise<void> {
  const state = await readLockoutStateDurable(scope).catch(() => readLockoutState(scope));
  const delayMs = Math.min(250 * Math.pow(2, Math.min(state.failedAttempts, 4)), 3000);
  if (delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

export async function recordPinFailure(scope: string = 'login', detail?: string): Promise<number> {
  const state = await readLockoutStateDurable(scope).catch(() => readLockoutState(scope));
  const nextAttempts = state.failedAttempts + 1;
  let nextLevel = state.lockoutLevel;
  let lockedUntil = state.lockedUntil;

  if (nextAttempts >= MAX_FAILED_ATTEMPTS) {
    nextLevel = Math.min(state.lockoutLevel + 1, 4);
    const duration = BASE_LOCKOUT_MS * Math.pow(2, nextLevel - 1);
    lockedUntil = Date.now() + duration;
    await writeLockoutStateDurable(scope, {
      failedAttempts: 0,
      lockoutLevel: nextLevel,
      lockedUntil,
    });
  } else {
    await writeLockoutStateDurable(scope, {
      failedAttempts: nextAttempts,
      lockoutLevel: nextLevel,
      lockedUntil: 0,
    });
  }

  await AuditEngine.log({
    userId: 'SYSTEM_AUTH',
    role: 'SYSTEM',
    deviceId: localStorage.getItem('harapan_jaya_device_id') || 'device-local',
    action: nextAttempts >= MAX_FAILED_ATTEMPTS ? 'PIN_LOCKOUT_TRIGGERED' : 'PIN_VERIFICATION_FAILED',
    module: 'AUTH',
    after: {
      scope,
      failedAttempts: nextAttempts,
      lockedSeconds: lockedUntil > Date.now() ? Math.ceil((lockedUntil - Date.now()) / 1000) : 0,
      detail,
    },
  }).catch(() => {});

  return lockedUntil > Date.now() ? Math.ceil((lockedUntil - Date.now()) / 1000) : 0;
}

export function resetPinFailures(scope: string = 'login'): void {
  try {
    localStorage.removeItem(getLockoutKey(scope));
  } catch {
    // Ignore
  }
  // Hapus juga salinan durable agar tidak mengunci lagi dari Dexie.
  db.pinLockouts.delete(scope).catch(() => {});
}
