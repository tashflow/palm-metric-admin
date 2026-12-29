import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { isVerifiedAdminIdentity } from '../src/lib/adminAllowlist';
import * as firestoreRulesModule from '../src/lib/firestoreRulesText';
import {
  buildOrderStatusUpdatePayload,
  canCancelOrderStatus,
  canTransitionOrderStatus,
} from '../src/lib/orderRequests';

function readWorkspaceFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

// ============================================================================
// REM-01: Remove unsafe Production Rules copy-paste guidance
// ============================================================================
test('01. REM-01: Runtime bundle removes FIRESTORE_RULES_TEXT, Console Rules URL, and clipboard copy UI', () => {
  assert.equal('FIRESTORE_RULES_TEXT' in firestoreRulesModule, false);
  assert.equal('FIREBASE_CONSOLE_RULES_URL' in firestoreRulesModule, false);
  assert.ok(firestoreRulesModule.RULES_DEPLOYMENT_ADVISORY.en.length > 0);
  assert.ok(firestoreRulesModule.RULES_DEPLOYMENT_ADVISORY.ar.length > 0);

  const noticeSrc = readWorkspaceFile('src/components/FirestoreRulesNotice.tsx');
  assert.equal(noticeSrc.includes('clipboard.writeText'), false);
  assert.equal(noticeSrc.includes('FIRESTORE_RULES_TEXT'), false);
  assert.equal(noticeSrc.includes('FIREBASE_CONSOLE_RULES_URL'), false);
  assert.equal(noticeSrc.includes('Copy Firestore Rules'), false);
  assert.equal(noticeSrc.includes('Open Firebase Rules'), false);

  const callerFiles = [
    'src/components/MenuManagerView.tsx',
    'src/components/CoffeeOptionsModal.tsx',
    'src/components/CategoryManagerModal.tsx',
    'src/components/ProductCustomizationsView.tsx',
  ];
  for (const file of callerFiles) {
    const src = readWorkspaceFile(file);
    assert.equal(
      /copy and publish/i.test(src),
      false,
      `${file} must not instruct admins to copy and publish rules in Firebase Console`
    );
  }
});

// ============================================================================
// REM-02: Require verified Google email in Admin client authorization
// ============================================================================
test('02. REM-02: Admin allowlist requires emailVerified === true without UID or Google provider bypasses', () => {
  // Bootstrapped UID alone must NOT bypass email verification
  const uidBypassAttempt = isVerifiedAdminIdentity({
    uid: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2',
    email: 'tashflow26@gmail.com',
    emailVerified: false,
    hasGoogleProvider: true,
  });
  assert.equal(uidBypassAttempt.allowed, false);
  assert.equal(uidBypassAttempt.denialReason, 'unverified');

  // Google provider + email alone must NOT bypass email verification
  const googleBypassAttempt = isVerifiedAdminIdentity({
    uid: 'random_uid',
    email: 'palmmetric1@gmail.com',
    emailVerified: false,
    hasGoogleProvider: true,
  });
  assert.equal(googleBypassAttempt.allowed, false);
  assert.equal(googleBypassAttempt.denialReason, 'unverified');

  // Missing emailVerified (undefined) fails closed
  const missingVerified = isVerifiedAdminIdentity({
    uid: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2',
    email: 'tashflow26@gmail.com',
    hasGoogleProvider: true,
  });
  assert.equal(missingVerified.allowed, false);
  assert.equal(missingVerified.denialReason, 'unverified');

  // Token email_verified === false overrides emailVerified === true
  const tokenMismatch = isVerifiedAdminIdentity({
    uid: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2',
    email: 'tashflow26@gmail.com',
    emailVerified: true,
    tokenEmailVerified: false,
    hasGoogleProvider: true,
  });
  assert.equal(tokenMismatch.allowed, false);
  assert.equal(tokenMismatch.denialReason, 'unverified');

  // Non-Google provider fails closed
  const nonGoogle = isVerifiedAdminIdentity({
    uid: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2',
    email: 'tashflow26@gmail.com',
    emailVerified: true,
    tokenEmailVerified: true,
    hasGoogleProvider: false,
  });
  assert.equal(nonGoogle.allowed, false);
  assert.equal(nonGoogle.denialReason, 'unverified');

  // Verified Google bootstrapped admin passes
  const validAdmin = isVerifiedAdminIdentity({
    uid: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2',
    email: 'tashflow26@gmail.com',
    emailVerified: true,
    tokenEmailVerified: true,
    hasGoogleProvider: true,
  });
  assert.equal(validAdmin.allowed, true);
  assert.equal(validAdmin.isBootstrapped, true);
  assert.equal(validAdmin.denialReason, null);

  // AuthContext delegates to isVerifiedAdminIdentity and checks active flags on /admins/{uid}
  const candidateRules = readWorkspaceFile('firestore.unified.candidate.rules');
  assert.ok(candidateRules.includes('function isAdmin() {'));
  assert.ok(candidateRules.includes('return request.auth == null'));
  assert.equal(candidateRules.includes('let t = request.auth.token;'), false);
  assert.ok(candidateRules.includes('request.auth.token.firebase is map'));
  assert.ok(candidateRules.includes("request.auth.token.firebase.sign_in_provider != 'anonymous'"));

  const authCtxSrc = readWorkspaceFile('src/contexts/AuthContext.tsx');
  assert.ok(authCtxSrc.includes('isVerifiedAdminIdentity('));
  assert.ok(authCtxSrc.includes('adminData.enabled === true'));
  assert.ok(authCtxSrc.includes('adminData.isAdmin === true'));
  assert.equal(authCtxSrc.includes('isBootstrappedUid ||'), false);
});

// ============================================================================
// REM-03: Remove hard-delete functionality for official orders
// ============================================================================
test('03. REM-03: LiveOrdersView removes deleteDoc on /orders and enforces non-destructive Cancelled workflow', () => {
  const liveOrdersSrc = readWorkspaceFile('src/components/LiveOrdersView.tsx');
  assert.equal(liveOrdersSrc.includes('deleteDoc'), false);
  assert.equal(liveOrdersSrc.includes('OperationType.DELETE'), false);
  assert.ok(liveOrdersSrc.includes('cancelOfficialOrder('));

  assert.equal(canCancelOrderStatus('Pending'), true);
  assert.equal(canCancelOrderStatus('Preparing'), true);
  assert.equal(canCancelOrderStatus('Ready'), true);
  assert.equal(canCancelOrderStatus('Completed'), false);
  assert.equal(canCancelOrderStatus('Cancelled'), false);

  assert.equal(canTransitionOrderStatus('Pending'), true);
  assert.equal(canTransitionOrderStatus('Cancelled'), false);

  const payload = buildOrderStatusUpdatePayload('Cancelled', 'SERVER_TS');
  assert.deepEqual(payload, { status: 'Cancelled', updatedAt: 'SERVER_TS' });
});

// ============================================================================
// REM-07: Harden candidate Rules requestSource and order deletion
// ============================================================================
test('04. REM-07: Candidate rules restrict requestSource to allowlisted client sources and forbid /orders delete', () => {
  const rules = readWorkspaceFile('firestore.unified.candidate.rules');
  assert.ok(
    rules.includes(
      "data.requestSource is string && data.requestSource in ['customer-app-spark', 'palm-metric-customer-preview']"
    )
  );
  const ordersMatch = rules.match(/match \/orders\/\{orderId\} \{[\s\S]*?\n    \}/);
  assert.ok(ordersMatch);
  assert.ok(ordersMatch[0].includes('allow delete: if false;'));
});

// ============================================================================
// REM-08: Harden candidate Rules schema validation and Admin authorization
// ============================================================================
test('05. REM-08: Candidate rules enforce hasOnly, nested schemas, item names/images, auditTrail, and unified Admin verification', () => {
  const rules = readWorkspaceFile('firestore.unified.candidate.rules');

  // Admin auth: email_verified required for hardcoded UID, email allowlist, and /admins/{uid}; allow list uses isAdmin()
  assert.ok(rules.includes('function isEmailVerifiedToken()'));
  assert.ok(rules.includes('function isDirectoryAdmin()'));
  assert.ok(rules.includes("exists(/databases/$(database)/documents/admins/$(request.auth.uid))"));
  assert.ok(rules.includes('isEmailVerifiedToken() && ('));
  const listMatches = rules.match(/allow list:[^\n]+/g) || [];
  assert.ok(listMatches.length >= 10);
  for (const line of listMatches) {
    assert.equal(
      line.includes('isVerifiedAdminToken()'),
      false,
      `allow list line must use isAdmin() rather than isVerifiedAdminToken(): ${line}`
    );
  }

  // hasOnly coverage on admin update, promoted order create, claim, audit log, admin user, media asset/chunk
  assert.ok(rules.includes('function isValidOrderRequestAdminUpdate(requestId, data, prev)'));
  assert.ok(rules.includes('function isValidOrderRequestAdminUpdateAfterTransition(requestId, data, prev)'));
  assert.ok(rules.includes('let changed = data.diff(prev).affectedKeys();'));
  assert.ok(rules.includes('changed.hasOnly(['));
  assert.ok(rules.includes('function isValidPromotedOrderCreate(orderId, data)'));
  assert.ok(rules.includes("'subtotal', 'discountTotal', 'taxTotal', 'totalBill'"));
  assert.ok(rules.includes("function isValidOrderNumberClaim(data, orderNum)"));
  assert.ok(
    rules.includes(
      "data.keys().hasOnly(['orderNumber', 'orderId', 'requestId', 'customerUid', 'createdAt'])"
    )
  );
  assert.ok(rules.includes('function isValidOrderRequestAuditLog(data)'));
  assert.ok(rules.includes('function isValidAdminUser(data)'));
  assert.ok(
    rules.includes("data.keys().hasOnly(['email', 'displayName', 'enabled', 'isAdmin', 'createdAt'])")
  );
  assert.ok(rules.includes('function isValidMediaAsset(data)'));
  assert.ok(
    rules.includes(
      "data.keys().hasOnly(['mimeType', 'totalBytes', 'chunkCount', 'isPublic', 'inlineData', 'createdBy', 'createdAt'])"
    )
  );
  assert.ok(rules.includes('function isValidMediaChunk(data)'));
  assert.ok(rules.includes("data.keys().hasOnly(['index', 'data', 'createdAt'])"));

  // Item selectedByGroup, create auditTrail, cross-doc verifiedItems binding, and hardened non-data/length imageUrl checks
  assert.ok(rules.includes('areValidOrderLineItems(data.items, reqAfterData.verifiedItems)'));
  assert.ok(rules.includes("item.diff(vi).affectedKeys().hasOnly(["));
  assert.ok(rules.includes("item.get('selectedCustomizations', []) == vi.get('selectedCustomizations', [])"));
  assert.ok(rules.includes('isValidSelectedByGroup(item.selectedByGroup, item.selectedByGroup.keys())'));
  assert.ok(rules.includes('areValidInitialAuditTrailEntries(data.auditTrail, docRequestId)'));
  assert.ok(rules.includes("!item.get('imageUrl', '').matches('(?is)^\\\\s*data:.*|^.{1000}.{1000}.{49}.*')"));
});

// ============================================================================
// REM-09: Harden timestamps, reports, FCM, media, chunks, audit logs, stock
// ============================================================================
test('06. REM-09: Candidate rules enforce timestamps, symmetric stock checks, media/chunk checks, reports UID, and FCM constraints', () => {
  const rules = readWorkspaceFile('firestore.unified.candidate.rules');

  // Menu create/update split & symmetric stock checks
  assert.ok(rules.includes('data.isAvailable == data.inStock'));
  assert.ok(rules.includes('data.available == data.inStock'));
  assert.ok(rules.includes('data.outOfStock != data.inStock'));
  assert.ok(rules.includes("(!(data.stockStatus.lower() in ['in_stock', 'instock', 'available']) || data.inStock == true)"));
  const menuBlock = rules.match(/match \/menu\/\{itemId\} \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(menuBlock.includes('allow create:'));
  assert.ok(menuBlock.includes('allow update:'));
  assert.ok(menuBlock.includes('incoming().createdAt == existing().createdAt'));
  assert.ok(menuBlock.includes('incoming().updatedAt == request.time'));

  // Billboards create/update split & no data: mediaUrl
  assert.ok(rules.includes("!data.mediaUrl.matches('^data:.*')"));
  const billboardBlock = rules.match(/match \/billboards\/\{billboardId\} \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(billboardBlock.includes('allow create:'));
  assert.ok(billboardBlock.includes('allow update:'));
  assert.ok(billboardBlock.includes('incoming().createdAt == existing().createdAt'));

  // Settings updatedAt == request.time
  const settingsBlock = rules.match(/match \/settings\/\{settingId\} \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(settingsBlock.includes('incoming().updatedAt == request.time'));

  // Media assets & chunks parent existence + request.time
  assert.ok(rules.includes('data.createdAt == request.time'));
  const chunksBlock = rules.match(/match \/chunks\/\{chunkId\} \{[\s\S]*?\n      \}/)?.[0] || '';
  assert.ok(chunksBlock.includes('exists(/databases/$(database)/documents/mediaAssets/$(assetId))'));
  assert.ok(chunksBlock.includes('incoming().createdAt == request.time'));

  // Audit log actorRole guard
  assert.ok(rules.includes("(!('actorRole' in data) || data.actorRole == 'admin')"));

  // Reports closed to client creation/update per Stage 04O.12E REM-12E-01 (zero Customer/Admin writers)
  const reportsBlock = rules.match(/match \/reports\/\{reportId\} \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(reportsBlock.includes('allow create, update: if false;'));
  assert.ok(reportsBlock.includes('allow get: if isValidId(reportId) ? isAdmin() : false;'));
  assert.ok(reportsBlock.includes('allow list: if isAdmin();'));

  // FCM tokenId + timestamp/ISO guard
  assert.ok(rules.includes('function isValidFcmTokenId(id)'));
  assert.ok(rules.includes('data.updatedAt == request.time'));
});

// ============================================================================
// Safety Boundary: Legacy Rules untouched
// ============================================================================
test('07. Safety boundary: legacy firestore.rules and firestore.spark.rules remain untouched', () => {
  const legacyRules = readWorkspaceFile('firestore.rules');
  const sparkRules = readWorkspaceFile('firestore.spark.rules');
  assert.equal(legacyRules.includes('isDirectoryAdmin'), false);
  assert.equal(sparkRules.includes('isDirectoryAdmin'), false);
});
