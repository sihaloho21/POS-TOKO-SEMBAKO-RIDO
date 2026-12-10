import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import { cloudSetDoc, cloudUpdateDoc, cloudDeleteDoc } from '../firestore-realtime';
import type {
  ConsignmentItem,
  ConsignmentArrival,
  ConsignmentSettlement,
  MoneyStorageId,
  FinanceEvent
} from '../types';
import { FinanceService } from './finance-service';
import { AuditEngine } from '../audit-engine';
import { assertOwnerSession } from '../utils/security-guard';

export class ConsignmentService {
  static async getItems(): Promise<ConsignmentItem[]> {
    return db.consignmentItems.toArray();
  }

  static async addItem(params: {
    name: string;
    supplierId: string;
    costPrice: number;
    salePrice: number;
    initialStock?: number;
    barcode?: string;
    description?: string;
    userId: string;
    deviceId: string;
    role?: string;
  }): Promise<ConsignmentItem> {
    const actor = await assertOwnerSession(
      params.userId,
      'Akses Ditolak: Hanya Owner yang dapat menambah barang titipan.'
    );

    const trimmedName = params.name ? params.name.trim() : '';
    if (!trimmedName) {
      throw new Error('Nama barang titipan tidak boleh kosong.');
    }
    if (!params.supplierId?.trim()) {
      throw new Error('Pilih supplier/sales barang titipan.');
    }
    const supplier = await db.suppliers.get(params.supplierId);
    if (!supplier) {
      throw new Error('Supplier yang dipilih tidak ditemukan.');
    }

    const costPrice = Number(params.costPrice);
    const salePrice = Number(params.salePrice);
    const initialStock = Number(params.initialStock ?? 0);

    if (!Number.isFinite(costPrice) || costPrice < 0) {
      throw new Error('Harga modal tidak valid (minimal Rp 0).');
    }
    if (!Number.isFinite(salePrice) || salePrice <= 0) {
      throw new Error('Harga ecer/jual tidak valid (harus lebih dari Rp 0).');
    }
    if (costPrice > salePrice) {
      throw new Error('Harga modal tidak boleh melebihi harga jual toko.');
    }
    if (!Number.isFinite(initialStock) || initialStock < 0) {
      throw new Error('Stok awal tidak boleh negatif.');
    }

    const cleanBarcode = params.barcode ? params.barcode.trim() : undefined;
    if (cleanBarcode) {
      const dupBarcode = await db.consignmentItems
        .filter(c => c.status === 'ACTIVE' && (c.barcode || '').trim().toUpperCase() === cleanBarcode.toUpperCase())
        .first();
      if (dupBarcode) {
        throw new Error(`Barcode "${cleanBarcode}" sudah digunakan oleh barang titipan "${dupBarcode.name}".`);
      }
    }

    const now = new Date().toISOString();

    const item: ConsignmentItem = {
      id: uuidv4(),
      name: trimmedName,
      supplierId: params.supplierId,
      costPrice,
      // Batch 3 Grup B: bekukan harga modal saat item dibuat — inilah yang
      // dipakai settlement, bukan costPrice yang bisa berubah belakangan.
      costPriceSnapshot: costPrice,
      salePrice,
      currentStock: initialStock,
      totalSold: 0,
      status: 'ACTIVE',
      barcode: cleanBarcode,
      description: params.description ? params.description.trim() : undefined,
      createdAt: now,
      updatedAt: now
    };

    await cloudSetDoc('consignmentItems', item.id, item);
    
    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'CREATE_CONSIGNMENT_ITEM',
      module: 'CONSIGNMENT',
      referenceId: item.id,
      after: item
    });

    return item;
  }

  static async recordArrival(params: {
    itemId: string;
    qty: number;
    notes?: string;
    userId: string;
    deviceId: string;
    role?: string;
  }): Promise<ConsignmentArrival> {
    const actor = await assertOwnerSession(
      params.userId,
      'Akses Ditolak: Hanya Owner yang dapat mencatat stok datang titipan.'
    );

    const item = await db.consignmentItems.get(params.itemId);
    if (!item) throw new Error('Barang titipan tidak ditemukan.');
    if (item.status === 'INACTIVE') {
      throw new Error(`Barang titipan "${item.name}" berstatus NONAKTIF. Aktifkan terlebih dahulu sebelum menambah stok.`);
    }

    const qty = Number(params.qty);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new Error('Jumlah stok masuk harus lebih besar dari 0.');
    }

    const now = new Date().toISOString();
    const arrival: ConsignmentArrival = {
      id: uuidv4(),
      itemId: params.itemId,
      qty,
      notes: params.notes ? params.notes.trim() : undefined,
      userId: actor.userId,
      timestamp: now
    };

    const updatedItem: ConsignmentItem = {
      ...item,
      currentStock: Number((item.currentStock + qty).toFixed(4)),
      // Batch 3 Grup B: item lama tanpa snapshot memakai costPrice saat ini
      // sekali sebagai snapshot awal. Item yang sudah punya snapshot tidak
      // diubah di sini — harga modal sudah beku sejak barang pertama datang.
      ...(item.costPriceSnapshot === undefined
        ? { costPriceSnapshot: item.costPrice }
        : {}),
      updatedAt: now
    };

    await cloudSetDoc('consignmentArrivals', arrival.id, arrival);
    await cloudUpdateDoc('consignmentItems', params.itemId, updatedItem);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'RECORD_CONSIGNMENT_ARRIVAL',
      module: 'CONSIGNMENT',
      referenceId: arrival.id,
      after: arrival
    });

    return arrival;
  }

  static async processSettlement(params: {
    itemId: string;
    remainingStock: number;
    newStock: number;
    keepRemaining?: boolean;
    storageId?: MoneyStorageId;
    notes?: string;
    userId: string;
    deviceId: string;
    role?: string;
  }): Promise<ConsignmentSettlement> {
    const actor = await assertOwnerSession(
      params.userId,
      'Akses Ditolak: Hanya Owner yang dapat memproses setoran konsinyasi.'
    );

    const item = await db.consignmentItems.get(params.itemId);
    if (!item) throw new Error('Barang titipan tidak ditemukan.');

    const remainingStock = Number(params.remainingStock ?? 0);
    const newStock = Number(params.newStock ?? 0);
    if (!Number.isFinite(remainingStock) || remainingStock < 0) {
      throw new Error('Sisa stok tidak boleh negatif atau tidak valid.');
    }
    if (!Number.isFinite(newStock) || newStock < 0) {
      throw new Error('Stok baru tidak boleh negatif atau tidak valid.');
    }
    if (item.status === 'INACTIVE' && newStock > 0) {
      throw new Error(`Barang "${item.name}" berstatus NONAKTIF. Tidak dapat menambahkan stok baru.`);
    }

    // Satu transaksi Dexie atomik: hitung ulang dari data segar + cek saldo +
    // kas keluar + record setoran + update stok item. Validasi di atas hanya
    // early-fail; semua keputusan yang memengaruhi tulis diulang DI DALAM
    // transaksi. FinanceService.recordLedgerEntry TIDAK dipanggil di sini
    // karena membuka db.transaction + AuditEngine.log sendiri. Audit dicatat
    // setelah commit.
    const selectedStorage: MoneyStorageId = params.storageId || 'WARUNG';
    FinanceService.assertValidStorage(selectedStorage);
    let settlement: ConsignmentSettlement | undefined;
    let snapshotBackfilled = false;

    await db.transaction(
      'rw',
      [db.consignmentSettlements, db.consignmentItems, db.financeEvents, db.syncQueue],
      async () => {
        const freshItem = await db.consignmentItems.get(params.itemId);
        if (!freshItem) throw new Error('Barang titipan tidak ditemukan.');
        if (freshItem.status === 'INACTIVE' && newStock > 0) {
          throw new Error(`Barang "${freshItem.name}" berstatus NONAKTIF. Tidak dapat menambahkan stok baru.`);
        }

        const previousStock = freshItem.currentStock;
        if (remainingStock > previousStock) {
          throw new Error(`Sisa stok (${remainingStock}) tidak boleh melebihi stok aktif saat ini (${previousStock}).`);
        }

        // Combine POS-tracked sales not yet settled + physical rack delta
        const priorSettlements = await db.consignmentSettlements.where('itemId').equals(params.itemId).toArray();
        const alreadySettledSold = priorSettlements.reduce((sum, s) => sum + (s.soldQty || 0), 0);
        const unsettledPosSold = Math.max(0, (freshItem.totalSold || 0) - alreadySettledSold);
        const rackDelta = Math.max(0, previousStock - remainingStock);
        const soldQty = Number((unsettledPosSold + rackDelta).toFixed(4));

        // Batch 3 Grup B: settlement memakai harga modal BEKU (snapshot),
        // BUKAN costPrice saat ini. Item lama tanpa snapshot memakai costPrice
        // saat ini sekali sebagai snapshot awal; settlement yang sudah selesai
        // tidak pernah dihitung ulang.
        const effectiveCostPrice = freshItem.costPriceSnapshot ?? freshItem.costPrice;
        if (freshItem.costPriceSnapshot === undefined) {
          snapshotBackfilled = true;
        }
        const totalPayment = Math.round(soldQty * effectiveCostPrice);
        const totalProfit = Math.round(soldQty * (freshItem.salePrice - effectiveCostPrice));

        if (totalPayment < 0) {
          throw new Error('Perhitungan pembayaran tidak valid.');
        }

        if (totalPayment > 0) {
          const balances = await FinanceService.getLedgerBalances();
          const available = balances[selectedStorage] || 0;
          if (available < totalPayment) {
            throw new Error(
              `Saldo ${selectedStorage.replace('_', ' ')} (Rp ${available.toLocaleString('id-ID')}) tidak mencukupi untuk setoran Rp ${totalPayment.toLocaleString('id-ID')}.`
            );
          }
        }

        const keepRemaining = params.keepRemaining !== false;
        const nextStock = Number(((keepRemaining ? remainingStock : 0) + newStock).toFixed(4));
        const now = new Date().toISOString();

        let financeEventId = '';
        if (totalPayment > 0) {
          const storageLabelMap: Record<MoneyStorageId, string> = {
            WARUNG: 'Kas Warung',
            IKAN: 'Kas Ikan',
            BUAH: 'Kas Buah',
            UANG_DIGITAL: 'Kas Digital'
          };
          const storageLabel = storageLabelMap[selectedStorage] || selectedStorage;

          // Kas keluar (inline, meniru FinanceService.recordLedgerEntry).
          const event: FinanceEvent = {
            financeEventId: uuidv4(),
            amount: totalPayment,
            storageId: selectedStorage,
            direction: 'OUT',
            referenceId: params.itemId,
            referenceType: 'PURCHASE',
            description: `Setoran Barang Titipan: ${freshItem.name} (${soldQty} terjual @ Rp${effectiveCostPrice.toLocaleString('id-ID')}) [${storageLabel}]`,
            userId: actor.userId,
            deviceId: params.deviceId,
            timestamp: now
          };
          await cloudSetDoc('financeEvents', event.financeEventId, event);
          financeEventId = event.financeEventId;
        }

        settlement = {
          id: uuidv4(),
          itemId: params.itemId,
          previousStock,
          addedStock: newStock,
          remainingStock,
          soldQty,
          totalPayment,
          totalProfit,
          costPriceSnapshot: effectiveCostPrice,
          financeEventId,
          storageId: selectedStorage,
          keepRemaining,
          notes: params.notes ? params.notes.trim() : undefined,
          userId: actor.userId,
          timestamp: now
        };

        const updatedItem: ConsignmentItem = {
          ...freshItem,
          currentStock: nextStock,
          totalSold: Number(((freshItem.totalSold || 0) + rackDelta).toFixed(4)),
          // Backfill satu kali untuk item lama tanpa snapshot.
          ...(freshItem.costPriceSnapshot === undefined
            ? { costPriceSnapshot: effectiveCostPrice }
            : {}),
          lastSettlementAt: now,
          updatedAt: now
        };

        await cloudSetDoc('consignmentSettlements', settlement.id, settlement);
        await cloudUpdateDoc('consignmentItems', params.itemId, updatedItem);
      }
    );

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'PROCESS_CONSIGNMENT_SETTLEMENT',
      module: 'CONSIGNMENT',
      referenceId: settlement!.id,
      after: settlement,
      reason: snapshotBackfilled
        ? 'Snapshot harga modal awal dibentuk sekali dari costPrice saat ini (item lama tanpa snapshot); settlement memakai snapshot beku tersebut.'
        : 'Settlement memakai harga modal beku (costPriceSnapshot), bukan costPrice saat ini.'
    });

    return settlement!;
  }

  static async updateItem(params: {
    id: string;
    name: string;
    supplierId: string;
    costPrice: number;
    salePrice: number;
    status?: 'ACTIVE' | 'INACTIVE';
    barcode?: string;
    description?: string;
    userId: string;
    deviceId: string;
    role?: string;
  }): Promise<void> {
    const actor = await assertOwnerSession(
      params.userId,
      'Akses Ditolak: Hanya Owner yang dapat mengedit barang titipan.'
    );

    const item = await db.consignmentItems.get(params.id);
    if (!item) throw new Error('Item titipan tidak ditemukan.');

    const trimmedName = params.name ? params.name.trim() : '';
    if (!trimmedName) {
      throw new Error('Nama barang titipan tidak boleh kosong.');
    }
    if (!params.supplierId?.trim()) {
      throw new Error('Pilih supplier/sales barang titipan.');
    }
    const supplier = await db.suppliers.get(params.supplierId);
    if (!supplier) {
      throw new Error('Supplier yang dipilih tidak ditemukan.');
    }

    const costPrice = Number(params.costPrice);
    const salePrice = Number(params.salePrice);
    if (!Number.isFinite(costPrice) || costPrice < 0) {
      throw new Error('Harga modal tidak valid.');
    }
    if (!Number.isFinite(salePrice) || salePrice <= 0) {
      throw new Error('Harga jual tidak valid.');
    }
    if (costPrice > salePrice) {
      throw new Error('Harga modal tidak boleh melebihi harga jual.');
    }

    // Batch 3 Grup B: harga modal yang sudah dipakai settlement TIDAK BOLEH
    // diubah — totalPayment settlement dihitung dari snapshot beku, dan
    // mengubah costPrice di tengah jalan akan membuat setoran berikutnya
    // memakai harga yang berbeda untuk stok yang sama. Tidak ada riwayat /
    // versioning harga modal per batch kedatangan (butuh migrasi besar:
    // snapshot per ConsignmentArrival + alokasi FIFO per settlement), jadi
    // perubahan ditolak dengan pesan jelas. Jalur yang benar: nonaktifkan
    // item ini dan buat item titipan baru dengan harga modal yang baru.
    // Perubahan costPrice masih diizinkan selama belum ada penjualan /
    // setoran, dan snapshot ikut diselaraskan.
    const costPriceChanged = costPrice !== Number(item.costPrice);
    if (costPriceChanged) {
      const settlementsCount = await db.consignmentSettlements
        .where('itemId')
        .equals(params.id)
        .count();
      if ((item.totalSold || 0) > 0 || settlementsCount > 0) {
        throw new Error(
          'Harga modal tidak dapat diubah karena barang titipan ini sudah terjual atau sudah ada setoran. ' +
          'Harga modal sudah dibekukan sebagai snapshot settlement agar setoran ke sales tidak berubah. ' +
          'Bila harga modal memang berubah, nonaktifkan item ini dan buat item titipan baru dengan harga modal yang baru.'
        );
      }
    }

    const nextBarcode = params.barcode !== undefined ? (params.barcode.trim() || undefined) : item.barcode;
    if (nextBarcode) {
      const dupBarcode = await db.consignmentItems
        .filter(c => c.id !== params.id && c.status === 'ACTIVE' && (c.barcode || '').trim().toUpperCase() === nextBarcode.toUpperCase())
        .first();
      if (dupBarcode) {
        throw new Error(`Barcode "${nextBarcode}" sudah digunakan oleh barang titipan "${dupBarcode.name}".`);
      }
    }

    const updatedItem: ConsignmentItem = {
      ...item,
      name: trimmedName,
      supplierId: params.supplierId,
      costPrice,
      // Selama perubahan costPrice masih diizinkan (belum ada penjualan /
      // setoran), snapshot mengikuti harga baru agar settlement pertama nanti
      // memakai harga yang benar.
      ...(costPriceChanged ? { costPriceSnapshot: costPrice } : {}),
      salePrice,
      status: params.status || item.status,
      barcode: nextBarcode,
      description: params.description !== undefined ? (params.description.trim() || undefined) : item.description,
      updatedAt: new Date().toISOString()
    };

    await cloudUpdateDoc('consignmentItems', params.id, updatedItem);
    
    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'UPDATE_CONSIGNMENT_ITEM',
      module: 'CONSIGNMENT',
      referenceId: params.id,
      before: item,
      after: updatedItem
    });
  }

  static async deleteItem(
    id: string,
    userId: string,
    deviceId: string,
    _role?: string
  ): Promise<{ deactivated: boolean; message: string }> {
    const actor = await assertOwnerSession(
      userId,
      'Akses Ditolak: Hanya Owner yang dapat menghapus barang titipan konsinyasi.'
    );

    const existing = await db.consignmentItems.get(id);
    if (!existing) {
      throw new Error('Barang titipan tidak ditemukan.');
    }

    const settlementsCount = await db.consignmentSettlements.where('itemId').equals(id).count();
    const arrivalsCount = await db.consignmentArrivals.where('itemId').equals(id).count();

    if (settlementsCount > 0 || arrivalsCount > 0 || (existing.totalSold || 0) > 0) {
      const now = new Date().toISOString();
      await cloudUpdateDoc('consignmentItems', id, {
        status: 'INACTIVE',
        updatedAt: now
      });

      await AuditEngine.log({
        userId: actor.userId,
        role: actor.role,
        deviceId,
        action: 'DEACTIVATE_CONSIGNMENT_ITEM',
        module: 'CONSIGNMENT',
        referenceId: id,
        before: existing,
        after: { ...existing, status: 'INACTIVE', updatedAt: now }
      });

      return {
        deactivated: true,
        message: `Barang titipan "${existing.name}" memiliki riwayat transaksi/setoran dan dinonaktifkan (status INACTIVE) demi integritas pembukuan.`
      };
    }

    await cloudDeleteDoc('consignmentItems', id);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'DELETE_CONSIGNMENT_ITEM',
      module: 'CONSIGNMENT',
      referenceId: id,
      before: existing
    });

    return {
      deactivated: false,
      message: `Barang titipan "${existing.name}" berhasil dihapus permanen.`
    };
  }

  /**
   * Delete an individual settlement record (e.g. test transaction or mistake)
   */
  static async deleteSettlement(params: {
    settlementId: string;
    rollbackFinance?: boolean;
    userId: string;
    deviceId: string;
    role?: string;
  }): Promise<void> {
    const actor = await assertOwnerSession(
      params.userId,
      'Akses Ditolak: Hanya Owner yang dapat menghapus data setoran konsinyasi.'
    );

    const settlement = await db.consignmentSettlements.get(params.settlementId);
    if (!settlement) {
      throw new Error('Data setoran tidak ditemukan.');
    }

    const newerSettlement = await db.consignmentSettlements
      .where('itemId')
      .equals(settlement.itemId)
      .filter(s => s.id !== settlement.id && s.timestamp > settlement.timestamp)
      .first();

    if (params.rollbackFinance && settlement.financeEventId && settlement.totalPayment > 0) {
      const storageId: MoneyStorageId = (settlement.storageId as MoneyStorageId) || 'WARUNG';
      FinanceService.assertValidStorage(storageId);
      await FinanceService.recordLedgerEntry({
        amount: settlement.totalPayment,
        storageId,
        direction: 'IN',
        referenceId: settlement.id,
        referenceType: 'ADJUSTMENT',
        description: `Koreksi/Pembatalan Setoran Titipan: ${settlement.id.slice(0, 8)} (+Rp${settlement.totalPayment.toLocaleString('id-ID')})`,
        userId: actor.userId,
        role: actor.role,
        deviceId: params.deviceId,
        timestamp: new Date().toISOString()
      });
    }

    const item = await db.consignmentItems.get(settlement.itemId);
    if (item) {
      const rackDelta = Math.max(0, (settlement.previousStock || 0) - (settlement.remainingStock || 0));
      const updatedSold = Math.max(0, Number(((item.totalSold || 0) - rackDelta).toFixed(4)));
      const nextStock = newerSettlement
        ? item.currentStock
        : Math.max(
            0,
            Number(
              (
                item.currentStock -
                (settlement.addedStock || 0) +
                (settlement.keepRemaining === false ? (settlement.remainingStock || 0) : 0) +
                rackDelta
              ).toFixed(4)
            )
          );

      await cloudUpdateDoc('consignmentItems', item.id, {
        currentStock: nextStock,
        totalSold: updatedSold,
        updatedAt: new Date().toISOString()
      });
    }

    await cloudDeleteDoc('consignmentSettlements', settlement.id);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'DELETE_CONSIGNMENT_SETTLEMENT',
      module: 'CONSIGNMENT',
      referenceId: settlement.id,
      before: settlement
    });
  }

  /**
   * Reset all consignment trial/history data (Settlements & Arrivals), zeroing totalSold.
   * Exclusively for Store Owner before official launch.
   */
  static async resetConsignmentHistory(params: {
    userId: string;
    deviceId: string;
    role?: string;
  }): Promise<{ settlementsDeleted: number; arrivalsDeleted: number }> {
    const actor = await assertOwnerSession(
      params.userId,
      'Akses Ditolak: Hanya Owner yang dapat mereset data histori konsinyasi.'
    );

    const settlements = await db.consignmentSettlements.toArray();
    const settlementFinanceIds = new Set(
      settlements.map((s) => s.financeEventId).filter((id): id is string => Boolean(id))
    );
    const settlementItemIds = new Set(settlements.map((s) => s.itemId));
    for (const s of settlements) {
      await cloudDeleteDoc('consignmentSettlements', s.id);
    }

    const linkedFinanceEvents = await db.financeEvents
      .filter(
        (ev) =>
          settlementFinanceIds.has(ev.financeEventId) ||
          (settlementItemIds.has(ev.referenceId) &&
            ev.referenceType === 'PURCHASE' &&
            (ev.description || '').startsWith('Setoran Barang Titipan:'))
      )
      .toArray();
    for (const ev of linkedFinanceEvents) {
      await cloudDeleteDoc('financeEvents', ev.financeEventId);
    }

    const arrivals = await db.consignmentArrivals.toArray();
    for (const a of arrivals) {
      await cloudDeleteDoc('consignmentArrivals', a.id);
    }

    const allItems = await db.consignmentItems.toArray();
    for (const item of allItems) {
      await cloudUpdateDoc('consignmentItems', item.id, {
        totalSold: 0,
        lastSettlementAt: null,
        updatedAt: new Date().toISOString()
      });
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'RESET_CONSIGNMENT_HISTORY',
      module: 'CONSIGNMENT',
      referenceId: 'ALL',
      after: {
        settlementsDeleted: settlements.length,
        arrivalsDeleted: arrivals.length,
        financeEventsDeleted: linkedFinanceEvents.length,
        itemsReset: allItems.length
      }
    });

    return {
      settlementsDeleted: settlements.length,
      arrivalsDeleted: arrivals.length
    };
  }
}

