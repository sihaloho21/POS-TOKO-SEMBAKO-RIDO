import { useState, useEffect, useMemo, useRef } from 'react';
import { 
  collection, 
  doc, 
  onSnapshot, 
  query, 
  setDoc, 
  updateDoc, 
  deleteDoc, 
  addDoc, 
  writeBatch,
  getDocs,
  getDoc,
  type QueryConstraint,
  type DocumentData
} from 'firebase/firestore';
import { db as firestoreDb, auth, handleFirestoreError, OperationType } from '@/firebase/config';
import { db as localDb } from '@/core/database';
import { SyncEngine } from './sync-engine';

export { firestoreDb, auth };

const PRIMARY_KEYS: Record<string, string> = {
  products: 'productId',
  productCosts: 'productId',
  transactions: 'transactionId',
  customers: 'customerId',
  shifts: 'shiftId',
  prepOrders: 'orderId',
  financeEvents: 'financeEventId',
  receivables: 'receivableId',
  receivablePayments: 'paymentId',
  bundles: 'bundleId',
  suppliers: 'supplierId',
  purchases: 'purchaseId',
  digitalServices: 'serviceId',
  stockOpnames: 'opnameId',
  notifications: 'notificationId',
  conflicts: 'conflictId',
  payLaterBills: 'billId',
  payLaterInstallments: 'installmentId',
  paymentMethods: 'id',
  settings: 'id',
  payrolls: 'id',
  bonusCategories: 'id',
  consignmentItems: 'id',
  consignmentArrivals: 'id',
  consignmentSettlements: 'id',
  stockMovements: 'stockMovementId',
  loyaltyEvents: 'loyaltyEventId',
  auditLogs: 'auditId'
};

/**
 * Custom React Hook for Realtime Sub-Second Firestore Collection Listening
 * Automatically triggers across all devices when any change occurs in the cloud.
 */
export function useFirestoreCollection<T = any>(
  collectionName: string, 
  constraints: QueryConstraint[] = [],
  syncToLocal: boolean = true
) {
  const [data, setData] = useState<T[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<Error | null>(null);

  // Prefill from local Dexie for instant UI rendering
  useEffect(() => {
    try {
      const table = (localDb as any)[collectionName];
      if (table && typeof table.toArray === 'function') {
        table.toArray().then((localItems: T[]) => {
          if (localItems && localItems.length > 0) {
            setData(prev => (prev.length === 0 ? localItems : prev));
            setLoading(false);
          }
        }).catch(() => {});
      }
    } catch {
      // Non-blocking
    }
  }, [collectionName]);

  useEffect(() => {
    try {
      const colRef = collection(firestoreDb, collectionName);
      const q = constraints.length > 0 ? query(colRef, ...constraints) : query(colRef);
      const idField = PRIMARY_KEYS[collectionName] || 'id';

      const unsubscribe = onSnapshot(
        q,
        (snapshot) => {
          const items: T[] = [];
          const snapshotIds = new Set<string>();

          snapshot.forEach((d) => {
            const raw = d.data();
            const recordId = raw[idField] || raw.id || d.id;
            const fullItem = {
              ...(raw as any),
              id: d.id,
              [idField]: recordId
            };
            items.push(fullItem);
            snapshotIds.add(recordId);
          });
          // Preserve active unsynced local CREATE/UPDATE/DELETE operations in syncQueue
          // so stale cloud snapshots never overwrite or resurrect pending local edits.
          localDb.syncQueue.where('entityType').equals(collectionName).toArray().then(async (queueItems) => {
            const activePending = queueItems.filter(p => p.status !== 'SYNCED');
            const pendingDeleteIds = new Set(
              activePending.filter(p => p.action === 'DELETE').map(p => String(p.entityId))
            );
            const pendingUpsertMap = new Map<string, any>();
            for (const p of activePending) {
              if (p.action !== 'DELETE' && p.entityId) {
                pendingUpsertMap.set(String(p.entityId), p.payload);
              }
            }

            const table = syncToLocal && localDb[collectionName as keyof typeof localDb]
              ? (localDb as any)[collectionName]
              : null;

            const existingLocalItems: any[] = table ? await table.toArray().catch(() => []) : [];
            const existingLocalMap = new Map<string, any>();
            for (const li of existingLocalItems) {
              const lid = String(li[idField] || li.id || '');
              if (lid) existingLocalMap.set(lid, li);
            }

            // Upsert only non-pending cloud items into local Dexie
            if (table) {
              const cloudSafeToMirror = items.filter((item: any) => {
                const id = String(item[idField] || item.id);
                return !pendingDeleteIds.has(id) && !pendingUpsertMap.has(id);
              });
              if (cloudSafeToMirror.length > 0) {
                await table.bulkPut(cloudSafeToMirror).catch(() => {});
              }

              // Remove local records that no longer exist in Cloud (and are not pending)
              const cloudIdSet = new Set(items.map((item: any) => String(item[idField] || item.id)));
              const idsToRemove = existingLocalItems
                .filter((li: any) => {
                  const id = String(li[idField] || li.id);
                  return !cloudIdSet.has(id) && !pendingUpsertMap.has(id) && !pendingDeleteIds.has(id);
                })
                .map((li: any) => li[idField] || li.id);

              if (idsToRemove.length > 0) {
                await table.bulkDelete(idsToRemove).catch(() => {});
              }
            }

            // Merge cloud items with any active local pending edits/creations
            const mergedMap = new Map<string, any>();
            for (const item of items) {
              const id = String((item as any)[idField] || (item as any).id);
              if (pendingDeleteIds.has(id)) continue;
              if (pendingUpsertMap.has(id)) {
                const localOrPending = existingLocalMap.get(id) || pendingUpsertMap.get(id);
                mergedMap.set(id, { ...(item as any), ...localOrPending, [idField]: id });
              } else {
                mergedMap.set(id, item);
              }
            }

            // Also include locally created items not yet reflected in cloud snapshot
            for (const [pendingId, pendingPayload] of pendingUpsertMap.entries()) {
              if (!pendingDeleteIds.has(pendingId) && !mergedMap.has(pendingId)) {
                const localItem = existingLocalMap.get(pendingId) || pendingPayload;
                if (localItem) {
                  mergedMap.set(pendingId, { ...localItem, [idField]: pendingId });
                }
              }
            }

            setData(Array.from(mergedMap.values()));
            setLoading(false);
          }).catch(() => {
            setData(items);
            setLoading(false);
          });
        },
        (err) => {
          console.warn(`Firestore onSnapshot notice for [${collectionName}]:`, err);
          setError(err);
          setLoading(false);
        }
      );

      return () => unsubscribe();
    } catch (err: any) {
      console.warn(`Error setting up Firestore listener for [${collectionName}]:`, err);
      setError(err);
      setLoading(false);
    }
  }, [collectionName, JSON.stringify(constraints.map(c => c.type))]);

  return { data, loading, error };
}

/**
 * Custom React Hook for Realtime Single Document Listening
 */
export function useFirestoreDoc<T = any>(collectionName: string, docId?: string | null) {
  const [docData, setDocData] = useState<T | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    if (!docId) {
      setDocData(null);
      setLoading(false);
      return;
    }

    try {
      const docRef = doc(firestoreDb, collectionName, docId);
      const unsubscribe = onSnapshot(
        docRef,
        (snap) => {
          if (snap.exists()) {
            setDocData({ ...(snap.data() as any), id: snap.id });
          } else {
            setDocData(null);
          }
          setLoading(false);
        },
        (err) => {
          console.warn(`Firestore onSnapshot error for [${collectionName}/${docId}]:`, err);
          setError(err);
          setLoading(false);
        }
      );

      return () => unsubscribe();
    } catch (err: any) {
      setError(err);
      setLoading(false);
    }
  }, [collectionName, docId]);

  return { data: docData, loading, error };
}

/**
 * DIRECT FIRESTORE WRITE HELPERS (Queued via Sync Engine for 100% Offline Reliability)
 */

async function addToSyncQueue(entityType: string, entityId: string, action: 'CREATE' | 'UPDATE' | 'DELETE', payload: any) {
  const timestamp = new Date().toISOString();
  const normalizedId = String(entityId);
  try {
    // Coalesce any PENDING or FAILED queue entries for the same entity so stale retries
    // never overwrite newer edits out of order (e.g. old product/WAC snapshots).
    const existingForEntity = await localDb.syncQueue
      .where('entityType')
      .equals(entityType)
      .filter(q => String(q.entityId) === normalizedId && (q.status === 'PENDING' || q.status === 'FAILED'))
      .toArray();

    existingForEntity.sort((a, b) => (a.queueId || 0) - (b.queueId || 0));

    let finalAction: 'CREATE' | 'UPDATE' | 'DELETE' = action;
    let finalPayload = payload;

    if (existingForEntity.length > 0) {
      if (action === 'DELETE') {
        finalPayload = null;
      } else {
        const hadCreate = existingForEntity.some(q => q.action === 'CREATE');
        if (hadCreate && action === 'UPDATE') {
          finalAction = 'CREATE';
        }
        let merged: any = {};
        let hasObjectBase = false;
        for (const prev of existingForEntity) {
          if (prev.action !== 'DELETE' && prev.payload && typeof prev.payload === 'object') {
            merged = { ...merged, ...prev.payload };
            hasObjectBase = true;
          }
        }
        if (payload && typeof payload === 'object') {
          finalPayload = hasObjectBase ? { ...merged, ...payload } : payload;
        }
      }

      const idsToDelete = existingForEntity.map(q => q.queueId!).filter(Boolean);
      if (idsToDelete.length > 0) {
        await localDb.syncQueue.bulkDelete(idsToDelete);
      }
    }

    await localDb.syncQueue.add({
      entityType,
      entityId: normalizedId,
      action: finalAction,
      payload: finalPayload,
      status: 'PENDING',
      retryCount: 0,
      createdAt: timestamp
    });

    // Sub-second sync attempt if online
    if (navigator.onLine) {
      SyncEngine.processQueue().catch(() => {});
    }
  } catch (err) {
    console.warn('Failed to add to sync queue:', err);
  }
}

export async function cloudSetDoc(collectionName: string, docId: string, data: any): Promise<void> {
  const cleanData = JSON.parse(JSON.stringify({
    ...data,
    updatedAt: new Date().toISOString()
  }));

  // 1. Update local Dexie table immediately for zero-latency UI
  try {
    const table = (localDb as any)[collectionName];
    if (table) {
      await table.put(cleanData);
    }
  } catch (e) {
    console.warn(`Local mirror update failed for [${collectionName}]:`, e);
  }

  // 2. Queue for Cloud Sync
  await addToSyncQueue(collectionName, docId, 'UPDATE', cleanData);
}

export async function cloudUpdateDoc(collectionName: string, docId: string, updates: any): Promise<void> {
  const cleanUpdates = JSON.parse(JSON.stringify({
    ...updates,
    updatedAt: new Date().toISOString()
  }));

  // 1. Update local Dexie table immediately
  try {
    const table = (localDb as any)[collectionName];
    if (table) {
      await table.update(docId, cleanUpdates);
    }
  } catch (e) {
    console.warn(`Local mirror update failed for [${collectionName}]:`, e);
  }

  // 2. Queue for Cloud Sync
  // For update, we might need the full doc or just the diff. 
  // SyncEngine.syncItem uses setDoc with merge: true, so sending updates is fine.
  await addToSyncQueue(collectionName, docId, 'UPDATE', cleanUpdates);
}

export async function cloudDeleteDoc(collectionName: string, docId: string): Promise<void> {
  // 1. Delete from local Dexie table immediately
  try {
    const table = (localDb as any)[collectionName];
    if (table) {
      await table.delete(docId);
    }
  } catch (e) {
    console.warn(`Local mirror delete failed for [${collectionName}]:`, e);
  }

  // 2. Queue for Cloud Sync
  await addToSyncQueue(collectionName, docId, 'DELETE', null);
}

export async function cloudAddDoc(collectionName: string, data: any): Promise<string> {
  const docId = `local-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  const cleanData = JSON.parse(JSON.stringify({
    ...data,
    id: docId,
    createdAt: data.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }));

  // 1. Update local Dexie table immediately
  try {
    const table = (localDb as any)[collectionName];
    if (table) {
      await table.put(cleanData);
    }
  } catch (e) {
    console.warn(`Local mirror add failed for [${collectionName}]:`, e);
  }

  // 2. Queue for Cloud Sync
  await addToSyncQueue(collectionName, docId, 'CREATE', cleanData);

  return docId;
}
