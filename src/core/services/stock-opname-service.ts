import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import type { StockOpname } from '../types';
import { AuditEngine } from '../audit-engine';
import { StockService } from './stock-service';
import { cloudSetDoc, cloudUpdateDoc } from '../firestore-realtime';
import { assertOwnerSession, resolveAuthenticatedActor } from '../utils/security-guard';

export class StockOpnameService {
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

    // Lock status against concurrent double-finalization
    await db.stockOpnames.update(opnameId, {
      status: 'FINALIZING' as any,
      updatedAt: new Date().toISOString()
    });

    const timestamp = new Date().toISOString();

    try {
      for (const item of opname.items) {
        const physicalQty = Number(item.physicalQty);
        if (!Number.isFinite(physicalQty) || physicalQty < 0) {
          throw new Error(`Jumlah fisik tidak valid untuk produk "${item.nameSnapshot}".`);
        }

        const product = await db.products.get(item.productId);
        if (!product) continue;

        const currentDerived = await StockService.getDerivedStock(item.productId);
        const diff = Number((physicalQty - currentDerived).toFixed(4));
        if (Math.abs(diff) > 0.0001) {
          const costDoc = await db.productCosts.get(item.productId);
          const wac = costDoc?.hpp ?? product.hpp ?? 0;
          const movementType = diff > 0 ? 'STOCK_OPNAME_IN' : 'STOCK_OPNAME_OUT';
          const segmentId = product.productType === 'FISH' ? 'IKAN' : product.productType === 'FRUIT' ? 'BUAH' : 'WARUNG';

          await StockService.recordMovement({
            productId: item.productId,
            movementType,
            qty: Math.abs(diff),
            unit: product.baseUnit || 'PCS',
            baseQty: Math.abs(diff),
            referenceId: opnameId,
            segmentId,
            reason: `Hasil Stock Opname (${diff > 0 ? 'Surplus' : 'Defisit'} ${Math.abs(diff)} ${product.baseUnit})`,
            costSnapshot: wac,
            userId: actor.userId,
            deviceId,
            timestamp
          });
        }
      }

      const updatedOpname = {
        ...opname,
        status: 'COMPLETED' as const,
        finalizedBy: authorizer.userId,
        finalizedAt: timestamp,
        updatedAt: timestamp
      };

      await cloudSetDoc('stockOpnames', opnameId, updatedOpname);
      await cloudUpdateDoc('stockOpnames', opnameId, {
        status: 'COMPLETED',
        finalizedBy: authorizer.userId,
        finalizedAt: timestamp,
        updatedAt: timestamp
      });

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
    } catch (err) {
      await db.stockOpnames.update(opnameId, {
        status: 'DRAFT',
        updatedAt: new Date().toISOString()
      }).catch(() => {});
      throw err;
    }
  }
}
