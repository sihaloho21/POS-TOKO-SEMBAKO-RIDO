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
      const conversion = product.conversionRules?.find(
        r => (r.toUnit || '').trim().toUpperCase() === normUnit
      );
      if (conversion && conversion.factor > 0) {
        if (conversion.price !== undefined && conversion.price > 0) {
          basePrice = Number(conversion.price);
        } else {
          basePrice = basePrice * Number(conversion.factor);
        }
      }
    }
    return basePrice;
  }

  /**
   * Priority: CUSTOMER_SPECIFIC -> RESELLER -> NORMAL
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
        return {
          price: basePrice * (1 - product.resellerCashRule.discountPercent / 100),
          priceSource: 'RESELLER'
        };
      }
      if (transactionType === 'GAJIAN' && product.resellerGajianRule) {
        return {
          price: basePrice * (1 + product.resellerGajianRule.markupPercent / 100),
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
      price: basePrice,
      priceSource: 'NORMAL'
    };
  }

  /**
   * Quantity-aware pricing engine:
   * - Exact match if admin defined a tier for the exact quantity (e.g. 3 BATANG = Rp 5.000, 4 BATANG = Rp 6.500)
   * - Otherwise uses minimum-cost DP decomposition across configured tiers + base unit price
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
    const qty = Math.max(0, Number(quantity || 0));
    const unitBasePrice = this.getUnitBasePrice(product, normUnit);

    let multiplier = 1;
    let priceSource: 'NORMAL' | 'RESELLER' | 'CUSTOMER_SPECIFIC' = 'NORMAL';
    if (customer?.isReseller) {
      if (transactionType === 'SALE' && product.resellerCashRule) {
        multiplier = 1 - product.resellerCashRule.discountPercent / 100;
        priceSource = 'RESELLER';
      } else if (transactionType === 'GAJIAN' && product.resellerGajianRule) {
        multiplier = 1 + product.resellerGajianRule.markupPercent / 100;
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
        rawTierSubtotal = exactMatch.price;
        appliedTierLabel = `Paket ${intQty} ${normUnit}`;
      } else if (intQty <= 5000) {
        // 2. Minimum-cost dynamic programming combination over tiers + 1-unit normal price
        const dp = new Array<number>(intQty + 1).fill(0);
        const choiceQty = new Array<number>(intQty + 1).fill(1);

        for (let q = 1; q <= intQty; q++) {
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

        if (dp[intQty] < rawNormalSubtotal) {
          rawTierSubtotal = dp[intQty];

          // Reconstruct applied breakdown summary
          const counts = new Map<number, number>();
          let rem = intQty;
          while (rem > 0) {
            const step = choiceQty[rem] || 1;
            counts.set(step, (counts.get(step) || 0) + 1);
            rem -= step;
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

    let finalNormalSubtotal = Math.round(rawNormalSubtotal * multiplier);
    let finalSubtotal = Math.round(rawTierSubtotal * multiplier);

    if (transactionType === 'GAJIAN' && !customer?.isReseller) {
      finalNormalSubtotal = Math.ceil(rawNormalSubtotal);
      finalSubtotal = Math.ceil(rawTierSubtotal);
    }

    const savings = Math.max(0, finalNormalSubtotal - finalSubtotal);
    const effectiveUnitPrice = qty > 0
      ? Math.round(finalSubtotal / qty)
      : Math.round(unitBasePrice * multiplier);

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
