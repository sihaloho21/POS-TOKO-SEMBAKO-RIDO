export type UserRole = 'OWNER' | 'KASIR';

export interface User {
  userId: string;
  name: string;
  email?: string;
  role: UserRole;
  pinHash?: string; // Legacy field only; website access uses Google Login exclusively
  status: 'ACTIVE' | 'INACTIVE';
  invitedFromId?: string;
  permissions?: string[]; // Granular permissions if needed
  createdAt: string;
  updatedAt: string;
}

export type ProductType = 'SEMBAKO' | 'FISH' | 'FRUIT' | 'SIDE_PRODUCT' | 'DIGITAL' | 'BUNDLE' | 'PACKAGE';

export interface UnitConversion {
  fromUnit: string;
  toUnit: string;
  factor: number; 
  price?: number; // Harga jual khusus untuk satuan ini (misal: 1 BUNGKUS = Rp 24.000 walau base BATANG Rp 1.500)
  hpp?: number; // WAC / HPP khusus untuk satuan ini (opsional, jika kosong otomatis dihitung dari HPP base * factor)
  isHppManual?: boolean; // Penanda apakah HPP satuan ini di-override manual oleh Owner
  barcode?: string; // Barcode khusus untuk kemasan satuan ini (misal barcode di bungkus rokok)
}

export type ConversionRule = UnitConversion;

export interface QtyPriceTier {
  unit: string;  // Satuan target (misal: BATANG, PCS, BUNGKUS)
  qty: number;   // Jumlah pembelian pada tingkatan ini (harus > 1, misal: 3, 4, 6)
  price: number; // Total harga jual paket dalam Rupiah untuk qty tersebut (misal: 5000)
}

export interface Product {
  productId: string;
  sku?: string;
  barcode: string;
  name: string;
  categoryId: string;
  productType: ProductType;
  baseUnit: string; 
  saleUnits: string[]; 
  conversionRules: UnitConversion[];
  qtyPriceTiers?: QtyPriceTier[];
  normalPrice: number;
  hpp: number;
  resellerCashRule?: { discountPercent: number };
  resellerGajianRule?: { markupPercent: number };
  minimumStock: number;
  targetStock: number;
  priceAlertThreshold?: number; // In percent, e.g., 10 for 10%
  stock: number; // In base unit
  status: 'ACTIVE' | 'INACTIVE';
  photoUrl?: string;
  tags?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ProductCost {
  productId: string;
  hpp: number;
  updatedAt: string;
}

export interface BundleComponent {
  componentProductId: string;
  productId?: string;
  qtyPerBundle: number;
  qty?: number;
  unit: string;
  isNestedBundle?: boolean;
  nestedBundleId?: string;
  nameSnapshot?: string;
}

export interface Bundle {
  bundleId: string;
  name: string;
  components: BundleComponent[];
  price: number;
  cashPrice?: number;
  gajianPrice?: number;
  status: 'ACTIVE' | 'INACTIVE';
  calculatedHpp?: number;
  createdAt?: string;
  updatedAt?: string;
}

export type GajianTempoType = 'TANGGAL_6_7' | 'SAME_DATE_NEXT_MONTH';

export interface Customer {
  customerId: string;
  name: string;
  phone?: string;
  address?: string;
  notes?: string;
  isReseller: boolean;
  creditLimit: number;
  defaultDueDateDays: number;
  gajianTempoType?: GajianTempoType; // 'TANGGAL_6_7' (default tgl 6-7) or 'SAME_DATE_NEXT_MONTH' (sama tanggal ambil bulan depan)
  gajianDate?: number; // 6 or 7, default 7 jika TANGGAL_6_7
  loyaltyPoints: number;
  status: 'ACTIVE' | 'INACTIVE';
  createdAt: string;
  updatedAt: string;
}

export interface Supplier {
  supplierId: string;
  name: string;
  phone?: string;
  address?: string;
  notes?: string;
  status: 'ACTIVE' | 'INACTIVE';
  createdAt: string;
  updatedAt: string;
}

export interface TransactionBundleComponentSnapshot {
  componentProductId: string;
  nameSnapshot: string;
  qtyPerBundle: number;
  totalQty: number;
  unit: string;
  wacSnapshot: number;
  subtotalHpp: number;
  isNestedBundle?: boolean;
}

export interface TransactionItem {
  productId: string;
  nameSnapshot: string;
  barcodeSnapshot: string;
  quantity: number; 
  baseQty?: number;
  unit: string;
  unitPrice: number;
  priceSource: 'NORMAL' | 'RESELLER' | 'CUSTOMER_SPECIFIC';
  discount: number;
  netPrice: number;
  subtotal: number;
  appliedTierLabel?: string;
  tierSavings?: number;
  hppSnapshot?: number; 
  isBundle?: boolean;
  isConsignment?: boolean;
  bundleComponentsSnapshot?: TransactionBundleComponentSnapshot[];
}

export type MoneyStorageId = 'WARUNG' | 'IKAN' | 'UANG_DIGITAL' | 'BUAH';

export interface Transaction {
  transactionId: string;
  receiptNumber: string;
  type: 'SALE' | 'GAJIAN' | 'RETURN' | 'VOID' | 'DIGITAL_SERVICE';
  status: 'COMPLETED' | 'PENDING' | 'VOIDED' | 'CANCELLED' | 'HOLD' | 'approval_pending';
  customerId?: string;
  cashierId: string;
  deviceId: string;
  shiftId: string;
  items: TransactionItem[];
  subtotal: number;
  discount: number; 
  total: number;
  paymentMethodId: string;
  moneyStorageId: MoneyStorageId;
  loyaltyPointsEarned: number;
  /**
   * Poin yang ditukar pelanggan untuk diskon pada transaksi ini
   * (Batch 3 Grup C). Dipotong atomik di dalam transaksi createSale;
   * 0 / undefined = tidak ada penukaran poin.
   */
  loyaltyPointsRedeemed?: number;
  /**
   * Poin tukar yang SUDAH dikembalikan ke pelanggan lewat void/retur
   * (follow-up Batch 3). Kumulatif; tidak pernah melebihi
   * loyaltyPointsRedeemed. Dipakai agar retur kedua/ketiga tidak
   * mengembalikan poin yang sama dua kali. 0 / undefined = belum ada
   * pengembalian poin tukar untuk transaksi ini.
   */
  loyaltyPointsRefunded?: number;
  clientTimestamp: string;
  serverTimestamp?: string;
  approvalStatus?: 'approval_pending' | 'APPROVED' | 'REJECTED';
  voidReason?: string;
  voidRequestedBy?: string;
  voidRequestedAt?: string;
  voidActionType?: 'VOID' | 'RETURN' | 'REFUND';
  originalTransactionId?: string;
  originalReceiptNumber?: string;
  returnReason?: string;
  authorizedBy?: string;
  isRestocked?: boolean;
  paidAmount?: number;
  remainingDebtAmount?: number;
  receivableId?: string;
  /**
   * Idempotensi penjualan (Batch 2 Grup A).
   * Dihasilkan pemanggil (POS) per percobaan checkout, atau dibuat di
   * TransactionEngine.createSale bila pemanggil tidak mengirimkannya.
   * Nilai ini juga dipakai sebagai batchId antrean sync penjualan ini,
   * sehingga seluruh dokumen penjualan (transaction + stockMovements +
   * financeEvents + receivables + receivablePayments) terkirim sebagai
   * satu batch atomik. Retry dengan key yang sama mengembalikan
   * transactionId yang sudah ada, bukan membuat penjualan baru.
   */
  idempotencyKey?: string;
}

export interface Receivable {
  receivableId: string;
  transactionId: string;
  customerId: string;
  totalAmount: number;
  paidAmount: number;
  remainingAmount: number;
  dueDate: string;
  status: 'OPEN' | 'PARTIAL' | 'PAID' | 'OVERDUE' | 'VOIDED';
  createdAt: string;
  notes?: string;
  updatedAt?: string;
  isStaffDebt?: boolean;
  sourceType?: 'POS_SALE' | 'GAJIAN' | 'SHIFT_DISCREPANCY' | 'DIRECT_CASH_ADVANCE';
  shiftId?: string;
  /** Kunci idempotensi pembuatan piutang (Batch 2 Grup A). Opsional, untuk dedup retry. */
  idempotencyKey?: string;
}

export interface ReceivablePayment {
  paymentId: string;
  receivableId: string;
  amount: number;
  paymentMethodId: string;
  moneyStorageId: MoneyStorageId;
  userId: string;
  timestamp: string;
  paymentDate?: string;
  notes?: string;
  deviceId?: string;
  shiftId?: string;
  financeEventId?: string;
  /** Kunci idempotensi pembayaran. Retry dengan key yang sama mengembalikan pembayaran yang sudah ada; pemanggil boleh memakai key deterministik (mis. bulkId + receivableId). */
  idempotencyKey?: string;
}

export interface Purchase {
  purchaseId: string;
  supplierId: string;
  invoiceNumber: string;
  status: 'DRAFT' | 'CONFIRMED' | 'PAID' | 'CANCELLED' | 'PAYABLE';
  items: PurchaseItem[];
  total: number;
  timestamp: string;
  createdAt: string;
}

export interface PurchaseItem {
  productId: string;
  quantity: number;
  unit: string;
  purchasePrice: number;
  discount: number;
  effectiveCost: number;
  total: number;
}

export interface FinanceEvent {
  financeEventId: string;
  amount: number;
  storageId: MoneyStorageId;
  direction: 'IN' | 'OUT';
  referenceId: string;
  referenceType: 'TRANSACTION' | 'PURCHASE' | 'RECEIVABLE_PAYMENT' | 'ADJUSTMENT' | 'EXPENSE' | 'CAPITAL' | 'PRIVE' | 'INTERNAL_TRANSFER' | 'SERVICE_REVENUE' | 'MDR_COST' | 'VOID' | 'RETURN' | 'POTONG_GAJI';
  description?: string;
  userId: string;
  deviceId: string;
  shiftId?: string;
  isNonCash?: boolean;
  timestamp: string;
  /** Kunci idempotensi event kas (Batch 2 Grup A). Opsional, untuk dedup retry. */
  idempotencyKey?: string;
}

export type StockMovementType =
  | 'OPENING_BALANCE'
  | 'PURCHASE_IN'
  | 'SALE_OUT'
  | 'SALE_RETURN_IN'
  | 'BUNDLE_COMPONENT_OUT'
  | 'BUNDLE_RETURN_COMPONENT_IN'
  | 'STOCK_OPNAME_IN'
  | 'STOCK_OPNAME_OUT'
  | 'DAMAGED_OUT'
  | 'LOST_OUT'
  | 'EXPIRED_OUT'
  | 'FISH_DEAD_OUT'
  | 'ADJUSTMENT_IN'
  | 'ADJUSTMENT_OUT'
  | 'VOID_REVERSAL_IN'
  | 'VOID_REVERSAL_OUT'
  | 'SUPPLIER_RETURN_OUT'
  | 'OTHER_VALIDATED_MOVEMENT';

export type StockAdjustmentReason =
  | 'Rusak'
  | 'Hilang'
  | 'Kadaluarsa'
  | 'Ikan mati/tidak layak jual'
  | 'Buah busuk / rusak'
  | 'Susut timbangan alami'
  | 'Sortir afkir'
  | 'Kesalahan stok opname'
  | 'Salah Input'
  | 'Lainnya';

export interface StockMovement {
  stockMovementId: string;
  productId: string;
  referenceId: string;
  transactionId?: string;
  movementType: StockMovementType;
  qty: number;
  unit: string;
  baseQty: number;
  segmentId: 'WARUNG' | 'IKAN' | 'BUAH' | string;
  clientTimestamp: string;
  serverTimestamp?: string | null;
  deviceId: string;
  userId: string;
  reason: string;
  costSnapshot?: number;
  createdAt: string;
  /** Kunci idempotensi pergerakan stok (Batch 2 Grup A). Retry dengan key yang sama mengembalikan movement yang sudah ada. */
  idempotencyKey?: string;

  // Backward compatibility fields
  quantity?: number;
  type?: 'IN' | 'OUT' | 'ADJUST';
  referenceType?: string;
  timestamp?: string;
}

export interface AuditLog {
  auditId: string;
  timestamp: string;
  userId: string;
  role: string;
  deviceId: string;
  action: string;
  module: string;
  referenceId?: string;
  before?: any;
  after?: any;
  reason?: string;
  prevHash?: string;
  hash?: string;
}

export interface BusinessConflict {
  conflictId: string;
  type: 'STOCK_CONFLICT' | 'STOCK_PENDING_REVIEW' | 'PRICE_CONFLICT' | 'STORE_STATUS_CONFLICT' | 'CONFIG_CONFLICT' | 'SHIFT_DISCREPANCY' | 'SYNC_CONFLICT';
  entityType: string;
  entityId: string;
  deviceId: string;
  userId: string;
  timestamp: string;
  details: any;
  status: 'PENDING' | 'RESOLVED' | 'REJECTED';
  resolvedBy?: string;
  resolvedAt?: string;
}

export interface Notification {
  notificationId: string;
  severity: 'URGENT' | 'WARNING' | 'INFO';
  referenceId?: string;
  message: string;
  isRead: boolean;
  createdAt: string;
}

export interface StockOpnameItem {
  productId: string;
  nameSnapshot: string;
  expectedQty: number;
  physicalQty: number;
}

export interface StockOpname {
  opnameId: string;
  status: 'DRAFT' | 'FINALIZING' | 'COMPLETED';
  createdBy: string;
  deviceId: string;
  items: StockOpnameItem[];
  finalizedBy?: string;
  finalizedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type StoreStatus = 'BUKA' | 'TUTUP';

export interface StoreStatusConfig {
  id: 'store_status';
  status: StoreStatus;
  updatedAt: string;
  updatedBy: string;
  openedAt?: string;
  closedAt?: string;
  closedReason?: string;
  discrepancyApprovalThreshold: number; // e.g. Rp 25.000
}

export interface CashierShift {
  shiftId: string;
  userId: string;
  deviceId: string;
  deviceIds?: string[]; // Multiple devices used in this shift
  startTime: string;
  endTime?: string;
  startingCash: number;
  startingCashBills?: number;
  startingCashCoins?: number;
  expectedCash?: number;
  actualCash?: number;
  discrepancy?: number;
  discrepancyReason?: string;
  discrepancyApprovalStatus?: 'PENDING' | 'APPROVED' | 'INVESTIGATION_REQUESTED' | 'CHARGED_TO_CASHIER' | 'STORE_EXPENSE' | 'REJECTED';
  discrepancyApprovedBy?: string;
  discrepancyApprovedAt?: string;
  discrepancyResolvedBy?: string;
  discrepancyResolvedAt?: string;
  discrepancyResolutionNotes?: string;
  staffReceivableId?: string;
  cashDenominations?: Record<string, number>;
  investigationNotes?: string;
  investigationRequestedBy?: string;
  investigationRequestedAt?: string;
  reconciliationEventId?: string;
  totalTransactionCount?: number;
  totalSales?: number;
  cashIn?: number;
  cashOut?: number;
  paymentBreakdown?: Record<string, number>;
  storageBreakdown?: Record<string, number>;
  startNotes?: string;
  endNotes?: string;
  notes?: string;
  status: 'OPEN' | 'CLOSED';
}

export interface SyncQueueItem {
  queueId?: number;
  entityType: string;
  entityId: string;
  action: 'CREATE' | 'UPDATE' | 'DELETE';
  payload: any;
  status: 'PENDING' | 'SYNCING' | 'FAILED' | 'SYNCED' | 'CONFLICT';
  retryCount: number;
  lastError?: string;
  nextRetryAt?: string;
  baseUpdatedAt?: string;
  createdAt: string;
  /**
   * Batch atomik sync cloud (Batch 2 Grup A).
   * Semua item antrean dari satu penjualan membawa batchId yang sama
   * (= idempotencyKey penjualan) dan dikirim SyncEngine sebagai satu
   * Firestore writeBatch. Item tanpa batchId (antrean lama & koleksi
   * master) tetap disinkronkan satu per satu seperti sebelumnya.
   */
  batchId?: string;
  /** Kunci idempotensi record yang diantrekan (Batch 2 Grup A). Dipakai untuk dedup retry di sisi lokal. */
  idempotencyKey?: string;
}

export type DigitalServiceType = 'PULSA' | 'PAKET_DATA' | 'TOKEN_LISTRIK' | 'TOPUP' | 'TRANSFER' | 'TARIK_TUNAI';

export interface DigitalFeeTier {
  id: string;
  minAmount: number;
  maxAmount: number; // 0 or Infinity means no upper limit (e.g. 100k+)
  feeAmount: number;
  label?: string;
}

export type DigitalPricingModel = 'FLAT' | 'TIERED';

export interface DigitalServiceConfigItem {
  serviceType: DigitalServiceType;
  label: string;
  pricingModel: DigitalPricingModel;
  flatFee: number;
  tiers: DigitalFeeTier[];
  fallbackFee: number;
  isEnabled: boolean;
  updatedAt?: string;
  updatedBy?: string;
}

export interface DigitalFeeSettings {
  id: 'digital_fee_settings';
  configs: Record<DigitalServiceType, DigitalServiceConfigItem>;
  allowCashierManualOverride: boolean;
  updatedAt: string;
  updatedBy: string;
}

export interface DigitalService {
  serviceId: string;
  transactionId: string;
  serviceType: DigitalServiceType;
  customerReference: string;
  principal: number;
  fee: number;
  total: number;
  providerReference?: string;
  status: 'PENDING' | 'SUCCESS' | 'FAILED';
  createdAt?: string;
  timestamp?: string;
}

export interface PaymentMethod {
  id: string;
  name: string;
  type: 'CASH' | 'QRIS' | 'CARD' | 'TRANSFER';
  mdrPercent: number;
  status: 'ACTIVE' | 'INACTIVE';
}

export interface ReceiptSettings {
  id: string; // 'current'
  storeName: string;
  address: string;
  phone: string;
  logoUrl?: string;
  headerMessage?: string;
  footerMessage: string;
  showPoints: boolean;
  showSavings: boolean;
  paperWidth: '58mm' | '80mm';
}

export interface LoyaltyEvent {
  loyaltyEventId: string;
  customerId: string;
  /**
   * REFUND = pengembalian poin yang dulu ditukar (REDEEM) karena
   * transaksinya di-void/diretur. Poin REFUND selalu positif
   * (poin kembali ke saldo). Lihat LoyaltyEngine.refundRedeemedPointsInTx.
   */
  type: 'EARN' | 'REDEEM' | 'REVERSAL' | 'REFUND';
  points: number;
  referenceId: string; // transactionId or redeemId
  referenceType: 'TRANSACTION' | 'REDEEM' | 'ADJUSTMENT';
  timestamp: string;
  notes?: string;
}

export type MemberTierColorScheme = 'BRONZE' | 'SILVER' | 'GOLD' | 'PLATINUM' | 'EMERALD' | 'BLUE' | 'ROSE';

export interface MemberTierConfig {
  id: string;
  name: string;
  minThreshold: number; // Minimal akumulasi poin atau belanja rupiah
  discountPercent: number; // Diskon belanja (%)
  colorScheme: MemberTierColorScheme;
  perks: string[];
}

export interface LoyaltySettingsConfig {
  id: 'loyalty';
  isEnabled: boolean;
  pointsPerAmount: number; // Misal Rp 10.000 per 1 poin
  pointRedemptionValue: number; // Misal 1 poin = Rp 100
  minRedemptionPoints: number; // Misal minimal 50 poin untuk redeem
  qualificationBasis: 'LIFETIME_POINTS' | 'LIFETIME_SPEND';
  excludeReseller: boolean;
  tiers: MemberTierConfig[];
  updatedAt: string;
  updatedBy?: string;
}

export interface PayLaterBill {
  billId: string;
  purchaseId: string;
  supplierId: string;
  totalAmount: number;
  tenor: 1 | 3;
  status: 'ACTIVE' | 'PAID' | 'CANCELLED';
  createdAt: string;
}

export interface PayLaterInstallment {
  installmentId: string;
  billId: string;
  amount: number;
  dueDate: string;
  status: 'PENDING' | 'PAID';
  paidAt?: string;
  moneyStorageId?: MoneyStorageId;
  financeEventId?: string;
}

export interface PayrollBonusItem {
  categoryId: string;
  categoryName: string;
  amount: number;
  notes?: string;
}

export type PayrollPaymentMethod = 'CASH_WARUNG' | 'CASH_IKAN' | 'TRANSFER' | 'DIGITAL';

export interface PayrollRecord {
  id: string;
  employeeId?: string;
  employeeName: string;
  periodMonth: number; // 1 - 12
  periodYear: number;
  paymentDate: string; // YYYY-MM-DD
  baseSalary: number;
  bonuses: PayrollBonusItem[];
  totalBonus: number;
  deductions: number;
  totalAmount: number; // baseSalary + totalBonus - deductions
  paymentMethod: PayrollPaymentMethod;
  notes?: string;
  isBackdated: boolean;
  affectCashBalance: boolean;
  financeEventId?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface BonusCategory {
  id: string;
  name: string;
  description?: string;
  isSystem: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt?: string;
}

export type PrepOrderStatus = 'PENDING' | 'IN_PROGRESS' | 'READY' | 'COMPLETED' | 'CANCELLED';
export type PrepOrderPriority = 'NORMAL' | 'URGENT' | 'VIP_EVENT';
export type PrepPaymentStatus = 'UNPAID' | 'DOWN_PAYMENT' | 'PAID';
export type PrepCuttingStyle = 'UTUH' | 'BELAH_BAKAR' | 'POTONG_2' | 'POTONG_3' | 'POTONG_4' | 'KERAT_GORENG' | 'FILLET' | 'CUSTOM';

export type ScheduleCategory = 'IKAN' | 'BUAH' | 'SEMBAKO' | 'CAMPURAN';
export type ScheduleFulfillmentType = 'PICKUP' | 'DELIVERY';
export type ScheduleQuantityUnit = 'KG' | 'PCS' | 'DUS' | 'SAK' | 'IKAT' | 'KERANJANG' | 'PAKET';

export interface FruitSpecs {
  ripeness?: 'MATANG_POHON' | 'MENGKAL' | 'SETENGAH_MATANG' | 'MENTAH' | 'SIAP_KONSUMSI';
  grade?: 'SUPER_A' | 'GRADE_B' | 'STANDARD' | 'JUMBO';
  packaging?: 'KANTONG_PLASTIK' | 'MIKA_BUAH' | 'KERANJANG_PARCEL' | 'KARTON_DUS' | 'CUSTOM';
  notes?: string;
}

export interface SembakoSpecs {
  packagingType?: 'REPACK_ECER' | 'SAK_UTUH' | 'DUS_UTUH' | 'PAKET_BANSOS_SEDEKAH' | 'CUSTOM';
  repackSpec?: string; // e.g. "Repack 1kg x 20 bks", "Timbang gula 1/2 kg"
  sealCheck?: boolean; // Pastikan segel utuh & tanggal expired aman
  notes?: string;
}

export interface PrepOrderItem {
  itemId: string;
  productName: string;
  productId?: string;
  category?: ScheduleCategory;
  weightKg?: number;
  quantityValue?: number; // e.g. 5 (kg) or 10 (pcs) or 2 (sak)
  quantityUnit?: ScheduleQuantityUnit;
  sizeSpec?: string; // e.g. "1 kg 2-3 ekor", "Jumbo (1 ekor/kg)", "4-5 ekor/kg"
  cleanScale?: boolean; // Bersihkan Sisik (Ikan)
  cleanGills?: boolean; // Buang Insang (Ikan)
  cleanGut?: boolean; // Buang Isi Perut (Ikan)
  cuttingStyle?: PrepCuttingStyle; // Potongan (Ikan)
  customCuttingNotes?: string;
  packagingNotes?: string;
  fruitSpecs?: FruitSpecs;
  sembakoSpecs?: SembakoSpecs;
  estimatedPrice?: number;
}

export interface PrepOrder {
  orderId: string;
  orderNumber: string; // e.g. "SPK-20261029-001"
  category?: ScheduleCategory;
  fulfillmentType?: ScheduleFulfillmentType; // 'PICKUP' | 'DELIVERY'
  customerId?: string;
  customerName: string;
  customerPhone?: string;
  customerAddress?: string;
  deliveryFee?: number;
  scheduledDate: string; // YYYY-MM-DD (Tanggal Kirim atau Ambil di Tempat)
  scheduledTime: string; // HH:mm
  priority: PrepOrderPriority;
  status: PrepOrderStatus;
  items: PrepOrderItem[];
  totalWeightKg: number;
  totalQuantityPcs?: number;
  totalEstimatedPrice: number;
  paymentStatus: PrepPaymentStatus;
  downPaymentAmount?: number;
  generalNotes?: string;
  assignedStaffName?: string;
  startedAt?: string;
  readyAt?: string;
  completedAt?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}
export interface ConsignmentItem {
  id: string;
  name: string;
  supplierId: string;
  costPrice: number; // Harga modal dari sales (e.g. 1500)
  /**
   * Batch 3 Grup B: harga modal BEKU untuk settlement. Diisi = costPrice
   * saat item dibuat; mengikuti costPrice hanya selama belum ada penjualan /
   * setoran (updateItem menyelaraskannya bila perubahan masih diizinkan).
   * Setelah ada penjualan/setoran, updateItem melarang perubahan costPrice
   * sehingga snapshot ini tidak bisa berubah di tengah jalan. Item lama yang
   * belum punya snapshot memakai costPrice saat ini sekali sebagai snapshot
   * awal (backfill di recordArrival / processSettlement); settlement yang
   * sudah selesai tidak pernah diubah.
   */
  costPriceSnapshot?: number;
  salePrice: number; // Harga ecer (e.g. 2000)
  currentStock: number;
  totalSold: number;
  status: 'ACTIVE' | 'INACTIVE';
  barcode?: string;
  description?: string;
  lastSettlementAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ConsignmentArrival {
  id: string;
  itemId: string;
  qty: number;
  notes?: string;
  userId?: string;
  timestamp: string;
}

export interface ConsignmentSettlement {
  id: string;
  itemId: string;
  previousStock: number;
  addedStock: number; // Stock that arrived in this period
  remainingStock: number;
  soldQty: number;
  totalPayment: number; // soldQty * costPriceSnapshot (harga modal beku, bukan costPrice saat ini)
  totalProfit: number; // soldQty * (salePrice - costPriceSnapshot)
  /** Batch 3 Grup B: harga modal beku yang dipakai menghitung settlement ini. */
  costPriceSnapshot?: number;
  financeEventId: string;
  storageId?: string;
  keepRemaining?: boolean;
  notes?: string;
  userId?: string;
  timestamp: string;
  idempotencyKey?: string;
}

export interface SupplierReturnItem {
  productId: string;
  nameSnapshot?: string;
  quantity: number;
  baseQty: number;
  unit: string;
  price: number;
  subtotal: number;
}

export interface SupplierReturn {
  returnId: string;
  supplierId: string;
  purchaseId: string;
  invoiceNumber?: string;
  items: SupplierReturnItem[];
  totalRefundAmount: number;
  cashRefundAmount: number;
  payableReducedAmount: number;
  moneyStorageId: MoneyStorageId;
  reason: string;
  financeEventId?: string;
  userId: string;
  deviceId: string;
  timestamp: string;
  createdAt: string;
}
