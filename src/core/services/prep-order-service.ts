import { db } from '@/core/database';
import { cloudSetDoc, cloudUpdateDoc, cloudDeleteDoc } from '@/core/firestore-realtime';
import { format } from 'date-fns';
import type { 
  PrepOrder, 
  PrepOrderItem, 
  PrepOrderStatus, 
  PrepOrderPriority, 
  PrepPaymentStatus,
  ScheduleCategory,
  ScheduleFulfillmentType
} from '@/core/types';

export class PrepOrderService {
  /**
   * Generate next order number, e.g. ORD-20261030-001 or SPK-20261030-001
   */
  static async generateOrderNumber(dateStr?: string, category?: ScheduleCategory): Promise<string> {
    const targetDate = dateStr || format(new Date(), 'yyyy-MM-dd');
    const prefixLetter = category === 'IKAN' ? 'IKN' : category === 'BUAH' ? 'BUH' : category === 'SEMBAKO' ? 'SBK' : 'ORD';
    const prefix = `${prefixLetter}-${targetDate.replace(/-/g, '')}`;
    
    try {
      const todayOrders = await db.prepOrders
        .where('scheduledDate')
        .equals(targetDate)
        .toArray();
      
      const nextSeq = (todayOrders.length + 1).toString().padStart(3, '0');
      return `${prefix}-${nextSeq}`;
    } catch {
      const rand = Math.floor(100 + Math.random() * 900);
      return `${prefix}-${rand}`;
    }
  }

  /**
   * Determine main category from order items if not explicitly set
   */
  static inferCategory(items: PrepOrderItem[], fallback: ScheduleCategory = 'IKAN'): ScheduleCategory {
    if (!items || items.length === 0) return fallback;
    const cats = new Set(items.map(it => it.category).filter(Boolean));
    if (cats.size === 1) return Array.from(cats)[0] as ScheduleCategory;
    if (cats.size > 1) return 'CAMPURAN';
    return fallback;
  }

  /**
   * Create a new preparation / pre-order task
   */
  static async createOrder(params: {
    scheduledDate: string;
    scheduledTime: string;
    category?: ScheduleCategory;
    fulfillmentType?: ScheduleFulfillmentType;
    customerName: string;
    customerPhone?: string;
    customerAddress?: string;
    deliveryFee?: number;
    priority?: PrepOrderPriority;
    items: Omit<PrepOrderItem, 'itemId'>[];
    paymentStatus?: PrepPaymentStatus;
    downPaymentAmount?: number;
    generalNotes?: string;
    assignedStaffName?: string;
    createdBy: string;
  }): Promise<PrepOrder> {
    const now = new Date().toISOString();
    const orderId = `po-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const category = params.category || this.inferCategory(params.items as PrepOrderItem[], 'IKAN');
    const orderNumber = await this.generateOrderNumber(params.scheduledDate, category);

    const items: PrepOrderItem[] = params.items.map((item, idx) => ({
      ...item,
      itemId: `item-${orderId}-${idx + 1}`,
      category: item.category || category,
      weightKg: Number(item.weightKg) || 0,
      quantityValue: Number(item.quantityValue) || Number(item.weightKg) || 1,
      quantityUnit: item.quantityUnit || 'KG',
      cleanScale: Boolean(item.cleanScale),
      cleanGills: Boolean(item.cleanGills),
      cleanGut: Boolean(item.cleanGut),
      cuttingStyle: item.cuttingStyle || 'UTUH',
      sizeSpec: item.sizeSpec || 'Standar',
      estimatedPrice: Number(item.estimatedPrice) || 0,
      fruitSpecs: item.fruitSpecs,
      sembakoSpecs: item.sembakoSpecs
    }));

    const totalWeightKg = items.reduce((sum, item) => sum + (Number(item.weightKg) || 0), 0);
    const totalQuantityPcs = items.reduce((sum, item) => sum + (item.quantityUnit === 'PCS' ? (Number(item.quantityValue) || 0) : 0), 0);
    const totalEstimatedPrice = items.reduce((sum, item) => sum + (Number(item.estimatedPrice) || 0), 0) + (Number(params.deliveryFee) || 0);

    const newOrder: PrepOrder = {
      orderId,
      orderNumber,
      category,
      fulfillmentType: params.fulfillmentType || 'PICKUP',
      customerName: params.customerName.trim(),
      customerPhone: params.customerPhone?.trim(),
      customerAddress: params.customerAddress?.trim(),
      deliveryFee: Number(params.deliveryFee) || 0,
      scheduledDate: params.scheduledDate,
      scheduledTime: params.scheduledTime || '09:00',
      priority: params.priority || 'NORMAL',
      status: 'PENDING',
      items,
      totalWeightKg,
      totalQuantityPcs,
      totalEstimatedPrice,
      paymentStatus: params.paymentStatus || 'UNPAID',
      downPaymentAmount: Number(params.downPaymentAmount) || 0,
      generalNotes: params.generalNotes?.trim(),
      assignedStaffName: params.assignedStaffName?.trim(),
      createdBy: params.createdBy,
      createdAt: now,
      updatedAt: now
    };

    // Direct write to Cloud Firestore (Realtime & Instant)
    await cloudSetDoc('prepOrders', orderId, newOrder);

    return newOrder;
  }

  /**
   * Update the status of an order directly in cloud
   */
  static async updateStatus(orderId: string, status: PrepOrderStatus, staffName?: string): Promise<void> {
    const existing = await db.prepOrders.get(orderId);

    const now = new Date().toISOString();
    const updates: Partial<PrepOrder> = {
      status,
      updatedAt: now
    };

    if (status === 'IN_PROGRESS' && !existing?.startedAt) {
      updates.startedAt = now;
      if (staffName) updates.assignedStaffName = staffName;
    } else if (status === 'READY') {
      updates.readyAt = now;
      if (staffName && !existing?.assignedStaffName) updates.assignedStaffName = staffName;
    } else if (status === 'COMPLETED') {
      updates.completedAt = now;
      updates.paymentStatus = 'PAID';
    }

    await cloudUpdateDoc('prepOrders', orderId, updates);
  }

  /**
   * Update order details directly in cloud
   */
  static async updateOrder(orderId: string, updates: Partial<PrepOrder>): Promise<void> {
    const existing = await db.prepOrders.get(orderId);

    const items = updates.items || existing?.items || [];
    const totalWeightKg = items.reduce((sum, item) => sum + (Number(item.weightKg) || 0), 0);
    const totalQuantityPcs = items.reduce((sum, item) => sum + (item.quantityUnit === 'PCS' ? (Number(item.quantityValue) || 0) : 0), 0);
    const totalEstimatedPrice = items.reduce((sum, item) => sum + (Number(item.estimatedPrice) || 0), 0) + (Number(updates.deliveryFee ?? existing?.deliveryFee) || 0);

    await cloudUpdateDoc('prepOrders', orderId, {
      ...updates,
      items,
      totalWeightKg,
      totalQuantityPcs,
      totalEstimatedPrice,
      updatedAt: new Date().toISOString()
    });
  }

  /**
   * Delete an order directly from cloud
   */
  static async deleteOrder(orderId: string): Promise<void> {
    await cloudDeleteDoc('prepOrders', orderId);
  }

  /**
   * Generate friendly WhatsApp notification text for customer
   */
  static getWhatsAppMessage(order: PrepOrder): string {
    const isPickup = order.fulfillmentType !== 'DELIVERY';
    const itemsList = order.items.map(it => {
      const qtyStr = it.quantityValue && it.quantityUnit 
        ? `${it.quantityValue} ${it.quantityUnit}` 
        : `${it.weightKg || 1} Kg`;
      return `- ${it.productName} (${qtyStr})`;
    }).join('\n');

    let msg = `Halo Kak ${order.customerName},\n\n`;
    if (order.status === 'READY') {
      if (isPickup) {
        msg += `Pesanan Anda di *Toko Sembako Riama* sudah *SIAP DIAMBIL* di toko!\n\n`;
      } else {
        msg += `Pesanan Anda di *Toko Sembako Riama* sudah siap dan sedang dipersiapkan untuk *DIKIRIM* ke alamat Anda!\n\n`;
      }
    } else {
      msg += `Konfirmasi pesanan Anda di *Toko Sembako Riama* (${order.orderNumber}):\n\n`;
    }

    msg += `*Detail Pesanan:*\n${itemsList}\n`;
    msg += `Waktu: ${order.scheduledDate} ${order.scheduledTime} WIB\n`;
    if (!isPickup && order.customerAddress) {
      msg += `Alamat Antar: ${order.customerAddress}\n`;
    }

    const remaining = (order.totalEstimatedPrice || 0) - (order.downPaymentAmount || 0);
    if (order.paymentStatus === 'PAID') {
      msg += `Status Pembayaran: *LUNAS*\n`;
    } else if (order.paymentStatus === 'DOWN_PAYMENT') {
      msg += `DP: Rp ${(order.downPaymentAmount || 0).toLocaleString('id-ID')} | Sisa Pelunasan: Rp ${remaining.toLocaleString('id-ID')}\n`;
    } else {
      msg += `Estimasi Total: Rp ${(order.totalEstimatedPrice || 0).toLocaleString('id-ID')} (Bayar saat pengambilan/sampai)\n`;
    }

    msg += `\nTerima kasih telah berbelanja di Toko Sembako Riama!`;
    return encodeURIComponent(msg);
  }

  /**
   * Calculate daily summary metrics with multi-category breakdown
   */
  static async getDailySummary(dateStr: string): Promise<{
    totalOrders: number;
    totalKg: number;
    totalPcs: number;
    pendingCount: number;
    inProgressCount: number;
    readyCount: number;
    completedCount: number;
    categoryCounts: {
      ikan: number;
      buah: number;
      sembako: number;
      campuran: number;
    };
    breakdown: Record<string, { qty: number; unit: string; category: string }>;
  }> {
    const orders = await db.prepOrders.where('scheduledDate').equals(dateStr).toArray();
    
    let totalKg = 0;
    let totalPcs = 0;
    let pendingCount = 0;
    let inProgressCount = 0;
    let readyCount = 0;
    let completedCount = 0;
    const categoryCounts = { ikan: 0, buah: 0, sembako: 0, campuran: 0 };
    const breakdown: Record<string, { qty: number; unit: string; category: string }> = {};

    orders.forEach(order => {
      if (order.status !== 'CANCELLED') {
        totalKg += order.totalWeightKg || 0;
        totalPcs += order.totalQuantityPcs || 0;
        
        const cat = (order.category || 'IKAN').toLowerCase() as 'ikan' | 'buah' | 'sembako' | 'campuran';
        if (categoryCounts[cat] !== undefined) {
          categoryCounts[cat]++;
        } else {
          categoryCounts.ikan++;
        }
      }

      if (order.status === 'PENDING') pendingCount++;
      else if (order.status === 'IN_PROGRESS') inProgressCount++;
      else if (order.status === 'READY') readyCount++;
      else if (order.status === 'COMPLETED') completedCount++;

      order.items?.forEach(item => {
        const key = item.productName || 'Produk';
        const qty = item.quantityValue || item.weightKg || 1;
        const unit = item.quantityUnit || (item.weightKg ? 'KG' : 'PCS');
        const cat = item.category || order.category || 'IKAN';

        if (!breakdown[key]) {
          breakdown[key] = { qty, unit, category: cat };
        } else {
          breakdown[key].qty += qty;
        }
      });
    });

    return {
      totalOrders: orders.filter(o => o.status !== 'CANCELLED').length,
      totalKg,
      totalPcs,
      pendingCount,
      inProgressCount,
      readyCount,
      completedCount,
      categoryCounts,
      breakdown
    };
  }

  /**
   * Auto-seeding disabled: scheduled orders must be entered manually.
   */
  static async seedInitialOrdersIfEmpty(): Promise<void> {
    return;
  }
}
