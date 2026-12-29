import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Timestamp } from 'firebase/firestore';
import { isVerifiedAdminIdentity } from '../src/lib/adminAllowlist';
import {
  prepareCategoryMenuUpdates,
  prepareMenuStockToggleUpdate,
  verifyAndPriceOrderRequest,
} from '../src/lib/authoritativePricing';
import {
  approveAndPromoteOrderRequest,
  canCancelOrderStatus,
  canTransitionOrderStatus,
  normalizeOrderRequest,
  rejectOrderRequest,
  verifyOrderRequest,
} from '../src/lib/orderRequests';
import { computeDashboardOrderSummary } from '../src/components/SummaryBar';
import { DEFAULT_COFFEE_OPTIONS, MenuItem, Order, OrderRequest } from '../src/types';

function readWorkspaceFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

class Stage04O12CMockStore {
  requests = new Map<string, Record<string, unknown>>();
  orders = new Map<string, Record<string, unknown>>();
  orderNumbers = new Map<string, Record<string, unknown>>();
  menu = new Map<string, MenuItem>();
  auditLogs = new Map<string, Record<string, unknown>[]>();

  seedMenuItem(item: MenuItem) {
    this.menu.set(item.id, structuredClone(item));
  }

  seedRequest(id: string, raw: Record<string, unknown>) {
    this.requests.set(id, structuredClone(raw));
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const ctx = {
      getOrderRequest: async (id: string) => {
        const raw = this.requests.get(id);
        return raw ? normalizeOrderRequest(id, structuredClone(raw)) : null;
      },
      getOrder: async (id: string) => (this.orders.get(id) as unknown as Order) || null,
      getOrderNumberClaim: async (num: string) => this.orderNumbers.get(num) || null,
      getCatalogContext: async () => ({
        menuById: this.menu,
        customizationsByProductId: new Map(),
        categories: [],
        coffeeOptions: DEFAULT_COFFEE_OPTIONS,
        pricingConfig: null,
      }),
      updateOrderRequest: (id: string, patch: Record<string, unknown>) => {
        const cur = this.requests.get(id) || {};
        this.requests.set(id, { ...cur, ...patch });
      },
      updateMenuDoc: (id: string, patch: Record<string, unknown>) => {
        const cur = this.menu.get(id);
        if (cur) this.menu.set(id, { ...cur, ...patch } as MenuItem);
      },
      setOrder: (id: string, data: Record<string, unknown>) => {
        this.orders.set(id, { id, ...data });
      },
      setOrderNumberClaim: (num: string, claim: Record<string, unknown>) => {
        this.orderNumbers.set(num, claim);
      },
      addAuditLog: (id: string, entry: Record<string, unknown>) => {
        const list = this.auditLogs.get(id) || [];
        list.push(entry);
        this.auditLogs.set(id, list);
      },
      serverTimestamp: () => 'SERVER_TIMESTAMP',
      nowIso: () => '2026-12-14T12:00:00.000Z',
    };
    return fn(ctx);
  }
}

function makeMenuItem(overrides: Partial<MenuItem> = {}): MenuItem {
  return {
    id: 'espresso-flat-white',
    name: 'Flat White',
    nameAr: 'فلات وايت',
    category: 'Espresso',
    price: 14,
    description: 'Velvety espresso with steamed milk.',
    inStock: true,
    imageUrl: '',
    storagePath: '',
    ...overrides,
  };
}

// ============================================================================
// 0. Firebase Target Identity Safety (palm-metric-app / (default))
// ============================================================================
test('01. Firebase config locks runtime target to palm-metric-app and (default) without mismatching project', () => {
  const appletCfg = JSON.parse(readWorkspaceFile('firebase-applet-config.json'));
  const firebaseTs = readWorkspaceFile('src/lib/firebase.ts');
  const metadata = JSON.parse(readWorkspaceFile('metadata.json'));

  assert.equal(appletCfg.projectId, 'palm-metric-app');
  assert.equal(appletCfg.firestoreDatabaseId, '(default)');
  assert.notEqual(appletCfg.projectId, 'universal-nomad-kwpgt');
  assert.ok(metadata.name.includes('Verda Admin'));

  assert.ok(firebaseTs.includes("AUTHORITATIVE_FIREBASE_PROJECT_ID = 'palm-metric-app'"));
  assert.ok(firebaseTs.includes("AUTHORITATIVE_FIRESTORE_DATABASE_ID = '(default)'"));
  assert.ok(firebaseTs.includes("projectId: 'palm-metric-app'"));
  assert.ok(firebaseTs.includes('Refusing Firebase initialization'));
  assert.ok(firebaseTs.includes('experimentalForceLongPolling: true'));
  assert.ok(firebaseTs.includes("if (typeof window === 'undefined')"));
  assert.ok(firebaseTs.includes('navigator.onLine === false'));
  assert.equal(firebaseTs.includes('universal-nomad-kwpgt'), false);
});

// ============================================================================
// A-01: Directory admin authorization requires explicit enabled == true & isAdmin == true
// ============================================================================
test('02. A-01: Candidate rules & AuthContext forbid missing /admins/{uid} flags', () => {
  const rules = readWorkspaceFile('firestore.unified.candidate.rules');
  const dirDocBlock = rules.match(/function isDirectoryAdminDoc\(d\) \{[\s\S]*?\n    \}/)?.[0] || '';
  const dirBlock = rules.match(/function isDirectoryAdmin\(\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(dirDocBlock.length > 0);
  assert.ok(dirBlock.length > 0);
  assert.equal(dirDocBlock.includes("!('enabled' in"), false);
  assert.equal(dirDocBlock.includes("!('isAdmin' in"), false);
  assert.ok(dirDocBlock.includes("d.get('enabled', false) == true"));
  assert.ok(dirDocBlock.includes("d.get('isAdmin', false) == true"));
  assert.ok(dirBlock.includes('isDirectoryAdminDoc(get(/databases/$(database)/documents/admins/$(request.auth.uid)).data)'));

  const adminUserBlock = rules.match(/function isValidAdminUser\(data\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(adminUserBlock.includes("data.keys().hasAll(['email', 'displayName', 'enabled', 'isAdmin', 'createdAt'])"));
  assert.ok(adminUserBlock.includes('data.enabled is bool'));
  assert.ok(adminUserBlock.includes('data.isAdmin is bool'));

  const authCtx = readWorkspaceFile('src/contexts/AuthContext.tsx');
  assert.ok(authCtx.includes('adminData.enabled === true'));
  assert.ok(authCtx.includes('adminData.isAdmin === true'));
  assert.equal(authCtx.includes('adminData.enabled !== false'), false);
  assert.equal(authCtx.includes('adminData.isAdmin !== false'), false);
});

// ============================================================================
// A-02: isVerifiedAdminIdentity requires strict true for emailVerified, tokenEmailVerified, hasGoogleProvider
// ============================================================================
test('03. A-02: isVerifiedAdminIdentity fails closed when tokenEmailVerified or hasGoogleProvider is omitted or false', () => {
  assert.equal(
    isVerifiedAdminIdentity({
      uid: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2',
      email: 'tashflow26@gmail.com',
      emailVerified: true,
      hasGoogleProvider: true,
    }).allowed,
    false
  );

  assert.equal(
    isVerifiedAdminIdentity({
      uid: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2',
      email: 'tashflow26@gmail.com',
      emailVerified: true,
      tokenEmailVerified: true,
    }).allowed,
    false
  );

  assert.equal(
    isVerifiedAdminIdentity({
      uid: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2',
      email: 'tashflow26@gmail.com',
      emailVerified: true,
      tokenEmailVerified: false,
      hasGoogleProvider: true,
    }).allowed,
    false
  );

  assert.equal(
    isVerifiedAdminIdentity({
      uid: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2',
      email: 'tashflow26@gmail.com',
      emailVerified: true,
      tokenEmailVerified: true,
      hasGoogleProvider: false,
    }).allowed,
    false
  );

  const okVerdict = isVerifiedAdminIdentity({
    uid: 'random_uid',
    email: 'palmmetric1@gmail.com',
    emailVerified: true,
    tokenEmailVerified: true,
    hasGoogleProvider: true,
  });
  assert.equal(okVerdict.allowed, true);
  assert.equal(okVerdict.denialReason, null);
});

// ============================================================================
// B-01: Order request admin updates (verifiedPricing, verifiedItems, auditTrail, actors, status pins)
// ============================================================================
test('04. B-01 [STATIC]: Candidate rules harden verifiedPricing, verifiedItems, auditTrail, actor UIDs, and mutually exclusive metadata', () => {
  const rules = readWorkspaceFile('firestore.unified.candidate.rules');

  // verifiedPricing explicit schema & bounds
  const vpBlock = rules.match(/function isValidVerifiedPricing\(vp\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(vpBlock.includes('vp.keys().hasOnly(['));
  assert.ok(vpBlock.includes("vp.currency == 'SAR'"));
  assert.ok(vpBlock.includes('vp.subtotalHalalas is int'));
  assert.ok(vpBlock.includes('vp.totalHalalas is int'));
  assert.ok(vpBlock.includes('vp.totalBillSar == vp.totalSar'));
  assert.ok(vpBlock.includes('vp.clientPriceMismatch is bool'));

  // verifiedItems unrolled 0..4 + shared allowedKeys hasOnly + hardened field assertions (Stage 04O.31B)
  const viItemBlock = rules.match(/function isValidVerifiedOrderItem\(item, allowedKeys\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(viItemBlock.includes('item.keys().hasOnly(allowedKeys)'));
  assert.ok(viItemBlock.includes("item.itemId.matches('^[a-zA-Z0-9_-]{1,128}$')"));
  assert.ok(viItemBlock.includes('item.inStockVerified is bool'));
  assert.ok(viItemBlock.includes('item.price is number && item.price >= 0'));
  assert.ok(viItemBlock.includes("item.quantity is int && string(item.quantity).matches('^([1-9]|[1-4][0-9]|50)$')"));
  assert.ok(viItemBlock.includes("!item.get('imageUrl', '').matches('(?is)^\\\\s*data:.*|^.{1000}.{1000}.{49}.*')"));
  const viWrapperBlock = rules.match(/function areValidVerifiedOrderItems\(items\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(viWrapperBlock.includes('sz >= 1 && sz <= 5'));
  assert.ok(viWrapperBlock.includes('isValidVerifiedOrderItem(items[4], allowedKeys)'));

  // auditTrail entry schema + strict ID regex + append-only update validation (max 25, last entry signed by acting admin)
  const trailEntryBlock = rules.match(/function isValidAuditTrailEntry\(entry, docRequestId\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(trailEntryBlock.includes("entry.id.matches('^[a-zA-Z0-9_-]{1,128}$')"));
  assert.ok(trailEntryBlock.includes('entry.requestId == docRequestId'));
  const trailUpdateBlock = rules.match(/function areValidAuditTrailUpdate\(data, prev, docRequestId\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(trailUpdateBlock.includes('trail is list && sz >= 0 && sz <= 25 && added >= 0 && added <= 3'));
  assert.ok(trailUpdateBlock.includes('isValidAuditTrailEntry(trail[sz - 1], docRequestId)'));
  assert.ok(trailEntryBlock.includes('entry.actorUid == request.auth.uid'));

  // Admin update rule: pinned reviewStatus, actor attribution, email bounds, mutual exclusion
  const adminUpdateBlock = rules.match(/function isValidOrderRequestAdminUpdateAfterTransition\(requestId, data, prev\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(adminUpdateBlock.includes("data.status == 'reviewing' && data.reviewStatus == 'in_review'"));
  assert.ok(adminUpdateBlock.includes("data.status == 'verified' && data.reviewStatus == 'verified'"));
  assert.ok(adminUpdateBlock.includes("data.status == 'rejected' && data.reviewStatus == 'rejected'"));
  assert.ok(adminUpdateBlock.includes("data.status == 'order_created' && data.reviewStatus == 'approved'"));
  assert.ok(adminUpdateBlock.includes('data.reviewedBy == request.auth.uid && data.reviewedAt == request.time'));
  assert.ok(adminUpdateBlock.includes('data.verifiedBy == request.auth.uid && data.verifiedAt == request.time'));
  assert.ok(adminUpdateBlock.includes('areValidAuditTrailUpdate(data, prev, requestId)'));
  assert.ok(adminUpdateBlock.includes("!('rejectedBy' in data)"));
  assert.ok(adminUpdateBlock.includes("!('approvedOrderId' in data)"));
});

test('05. B-01 [RUNTIME PARITY]: TypeScript verification, promotion, and rejection payloads match Candidate Rules schemas', async () => {
  const store = new Stage04O12CMockStore();
  store.seedMenuItem(makeMenuItem());
  store.seedRequest('req_b01_1', {
    requestReference: 'REQ-B01-1',
    customerUid: 'cust_1',
    customerName: 'Nora',
    customerContact: '0501112222',
    items: [{ itemId: 'espresso-flat-white', quantity: 2 }],
    status: 'pending_review',
  });

  const actor = { uid: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2', email: 'tashflow26@gmail.com' };
  const verified = await verifyOrderRequest({ store, requestId: 'req_b01_1', actor });
  const rawAfterVerify = store.requests.get('req_b01_1')!;

  assert.equal(rawAfterVerify.status, 'verified');
  assert.equal(rawAfterVerify.reviewStatus, 'verified');
  assert.equal(rawAfterVerify.verifiedBy, actor.uid);
  assert.equal(rawAfterVerify.reviewedBy, actor.uid);

  const allowedPricingKeys = new Set([
    'currency', 'orderType', 'pricingVersion', 'subtotalHalalas', 'discountHalalas',
    'taxHalalas', 'totalHalalas', 'subtotalSar', 'discountSar', 'taxSar', 'totalSar',
    'totalBillSar', 'appliedDiscountLabel', 'appliedTaxRatePercent',
    'clientSubmittedTotalSar', 'clientPriceMismatch', 'verifiedAtIso',
  ]);
  for (const key of Object.keys(verified.verification.breakdown)) {
    assert.ok(allowedPricingKeys.has(key), `Unexpected verifiedPricing key: ${key}`);
  }

  const allowedVerifiedItemKeys = new Set([
    'itemId', 'name', 'nameAr', 'price', 'basePrice', 'customizationTotal', 'lineTotal',
    'quantity', 'inStockVerified', 'selectedSizeId', 'milkOption', 'milkExtraPrice',
    'temperature', 'selectedCustomizations', 'specialInstructions', 'note', 'imageUrl',
    'submittedUnitPrice', 'priceAdjustedFromSubmitted',
  ]);
  for (const item of verified.verification.verifiedItems) {
    for (const key of Object.keys(item)) {
      assert.ok(allowedVerifiedItemKeys.has(key), `Unexpected verifiedItems key: ${key}`);
    }
  }

  const promoted = await approveAndPromoteOrderRequest({ store, requestId: 'req_b01_1', actor });
  const rawAfterApprove = store.requests.get('req_b01_1')!;
  assert.equal(rawAfterApprove.status, 'order_created');
  assert.equal(rawAfterApprove.reviewStatus, 'approved');
  assert.equal(promoted.request.approvedBy, actor.uid);
  assert.equal('rejectionReason' in rawAfterApprove, false);

  store.seedRequest('req_b01_2', {
    requestReference: 'REQ-B01-2',
    customerUid: 'cust_2',
    customerName: 'Sami',
    customerContact: '0502223333',
    items: [{ itemId: 'espresso-flat-white', quantity: 1 }],
    status: 'pending_review',
  });
  await rejectOrderRequest({
    store,
    requestId: 'req_b01_2',
    actor,
    rejectionReason: 'Machine maintenance window',
  });
  const rawAfterReject = store.requests.get('req_b01_2')!;
  assert.equal(rawAfterReject.status, 'rejected');
  assert.equal(rawAfterReject.reviewStatus, 'rejected');
  assert.equal('approvedOrderId' in rawAfterReject, false);
});

// ============================================================================
// C-01: Customization / item IDs and itemId/productId consistency
// ============================================================================
test('06. C-01: Candidate rules enforce isValidId on customization and item IDs plus itemId == productId consistency', () => {
  const rules = readWorkspaceFile('firestore.unified.candidate.rules');
  const selBlock = rules.match(/function isValidSelectedCustomization\(sel\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(selBlock.includes('isShortId(sel.groupId)'));
  assert.ok(selBlock.includes('isShortId(sel.optionId)'));

  const reqItemBlock = rules.match(/function isValidOrderRequestItem\(item, allowedKeys\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(reqItemBlock.includes('item.keys().hasOnly(allowedKeys)'));
  assert.ok(reqItemBlock.includes('isValidId(item.itemId)'));
  assert.ok(reqItemBlock.includes('isValidId(item.productId)'));
  assert.ok(reqItemBlock.includes("!('productId' in item) || item.productId == item.itemId"));
  assert.ok(reqItemBlock.includes('item.quantity >= 1 && item.quantity <= 50'));
  assert.ok(reqItemBlock.includes("item.get('specialInstructions', '') is string"));
  assert.ok(reqItemBlock.includes("item.get('specialInstructions', '').size() <= 160"));

  const reqItemsList = rules.match(/function areValidOrderRequestItems\(items\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(reqItemsList.includes('sz >= 1 && sz <= 5'));

  const lineItemBlock = rules.match(/function isValidOrderLineItem\(item, vi, allowedKeys\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(lineItemBlock.includes('item.keys().hasOnly(allowedKeys)'));
  assert.ok(lineItemBlock.includes('item.diff(vi).affectedKeys().hasOnly(['));
  assert.ok(lineItemBlock.includes("item.get('selectedCustomizations', []) == vi.get('selectedCustomizations', [])"));

  // legacy-milk compatibility check
  const res = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'espresso-flat-white',
          quantity: 1,
          selectedCustomizations: [{ groupId: 'legacy-milk', optionId: 'coconut' }],
        },
      ],
    },
    {
      menuById: new Map([['espresso-flat-white', makeMenuItem()]]),
      coffeeOptions: DEFAULT_COFFEE_OPTIONS,
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.breakdown.totalSar, 17);
});

// ============================================================================
// D-01: Order lifecycle rules prevent Cancelled reopen and Completed cancellation/reopen
// ============================================================================
test('07. D-01: Terminal order states (Cancelled, Completed) cannot transition or be deleted', () => {
  const rules = readWorkspaceFile('firestore.unified.candidate.rules');
  const transitionBlock = rules.match(/function isAllowedOrderStatusTransition\(prevStatus, nextStatus\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(transitionBlock.includes("prevStatus in ['Pending', 'Preparing', 'Ready']"));
  assert.equal(transitionBlock.includes("'Completed' &&"), false);
  assert.equal(transitionBlock.includes("'Cancelled' &&"), false);
  assert.ok(transitionBlock.includes('nextStatus != prevStatus'));

  const orderUpdateBlock = rules.match(/function isValidOrderUpdate\(data\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(orderUpdateBlock.includes('isAllowedOrderStatusTransition(e.status, d.status)'));

  const ordersMatch = rules.match(/match \/orders\/\{orderId\} \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(ordersMatch.includes('allow delete: if false;'));

  assert.equal(canTransitionOrderStatus('Pending'), true);
  assert.equal(canTransitionOrderStatus('Preparing'), true);
  assert.equal(canTransitionOrderStatus('Ready'), true);
  assert.equal(canTransitionOrderStatus('Completed'), false);
  assert.equal(canTransitionOrderStatus('Cancelled'), false);

  assert.equal(canCancelOrderStatus('Completed'), false);
  assert.equal(canCancelOrderStatus('Cancelled'), false);
});

// ============================================================================
// D-02: Cancelled orders excluded from SummaryBar totals, revenue, counts, and AOV
// ============================================================================
test('08. D-02: Cancelled orders are excluded from today counts, revenue, active/ready counts, and average order value', () => {
  const refDate = new Date(2026, 11, 14, 15, 0, 0);
  const todayTs = Timestamp.fromDate(new Date(2026, 11, 14, 11, 30, 0));
  const yesterdayTs = Timestamp.fromDate(new Date(2026, 11, 13, 11, 30, 0));

  const makeOrder = (
    id: string,
    status: Order['status'],
    totalBill: number,
    createdAt: Timestamp = todayTs
  ): Order => ({
    id,
    orderNumber: id,
    customerUid: 'c1',
    customerName: 'A',
    customerContact: '0500',
    items: [],
    totalBill,
    status,
    createdAt,
  });

  const orders: Order[] = [
    makeOrder('ord_pending', 'Pending', 20),
    makeOrder('ord_preparing', 'Preparing', 40),
    makeOrder('ord_ready', 'Ready', 30),
    makeOrder('ord_completed', 'Completed', 10),
    makeOrder('ord_cancelled_today', 'Cancelled', 500),
    makeOrder('ord_yesterday', 'Completed', 999, yesterdayTs),
  ];

  const menu: MenuItem[] = [
    makeMenuItem({ id: 'm1', inStock: true }),
    makeMenuItem({ id: 'm2', inStock: false }),
  ];

  const summary = computeDashboardOrderSummary(orders, menu, refDate);
  assert.equal(summary.todaysTotalOrders, 4);
  assert.equal(summary.todaysRevenue, 100);
  assert.equal(summary.avgOrder, 25);
  assert.equal(summary.pendingOrPreparingCount, 2);
  assert.equal(summary.readyCount, 1);
  assert.equal(summary.activeMenuCount, 1);
  assert.equal(summary.totalMenuCount, 2);
});

// ============================================================================
// E-02: Stock toggle INVALID_STOCK guard (including Out-of-Stock) & Category rename/reassign guard
// ============================================================================
test('09. E-02: Out-of-Stock toggle blocks INVALID_STOCK items; Category rename/reassign validates before writing', () => {
  // Toggling an inStock=true item WITH INVALID_STOCK to Out-of-Stock must fail closed
  const brokenStockWhileInStock = makeMenuItem({
    id: 'bad-stock-item',
    inStock: true,
    stockQuantity: null as unknown as number,
  });
  const toggleNullStock = prepareMenuStockToggleUpdate(brokenStockWhileInStock, 'TS');
  assert.equal(toggleNullStock.ok, false);
  if (!toggleNullStock.ok) {
    assert.equal(toggleNullStock.code, 'INVALID_STOCK');
  }

  const conflictingQtyAndCount = makeMenuItem({
    id: 'conflict-qty-count',
    inStock: true,
    stockQuantity: 10,
    stockCount: 5,
  });
  const toggleConflict = prepareMenuStockToggleUpdate(conflictingQtyAndCount, 'TS');
  assert.equal(toggleConflict.ok, false);
  if (!toggleConflict.ok) {
    assert.equal(toggleConflict.code, 'INVALID_STOCK');
  }

  // Valid item toggling In-Stock -> Out-of-Stock synchronizes legacy flags cleanly
  const validItem = makeMenuItem({
    id: 'valid-espresso',
    inStock: true,
    outOfStock: false,
    isAvailable: true,
    stockStatus: 'in_stock',
    stockQuantity: 8,
    stockCount: 8,
  });
  const toggleValidOff = prepareMenuStockToggleUpdate(validItem, 'TS');
  assert.equal(toggleValidOff.ok, true);
  if (toggleValidOff.ok) {
    assert.equal(toggleValidOff.nextInStock, false);
    assert.equal(toggleValidOff.stockSync.patch.inStock, false);
    assert.equal(toggleValidOff.stockSync.patch.outOfStock, true);
    assert.equal(toggleValidOff.stockSync.patch.isAvailable, false);
    assert.equal(toggleValidOff.stockSync.patch.stockStatus, 'out_of_stock');
    assert.equal(toggleValidOff.stockSync.patch.stockQuantity, 8);
    assert.equal(toggleValidOff.stockSync.patch.stockCount, 8);
  }

  // Category rename plan blocks if any item has zero-stock-inStock or INVALID_STOCK or data: imageUrl
  const invalidCatRename = prepareCategoryMenuUpdates(
    [
      makeMenuItem({ id: 'ok-1' }),
      makeMenuItem({ id: 'legacy-zero-true', inStock: true, stockQuantity: 0 }),
    ],
    'Signature Coffee',
    'TS'
  );
  assert.equal(invalidCatRename.ok, false);
  if (!invalidCatRename.ok) {
    assert.deepEqual(invalidCatRename.blockedItemIds, ['legacy-zero-true']);
  }

  const dataUriRename = prepareCategoryMenuUpdates(
    [makeMenuItem({ id: 'legacy-data-uri', imageUrl: 'data:image/png;base64,abc' })],
    'Signature Coffee',
    'TS'
  );
  assert.equal(dataUriRename.ok, false);

  const validRename = prepareCategoryMenuUpdates(
    [makeMenuItem({ id: 'ok-1' })],
    'Signature Coffee',
    'TS'
  );
  assert.equal(validRename.ok, true);
  if (validRename.ok) {
    assert.equal(validRename.updates.length, 1);
    assert.deepEqual(validRename.updates[0].patch, {
      category: 'Signature Coffee',
      updatedAt: 'TS',
    });
  }

  const menuManagerSrc = readWorkspaceFile('src/components/MenuManagerView.tsx');
  assert.ok(menuManagerSrc.includes('prepareMenuStockToggleUpdate('));
  const categoryModalSrc = readWorkspaceFile('src/components/CategoryManagerModal.tsx');
  assert.ok(categoryModalSrc.includes('prepareCategoryMenuUpdates('));
});

// ============================================================================
// E-03: Media chunk get requires parent doc existence & isAdmin() short-circuit
// ============================================================================
test('10. E-03: Candidate rules guard media chunk reads against missing parent docs and missing isPublic field', () => {
  const rules = readWorkspaceFile('firestore.unified.candidate.rules');
  const chunksBlock = rules.match(/match \/chunks\/\{chunkId\} \{[\s\S]*?\n      \}/)?.[0] || '';
  assert.ok(chunksBlock.includes('exists(/databases/$(database)/documents/mediaAssets/$(assetId))'));
  assert.ok(chunksBlock.includes("'isPublic' in get(/databases/$(database)/documents/mediaAssets/$(assetId)).data"));
  assert.ok(chunksBlock.indexOf('isAdmin()') < chunksBlock.indexOf('data.isPublic == true'));
});

// ============================================================================
// Non-speculation & Safety Boundaries
// ============================================================================
test('11. Safety boundaries: legacy Rules untouched, firebase.json not created, B-02/E-01 not guessed', () => {
  const legacyRules = readWorkspaceFile('firestore.rules');
  const sparkRules = readWorkspaceFile('firestore.spark.rules');
  const candidateRules = readWorkspaceFile('firestore.unified.candidate.rules');

  assert.equal(fs.existsSync(path.resolve(process.cwd(), 'firebase.json')), false);
  assert.equal(legacyRules.includes('isValidVerifiedPricing'), false);
  assert.equal(sparkRules.includes('isValidVerifiedPricing'), false);

  // Verify B-02 (/reports) closes client writes without speculative hasOnly,
  // and E-01 (/fcmTokens) enforces the verified Stage 04O.12D 4-field Customer contract
  const reportsBlock = candidateRules.match(/match \/reports\/\{reportId\} \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(reportsBlock.includes('allow create, update: if false;'));
  assert.equal(candidateRules.includes('function isValidReportCreate'), false);
  const fcmMatch = candidateRules.match(/match \/fcmTokens\/\{tokenId\} \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(fcmMatch.includes("incoming().keys().hasOnly(['uid', 'token', 'updatedAt', 'userAgent'])"));
  assert.ok(
    fcmMatch.includes(
      "incoming().diff(existing()).affectedKeys().hasOnly(['uid', 'token', 'updatedAt', 'userAgent'])"
    )
  );
});
