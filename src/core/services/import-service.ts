import Papa from 'papaparse';
import { db } from '../database';
import type { Product, ProductType } from '../types';
import { ProductService } from './product-service';

export interface ImportResult {
  success: number;
  failed: number;
  errors: string[];
}

export class ImportService {
  static async importProductsFromCSV(file: File): Promise<ImportResult> {
    return new Promise((resolve) => {
      Papa.parse(file, {
        header: true,
        skipEmptyLines: true,
        complete: async (results) => {
          const result: ImportResult = {
            success: 0,
            failed: 0,
            errors: []
          };

          const seenBarcodes = new Set<string>();
          const seenSkus = new Set<string>();
          // Dedup nama (Batch 3 Grup C, sama seperti
          // ProductService.importFromCSV): case-insensitive + trim,
          // mencakup produk yang sudah ada di DB dan nama yang sudah
          // berhasil diimpor dari file ini. Baris duplikat nama gagal
          // dan tercatat di errors, bukan membuat produk kedua.
          // (productId tidak pernah diteruskan dari CSV di jalur ini —
          // productData dibangun eksplisit tanpa productId.)
          const seenNames = new Set(
            (await db.products.toArray())
              .map((p) => (p.name || '').trim().toLowerCase())
              .filter(Boolean)
          );
          const validTypes: ProductType[] = ['SEMBAKO', 'FISH', 'FRUIT', 'SIDE_PRODUCT', 'DIGITAL', 'BUNDLE', 'PACKAGE'];

          for (let i = 0; i < results.data.length; i++) {
            const row: any = results.data[i];
            try {
              const name = String(row.name || '').trim();
              if (!name) {
                throw new Error('Nama produk wajib diisi.');
              }
              const nameKey = name.toLowerCase();
              if (seenNames.has(nameKey)) {
                throw new Error(`Nama produk "${name}" sudah ada (duplikat nama). Baris dilewati.`);
              }

              const normalPriceVal = Number(row.normalPrice);
              if (!Number.isFinite(normalPriceVal) || normalPriceVal <= 0) {
                throw new Error('Harga jual (normalPrice) harus lebih dari 0.');
              }

              const stockVal = row.stock !== undefined && String(row.stock).trim() !== '' ? Number(row.stock) : 0;
              if (!Number.isFinite(stockVal) || stockVal < 0) {
                throw new Error('Stok tidak boleh negatif.');
              }

              const hppVal = row.hpp !== undefined && String(row.hpp).trim() !== '' ? Number(row.hpp) : 0;
              if (!Number.isFinite(hppVal) || hppVal < 0) {
                throw new Error('HPP tidak valid.');
              }
              if (stockVal > 0 && hppVal <= 0) {
                throw new Error('Stok awal > 0 wajib memiliki HPP > 0 (tidak boleh kosong/nol).');
              }

              const minimumStockVal = row.minimumStock !== undefined && String(row.minimumStock).trim() !== '' ? Number(row.minimumStock) : 0;
              const targetStockVal = row.targetStock !== undefined && String(row.targetStock).trim() !== '' ? Number(row.targetStock) : 0;
              if (!Number.isFinite(minimumStockVal) || minimumStockVal < 0 || !Number.isFinite(targetStockVal) || targetStockVal < 0) {
                throw new Error('Nilai minimumStock dan targetStock harus >= 0.');
              }

              const rawType = String(row.productType || 'SEMBAKO').trim().toUpperCase() as ProductType;
              if (!validTypes.includes(rawType)) {
                throw new Error(`Tipe produk tidak valid: "${row.productType}".`);
              }

              const baseUnit = String(row.baseUnit || 'PCS').trim().toUpperCase();
              if (!baseUnit) {
                throw new Error('Satuan dasar (baseUnit) wajib diisi.');
              }

              const barcode = row.barcode ? String(row.barcode).trim() : '';
              const sku = row.sku ? String(row.sku).trim() : '';
              if (barcode) {
                const key = barcode.toUpperCase();
                if (seenBarcodes.has(key)) {
                  throw new Error(`Barcode duplikat di dalam file CSV: "${barcode}".`);
                }
                seenBarcodes.add(key);
              }
              if (sku) {
                const skuKey = sku.toUpperCase();
                if (seenSkus.has(skuKey)) {
                  throw new Error(`SKU duplikat di dalam file CSV: "${sku}".`);
                }
                seenSkus.add(skuKey);
              }

              const rawTags = row.tags
                ? String(row.tags).split(/[;,]/).map((t: string) => t.trim().toUpperCase()).filter(Boolean)
                : [];

              const productData: Partial<Product> = {
                barcode,
                sku,
                name,
                categoryId: String(row.categoryId || 'GENERAL').trim() || 'GENERAL',
                productType: rawType,
                baseUnit,
                saleUnits: [baseUnit],
                conversionRules: [],
                normalPrice: normalPriceVal,
                hpp: hppVal,
                stock: stockVal,
                minimumStock: minimumStockVal,
                targetStock: targetStockVal,
                tags: rawTags,
                status: String(row.status || '').trim().toUpperCase() === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
              };

              await ProductService.saveProduct(productData, hppVal);
              seenNames.add(nameKey);
              result.success++;
            } catch (error: any) {
              result.failed++;
              result.errors.push(`Baris ${i + 1}: ${error.message}`);
            }
          }

          resolve(result);
        },
        error: (error) => {
          resolve({
            success: 0,
            failed: 0,
            errors: [error.message]
          });
        }
      });
    });
  }

  static downloadTemplate() {
    const csvContent =
      'name,barcode,sku,categoryId,productType,baseUnit,normalPrice,hpp,stock,minimumStock,targetStock,tags\n' +
      '"Beras Pandan 5kg",8991234567890,SKU-001,SEMBAKO,SEMBAKO,KG,75000,65000,100,10,50,"LEBARAN,PROMO"\n' +
      '"Telur Ayam",8990987654321,SKU-002,SEMBAKO,SEMBAKO,BUTIR,2000,1500,500,50,200,"HARIAN"';
    
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = "template_import_produk.csv";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }
}
