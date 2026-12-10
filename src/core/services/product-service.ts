import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import { cloudSetDoc, cloudUpdateDoc, cloudDeleteDoc } from '../firestore-realtime';
import type { Product } from '../types';
import { PricingEngine } from '../pricing-engine';
import { AuditEngine } from '../audit-engine';
import { StockService } from './stock-service';
import { assertOwnerSession, assertSessionRole } from '../utils/security-guard';
import { getLocalDateString } from '../utils/date-helper';
import Papa from 'papaparse';

export class ProductService {
  static normalizeTags(tags?: string[] | string): string[] {
    if (!tags) return [];
    const rawList = Array.isArray(tags) ? tags : tags.split(',');
    const normalized = rawList
      .map(t => String(t).trim().toUpperCase())
      .filter(Boolean);
    return Array.from(new Set(normalized));
  }

  static async getAllProducts(): Promise<Product[]> {
    return db.products.toArray();
  }

  static async exportToCSV(): Promise<void> {
    const products = await this.getAllProducts();
    const costs = await db.productCosts.toArray();
    
    const exportData = products.map(p => {
      const cost = costs.find(c => c.productId === p.productId);
      return {
        name: p.name,
        barcode: p.barcode,
        sku: p.sku || '',
        categoryId: p.categoryId || 'GENERAL',
        productType: p.productType,
        baseUnit: p.baseUnit,
        normalPrice: p.normalPrice,
        hpp: cost?.hpp ?? p.hpp ?? 0,
        stock: p.stock,
        minimumStock: p.minimumStock,
        targetStock: p.targetStock,
        status: p.status,
        tags: (p.tags || []).join(',')
      };
    });

    const csv = Papa.unparse(exportData);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.setAttribute('href', url);
    link.setAttribute('download', `products_export_${new Date().toISOString().split('T')[0]}.csv`);
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  static async importFromCSV(file: File): Promise<{ success: number; failed: number }> {
    return new Promise((resolve, reject) => {
      Papa.parse(file, {
        header: true,
        skipEmptyLines: true,
        complete: async (results) => {
          let success = 0;
          let failed = 0;
          // Dedup nama (Batch 3 Grup C): nama dinormalisasi
          // case-insensitive + trim, mencakup produk yang sudah ada di
          // DB maupun nama yang sudah berhasil diimpor dari file ini.
          // Baris duplikat nama gagal/tercatat failed, bukan membuat
          // produk kedua (saveProduct sendiri hanya mencek barcode/SKU).
          const seenNames = new Set(
            (await db.products.toArray())
              .map((p) => (p.name || '').trim().toLowerCase())
              .filter(Boolean)
          );
          for (const row of results.data as any[]) {
            try {
              const name = String(row.name || '').trim();
              const normalPrice = Number(row.normalPrice);
              const stock = Number(row.stock || 0);
              const hpp = Number(row.hpp || 0);
              const minimumStock = Number(row.minimumStock || 0);
              const targetStock = Number(row.targetStock || 0);

              if (!name) throw new Error('Nama produk wajib diisi');
              const nameKey = name.toLowerCase();
              if (seenNames.has(nameKey)) {
                throw new Error(`Nama produk "${name}" sudah ada (duplikat nama). Baris dilewati.`);
              }
              if (!Number.isFinite(normalPrice) || normalPrice <= 0) throw new Error('Harga jual harus > 0');
              if (!Number.isFinite(stock) || stock < 0) throw new Error('Stok tidak boleh negatif');
              if (!Number.isFinite(hpp) || hpp < 0) throw new Error('HPP tidak valid');
              if (stock > 0 && hpp <= 0) throw new Error('Stok awal > 0 wajib memiliki HPP > 0');

              // BUANG kolom productId dari CSV: ID dari file tidak boleh
              // diteruskan ke saveProduct — ID asing bisa menimpa produk
              // yang sudah ada secara manual (update, bukan insert).
              // Produk impor selalu dibuat baru dengan ID baru.
              const { productId: _csvProductId, ...rowWithoutId } = row as Record<string, unknown>;
              void _csvProductId;
              const productData: Partial<Product> = {
                ...rowWithoutId,
                name,
                barcode: row.barcode ? String(row.barcode).trim() : '',
                sku: row.sku ? String(row.sku).trim() : '',
                normalPrice,
                stock,
                minimumStock: Number.isFinite(minimumStock) && minimumStock >= 0 ? minimumStock : 0,
                targetStock: Number.isFinite(targetStock) && targetStock >= 0 ? targetStock : 0,
                priceAlertThreshold: row.priceAlertThreshold ? Number(row.priceAlertThreshold) : undefined,
                status: row.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
                tags: this.normalizeTags(row.tags)
              };

              await this.saveProduct(productData, hpp);
              seenNames.add(nameKey);
              success++;
            } catch (error) {
              console.error('Failed to import row:', row, error);
              failed++;
            }
          }
          resolve({ success, failed });
        },
        error: (error) => {
          reject(error);
        }
      });
    });
  }

  /**
   * Validates that product barcode, SKU, and conversion unit barcodes do not duplicate or collide with existing products.
   */
  static async assertUniqueIdentifiers(params: {
    productId: string;
    barcode?: string;
    sku?: string;
    conversionRules?: Array<{ toUnit: string; barcode?: string }>;
  }): Promise<void> {
    const existingProducts = await db.products.toArray();
    const normMainBarcode = (params.barcode || '').trim().toUpperCase();
    const normSku = (params.sku || '').trim().toUpperCase();

    const ownConversionBarcodes = new Set<string>();
    for (const rule of params.conversionRules || []) {
      const rb = (rule.barcode || '').trim().toUpperCase();
      if (!rb) continue;
      if (normMainBarcode && rb === normMainBarcode) {
        throw new Error(`Barcode satuan "${rule.barcode}" sama dengan barcode utama produk ini.`);
      }
      if (ownConversionBarcodes.has(rb)) {
        throw new Error(`Barcode satuan "${rule.barcode}" duplikat di dalam aturan konversi produk ini.`);
      }
      ownConversionBarcodes.add(rb);
    }

    for (const existing of existingProducts) {
      if (existing.productId === params.productId) continue;

      const existingBarcode = (existing.barcode || '').trim().toUpperCase();
      const existingSku = (existing.sku || '').trim().toUpperCase();

      if (normMainBarcode && existingBarcode && existingBarcode === normMainBarcode) {
        throw new Error(`Barcode "${params.barcode}" sudah digunakan oleh produk "${existing.name}".`);
      }
      if (normSku && existingSku && existingSku === normSku) {
        throw new Error(`SKU "${params.sku}" sudah digunakan oleh produk "${existing.name}".`);
      }

      for (const otherRule of existing.conversionRules || []) {
        const otherRb = (otherRule.barcode || '').trim().toUpperCase();
        if (!otherRb) continue;
        if (normMainBarcode && otherRb === normMainBarcode) {
          throw new Error(`Barcode "${params.barcode}" sudah digunakan oleh satuan "${otherRule.toUnit}" pada produk "${existing.name}".`);
        }
        if (ownConversionBarcodes.has(otherRb)) {
          throw new Error(`Barcode satuan "${otherRule.barcode}" sudah digunakan oleh produk "${existing.name}".`);
        }
      }

      if (existingBarcode && ownConversionBarcodes.has(existingBarcode)) {
        throw new Error(`Barcode satuan "${existing.barcode}" bentrok dengan barcode utama produk "${existing.name}".`);
      }
    }
  }

  static async saveProduct(formData: Partial<Product>, hpp?: number, callerUserId?: string): Promise<string> {
    const actor = await assertSessionRole(
      ['OWNER', 'MANAGER'],
      callerUserId,
      'Akses ditolak: Hanya Owner atau Manager yang berwenang menambah atau mengubah master produk.'
    );
    const isNew = !formData.productId;
    const productId = formData.productId || uuidv4();
    const timestamp = new Date().toISOString();

    const oldProduct = isNew ? undefined : await db.products.get(productId);
    const oldCost = isNew ? undefined : await db.productCosts.get(productId);

    const existingProducts = await db.products.toArray();
    const existingSkus = new Set(existingProducts.filter(p => p.productId !== productId).map(p => (p.sku || '').trim().toUpperCase()).filter(Boolean));
    const existingBarcodes = new Set(existingProducts.filter(p => p.productId !== productId).map(p => (p.barcode || '').trim().toUpperCase()).filter(Boolean));

    // 1. Collision-safe SKU generation
    let sku = (formData.sku || '').trim();
    if (!sku) {
      const prefix = formData.productType?.substring(0, 3).toUpperCase() || 'PRO';
      for (let attempt = 0; attempt < 25; attempt++) {
        const candidate = `${prefix}-${Math.floor(1000 + Math.random() * 9000)}`;
        if (!existingSkus.has(candidate.toUpperCase()) && !existingBarcodes.has(candidate.toUpperCase())) {
          sku = candidate;
          break;
        }
      }
      if (!sku) {
        sku = `${prefix}-${Date.now().toString().slice(-6)}`;
      }
    }

    // 2. Barcode handling & validation
    const barcode = (formData.barcode || '').trim() || sku;
    const normalizedBaseUnit = (formData.baseUnit || 'PCS').trim().toUpperCase() || 'PCS';
    const trimmedName = (formData.name || '').trim();
    if (!trimmedName) {
      throw new Error('Nama produk wajib diisi.');
    }
    const parsedNormalPrice = Number(formData.normalPrice ?? 0);
    if (!Number.isFinite(parsedNormalPrice) || parsedNormalPrice < 0) {
      throw new Error('Harga jual produk tidak valid.');
    }

    const initialFormStock = Number(formData.stock || 0);
    if (isNew && (!Number.isFinite(initialFormStock) || initialFormStock < 0)) {
      throw new Error('Stok awal produk tidak boleh negatif.');
    }
    const preservedExistingStock = isNew ? 0 : (oldProduct?.stock ?? initialFormStock);

    // Resolve canonical HPP so normal product edits (price/tags/conversions) never overwrite WAC with 0 or stale formData.hpp
    let resolvedHpp: number;
    if (hpp !== undefined) {
      const parsed = Number(hpp);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error('Nilai HPP/WAC tidak valid.');
      }
      resolvedHpp = parsed;
    } else if (isNew) {
      const parsed = Number(formData.hpp || 0);
      resolvedHpp = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
    } else {
      const canonicalExisting = oldCost?.hpp ?? oldProduct?.hpp ?? Number(formData.hpp || 0);
      resolvedHpp = Number.isFinite(canonicalExisting) && canonicalExisting >= 0 ? canonicalExisting : 0;
    }

    // Normalize and deduplicate conversion rules (preserving manual or auto per-unit HPP)
    const seenUnits = new Set<string>();
    const normalizedConversionRules = (formData.conversionRules || [])
      .map(r => {
        const toUnit = (r.toUnit || '').trim().toUpperCase();
        const factor = Number(r.factor);
        const price = r.price !== undefined && r.price !== null && Number(r.price) > 0 ? Number(r.price) : undefined;
        const ruleBarcode = r.barcode && r.barcode.trim() ? r.barcode.trim() : undefined;
        const isHppManual = Boolean(r.isHppManual);
        const ruleHpp = isHppManual && r.hpp !== undefined && r.hpp !== null && Number(r.hpp) >= 0
          ? Math.round(Number(r.hpp))
          : (resolvedHpp > 0 && factor > 0
              ? Math.round(resolvedHpp * factor)
              : (r.hpp !== undefined && r.hpp !== null && Number(r.hpp) > 0 ? Math.round(Number(r.hpp)) : undefined));
        return {
          fromUnit: normalizedBaseUnit,
          toUnit,
          factor,
          ...(price !== undefined ? { price } : {}),
          ...(ruleHpp !== undefined ? { hpp: ruleHpp } : {}),
          isHppManual,
          ...(ruleBarcode ? { barcode: ruleBarcode } : {})
        };
      })
      .filter(r => {
        if (!r.toUnit || r.toUnit === normalizedBaseUnit || !(r.factor > 0) || seenUnits.has(r.toUnit)) {
          return false;
        }
        seenUnits.add(r.toUnit);
        return true;
      });

    const normalizedSaleUnits = Array.from(
      new Set([normalizedBaseUnit, ...normalizedConversionRules.map(r => r.toUnit)])
    );

    // Normalize, deduplicate, and sort qtyPriceTiers
    const tierMap = new Map<string, { unit: string; qty: number; price: number }>();
    for (const rawTier of formData.qtyPriceTiers || []) {
      const unit = (rawTier.unit || normalizedBaseUnit).trim().toUpperCase();
      const qty = Math.round(Number(rawTier.qty));
      const price = Math.round(Number(rawTier.price));
      if (!unit || !normalizedSaleUnits.includes(unit) || !(qty > 1) || !(price > 0)) {
        continue;
      }
      tierMap.set(`${unit}__${qty}`, { unit, qty, price });
    }
    const normalizedQtyPriceTiers = Array.from(tierMap.values()).sort((a, b) => {
      if (a.unit !== b.unit) return a.unit.localeCompare(b.unit);
      return a.qty - b.qty;
    });

    // Batch 3 Grup A: tier paket tidak boleh lebih mahal dari harga normal
    // (qty x harga satuan pada satuan tier tersebut, via PricingEngine agar
    // harga kemasan/conversion.price ikut terhitung). Ditolak dengan pesan
    // jelas, bukan disimpan diam-diam. Tier lama yang sudah tersimpan dan
    // lebih mahal tidak diubah di sini; saat dipakai, PricingEngine
    // meng-cap-nya ke harga normal (lihat pricing-engine.ts).
    // Bila harga satuan normal 0 (belum ditentukan), validasi dilewati
    // karena tidak ada pembanding harga normal yang bermakna.
    for (const tier of normalizedQtyPriceTiers) {
      const tierUnitPrice = PricingEngine.getUnitBasePrice(
        {
          ...formData,
          productId,
          normalPrice: parsedNormalPrice,
          baseUnit: normalizedBaseUnit,
          conversionRules: normalizedConversionRules,
        } as Product,
        tier.unit
      );
      const normalSubtotalForTier = tierUnitPrice * tier.qty;
      if (tierUnitPrice > 0 && tier.price > normalSubtotalForTier) {
        throw new Error(
          `Harga paket ${tier.qty} ${tier.unit} (Rp ${tier.price.toLocaleString()}) tidak boleh lebih mahal dari harga normal (Rp ${normalSubtotalForTier.toLocaleString()} = ${tier.qty} x Rp ${tierUnitPrice.toLocaleString()}). Perbaiki harga paket atau harga normal produk "${trimmedName}".`
        );
      }
    }

    await this.assertUniqueIdentifiers({
      productId,
      barcode,
      sku,
      conversionRules: normalizedConversionRules
    });

    const finalProduct: Product = {
      ...(formData as Product),
      productId,
      sku,
      barcode,
      name: trimmedName,
      categoryId: formData.categoryId || 'UNCATEGORIZED',
      productType: formData.productType || 'SEMBAKO',
      baseUnit: normalizedBaseUnit,
      status: formData.status || 'ACTIVE',
      normalPrice: parsedNormalPrice,
      hpp: resolvedHpp,
      priceAlertThreshold: formData.priceAlertThreshold ? Number(formData.priceAlertThreshold) : undefined,
      stock: preservedExistingStock,
      minimumStock: Math.max(0, Number(formData.minimumStock || 0)),
      targetStock: Math.max(0, Number(formData.targetStock || 0)),
      saleUnits: normalizedSaleUnits,
      conversionRules: normalizedConversionRules,
      qtyPriceTiers: normalizedQtyPriceTiers,
      tags: this.normalizeTags(formData.tags),
      createdAt: oldProduct?.createdAt || formData.createdAt || timestamp,
      updatedAt: timestamp
    };

    // Enforce opening cost rule: Opening stock wajib memiliki valid opening cost (> 0)
    if (isNew && initialFormStock > 0) {
      const openingCost = resolvedHpp;
      if (!openingCost || openingCost <= 0) {
        throw new Error('Opening stock wajib memiliki valid opening cost (HPP/WAC > 0).');
      }
    }

    // NO DIRECT FREE WAC EDIT:
    // Existing product costs cannot be edited arbitrarily without cost adjustment audit
    if (!isNew && oldCost && hpp !== undefined && resolvedHpp !== oldCost.hpp) {
      throw new Error('HPP/WAC tidak dapat diubah bebas secara langsung (No Direct Free Edit). Gunakan menu Koreksi HPP Resmi dengan audit trail.');
    }

    await db.products.put(finalProduct);

    // If new product has initial stock, record OPENING_BALANCE movement
    if (isNew && initialFormStock > 0) {
      await StockService.recordMovement({
        productId,
        movementType: 'OPENING_BALANCE',
        qty: initialFormStock,
        unit: finalProduct.baseUnit,
        baseQty: initialFormStock,
        referenceId: `init_${productId.slice(0, 8)}`,
        segmentId: finalProduct.productType === 'FRUIT' ? 'BUAH' : finalProduct.productType === 'FISH' ? 'IKAN' : 'WARUNG',
        reason: 'Stok Awal Produk Baru dengan Valid Opening Cost',
        costSnapshot: resolvedHpp,
        userId: actor.userId,
        deviceId: 'LOCAL',
        timestamp
      });
    }

    // Keep finalProduct.stock aligned with the stock movement ledger before cloudSetDoc
    if (finalProduct.productType !== 'BUNDLE') {
      const movementCount = await db.stockMovements.where('productId').equals(productId).count();
      if (movementCount > 0) {
        finalProduct.stock = await StockService.getDerivedStock(productId);
      } else {
        const refreshedProduct = await db.products.get(productId);
        if (refreshedProduct && typeof refreshedProduct.stock === 'number') {
          finalProduct.stock = refreshedProduct.stock;
        }
      }
    }

    // 3. Handle HPP (Separately) - keep productCosts initialized & synchronized
    if (hpp !== undefined || (!isNew && !oldCost)) {
      const productCost = {
        productId,
        hpp: resolvedHpp,
        updatedAt: timestamp
      };
      await db.productCosts.put(productCost);
      await cloudSetDoc('productCosts', productId, productCost);
    }

    // Check for price fluctuations
    if (oldProduct && oldCost && hpp !== undefined) {
      await this.checkPriceFluctuation(oldProduct, oldCost.hpp, finalProduct, resolvedHpp);
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: 'LOCAL',
      action: isNew ? 'CREATE_PRODUCT' : 'UPDATE_PRODUCT',
      module: 'INVENTORY',
      referenceId: productId,
      after: finalProduct
    });

    // Direct write to Cloud Firestore (Realtime & Instant) with accurate stock
    await cloudSetDoc('products', productId, finalProduct);

    return productId;
  }

  private static async hasHistoricalReferences(productId: string): Promise<boolean> {
    const product = await db.products.get(productId);
    if (!product) return false;

    const derivedStock = await StockService.getDerivedStock(productId);
    if (Math.abs(derivedStock) > 0.0001 || Math.abs(product.stock || 0) > 0.0001) {
      return true;
    }

    const movementCount = await db.stockMovements.where('productId').equals(productId).count();
    if (movementCount > 0) return true;

    const txCount = await db.transactions
      .filter(tx => Boolean(tx.items?.some(i => i.productId === productId)))
      .count();
    if (txCount > 0) return true;

    const purchaseCount = await db.purchases
      .filter(pu => Boolean(pu.items?.some(i => i.productId === productId)))
      .count();
    if (purchaseCount > 0) return true;

    const bundleRefCount = await db.bundles
      .filter(b => b.bundleId === productId || Boolean(b.components?.some(c => c.componentProductId === productId || c.productId === productId)))
      .count();
    if (bundleRefCount > 0) return true;

    return false;
  }

  static async deleteProduct(
    productId: string,
    explicitUserId?: string
  ): Promise<{ mode: 'DELETED' | 'DEACTIVATED' }> {
    const actor = await assertOwnerSession(
      explicitUserId,
      'Akses ditolak: Hanya OWNER yang diperbolehkan menghapus atau menonaktifkan produk.'
    );

    const product = await db.products.get(productId);
    if (!product) return { mode: 'DELETED' };

    const preserveHistory = await this.hasHistoricalReferences(productId);
    const timestamp = new Date().toISOString();

    if (preserveHistory) {
      // Soft-deactivate to keep stock movements, COGS/WAC history, transactions, and purchases intact
      await db.products.update(productId, {
        status: 'INACTIVE',
        updatedAt: timestamp
      });
      await cloudUpdateDoc('products', productId, {
        status: 'INACTIVE',
        updatedAt: timestamp
      });

      await AuditEngine.log({
        userId: actor.userId,
        role: actor.role,
        deviceId: 'LOCAL',
        action: 'DEACTIVATE_PRODUCT',
        module: 'INVENTORY',
        referenceId: productId,
        before: product,
        after: { ...product, status: 'INACTIVE', updatedAt: timestamp },
        reason: 'Produk memiliki saldo stok atau riwayat mutasi/transaksi sehingga dinonaktifkan (soft-delete) tanpa menghapus buku stok.'
      });

      return { mode: 'DEACTIVATED' };
    }

    // Track deleted product ID so baseline seeding will never resurrect this product
    try {
      const deletedSetting = await db.settings.get('deleted_product_ids');
      let ids: string[] = [];
      if (deletedSetting && Array.isArray(deletedSetting.ids)) {
        ids = [...deletedSetting.ids];
      }
      if (!ids.includes(productId)) {
        ids.push(productId);
        await db.settings.put({ id: 'deleted_product_ids', ids });
      }
    } catch (e) {
      console.warn('Failed to record deleted_product_ids:', e);
    }

    // Hard delete unreferenced zero-history product (never deletes stockMovements)
    await db.products.delete(productId);
    await db.productCosts.delete(productId);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: 'LOCAL',
      action: 'DELETE_PRODUCT',
      module: 'INVENTORY',
      referenceId: productId,
      before: product
    });

    await cloudDeleteDoc('products', productId);
    await cloudDeleteDoc('productCosts', productId);

    return { mode: 'DELETED' };
  }

  static async bulkDeleteProducts(
    productIds: string[], 
    userId?: string, 
    _role?: string
  ): Promise<{ successCount: number; deletedIds: string[]; deactivatedIds: string[] }> {
    const actor = await assertOwnerSession(
      userId,
      'Akses ditolak: Hanya OWNER yang diperbolehkan menghapus produk secara massal.'
    );

    if (!productIds || productIds.length === 0) {
      return { successCount: 0, deletedIds: [], deactivatedIds: [] };
    }

    const productsToProcess = await db.products.where('productId').anyOf(productIds).toArray();
    if (productsToProcess.length === 0) {
      return { successCount: 0, deletedIds: [], deactivatedIds: [] };
    }

    const deletedIds: string[] = [];
    const deactivatedIds: string[] = [];
    const timestamp = new Date().toISOString();

    for (const p of productsToProcess) {
      const preserveHistory = await this.hasHistoricalReferences(p.productId);
      if (preserveHistory) {
        deactivatedIds.push(p.productId);
      } else {
        deletedIds.push(p.productId);
      }
    }

    if (deletedIds.length > 0) {
      try {
        const deletedSetting = await db.settings.get('deleted_product_ids');
        let ids: string[] = Array.isArray(deletedSetting?.ids) ? [...deletedSetting.ids] : [];
        for (const id of deletedIds) {
          if (!ids.includes(id)) ids.push(id);
        }
        await db.settings.put({ id: 'deleted_product_ids', ids });
      } catch (e) {
        console.warn('Failed to record deleted_product_ids in bulkDeleteProducts:', e);
      }

      for (const id of deletedIds) {
        await db.products.delete(id);
        await db.productCosts.delete(id);
        await cloudDeleteDoc('products', id);
        await cloudDeleteDoc('productCosts', id);
      }
    }

    for (const id of deactivatedIds) {
      await db.products.update(id, { status: 'INACTIVE', updatedAt: timestamp });
      await cloudUpdateDoc('products', id, { status: 'INACTIVE', updatedAt: timestamp });
    }

    const totalProcessed = deletedIds.length + deactivatedIds.length;

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: 'LOCAL',
      action: 'BULK_DELETE_PRODUCTS',
      module: 'INVENTORY',
      referenceId: `BULK_${totalProcessed}`,
      before: productsToProcess.map(p => ({
        productId: p.productId,
        name: p.name,
        sku: p.sku,
        barcode: p.barcode,
        stock: p.stock,
        productType: p.productType
      })),
      after: { deletedIds, deactivatedIds },
      reason: `Penghapusan massal: ${deletedIds.length} dihapus permanen, ${deactivatedIds.length} dinonaktifkan (memiliki stok/riwayat transaksi).`
    });

    return { successCount: totalProcessed, deletedIds, deactivatedIds };
  }

  static async toggleStatus(productId: string, explicitUserId?: string): Promise<void> {
    const actor = await assertSessionRole(['OWNER', 'MANAGER'], explicitUserId);
    const product = await db.products.get(productId);
    if (!product) return;

    const newStatus = product.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
    const timestamp = new Date().toISOString();

    await db.products.update(productId, { 
      status: newStatus,
      updatedAt: timestamp
    });

    const updatedProduct = { ...product, status: newStatus, updatedAt: timestamp };

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: 'LOCAL',
      action: 'TOGGLE_PRODUCT_STATUS',
      module: 'INVENTORY',
      referenceId: productId,
      before: product,
      after: updatedProduct
    });

    // Direct update to Cloud Firestore
    await cloudUpdateDoc('products', productId, { status: newStatus, updatedAt: timestamp });
  }

  static async bulkAdjustPrice(
    productIds: string[],
    percentage: number,
    type: 'INCREASE' | 'DECREASE',
    explicitUserId?: string
  ): Promise<void> {
    const actor = await assertSessionRole(['OWNER', 'MANAGER'], explicitUserId);
    if (!Number.isFinite(percentage) || percentage <= 0 || (type === 'DECREASE' && percentage >= 100)) {
      throw new Error('Persentase penyesuaian harga tidak valid.');
    }

    const timestamp = new Date().toISOString();
    const factor = type === 'INCREASE' ? (1 + percentage / 100) : (1 - percentage / 100);

    for (const id of productIds) {
      const product = await db.products.get(id);
      if (!product) continue;

      const newPrice = Math.max(1, Math.round(product.normalPrice * factor));
      await db.products.update(id, {
        normalPrice: newPrice,
        updatedAt: timestamp
      });

      // Direct Cloud Firestore write (handles local mirror + sync queue)
      await cloudUpdateDoc('products', id, { normalPrice: newPrice, updatedAt: timestamp });
    }

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: 'LOCAL',
      action: 'BULK_PRICE_ADJUSTMENT',
      module: 'INVENTORY',
      referenceId: 'BULK',
      after: { productCount: productIds.length, percentage, type }
    });
  }

  static async bulkUpdateTags(params: {
    productIds: string[];
    tagsToAdd?: string[];
    tagsToRemove?: string[];
    userId?: string;
    role?: string;
  }): Promise<{ updatedCount: number }> {
    const actor = await assertSessionRole(['OWNER', 'MANAGER'], params.userId);
    const { productIds, tagsToAdd = [], tagsToRemove = [] } = params;
    if (!productIds || productIds.length === 0) return { updatedCount: 0 };

    const normalizedAdd = this.normalizeTags(tagsToAdd);
    const removeSet = new Set(this.normalizeTags(tagsToRemove));
    if (normalizedAdd.length === 0 && removeSet.size === 0) {
      return { updatedCount: 0 };
    }

    const timestamp = new Date().toISOString();
    let updatedCount = 0;

    for (const id of productIds) {
      const product = await db.products.get(id);
      if (!product) continue;

      const currentTags = this.normalizeTags(product.tags);
      const filtered = currentTags.filter(t => !removeSet.has(t));
      const nextTags = this.normalizeTags([...filtered, ...normalizedAdd]);

      await db.products.update(id, {
        tags: nextTags,
        updatedAt: timestamp
      });

      await cloudUpdateDoc('products', id, {
        tags: nextTags,
        updatedAt: timestamp
      });

      updatedCount++;
    }

    if (updatedCount > 0) {
      await AuditEngine.log({
        userId: actor.userId,
        role: actor.role,
        deviceId: 'LOCAL',
        action: 'BULK_TAG_UPDATE',
        module: 'INVENTORY',
        referenceId: `TAG_${updatedCount}`,
        after: { productCount: updatedCount, tagsToAdd: normalizedAdd, tagsToRemove: Array.from(removeSet) }
      });
    }

    return { updatedCount };
  }

  static async checkLowStock(): Promise<void> {
    const products = await db.products.filter(p => p.status === 'ACTIVE' && p.stock <= p.minimumStock).toArray();
    const todayLocal = getLocalDateString();
    
    for (const p of products) {
      const notificationId = `LOW_STOCK_${p.productId}_${todayLocal}`;
      const existing = await db.notifications.get(notificationId);
      
      if (!existing) {
        const notif = {
          notificationId,
          severity: 'WARNING' as const,
          referenceId: p.productId,
          message: `Stok Menipis! Produk ${p.name} sisa ${p.stock} ${p.baseUnit}. Segera lakukan restock.`,
          isRead: false,
          createdAt: new Date().toISOString()
        };

        await db.notifications.put(notif);
        
        // Direct Cloud Firestore write
        await cloudSetDoc('notifications', notificationId, notif);
      }
    }
  }
  
  static async checkPriceFluctuation(oldProduct: Product, oldHpp: number, newProduct: Product, newHpp: number): Promise<void> {
    if (!newProduct.priceAlertThreshold) return;
    
    if (oldHpp === 0) return; 
    
    const fluctuationPercent = Math.abs((newHpp - oldHpp) / oldHpp) * 100;
    
    if (fluctuationPercent >= newProduct.priceAlertThreshold) {
      const notificationId = `PRICE_ALERT_${newProduct.productId}_${new Date().getTime()}`;
      const notif = {
        notificationId,
        severity: 'URGENT' as const,
        referenceId: newProduct.productId,
        message: `Alert Harga! HPP ${newProduct.name} berfluktuasi ${fluctuationPercent.toFixed(1)}% (Rp ${oldHpp.toLocaleString()} -> Rp ${newHpp.toLocaleString()}).`,
        isRead: false,
        createdAt: new Date().toISOString()
      };
      
      await db.notifications.put(notif);
      
      // Direct Cloud Firestore write
      await cloudSetDoc('notifications', notificationId, notif);
    }
  }

  /**
   * Automatically converts a quantity from any unit (display or base) to the product's base unit.
   * E.g.:
   * - 2 BUNGKUS Magnum (baseUnit: BATANG, 1 BUNGKUS = 20 BATANG) -> 40 BATANG (factor: 20)
   * - 5 BATANG -> 5 BATANG (factor: 1)
   * Handles case-insensitive unit names and fallback cleanly.
   *
   * NON-STRICT low-level helper: satuan yang tidak dikenal dikembalikan
   * dengan isUnknownUnit: true (baseQty = quantity, faktor 1) agar
   * pemanggil bisa memutuskan sendiri. Jalur transaksional/inventaris
   * WAJIB memakai convertToBaseUnitStrict, bukan fungsi ini langsung.
   */
  static convertToBaseUnit(
    product: Product,
    quantity: number,
    unit?: string
  ): {
    baseQty: number;
    baseUnit: string;
    factor: number;
    unit: string;
    isUnknownUnit: boolean;
  } {
    const rawUnit = unit?.trim() || product.baseUnit || 'PCS';
    const baseUnit = product.baseUnit || 'PCS';

    // 1. Direct match with baseUnit
    if (rawUnit.toUpperCase() === baseUnit.toUpperCase()) {
      return {
        baseQty: quantity,
        baseUnit,
        factor: 1,
        unit: baseUnit,
        isUnknownUnit: false
      };
    }

    // 2. Look for matching rule in conversionRules
    const rules = product.conversionRules || [];
    const directRule = rules.find(
      r => r.toUnit.toUpperCase() === rawUnit.toUpperCase()
    );

    if (directRule && directRule.factor > 0) {
      return {
        baseQty: Number((quantity * directRule.factor).toFixed(4)),
        baseUnit,
        factor: directRule.factor,
        unit: directRule.toUnit,
        isUnknownUnit: false
      };
    }

    // 3. Inverse rule fallback (if fromUnit was stored as the display unit)
    const inverseRule = rules.find(
      r => r.fromUnit?.toUpperCase() === rawUnit.toUpperCase() && r.toUnit.toUpperCase() === baseUnit.toUpperCase()
    );

    if (inverseRule && inverseRule.factor > 0) {
      return {
        baseQty: Number((quantity * inverseRule.factor).toFixed(4)),
        baseUnit,
        factor: inverseRule.factor,
        unit: inverseRule.fromUnit,
        isUnknownUnit: false
      };
    }

    // 4. Unknown unit flag so callers can reject instead of silently assuming 1:1
    return {
      baseQty: quantity,
      baseUnit,
      factor: 1,
      unit: rawUnit,
      isUnknownUnit: true
    };
  }

  /**
   * Strict conversion helper for transactional & inventory mutations:
   * rejects unrecognized units that are not baseUnit or defined in conversionRules.
   */
  static convertToBaseUnitStrict(
    product: Product,
    quantity: number,
    unit?: string
  ): {
    baseQty: number;
    baseUnit: string;
    factor: number;
    unit: string;
  } {
    const res = this.convertToBaseUnit(product, quantity, unit);
    if (res.isUnknownUnit) {
      throw new Error(
        `Satuan "${res.unit}" tidak terdaftar pada konversi produk "${product.name}" (satuan dasar: ${res.baseUnit}).`
      );
    }
    return {
      baseQty: res.baseQty,
      baseUnit: res.baseUnit,
      factor: res.factor,
      unit: res.unit
    };
  }

  /**
   * Calculates the exact HPP/WAC for a specific selling unit.
   * Priority:
   * 1. If selling in baseUnit -> baseHpp
   * 2. If conversion rule has explicit manual HPP (rule.hpp > 0 and rule.isHppManual !== false when set) -> rule.hpp
   * 3. Auto-derived HPP from baseHpp * conversion.factor (rounded to nearest integer)
   */
  static calculateUnitHpp(
    product: Product,
    unit?: string,
    baseHppOverride?: number
  ): number {
    const baseHpp = Number(baseHppOverride ?? product.hpp ?? 0);
    const rawUnit = unit?.trim() || product.baseUnit || 'PCS';
    const baseUnit = product.baseUnit || 'PCS';

    // 1. Direct match with baseUnit
    if (rawUnit.toUpperCase() === baseUnit.toUpperCase()) {
      return Math.round(baseHpp);
    }

    const rules = product.conversionRules || [];
    const directRule = rules.find(
      r => r.toUnit.toUpperCase() === rawUnit.toUpperCase()
    );

    if (directRule) {
      if (directRule.isHppManual && directRule.hpp !== undefined && directRule.hpp >= 0) {
        return Math.round(directRule.hpp);
      }
      if (directRule.hpp !== undefined && directRule.hpp > 0 && directRule.isHppManual !== false) {
        return Math.round(directRule.hpp);
      }
      if (directRule.factor > 0) {
        return Math.round(baseHpp * directRule.factor);
      }
    }

    const inverseRule = rules.find(
      r => r.fromUnit?.toUpperCase() === rawUnit.toUpperCase() && r.toUnit.toUpperCase() === baseUnit.toUpperCase()
    );
    if (inverseRule && inverseRule.factor > 0) {
      if (inverseRule.hpp !== undefined && inverseRule.hpp > 0) {
        return Math.round(inverseRule.hpp);
      }
      return Math.round(baseHpp * inverseRule.factor);
    }

    // Batch 3 Grup A: satuan tanpa rule konversi bukan diam-diam HPP dasar
    // (faktor 1). Tolak agar HPP satuan yang salah tidak masuk snapshot
    // transaksi / laporan. Pemanggil yang memproses data historis massal
    // (integrity-service) menangkap error ini per item.
    throw new Error(
      `Satuan "${rawUnit}" tidak terdaftar pada konversi produk "${product.name}" (satuan dasar: ${baseUnit}); HPP satuan tidak dapat dihitung.`
    );
  }

  /**
   * Converts a quantity from base unit to a target display unit (e.g. 'BATANG' to 'BUNGKUS').
   * E.g.:
   * - 40 BATANG -> 2 BUNGKUS (factor: 20, remainder: 0 BATANG)
   * - 45 BATANG -> 2.25 BUNGKUS (2 whole BUNGKUS, 5 remainder BATANG)
   */
  static convertFromBaseUnit(
    product: Product,
    baseQuantity: number,
    targetUnit: string
  ): {
    displayQty: number;
    wholeUnits: number;
    remainderBaseQty: number;
    targetUnit: string;
    baseUnit: string;
    factor: number;
  } {
    const baseUnit = product.baseUnit || 'PCS';
    const cleanTarget = targetUnit.trim();

    if (cleanTarget.toUpperCase() === baseUnit.toUpperCase()) {
      return {
        displayQty: baseQuantity,
        wholeUnits: Math.floor(baseQuantity),
        remainderBaseQty: 0,
        targetUnit: baseUnit,
        baseUnit,
        factor: 1
      };
    }

    const rules = product.conversionRules || [];
    const rule = rules.find(r => r.toUnit.toUpperCase() === cleanTarget.toUpperCase());

    if (rule && rule.factor > 0) {
      const displayQty = Number((baseQuantity / rule.factor).toFixed(4));
      const wholeUnits = Math.floor(baseQuantity / rule.factor);
      const remainderBaseQty = Number((baseQuantity % rule.factor).toFixed(4));

      return {
        displayQty,
        wholeUnits,
        remainderBaseQty,
        targetUnit: rule.toUnit,
        baseUnit,
        factor: rule.factor
      };
    }

    // Batch 3 Grup A: satuan target tanpa rule konversi bukan diam-diam
    // faktor 1. Tolak agar konversi yang salah tidak merambat ke stok/HPP.
    throw new Error(
      `Satuan "${cleanTarget}" tidak terdaftar pada konversi produk "${product.name}" (satuan dasar: ${baseUnit}); konversi dari satuan dasar tidak dapat dihitung.`
    );
  }

  /**
   * Universal unit converter between any two arbitrary units defined on a product
   * (e.g., SLOP -> BUNGKUS, BUNGKUS -> BATANG, BATANG -> BUNGKUS).
   * Batch 3 Grup A: strict di kedua arah — satuan yang tidak terdaftar
   * melempar error (via convertToBaseUnitStrict / convertFromBaseUnit),
   * bukan diam-diam faktor 1.
   */
  static convertUnitQuantity(
    product: Product,
    quantity: number,
    fromUnit: string,
    toUnit: string
  ): {
    convertedQuantity: number;
    baseQty: number;
    fromUnit: string;
    toUnit: string;
    baseUnit: string;
  } {
    // 1. Convert source unit to base unit quantity
    const { baseQty } = this.convertToBaseUnitStrict(product, quantity, fromUnit);

    // 2. Convert base quantity to destination unit
    const { displayQty } = this.convertFromBaseUnit(product, baseQty, toUnit);

    return {
      convertedQuantity: displayQty,
      baseQty,
      fromUnit,
      toUnit,
      baseUnit: product.baseUnit || 'PCS'
    };
  }

  /**
   * Resolves base quantity for a product by ID or Product instance.
   */
  static async resolveBaseQuantity(
    productIdOrProduct: string | Product,
    quantity: number,
    unit?: string
  ): Promise<{
    product: Product;
    baseQty: number;
    baseUnit: string;
    factor: number;
    unit: string;
  }> {
    let product: Product | undefined;
    if (typeof productIdOrProduct === 'string') {
      product = await db.products.get(productIdOrProduct);
      if (!product) {
        throw new Error(`Produk dengan ID ${productIdOrProduct} tidak ditemukan.`);
      }
    } else {
      product = productIdOrProduct;
    }

    const conversion = this.convertToBaseUnitStrict(product, quantity, unit);

    return {
      product,
      ...conversion
    };
  }

  /**
   * Service layer function that automatically handles unit conversion between
   * display units and base units (e.g., 'bungkus' -> 'batang'), then accurately
   * decrements the inventory in the database and updates stock movements.
   */
  static async decrementInventory(params: {
    productId: string;
    quantity: number;
    unit?: string;
    movementType?: 'SALE_OUT' | 'DAMAGED_OUT' | 'LOST_OUT' | 'EXPIRED_OUT' | 'STOCK_OPNAME_OUT';
    referenceId?: string;
    transactionId?: string;
    reason?: string;
    userId?: string;
    deviceId?: string;
    segmentId?: 'WARUNG' | 'IKAN';
  }): Promise<{
    product: Product;
    previousStock: number;
    newStock: number;
    deductedBaseQty: number;
    baseUnit: string;
    unitUsed: string;
  }> {
    const product = await db.products.get(params.productId);
    if (!product) {
      throw new Error(`Produk dengan ID ${params.productId} tidak ditemukan.`);
    }

    const previousStock = product.stock ?? 0;
    const unitUsed = params.unit || product.baseUnit;

    // Automatic unit conversion to smallest denominator (base unit).
    // Batch 3 Grup A: strict — satuan tanpa rule konversi ditolak, bukan
    // diam-diam dianggap 1:1 sehingga stok terpotong salah.
    const { baseQty, baseUnit } = this.convertToBaseUnitStrict(
      product,
      Math.abs(params.quantity),
      unitUsed
    );

    // Record stock movement using StockService gateway (derives and updates stock)
    await StockService.recordMovement({
      productId: product.productId,
      movementType: params.movementType || 'SALE_OUT',
      qty: Math.abs(params.quantity),
      unit: unitUsed,
      baseQty,
      referenceId: params.referenceId || `dec_${uuidv4().substring(0, 8)}`,
      transactionId: params.transactionId,
      reason: params.reason || `Pengurangan stok otomatis (${params.quantity} ${unitUsed} -> ${baseQty} ${baseUnit})`,
      userId: params.userId || 'SYSTEM',
      deviceId: params.deviceId || 'LOCAL',
      segmentId: params.segmentId || (product.productType === 'FISH' ? 'IKAN' : 'WARUNG')
    });

    const refreshedProduct = await db.products.get(params.productId);
    const newStock = refreshedProduct?.stock ?? (previousStock - baseQty);

    return {
      product: refreshedProduct || product,
      previousStock,
      newStock,
      deductedBaseQty: baseQty,
      baseUnit,
      unitUsed
    };
  }

  /**
   * Auto-seeding disabled: inventory products and opening stock must always be entered manually.
   */
  static async ensureBaselineProductsAndStock(_userId: string = 'SYSTEM'): Promise<void> {
    return;
  }
}
