import { doc, writeBatch, collection, getDocs } from 'firebase/firestore';
import { db as firestoreDb, auth } from '@/firebase/config';
import { db as localDb } from '@/core/database';
import { useAuthStore } from '@/core/auth-store';
import { SyncEngine } from '@/core/sync-engine';

export interface SyncStats {
  downloaded: number;
  uploaded: number;
  collection: string;
}

// Local-only setting document IDs that must never be uploaded or deleted by cloud prune
const SHARED_SETTINGS_IDS = new Set([
  'store_status',
  'digital_fee_settings',
  'loyalty',
  'current',
  'fish_procurement_cycles',
  'store',
]);

export class CloudMigrationService {
  private static readonly MIGRATION_FLAG_KEY = 'riama_cloud_sync_initialized_v3';
  private static isRunning = false;

  private static readonly SYNC_MAPPINGS: { name: string; idField: string; ownerOnly?: boolean }[] = [
    { name: 'products', idField: 'productId' },
    { name: 'productCosts', idField: 'productId', ownerOnly: true },
    { name: 'stockMovements', idField: 'stockMovementId' },
    { name: 'purchases', idField: 'purchaseId' },
    { name: 'supplierReturns', idField: 'returnId' },
    { name: 'payLaterBills', idField: 'billId' },
    { name: 'payLaterInstallments', idField: 'installmentId' },
    { name: 'stockOpnames', idField: 'opnameId' },
    { name: 'transactions', idField: 'transactionId' },
    { name: 'customers', idField: 'customerId' },
    { name: 'loyaltyEvents', idField: 'loyaltyEventId' },
    { name: 'shifts', idField: 'shiftId' },
    { name: 'prepOrders', idField: 'orderId' },
    { name: 'financeEvents', idField: 'financeEventId' },
    { name: 'receivables', idField: 'receivableId' },
    { name: 'receivablePayments', idField: 'paymentId' },
    { name: 'bundles', idField: 'bundleId' },
    { name: 'suppliers', idField: 'supplierId' },
    { name: 'paymentMethods', idField: 'id' },
    { name: 'digitalServices', idField: 'serviceId' },
    { name: 'consignmentItems', idField: 'id' },
    { name: 'consignmentArrivals', idField: 'id' },
    { name: 'consignmentSettlements', idField: 'id' },
    { name: 'settings', idField: 'id' },
    { name: 'payrolls', idField: 'id' },
    { name: 'bonusCategories', idField: 'id' },
  ];

  /**
   * Two-Way Bidirectional Realtime Sync:
   * 1. Fetches Cloud documents and uploads missing valid local records BEFORE pruning.
   * 2. Downloads Cloud documents to local IndexedDB while protecting unsynced pending edits/deletions.
   * 3. Prunes only stale shared records that were deleted in Cloud (excluding local-only diagnostic docs).
   */
  static async syncAllBiDirectional(
    _force: boolean = false
  ): Promise<{
    success: boolean;
    totalDownloaded: number;
    totalUploaded: number;
    failedCollections?: string[];
    error?: string;
  }> {
    if (this.isRunning) {
      return { success: false, totalDownloaded: 0, totalUploaded: 0, error: 'ALREADY_RUNNING' };
    }

    if (!navigator.onLine) {
      return { success: false, totalDownloaded: 0, totalUploaded: 0, error: 'OFFLINE' };
    }

    const fbUser = auth.currentUser;
    if (!fbUser || fbUser.isAnonymous || !fbUser.emailVerified) {
      return { success: false, totalDownloaded: 0, totalUploaded: 0, error: 'AUTH_REQUIRED' };
    }

    const activeRole = useAuthStore.getState().currentUser?.role;
    const isOwner = activeRole === 'OWNER';

    this.isRunning = true;
    let totalDownloaded = 0;
    let totalUploaded = 0;
    const failedCollections: string[] = [];

    try {
      // Flush and await any active SyncEngine writes first so queue items aren't double-written concurrently
      await SyncEngine.waitForIdle();
      await SyncEngine.processQueue().catch((err) => console.warn('Pre-sync queue flush warning:', err));
      await SyncEngine.waitForIdle();

      for (const map of this.SYNC_MAPPINGS) {
        if (map.ownerOnly && !isOwner) continue;

        const { name: colName, idField } = map;
        const table = (localDb as any)[colName];
        if (!table) continue;

        try {
          const queueItems = await localDb.syncQueue.where('entityType').equals(colName).toArray();
          const activePending = queueItems.filter((p: any) => p.status !== 'SYNCED');
          const pendingDeleteIds = new Set<string>(
            activePending
              .filter((p: any) => p.action === 'DELETE')
              .map((p: any) => String(p.entityId))
          );
          const pendingUpsertIds = new Set<string>(
            activePending
              .filter((p: any) => p.action !== 'DELETE' && p.entityId)
              .map((p: any) => String(p.entityId))
          );

          const colRef = collection(firestoreDb, colName);
          const snap = await getDocs(colRef);
          const cloudDocs: any[] = [];
          const cloudIdSet = new Set<string>();

          snap.forEach((d) => {
            const data = d.data();
            const recordId = String(data[idField] || data.id || d.id);
            cloudIdSet.add(recordId);
            cloudIdSet.add(d.id);

            if (pendingDeleteIds.has(recordId) || pendingDeleteIds.has(d.id)) return;
            if (pendingUpsertIds.has(recordId) || pendingUpsertIds.has(d.id)) return;

            cloudDocs.push({
              ...data,
              id: d.id,
              [idField]: recordId,
            });
          });

          // 1. UPLOAD MISSING LOCAL RECORDS FIRST (only for newly created local items never pushed yet)
          const localItems = await table.toArray();
          const localOnlyToUpload = localItems.filter((item: any) => {
            const id = String(item[idField] || item.id || '');
            if (!id || cloudIdSet.has(id) || pendingDeleteIds.has(id)) return false;
            if (colName === 'settings' && !SHARED_SETTINGS_IDS.has(id)) return false;
            // Queued items in syncQueue are owned by SyncEngine; only upload unqueued legacy local-only records
            if (pendingUpsertIds.has(id)) return false;
            return !item.syncStatus || item.syncStatus !== 'SYNCED';
          });

          if (localOnlyToUpload.length > 0 && isOwner) {
            const uploaded = await this.batchUploadCollection(colName, localOnlyToUpload, idField);
            totalUploaded += uploaded;
            for (const up of localOnlyToUpload) {
              const id = String(up[idField] || up.id || '');
              if (id) cloudIdSet.add(id);
            }
          }

          // 2. MIRROR CLOUD -> LOCAL
          if (cloudDocs.length > 0) {
            await table.bulkPut(cloudDocs);
            totalDownloaded += cloudDocs.length;
          }

          // 3. PRUNE STALE LOCAL RECORDS THAT WERE DELETED IN CLOUD (never prune local-only settings)
          const staleLocalIds = localItems
            .filter((item: any) => {
              const id = String(item[idField] || item.id || '');
              if (!id) return false;
              if (colName === 'settings' && !SHARED_SETTINGS_IDS.has(id)) return false;
              return !cloudIdSet.has(id) && !pendingUpsertIds.has(id);
            })
            .map((item: any) => item[idField] || item.id);

          if (staleLocalIds.length > 0) {
            await table.bulkDelete(staleLocalIds);
          }
        } catch (colErr: any) {
          console.warn(`Sinkronisasi koleksi [${colName}] gagal:`, colErr?.message || colErr);
          failedCollections.push(colName);
        }
      }

      if (failedCollections.length === 0) {
        localStorage.setItem(this.MIGRATION_FLAG_KEY, 'true');
        return { success: true, totalDownloaded, totalUploaded };
      }

      return {
        success: false,
        totalDownloaded,
        totalUploaded,
        failedCollections,
        error: `Sebagian koleksi gagal sinkron: ${failedCollections.join(', ')}`,
      };
    } catch (err: any) {
      console.warn('Notice during bi-directional sync:', err?.message || err);
      return {
        success: false,
        totalDownloaded,
        totalUploaded,
        failedCollections,
        error: err?.message,
      };
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Helper to write records in chunks of 50 via Firestore writeBatch
   */
  static async batchUploadCollection(
    collectionName: string,
    records: any[],
    idField: string
  ): Promise<number> {
    const CHUNK_SIZE = 50;
    let count = 0;

    for (let i = 0; i < records.length; i += CHUNK_SIZE) {
      const chunk = records.slice(i, i + CHUNK_SIZE);
      const batch = writeBatch(firestoreDb);

      for (const item of chunk) {
        const id =
          item[idField] ||
          item.id ||
          `doc-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
        const cleanData = JSON.parse(
          JSON.stringify({ ...item, syncStatus: 'SYNCED' }, (_, v) => (v === undefined ? null : v))
        );
        const docRef = doc(firestoreDb, collectionName, String(id));
        batch.set(docRef, cleanData, { merge: true });
        count++;
      }

      await batch.commit();
    }

    return count;
  }

  static async migrateLocalToCloud(force: boolean = false) {
    return this.syncAllBiDirectional(force);
  }
}
