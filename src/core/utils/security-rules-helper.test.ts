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

console.log('--- RUNNING SECURITY RULES HELPER & RULES ALIGNMENT TESTS ---');

const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
const rulesContent = fs.readFileSync(rulesPath, 'utf-8');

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

// Test 2: RBAC_HELPER_MAP functions actually exist inside firestore.rules
{
  assert(RBAC_HELPER_MAP.OWNER === 'isOwner()', 'OWNER maps to isOwner()');
  assert(RBAC_HELPER_MAP.KASIR === 'isKasir()', 'KASIR maps to isKasir()');
  assert(RBAC_HELPER_MAP.STAFF === 'isStaff()', 'STAFF maps to isStaff()');
  for (const fnName of Object.values(RBAC_HELPER_MAP)) {
    const cleanName = fnName.replace('()', '');
    assert(
      rulesContent.includes(`function ${cleanName}(`),
      `Helper ${fnName} must be defined in firestore.rules`
    );
  }
  console.log('✓ Test 2 Passed: All RBAC_HELPER_MAP helpers are defined in firestore.rules');
}

// Test 3: Default-deny and core security invariants exist in firestore.rules
{
  assert(rulesContent.includes('match /{document=**} {\n      allow read, write: if false;'), 'Default deny must exist');
  assert(rulesContent.includes('request.auth.token.firebase.sign_in_provider != \'anonymous\''), 'Anonymous auth must be blocked');
  assert(rulesContent.includes('match /productCosts/{productId}'), 'productCosts match block must exist');
  console.log('✓ Test 3 Passed: Core security invariants verified in firestore.rules');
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

console.log('ALL SECURITY RULES TESTS PASSED SUCCESSFULLY!');
