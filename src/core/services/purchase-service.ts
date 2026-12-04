import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import type { Purchase, PurchaseItem, MoneyStorageId, Product } from '../types';
import { CostingEngine } from '../costing-engine';
import { AuditEngine } from '../audit-engine';
import { StockService } from './stock-service';
import { FinanceService } from './finance-service';
import { cloudSetDoc, cloudUpdateDoc } from '../firestore-realtime';
import { assertSessionRole } from '../utils/security-guard';

export class PurchaseService {
  static async createPurchase(params: {
    supplierId: string;
    invoiceNumber: string;
    items: {
      productId: string;
      quantity: number;
      unit: string;
      purchasePrice: number;
      discount: number;
    }[];
    additionalCost?: number;
    additionalCostAllocation?: 'CAPITALIZE_INTO_WAC' | 'OPERATIONAL_EXPENSE';
    additionalCostNotes?: string;
    paymentStatus: 'PAID' | 'PAYABLE' | 'SPAYLATER';
    tenor?: 1 | 3;
    moneyStorageId?: MoneyStorageId;
    userId: string;
    deviceId: string;
  }): Promise<string> {
    const actor = await assertSessionRole(
      ['OWNER', 'MANAGER'],
      params.userId,
      'Akses ditolak: Hanya Owner atau Manager yang berwenang mencatat faktur pembelian.'
    );

    if (!params.supplierId?.trim()) {
      throw new Error('Supplier wajib dipilih.');
    }
    const supplier = await db.suppliers.get(params.supplierId);
    if (!supplier) {
      throw new Error('Data supplier tidak ditemukan.');
    }
    const cleanInvoice = (params.invoiceNumber || '').trim();
    if (!cleanInvoice) {
      throw new Error('Nomor faktur / invoice pembelian wajib diisi.');
    }
    if (!Array.isArray(params.items) || params.items.length === 0) {
      throw new Error('Daftar barang pembelian tidak boleh kosong.');
    }

    const additionalCost = Number(params.additionalCost || 0);
    if (!Number.isFinite(additionalCost) || additionalCost < 0) {
      throw new Error('Biaya tambahan pembelian tidak boleh negatif.');
    }
    const allocation = params.additionalCostAllocation || 'CAPITALIZE_INTO_WAC';

    // Pre-validate all items & compute totals before any mutation
    let itemsSubtotal = 0;
    const validatedEntries: Array<{
      item: typeof params.items[number];
      product: Product;
      factor: number;
      baseQty: number;
      effectiveUnitPrice: number;
      itemSubtotal: number;
    }> = [];

    for (const item of params.items) {
      const product = await db.products.get(item.productId);
      if (!product) {
        throw new Error(`Produk dengan ID ${item.productId} tidak ditemukan di master produk.`);
      }
      if (!Number.isFinite(item.quantity) || item.quantity <= 0) {
        throw new Error(`Kuantitas pembelian untuk "${product.name}" harus lebih dari 0.`);
      }
      if (!Number.isFinite(item.purchasePrice) || item.purchasePrice <= 0) {
        throw new Error(`Harga beli satuan untuk "${product.name}" harus lebih dari Rp 0.`);
      }
      const discount = Number(item.discount || 0);
      if (!Number.isFinite(discount) || discount < 0 || discount > item.purchasePrice) {
        throw new Error(`Diskon untuk "${product.name}" tidak valid.`);
      }

      const effectiveUnitPrice = item.purchasePrice - discount;
      const itemSubtotal = effectiveUnitPrice * item.quantity;
      itemsSubtotal += itemSubtotal;

      let factor = 1;
      let baseQty = item.quantity;
      if (item.unit && item.unit !== product.baseUnit) {
        const conversion = product.conversionRules?.find(
          r => r.toUnit.toUpperCase() === item.unit.toUpperCase()
        );
        if (conversion && conversion.factor > 0) {
          factor = conversion.factor;
          baseQty = item.quantity * factor;
        }
      }

      validatedEntries.push({
        item: { ...item, discount },
        product,
        factor,
        baseQty,
        effectiveUnitPrice,
        itemSubtotal
      });
    }

    const totalInvoice = itemsSubtotal + additionalCost;

    if (params.paymentStatus === 'PAID') {
      if (!params.moneyStorageId) {
        throw new Error('Sumber dana kas wajib dipilih untuk pembelian lunas.');
      }
      FinanceService.assertValidStorage(params.moneyStorageId);
      const balances = await FinanceService.getLedgerBalances();
      const available = balances[params.moneyStorageId] || 0;
      if (available < totalInvoice) {
        throw new Error(
          `Saldo ${params.moneyStorageId.replace('_', ' ')} (Rp ${available.toLocaleString('id-ID')}) tidak mencukupi untuk pembayaran faktur Rp ${totalInvoice.toLocaleString('id-ID')}.`
        );
      }
    }

    const purchaseId = uuidv4();
    const timestamp = new Date().toISOString();
    const purchaseItems: PurchaseItem[] = [];
    const additionalCostMappings: { productId: string; productName: string; allocatedCost: number }[] = [];

    for (const entry of validatedEntries) {
      const { item, product, factor, baseQty, effectiveUnitPrice, itemSubtotal } = entry;

      let itemAdditionalCostShare = 0;
      if (additionalCost > 0 && allocation === 'CAPITALIZE_INTO_WAC') {
        itemAdditionalCostShare = itemsSubtotal > 0
          ? Math.round((itemSubtotal / itemsSubtotal) * additionalCost)
          : Math.round(additionalCost / validatedEntries.length);
      }

      purchaseItems.push({
        ...item,
        effectiveCost: effectiveUnitPrice + (item.quantity > 0 ? itemAdditionalCostShare / item.quantity : 0),
        total: itemSubtotal + itemAdditionalCostShare
      });

      additionalCostMappings.push({
        productId: item.productId,
        productName: product.name,
        allocatedCost: itemAdditionalCostShare
      });

      const purchasePricePerBase = factor > 0 ? item.purchasePrice / factor : item.purchasePrice;
      const discountPerBase = factor > 0 ? item.discount / factor : item.discount;

      const newWac = await CostingEngine.calculateNewWac({
        productId: item.productId,
        purchaseQty: baseQty,
        purchasePrice: purchasePricePerBase,
        discountPerUnit: discountPerBase,
        additionalCostTotal: itemAdditionalCostShare
      });
      await CostingEngine.updateHpp(item.productId, newWac, actor.userId);

      const segmentId =
        product.productType === 'FISH'
          ? 'IKAN'
          : product.productType === 'FRUIT'
          ? 'BUAH'
          : 'WARUNG';

      await StockService.recordMovement({
        productId: item.productId,
        movementType: 'PURCHASE_IN',
        qty: item.quantity,
        unit: item.unit || product.baseUnit,
        baseQty,
        referenceId: purchaseId,
        segmentId,
        reason: `Penerimaan Pembelian Faktur #${cleanInvoice} (Diskon: Rp ${item.discount.toLocaleString('id-ID')}${itemAdditionalCostShare > 0 ? `, Biaya Tambahan WAC: Rp ${itemAdditionalCostShare.toLocaleString('id-ID')}` : ''})`,
        costSnapshot: Math.round((itemSubtotal + itemAdditionalCostShare) / (baseQty || 1)),
        userId: actor.userId,
        deviceId: params.deviceId || 'LOCAL',
        timestamp
      });
    }

    const purchase: Purchase = {
      purchaseId,
      supplierId: params.supplierId,
      invoiceNumber: cleanInvoice,
      status: params.paymentStatus === 'PAID' ? 'PAID' : 'PAYABLE',
      items: purchaseItems,
      total: totalInvoice,
      timestamp,
      createdAt: timestamp
    };

    await cloudSetDoc('purchases', purchaseId, purchase);

    if (params.paymentStatus === 'SPAYLATER') {
      const { PayLaterService } = await import('./paylater-service');
      await PayLaterService.createPayLaterBill({
        purchaseId,
        supplierId: params.supplierId,
        totalAmount: totalInvoice,
        tenor: params.tenor || 1,
        createdAt: timestamp
      });
    }

    if (additionalCost > 0) {
      if (allocation === 'OPERATIONAL_EXPENSE') {
        if (params.paymentStatus === 'PAID' && params.moneyStorageId) {
          await FinanceService.recordLedgerEntry({
            amount: additionalCost,
            storageId: params.moneyStorageId,
            direction: 'OUT',
            referenceId: purchaseId,
            referenceType: 'EXPENSE',
            description: `Biaya Tambahan / Ongkir Faktur #${cleanInvoice} (${params.additionalCostNotes || 'Beban Opex'})`,
            userId: actor.userId,
            role: actor.role,
            deviceId: params.deviceId,
            timestamp
          });
        }

        await AuditEngine.log({
          userId: actor.userId,
          role: actor.role,
          deviceId: params.deviceId,
          action: 'PURCHASE_ADDITIONAL_COST_EXPENSED',
          module: 'COSTING',
          referenceId: purchaseId,
          after: {
            invoiceNumber: cleanInvoice,
            additionalCost,
            paymentStatus: params.paymentStatus,
            treatment: 'OPERATIONAL_EXPENSE',
            notes: params.additionalCostNotes || 'Beban operasional logistik/pengiriman pembelian'
          }
        });
      } else {
        await AuditEngine.log({
          userId: actor.userId,
          role: actor.role,
          deviceId: params.deviceId,
          action: 'PURCHASE_ADDITIONAL_COST_CAPITALIZED',
          module: 'COSTING',
          referenceId: purchaseId,
          after: {
            invoiceNumber: cleanInvoice,
            additionalCost,
            paymentStatus: params.paymentStatus,
            treatment: 'CAPITALIZE_INTO_WAC',
            notes: params.additionalCostNotes || 'Kapitalisasi biaya tambahan ke WAC produk',
            mapping: additionalCostMappings
          }
        });
      }
    }

    if (params.paymentStatus === 'PAID' && params.moneyStorageId) {
      const goodsAmount = allocation === 'OPERATIONAL_EXPENSE' ? itemsSubtotal : totalInvoice;
      if (goodsAmount > 0) {
        await FinanceService.recordLedgerEntry({
          amount: goodsAmount,
          storageId: params.moneyStorageId,
          direction: 'OUT',
          referenceId: purchaseId,
          referenceType: 'PURCHASE',
          description: `Pembayaran Pembelian Faktur #${cleanInvoice}`,
          userId: actor.userId,
          role: actor.role,
          deviceId: params.deviceId,
          timestamp
        });
      }
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'CREATE_PURCHASE',
      module: 'PURCHASES',
      referenceId: purchaseId,
      after: purchase
    });

    return purchaseId;
  }

  static async payPurchasePayable(params: {
    purchaseId: string;
    moneyStorageId: MoneyStorageId;
    userId: string;
    deviceId: string;
  }): Promise<void> {
    const actor = await assertSessionRole(
      ['OWNER', 'MANAGER'],
      params.userId,
      'Akses ditolak: Hanya Owner atau Manager yang berwenang melunasi hutang supplier.'
    );
    FinanceService.assertValidStorage(params.moneyStorageId);

    const purchase = await db.purchases.get(params.purchaseId);
    if (!purchase) throw new Error('Data pembelian tidak ditemukan.');
    if (purchase.status === 'PAID') throw new Error('Faktur pembelian ini sudah lunas.');
    if (purchase.status === 'CANCELLED') throw new Error('Faktur pembelian yang dibatalkan tidak dapat dilunasi.');

    const linkedPayLater = await db.payLaterBills
      .where('purchaseId')
      .equals(params.purchaseId)
      .filter(b => b.status === 'ACTIVE')
      .first();
    if (linkedPayLater) {
      throw new Error('Faktur ini menggunakan skema SPayLater. Silakan bayar per cicilan di tab Hutang PayLater.');
    }

    if (purchase.total > 0) {
      const balances = await FinanceService.getLedgerBalances();
      const available = balances[params.moneyStorageId] || 0;
      if (available < purchase.total) {
        throw new Error(
          `Saldo ${params.moneyStorageId.replace('_', ' ')} (Rp ${available.toLocaleString('id-ID')}) tidak mencukupi untuk pelunasan Rp ${purchase.total.toLocaleString('id-ID')}.`
        );
      }

      await FinanceService.recordLedgerEntry({
        amount: purchase.total,
        storageId: params.moneyStorageId,
        direction: 'OUT',
        referenceId: purchase.purchaseId,
        referenceType: 'PURCHASE',
        description: `Pelunasan Hutang Supplier Faktur #${purchase.invoiceNumber}`,
        userId: actor.userId,
        role: actor.role,
        deviceId: params.deviceId
      });
    }

    await cloudUpdateDoc('purchases', params.purchaseId, { status: 'PAID' });

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId,
      action: 'PAY_SUPPLIER_PAYABLE',
      module: 'PURCHASES',
      referenceId: params.purchaseId,
      before: { status: purchase.status },
      after: { status: 'PAID', amount: purchase.total, storageId: params.moneyStorageId }
    });
  }
}

