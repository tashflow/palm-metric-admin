import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
  type Firestore,
} from 'firebase/firestore';
import {
  approveAndPromoteOrderRequest,
  cancelOfficialOrder,
  createFirestoreOrderRequestStore,
  deriveDeterministicRequestId,
  startOrderRequestReview,
  verifyOrderRequest,
} from '../../src/lib/orderRequests';

const QA_PROJECT_ID = 'demo-palm-metric-qa';
const CANDIDATE_RULES_PATH = path.resolve(process.cwd(), 'firestore.unified.candidate.rules');
const ALLOWLIST_ADMIN_UID = 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2';
const ALLOWLIST_ADMIN_EMAIL = 'tashflow26@gmail.com';
const DIRECTORY_ADMIN_UID = 'dir_admin_stage04o31b';
const DIRECTORY_ADMIN_EMAIL = 'dir.admin31b@palmmetric-qa.test';

let testEnv: RulesTestEnvironment;

function asDb(fsInstance: unknown): Firestore {
  return fsInstance as Firestore;
}

function allowlistAdminDb(): Firestore {
  return asDb(
    testEnv
      .authenticatedContext(ALLOWLIST_ADMIN_UID, {
        email: ALLOWLIST_ADMIN_EMAIL,
        email_verified: true,
        firebase: { sign_in_provider: 'google.com' },
      })
      .firestore()
  );
}

function directoryAdminDb(): Firestore {
  return asDb(
    testEnv
      .authenticatedContext(DIRECTORY_ADMIN_UID, {
        email: DIRECTORY_ADMIN_EMAIL,
        email_verified: true,
        firebase: { sign_in_provider: 'google.com' },
      })
      .firestore()
  );
}

function customerDb(uid: string): Firestore {
  return asDb(
    testEnv
      .authenticatedContext(uid, {
        email: `${uid}@customer.qa.test`,
        email_verified: true,
        firebase: { sign_in_provider: 'password' },
      })
      .firestore()
  );
}

function buildMaxCustomizations(count = 8) {
  return Array.from({ length: count }, (_, idx) => ({
    groupId: `grp_${idx + 1}`,
    groupName: `Group ${idx + 1}`,
    groupNameAr: `مجموعة ${idx + 1}`,
    optionId: `opt_${idx + 1}`,
    optionName: `Option ${idx + 1}`,
    optionNameAr: `خيار ${idx + 1}`,
    additionalPrice: 1,
  }));
}

function makeReqItems(itemCount = 5) {
  return Array.from({ length: itemCount }, (_, idx) => {
    const i = idx + 1;
    return {
      itemId: `item_${i}`,
      productId: `item_${i}`,
      name: `Specialty Drink ${i}`,
      nameAr: `مشروب خاص ${i}`,
      quantity: i === 1 ? 2 : 1,
      selectedSizeId: i % 2 === 0 ? 'large' : 'regular',
      milkOption: i === 1 ? 'coconut' : 'regular',
      temperature: i % 2 === 0 ? 'Hot' : 'Cold',
      selectedCustomizations: buildMaxCustomizations(8),
      specialInstructions: 'S'.repeat(160),
      submittedUnitPrice: 15 + i + 8,
    };
  });
}

function makeVerifiedItems(itemCount = 5) {
  return Array.from({ length: itemCount }, (_, idx) => {
    const i = idx + 1;
    const qty = i === 1 ? 2 : 1;
    return {
      itemId: `item_${i}`,
      name: `Specialty Drink ${i}`,
      nameAr: `مشروب خاص ${i}`,
      price: 25,
      basePrice: 16,
      customizationTotal: 9,
      lineTotal: 25 * qty,
      quantity: qty,
      inStockVerified: true,
      selectedSizeId: i % 2 === 0 ? 'large' : 'regular',
      milkOption: i === 1 ? 'coconut' : 'regular',
      milkExtraPrice: i === 1 ? 2 : 0,
      temperature: i % 2 === 0 ? 'Hot' : 'Cold',
      selectedCustomizations: buildMaxCustomizations(8),
      specialInstructions: 'S'.repeat(160),
      note: 'S'.repeat(160),
      imageUrl: `https://cdn.example.com/menu/item_${i}.webp`,
      submittedUnitPrice: 25,
      priceAdjustedFromSubmitted: false,
    };
  });
}

function makeOrderItems(verifiedItems: Record<string, unknown>[]) {
  return verifiedItems.map((vi) => ({
    itemId: vi.itemId,
    name: vi.name,
    nameAr: vi.nameAr,
    price: vi.price,
    basePrice: vi.basePrice,
    customizationTotal: vi.customizationTotal,
    quantity: vi.quantity,
    selectedSizeId: vi.selectedSizeId,
    milkOption: vi.milkOption,
    milkExtraPrice: vi.milkExtraPrice,
    temperature: vi.temperature,
    selectedCustomizations: vi.selectedCustomizations,
    specialInstructions: vi.specialInstructions,
    note: vi.note,
    imageUrl: vi.imageUrl,
  }));
}

function makePricing() {
  return {
    currency: 'SAR',
    orderType: 'pickup',
    pricingVersion: 2,
    subtotalHalalas: 15000,
    discountHalalas: 500,
    taxHalalas: 2175,
    totalHalalas: 16675,
    subtotalSar: 150,
    discountSar: 5,
    taxSar: 21.75,
    totalSar: 166.75,
    totalBillSar: 166.75,
    appliedDiscountLabel: 'QA5',
    appliedTaxRatePercent: 15,
    clientSubmittedTotalSar: 150,
    clientPriceMismatch: true,
    verifiedAtIso: '2026-12-19T09:00:00.000Z',
  };
}

function makeAudit(uid: string, id: string, reqId: string, action: string, toStatus: string) {
  return {
    id,
    requestId: reqId,
    requestReference: 'REQ-31B',
    action,
    actorUid: uid,
    actorEmail: 'qa@palmmetric.test',
    actorRole: 'admin',
    fromStatus: 'pending_review',
    toStatus,
    note: 'QA note',
    verifiedTotalSar: 166.75,
    createdAtIso: '2026-12-19T09:00:00.000Z',
  };
}

function makeCustomerPayload(reqId: string, customerUid: string, itemCount = 5) {
  return {
    requestId: reqId,
    requestReference: 'REQ-31B',
    customerUid,
    customerName: 'Customer QA 04O.31B',
    customerContact: '0501234567',
    orderType: 'pickup',
    pickupWindow: '15 min',
    currency: 'SAR',
    lang: 'en',
    notes: 'N'.repeat(220),
    orderNote: 'N'.repeat(220),
    items: makeReqItems(itemCount),
    status: 'pending_review',
    reviewStatus: 'unreviewed',
    requestSource: 'customer-app-spark',
    sourceApp: 'customer-app-spark',
    clientEstimatedTotal: 150,
    idempotencyKey: `idem_${reqId}`,
    payloadHash: '0123456789abcdef',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function assertDeniedWithoutCelLimit(err: unknown, label: string) {
  const msg = err instanceof Error ? err.message : String(err);
  const hasCelMsg = /1000 expressions|maximum of 1000/i.test(msg);
  const hasExplicitDenial =
    /(?:false for '(?:create|update|get|list|delete)'|Unsupported operation error\.|Function not found error:|Property [a-zA-Z0-9_]+ is undefined)[^\n]*@ L(?:88\d|89\d|9\d\d)/i.test(msg);
  assert.equal(
    hasCelMsg && !hasExplicitDenial,
    false,
    `${label} unexpectedly hit 1,000-expression CEL limit without explicit rule denial: ${msg}`
  );
}

async function seedCatalogAndDirectoryAdmin(itemCount = 5) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const rootDb = asDb(ctx.firestore());
    await setDoc(doc(rootDb, 'admins', DIRECTORY_ADMIN_UID), {
      email: DIRECTORY_ADMIN_EMAIL,
      displayName: 'QA Directory Admin 31B',
      enabled: true,
      isAdmin: true,
      createdAt: serverTimestamp(),
    });
    await setDoc(doc(rootDb, 'settings', 'coffeeOptions'), {
      milkSelectionEnabled: true,
      coconutMilkExtraPrice: 2,
      hotColdSelectionEnabled: true,
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(rootDb, 'settings', 'pricing'), {
      taxEnabled: true,
      taxRatePercent: 15,
      discountEnabled: true,
      discountType: 'fixed',
      discountValue: 5,
      discountLabel: 'QA5',
      updatedAt: serverTimestamp(),
    });
    for (let i = 1; i <= itemCount; i += 1) {
      const id = `item_${i}`;
      await setDoc(doc(rootDb, 'menu', id), {
        name: `Specialty Drink ${i}`,
        nameAr: `مشروب خاص ${i}`,
        category: 'espresso',
        price: 15 + i,
        description: `QA drink ${i}`,
        descriptionAr: `مشروب اختبار ${i}`,
        inStock: true,
        isAvailable: true,
        available: true,
        outOfStock: false,
        stockStatus: 'in_stock',
        stockQuantity: 100,
        stockCount: 100,
        imageUrl: `https://cdn.example.com/menu/${id}.webp`,
        storagePath: `menu/${id}.webp`,
        allowMilkOption: true,
        coconutMilkPrice: 2,
        allowTemperature: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await setDoc(doc(rootDb, 'productCustomizations', id), {
        productId: id,
        enabled: true,
        schemaVersion: 1,
        allowSpecialInstructions: true,
        updatedBy: ALLOWLIST_ADMIN_UID,
        updatedAt: serverTimestamp(),
        groups: Array.from({ length: 8 }, (_, gIdx) => ({
          id: `grp_${gIdx + 1}`,
          name: `Group ${gIdx + 1}`,
          nameAr: `مجموعة ${gIdx + 1}`,
          type: 'single',
          required: gIdx === 0,
          minSelections: gIdx === 0 ? 1 : 0,
          maxSelections: 1,
          displayOrder: gIdx + 1,
          enabled: true,
          options: [
            {
              id: `opt_${gIdx + 1}`,
              name: `Option ${gIdx + 1}`,
              nameAr: `خيار ${gIdx + 1}`,
              additionalPrice: 1,
              enabled: true,
              isDefault: gIdx === 0,
              displayOrder: 1,
            },
          ],
        })),
      });
    }
  });
}

before(async () => {
  const rules = fs.readFileSync(CANDIDATE_RULES_PATH, 'utf8');
  testEnv = await initializeTestEnvironment({
    projectId: QA_PROJECT_ID,
    firestore: { host: '127.0.0.1', port: 8089, rules },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

after(async () => {
  await testEnv?.cleanup();
});

test('31B-01: Valid 5-item Customer create + 2-step promotion (Allowlist & Directory Admin) + 5-item atomic cancellation', async () => {
  await seedCatalogAndDirectoryAdmin(5);

  for (const variant of [
    { name: 'allowlist', db: allowlistAdminDb(), uid: ALLOWLIST_ADMIN_UID, email: ALLOWLIST_ADMIN_EMAIL },
    { name: 'directory', db: directoryAdminDb(), uid: DIRECTORY_ADMIN_UID, email: DIRECTORY_ADMIN_EMAIL },
  ]) {
    const custUid = `cust_31b_${variant.name}`;
    const dbCust = customerDb(custUid);
    const store = createFirestoreOrderRequestStore(variant.db);
    const actor = { uid: variant.uid, email: variant.email };
    const reqId = deriveDeterministicRequestId(custUid, `two_step_${variant.name}`);

    await assertSucceeds(setDoc(doc(dbCust, 'orderRequests', reqId), makeCustomerPayload(reqId, custUid, 5)));
    await assertSucceeds(startOrderRequestReview({ store, requestId: reqId, actor, note: 'Start' }));
    await assertSucceeds(verifyOrderRequest({ store, requestId: reqId, actor, note: 'Verify' }));
    const promoted = await assertSucceeds(approveAndPromoteOrderRequest({ store, requestId: reqId, actor, note: 'Promote' }));
    assert.equal(promoted.order.items.length, 5);
    assert.equal(promoted.request.status, 'order_created');
    assert.equal(promoted.order.status, 'Pending');

    // Five-item atomic cancellation restores all 5 menu docs
    await assertSucceeds(
      cancelOfficialOrder({ store, orderId: promoted.order.id, actor, reason: 'QA 5-item cancel' })
    );
    for (let i = 1; i <= 5; i += 1) {
      const m = await getDoc(doc(variant.db, 'menu', `item_${i}`));
      assert.equal(m.data()?.stockQuantity, 100);
    }
    const logs = await getDocs(collection(variant.db, 'orders', promoted.order.id, 'auditLogs'));
    assert.equal(logs.size, 1);
  }
});

test('31B-02: One-step promotion (pending_review -> order_created, append=1 & append=2) succeeds for both Allowlist and Directory Admin', async () => {
  await seedCatalogAndDirectoryAdmin(5);

  for (const variant of [
    { name: 'allowlist', db: allowlistAdminDb(), uid: ALLOWLIST_ADMIN_UID },
    { name: 'directory', db: directoryAdminDb(), uid: DIRECTORY_ADMIN_UID },
  ]) {
    for (const trailLen of [1, 2]) {
      const reqId = `req_1step_${variant.name}_${trailLen}`;
      const ordId = `ord_${reqId}`;
      const ordNum = `PM-31${variant.name === 'allowlist' ? '1' : '2'}00${trailLen}`;
      const custUid = `cust_1step_${variant.name}_${trailLen}`;

      await assertSucceeds(
        setDoc(doc(customerDb(custUid), 'orderRequests', reqId), makeCustomerPayload(reqId, custUid, 5))
      );

      const vi = makeVerifiedItems(5);
      const trail = Array.from({ length: trailLen }, (_, i) =>
        makeAudit(variant.uid, `audit_1s_${variant.name}_${trailLen}_${i}`, reqId, i === 0 ? 'approve' : 'order_promoted', 'order_created')
      );
      const b = writeBatch(variant.db);
      b.update(doc(variant.db, 'orderRequests', reqId), {
        status: 'order_created',
        reviewStatus: 'approved',
        reviewedBy: variant.uid,
        reviewedAt: serverTimestamp(),
        verifiedBy: variant.uid,
        verifiedAt: serverTimestamp(),
        approvedBy: variant.uid,
        approvedAt: serverTimestamp(),
        approvedOrderId: ordId,
        approvedOrderNumber: ordNum,
        verifiedTotalSar: 166.75,
        verifiedPricing: makePricing(),
        verifiedItems: vi,
        auditTrail: trail,
        updatedAt: serverTimestamp(),
      });
      b.set(doc(variant.db, 'orders', ordId), {
        orderNumber: ordNum,
        customerUid: custUid,
        customerName: 'Cust',
        customerContact: '0501234567',
        items: makeOrderItems(vi),
        subtotal: 150,
        discountTotal: 5,
        taxTotal: 21.75,
        totalBill: 166.75,
        currency: 'SAR',
        orderType: 'pickup',
        paymentMethod: 'pay_on_pickup',
        paymentStatus: 'unpaid',
        status: 'Pending',
        notes: 'N'.repeat(220),
        notesTruncated: true,
        sourceApp: 'palm-metric-admin-stage04l',
        lang: 'en',
        idempotencyKey: reqId,
        pricingVersion: 2,
        sourceRequestId: reqId,
        requestId: reqId,
        requestReference: 'REQ-31B',
        approvedBy: variant.uid,
        approvedAt: serverTimestamp(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      b.set(doc(variant.db, 'orderNumbers', ordNum), {
        orderNumber: ordNum,
        orderId: ordId,
        requestId: reqId,
        customerUid: custUid,
        createdAt: serverTimestamp(),
      });
      await assertSucceeds(b.commit());
    }
  }
});

test('31B-03: All 6 promotion tamper denials fail cleanly', async () => {
  await seedCatalogAndDirectoryAdmin(2);
  const dbAdmin = directoryAdminDb();
  const custUid = 'cust_tamper_31b';

  const setupVerified = async (reqId: string) => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const rootDb = asDb(ctx.firestore());
      await setDoc(doc(rootDb, 'orderRequests', reqId), {
        ...makeCustomerPayload(reqId, custUid, 2),
        status: 'verified',
        reviewStatus: 'verified',
        verifiedTotalSar: 166.75,
        verifiedPricing: makePricing(),
        verifiedItems: makeVerifiedItems(2),
        verifiedBy: DIRECTORY_ADMIN_UID,
        verifiedAt: serverTimestamp(),
      });
    });
  };

  const commitTamper = async (reqId: string, ordNum: string, patchOrderItem: (it: Record<string, unknown>) => void, patchOrder?: (o: Record<string, unknown>) => void) => {
    const ordId = `ord_${reqId}`;
    const vi = makeVerifiedItems(2);
    const items = makeOrderItems(vi) as Record<string, unknown>[];
    patchOrderItem(items[0]);
    const orderDoc: Record<string, unknown> = {
      orderNumber: ordNum,
      customerUid: custUid,
      customerName: 'Cust',
      customerContact: '0501234567',
      items,
      totalBill: 166.75,
      status: 'Pending',
      sourceRequestId: reqId,
      approvedBy: DIRECTORY_ADMIN_UID,
      approvedAt: serverTimestamp(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (patchOrder) patchOrder(orderDoc);
    const b = writeBatch(dbAdmin);
    b.update(doc(dbAdmin, 'orderRequests', reqId), {
      status: 'order_created',
      reviewStatus: 'approved',
      approvedOrderId: ordId,
      approvedOrderNumber: ordNum,
      approvedBy: DIRECTORY_ADMIN_UID,
      approvedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    b.set(doc(dbAdmin, 'orders', ordId), orderDoc);
    b.set(doc(dbAdmin, 'orderNumbers', ordNum), {
      orderNumber: ordNum,
      orderId: ordId,
      requestId: reqId,
      customerUid: custUid,
      createdAt: serverTimestamp(),
    });
    return b.commit();
  };

  // 1. Tampered order totalBill
  await setupVerified('req_t1');
  await assertFails(commitTamper('req_t1', 'PM-319001', () => {}, (o) => { o.totalBill = 0.01; }));
  // 2. Tampered line item price
  await setupVerified('req_t2');
  await assertFails(commitTamper('req_t2', 'PM-319002', (it) => { it.price = 1; }));
  // 3. Tampered line item quantity
  await setupVerified('req_t3');
  await assertFails(commitTamper('req_t3', 'PM-319003', (it) => { it.quantity = 10; }));
  // 4. Tampered line item customization
  await setupVerified('req_t4');
  await assertFails(commitTamper('req_t4', 'PM-319004', (it) => { it.selectedCustomizations = []; }));
  // 5. Tampered line item specialInstructions
  await setupVerified('req_t5');
  await assertFails(commitTamper('req_t5', 'PM-319005', (it) => { it.specialInstructions = 'TAMPERED'; }));
  // 6. Tampered line item imageUrl (case-insensitive data URI)
  await setupVerified('req_t6');
  await assertFails(commitTamper('req_t6', 'PM-319006', (it) => { it.imageUrl = 'DATA:image/png;base64,abc'; }));
});

test('31B-04: Verified item validation rejects invalid price, quantity, and imageUrl (type, >2048, case-insensitive/whitespace data:)', async () => {
  await seedCatalogAndDirectoryAdmin(1);
  const dbAdmin = directoryAdminDb();
  const custUid = 'cust_vi_31b';

  const attemptVerify = async (reqId: string, mutator: (item: Record<string, unknown>) => void) => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(asDb(ctx.firestore()), 'orderRequests', reqId), makeCustomerPayload(reqId, custUid, 1));
    });
    const item = makeVerifiedItems(1)[0] as Record<string, unknown>;
    mutator(item);
    return updateDoc(doc(dbAdmin, 'orderRequests', reqId), {
      status: 'verified',
      reviewStatus: 'verified',
      verifiedBy: DIRECTORY_ADMIN_UID,
      verifiedAt: serverTimestamp(),
      verifiedTotalSar: 166.75,
      verifiedPricing: makePricing(),
      verifiedItems: [item],
      updatedAt: serverTimestamp(),
    });
  };

  // Price invalid cases
  for (const [label, badPrice] of [
    ['negative price', -0.01],
    ['string price', '25'],
    ['bool price', true],
    ['null price', null],
  ] as const) {
    const err = await assertFails(attemptVerify(`req_p_${label.replace(/\s+/g, '_')}`, (it) => { it.price = badPrice; }));
    assertDeniedWithoutCelLimit(err, label);
  }

  // Quantity invalid cases
  for (const [label, badQty] of [
    ['qty 0', 0],
    ['qty 51', 51],
    ['qty negative', -2],
    ['qty float', 1.5],
    ['qty string', '2'],
  ] as const) {
    const err = await assertFails(attemptVerify(`req_q_${label.replace(/\s+/g, '_')}`, (it) => { it.quantity = badQty; }));
    assertDeniedWithoutCelLimit(err, label);
  }

  // imageUrl invalid cases (type, >2048, case-insensitive/whitespace/newline data: prefix)
  for (const [label, badImg] of [
    ['img int', 12345],
    ['img list', ['https://a.com/x.png']],
    ['img 2049 chars', 'https://cdn.example.com/' + 'a'.repeat(2025)],
    ['img DATA uppercase', 'DATA:image/png;base64,abc'],
    ['img Data mixed', 'Data:image/svg+xml,<svg/>'],
    ['img ws+dAtA', '   dAtA:image/png;base64,abc'],
    ['img nl+data', '\ndata:text/html,hi'],
  ] as const) {
    const err = await assertFails(attemptVerify(`req_i_${label.replace(/\W+/g, '_')}`, (it) => { it.imageUrl = badImg; }));
    assertDeniedWithoutCelLimit(err, label);
  }

  // Valid boundary imageUrl (2048 chars) and valid qty 50 and price 0 MUST succeed
  await assertSucceeds(
    attemptVerify('req_vi_valid_bounds', (it) => {
      it.price = 0;
      it.quantity = 50;
      it.imageUrl = 'https://cdn.example.com/' + 'a'.repeat(2024);
    })
  );
});

test('31B-05: Strict standalone order line item validation denies forged seeded verifiedItems on /orders create', async () => {
  await seedCatalogAndDirectoryAdmin(1);
  const dbAdmin = directoryAdminDb();
  const custUid = 'cust_ord_sa_31b';

  const attemptSeededPromote = async (reqId: string, ordNum: string, mutator: (it: Record<string, unknown>) => void) => {
    const badVi = makeVerifiedItems(1)[0] as Record<string, unknown>;
    mutator(badVi);
    const badOrderItem = makeOrderItems([badVi])[0];
    // Simulate bypassing Rules to pre-seed an invalid verifiedItems entry
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(asDb(ctx.firestore()), 'orderRequests', reqId), {
        ...makeCustomerPayload(reqId, custUid, 1),
        status: 'verified',
        reviewStatus: 'verified',
        verifiedTotalSar: 166.75,
        verifiedPricing: makePricing(),
        verifiedItems: [badVi],
        verifiedBy: DIRECTORY_ADMIN_UID,
        verifiedAt: serverTimestamp(),
      });
    });
    const ordId = `ord_${reqId}`;
    const b = writeBatch(dbAdmin);
    b.update(doc(dbAdmin, 'orderRequests', reqId), {
      status: 'order_created',
      reviewStatus: 'approved',
      approvedOrderId: ordId,
      approvedOrderNumber: ordNum,
      approvedBy: DIRECTORY_ADMIN_UID,
      approvedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    b.set(doc(dbAdmin, 'orders', ordId), {
      orderNumber: ordNum,
      customerUid: custUid,
      customerName: 'Cust',
      customerContact: '0501234567',
      items: [badOrderItem],
      totalBill: 166.75,
      status: 'Pending',
      sourceRequestId: reqId,
      approvedBy: DIRECTORY_ADMIN_UID,
      approvedAt: serverTimestamp(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    b.set(doc(dbAdmin, 'orderNumbers', ordNum), {
      orderNumber: ordNum,
      orderId: ordId,
      requestId: reqId,
      customerUid: custUid,
      createdAt: serverTimestamp(),
    });
    return b.commit();
  };

  await assertFails(attemptSeededPromote('req_sa_price', 'PM-318001', (it) => { it.price = -5; }));
  await assertFails(attemptSeededPromote('req_sa_qty', 'PM-318002', (it) => { it.quantity = 51; }));
  await assertFails(attemptSeededPromote('req_sa_img_ci', 'PM-318003', (it) => { it.imageUrl = '  DaTa:image/png;base64,abc'; }));
  await assertFails(attemptSeededPromote('req_sa_img_len', 'PM-318004', (it) => { it.imageUrl = 'https://a.com/' + 'z'.repeat(2035); }));
  await assertFails(attemptSeededPromote('req_sa_img_type', 'PM-318005', (it) => { it.imageUrl = 999; }));
});

test('31B-06: Strict audit entry ID validation rejects empty, spaces, punctuation, slashes, and >128 chars; rejects non-list auditTrail', async () => {
  await seedCatalogAndDirectoryAdmin(1);
  const dbAdmin = directoryAdminDb();
  const custUid = 'cust_aud_31b';

  const attemptAudit = async (reqId: string, trailValue: unknown) => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(asDb(ctx.firestore()), 'orderRequests', reqId), makeCustomerPayload(reqId, custUid, 1));
    });
    return updateDoc(doc(dbAdmin, 'orderRequests', reqId), {
      status: 'reviewing',
      reviewStatus: 'in_review',
      reviewedBy: DIRECTORY_ADMIN_UID,
      reviewedAt: serverTimestamp(),
      auditTrail: trailValue,
      updatedAt: serverTimestamp(),
    });
  };

  for (const [label, badId] of [
    ['empty id', ''],
    ['space in id', 'audit bad'],
    ['dot in id', 'audit.bad'],
    ['slash in id', 'audit/bad'],
    ['129 chars', 'a'.repeat(129)],
    ['int id', 12345],
  ] as const) {
    const reqId = `req_aid_${label.replace(/\W+/g, '_')}`;
    const err = await assertFails(attemptAudit(reqId, [makeAudit(DIRECTORY_ADMIN_UID, badId as string, reqId, 'start_review', 'reviewing')]));
    assertDeniedWithoutCelLimit(err, label);
  }

  // Non-list empty map / string auditTrail MUST be denied (cannot bypass trail is list)
  await assertFails(attemptAudit('req_aid_map', {}));
  await assertFails(attemptAudit('req_aid_str', ''));

  // Valid boundary ID (128 chars, letters/digits/_/-) MUST succeed
  await assertSucceeds(
    attemptAudit('req_aid_ok', [makeAudit(DIRECTORY_ADMIN_UID, 'A_1-' + 'b'.repeat(124), 'req_aid_ok', 'start_review', 'reviewing')])
  );

  // Audit log update & delete remain denied
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(asDb(ctx.firestore()), 'orderRequests', 'req_aid_ok', 'auditLogs', 'log_imm_1'), {
      requestId: 'req_aid_ok',
      action: 'start_review',
      actorUid: DIRECTORY_ADMIN_UID,
      createdAt: serverTimestamp(),
    });
  });
  await assertFails(updateDoc(doc(dbAdmin, 'orderRequests', 'req_aid_ok', 'auditLogs', 'log_imm_1'), { action: 'verify' }));
  await assertFails(deleteDoc(doc(dbAdmin, 'orderRequests', 'req_aid_ok', 'auditLogs', 'log_imm_1')));
});

test('31B-07: Documented CEL limit boundary — invalid specialInstructions, selectedCustomizations count, name, nameAr on /orderRequests verifiedItems are NOT enforced inside CEL (verified empirically)', async () => {
  // This test explicitly records the verified Firestore 1,000-expression CEL boundary limitation so it is never silently hidden.
  await seedCatalogAndDirectoryAdmin(1);
  const dbAdmin = directoryAdminDb();
  const custUid = 'cust_lim_31b';
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(asDb(ctx.firestore()), 'orderRequests', 'req_lim_1'), makeCustomerPayload('req_lim_1', custUid, 1));
  });
  const item = makeVerifiedItems(1)[0] as Record<string, unknown>;
  item.name = 'x'.repeat(200);
  item.nameAr = 'ع'.repeat(200);
  item.specialInstructions = 's'.repeat(300);
  item.selectedCustomizations = buildMaxCustomizations(10);

  // Known limitation documented honestly: accepted by Rules when Admin writes verifiedItems directly due to 1,000-expr CEL budget on 5-item verify
  await assertSucceeds(
    updateDoc(doc(dbAdmin, 'orderRequests', 'req_lim_1'), {
      status: 'verified',
      reviewStatus: 'verified',
      verifiedBy: DIRECTORY_ADMIN_UID,
      verifiedAt: serverTimestamp(),
      verifiedTotalSar: 166.75,
      verifiedPricing: makePricing(),
      verifiedItems: [item],
      updatedAt: serverTimestamp(),
    })
  );
});
