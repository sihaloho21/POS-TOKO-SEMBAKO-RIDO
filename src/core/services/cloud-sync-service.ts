import {
  collection,
  documentId,
  getDocs,
  limit,
  orderBy,
  query,
  startAfter,
  type DocumentData,
  type Query,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
} from 'firebase/firestore';
import { db as firestoreDb, auth, handleFirestoreError, OperationType } from '../../firebase/config';
import { db as localDb } from '../database';
import { SyncEngine } from '../sync-engine';
import { AuditEngine } from '../audit-engine';
import { CloudAuthService } from './cloud-auth-service';
import { resolveAuthenticatedActor } from '../utils/security-guard';

const PULL_PAGE_SIZE = 500;
const MAX_PULL_DOCS_PER_COLLECTION = 5000;

export interface CloudPullStats {
  totalDocs: number;
  collectionBreakdown: Record<string, number>;
  failedCollections: string[];
  timestamp: string;
}

export class CloudSyncService {
  private static isPulling = false;

  private static readonly SYNC_COLLECTIONS: {
    collectionName: string;
    localTable: string;
    idField: string;
    ownerOnly?: boolean;
  }[] = [
    { collectionName: 'products', localTable: 'products', idField: 'productId' },
    { collectionName: 'productCosts', localTable: 'productCosts', idField: 'productId', ownerOnly: true },
    { collectionName: 'bundles', localTable: 'bundles', idField: 'bundleId' },
    { collectionName: 'customers', localTable: 'customers', idField: 'customerId' },
    { collectionName: 'suppliers', localTable: 'suppliers', idField: 'supplierId' },
    { collectionName: 'purchases', localTable: 'purchases', idField: 'purchaseId' },
    { collectionName: 'supplierReturns', localTable: 'supplierReturns', idField: 'returnId' },
    { collectionName: 'payLaterBills', localTable: 'payLaterBills', idField: 'billId' },
    { collectionName: 'payLaterInstallments', localTable: 'payLaterInstallments', idField: 'installmentId' },
    { collectionName: 'transactions', localTable: 'transactions', idField: 'transactionId' },
    { collectionName: 'receivables', localTable: 'receivables', idField: 'receivableId' },
    { collectionName: 'receivablePayments', localTable: 'receivablePayments', idField: 'paymentId' },
    { collectionName: 'stockMovements', localTable: 'stockMovements', idField: 'stockMovementId' },
    { collectionName: 'financeEvents', localTable: 'financeEvents', idField: 'financeEventId' },
    { collectionName: 'shifts', localTable: 'shifts', idField: 'shiftId' },
    { collectionName: 'prepOrders', localTable: 'prepOrders', idField: 'orderId' },
    { collectionName: 'stockOpnames', localTable: 'stockOpnames', idField: 'opnameId' },
    { collectionName: 'digitalServices', localTable: 'digitalServices', idField: 'serviceId' },
    { collectionName: 'loyaltyEvents', localTable: 'loyaltyEvents', idField: 'loyaltyEventId' },
    { collectionName: 'paymentMethods', localTable: 'paymentMethods', idField: 'id' },
    { collectionName: 'payrolls', localTable: 'payrolls', idField: 'id' },
    { collectionName: 'bonusCategories', localTable: 'bonusCategories', idField: 'id' },
    { collectionName: 'consignmentItems', localTable: 'consignmentItems', idField: 'id' },
    { collectionName: 'consignmentArrivals', localTable: 'consignmentArrivals', idField: 'id' },
    { collectionName: 'consignmentSettlements', localTable: 'consignmentSettlements', idField: 'id' },
    { collectionName: 'settings', localTable: 'settings', idField: 'id' },
  ];

  static async pullAllFromCloud(userId?: string, deviceId?: string): Promise<CloudPullStats> {
    if (this.isPulling) {
      throw new Error('Proses penarikan data dari Cloud sedang berjalan. Harap tunggu...');
    }

    if (!navigator.onLine) {
      throw new Error(
        'Koneksi internet tidak terdeteksi. Harap hubungkan perangkat ke internet untuk menarik data dari Cloud.'
      );
    }

    const currentUser = auth.currentUser || (await CloudAuthService.ensureAuthenticated());
    if (!currentUser || currentUser.isAnonymous) {
      throw new Error(
        'Perangkat belum terhubung ke Google Cloud. Silakan klik tombol "Hubungkan Akun Google" terlebih dahulu.'
      );
    }

    const actor = await resolveAuthenticatedActor(userId);
    const isOwner = actor.role === 'OWNER';

    this.isPulling = true;
    const breakdown: Record<string, number> = {};
    const failedCollections: string[] = [];
    let grandTotal = 0;

    try {
      for (const { collectionName, localTable, idField, ownerOnly } of this.SYNC_COLLECTIONS) {
        if (ownerOnly && !isOwner) continue;

        try {
          const queueItems = await localDb.syncQueue.where('entityType').equals(collectionName).toArray();
          const activePending = queueItems.filter((q) => q.status !== 'SYNCED');
          const pendingDeleteIds = new Set(
            activePending.filter((q) => q.action === 'DELETE').map((q) => String(q.entityId))
          );
          const pendingUpsertIds = new Set(
            activePending
              .filter((q) => q.action !== 'DELETE' && q.entityId)
              .map((q) => String(q.entityId))
          );

          const colRef = collection(firestoreDb, collectionName);
          const items: any[] = [];
          let lastDoc: QueryDocumentSnapshot<DocumentData> | null = null;
          let fetchedCount = 0;

          while (fetchedCount < MAX_PULL_DOCS_PER_COLLECTION) {
            const pageQuery: Query<DocumentData> = lastDoc
              ? query(colRef, orderBy(documentId()), startAfter(lastDoc), limit(PULL_PAGE_SIZE))
              : query(colRef, orderBy(documentId()), limit(PULL_PAGE_SIZE));
            const snapshot: QuerySnapshot<DocumentData> = await getDocs(pageQuery);
            if (snapshot.empty) break;

            snapshot.forEach((docSnap) => {
              const data = docSnap.data();
              const { syncStatus: _s, serverTimestamp: _t, ...cleanData } = data;
              const recordId = String(cleanData[idField] || cleanData.id || docSnap.id);

              if (pendingDeleteIds.has(recordId) || pendingDeleteIds.has(docSnap.id)) return;
              if (pendingUpsertIds.has(recordId) || pendingUpsertIds.has(docSnap.id)) return;

              items.push({
                ...cleanData,
                id: docSnap.id,
                [idField]: recordId,
              });
            });

            fetchedCount += snapshot.size;
            if (snapshot.size < PULL_PAGE_SIZE) break;
            lastDoc = snapshot.docs[snapshot.docs.length - 1];
          }

          const table = (localDb as any)[localTable];
          if (table && items.length > 0) {
            await table.bulkPut(items);
            breakdown[collectionName] = items.length;
            grandTotal += items.length;
          } else {
            breakdown[collectionName] = 0;
          }
        } catch (colErr: any) {
          console.warn(`Peringatan: Gagal menarik koleksi ${collectionName}:`, colErr?.message || colErr);
          failedCollections.push(collectionName);
          if (['products', 'transactions', 'purchases'].includes(collectionName)) {
            handleFirestoreError(colErr, OperationType.LIST, collectionName);
          }
        }
      }

      await AuditEngine.log({
        userId: actor.userId,
        role: actor.role,
        deviceId: deviceId || 'DEVICE',
        action: 'CLOUD_DATA_PULL_SYNC',
        module: 'SYSTEM',
        after: {
          totalDocs: grandTotal,
          breakdown,
          failedCollections,
          pulledAt: new Date().toISOString(),
        },
      });

      return {
        totalDocs: grandTotal,
        collectionBreakdown: breakdown,
        failedCollections,
        timestamp: new Date().toISOString(),
      };
    } finally {
      this.isPulling = false;
    }
  }

  static async pushAllPendingQueue(): Promise<{ processedCount: number; remainingCount: number }> {
    const res = await SyncEngine.forcePushAll();
    return {
      processedCount: res.success,
      remainingCount: res.remaining,
    };
  }
}
