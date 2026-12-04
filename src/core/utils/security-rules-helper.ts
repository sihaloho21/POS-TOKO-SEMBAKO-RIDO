/**
 * Firestore Security Rules Helper & Advisor
 * Strictly aligned with actual RBAC helpers in firestore.rules:
 * - isOwner()
 * - isKasir()
 * - isStaff()
 */

export type AppRole = 'OWNER' | 'KASIR' | 'STAFF';

export type FirestoreOperation = 'read' | 'get' | 'list' | 'create' | 'update' | 'delete' | 'write';

export interface SecurityRuleSuggestion {
  targetCollection: string;
  documentWildcard: string;
  targetOperation: FirestoreOperation;
  allowedRole: AppRole;
  suggestedRbacFunction: string;
  ruleStatement: string;
  completeMatchBlock: string;
  rationale: string;
  rbacConsistencyNotes: string;
  securityImpact: string[];
}

export interface FirestoreErrorDiagnostic {
  isPermissionError: boolean;
  operationType?: string;
  collectionPath?: string;
  userId?: string | null;
  diagnosticSummary: string;
  suggestedFix?: SecurityRuleSuggestion;
  rawErrorParsed?: any;
}

export const RBAC_HELPER_MAP: Record<AppRole, string> = {
  OWNER: 'isOwner()',
  KASIR: 'isKasir()',
  STAFF: 'isStaff()',
};

export function suggestProductDeleteSecurityRule(): SecurityRuleSuggestion {
  const targetCollection = 'products';
  const documentWildcard = '{productId}';
  const targetOperation: FirestoreOperation = 'delete';
  const allowedRole: AppRole = 'OWNER';
  const suggestedRbacFunction = RBAC_HELPER_MAP[allowedRole];

  const ruleStatement = `allow delete: if ${suggestedRbacFunction};`;

  const completeMatchBlock = [
    `match /${targetCollection}/${documentWildcard} {`,
    `  allow read: if isStaff();`,
    `  allow create, update, delete: if isOwner();`,
    `}`,
  ].join('\n');

  const rationale =
    `Pada firestore.rules aktif, master 'products' hanya mengizinkan read untuk isStaff() (Owner/Kasir terverifikasi), ` +
    `sedangkan create, update, dan delete dibatasi eksklusif untuk isOwner() agar katalog, harga jual, dan stok master tidak dapat diubah sepihak.`;

  const rbacConsistencyNotes =
    `1. Menggunakan helper nyata isOwner() dan isStaff() yang didefinisikan di firestore.rules.\n` +
    `2. Menjaga katalog dapat dibaca oleh Kasir saat transaksi POS.\n` +
    `3. Memastikan operasi create/update/delete master produk hanya dilakukan oleh Owner terverifikasi.`;

  const securityImpact = [
    'Mencegah manipulasi katalog & harga oleh non-Owner.',
    'Menjaga integritas referensial histori transaksi.',
    'Semua perubahan master produk terikat pada identitas Owner terverifikasi.',
  ];

  return {
    targetCollection,
    documentWildcard,
    targetOperation,
    allowedRole,
    suggestedRbacFunction,
    ruleStatement,
    completeMatchBlock,
    rationale,
    rbacConsistencyNotes,
    securityImpact,
  };
}

export function suggestFirestoreSecurityRule(
  collection: string,
  operation: FirestoreOperation,
  role: AppRole
): SecurityRuleSuggestion {
  if (collection === 'products' && operation === 'delete' && role === 'OWNER') {
    return suggestProductDeleteSecurityRule();
  }

  const rbacFunction = RBAC_HELPER_MAP[role] || 'isOwner()';
  const wildcard = `{${collection.replace(/s$/, '')}Id}`;
  const ruleStatement = `allow ${operation}: if ${rbacFunction};`;

  return {
    targetCollection: collection,
    documentWildcard: wildcard,
    targetOperation: operation,
    allowedRole: role,
    suggestedRbacFunction: rbacFunction,
    ruleStatement,
    completeMatchBlock: `match /${collection}/${wildcard} {\n  ${ruleStatement}\n}`,
    rationale: `Membatasi akses ${operation} pada '${collection}' untuk peran '${role}' via helper '${rbacFunction}'.`,
    rbacConsistencyNotes: `Menggunakan helper standar ${rbacFunction} yang terdefinisi di firestore.rules.`,
    securityImpact: [`Membatasi ${operation} pada ${collection} ke ${role}.`],
  };
}

export function diagnoseFirestorePermissionError(errorInput: unknown): FirestoreErrorDiagnostic {
  let errorObj: any = null;
  const rawString = typeof errorInput === 'string' ? errorInput : JSON.stringify(errorInput || '');

  try {
    if (typeof errorInput === 'object' && errorInput !== null) {
      errorObj = errorInput;
    } else if (typeof errorInput === 'string') {
      const jsonStart = rawString.indexOf('{');
      const jsonEnd = rawString.lastIndexOf('}');
      if (jsonStart !== -1 && jsonEnd !== -1 && jsonEnd > jsonStart) {
        errorObj = JSON.parse(rawString.substring(jsonStart, jsonEnd + 1));
      }
    }
  } catch {
    // plain string
  }

  const isMissingPermission =
    rawString.includes('Missing or insufficient permissions') ||
    rawString.includes('permission-denied') ||
    Boolean(errorObj?.error?.includes('Missing or insufficient permissions'));

  const operationType =
    errorObj?.operationType ||
    (rawString.toLowerCase().includes('delete')
      ? 'delete'
      : rawString.toLowerCase().includes('write') || rawString.toLowerCase().includes('update')
      ? 'write'
      : rawString.toLowerCase().includes('create')
      ? 'create'
      : 'read');

  const rawPath: string | undefined = errorObj?.path;
  const collectionPath = rawPath
    ? rawPath.replace(/^\/+/, '').split('/')[0]
    : rawString.includes('products')
    ? 'products'
    : undefined;
  const userId = errorObj?.authInfo?.userId;

  if (isMissingPermission && collectionPath === 'products' && operationType === 'delete') {
    return {
      isPermissionError: true,
      operationType: 'delete',
      collectionPath: 'products',
      userId,
      diagnosticSummary:
        `Penolakan izin (permission-denied) saat operasi DELETE pada koleksi 'products'. ` +
        `Pastikan akun Google yang login terdaftar sebagai OWNER terverifikasi (email_verified == true) di firestore.rules.`,
      suggestedFix: suggestProductDeleteSecurityRule(),
      rawErrorParsed: errorObj,
    };
  }

  const suggestedFix = collectionPath
    ? suggestFirestoreSecurityRule(collectionPath, operationType as FirestoreOperation, 'OWNER')
    : undefined;

  return {
    isPermissionError: isMissingPermission,
    operationType,
    collectionPath,
    userId,
    diagnosticSummary: isMissingPermission
      ? `Terdeteksi penolakan izin Firestore pada koleksi '${collectionPath || 'unknown'}' untuk operasi '${operationType}'. Pastikan login Google terverifikasi dan role pengguna sesuai dengan firestore.rules.`
      : `Error tidak berhubungan langsung dengan Firestore Security Rule permissions.`,
    suggestedFix,
    rawErrorParsed: errorObj,
  };
}
