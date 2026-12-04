import { db } from '@/core/database';
import { cloudSetDoc, cloudUpdateDoc, cloudDeleteDoc } from '@/core/firestore-realtime';
import { AuditEngine } from '@/core/audit-engine';
import { assertSessionRole, assertOwnerSession } from '@/core/utils/security-guard';
import { StoreStatusService } from '@/core/services/store-status-service';
import { format } from 'date-fns';
import type {
  PrepOrder,
  PrepOrderItem,
  PrepOrderStatus,
  PrepOrderPriority,
  PrepPaymentStatus,
  ScheduleCategory,
  ScheduleFulfillmentType,
} from '@/core/types';

function getCurrentDeviceId(): string {
  return typeof localStorage !== 'undefined'
    ? localStorage.getItem('harapan_jaya_device_id') || 'device-local'
    : 'device-local';
}

export class PrepOrderService {
  /**
   * Generate next order number, e.g. IKN-20261030-001, without colliding on deleted orders
   */
  static async generateOrderNumber(dateStr?: string, category?: ScheduleCategory): Promise<string> {
    const targetDate = dateStr || format(new Date(), 'yyyy-MM-dd');
    const prefixLetter =
      category === 'IKAN' ? 'IKN' : category === 'BUAH' ? 'BUH' : category === 'SEMBAKO' ? 'SBK' : 'ORD';
    const prefix = `${prefixLetter}-${targetDate.replace(/-/g, '')}`;

    try {
      const todayOrders = await db.prepOrders.where('scheduledDate').equals(targetDate).toArray();
      let maxSeq = 0;
      for (const order of todayOrders) {
        const num = order.orderNumber || '';
        const match = num.match(/-(\d+)$/);
        if (match) {
          const parsed = parseInt(match[1], 10);
          if (Number.isFinite(parsed) && parsed > maxSeq) {
            maxSeq = parsed;
          }
        }
      }
      const nextSeq = (maxSeq + 1).toString().padStart(3, '0');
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
    const cats = new Set(items.map((it) => it.category).filter(Boolean));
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
    userId?: string;
  }): Promise<PrepOrder> {
    const actor = await assertSessionRole(
      ['OWNER', 'MANAGER', 'KASIR'],
      params.userId,
      'Akses ditolak: Anda harus login sebagai staf aktif untuk membuat jadwal pesanan.'
    );

    const isStoreOpen = await StoreStatusService.isStoreOpen();
    if (!isStoreOpen && actor.role !== 'OWNER') {
      throw new Error('Toko sedang berstatus TUTUP. Pembuatan jadwal pesanan baru oleh Non-Owner tidak diizinkan.');
    }

    const cleanCustomerName = (params.customerName || '').trim();
    if (!cleanCustomerName) {
      throw new Error('Nama pemesan wajib diisi.');
    }
    if (!params.scheduledDate) {
      throw new Error('Tanggal jadwal wajib diisi.');
    }
    if (!params.items || params.items.length === 0) {
      throw new Error('Minimal harus ada 1 item pesanan.');
    }

    const fulfillmentType: ScheduleFulfillmentType = params.fulfillmentType || 'PICKUP';
    const cleanAddress = (params.customerAddress || '').trim();
    if (fulfillmentType === 'DELIVERY' && !cleanAddress) {
      throw new Error('Alamat pengiriman wajib diisi untuk pesanan antar.');
    }

    const rawDeliveryFee = Number(params.deliveryFee ?? 0);
    if (!Number.isFinite(rawDeliveryFee) || rawDeliveryFee < 0) {
      throw new Error('Ongkos kirim tidak boleh bernilai negatif.');
    }
    const effectiveDeliveryFee = fulfillmentType === 'DELIVERY' ? rawDeliveryFee : 0;

    const now = new Date().toISOString();
    const orderId = `po-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const category = params.category || this.inferCategory(params.items as PrepOrderItem[], 'IKAN');
    const orderNumber = await this.generateOrderNumber(params.scheduledDate, category);

    const items: PrepOrderItem[] = params.items.map((item, idx) => {
      const cleanProductName = (item.productName || '').trim();
      if (!cleanProductName) {
        throw new Error(`Nama produk pada item #${idx + 1} wajib diisi.`);
      }
      const rawQty = Number(item.quantityValue ?? item.weightKg ?? 0);
      if (!Number.isFinite(rawQty) || rawQty <= 0) {
        throw new Error(`Jumlah item "${cleanProductName}" harus lebih besar dari 0.`);
      }
      const rawWeight = Number(item.weightKg ?? rawQty);
      if (!Number.isFinite(rawWeight) || rawWeight < 0) {
        throw new Error(`Berat item "${cleanProductName}" tidak valid.`);
      }
      const rawEstPrice = Number(item.estimatedPrice ?? 0);
      if (!Number.isFinite(rawEstPrice) || rawEstPrice < 0) {
        throw new Error(`Estimasi harga item "${cleanProductName}" tidak boleh negatif.`);
      }

      return {
        ...item,
        productName: cleanProductName,
        itemId: `item-${orderId}-${idx + 1}`,
        category: item.category || category,
        weightKg: rawWeight,
        quantityValue: rawQty,
        quantityUnit: item.quantityUnit || 'KG',
        cleanScale: Boolean(item.cleanScale),
        cleanGills: Boolean(item.cleanGills),
        cleanGut: Boolean(item.cleanGut),
        cuttingStyle: item.cuttingStyle || 'UTUH',
        sizeSpec: item.sizeSpec || 'Standar',
        estimatedPrice: rawEstPrice,
        fruitSpecs: item.fruitSpecs,
        sembakoSpecs: item.sembakoSpecs,
      };
    });

    const totalWeightKg = items.reduce((sum, item) => sum + (Number(item.weightKg) || 0), 0);
    const totalQuantityPcs = items.reduce(
      (sum, item) => sum + (item.quantityUnit === 'PCS' ? Number(item.quantityValue) || 0 : 0),
      0
    );
    const totalEstimatedPrice =
      items.reduce((sum, item) => sum + (Number(item.estimatedPrice) || 0), 0) + effectiveDeliveryFee;

    const paymentStatus: PrepPaymentStatus = params.paymentStatus || 'UNPAID';
    const rawDp = Number(params.downPaymentAmount ?? 0);
    if (!Number.isFinite(rawDp) || rawDp < 0) {
      throw new Error('Nominal uang muka (DP) tidak boleh negatif.');
    }
    const effectiveDp =
      paymentStatus === 'DOWN_PAYMENT' ? rawDp : paymentStatus === 'PAID' ? totalEstimatedPrice : 0;
    if (paymentStatus === 'DOWN_PAYMENT' && effectiveDp > totalEstimatedPrice && totalEstimatedPrice > 0) {
      throw new Error('Nominal DP tidak boleh melebihi estimasi total tagihan.');
    }

    const newOrder: PrepOrder = {
      orderId,
      orderNumber,
      category,
      fulfillmentType,
      customerName: cleanCustomerName,
      customerPhone: params.customerPhone?.trim(),
      customerAddress: fulfillmentType === 'DELIVERY' ? cleanAddress : undefined,
      deliveryFee: effectiveDeliveryFee,
      scheduledDate: params.scheduledDate,
      scheduledTime: params.scheduledTime || '09:00',
      priority: params.priority || 'NORMAL',
      status: 'PENDING',
      items,
      totalWeightKg,
      totalQuantityPcs,
      totalEstimatedPrice,
      paymentStatus,
      downPaymentAmount: effectiveDp,
      generalNotes: params.generalNotes?.trim(),
      assignedStaffName: params.assignedStaffName?.trim() || actor.name,
      createdBy: params.createdBy || actor.name,
      createdAt: now,
      updatedAt: now,
    };

    await cloudSetDoc('prepOrders', orderId, newOrder);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: getCurrentDeviceId(),
      action: 'CREATE_PREP_ORDER',
      module: 'SCHEDULE_TO_DO',
      referenceId: orderId,
      after: {
        orderNumber,
        customerName: cleanCustomerName,
        scheduledDate: newOrder.scheduledDate,
        totalEstimatedPrice,
      },
    }).catch(() => {});

    return newOrder;
  }

  /**
   * Update the status of an order directly in cloud
   */
  static async updateStatus(
    orderId: string,
    status: PrepOrderStatus,
    staffName?: string,
    actorUserId?: string
  ): Promise<void> {
    const actor = await assertSessionRole(
      ['OWNER', 'MANAGER', 'KASIR'],
      actorUserId,
      'Akses ditolak: Anda harus login sebagai staf aktif untuk memperbarui status pesanan.'
    );

    const existing = await db.prepOrders.get(orderId);
    if (!existing) {
      throw new Error('Jadwal pesanan tidak ditemukan.');
    }

    const ALLOWED_TRANSITIONS: Record<PrepOrderStatus, PrepOrderStatus[]> = {
      PENDING: ['IN_PROGRESS', 'READY', 'COMPLETED', 'CANCELLED'],
      IN_PROGRESS: ['PENDING', 'READY', 'COMPLETED', 'CANCELLED'],
      READY: ['IN_PROGRESS', 'COMPLETED', 'CANCELLED'],
      COMPLETED: [],
      CANCELLED: [],
    };
    if (existing.status !== status) {
      const allowedNext = ALLOWED_TRANSITIONS[existing.status] || [];
      if (!allowedNext.includes(status)) {
        throw new Error(
          `Transisi status tidak diizinkan: Pesanan berstatus "${existing.status}" tidak dapat diubah ke "${status}".`
        );
      }
    }

    const now = new Date().toISOString();
    const updates: Partial<PrepOrder> = {
      status,
      updatedAt: now,
    };

    if (status === 'IN_PROGRESS' && !existing.startedAt) {
      updates.startedAt = now;
      if (staffName || actor.name) updates.assignedStaffName = staffName || actor.name;
    } else if (status === 'READY') {
      updates.readyAt = now;
      if ((staffName || actor.name) && !existing.assignedStaffName) {
        updates.assignedStaffName = staffName || actor.name;
      }
    } else if (status === 'COMPLETED') {
      updates.completedAt = now;
    }

    await cloudUpdateDoc('prepOrders', orderId, updates);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: getCurrentDeviceId(),
      action: 'UPDATE_PREP_ORDER_STATUS',
      module: 'SCHEDULE_TO_DO',
      referenceId: orderId,
      before: { status: existing.status },
      after: { status, orderNumber: existing.orderNumber },
    }).catch(() => {});
  }

  /**
   * Update order details directly in cloud
   */
  static async updateOrder(
    orderId: string,
    updates: Partial<PrepOrder>,
    actorUserId?: string
  ): Promise<void> {
    const actor = await assertSessionRole(
      ['OWNER', 'MANAGER', 'KASIR'],
      actorUserId,
      'Akses ditolak: Anda harus login sebagai staf aktif untuk mengubah jadwal pesanan.'
    );

    const existing = await db.prepOrders.get(orderId);
    if (!existing) {
      throw new Error('Jadwal pesanan tidak ditemukan.');
    }

    const cleanCustomerName = (updates.customerName ?? existing.customerName ?? '').trim();
    if (!cleanCustomerName) {
      throw new Error('Nama pemesan wajib diisi.');
    }

    const fulfillmentType = updates.fulfillmentType ?? existing.fulfillmentType ?? 'PICKUP';
    const cleanAddress = (updates.customerAddress ?? existing.customerAddress ?? '').trim();
    if (fulfillmentType === 'DELIVERY' && !cleanAddress) {
      throw new Error('Alamat pengiriman wajib diisi untuk pesanan antar.');
    }

    const rawDeliveryFee = Number(updates.deliveryFee ?? existing.deliveryFee ?? 0);
    if (!Number.isFinite(rawDeliveryFee) || rawDeliveryFee < 0) {
      throw new Error('Ongkos kirim tidak boleh bernilai negatif.');
    }
    const effectiveDeliveryFee = fulfillmentType === 'DELIVERY' ? rawDeliveryFee : 0;

    const items = updates.items || existing.items || [];
    if (items.length === 0) {
      throw new Error('Minimal harus ada 1 item pesanan.');
    }

    const sanitizedItems = items.map((item, idx) => {
      const cleanName = (item.productName || '').trim();
      if (!cleanName) {
        throw new Error(`Nama produk pada item #${idx + 1} wajib diisi.`);
      }
      const rawQty = Number(item.quantityValue ?? item.weightKg ?? 0);
      if (!Number.isFinite(rawQty) || rawQty <= 0) {
        throw new Error(`Jumlah item "${cleanName}" harus lebih besar dari 0.`);
      }
      const rawPrice = Number(item.estimatedPrice ?? 0);
      if (!Number.isFinite(rawPrice) || rawPrice < 0) {
        throw new Error(`Estimasi harga item "${cleanName}" tidak boleh negatif.`);
      }
      return {
        ...item,
        productName: cleanName,
        quantityValue: rawQty,
        weightKg: Number(item.weightKg ?? rawQty) || 0,
        estimatedPrice: rawPrice,
      };
    });

    const totalWeightKg = sanitizedItems.reduce((sum, item) => sum + (Number(item.weightKg) || 0), 0);
    const totalQuantityPcs = sanitizedItems.reduce(
      (sum, item) => sum + (item.quantityUnit === 'PCS' ? Number(item.quantityValue) || 0 : 0),
      0
    );
    const totalEstimatedPrice =
      sanitizedItems.reduce((sum, item) => sum + (Number(item.estimatedPrice) || 0), 0) +
      effectiveDeliveryFee;

    const paymentStatus = updates.paymentStatus ?? existing.paymentStatus ?? 'UNPAID';
    const rawDp = Number(updates.downPaymentAmount ?? existing.downPaymentAmount ?? 0);
    if (!Number.isFinite(rawDp) || rawDp < 0) {
      throw new Error('Nominal DP tidak boleh bernilai negatif.');
    }
    const effectiveDp =
      paymentStatus === 'DOWN_PAYMENT' ? rawDp : paymentStatus === 'PAID' ? totalEstimatedPrice : 0;
    if (paymentStatus === 'DOWN_PAYMENT' && effectiveDp > totalEstimatedPrice && totalEstimatedPrice > 0) {
      throw new Error('Nominal DP tidak boleh melebihi estimasi total tagihan.');
    }

    await cloudUpdateDoc('prepOrders', orderId, {
      ...updates,
      customerName: cleanCustomerName,
      customerAddress: fulfillmentType === 'DELIVERY' ? cleanAddress : undefined,
      deliveryFee: effectiveDeliveryFee,
      paymentStatus,
      downPaymentAmount: effectiveDp,
      items: sanitizedItems,
      totalWeightKg,
      totalQuantityPcs,
      totalEstimatedPrice,
      updatedAt: new Date().toISOString(),
    });

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: getCurrentDeviceId(),
      action: 'UPDATE_PREP_ORDER',
      module: 'SCHEDULE_TO_DO',
      referenceId: orderId,
      before: {
        customerName: existing.customerName,
        scheduledDate: existing.scheduledDate,
        totalEstimatedPrice: existing.totalEstimatedPrice,
      },
      after: {
        customerName: cleanCustomerName,
        scheduledDate: updates.scheduledDate || existing.scheduledDate,
        totalEstimatedPrice,
      },
    }).catch(() => {});
  }

  /**
   * Delete an order directly from cloud (Owner Only)
   */
  static async deleteOrder(orderId: string, actorUserId?: string): Promise<void> {
    const actor = await assertOwnerSession(
      actorUserId,
      'Akses ditolak: Hanya OWNER yang dapat menghapus jadwal pesanan.'
    );
    const existing = await db.prepOrders.get(orderId);
    await cloudDeleteDoc('prepOrders', orderId);

    await AuditEngine.log({
      userId: actor.userId,
      role: actor.role,
      deviceId: getCurrentDeviceId(),
      action: 'DELETE_PREP_ORDER',
      module: 'SCHEDULE_TO_DO',
      referenceId: orderId,
      before: existing
        ? { orderNumber: existing.orderNumber, customerName: existing.customerName }
        : { orderId },
    }).catch(() => {});
  }

  /**
   * Generate friendly WhatsApp notification text for customer
   */
  static getWhatsAppMessage(order: PrepOrder): string {
    const isPickup = order.fulfillmentType !== 'DELIVERY';
    const itemsList = order.items
      .map((it) => {
        const qtyStr =
          it.quantityValue && it.quantityUnit
            ? `${it.quantityValue} ${it.quantityUnit}`
            : `${it.weightKg || 1} Kg`;
        return `- ${it.productName} (${qtyStr})`;
      })
      .join('\n');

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

    const remaining = Math.max(0, (order.totalEstimatedPrice || 0) - (order.downPaymentAmount || 0));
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

    orders.forEach((order) => {
      if (order.status === 'CANCELLED') return;

      totalKg += order.totalWeightKg || 0;
      totalPcs += order.totalQuantityPcs || 0;

      const cat = (order.category || 'IKAN').toLowerCase() as 'ikan' | 'buah' | 'sembako' | 'campuran';
      if (categoryCounts[cat] !== undefined) {
        categoryCounts[cat]++;
      } else {
        categoryCounts.ikan++;
      }

      if (order.status === 'PENDING') pendingCount++;
      else if (order.status === 'IN_PROGRESS') inProgressCount++;
      else if (order.status === 'READY') readyCount++;
      else if (order.status === 'COMPLETED') completedCount++;

      order.items?.forEach((item) => {
        const key = item.productName || 'Produk';
        const qty = item.quantityValue || item.weightKg || 1;
        const unit = item.quantityUnit || (item.weightKg ? 'KG' : 'PCS');
        const itemCat = item.category || order.category || 'IKAN';

        if (!breakdown[key]) {
          breakdown[key] = { qty, unit, category: itemCat };
        } else {
          breakdown[key].qty += qty;
        }
      });
    });

    return {
      totalOrders: orders.filter((o) => o.status !== 'CANCELLED').length,
      totalKg,
      totalPcs,
      pendingCount,
      inProgressCount,
      readyCount,
      completedCount,
      categoryCounts,
      breakdown,
    };
  }

  /**
   * Auto-seeding disabled: scheduled orders must be entered manually.
   */
  static async seedInitialOrdersIfEmpty(): Promise<void> {
    return;
  }
}
