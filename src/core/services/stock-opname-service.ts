import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import type { StockOpname, StockMovement, Product } from '../types';
import { AuditEngine } from '../audit-engine';
import { StockService, getMovementDelta } from './stock-service';
import { cloudSetDoc, cloudUpdateDoc } from '../firestore-realtime';
import { assertOwnerSession, resolveAuthenticatedActor } from '../utils/security-guard';

interface PendingOpnameMovementAudit {
  stockMovementId: string;
  userId: string;
  deviceId: string;
  productId: string;
  productName: string;
  movementType: string;
  qty: number;
  unit: string;
  baseQty: number;
  delta: number;
  newDerivedStock: number;
  reason: string;
}

export class StockOpnameService {
  /**
   * Cari movement yang sudah ada berdasarkan idempotencyKey (Batch 7).
   * Cermin StockService.findMovementByIdempotencyKey.
   */
  private static async findMovementByIdempotencyKey(idempotencyKey: string): Promise<StockMovement | undefined> {
    try {
      const existing = await db.stockMovements.where('idempotencyKey').equals(idempotencyKey).first();
      if (existing) return existing;
    } catch {
      // Index belum ada (DB lama sebelum migrasi v15): fallback scan.
      const existing = await db.stockMovements
        .filter((m) => m.idempotencyKey === idempotencyKey)
        .first();
      if (existing) return existing;
    }
    const queued = await db.syncQueue
      .where('entityType')
      .equals('stockMovements')
      .filter((q) => q.status !== 'SYNCED' && q.payload?.idempotencyKey === idempotencyKey)
      .first();
    return queued?.payload as StockMovement | undefined;
  }

  /**
   * Stok turunan dari ledger movement lokal SAJA (tanpa getDocs cloud —
   * tidak boleh ada panggilan cloud di dalam db.transaction). Cermin
   * TransactionEngine.computeDexieDerivedStock.
   */
  private static async computeDexieDerivedStock(productId: string, fallbackProduct?: Product): Promise<number> {
    const movements = await db.stockMovements.where('productId').equals(productId).toArray();
    const seenIds = new Set<string>();
    const uniqueMovements: StockMovement[] = [];
    for (const m of movements) {
      const key =
        m.stockMovementId || `${m.referenceId}_${m.movementType}_${m.clientTimestamp || m.timestamp || ''}`;
      if (seenIds.has(key)) continue;
      seenIds.add(key);
      uniqueMovements.push(m);
    }

    if (uniqueMovements.length === 0) {
      const product = fallbackProduct || (await db.products.get(productId));
      const cachedStock = Number(product?.stock || 0);
      if (product && product.productType !== 'BUNDLE' && cachedStock > 0) {
        return Number(cachedStock.toFixed(4));
      }
      return 0;
    }

    let derived = 0;
    for (const m of uniqueMovements) {
      if (m.movementType) {
        derived += getMovementDelta(m);
      } else if (m.quantity !== undefined) {
        derived += m.quantity;
      }
    }
    return Number(derived.toFixed(4));
  }
  static async startOpname(userId: string, deviceId: string): Promise<string> {
    const actor = await resolveAuthenticatedActor(userId);

    const existingActive = await db.stockOpnames
      .filter(o => o.status === 'DRAFT' || (o.status as string) === 'FINALIZING')
      .first();
    if (existingActive) {
      throw new Error('Masih ada sesi Stock Opname aktif (DRAFT). Lanjutkan atau selesaikan sesi tersebut terlebih dahulu.');
    }

    const allProducts = await db.products.toArray();
    const products = allProducts.filter(p => p.productType !== 'BUNDLE' && p.status === 'ACTIVE');
    const opnameId = uuidv4();
    const timestamp = new Date().toISOString();

    const items = await Promise.all(
      products.map(async (p) => {
        const derivedStock = await StockService.getDerivedStock(p.productId);
        return {
          productId: p.productId,
          nameSnapshot: p.name,
          expectedQty: derivedStock,
          physicalQty: derivedStock,
        };
      })
    );

    const opname: StockOpname = {
      opnameId,
      status: 'DRAFT',
      createdBy: actor.userId,
      deviceId,
      items,
      createdAt: timestamp,
      updatedAt: timestamp
    };

    await cloudSetDoc('stockOpnames', opnameId, opname);

    return opnameId;
  }

  static async finalizeOpname(
    opnameId: string,
    userId: string,
    deviceId: string,
    authorizedOwnerId?: string
  ): Promise<void> {
    const actor = await resolveAuthenticatedActor(userId);
    const authorizer = actor.role === 'OWNER'
      ? actor
      : await assertOwnerSession(
          authorizedOwnerId,
          'Akses ditolak: Finalisasi Stock Opname hanya boleh dilakukan atau disetujui oleh OWNER.'
        );

    const opname = await db.stockOpnames.get(opnameId);
    if (!opname) {
      throw new Error('Sesi Stock Opname tidak ditemukan.');
    }
    if (opname.status !== 'DRAFT') {
      throw new Error('Sesi Stock Opname sudah difinalisasi atau sedang diproses.');
    }

    const timestamp = new Date().toISOString();
    const pendingAudits: PendingOpnameMovementAudit[] = [];

    // Finalisasi atomik (Batch 7): seluruh selisih + penanda COMPLETED
    // ditulis dalam SATU transaksi Dexie — gagal di tengah = rollback
    // penuh, opname tetap DRAFT, tidak ada movement setengah jalan.
    // Status FINALIZING perantara tidak lagi diperlukan: status dicek ulang
    // DI DALAM transaksi dan Dexie menyerikan transaksi tulis pada tabel
    // yang sama, jadi dua finalisasi bersamaan tidak bisa sama-sama lolos.
    // Tiap movement memakai idempotencyKey deterministik per opname+produk
    // sehingga finalisasi ganda (mis. retry setelah crash) tidak
    // menggandakan selisih. Movement ditulis langsung via cloudSetDoc
    // (pola TransactionEngine) — recordMovement tidak dipakai karena
    // membuka transaksi sendiri + menulis audit log di dalamnya.
    await db.transaction(
      'rw',
      [db.stockOpnames, db.products, db.productCosts, db.stockMovements, db.syncQueue],
      async () => {
        const fresh = await db.stockOpnames.get(opnameId);
        if (!fresh) {
          throw new Error('Sesi Stock Opname tidak ditemukan.');
        }
        if (fresh.status !== 'DRAFT') {
          throw new Error('Sesi Stock Opname sudah difinalisasi atau sedang diproses.');
        }

        for (const item of fresh.items) {
          const physicalQty = Number(item.physicalQty);
          if (!Number.isFinite(physicalQty) || physicalQty < 0) {
            throw new Error(`Jumlah fisik tidak valid untuk produk "${item.nameSnapshot}".`);
          }

          const product = await db.products.get(item.productId);
          if (!product) continue;

          // Lewati bila movement opname ini sudah tertulis (retry aman).
          const movementKey = `opname_${opnameId}_${item.productId}`;
          const existingMovement = await this.findMovementByIdempotencyKey(movementKey);
          if (existingMovement) continue;

          // Stok dibaca ulang dari ledger lokal DI DALAM transaksi.
          const currentDerived = await this.computeDexieDerivedStock(item.productId, product);
          const diff = Number((physicalQty - currentDerived).toFixed(4));
          if (Math.abs(diff) <= 0.0001) continue;

          const costDoc = await db.productCosts.get(item.productId);
          const wac = costDoc?.hpp ?? product.hpp ?? 0;
          const movementType = diff > 0 ? 'STOCK_OPNAME_IN' : 'STOCK_OPNAME_OUT';
          const segmentId = product.productType === 'FISH' ? 'IKAN' : product.productType === 'FRUIT' ? 'BUAH' : 'WARUNG';
          const delta = diff > 0 ? Math.abs(diff) : -Math.abs(diff);
          const stockMovementId = uuidv4();
          const movement: StockMovement = {
            stockMovementId,
            productId: item.productId,
            referenceId: opnameId,
            transactionId: opnameId,
            movementType,
            qty: Math.abs(diff),
            unit: product.baseUnit || 'PCS',
            baseQty: Math.abs(diff),
            segmentId,
            clientTimestamp: timestamp,
            serverTimestamp: null,
            deviceId,
            userId: actor.userId,
            reason: `Hasil Stock Opname (${diff > 0 ? 'Surplus' : 'Defisit'} ${Math.abs(diff)} ${product.baseUnit})`,
            costSnapshot: wac,
            createdAt: timestamp,
            idempotencyKey: movementKey,
            quantity: delta,
            type: diff > 0 ? 'IN' : 'OUT',
            referenceType: 'STOCK_ADJUSTMENT',
            timestamp
          };

          await cloudSetDoc('stockMovements', stockMovementId, movement, { idempotencyKey: movementKey });
          const derivedStock = await this.computeDexieDerivedStock(item.productId, product);
          await cloudUpdateDoc('products', item.productId, {
            stock: derivedStock,
            updatedAt: timestamp
          });

          pendingAudits.push({
            stockMovementId,
            userId: actor.userId,
            deviceId,
            productId: item.productId,
            productName: product.name,
            movementType,
            qty: Math.abs(diff),
            unit: product.baseUnit || 'PCS',
            baseQty: Math.abs(diff),
            delta,
            newDerivedStock: derivedStock,
            reason: movement.reason
          });
        }

        const updatedOpname = {
          ...fresh,
          status: 'COMPLETED' as const,
          finalizedBy: authorizer.userId,
          finalizedAt: timestamp,
          updatedAt: timestamp
        };

        await cloudSetDoc('stockOpnames', opnameId, updatedOpname);
      }
    );

    // Audit pasca-commit (AuditEngine membuka transaksi sendiri dan memakai
    // crypto.subtle — tidak boleh di dalam transaksi di atas).
    for (const a of pendingAudits) {
      await AuditEngine.log({
        userId: a.userId,
        role: 'SYSTEM',
        deviceId: a.deviceId,
        action: `STOCK_MOVEMENT_${a.movementType}`,
        module: 'INVENTORY',
        referenceId: a.stockMovementId,
        after: {
          productId: a.productId,
          productName: a.productName,
          movementType: a.movementType,
          qty: a.qty,
          unit: a.unit,
          baseQty: a.baseQty,
          delta: a.delta,
          newDerivedStock: a.newDerivedStock,
          reason: a.reason
        }
      });
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId,
      action: 'FINALIZE_OPNAME',
      module: 'INVENTORY',
      referenceId: opnameId,
      after: {
        finalizedBy: authorizer.userId,
        itemCount: opname.items.length
      }
    });
  }
}
