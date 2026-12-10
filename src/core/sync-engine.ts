import { doc, getDoc, setDoc, deleteDoc, serverTimestamp, writeBatch } from 'firebase/firestore';
import { v4 as uuidv4 } from 'uuid';
import { db as localDb } from './database';
import { db as firestoreDb, auth, handleFirestoreError, OperationType } from '../firebase/config';
import type { SyncQueueItem } from './types';
import { addMinutes } from 'date-fns';
import { StoreStatusService } from './services/store-status-service';
import { PerformanceTracker } from './services/performance-tracker';
import { useToastStore } from './toast-store';

export interface ManualSyncResult {
  total: number;
  success: number;
  failed: number;
  remaining: number;
  errors: string[];
}

const CONFLICT_CHECK_COLLECTIONS = new Set([
  'products',
  'customers',
  'suppliers',
  'bundles',
  'consignmentItems',
  'settings',
  'paymentMethods',
]);

/**
 * Pertahanan lapis kedua (lapis pertama di firestore-realtime.ts): pinHash
 * tidak boleh keluar ke Firestore dari jalur mana pun, termasuk saat payload
 * users direkonstruksi dari record lokal. Didefinisikan lokal di sini untuk
 * menghindari import sirkular dengan firestore-realtime.ts.
 */
function stripUserSecrets(payload: Record<string, unknown>): Record<string, unknown> {
  if (!payload || typeof payload !== 'object') return payload;
  const { pinHash: _pinHash, password: _password, ...rest } = payload;
  void _pinHash;
  void _password;
  return rest;
}

/**
 * Batas operasi per Firestore writeBatch (Batch 2 Grup A).
 * Kelompok yang melebihi batas ini dibagi deterministik per 500 item
 * (urut queueId); tiap potongan commit sendiri. Atomisitas dijamin PER
 * POTONGAN, bukan per kelompok utuh — penjualan normal berisi < 20
 * dokumen, jadi pemotongan praktis tidak pernah terjadi.
 */
const FIRESTORE_BATCH_MAX_OPS = 500;

export class SyncEngine {
  private static activeLock: Promise<any> | null = null;
  private static syncEpoch = 0;
  private static interval: ReturnType<typeof setInterval> | null = null;
  private static hasShownSyncWarning = false;

  static start() {
    if (this.interval) return;
    this.sanitizeSyncQueue().catch((err) => console.warn('Initial syncQueue sanitize warning:', err));
    this.interval = setInterval(() => {
      this.processQueue().catch((err) => console.warn('Scheduled syncQueue error:', err));
    }, 10000);
    this.processQueue().catch((err) => console.warn('Initial processQueue error:', err));
  }

  static stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    this.syncEpoch++;
  }

  static sanitizeCollectionName(entityType: string, entityId: string): string {
    const idStr = String(entityId || '');
    if (idStr.startsWith('po-')) return 'prepOrders';
    if (
      entityType === 'TRANSACTION' ||
      entityType === 'TRANSACTIONS' ||
      entityType === 'transaction'
    ) {
      return 'transactions';
    }
    if (entityType === 'SHIFT') return 'shifts';
    return entityType;
  }

  /**
   * Automatically repairs legacy or malformed items in the syncQueue.
   */
  static async sanitizeSyncQueue(): Promise<void> {
    try {
      const items = await localDb.syncQueue.toArray();
      for (const item of items) {
        if (!item.queueId) continue;
        const normalized = this.sanitizeCollectionName(item.entityType, String(item.entityId || ''));
        const updates: Partial<SyncQueueItem> = {};
        if (normalized !== item.entityType) {
          updates.entityType = normalized;
        }

        if (normalized === 'users' && item.action !== 'DELETE') {
          const payload = item.payload && typeof item.payload === 'object' ? item.payload : {};
          const missingRequired =
            !payload.userId || !payload.name || !payload.role || !payload.status;

          if (missingRequired || item.status === 'FAILED') {
            const localUser = await localDb.users.get(String(item.entityId || ''));
            if (localUser) {
              const nowIso = new Date().toISOString();
              updates.payload = stripUserSecrets({
                ...localUser,
                ...payload,
                userId: localUser.userId || String(item.entityId),
                name: payload.name || localUser.name || (localUser.role === 'OWNER' ? 'Owner Rido' : 'Staff'),
                role: payload.role || localUser.role || 'KASIR',
                status: payload.status || localUser.status || 'ACTIVE',
                createdAt: payload.createdAt || localUser.createdAt || nowIso,
                updatedAt: payload.updatedAt || localUser.updatedAt || nowIso,
              });
              if (item.status === 'FAILED') {
                updates.status = 'PENDING';
                updates.retryCount = 0;
                updates.lastError = undefined;
                updates.nextRetryAt = undefined;
              }
            } else if (missingRequired) {
              await localDb.syncQueue.delete(item.queueId);
              continue;
            }
          }
        }

        // Antrean lama mungkin masih menyimpan pinHash di payload users
        // (dari versi sebelum perbaikan). Copot sebelum dikirim ke cloud.
        if (normalized === 'users' && item.action !== 'DELETE') {
          const payloadToClean =
            (updates.payload as Record<string, unknown> | undefined) ??
            (item.payload && typeof item.payload === 'object' ? (item.payload as Record<string, unknown>) : {});
          if ('pinHash' in payloadToClean || 'password' in payloadToClean) {
            updates.payload = stripUserSecrets(payloadToClean);
          }
        }

        if (Object.keys(updates).length > 0) {
          await localDb.syncQueue.update(item.queueId, updates);
        }
      }
    } catch (err) {
      console.warn('sanitizeSyncQueue error:', err);
    }
  }

  private static runWithMutex<T>(fn: (epoch: number) => Promise<T>): Promise<T> {
    const runEpoch = this.syncEpoch;
    const prev = this.activeLock || Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => fn(runEpoch));

    this.activeLock = next.finally(() => {
      if (this.activeLock === next) {
        this.activeLock = null;
      }
    });
    return next;
  }

  private static hasVerifiedCloudSession(): boolean {
    const user = auth.currentUser;
    return Boolean(user && !user.isAnonymous && user.emailVerified);
  }

  static async waitForIdle(): Promise<void> {
    if (this.activeLock) {
      await this.activeLock.catch(() => undefined);
    }
  }

  static async processQueue(): Promise<void> {
    if (!navigator.onLine) return;
    if (this.activeLock) return; // Avoid queueing duplicate periodic background cycles
    if (!this.hasVerifiedCloudSession()) return;

    await this.runWithMutex(async (epoch) => {
      if (epoch !== this.syncEpoch || !navigator.onLine || !this.hasVerifiedCloudSession()) return;

      try {
        await this.sanitizeSyncQueue();
        const now = new Date().toISOString();
        const pendingItems = await localDb.syncQueue
          .filter(
            (item) =>
              (item.status === 'PENDING' || item.status === 'FAILED') &&
              (!item.nextRetryAt || item.nextRetryAt <= now)
          )
          .toArray();

        pendingItems.sort((a, b) => (a.queueId || 0) - (b.queueId || 0));

        let persistentFailures = 0;
        const handledBatchIds = new Set<string>();
        for (const item of pendingItems) {
          if (epoch !== this.syncEpoch || !navigator.onLine) break;
          if (item.batchId) {
            if (handledBatchIds.has(item.batchId)) continue;
            handledBatchIds.add(item.batchId);
            // Muat SELURUH kelompok dari DB (bukan hanya yang jatuh tempo):
            // bila ada anggota yang belum jatuh tempo retry-nya, tunda
            // seluruh kelompok agar tidak terkirim sebagian.
            const group = await localDb.syncQueue.where('batchId').equals(item.batchId).toArray();
            const liveGroup = group
              .filter((g) => g.status !== 'SYNCED' && g.status !== 'CONFLICT')
              .sort((a, b) => (a.queueId || 0) - (b.queueId || 0));
            if (liveGroup.length === 0) continue;
            const nowIso = new Date().toISOString();
            const notDue = liveGroup.some((g) => g.nextRetryAt && g.nextRetryAt > nowIso);
            if (notDue) continue;
            const ok = await this.syncBatch(liveGroup);
            if (!ok) {
              for (const g of liveGroup) {
                const updated = await localDb.syncQueue.get(g.queueId!);
                if (updated && updated.status === 'FAILED' && updated.retryCount >= 2) {
                  persistentFailures++;
                }
              }
            }
            continue;
          }
          const ok = await this.syncItem(item);
          if (!ok && item.retryCount >= 2) {
            persistentFailures++;
          }
        }

        if (persistentFailures > 0 && !this.hasShownSyncWarning) {
          this.hasShownSyncWarning = true;
          try {
            useToastStore
              .getState()
              .addToast(
                `${persistentFailures} data antrean gagal disinkronkan ke Cloud. Periksa System Health -> Sync Queue.`,
                'warning'
              );
          } catch {
            // Toast store unavailable outside UI
          }
        } else if (persistentFailures === 0 && pendingItems.length > 0) {
          this.hasShownSyncWarning = false;
        }
      } catch (error) {
        console.error('Global Sync Error:', error);
      }
    });
  }

  /**
   * Kirim satu kelompok antrean (satu batchId = satu penjualan) sebagai satu
   * Firestore writeBatch (Batch 2 Grup A).
   *
   * Jaminan & batasan:
   * - Commit sukses -> SEMUA item kelompok SYNCED; commit gagal -> SEMUA
   *   item kelompok FAILED + backoff eksponensial yang sama. Tidak ada
   *   SYNCED sebagian di dalam satu potongan batch.
   * - Firestore membatasi 500 operasi per writeBatch: kelompok yang lebih
   *   besar dibagi deterministik per 500 item (urut queueId) dan tiap
   *   potongan commit sendiri. Atomisitas dijamin PER POTONGAN, bukan per
   *   kelompok utuh. Penjualan normal berisi < 20 dokumen.
   * - writeBatch tidak bisa menjalankan cek konflik versi per dokumen
   *   (getDoc) seperti syncItem. Bila kelompok berisi DELETE, atau UPDATE
   *   atas koleksi master yang butuh cek konflik, seluruh kelompok
   *   di-fallback ke syncItem satu per satu. Batch penjualan hanya berisi
   *   CREATE atas transactions/stockMovements/financeEvents/receivables/
   *   receivablePayments, jadi fallback ini tidak terpicu di jalur normal.
   * - Item tanpa batchId tidak masuk sini; tetap via syncItem.
   */
  private static async syncBatch(items: SyncQueueItem[]): Promise<boolean> {
    const group = [...items].sort((a, b) => (a.queueId || 0) - (b.queueId || 0));
    if (group.length === 0) return true;

    const needsSingleSync = group.some((item) => {
      if (item.action === 'DELETE') return true;
      const collectionName = this.sanitizeCollectionName(item.entityType, String(item.entityId || ''));
      return (
        item.action === 'UPDATE' &&
        Boolean(item.baseUpdatedAt) &&
        CONFLICT_CHECK_COLLECTIONS.has(collectionName)
      );
    });
    if (needsSingleSync) {
      let allOk = true;
      for (const item of group) {
        const ok = await this.syncItem(item);
        if (!ok) allOk = false;
      }
      return allOk;
    }

    let allOk = true;
    for (let start = 0; start < group.length; start += FIRESTORE_BATCH_MAX_OPS) {
      const chunk = group.slice(start, start + FIRESTORE_BATCH_MAX_OPS);
      const ok = await this.syncBatchChunk(chunk);
      if (!ok) allOk = false;
    }
    return allOk;
  }

  /** Satu potongan writeBatch (<= FIRESTORE_BATCH_MAX_OPS operasi). */
  private static async syncBatchChunk(chunk: SyncQueueItem[]): Promise<boolean> {
    const netStart = performance.now();
    const queueWaitById = new Map<number, number>();
    for (const item of chunk) {
      queueWaitById.set(
        item.queueId!,
        item.createdAt ? Math.max(0, Date.now() - new Date(item.createdAt).getTime()) : 0
      );
    }

    try {
      // Paritas dengan syncItem: evaluasi konflik status toko untuk payload transaksi.
      for (const item of chunk) {
        const collectionName = this.sanitizeCollectionName(item.entityType, String(item.entityId || ''));
        if (collectionName === 'transactions' && item.payload) {
          await StoreStatusService.evaluateTransactionForConflict(item.payload);
        }
      }

      for (const item of chunk) {
        await localDb.syncQueue.update(item.queueId!, { status: 'SYNCING' });
      }

      const batch = writeBatch(firestoreDb);
      for (const item of chunk) {
        const idStr = String(item.entityId || '');
        const collectionName = this.sanitizeCollectionName(item.entityType, idStr);
        const docRef = doc(firestoreDb, collectionName, idStr);
        const basePayload = item.payload && typeof item.payload === 'object' ? item.payload : {};
        const sanitizedPayload = JSON.parse(
          JSON.stringify(basePayload, (_, v) => (v === undefined ? null : v))
        );
        batch.set(
          docRef,
          { ...sanitizedPayload, syncStatus: 'SYNCED', serverTimestamp: serverTimestamp() },
          { merge: true }
        );
      }

      try {
        await batch.commit();
      } catch (error) {
        handleFirestoreError(error, OperationType.WRITE, `batch:${chunk[0]?.batchId || 'unknown'}`);
      }

      const networkDurationMs = Math.round(performance.now() - netStart);
      for (const item of chunk) {
        const queueWaitLatencyMs = queueWaitById.get(item.queueId!) || 0;
        await localDb.syncQueue.update(item.queueId!, {
          status: 'SYNCED',
          lastError: undefined,
        });
        PerformanceTracker.recordSyncMetric({
          entityType: this.sanitizeCollectionName(item.entityType, String(item.entityId || '')),
          entityId: String(item.entityId),
          networkDurationMs,
          queueWaitLatencyMs,
          totalLatencyMs: queueWaitLatencyMs + networkDurationMs,
          success: true,
          timestamp: new Date().toISOString(),
        });
      }
      return true;
    } catch (error: any) {
      const networkDurationMs = Math.round(performance.now() - netStart);
      console.error(
        `Sync batch failure for batch ${chunk[0]?.batchId} (${chunk.length} items):`,
        error
      );

      // Seluruh potongan gagal bersama: tidak ada yang ditandai SYNCED.
      // Backoff eksponensial sama seperti syncItem: 2^min(retry,5) menit.
      for (const item of chunk) {
        const queueWaitLatencyMs = queueWaitById.get(item.queueId!) || 0;
        PerformanceTracker.recordSyncMetric({
          entityType: item.entityType,
          entityId: String(item.entityId),
          networkDurationMs,
          queueWaitLatencyMs,
          totalLatencyMs: queueWaitLatencyMs + networkDurationMs,
          success: false,
          error: error?.message || 'Gagal mengirim batch ke cloud Firestore',
          timestamp: new Date().toISOString(),
        });

        const retryCount = item.retryCount + 1;
        const backoffMinutes = Math.pow(2, Math.min(retryCount, 5));
        const nextRetryAt = addMinutes(new Date(), backoffMinutes).toISOString();
        await localDb.syncQueue.update(item.queueId!, {
          status: 'FAILED',
          retryCount,
          lastError: error?.message || 'Gagal sinkronisasi batch ke cloud',
          nextRetryAt,
        });
      }
      return false;
    }
  }

  private static async syncItem(item: SyncQueueItem): Promise<boolean> {
    const queueWaitLatencyMs = item.createdAt
      ? Math.max(0, Date.now() - new Date(item.createdAt).getTime())
      : 0;
    const netStart = performance.now();

    try {
      await localDb.syncQueue.update(item.queueId!, { status: 'SYNCING' });

      const idStr = String(item.entityId || '');
      const collectionName = this.sanitizeCollectionName(item.entityType, idStr);
      if (collectionName !== item.entityType && item.queueId) {
        await localDb.syncQueue.update(item.queueId, { entityType: collectionName });
      }

      // Evaluate offline transaction for STORE_STATUS_CONFLICT
      if (collectionName === 'transactions' && item.payload) {
        await StoreStatusService.evaluateTransactionForConflict(item.payload);
      }

      const docRef = doc(firestoreDb, collectionName, idStr);

      if (item.action === 'DELETE') {
        try {
          await deleteDoc(docRef);
        } catch (error) {
          handleFirestoreError(error, OperationType.DELETE, collectionName);
        }
      } else {
        // Optimistic version / updatedAt conflict check for mutable master/config collections
        if (
          item.action === 'UPDATE' &&
          item.baseUpdatedAt &&
          CONFLICT_CHECK_COLLECTIONS.has(collectionName)
        ) {
          try {
            const remoteSnap = await getDoc(docRef);
            if (remoteSnap.exists()) {
              const remoteData = remoteSnap.data() as any;
              const remoteUpdated = typeof remoteData?.updatedAt === 'string' ? remoteData.updatedAt : null;
              if (remoteUpdated && remoteUpdated > item.baseUpdatedAt) {
                await localDb.syncQueue.update(item.queueId!, {
                  status: 'CONFLICT',
                  lastError: `Konflik versi: data cloud (${remoteUpdated}) lebih baru dari versi dasar lokal (${item.baseUpdatedAt}).`
                });
                await localDb.conflicts.put({
                  conflictId: `conf_sync_${uuidv4().slice(0, 8)}`,
                  type: collectionName === 'settings' ? 'CONFIG_CONFLICT' : 'PRICE_CONFLICT',
                  entityType: collectionName,
                  entityId: idStr,
                  deviceId: item.payload?.deviceId || 'local',
                  userId: item.payload?.updatedBy || item.payload?.userId || 'SYSTEM',
                  timestamp: new Date().toISOString(),
                  details: {
                    message: `Versi cloud pada ${collectionName}/${idStr} lebih baru daripada edit lokal.`,
                    localBaseUpdatedAt: item.baseUpdatedAt,
                    cloudUpdatedAt: remoteUpdated,
                    localPayload: item.payload,
                    cloudSnapshot: remoteData,
                  },
                  status: 'PENDING',
                });
                return false;
              }
            }
          } catch (conflictProbeErr) {
            console.warn(`Conflict version probe skipped for ${collectionName}/${idStr}:`, conflictProbeErr);
          }
        }

        let basePayload = item.payload && typeof item.payload === 'object' ? item.payload : {};

        if (
          collectionName === 'users' &&
          (!basePayload.userId || !basePayload.name || !basePayload.role || !basePayload.status)
        ) {
          const localUser = await localDb.users.get(idStr);
          if (localUser) {
            const nowIso = new Date().toISOString();
            basePayload = stripUserSecrets({
              ...localUser,
              ...basePayload,
              userId: localUser.userId || idStr,
              name: basePayload.name || localUser.name || (localUser.role === 'OWNER' ? 'Owner Rido' : 'Staff'),
              role: basePayload.role || localUser.role || 'KASIR',
              status: basePayload.status || localUser.status || 'ACTIVE',
              createdAt: basePayload.createdAt || localUser.createdAt || nowIso,
              updatedAt: basePayload.updatedAt || localUser.updatedAt || nowIso,
            });
          }
        }

        const sanitizedPayload = JSON.parse(
          JSON.stringify(basePayload, (_, v) => (v === undefined ? null : v))
        );

        // Pertahanan terakhir sebelum setDoc: users tidak pernah membawa pinHash.
        const payload = {
          ...(collectionName === 'users' ? stripUserSecrets(sanitizedPayload) : sanitizedPayload),
          syncStatus: 'SYNCED',
          serverTimestamp: serverTimestamp(),
        };

        try {
          await setDoc(docRef, payload, { merge: true });
        } catch (error) {
          handleFirestoreError(error, OperationType.WRITE, collectionName);
        }
      }

      const networkDurationMs = Math.round(performance.now() - netStart);

      await localDb.syncQueue.update(item.queueId!, {
        status: 'SYNCED',
        lastError: undefined,
      });

      PerformanceTracker.recordSyncMetric({
        entityType: collectionName,
        entityId: idStr,
        networkDurationMs,
        queueWaitLatencyMs,
        totalLatencyMs: queueWaitLatencyMs + networkDurationMs,
        success: true,
        timestamp: new Date().toISOString(),
      });
      return true;
    } catch (error: any) {
      const networkDurationMs = Math.round(performance.now() - netStart);
      console.error(`Sync failure for ${item.entityType}/${item.entityId}:`, error);

      PerformanceTracker.recordSyncMetric({
        entityType: item.entityType,
        entityId: String(item.entityId),
        networkDurationMs,
        queueWaitLatencyMs,
        totalLatencyMs: queueWaitLatencyMs + networkDurationMs,
        success: false,
        error: error?.message || 'Gagal mengirim ke cloud Firestore',
        timestamp: new Date().toISOString(),
      });

      const newerQueued = await localDb.syncQueue
        .where('entityType')
        .equals(item.entityType)
        .filter(
          (q) =>
            String(q.entityId) === String(item.entityId) &&
            (q.queueId || 0) > (item.queueId || 0) &&
            q.status !== 'SYNCED'
        )
        .first();

      if (newerQueued && item.queueId) {
        await localDb.syncQueue.delete(item.queueId);
        return false;
      }

      const retryCount = item.retryCount + 1;
      const backoffMinutes = Math.pow(2, Math.min(retryCount, 5));
      const nextRetryAt = addMinutes(new Date(), backoffMinutes).toISOString();

      await localDb.syncQueue.update(item.queueId!, {
        status: 'FAILED',
        retryCount,
        lastError: error?.message || 'Gagal sinkronisasi ke cloud',
        nextRetryAt,
      });
      return false;
    }
  }

  /**
   * Pushes all pending, failed, or stalled sync queue items directly to Cloud Firestore.
   * Serialized with the global sync mutex, ordered by queueId, and sanitized across all paths.
   */
  static async forcePushAll(): Promise<ManualSyncResult> {
    if (!navigator.onLine) {
      throw new Error(
        'Perangkat sedang offline. Sambungkan ke jaringan internet untuk mengunggah antrian ke cloud.'
      );
    }

    if (!this.hasVerifiedCloudSession()) {
      throw new Error(
        'Perangkat belum terhubung ke akun Google Cloud terverifikasi. Silakan hubungkan akun Google Owner terlebih dahulu.'
      );
    }

    return this.runWithMutex(async () => {
      await this.sanitizeSyncQueue();

      const summary: ManualSyncResult = {
        total: 0,
        success: 0,
        failed: 0,
        remaining: 0,
        errors: [],
      };

      const items = await localDb.syncQueue
        .filter((item) => item.status !== 'SYNCED' && item.status !== 'CONFLICT')
        .toArray();

      items.sort((a, b) => (a.queueId || 0) - (b.queueId || 0));
      summary.total = items.length;

      if (items.length === 0) {
        summary.remaining = await localDb.syncQueue.filter((item) => item.status !== 'SYNCED').count();
        return summary;
      }

      const handledBatchIds = new Set<string>();
      for (const item of items) {
        try {
          if (item.batchId) {
            if (handledBatchIds.has(item.batchId)) continue;
            handledBatchIds.add(item.batchId);
            // Dorongan manual berarti "kirim sekarang": seluruh kelompok
            // dikirim walau ada anggota yang belum jatuh tempo retry-nya.
            const group = (await localDb.syncQueue.where('batchId').equals(item.batchId).toArray())
              .filter((g) => g.status !== 'SYNCED' && g.status !== 'CONFLICT')
              .sort((a, b) => (a.queueId || 0) - (b.queueId || 0));
            await this.syncBatch(group);
            for (const member of group) {
              const updated = await localDb.syncQueue.get(member.queueId!);
              if (updated && updated.status === 'SYNCED') {
                summary.success++;
              } else {
                summary.failed++;
                if (updated?.lastError && !summary.errors.includes(updated.lastError)) {
                  summary.errors.push(updated.lastError);
                }
              }
            }
            continue;
          }
          const ok = await this.syncItem(item);
          const updated = await localDb.syncQueue.get(item.queueId!);
          if (ok && updated && updated.status === 'SYNCED') {
            summary.success++;
          } else {
            summary.failed++;
            if (updated?.lastError && !summary.errors.includes(updated.lastError)) {
              summary.errors.push(updated.lastError);
            }
          }
        } catch (err: any) {
          summary.failed++;
          const msg = err?.message || 'Gagal sinkronisasi';
          if (!summary.errors.includes(msg)) {
            summary.errors.push(msg);
          }
        }
      }

      summary.remaining = await localDb.syncQueue
        .filter((item) => item.status !== 'SYNCED')
        .count();

      return summary;
    });
  }

  static async flushQueue(): Promise<{ processedCount: number; remainingCount: number }> {
    const res = await this.forcePushAll();
    return {
      processedCount: res.success,
      remainingCount: res.remaining,
    };
  }

  static async manualRetry(queueId: number): Promise<boolean> {
    if (!navigator.onLine) {
      throw new Error('Perangkat sedang offline.');
    }
    if (!this.hasVerifiedCloudSession()) {
      throw new Error('Perangkat belum terhubung ke akun Google Cloud terverifikasi.');
    }

    return this.runWithMutex(async () => {
      await this.sanitizeSyncQueue();
      const item = await localDb.syncQueue.get(queueId);
      if (!item) return false;
      if (item.batchId) {
        // Retry manual satu anggota batch = retry seluruh kelompoknya.
        const group = (await localDb.syncQueue.where('batchId').equals(item.batchId).toArray())
          .filter((g) => g.status !== 'SYNCED' && g.status !== 'CONFLICT')
          .sort((a, b) => (a.queueId || 0) - (b.queueId || 0));
        await this.syncBatch(group);
      } else {
        await this.syncItem(item);
      }
      const updated = await localDb.syncQueue.get(queueId);
      return updated?.status === 'SYNCED';
    });
  }

  static async clearSyncedLogs(): Promise<number> {
    const syncedItems = await localDb.syncQueue.where('status').equals('SYNCED').toArray();
    const ids = syncedItems.map((it) => it.queueId!).filter(Boolean);
    if (ids.length > 0) {
      await localDb.syncQueue.bulkDelete(ids);
    }
    return ids.length;
  }

  static async deleteQueueItem(queueId: number): Promise<void> {
    await localDb.syncQueue.delete(queueId);
  }
}