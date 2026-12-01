import { v4 as uuidv4 } from 'uuid';
import { db } from '../database';
import { cloudSetDoc, cloudUpdateDoc, cloudDeleteDoc } from '../firestore-realtime';
import type { Product } from '../types';
import { AuditEngine } from '../audit-engine';
import { StockService } from './stock-service';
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
          for (const row of results.data as any[]) {
            try {
              // Basic validation and formatting
              const productData: Partial<Product> = {
                ...row,
                normalPrice: Number(row.normalPrice || 0),
                stock: Number(row.stock || 0),
                minimumStock: Number(row.minimumStock || 0),
                targetStock: Number(row.targetStock || 0),
                priceAlertThreshold: row.priceAlertThreshold ? Number(row.priceAlertThreshold) : undefined,
                status: row.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
                tags: this.normalizeTags(row.tags)
              };

              const hpp = Number(row.hpp || 0);
              
              if (!productData.name) throw new Error('Missing name');
              
              await this.saveProduct(productData, hpp);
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

  static async saveProduct(formData: Partial<Product>, hpp?: number): Promise<string> {
    const isNew = !formData.productId;
    const productId = formData.productId || uuidv4();
    const timestamp = new Date().toISOString();

    const oldProduct = isNew ? undefined : await db.products.get(productId);
    const oldCost = isNew ? undefined : await db.productCosts.get(productId);

    // 1. Logic for SKU generation
    let sku = formData.sku;
    if (!sku) {
      const prefix = formData.productType?.substring(0, 3).toUpperCase() || 'PRO';
      const random = Math.floor(1000 + Math.random() * 9000);
      sku = `${prefix}-${random}`;
    }

    // 2. Barcode handling
    const barcode = formData.barcode || sku;
    const normalizedBaseUnit = (formData.baseUnit || 'PCS').trim().toUpperCase() || 'PCS';

    const initialFormStock = Number(formData.stock || 0);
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

    const finalProduct: Product = {
      ...(formData as Product),
      productId,
      sku,
      barcode,
      name: formData.name || 'Produk Tanpa Nama',
      categoryId: formData.categoryId || 'UNCATEGORIZED',
      productType: formData.productType || 'SEMBAKO',
      baseUnit: normalizedBaseUnit,
      status: formData.status || 'ACTIVE',
      normalPrice: Number(formData.normalPrice || 0),
      hpp: resolvedHpp,
      priceAlertThreshold: formData.priceAlertThreshold ? Number(formData.priceAlertThreshold) : undefined,
      stock: preservedExistingStock,
      minimumStock: Number(formData.minimumStock || 0),
      targetStock: Number(formData.targetStock || 0),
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
        userId: 'SYSTEM',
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
      userId: 'SYSTEM',
      role: 'SYSTEM',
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

  static async deleteProduct(productId: string): Promise<void> {
    const product = await db.products.get(productId);
    if (!product) return;
    
    // Track deleted product ID so baseline seeding will never resurrect this product
    try {
      const deletedSetting = await db.settings.get('deleted_product_ids');
      let ids: string[] = [];
      if (deletedSetting && Array.isArray(deletedSetting.ids)) {
        ids = deletedSetting.ids;
      }
      
      if (!ids.includes(productId)) {
        ids.push(productId);
        await db.settings.put({ id: 'deleted_product_ids', ids });
      }
    } catch (e) {
      console.warn('Failed to record deleted_product_ids:', e);
    }

    // Hard delete from core tables
    await db.products.delete(productId);
    await db.productCosts.delete(productId);
    
    // Also clean up stock movements to prevent orphaned ledger entries
    try {
      await db.stockMovements.where('productId').equals(productId).delete();
    } catch (e) {
      console.warn('Failed to clean up stock movements for deleted product:', e);
    }

    await AuditEngine.log({
      userId: 'SYSTEM',
      role: 'SYSTEM',
      deviceId: 'LOCAL',
      action: 'DELETE_PRODUCT',
      module: 'INVENTORY',
      referenceId: productId,
      before: product
    });

    // Direct deletion from Cloud Firestore
    await cloudDeleteDoc('products', productId);
    await cloudDeleteDoc('productCosts', productId);
  }

  static async bulkDeleteProducts(
    productIds: string[], 
    userId: string = 'SYSTEM', 
    role: string = 'OWNER'
  ): Promise<{ successCount: number; deletedIds: string[] }> {
    if (!productIds || productIds.length === 0) {
      return { successCount: 0, deletedIds: [] };
    }

    // 1. Fetch current products for audit trail
    const productsToDelete = await db.products.where('productId').anyOf(productIds).toArray();
    const foundIds = productsToDelete.map(p => p.productId);

    if (foundIds.length === 0) {
      return { successCount: 0, deletedIds: [] };
    }

    // 2. Track deleted product IDs in settings blacklist so initial seeders never resurrect them
    try {
      const deletedSetting = await db.settings.get('deleted_product_ids');
      let ids: string[] = [];
      if (deletedSetting && Array.isArray(deletedSetting.ids)) {
        ids = [...deletedSetting.ids];
      }
      for (const id of foundIds) {
        if (!ids.includes(id)) {
          ids.push(id);
        }
      }
      await db.settings.put({ id: 'deleted_product_ids', ids });
    } catch (e) {
      console.warn('Failed to record deleted_product_ids in bulkDeleteProducts:', e);
    }

    // 3. Delete from Dexie tables (products, productCosts, stockMovements)
    for (const id of foundIds) {
      await db.products.delete(id);
      await db.productCosts.delete(id);
      try {
        await db.stockMovements.where('productId').equals(id).delete();
      } catch (e) {
        console.warn('Failed to clean up stock movements for deleted product:', id, e);
      }
    }

    // 4. Record comprehensive audit log
    await AuditEngine.log({
      userId,
      role,
      deviceId: 'LOCAL',
      action: 'BULK_DELETE_PRODUCTS',
      module: 'INVENTORY',
      referenceId: `BULK_${foundIds.length}`,
      before: productsToDelete.map(p => ({
        productId: p.productId,
        name: p.name,
        sku: p.sku,
        barcode: p.barcode,
        stock: p.stock,
        productType: p.productType
      })),
      after: null,
      reason: `Bulk deletion of ${foundIds.length} inventory products (selected >= 2 items).`
    });

    // 5. Cloud Firestore live sync deletion
    for (const id of foundIds) {
      await cloudDeleteDoc('products', id);
      await cloudDeleteDoc('productCosts', id);
    }

    return { successCount: foundIds.length, deletedIds: foundIds };
  }

  static async toggleStatus(productId: string): Promise<void> {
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
      userId: 'SYSTEM',
      role: 'SYSTEM',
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

  static async bulkAdjustPrice(productIds: string[], percentage: number, type: 'INCREASE' | 'DECREASE'): Promise<void> {
    const timestamp = new Date().toISOString();
    const factor = type === 'INCREASE' ? (1 + percentage / 100) : (1 - percentage / 100);

    for (const id of productIds) {
      const product = await db.products.get(id);
      if (!product) continue;

      const newPrice = Math.round(product.normalPrice * factor);
      await db.products.update(id, {
        normalPrice: newPrice,
        updatedAt: timestamp
      });

      const updatedProduct = { ...product, normalPrice: newPrice, updatedAt: timestamp };

      // Direct Cloud Firestore write (handles local mirror + sync queue)
      await cloudUpdateDoc('products', id, { normalPrice: newPrice, updatedAt: timestamp });
    }

    await AuditEngine.log({
      userId: 'SYSTEM',
      role: 'SYSTEM',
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
    const { productIds, tagsToAdd = [], tagsToRemove = [], userId = 'SYSTEM', role = 'OWNER' } = params;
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
        userId,
        role,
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
    
    for (const p of products) {
      const notificationId = `LOW_STOCK_${p.productId}_${new Date().toISOString().split('T')[0]}`;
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
  } {
    const rawUnit = unit?.trim() || product.baseUnit || 'PCS';
    const baseUnit = product.baseUnit || 'PCS';

    // 1. Direct match with baseUnit
    if (rawUnit.toUpperCase() === baseUnit.toUpperCase()) {
      return {
        baseQty: quantity,
        baseUnit,
        factor: 1,
        unit: baseUnit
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
        unit: directRule.toUnit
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
        unit: inverseRule.fromUnit
      };
    }

    // 4. Fallback 1:1 if unit is unknown
    return {
      baseQty: quantity,
      baseUnit,
      factor: 1,
      unit: rawUnit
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

    return Math.round(baseHpp);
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

    return {
      displayQty: baseQuantity,
      wholeUnits: Math.floor(baseQuantity),
      remainderBaseQty: 0,
      targetUnit: cleanTarget,
      baseUnit,
      factor: 1
    };
  }

  /**
   * Universal unit converter between any two arbitrary units defined on a product
   * (e.g., SLOP -> BUNGKUS, BUNGKUS -> BATANG, BATANG -> BUNGKUS).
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
    const { baseQty } = this.convertToBaseUnit(product, quantity, fromUnit);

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

    const conversion = this.convertToBaseUnit(product, quantity, unit);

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

    // Automatic unit conversion to smallest denominator (base unit)
    const { baseQty, baseUnit } = this.convertToBaseUnit(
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
