import { db } from '../database';
import { v4 as uuidv4 } from 'uuid';
import type { 
  Bundle, 
  BundleComponent, 
  Product, 
  TransactionBundleComponentSnapshot 
} from '../types';
import { StockService, type StockShortage } from './stock-service';
import { ProductService } from './product-service';
import { AuditEngine } from '../audit-engine';
import { cloudSetDoc, cloudUpdateDoc, cloudDeleteDoc } from '../firestore-realtime';
import { assertSessionRole } from '../utils/security-guard';

export interface FlattenedBundleComponent {
  componentProductId: string;
  name: string;
  qtyPerBundle: number;
  totalQty: number;
  unit: string;
  wac: number;
  subtotalHpp: number;
  status: 'ACTIVE' | 'INACTIVE';
  isFromNestedBundle: boolean;
  parentBundleName?: string;
  availableStock?: number;
}

export class BundleService {
  /**
   * Check if adding candidateComponentId into targetBundleId would cause a circular reference.
   * e.g., Bundle A contains Bundle B, and Bundle B attempts to contain Bundle A.
   */
  static async hasCircularReference(
    targetBundleId: string,
    candidateComponentId: string,
    visited: Set<string> = new Set()
  ): Promise<boolean> {
    if (candidateComponentId === targetBundleId) {
      return true;
    }

    if (visited.has(candidateComponentId)) {
      return false;
    }
    visited.add(candidateComponentId);

    // Check if candidate is a bundle
    const candidateBundle = await db.bundles.get(candidateComponentId);
    if (!candidateBundle) {
      return false;
    }

    for (const comp of candidateBundle.components) {
      const compId = comp.componentProductId || comp.productId;
      if (!compId) continue;

      if (compId === targetBundleId) {
        return true;
      }

      const circular = await this.hasCircularReference(targetBundleId, compId, visited);
      if (circular) return true;
    }

    return false;
  }

  /**
   * Recursively flatten a bundle down to its leaf physical components.
   * Multiplies quantities through nested bundles.
   */
  static async flattenComponents(
    bundleId: string,
    parentMultiplier: number = 1,
    visited: Set<string> = new Set(),
    parentName?: string
  ): Promise<FlattenedBundleComponent[]> {
    if (visited.has(bundleId)) {
      throw new Error(`Circular reference terdeteksi pada Bundle ID: ${bundleId}`);
    }
    visited.add(bundleId);

    const bundle = await db.bundles.get(bundleId);
    if (!bundle) return [];

    const costs = await db.productCosts.toArray();
    const costMap = new Map(costs.map(c => [c.productId, c.hpp]));

    const flattened: FlattenedBundleComponent[] = [];

    for (const comp of bundle.components) {
      const compId = comp.componentProductId || comp.productId;
      if (!compId) continue;

      const qtyPerBundle = Number(comp.qtyPerBundle || comp.qty || 1);
      const effectiveQty = qtyPerBundle * parentMultiplier;

      // Check if this component is itself a bundle (nested bundle)
      const subBundle = await db.bundles.get(compId);
      if (subBundle) {
        const nestedFlattened = await this.flattenComponents(
          compId,
          effectiveQty,
          new Set(visited),
          subBundle.name
        );
        flattened.push(...nestedFlattened);
      } else {
        // Physical component — normalize quantity to baseUnit so WAC & stock deductions match base stock.
        // Batch 3 Grup A: strict — satuan komponen tanpa rule konversi
        // ditolak, bukan diam-diam 1:1 sehingga stok/HPP paket salah.
        // (Produk komponen yang sudah tidak ada di database tidak bisa
        // divalidasi; fallback qty apa adanya dipertahankan dan akan
        // gagal di validasi stok/penjualan berikutnya.)
        const product = await db.products.get(compId);
        const resolvedCompUnit = comp.unit || product?.baseUnit || 'PCS';
        const baseConversion = product
          ? ProductService.convertToBaseUnitStrict(product, effectiveQty, resolvedCompUnit)
          : { baseQty: effectiveQty, baseUnit: resolvedCompUnit, factor: 1, unit: resolvedCompUnit };
        const baseQtyTotal = baseConversion.baseQty;
        const baseQtyPerBundle = parentMultiplier > 0 ? Number((baseQtyTotal / parentMultiplier).toFixed(4)) : qtyPerBundle;
        const wac = costMap.get(compId) ?? product?.hpp ?? 0;
        const subtotalHpp = Number((baseQtyTotal * wac).toFixed(2));

        flattened.push({
          componentProductId: compId,
          name: product?.name || comp.nameSnapshot || 'Unknown Product',
          qtyPerBundle: baseQtyPerBundle,
          totalQty: baseQtyTotal,
          unit: product?.baseUnit || resolvedCompUnit,
          wac,
          subtotalHpp,
          status: product?.status || 'ACTIVE',
          isFromNestedBundle: !!parentName,
          parentBundleName: parentName
        });
      }
    }

    // Merge duplicate leaf components if any
    const mergedMap = new Map<string, FlattenedBundleComponent>();
    for (const item of flattened) {
      const existing = mergedMap.get(item.componentProductId);
      if (existing) {
        existing.totalQty += item.totalQty;
        existing.subtotalHpp = Number((existing.totalQty * existing.wac).toFixed(2));
      } else {
        mergedMap.set(item.componentProductId, { ...item });
      }
    }

    return Array.from(mergedMap.values());
  }

  /**
   * Calculate exact HPP of a bundle from component WAC at finalization.
   * HPP = SUM(componentQty * componentWACAtFinalization)
   */
  static async calculateBundleWac(bundleId: string): Promise<{
    totalHpp: number;
    breakdown: FlattenedBundleComponent[];
  }> {
    const breakdown = await this.flattenComponents(bundleId, 1);
    const totalHpp = breakdown.reduce((sum, item) => sum + item.subtotalHpp, 0);

    return {
      totalHpp: Number(totalHpp.toFixed(2)),
      breakdown
    };
  }

  /**
   * Calculate maximum available whole bundles from component stock.
   */
  static async getAvailableBundleStock(bundleId: string): Promise<number> {
    const components = await this.flattenComponents(bundleId, 1);
    if (components.length === 0) return 0;

    let minBundles = Infinity;

    for (const comp of components) {
      const available = await StockService.getDerivedStock(comp.componentProductId);
      if (comp.totalQty <= 0) continue;
      const canMake = Math.floor(available / comp.totalQty);
      if (canMake < minBundles) {
        minBundles = canMake;
      }
    }

    return minBundles === Infinity ? 0 : Math.max(0, minBundles);
  }

  /**
   * Validate bundle for sale:
   * - Inactive component check (strictly blocked for new bundle sales)
   * - Stock sufficiency check (blocked on normal flow, allowed with shortages if Owner override)
   */
  static async validateBundleForSale(
    bundleId: string,
    bundleQty: number = 1,
    allowInsufficientStock: boolean = false
  ): Promise<{
    valid: boolean;
    bundle?: Bundle;
    totalHpp: number;
    flattenedComponents: FlattenedBundleComponent[];
    shortages: StockShortage[];
    error?: string;
  }> {
    if (!Number.isFinite(bundleQty) || bundleQty <= 0) {
      return { valid: false, totalHpp: 0, flattenedComponents: [], shortages: [], error: 'Kuantitas paket harus lebih besar dari 0.' };
    }

    const bundle = await db.bundles.get(bundleId);
    if (!bundle) {
      return { valid: false, totalHpp: 0, flattenedComponents: [], shortages: [], error: 'Paket bundle tidak ditemukan.' };
    }

    if (bundle.status !== 'ACTIVE') {
      return { valid: false, bundle, totalHpp: 0, flattenedComponents: [], shortages: [], error: `Paket '${bundle.name}' sedang NONAKTIF.` };
    }

    const flattened = await this.flattenComponents(bundleId, bundleQty);

    // 1. Check for inactive components
    const inactiveComponents = flattened.filter(c => c.status === 'INACTIVE');
    if (inactiveComponents.length > 0) {
      const names = inactiveComponents.map(c => c.name).join(', ');
      return {
        valid: false,
        bundle,
        totalHpp: 0,
        flattenedComponents: flattened,
        shortages: [],
        error: `Paket '${bundle.name}' tidak dapat dijual karena komponen '${names}' berstatus NONAKTIF.`
      };
    }

    // 2. Check stock sufficiency for each component
    const shortages: StockShortage[] = [];
    for (const comp of flattened) {
      const available = await StockService.getDerivedStock(comp.componentProductId);
      comp.availableStock = available;
      if (available < comp.totalQty) {
        shortages.push({
          productId: comp.componentProductId,
          productName: `${comp.name} (Komponen Paket ${bundle.name})`,
          requestedBaseQty: comp.totalQty,
          availableStock: available,
          shortageQty: Number((comp.totalQty - available).toFixed(4))
        });
      }
    }

    const totalHpp = flattened.reduce((sum, c) => sum + c.subtotalHpp, 0);

    if (shortages.length > 0 && !allowInsufficientStock) {
      const details = shortages
        .map(s => `${s.productName} (Sisa: ${s.availableStock}, Butuh: ${s.requestedBaseQty})`)
        .join('; ');
      return {
        valid: false,
        bundle,
        totalHpp,
        flattenedComponents: flattened,
        shortages,
        error: `Stok komponen paket '${bundle.name}' tidak mencukupi: ${details}. Hubungi Owner jika ingin mengaktifkan override.`
      };
    }

    return {
      valid: true,
      bundle,
      totalHpp,
      flattenedComponents: flattened,
      shortages
    };
  }

  /**
   * Create an immutable snapshot of bundle component definitions and WAC for transaction persistence.
   * "Historical component definition disimpan pada transaction snapshot. Perubahan component tidak mengubah transaksi lama."
   */
  static async createBundleSnapshot(
    bundleId: string,
    bundleQty: number
  ): Promise<TransactionBundleComponentSnapshot[]> {
    const flattened = await this.flattenComponents(bundleId, bundleQty);

    return flattened.map(comp => ({
      componentProductId: comp.componentProductId,
      nameSnapshot: comp.name,
      qtyPerBundle: comp.qtyPerBundle,
      totalQty: comp.totalQty,
      unit: comp.unit,
      wacSnapshot: comp.wac,
      subtotalHpp: comp.subtotalHpp,
      isNestedBundle: comp.isFromNestedBundle
    }));
  }

  /**
   * Save (create or update) a bundle.
   * - Derives initial calculated HPP from component WAC
   * - Strictly prevents circular references
   * - Syncs to products table so it can be sold in POS
   * - Preserves historical transaction snapshots
   */
  static async saveBundle(params: {
    bundleId?: string;
    name: string;
    barcode?: string;
    price: number;
    components: BundleComponent[];
    status?: 'ACTIVE' | 'INACTIVE';
    userId?: string;
    role?: string;
    deviceId?: string;
  }): Promise<string> {
    const actor = await assertSessionRole(
      ['OWNER', 'MANAGER'],
      params.userId,
      'Akses ditolak: Hanya Owner atau Manager yang berwenang menyimpan paket bundle.'
    );

    const cleanName = (params.name || '').trim();
    if (!cleanName) {
      throw new Error('Nama paket bundle wajib diisi.');
    }
    const parsedPrice = Number(params.price);
    if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
      throw new Error('Harga jual paket bundle harus lebih besar dari Rp 0.');
    }
    if (!Array.isArray(params.components) || params.components.length === 0) {
      throw new Error('Paket bundle wajib memiliki minimal 1 komponen produk.');
    }

    const isNew = !params.bundleId;
    const bundleId = params.bundleId || uuidv4();
    const now = new Date().toISOString();

    // 1. Validate each component exists, qty > 0, unit valid, and no circular reference
    const normalizedComponents: BundleComponent[] = [];
    for (const c of params.components) {
      const compId = c.componentProductId || c.productId || '';
      if (!compId) {
        throw new Error('Komponen paket tidak memiliki ID produk yang valid.');
      }
      const compQty = Number(c.qtyPerBundle ?? c.qty ?? 0);
      if (!Number.isFinite(compQty) || compQty <= 0) {
        throw new Error(`Kuantitas komponen "${c.nameSnapshot || compId}" harus lebih dari 0.`);
      }
      const isCircular = await this.hasCircularReference(bundleId, compId);
      if (isCircular) {
        throw new Error(`Circular reference terdeteksi! Komponen ID '${compId}' tidak dapat dimasukkan ke dalam paket '${cleanName}'.`);
      }

      const compBundle = await db.bundles.get(compId);
      const compProd = await db.products.get(compId);
      if (!compBundle && !compProd) {
        throw new Error(`Produk komponen "${c.nameSnapshot || compId}" tidak ditemukan di database.`);
      }
      if (compProd && compProd.productType !== 'BUNDLE') {
        ProductService.convertToBaseUnitStrict(compProd, compQty, c.unit || compProd.baseUnit);
      }

      normalizedComponents.push({
        componentProductId: compId,
        productId: compId,
        qtyPerBundle: compQty,
        qty: compQty,
        unit: c.unit || compProd?.baseUnit || 'PCS',
        isNestedBundle: Boolean(c.isNestedBundle || compBundle),
        nestedBundleId: c.nestedBundleId,
        nameSnapshot: c.nameSnapshot || compProd?.name || compBundle?.name
      });
    }

    // 2. Barcode (Batch 3 Grup C): tolak duplikat dan jangan lagi pakai
    // default `BNDL-<Date.now>` yang bisa tabrakan/duplikat antar
    // perangkat atau dua simpan berurutan. Barcode default kini
    // deterministik dari bundleId (uuid): bundle yang sama selalu
    // menghasilkan barcode yang sama saat disimpan ulang, dan unik
    // antar bundle. Barcode lama produk dipertahankan (kompatibilitas
    // data lama). Validasi dilakukan SEBELUM ada tulis ke DB.
    const existingProductForBarcode = await db.products.get(bundleId);
    const cleanBarcode = (params.barcode || '').trim();
    let resolvedBarcode: string;
    if (cleanBarcode) {
      resolvedBarcode = cleanBarcode;
    } else if ((existingProductForBarcode?.barcode || '').trim()) {
      resolvedBarcode = (existingProductForBarcode!.barcode || '').trim();
    } else {
      const bundleKey = bundleId.replace(/-/g, '').slice(0, 8).toUpperCase();
      const usedBarcodes = new Set(
        (await db.products.toArray())
          .filter((p) => p.productId !== bundleId)
          .map((p) => (p.barcode || '').trim().toUpperCase())
          .filter(Boolean)
      );
      let candidate = `BNDL-${bundleKey}`;
      let suffix = 2;
      while (usedBarcodes.has(candidate.toUpperCase()) && suffix <= 100) {
        candidate = `BNDL-${bundleKey}-${suffix}`;
        suffix++;
      }
      if (usedBarcodes.has(candidate.toUpperCase())) {
        throw new Error(
          'Barcode otomatis paket bentrok dengan produk lain. Isi barcode paket secara manual dengan nilai yang unik.'
        );
      }
      resolvedBarcode = candidate;
    }
    // Tolak bila barcode (manual maupun default) sudah dipakai produk
    // lain — termasuk bentrok dengan barcode satuan di conversionRules.
    await ProductService.assertUniqueIdentifiers({
      productId: bundleId,
      barcode: resolvedBarcode,
    });

    const bundleRecord: Bundle = {
      bundleId,
      name: cleanName,
      price: Math.round(parsedPrice),
      components: normalizedComponents,
      status: params.status || 'ACTIVE',
      createdAt: isNew ? now : undefined,
      updatedAt: now
    };

    // Temporarily put in DB so calculateBundleWac can flatten components
    await db.bundles.put(bundleRecord);

    const { totalHpp } = await this.calculateBundleWac(bundleId);
    bundleRecord.calculatedHpp = totalHpp;
    await db.bundles.put(bundleRecord);

    // 3. Register or update in Products store & sync to Cloud Firestore
    const existingProduct = existingProductForBarcode;
    const productEntry: Product = {
      productId: bundleId,
      barcode: resolvedBarcode,
      name: cleanName,
      categoryId: 'BUNDLES',
      productType: 'BUNDLE',
      baseUnit: 'PAKET',
      saleUnits: ['PAKET'],
      conversionRules: [],
      normalPrice: Math.round(parsedPrice),
      hpp: totalHpp, // Derived HPP from component WAC
      minimumStock: 0,
      targetStock: 0,
      stock: 0, // Bundle does not have physical stock itself
      status: params.status || 'ACTIVE',
      createdAt: existingProduct?.createdAt || now,
      updatedAt: now
    };
    await cloudSetDoc('bundles', bundleId, bundleRecord);
    await cloudSetDoc('products', bundleId, productEntry);

    // 4. Audit Log
    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId || 'device-1',
      action: isNew ? 'CREATE_BUNDLE' : 'UPDATE_BUNDLE',
      module: 'INVENTORY',
      referenceId: bundleId,
      reason: `${isNew ? 'Membuat' : 'Memperbarui'} paket bundle ${cleanName} (HPP derived: Rp ${totalHpp.toLocaleString()})`,
      after: bundleRecord
    });

    return bundleId;
  }

  /**
   * Delete or deactivate bundle.
   */
  static async deleteBundle(params: {
    bundleId: string;
    userId?: string;
    role?: string;
    deviceId?: string;
  }): Promise<void> {
    const actor = await assertSessionRole(
      ['OWNER', 'MANAGER'],
      params.userId,
      'Akses ditolak: Hanya Owner atau Manager yang berwenang menghapus paket bundle.'
    );
    const existing = await db.bundles.get(params.bundleId);
    if (!existing) return;

    await cloudDeleteDoc('bundles', params.bundleId);

    // Set associated product to INACTIVE so it won't appear in POS
    await cloudUpdateDoc('products', params.bundleId, {
      status: 'INACTIVE',
      updatedAt: new Date().toISOString()
    }).catch(() => {});

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: params.deviceId || 'device-1',
      action: 'DELETE_BUNDLE',
      module: 'INVENTORY',
      referenceId: params.bundleId,
      reason: `Menonaktifkan/menghapus paket bundle ${existing.name}`,
      before: existing
    });
  }
}
