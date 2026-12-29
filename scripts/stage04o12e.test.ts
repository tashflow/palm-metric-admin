import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildAdminStockSyncPatch,
  prepareMenuStockToggleUpdate,
  validateMenuItemRulesCompatibility,
  validateMenuStock,
  verifyAndPriceOrderRequest,
} from '../src/lib/authoritativePricing';
import {
  MenuCreateValidationError,
  prepareMenuItemCreatePayload,
} from '../src/lib/catalogRegistry';
import { MenuItem } from '../src/types';

function readWorkspaceFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

function listFilesRecursive(dirRel: string): string[] {
  const root = path.resolve(process.cwd(), dirRel);
  const out: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const rel = path.join(dirRel, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(rel));
    } else {
      out.push(rel);
    }
  }
  return out;
}

// ============================================================================
// Pure offline CEL logic simulator matching firestore.unified.candidate.rules
// for /fcmTokens/{tokenId}, /menu/{itemId}, and /reports/{reportId}
// ============================================================================
const FCM_TOKEN_ID_RE = /^[a-zA-Z0-9_:.-]+$/;
const FCM_TOKEN_RE = /^[a-zA-Z0-9_:.-]+$/;
const ISO_DATETIME_RE =
  /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,9})?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$/;
const FCM_ALLOWED_KEYS = new Set(['uid', 'token', 'updatedAt', 'userAgent']);

interface SimAuth {
  uid: string;
  isAnonymous?: boolean;
  isAdmin?: boolean;
}

function isValidFcmTokenIdSim(id: unknown): id is string {
  return typeof id === 'string' && id.length >= 3 && id.length <= 256 && FCM_TOKEN_ID_RE.test(id);
}

function isValidFcmTokenSim(data: Record<string, unknown>, tokenId: string, auth: SimAuth): boolean {
  for (const k of ['uid', 'token', 'updatedAt', 'userAgent']) {
    if (!(k in data)) return false;
  }
  if (typeof data.uid !== 'string' || data.uid !== auth.uid || data.uid.length < 1 || data.uid.length > 128) {
    return false;
  }
  if (
    typeof data.token !== 'string' ||
    data.token.length < 10 ||
    data.token.length > 4096 ||
    !FCM_TOKEN_RE.test(data.token)
  ) {
    return false;
  }
  const expectedId =
    data.token.length >= 16
      ? `${data.uid}_${data.token.slice(0, 16)}`
      : `${data.uid}_${data.token}`;
  if (tokenId !== expectedId) {
    return false;
  }
  const validUpdatedAt =
    data.updatedAt === 'REQUEST_TIME' ||
    (typeof data.updatedAt === 'string' &&
      data.updatedAt.length >= 20 &&
      data.updatedAt.length <= 64 &&
      ISO_DATETIME_RE.test(data.updatedAt));
  if (!validUpdatedAt) {
    return false;
  }
  if (typeof data.userAgent !== 'string' || data.userAgent.length > 1024) {
    return false;
  }
  return true;
}

function simFcmCreate(
  tokenId: string,
  payload: Record<string, unknown>,
  auth: SimAuth | null
): boolean {
  if (!auth || !isValidFcmTokenIdSim(tokenId)) return false;
  if (!isValidFcmTokenSim(payload, tokenId, auth)) return false;
  return Object.keys(payload).every((k) => FCM_ALLOWED_KEYS.has(k));
}

function simFcmSetMergeUpdate(
  tokenId: string,
  existing: Record<string, unknown>,
  writePatch: Record<string, unknown>,
  auth: SimAuth | null
): { allowed: boolean; merged: Record<string, unknown> } {
  const merged = { ...existing, ...writePatch };
  if (!auth || !isValidFcmTokenIdSim(tokenId)) return { allowed: false, merged };
  if (!isValidFcmTokenSim(merged, tokenId, auth)) return { allowed: false, merged };
  if (typeof existing.uid !== 'string' || existing.uid !== auth.uid) {
    return { allowed: false, merged };
  }
  if (merged.uid !== existing.uid) {
    return { allowed: false, merged };
  }
  const affectedKeys = new Set<string>();
  for (const key of new Set([...Object.keys(existing), ...Object.keys(merged)])) {
    if (existing[key] !== merged[key] || !(key in existing) || !(key in merged)) {
      affectedKeys.add(key);
    }
  }
  for (const k of affectedKeys) {
    if (!FCM_ALLOWED_KEYS.has(k)) {
      return { allowed: false, merged };
    }
  }
  return { allowed: true, merged };
}

function simFcmReadOrDelete(
  tokenId: string,
  existing: Record<string, unknown> | null,
  auth: SimAuth | null
): boolean {
  if (!auth || !isValidFcmTokenIdSim(tokenId)) return false;
  if (auth.isAdmin) return true;
  return Boolean(existing && typeof existing.uid === 'string' && existing.uid === auth.uid);
}

// ============================================================================
// REM-12E-01: /reports Permission Review
// ============================================================================
test('01. REM-12E-01: Admin src/ performs zero /reports reads or writes and candidate Rules close client create/update', () => {
  const srcFiles = listFilesRecursive('src');
  const reportAccessMatches: string[] = [];
  for (const rel of srcFiles) {
    const content = readWorkspaceFile(rel);
    if (/\bcollection\([^)]*['"]reports['"]|\bdoc\([^)]*['"]reports['"]|\bAppReport\b|\/reports\b/.test(content)) {
      reportAccessMatches.push(rel);
    }
  }
  assert.deepEqual(reportAccessMatches, []);

  const rules = readWorkspaceFile('firestore.unified.candidate.rules');
  const reportsBlock = rules.match(/match \/reports\/\{reportId\} \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(reportsBlock.includes('allow create, update: if false;'));
  assert.ok(reportsBlock.includes('allow get: if isValidId(reportId) ? isAdmin() : false;'));
  assert.ok(reportsBlock.includes('allow list: if isAdmin();'));
  assert.ok(reportsBlock.includes('allow delete: if isValidId(reportId) && isAdmin();'));
  assert.equal(rules.includes('function isValidReportCreate'), false);
  assert.equal(rules.includes('function isValidReportUpdate'), false);
  assert.equal(reportsBlock.includes('hasOnly('), false);
});

// ============================================================================
// REM-12E-02: /fcmTokens Customer Compatibility (Stage 04O.12D verified contract)
// ============================================================================
test('02. REM-12E-02 [STATIC]: Candidate Rules match verified Customer /fcmTokens contract without blocking anonymous auth', () => {
  const rules = readWorkspaceFile('firestore.unified.candidate.rules');
  const fcmFn = rules.match(/function isValidFcmToken\(data, tokenId\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(fcmFn.includes("data.keys().hasAll(['uid', 'token', 'updatedAt', 'userAgent'])"));
  assert.ok(fcmFn.includes('data.uid == request.auth.uid'));
  assert.ok(fcmFn.includes("tokenId == data.uid + '_' + data.token[0:16]"));
  assert.ok(fcmFn.includes('data.userAgent is string'));
  assert.ok(fcmFn.includes('data.userAgent.size() <= 1024'));
  assert.ok(fcmFn.includes('data.updatedAt is string'));

  const fcmMatch = rules.match(/match \/fcmTokens\/\{tokenId\} \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(fcmMatch.includes('isSignedIn()'));
  assert.equal(fcmMatch.includes('isNonAnonymousUser()'), false);
  assert.equal(fcmMatch.includes('isEmailVerifiedToken()'), false);
  assert.ok(fcmMatch.includes("incoming().keys().hasOnly(['uid', 'token', 'updatedAt', 'userAgent'])"));
  assert.ok(
    fcmMatch.includes(
      "incoming().diff(existing()).affectedKeys().hasOnly(['uid', 'token', 'updatedAt', 'userAgent'])"
    )
  );
  assert.ok(fcmMatch.includes('incoming().uid == existing().uid'));
});

test('03. REM-12E-02 [SIM]: Anonymous Customer create and merge/update succeed with ISO updatedAt, bounded userAgent, and preserved unrelated fields', () => {
  const anonUser: SimAuth = { uid: 'anon_user_abc123', isAnonymous: true };
  const token = 'cK9xTokenPrefix12:APA91bFcmRegistrationPayloadExample_987654321';
  const docId = `${anonUser.uid}_${token.slice(0, 16)}`;

  // 1. Anonymous user creates valid token doc matching Customer src/lib/fcm.ts
  const createdPayload = {
    uid: anonUser.uid,
    token,
    updatedAt: new Date('2026-12-15T01:58:31.123Z').toISOString(),
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15',
  };
  assert.equal(simFcmCreate(docId, createdPayload, anonUser), true);

  // 2. Same anonymous user runs setDoc(..., { merge: true }) updating timestamp & userAgent
  const mergeRes = simFcmSetMergeUpdate(
    docId,
    createdPayload,
    {
      uid: anonUser.uid,
      token,
      updatedAt: new Date('2026-12-15T02:30:00.000Z').toISOString(),
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) Chrome/131.0.0.0',
    },
    anonUser
  );
  assert.equal(mergeRes.allowed, true);

  // 3. Merge update preserves pre-existing unrelated legacy fields without failing
  const mergeWithLegacyField = simFcmSetMergeUpdate(
    docId,
    { ...createdPayload, legacyClientTag: 'v1' },
    {
      uid: anonUser.uid,
      token,
      updatedAt: '2026-12-15T03:00:00.000Z',
      userAgent: 'Mozilla/5.0',
    },
    anonUser
  );
  assert.equal(mergeWithLegacyField.allowed, true);
  assert.equal(mergeWithLegacyField.merged.legacyClientTag, 'v1');
});

test('04. REM-12E-02 [SIM]: Rejects mismatched uid, mismatched docId, invalid token, invalid updatedAt, oversized/missing userAgent, extra fields, and cross-user access', () => {
  const userA: SimAuth = { uid: 'cust_A_uid', isAnonymous: true };
  const userB: SimAuth = { uid: 'cust_B_uid', isAnonymous: true };
  const token = 'cK9xTokenPrefix12:APA91bFcmRegistrationPayloadExample_987654321';
  const docIdA = `${userA.uid}_${token.slice(0, 16)}`;
  const validPayload = {
    uid: userA.uid,
    token,
    updatedAt: '2026-12-15T01:58:31.123Z',
    userAgent: 'Mozilla/5.0',
  };

  // Mismatched uid vs auth.uid
  assert.equal(
    simFcmCreate(`${userB.uid}_${token.slice(0, 16)}`, { ...validPayload, uid: userB.uid }, userA),
    false
  );

  // Mismatched docId vs `${uid}_${token.slice(0, 16)}`
  assert.equal(simFcmCreate(`${userA.uid}_wrongPrefix12345`, validPayload, userA), false);

  // Empty / invalid / whitespace token
  assert.equal(simFcmCreate(`${userA.uid}_`, { ...validPayload, token: '' }, userA), false);
  assert.equal(
    simFcmCreate(`${userA.uid}_short`, { ...validPayload, token: 'short' }, userA),
    false
  );
  assert.equal(
    simFcmCreate(
      `${userA.uid}_bad token_12345`,
      { ...validPayload, token: 'bad token_1234567890' },
      userA
    ),
    false
  );

  // Invalid updatedAt values rejected
  for (const badDate of ['not-a-date', '2026-12-15', '9999-99-99T99:99:99Z', 1765763911000, '']) {
    assert.equal(simFcmCreate(docIdA, { ...validPayload, updatedAt: badDate }, userA), false);
  }

  // Missing or oversized or non-string userAgent rejected
  const { userAgent: _omitted, ...missingUa } = validPayload;
  assert.equal(simFcmCreate(docIdA, missingUa, userA), false);
  assert.equal(
    simFcmCreate(docIdA, { ...validPayload, userAgent: 'x'.repeat(1025) }, userA),
    false
  );
  assert.equal(
    simFcmCreate(docIdA, { ...validPayload, userAgent: 12345 as unknown as string }, userA),
    false
  );

  // Arbitrary extra field rejected on create and on merge update
  assert.equal(
    simFcmCreate(docIdA, { ...validPayload, role: 'admin', extra: true }, userA),
    false
  );
  assert.equal(
    simFcmSetMergeUpdate(docIdA, validPayload, { ...validPayload, injectedField: 'evil' }, userA)
      .allowed,
    false
  );

  // Cross-user read/update/delete & ownership transfer denied
  assert.equal(simFcmReadOrDelete(docIdA, validPayload, userB), false);
  assert.equal(simFcmSetMergeUpdate(docIdA, validPayload, validPayload, userB).allowed, false);
  assert.equal(
    simFcmSetMergeUpdate(docIdA, validPayload, { ...validPayload, uid: userB.uid }, userA).allowed,
    false
  );
  // Admin read/delete still allowed
  assert.equal(simFcmReadOrDelete(docIdA, validPayload, { uid: 'admin_1', isAdmin: true }), true);
});

// ============================================================================
// REM-12E-03: /menu Customer Compatibility & Stock/Image Safeguards
// ============================================================================
test('05. REM-12E-03 [STATIC]: /menu rules support Customer where(inStock == true) queries and Admin-only writes', () => {
  const rules = readWorkspaceFile('firestore.unified.candidate.rules');
  const menuBlock = rules.match(/match \/menu\/\{itemId\} \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(
    menuBlock.includes(
      "allow get: if isValidId(itemId)\n        ? (isAdmin() ? true : (resource == null ? false : ('inStock' in existing() ? existing().inStock == true : false)))\n        : false;"
    )
  );
  assert.ok(menuBlock.includes("allow list: if isAdmin() ? true : (resource == null ? false : ("));
  assert.ok(menuBlock.includes('allow create: if isValidId(itemId)\n        && isAdmin()'));
  assert.ok(menuBlock.includes('allow update: if isValidId(itemId)\n        && resource != null\n        && isAdmin()'));
  assert.ok(menuBlock.includes('isValidMenuStockUpdate(incoming(), existing())'));
  assert.ok(menuBlock.includes('allow delete: if isValidId(itemId) && isAdmin();'));

  const menuValidator = rules.match(/function isValidMenuItem\(data\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(menuValidator.includes("!data.imageUrl.matches('^data:.*')"));
  assert.ok(menuValidator.includes("!data.imageUrl.trim().lower().matches('^data:.*')"));
});

test('06. REM-12E-03: Unmanaged and managed stock items align with Customer availability while preserving Stage 04O.12C fail-closed guards', () => {
  // Unmanaged stock (both stockQuantity and stockCount absent) allowed
  const unmanagedItem: MenuItem = {
    id: 'v60-ethiopia-hot-cold',
    name: 'Ethiopia Hot / Cold',
    category: 'V60',
    price: 12,
    description: 'Single origin filter coffee',
    inStock: true,
    imageUrl: '',
    storagePath: '',
  };
  assert.equal(validateMenuStock(unmanagedItem).available, true);
  assert.equal(validateMenuStock(unmanagedItem).managedStock, null);
  assert.equal(validateMenuItemRulesCompatibility(unmanagedItem).ok, true);

  const createdUnmanaged = prepareMenuItemCreatePayload({
    customDocumentId: 'custom-unmanaged',
    name: 'Pour Over',
    category: 'V60',
    price: 14,
    description: 'Manual brew',
    inStock: true,
    imageUrl: '',
    storagePath: '',
  });
  assert.equal('stockQuantity' in createdUnmanaged.payload, false);
  assert.equal('stockCount' in createdUnmanaged.payload, false);

  // Managed stock 0..100000 with synchronized flags
  const managedItem: MenuItem = {
    ...unmanagedItem,
    id: 'espresso-flat-white',
    stockQuantity: 100000,
    stockCount: 100000,
    outOfStock: false,
    isAvailable: true,
    available: true,
    stockStatus: 'in_stock',
  };
  assert.equal(validateMenuItemRulesCompatibility(managedItem).ok, true);
  const toggleOff = prepareMenuStockToggleUpdate(managedItem, 'TS');
  assert.equal(toggleOff.ok, true);
  if (toggleOff.ok) {
    assert.equal(toggleOff.stockSync.patch.inStock, false);
    assert.equal(toggleOff.stockSync.patch.outOfStock, true);
    assert.equal(toggleOff.stockSync.patch.isAvailable, false);
    assert.equal(toggleOff.stockSync.patch.available, false);
    assert.equal(toggleOff.stockSync.patch.stockStatus, 'out_of_stock');
  }

  // Zero stock cannot be marked inStock = true
  assert.throws(
    () =>
      buildAdminStockSyncPatch({
        existingItem: managedItem,
        nextStockQuantity: 0,
        authorizedInStock: true,
      }),
    /stockQuantity = 0/
  );

  // Invalid stock values fail closed: null, negative, fractional, > 100000, mismatched stockQuantity/stockCount
  for (const badStock of [null, -1, 2.5, 100001]) {
    const check = validateMenuStock({
      ...unmanagedItem,
      stockQuantity: badStock as unknown as number,
    });
    assert.equal(check.available, false);
    assert.equal(check.blockingCode, 'INVALID_STOCK');
  }
  const mismatchCheck = validateMenuStock({
    ...unmanagedItem,
    stockQuantity: 5,
    stockCount: 4,
  });
  assert.equal(mismatchCheck.available, false);
  assert.equal(mismatchCheck.blockingCode, 'INVALID_STOCK');

  // Unmanaged stock item can be ordered without inventory blocking
  const orderCheck = verifyAndPriceOrderRequest(
    { items: [{ itemId: unmanagedItem.id, quantity: 3 }] },
    { menuById: new Map([[unmanagedItem.id, unmanagedItem]]) }
  );
  assert.equal(orderCheck.ok, true);
});

test('07. REM-12E-03: Admin /menu writes use imageUrl & storagePath only (no unverified mediaUrl/photoUrl/image/url) and block data: URIs case-insensitively', () => {
  const menuManagerSrc = readWorkspaceFile('src/components/MenuManagerView.tsx');
  assert.equal(/\b(photoUrl|mediaUrl)\b/.test(menuManagerSrc), false);

  assert.throws(
    () =>
      prepareMenuItemCreatePayload({
        name: 'Latte',
        category: 'Espresso',
        price: 15,
        description: 'Classic',
        inStock: true,
        imageUrl: 'DATA:image/png;base64,AAAA',
        storagePath: '',
      }),
    (err: unknown) => err instanceof MenuCreateValidationError
  );

  // Verify catalogRegistry creates only canonical imageUrl/storagePath fields
  const okCreate = prepareMenuItemCreatePayload({
    name: 'Latte',
    category: 'Espresso',
    price: 15,
    description: 'Classic',
    inStock: true,
    imageUrl: 'https://cdn.example.com/latte.webp',
    storagePath: 'menu-items/latte.webp',
  });
  assert.equal('mediaUrl' in okCreate.payload, false);
  assert.equal('photoUrl' in okCreate.payload, false);
  assert.equal('image' in okCreate.payload, false);
  assert.equal('url' in okCreate.payload, false);
});
