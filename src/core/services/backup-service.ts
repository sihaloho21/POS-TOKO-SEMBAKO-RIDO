import { db } from '../database';
import { zipSync, strToU8, unzipSync, strFromU8 } from 'fflate';
import { AuditEngine } from '../audit-engine';
import { SyncEngine } from '../sync-engine';
import { assertOwnerSession } from '../utils/security-guard';
import { getLocalDateString } from '../utils/date-helper';

const BACKUP_TABLES: { name: string; idField: string }[] = [
  { name: 'users', idField: 'userId' },
  { name: 'products', idField: 'productId' },
  { name: 'productCosts', idField: 'productId' },
  { name: 'bundles', idField: 'bundleId' },
  { name: 'customers', idField: 'customerId' },
  { name: 'suppliers', idField: 'supplierId' },
  { name: 'transactions', idField: 'transactionId' },
  { name: 'receivables', idField: 'receivableId' },
  { name: 'receivablePayments', idField: 'paymentId' },
  { name: 'purchases', idField: 'purchaseId' },
  { name: 'supplierReturns', idField: 'returnId' },
  { name: 'financeEvents', idField: 'financeEventId' },
  { name: 'stockMovements', idField: 'stockMovementId' },
  { name: 'auditLogs', idField: 'auditId' },
  { name: 'conflicts', idField: 'conflictId' },
  { name: 'notifications', idField: 'notificationId' },
  { name: 'shifts', idField: 'shiftId' },
  { name: 'stockOpnames', idField: 'opnameId' },
  { name: 'digitalServices', idField: 'serviceId' },
  { name: 'loyaltyEvents', idField: 'loyaltyEventId' },
  { name: 'settings', idField: 'id' },
  { name: 'paymentMethods', idField: 'id' },
  { name: 'payLaterBills', idField: 'billId' },
  { name: 'payLaterInstallments', idField: 'installmentId' },
  { name: 'payrolls', idField: 'id' },
  { name: 'bonusCategories', idField: 'id' },
  { name: 'prepOrders', idField: 'orderId' },
  { name: 'consignmentItems', idField: 'id' },
  { name: 'consignmentArrivals', idField: 'id' },
  { name: 'consignmentSettlements', idField: 'id' },
];

export class BackupService {
  private static async buildBackupPayload(): Promise<Record<string, any>> {
    const tablesData: Record<string, any[]> = {};
    const counts: Record<string, number> = {};

    for (const { name } of BACKUP_TABLES) {
      const table = (db as any)[name];
      if (!table) continue;
      const rows = await table.toArray();
      tablesData[name] = rows;
      counts[name] = rows.length;
    }

    return {
      __meta: {
        schemaVersion: 14,
        app: 'POS-TOKO-SEMBAKO-RIDO',
        exportedAt: new Date().toISOString(),
        counts,
      },
      ...tablesData,
    };
  }

  static async createBackup(): Promise<void> {
    const backupData = await this.buildBackupPayload();
    const jsonString = JSON.stringify(backupData);
    const data = strToU8(jsonString);
    const zipped = zipSync({
      'toko_sembako_riama_backup.json': data,
    });

    const blob = new Blob([zipped], { type: 'application/zip' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `backup_toko_sembako_riama_${getLocalDateString()}.zip`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  static async inspectBackupFile(file: File): Promise<{
    exportedAt?: string;
    schemaVersion?: number;
    tableCounts: Record<string, number>;
    totalRows: number;
  }> {
    const buffer = new Uint8Array(await file.arrayBuffer());
    const unzipped = unzipSync(buffer);
    const jsonFile =
      unzipped['toko_sembako_riama_backup.json'] || unzipped['harapan_jaya_backup.json'];

    if (!jsonFile) {
      throw new Error('File backup tidak valid: data JSON tidak ditemukan di dalam ZIP.');
    }

    const parsed = JSON.parse(strFromU8(jsonFile));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Struktur JSON backup rusak.');
    }

    const tableCounts: Record<string, number> = {};
    let totalRows = 0;
    for (const { name } of BACKUP_TABLES) {
      const rows = parsed[name];
      if (rows !== undefined) {
        if (!Array.isArray(rows)) {
          throw new Error(`Format tabel '${name}' di dalam backup tidak valid (bukan array).`);
        }
        tableCounts[name] = rows.length;
        totalRows += rows.length;
      }
    }

    if (totalRows === 0 && Object.keys(tableCounts).length === 0) {
      throw new Error('File backup tidak berisi tabel database yang dikenali.');
    }

    return {
      exportedAt: parsed.__meta?.exportedAt,
      schemaVersion: parsed.__meta?.schemaVersion,
      tableCounts,
      totalRows,
    };
  }

  static async restoreBackup(file: File): Promise<{ restoredRows: number }> {
    const actor = await assertOwnerSession(undefined, 'Hanya Owner yang berhak melakukan restore backup.');

    const buffer = new Uint8Array(await file.arrayBuffer());
    const unzipped = unzipSync(buffer);
    const jsonFile =
      unzipped['toko_sembako_riama_backup.json'] || unzipped['harapan_jaya_backup.json'];

    if (!jsonFile) {
      throw new Error('File backup tidak valid: data JSON tidak ditemukan di dalam ZIP.');
    }

    const data = JSON.parse(strFromU8(jsonFile));
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Struktur JSON backup tidak valid.');
    }

    // Validate all tables before mutating database
    const validTableEntries: { name: string; idField: string; rows: any[] }[] = [];
    let totalRows = 0;
    for (const { name, idField } of BACKUP_TABLES) {
      const rows = data[name];
      if (rows === undefined) continue;
      if (!Array.isArray(rows)) {
        throw new Error(`Data tabel '${name}' di file backup rusak.`);
      }
      validTableEntries.push({ name, idField, rows });
      totalRows += rows.length;
    }

    if (validTableEntries.length === 0) {
      throw new Error('Tidak ada tabel yang valid di dalam file backup.');
    }

    // Auto-create pre-restore safety backup download first
    await this.createBackup();

    // Pause background sync during atomic restore
    SyncEngine.stop();

    const dexieTables = [
      ...validTableEntries.map((t) => (db as any)[t.name]).filter(Boolean),
      db.syncQueue,
    ];

    try {
      const timestamp = new Date().toISOString();
      await db.transaction('rw', dexieTables, async () => {
        await db.syncQueue.clear();

        for (const { name, idField, rows } of validTableEntries) {
          const table = (db as any)[name];
          if (!table) continue;
          await table.clear();
          if (rows.length > 0) {
            await table.bulkPut(rows);
          }

          // Queue restored records (except local users/device state if empty) so realtime sync preserves them instead of pruning
          if (name !== 'users') {
            const queueEntries = rows
              .map((row: any) => {
                const entityId = row[idField] || row.id;
                if (!entityId) return null;
                return {
                  entityType: name,
                  entityId: String(entityId),
                  action: 'UPDATE' as const,
                  payload: row,
                  status: 'PENDING' as const,
                  retryCount: 0,
                  createdAt: timestamp,
                };
              })
              .filter(Boolean);
            if (queueEntries.length > 0) {
              await db.syncQueue.bulkAdd(queueEntries as any[]);
            }
          }
        }
      });

      await AuditEngine.log({
        userId: actor.userId,
        role: actor.role,
        deviceId: 'local',
        action: 'RESTORE_BACKUP',
        module: 'SYSTEM',
        after: {
          fileName: file.name,
          totalRows,
          exportedAt: data.__meta?.exportedAt || null,
        },
      });

      return { restoredRows: totalRows };
    } finally {
      SyncEngine.start();
    }
  }

  /**
   * Saves a real daily snapshot JSON inside IndexedDB `settings` table ('auto_backup_snapshot')
   * without annoying unexpected browser download popups.
   */
  static async scheduleAutoBackup() {
    if (typeof window === 'undefined') return;
    const lastBackup = localStorage.getItem('last_auto_backup');
    const today = getLocalDateString();

    if (lastBackup !== today) {
      const payload = await this.buildBackupPayload();
      await db.settings.put({
        id: 'auto_backup_snapshot',
        date: today,
        createdAt: new Date().toISOString(),
        totalRows: Object.values(payload.__meta?.counts || {}).reduce(
          (a: number, b: any) => a + Number(b || 0),
          0
        ),
        snapshotJson: JSON.stringify(payload),
      });
      localStorage.setItem('last_auto_backup', today);
    }
  }
}
