import type { Product, Customer, QtyPriceTier } from './types';

export interface CartItemPricingResult {
  unitPrice: number;
  subtotal: number;
  normalSubtotal: number;
  savings: number;
  appliedTierLabel?: string;
  priceSource: 'NORMAL' | 'RESELLER' | 'CUSTOMER_SPECIFIC';
}

export class PricingEngine {
  /**
   * Resolves the single-unit base price before customer multipliers.
   */
  static getUnitBasePrice(product: Product, unit: string): number {
    let basePrice = Number(product.normalPrice || 0);
    const normUnit = (unit || product.baseUnit || 'PCS').trim().toUpperCase();
    const normBase = (product.baseUnit || 'PCS').trim().toUpperCase();
    if (normUnit !== normBase) {
      const rules = product.conversionRules || [];
      const conversion = rules.find(
        r => (r.toUnit || '').trim().toUpperCase() === normUnit && Number(r.factor) > 0
      );
      if (conversion) {
        if (conversion.price !== undefined && Number(conversion.price) > 0) {
          basePrice = Number(conversion.price);
        } else {
          basePrice = basePrice * Number(conversion.factor);
        }
      } else {
        const inverse = rules.find(
          r =>
            (r.fromUnit || '').trim().toUpperCase() === normUnit &&
            (r.toUnit || '').trim().toUpperCase() === normBase &&
            Number(r.factor) > 0
        );
        if (inverse) {
          basePrice = basePrice * Number(inverse.factor);
        } else {
          // Batch 3 Grup A: satuan tanpa rule konversi tidak lagi diam-diam
          // dihargai 1:1 dengan harga satuan dasar. Tolak agar kesalahan
          // data master tidak menjadi harga jual yang salah.
          throw new Error(
            `Satuan "${unit}" tidak terdaftar pada konversi produk "${product.name}" (satuan dasar: ${product.baseUnit || 'PCS'}).`
          );
        }
      }
    }
    return Number.isFinite(basePrice) && basePrice > 0 ? basePrice : 0;
  }

  /**
   * Priority: RESELLER (when applicable) -> QTY_PRICE_TIER -> NORMAL
   */
  static calculateItemPrice(params: {
    product: Product;
    customer?: Customer;
    transactionType: 'SALE' | 'GAJIAN';
    unit: string;
  }): { price: number; priceSource: 'NORMAL' | 'RESELLER' | 'CUSTOMER_SPECIFIC' } {
    const { product, customer, transactionType, unit } = params;
    const basePrice = this.getUnitBasePrice(product, unit);

    if (customer?.isReseller) {
      if (transactionType === 'SALE' && product.resellerCashRule) {
        const discountPct = Math.min(100, Math.max(0, Number(product.resellerCashRule.discountPercent || 0)));
        return {
          price: Math.max(0, Math.round(basePrice * (1 - discountPct / 100))),
          priceSource: 'RESELLER'
        };
      }
      if (transactionType === 'GAJIAN' && product.resellerGajianRule) {
        const markupPct = Math.max(0, Number(product.resellerGajianRule.markupPercent || 0));
        return {
          price: Math.max(0, Math.round(basePrice * (1 + markupPct / 100))),
          priceSource: 'RESELLER'
        };
      }
    }

    if (transactionType === 'GAJIAN') {
      return {
        price: Math.ceil(basePrice),
        priceSource: 'NORMAL'
      };
    }

    return {
      price: Math.round(basePrice),
      priceSource: 'NORMAL'
    };
  }

  /**
   * Quantity-aware pricing engine:
   * - Exact match if admin defined a tier for the exact quantity (e.g. 3 BATANG = Rp 5.000, 4 BATANG = Rp 6.500)
   * - Otherwise uses minimum-cost DP decomposition across configured tiers + base unit price (supporting arbitrary quantities)
   * - Keeps integer Rupiah subtotal as the authoritative figure (prevents 5000/3 = 1666.67 rounding drift)
   */
  static calculateCartItemPricing(params: {
    product: Product;
    customer?: Customer;
    transactionType: 'SALE' | 'GAJIAN';
    unit: string;
    quantity: number;
  }): CartItemPricingResult {
    const { product, customer, transactionType, unit, quantity } = params;
    const normUnit = (unit || product.baseUnit || 'PCS').trim().toUpperCase() || 'PCS';
    const rawQty = Number(quantity || 0);
    const qty = Number.isFinite(rawQty) && rawQty > 0 ? rawQty : 0;
    const unitBasePrice = this.getUnitBasePrice(product, normUnit);

    let multiplier = 1;
    let priceSource: 'NORMAL' | 'RESELLER' | 'CUSTOMER_SPECIFIC' = 'NORMAL';
    if (customer?.isReseller) {
      if (transactionType === 'SALE' && product.resellerCashRule) {
        const discountPct = Math.min(100, Math.max(0, Number(product.resellerCashRule.discountPercent || 0)));
        multiplier = 1 - discountPct / 100;
        priceSource = 'RESELLER';
      } else if (transactionType === 'GAJIAN' && product.resellerGajianRule) {
        const markupPct = Math.max(0, Number(product.resellerGajianRule.markupPercent || 0));
        multiplier = 1 + markupPct / 100;
        priceSource = 'RESELLER';
      }
    }

    const rawNormalSubtotal = unitBasePrice * qty;
    let rawTierSubtotal = rawNormalSubtotal;
    let appliedTierLabel: string | undefined;

    const unitTiers: QtyPriceTier[] = (product.qtyPriceTiers || [])
      .filter(t => (t.unit || '').trim().toUpperCase() === normUnit && Number(t.qty) > 1 && Number(t.price) > 0)
      .map(t => ({
        unit: normUnit,
        qty: Math.round(Number(t.qty)),
        price: Number(t.price)
      }))
      .filter(t => t.qty > 1 && t.price > 0)
      .sort((a, b) => a.qty - b.qty);

    const isIntegerQty = qty > 1 && Math.abs(qty - Math.round(qty)) < 1e-6;
    if (unitTiers.length > 0 && isIntegerQty) {
      const intQty = Math.round(qty);

      // 1. Exact tier match configured by admin takes precedence
      const exactMatch = unitTiers.find(t => t.qty === intQty);
      if (exactMatch) {
        // Batch 3 Grup A: tier tidak boleh lebih mahal dari harga normal.
        // Tier lama yang sudah tersimpan dan lebih mahal TIDAK diubah harga
        // historisnya di database; saat dipakai, subtotal di-cap ke harga
        // normal (qty x harga satuan dasar) agar pelanggan tidak dirugikan.
        rawTierSubtotal = Math.min(exactMatch.price, rawNormalSubtotal);
        appliedTierLabel = `Paket ${intQty} ${normUnit}`;
      } else {
        // 2. Minimum-cost decomposition over tiers + 1-unit normal price
        // For huge quantities (> 2000), peel bulk multiples of the best unit-rate tier so DP remains fast and exact
        let bulkPacks = 0;
        let bulkTier: QtyPriceTier | null = null;
        let remQty = intQty;

        if (intQty > 2000) {
          const discountedTiers = unitTiers
            .filter(t => t.price / t.qty < unitBasePrice)
            .sort((a, b) => {
              const rateDiff = a.price / a.qty - b.price / b.qty;
              return Math.abs(rateDiff) > 1e-6 ? rateDiff : b.qty - a.qty;
            });

          if (discountedTiers.length > 0) {
            bulkTier = discountedTiers[0];
            const dpCap = Math.min(1500, intQty);
            if (bulkTier.qty <= 2000) {
              bulkPacks = Math.max(0, Math.floor((intQty - dpCap) / bulkTier.qty));
            } else {
              bulkPacks = Math.floor(intQty / bulkTier.qty);
            }
            remQty = intQty - bulkPacks * bulkTier.qty;
          } else {
            // Batch 7: tidak ada tier yang lebih murah dari harga normal
            // — jangan paksa remQty = 0 (dulu membuat DP kosong sehingga
            // subtotal jadi Rp0). Biarkan remQty = intQty agar DP di bawah
            // memilih harga normal per satuan dan subtotal kembali benar.
            remQty = intQty;
          }
        }

        if (remQty <= 4000) {
          const dp = new Array<number>(remQty + 1).fill(0);
          const choiceQty = new Array<number>(remQty + 1).fill(1);

          for (let q = 1; q <= remQty; q++) {
            let bestCost = dp[q - 1] + unitBasePrice;
            let bestStep = 1;

            for (const tier of unitTiers) {
              if (tier.qty <= q) {
                const candidateCost = dp[q - tier.qty] + tier.price;
                if (candidateCost < bestCost) {
                  bestCost = candidateCost;
                  bestStep = tier.qty;
                }
              }
            }

            dp[q] = bestCost;
            choiceQty[q] = bestStep;
          }

          const combinedCost = (bulkTier ? bulkPacks * bulkTier.price : 0) + dp[remQty];
          if (combinedCost < rawNormalSubtotal) {
            rawTierSubtotal = combinedCost;

            const counts = new Map<number, number>();
            if (bulkTier && bulkPacks > 0) {
              counts.set(bulkTier.qty, bulkPacks);
            }
            let cur = remQty;
            while (cur > 0) {
              const step = choiceQty[cur] || 1;
              counts.set(step, (counts.get(step) || 0) + 1);
              cur -= step;
            }

            const tierParts: string[] = [];
            const sortedSteps = Array.from(counts.keys()).sort((a, b) => b - a);
            for (const step of sortedSteps) {
              const count = counts.get(step) || 0;
              if (step === 1) {
                tierParts.push(`${count} ${normUnit}`);
              } else {
                tierParts.push(count > 1 ? `${count}× Paket ${step} ${normUnit}` : `Paket ${step} ${normUnit}`);
              }
            }
            appliedTierLabel = tierParts.join(' + ');
          }
        }
      }
    }

    let finalNormalSubtotal = Math.max(0, Math.round(rawNormalSubtotal * multiplier));
    let finalSubtotal = Math.max(0, Math.round(rawTierSubtotal * multiplier));

    if (transactionType === 'GAJIAN' && !customer?.isReseller) {
      finalNormalSubtotal = Math.max(0, Math.ceil(rawNormalSubtotal));
      finalSubtotal = Math.max(0, Math.ceil(rawTierSubtotal));
    }

    const savings = Math.max(0, finalNormalSubtotal - finalSubtotal);
    const effectiveUnitPrice = qty > 0
      ? Math.round(finalSubtotal / qty)
      : Math.max(0, Math.round(unitBasePrice * multiplier));

    return {
      unitPrice: effectiveUnitPrice,
      subtotal: finalSubtotal,
      normalSubtotal: finalNormalSubtotal,
      savings,
      ...(appliedTierLabel ? { appliedTierLabel } : {}),
      priceSource
    };
  }
}
