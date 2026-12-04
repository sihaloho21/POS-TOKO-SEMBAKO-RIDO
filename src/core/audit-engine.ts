import { v4 as uuidv4 } from 'uuid';
import { db } from './database';
import type { AuditLog } from './types';
import { useAuthStore } from './auth-store';

async function computeSha256Hex(input: string): Promise<string> {
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const encoded = new TextEncoder().encode(input);
      const digest = await crypto.subtle.digest('SHA-256', encoded);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
  } catch {
    // Fallback below if SubtleCrypto unavailable in non-secure test environment
  }
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `fnv-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export class AuditEngine {
  static async log(params: {
    userId: string;
    role: string;
    deviceId: string;
    action: string;
    module: string;
    referenceId?: string;
    before?: any;
    after?: any;
    reason?: string;
  }) {
    const auditId = uuidv4();
    const timestamp = new Date().toISOString();

    // Derive authoritative role from persisted user table or active session (never blindly trust caller role string)
    let verifiedUserId = params.userId || 'SYSTEM';
    let verifiedRole = params.role || 'SYSTEM';
    try {
      const sessionUser = useAuthStore.getState().currentUser;
      const dbUser = verifiedUserId !== 'SYSTEM' ? await db.users.get(verifiedUserId) : undefined;
      if (dbUser) {
        verifiedUserId = dbUser.userId;
        verifiedRole = dbUser.role;
      } else if (sessionUser) {
        verifiedUserId = sessionUser.userId;
        verifiedRole = sessionUser.role;
      }
    } catch {
      // Keep provided identity if DB unavailable during bootstrap
    }

    // Build tamper-evident hash chain linking to previous audit log entry
    let prevHash = 'GENESIS';
    try {
      const lastEntry = await db.auditLogs.orderBy('timestamp').reverse().first();
      if (lastEntry?.hash) {
        prevHash = lastEntry.hash;
      } else if (lastEntry?.auditId) {
        prevHash = await computeSha256Hex(`${lastEntry.auditId}|${lastEntry.timestamp}|${lastEntry.action}`);
      }
    } catch {
      // Non-blocking fallback
    }

    const canonicalPayload = JSON.stringify({
      auditId,
      timestamp,
      userId: verifiedUserId,
      role: verifiedRole,
      deviceId: params.deviceId,
      action: params.action,
      module: params.module,
      referenceId: params.referenceId || null,
      before: params.before ?? null,
      after: params.after ?? null,
      reason: params.reason || null,
      prevHash,
    });
    const hash = await computeSha256Hex(canonicalPayload);

    const entry: AuditLog = {
      auditId,
      timestamp,
      userId: verifiedUserId,
      role: verifiedRole,
      deviceId: params.deviceId,
      action: params.action,
      module: params.module,
      referenceId: params.referenceId,
      before: params.before,
      after: params.after,
      reason: params.reason,
      prevHash,
      hash,
    };

    // 1. Save to Local DB & Queue for Cloud Sync inside atomic Dexie transaction
    await db.transaction('rw', db.auditLogs, db.syncQueue, async () => {
      await db.auditLogs.add(entry);
      await db.syncQueue.add({
        entityType: 'auditLogs',
        entityId: auditId,
        action: 'CREATE',
        payload: entry,
        status: 'PENDING',
        retryCount: 0,
        createdAt: timestamp,
      });
    });

    console.log(`[AUDIT] ${params.module} - ${params.action} by ${verifiedUserId} (${verifiedRole})`);
    return entry;
  }
}
