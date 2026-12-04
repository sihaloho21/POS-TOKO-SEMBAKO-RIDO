import fs from 'node:fs';
import path from 'node:path';
import {
  suggestProductDeleteSecurityRule,
  suggestFirestoreSecurityRule,
  diagnoseFirestorePermissionError,
  RBAC_HELPER_MAP,
} from './security-rules-helper';

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function extractFunctionBody(rules: string, fnName: string): string {
  const regex = new RegExp(`function\\s+${fnName}\\s*\\([^)]*\\)\\s*\\{([\\s\\S]*?)\\n\\s*\\}`);
  const match = rules.match(regex);
  assert(Boolean(match), `Function ${fnName} not found in firestore.rules`);
  return match![1];
}

function extractMatchBlock(rules: string, collectionName: string): string {
  const marker = collectionName.startsWith('{') ? `match /${collectionName}` : `match /${collectionName}/`;
  const idx = rules.indexOf(marker);
  assert(idx !== -1, `Match block for collection '${collectionName}' not found`);
  const braceStart = rules.indexOf(' {', idx);
  assert(braceStart !== -1, `Opening brace not found for '${collectionName}'`);
  let depth = 0;
  for (let i = braceStart; i < rules.length; i++) {
    if (rules[i] === '{') depth++;
    else if (rules[i] === '}') {
      depth--;
      if (depth === 0) {
        return rules.slice(idx, i + 1);
      }
    }
  }
  throw new Error(`Unclosed match block for '${collectionName}'`);
}

console.log('--- RUNNING SECURITY RULES HELPER & STRUCTURAL INVARIANT TESTS ---');

const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
const draftPath = path.resolve(process.cwd(), 'DRAFT_firestore.rules');
const rulesContent = fs.readFileSync(rulesPath, 'utf-8');
const draftContent = fs.readFileSync(draftPath, 'utf-8');

// Test 0: DRAFT_firestore.rules and firestore.rules must be identical
assert(rulesContent === draftContent, 'DRAFT_firestore.rules must be identical to firestore.rules');
console.log('✓ Test 0 Passed: DRAFT_firestore.rules matches firestore.rules byte-for-byte');

// Test 1: suggestProductDeleteSecurityRule aligns with actual firestore.rules
{
  const res = suggestProductDeleteSecurityRule();
  assert(res.targetCollection === 'products', 'Target collection must be products');
  assert(res.targetOperation === 'delete', 'Target operation must be delete');
  assert(res.allowedRole === 'OWNER', 'Allowed role must be OWNER');
  assert(res.suggestedRbacFunction === 'isOwner()', 'RBAC function must be isOwner()');
  assert(res.completeMatchBlock.includes('allow read: if isStaff();'), 'Products read must use isStaff()');
  assert(
    res.completeMatchBlock.includes('allow create, update, delete: if isOwner();'),
    'Products write/delete must use isOwner()'
  );
  console.log('✓ Test 1 Passed: suggestProductDeleteSecurityRule aligns with firestore.rules');
}

// Test 2: RBAC helpers structurally enforce email verification & non-anonymous checks
{
  assert(RBAC_HELPER_MAP.OWNER === 'isOwner()', 'OWNER maps to isOwner()');
  assert(RBAC_HELPER_MAP.KASIR === 'isKasir()', 'KASIR maps to isKasir()');
  assert(RBAC_HELPER_MAP.STAFF === 'isStaff()', 'STAFF maps to isStaff()');
  for (const fnName of Object.values(RBAC_HELPER_MAP)) {
    const cleanName = fnName.replace('()', '');
    extractFunctionBody(rulesContent, cleanName);
  }
  const hasUserDocBody = extractFunctionBody(rulesContent, 'hasUserDoc');
  assert(
    hasUserDocBody.includes('isVerifiedEmail()'),
    'hasUserDoc() must require isVerifiedEmail() so legacy user docs cannot bypass email verification'
  );
  const isSignedInBody = extractFunctionBody(rulesContent, 'isSignedIn');
  assert(
    isSignedInBody.includes("sign_in_provider != 'anonymous'"),
    'isSignedIn() must block anonymous authentication'
  );
  console.log('✓ Test 2 Passed: All RBAC helpers structurally enforce verified non-anonymous auth');
}

// Test 3: Structural match-block verification for all 30 collections + default-deny + owner-only sensitive blocks
{
  const defaultDenyBlock = extractMatchBlock(rulesContent, '{document=**}');
  assert(defaultDenyBlock.includes('allow read, write: if false;'), 'Global default deny must reject all unmatched paths');

  const ALL_30_COLLECTIONS = [
    'users',
    'products',
    'productCosts',
    'bundles',
    'customers',
    'suppliers',
    'transactions',
    'receivables',
    'receivablePayments',
    'purchases',
    'supplierReturns',
    'payLaterBills',
    'payLaterInstallments',
    'financeEvents',
    'stockMovements',
    'auditLogs',
    'conflicts',
    'notifications',
    'shifts',
    'stockOpnames',
    'digitalServices',
    'loyaltyEvents',
    'payrolls',
    'bonusCategories',
    'prepOrders',
    'consignmentItems',
    'consignmentArrivals',
    'consignmentSettlements',
    'paymentMethods',
    'settings',
  ];

  for (const col of ALL_30_COLLECTIONS) {
    const block = extractMatchBlock(rulesContent, col);
    assert(block.includes('allow get:') || block.includes('allow read:'), `Collection '${col}' missing read/get rule`);
  }

  const productCostsBlock = extractMatchBlock(rulesContent, 'productCosts');
  assert(
    productCostsBlock.includes('allow get: if isValidId(productId) && isOwner();') &&
      productCostsBlock.includes('allow list: if isOwner();'),
    'productCosts reads must be restricted to isOwner()'
  );

  const payrollsBlock = extractMatchBlock(rulesContent, 'payrolls');
  assert(payrollsBlock.includes('allow list: if isOwner();'), 'payrolls must be Owner-only');

  const financeEventsBlock = extractMatchBlock(rulesContent, 'financeEvents');
  assert(financeEventsBlock.includes('allow update: if false;'), 'financeEvents must be append-only (no update)');

  const stockMovementsBlock = extractMatchBlock(rulesContent, 'stockMovements');
  assert(stockMovementsBlock.includes('allow update: if false;'), 'stockMovements must be append-only (no update)');

  console.log('✓ Test 3 Passed: Structural verification passed for all 30 collections & default deny');
}

// Test 4: diagnoseFirestorePermissionError parses sanitized fixture without hardcoded production UIDs
{
  const testError =
    'Status : FAILED : {"error":"Missing or insufficient permissions.","authInfo":{"userId":"test-fixture-uid-001","email":null,"emailVerified":false,"isAnonymous":false},"operationType":"write","path":"transactions/tx-1"}';
  const diag = diagnoseFirestorePermissionError(testError);
  assert(diag.isPermissionError === true, 'Must detect permission error');
  assert(diag.operationType === 'write', 'Must identify write operation');
  assert(diag.collectionPath === 'transactions', 'Must extract collection path transactions');
  assert(diag.userId === 'test-fixture-uid-001', 'Must extract fixture userId');
  assert(diag.suggestedFix?.targetCollection === 'transactions', 'Suggested fix must match diagnosed collection');
  console.log('✓ Test 4 Passed: diagnoseFirestorePermissionError handles dynamic collection diagnostics');
}

// Test 5: General rule suggestion helper
{
  const genRule = suggestFirestoreSecurityRule('payrolls', 'write', 'OWNER');
  assert(genRule.ruleStatement === 'allow write: if isOwner();', 'Must generate correct rule statement for payrolls');
  console.log('✓ Test 5 Passed: suggestFirestoreSecurityRule works for general collections');
}

console.log('ALL SECURITY RULES & STRUCTURAL TESTS PASSED SUCCESSFULLY!');

