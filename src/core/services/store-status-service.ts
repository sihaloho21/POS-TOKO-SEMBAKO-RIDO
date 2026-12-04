import { db } from '../database';
import type { StoreStatusConfig, StoreStatus, Transaction, BusinessConflict } from '../types';
import { AuditEngine } from '../audit-engine';
import { cloudSetDoc } from '../firestore-realtime';
import { assertOwnerSession } from '../utils/security-guard';
import { v4 as uuidv4 } from 'uuid';

const STORE_STATUS_KEY = 'store_status';
const DEFAULT_DISCREPANCY_THRESHOLD = 25000;

export class StoreStatusService {
  static async getStoreStatus(): Promise<StoreStatusConfig> {
    try {
      const config = await db.settings.get(STORE_STATUS_KEY);
      if (config) {
        return {
          id: STORE_STATUS_KEY,
          status: config.status || 'BUKA',
          updatedAt: config.updatedAt || new Date().toISOString(),
          updatedBy: config.updatedBy || 'SYSTEM',
          openedAt: config.openedAt,
          closedAt: config.closedAt,
          closedReason: config.closedReason,
          discrepancyApprovalThreshold: config.discrepancyApprovalThreshold ?? DEFAULT_DISCREPANCY_THRESHOLD
        };
      }
    } catch {
      // Fallback
    }

    return {
      id: STORE_STATUS_KEY,
      status: 'BUKA',
      updatedAt: new Date().toISOString(),
      updatedBy: 'SYSTEM',
      openedAt: new Date().toISOString(),
      discrepancyApprovalThreshold: DEFAULT_DISCREPANCY_THRESHOLD
    };
  }

  static async ensureInitialized(): Promise<void> {
    return;
  }

  static async isStoreOpen(): Promise<boolean> {
    const config = await this.getStoreStatus();
    return config.status === 'BUKA';
  }

  static async setStoreStatus(
    status: StoreStatus,
    userId: string,
    closedReason?: string
  ): Promise<StoreStatusConfig> {
    const actor = await assertOwnerSession(
      userId,
      'Hanya OWNER terverifikasi yang dapat mengubah status BUKA/TUTUP toko.'
    );

    const current = await this.getStoreStatus();
    const timestamp = new Date().toISOString();
    const deviceId =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem('harapan_jaya_device_id') || 'device-local'
        : 'device-local';

    const updatedConfig: StoreStatusConfig = {
      ...current,
      id: STORE_STATUS_KEY,
      status,
      updatedAt: timestamp,
      updatedBy: actor.userId,
      closedReason: status === 'TUTUP' ? (closedReason || current.closedReason || 'Tutup Operasional') : undefined,
      openedAt: status === 'BUKA' ? timestamp : current.openedAt,
      closedAt: status === 'TUTUP' ? timestamp : current.closedAt,
    };

    await cloudSetDoc('settings', STORE_STATUS_KEY, updatedConfig);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: status === 'BUKA' ? 'STORE_OPENED' : 'STORE_CLOSED',
      module: 'STORE_STATUS',
      referenceId: STORE_STATUS_KEY,
      before: { status: current.status },
      after: { status, reason: closedReason, timestamp }
    });

    return updatedConfig;
  }

  static async setDiscrepancyThreshold(threshold: number, userId: string): Promise<void> {
    const actor = await assertOwnerSession(
      userId,
      'Hanya OWNER terverifikasi yang dapat mengubah batas toleransi selisih shift.'
    );
    if (!Number.isFinite(threshold) || threshold < 0) {
      throw new Error('Batas selisih harus berupa angka non-negatif.');
    }

    const current = await this.getStoreStatus();
    const timestamp = new Date().toISOString();
    const cleanThreshold = Math.round(threshold);
    const updated = {
      ...current,
      discrepancyApprovalThreshold: cleanThreshold,
      updatedAt: timestamp,
      updatedBy: actor.userId
    };
    await cloudSetDoc('settings', STORE_STATUS_KEY, updated);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId:
        typeof localStorage !== 'undefined'
          ? localStorage.getItem('harapan_jaya_device_id') || 'device-local'
          : 'device-local',
      action: 'UPDATE_DISCREPANCY_THRESHOLD',
      module: 'STORE_STATUS',
      referenceId: STORE_STATUS_KEY,
      before: { threshold: current.discrepancyApprovalThreshold },
      after: { threshold: cleanThreshold }
    });
  }

  static async getDiscrepancyThreshold(): Promise<number> {
    const current = await this.getStoreStatus();
    return current.discrepancyApprovalThreshold ?? DEFAULT_DISCREPANCY_THRESHOLD;
  }

  /**
   * Evaluates if an offline transaction was genuinely created within a closed store window
   * and records a STORE_STATUS_CONFLICT if not already flagged.
   */
  static async evaluateTransactionForConflict(tx: Transaction): Promise<BusinessConflict | null> {
    const storeConfig = await this.getStoreStatus();

    const txTime = new Date(tx.clientTimestamp).getTime();
    if (!Number.isFinite(txTime)) return null;

    const storeClosedTime = storeConfig.closedAt ? new Date(storeConfig.closedAt).getTime() : 0;
    const storeOpenedTime = storeConfig.openedAt ? new Date(storeConfig.openedAt).getTime() : 0;

    // A transaction was created while the store was CLOSED only if:
    // 1. Store has a recorded closedAt time, txTime >= closedAt, AND either store is still currently TUTUP (openedAt < closedAt)
    //    or txTime <= openedAt (when closedAt <= openedAt, meaning closed before it re-opened).
    const currentlyClosedWindow =
      storeConfig.status === 'TUTUP' &&
      storeClosedTime > 0 &&
      txTime >= storeClosedTime;

    const historicalClosedWindow =
      storeClosedTime > 0 &&
      storeOpenedTime >= storeClosedTime &&
      txTime >= storeClosedTime &&
      txTime <= storeOpenedTime;

    const wasCreatedDuringClosed = currentlyClosedWindow || historicalClosedWindow;

    if (wasCreatedDuringClosed) {
      // Check if an active PENDING conflict already exists for this transaction
      const existing = await db.conflicts
        .where('entityId')
        .equals(tx.transactionId)
        .filter((c) => c.status === 'PENDING')
        .first();

      if (existing) {
        return null;
      }

      const conflictId = uuidv4();
      const conflict: BusinessConflict = {
        conflictId,
        type: 'STORE_STATUS_CONFLICT',
        entityType: 'TRANSACTION',
        entityId: tx.transactionId,
        deviceId: tx.deviceId,
        userId: tx.cashierId,
        timestamp: tx.clientTimestamp,
        details: {
          receiptNumber: tx.receiptNumber,
          total: tx.total,
          itemCount: tx.items.length,
          paymentMethod: tx.paymentMethodId,
          storeStatusAtSync: storeConfig.status,
          closedAt: storeConfig.closedAt,
          closedReason: storeConfig.closedReason || 'Toko Tutup',
          message: 'Transaksi offline dibuat saat status toko sedang TUTUP. Membutuhkan persetujuan Owner untuk rekonsiliasi.'
        },
        status: 'PENDING'
      };

      await db.transaction('rw', [db.conflicts, db.notifications, db.syncQueue], async () => {
        await cloudSetDoc('conflicts', conflictId, conflict);

        const notificationId = uuidv4();
        await cloudSetDoc('notifications', notificationId, {
          notificationId,
          severity: 'URGENT',
          referenceId: conflictId,
          message: `Konflik Toko Tutup: Transaksi offline ${tx.receiptNumber} dibuat saat toko TUTUP.`,
          isRead: false,
          createdAt: new Date().toISOString()
        });
      });

      return conflict;
    }

    return null;
  }
}
