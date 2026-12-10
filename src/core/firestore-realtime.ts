import { useState, useEffect, useRef } from 'react';
import {
  collection,
  doc,
  onSnapshot,
  query,
  type QueryConstraint,
} from 'firebase/firestore';
import { db as firestoreDb, auth } from '@/firebase/config';
import { db as localDb } from '@/core/database';
import { SyncEngine } from './sync-engine';
import { useCloudAuthStore } from './services/cloud-auth-service';

export { firestoreDb, auth };

const PRIMARY_KEYS: Record<string, string> = {
  users: 'userId',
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
  supplierReturns: 'returnId',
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
  auditLogs: 'auditId',
};

/**
 * Custom React Hook for Realtime Sub-Second Firestore Collection Listening.
 * Uses a monotonic snapshot generation token so stale async reconciliations are discarded.
 */
export function useFirestoreCollection<T = any>(
  collectionName: string,
  constraints: QueryConstraint[] = [],
  syncToLocal: boolean = true
) {
  const [data, setData] = useState<T[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<Error | null>(null);
  const snapshotGenRef = useRef<number>(0);
  const isCloudReady = useCloudAuthStore((s) =>
    Boolean(s.isCloudConnected && s.firebaseUser && !s.firebaseUser.isAnonymous && s.firebaseUser.emailVerified)
  );

  // Prefill from local Dexie for instant UI rendering
  useEffect(() => {
    let active = true;
    try {
      const table = (localDb as any)[collectionName];
      if (table && typeof table.toArray === 'function') {
        table
          .toArray()
          .then((localItems: T[]) => {
            if (!active) return;
            if (localItems && localItems.length > 0) {
              setData((prev) => (prev.length === 0 ? localItems : prev));
              setLoading(false);
            } else if (!isCloudReady) {
              setLoading(false);
            }
          })
          .catch((err: any) => {
            console.warn(`Local Dexie prefill failed for [${collectionName}]:`, err);
            if (active && !isCloudReady) setLoading(false);
          });
      } else if (!isCloudReady) {
        setLoading(false);
      }
    } catch (err: any) {
      console.warn(`Prefill setup error for [${collectionName}]:`, err);
      if (active && !isCloudReady) setLoading(false);
    }
    return () => {
      active = false;
    };
  }, [collectionName, isCloudReady]);

  const constraintSignature = JSON.stringify(constraints.map((c) => c.type));

  useEffect(() => {
    if (!isCloudReady) {
      return;
    }

    let isMounted = true;
    try {
      const colRef = collection(firestoreDb, collectionName);
      const q = constraints.length > 0 ? query(colRef, ...constraints) : query(colRef);
      const idField = PRIMARY_KEYS[collectionName] || 'id';

      const unsubscribe = onSnapshot(
        q,
        (snapshot) => {
          const currentGen = ++snapshotGenRef.current;
          const items: T[] = [];

          snapshot.forEach((d) => {
            const raw = d.data();
            const recordId = raw[idField] || raw.id || d.id;
            const fullItem = {
              ...(raw as any),
              id: d.id,
              [idField]: recordId,
            };
            items.push(fullItem);
          });

          localDb.syncQueue
            .where('entityType')
            .equals(collectionName)
            .toArray()
            .then(async (queueItems) => {
              if (!isMounted || currentGen !== snapshotGenRef.current) return;

              const activePending = queueItems.filter((p) => p.status !== 'SYNCED');
              const pendingDeleteIds = new Set(
                activePending
                  .filter((p) => p.action === 'DELETE')
                  .map((p) => String(p.entityId))
              );
              const pendingUpsertMap = new Map<string, any>();
              for (const p of activePending) {
                if (p.action !== 'DELETE' && p.entityId) {
                  pendingUpsertMap.set(String(p.entityId), p.payload);
                }
              }

              const table =
                syncToLocal && localDb[collectionName as keyof typeof localDb]
                  ? (localDb as any)[collectionName]
                  : null;

              const existingLocalItems: any[] = table
                ? await table.toArray().catch((err: any) => {
                    console.warn(`Dexie read error for [${collectionName}]:`, err);
                    return [];
                  })
                : [];
              if (!isMounted || currentGen !== snapshotGenRef.current) return;

              const existingLocalMap = new Map<string, any>();
              for (const li of existingLocalItems) {
                const lid = String(li[idField] || li.id || '');
                if (lid) existingLocalMap.set(lid, li);
              }

              if (table) {
                const cloudSafeToMirror = items.filter((item: any) => {
                  const id = String(item[idField] || item.id);
                  return !pendingDeleteIds.has(id) && !pendingUpsertMap.has(id);
                });
                if (cloudSafeToMirror.length > 0) {
                  await table.bulkPut(cloudSafeToMirror).catch((err: any) => {
                    console.warn(`Dexie bulkPut failed for [${collectionName}]:`, err);
                  });
                }

                const cloudIdSet = new Set(
                  items.map((item: any) => String(item[idField] || item.id))
                );
                const idsToRemove = existingLocalItems
                  .filter((li: any) => {
                    const id = String(li[idField] || li.id);
                    return (
                      !cloudIdSet.has(id) &&
                      !pendingUpsertMap.has(id) &&
                      !pendingDeleteIds.has(id)
                    );
                  })
                  .map((li: any) => li[idField] || li.id);

                if (idsToRemove.length > 0) {
                  await table.bulkDelete(idsToRemove).catch((err: any) => {
                    console.warn(`Dexie bulkDelete failed for [${collectionName}]:`, err);
                  });
                }
              }

              if (!isMounted || currentGen !== snapshotGenRef.current) return;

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

              for (const [pendingId, pendingPayload] of pendingUpsertMap.entries()) {
                if (!pendingDeleteIds.has(pendingId) && !mergedMap.has(pendingId)) {
                  const localItem = existingLocalMap.get(pendingId) || pendingPayload;
                  if (localItem) {
                    mergedMap.set(pendingId, { ...localItem, [idField]: pendingId });
                  }
                }
              }

              setData(Array.from(mergedMap.values()));
              setError(null);
              setLoading(false);
            })
            .catch((err) => {
              if (!isMounted || currentGen !== snapshotGenRef.current) return;
              console.warn(`Snapshot queue reconcile warning for [${collectionName}]:`, err);
              setData(items);
              setError(err instanceof Error ? err : new Error(String(err)));
              setLoading(false);
            });
        },
        (err) => {
          if (!isMounted) return;
          console.warn(`Firestore onSnapshot notice for [${collectionName}]:`, err);
          setError(err);
          setLoading(false);
        }
      );

      return () => {
        isMounted = false;
        unsubscribe();
      };
    } catch (err: any) {
      console.warn(`Error setting up Firestore listener for [${collectionName}]:`, err);
      setError(err);
      setLoading(false);
    }
  }, [collectionName, constraintSignature, syncToLocal, isCloudReady]);

  return { data, loading, error };
}

/**
 * Custom React Hook for Realtime Single Document Listening
 */
export function useFirestoreDoc<T = any>(collectionName: string, docId?: string | null) {
  const [docData, setDocData] = useState<T | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<Error | null>(null);
  const isCloudReady = useCloudAuthStore((s) =>
    Boolean(s.isCloudConnected && s.firebaseUser && !s.firebaseUser.isAnonymous && s.firebaseUser.emailVerified)
  );

  useEffect(() => {
    if (!docId || !isCloudReady) {
      if (!docId) setDocData(null);
      setLoading(false);
      return;
    }

    let isMounted = true;
    try {
      const docRef = doc(firestoreDb, collectionName, docId);
      const unsubscribe = onSnapshot(
        docRef,
        (snap) => {
          if (!isMounted) return;
          if (snap.exists()) {
            setDocData({ ...(snap.data() as any), id: snap.id });
          } else {
            setDocData(null);
          }
          setError(null);
          setLoading(false);
        },
        (err) => {
          if (!isMounted) return;
          console.warn(`Firestore onSnapshot error for [${collectionName}/${docId}]:`, err);
          setError(err);
          setLoading(false);
        }
      );

      return () => {
        isMounted = false;
        unsubscribe();
      };
    } catch (err: any) {
      setError(err);
      setLoading(false);
    }
  }, [collectionName, docId, isCloudReady]);

  return { data: docData, loading, error };
}

async function addToSyncQueue(
  entityType: string,
  entityId: string,
  action: 'CREATE' | 'UPDATE' | 'DELETE',
  payload: any,
  baseUpdatedAt?: string,
  options?: CloudSyncOptions
) {
  const timestamp = new Date().toISOString();
  const normalizedId = String(entityId);
  try {
    const existingForEntity = await localDb.syncQueue
      .where('entityType')
      .equals(entityType)
      .filter(
        (q) =>
          String(q.entityId) === normalizedId &&
          (q.status === 'PENDING' || q.status === 'FAILED')
      )
      .toArray();

    existingForEntity.sort((a, b) => (a.queueId || 0) - (b.queueId || 0));

    let finalAction: 'CREATE' | 'UPDATE' | 'DELETE' = action;
    let finalPayload = payload;
    let earliestBaseUpdatedAt = baseUpdatedAt;
    // Batch atomik (Batch 2 Grup A): item hasil merge tetap membawa batchId
    // yang sudah ada (agar tidak tercabut dari batch penjualannya). Bila
    // belum ada batchId, pakai batchId dari panggilan ini.
    let finalBatchId = options?.batchId;
    let finalIdempotencyKey = options?.idempotencyKey;

    if (existingForEntity.length > 0) {
      for (const prev of existingForEntity) {
        if (prev.baseUpdatedAt && (!earliestBaseUpdatedAt || prev.baseUpdatedAt < earliestBaseUpdatedAt)) {
          earliestBaseUpdatedAt = prev.baseUpdatedAt;
        }
        // Pertahankan keanggotaan batch & kunci idempotensi item lama.
        if (prev.batchId && !finalBatchId) finalBatchId = prev.batchId;
        if (prev.idempotencyKey && !finalIdempotencyKey) finalIdempotencyKey = prev.idempotencyKey;
      }

      if (action === 'DELETE') {
        finalPayload = null;
      } else {
        const hadCreate = existingForEntity.some((q) => q.action === 'CREATE');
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

      const idsToDelete = existingForEntity.map((q) => q.queueId!).filter(Boolean);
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
      baseUpdatedAt: earliestBaseUpdatedAt,
      createdAt: timestamp,
      ...(finalBatchId ? { batchId: finalBatchId } : {}),
      ...(finalIdempotencyKey ? { idempotencyKey: finalIdempotencyKey } : {}),
    });

    if (navigator.onLine) {
      SyncEngine.processQueue().catch((err) => {
        console.warn(`Background SyncEngine.processQueue error for [${entityType}/${normalizedId}]:`, err);
      });
    }
  } catch (err) {
    console.warn('Failed to add to sync queue:', err);
    throw err;
  }
}

/**
 * NEVER sync secrets to Firestore. PIN hash lokal hanya untuk login di
 * perangkat ini; dokumen `users` di cloud tidak memerlukannya dan tidak
 * boleh membocorkannya ke siapa pun yang bisa membaca koleksi users.
 * Fungsi ini dipakai untuk payload antrean sync SAJA — data lokal di Dexie
 * tetap menyimpan pinHash agar login PIN tetap berfungsi offline.
 *
 * Opsi sync cloud (Batch 2 Grup A).
 * - batchId: kelompok atomik writeBatch; semua antrean satu penjualan
 *   memakai batchId yang sama (= idempotencyKey penjualan).
 * - idempotencyKey: kunci idempotensi record yang diantrekan.
 */
export function stripSensitiveUserFields(collectionName: string, data: any): any {
  if (collectionName !== 'users' || !data || typeof data !== 'object') return data;
  if (Array.isArray(data)) return data;
  const { pinHash: _pinHash, password: _password, ...rest } = data as Record<string, unknown>;
  void _pinHash;
  void _password;
  return rest;
}

export interface CloudSyncOptions {
  batchId?: string;
  idempotencyKey?: string;
}

export async function cloudSetDoc(
  collectionName: string,
  docId: string,
  data: any,
  options?: CloudSyncOptions
): Promise<void> {
  let prevUpdatedAt: string | undefined;
  let existedLocally = false;
  const table = (localDb as any)[collectionName];
  if (table) {
    try {
      const existing = await table.get(docId);
      if (existing) {
        existedLocally = true;
        if (typeof existing.updatedAt === 'string') {
          prevUpdatedAt = existing.updatedAt;
        }
      }
    } catch {
      // ignore read miss
    }
  }

  const cleanData = JSON.parse(
    JSON.stringify({
      ...data,
      updatedAt: new Date().toISOString(),
    })
  );

  if (table) {
    await table.put(cleanData);
  }

  // Payload antrean cloud: pinHash (dan rahasia lain) dicopot untuk users.
  const queuePayload = stripSensitiveUserFields(collectionName, cleanData);
  const syncAction = table && !existedLocally ? 'CREATE' : 'UPDATE';
  await addToSyncQueue(collectionName, docId, syncAction, queuePayload, prevUpdatedAt, options);
}

export async function cloudUpdateDoc(
  collectionName: string,
  docId: string,
  updates: any,
  options?: CloudSyncOptions
): Promise<void> {
  let prevUpdatedAt: string | undefined;
  const table = (localDb as any)[collectionName];
  if (table) {
    try {
      const existing = await table.get(docId);
      if (existing && typeof existing.updatedAt === 'string') {
        prevUpdatedAt = existing.updatedAt;
      }
    } catch {
      // ignore read miss
    }
  }

  const cleanUpdates = JSON.parse(
    JSON.stringify({
      ...updates,
      updatedAt: new Date().toISOString(),
    })
  );

  if (table) {
    await table.update(docId, cleanUpdates);
  }

  await addToSyncQueue(collectionName, docId, 'UPDATE', stripSensitiveUserFields(collectionName, cleanUpdates), prevUpdatedAt, options);
}

export async function cloudDeleteDoc(collectionName: string, docId: string): Promise<void> {
  const table = (localDb as any)[collectionName];
  if (table) {
    await table.delete(docId);
  }

  await addToSyncQueue(collectionName, docId, 'DELETE', null);
}

export async function cloudAddDoc(collectionName: string, data: any): Promise<string> {
  const docId = `local-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  const cleanData = JSON.parse(
    JSON.stringify({
      ...data,
      id: docId,
      createdAt: data.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
  );

  const table = (localDb as any)[collectionName];
  if (table) {
    await table.put(cleanData);
  }

  await addToSyncQueue(collectionName, docId, 'CREATE', stripSensitiveUserFields(collectionName, cleanData));

  return docId;
}
