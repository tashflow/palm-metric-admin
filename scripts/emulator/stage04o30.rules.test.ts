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
  deleteField,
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
  createCustomerOrderRequest,
  createFirestoreOrderRequestStore,
  deriveDeterministicRequestId,
  OrderWorkflowError,
  startOrderRequestReview,
  verifyOrderRequest,
} from '../../src/lib/orderRequests';

const QA_PROJECT_ID = 'demo-palm-metric-qa';
const CANDIDATE_RULES_PATH = path.resolve(process.cwd(), 'firestore.unified.candidate.rules');
const ALLOWLIST_ADMIN_UID = 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2';
const ALLOWLIST_ADMIN_EMAIL = 'tashflow26@gmail.com';
const DIRECTORY_ADMIN_UID = 'dir_admin_stage04o30_01';
const DIRECTORY_ADMIN_EMAIL = 'dir.admin@palmmetric-qa.test';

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

async function seedCatalogAndDirectoryAdmin(itemCount = 5) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const rootDb = asDb(ctx.firestore());
    await setDoc(doc(rootDb, 'admins', DIRECTORY_ADMIN_UID), {
      email: DIRECTORY_ADMIN_EMAIL,
      displayName: 'QA Directory Admin',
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
            {
              id: `opt_disabled_${gIdx + 1}`,
              name: `Disabled ${gIdx + 1}`,
              nameAr: `معطل ${gIdx + 1}`,
              additionalPrice: 9,
              enabled: false,
              isDefault: false,
              displayOrder: 2,
            },
          ],
        })),
      });
    }
  });
}

function makeCustomer04O29CreatePayload(
  reqId: string,
  customerUid: string,
  itemCount: number,
  overrides: Record<string, unknown> = {}
) {
  const items = Array.from({ length: itemCount }, (_, idx) => {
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
  return {
    requestId: reqId,
    requestReference: `REQ-30${String(itemCount).padStart(4, '0')}`,
    customerUid,
    customerName: 'Customer QA 04O.30',
    customerContact: '0501234567',
    orderType: 'pickup',
    pickupWindow: '15 min',
    currency: 'SAR',
    lang: 'en',
    notes: 'N'.repeat(220),
    orderNote: 'N'.repeat(220),
    items,
    status: 'pending_review',
    reviewStatus: 'unreviewed',
    requestSource: 'customer-app-spark',
    sourceApp: 'customer-app-spark',
    clientEstimatedTotal: 123,
    idempotencyKey: `idem_${reqId}`,
    payloadHash: '0123456789abcdef',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...overrides,
  };
}

function assertNotCelLimitError(err: unknown, contextLabel: string) {
  const msg = err instanceof Error ? err.message : String(err);
  const hasCelMsg = /1000 expressions|maximum of 1000/i.test(msg);
  const hasExplicitRuleFalse = /false for '(?:create|update|get|list|delete)' @ L(?:88\d|89\d|9\d\d)/i.test(msg);
  assert.equal(
    hasCelMsg && !hasExplicitRuleFalse,
    false,
    `${contextLabel} hit Firestore 1,000-expression CEL limit without rule denial: ${msg}`
  );
}

before(async () => {
  const rules = fs.readFileSync(CANDIDATE_RULES_PATH, 'utf8');
  testEnv = await initializeTestEnvironment({
    projectId: QA_PROJECT_ID,
    firestore: {
      host: '127.0.0.1',
      port: 8089,
      rules,
    },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

after(async () => {
  await testEnv?.cleanup();
});

test('01. One-item full lifecycle (create without selectedByGroup/auditTrail -> start_review -> verify -> atomic order_created + stock deduction)', async () => {
  await seedCatalogAndDirectoryAdmin(1);
  const custUid = 'cust_30_1';
  const dbCust = customerDb(custUid);
  const dbAdmin = directoryAdminDb();
  const store = createFirestoreOrderRequestStore(dbAdmin);
  const actor = { uid: DIRECTORY_ADMIN_UID, email: DIRECTORY_ADMIN_EMAIL };

  const reqId = deriveDeterministicRequestId(custUid, 'one_item_key');
  const payload = makeCustomer04O29CreatePayload(reqId, custUid, 1, {
    idempotencyKey: 'one_item_key',
  });
  await assertSucceeds(setDoc(doc(dbCust, 'orderRequests', reqId), payload));

  await assertSucceeds(
    startOrderRequestReview({ store, requestId: reqId, actor, note: 'Starting review' })
  );
  await assertSucceeds(
    verifyOrderRequest({ store, requestId: reqId, actor, note: 'Verified pricing' })
  );
  const promoted = await assertSucceeds(
    approveAndPromoteOrderRequest({ store, requestId: reqId, actor, note: 'Approved' })
  );
  assert.equal(promoted.idempotentReplay, false);
  assert.equal(promoted.request.status, 'order_created');
  assert.equal(promoted.order.status, 'Pending');
  const menuSnap = await getDoc(doc(dbAdmin, 'menu', 'item_1'));
  assert.equal(menuSnap.data()?.stockQuantity, 98);
});

test('02. Five-item maximum Stage 04O.29 contract (no selectedByGroup, no initial auditTrail) -> start_review -> verify -> verified->order_created promotion (Allowlist & Directory Admin)', async () => {
  await seedCatalogAndDirectoryAdmin(5);

  for (const [vIdx, variant] of [
    { name: 'allowlist', db: allowlistAdminDb(), uid: ALLOWLIST_ADMIN_UID, email: ALLOWLIST_ADMIN_EMAIL },
    { name: 'directory', db: directoryAdminDb(), uid: DIRECTORY_ADMIN_UID, email: DIRECTORY_ADMIN_EMAIL },
  ].entries()) {
    const custUid = `cust_30_5_${variant.name}`;
    const dbCust = customerDb(custUid);
    const store = createFirestoreOrderRequestStore(variant.db);
    const actor = { uid: variant.uid, email: variant.email };
    const reqId = deriveDeterministicRequestId(custUid, `five_item_${variant.name}`);

    // Customer create (NO selectedByGroup, NO initial auditTrail)
    await assertSucceeds(
      setDoc(
        doc(dbCust, 'orderRequests', reqId),
        makeCustomer04O29CreatePayload(reqId, custUid, 5, {
          idempotencyKey: `five_item_${variant.name}`,
        })
      )
    );

    // Admin start_review with auditTrail + auditLogs
    await assertSucceeds(
      startOrderRequestReview({ store, requestId: reqId, actor, note: 'Review started' })
    );

    // Admin verify with all 5 verifiedItems + verifiedPricing + auditTrail + auditLogs
    await assertSucceeds(
      verifyOrderRequest({ store, requestId: reqId, actor, note: 'Verified 5 items' })
    );

    // Admin atomic promotion: verified -> order_created with auditTrail + auditLogs + /orders + /orderNumbers + /menu deductions
    const promoted = await assertSucceeds(
      approveAndPromoteOrderRequest({ store, requestId: reqId, actor, note: 'Promote 5 items' })
    );
    assert.equal(promoted.idempotentReplay, false);
    assert.equal(promoted.order.items.length, 5);
    assert.equal(promoted.order.status, 'Pending');
    assert.equal(promoted.request.status, 'order_created');
    assert.equal(promoted.request.auditTrail?.length, 5);

    // Verify all 5 menu docs decremented accurately across iterations
    for (let i = 1; i <= 5; i += 1) {
      const m = await getDoc(doc(variant.db, 'menu', `item_${i}`));
      const perOrderQty = i === 1 ? 2 : 1;
      assert.equal(m.data()?.stockQuantity, 100 - perOrderQty * (vIdx + 1));
    }

    // Verify immutable orderRequest auditLogs subcollection has all 5 entries
    const logs = await getDocs(collection(variant.db, 'orderRequests', reqId, 'auditLogs'));
    assert.equal(logs.size, 5);
  }
});

test('03. Five-item promotion with ALL optional /orders and /orderRequests fields written directly via batch (worst-case CEL budget)', async () => {
  await seedCatalogAndDirectoryAdmin(5);
  const custUid = 'cust_30_5_direct';
  const dbCust = customerDb(custUid);
  const dbDir = directoryAdminDb();
  const reqId = deriveDeterministicRequestId(custUid, 'five_direct');
  const ordId = `ord_${reqId}`;
  const orderNumber = 'PM-300005';

  await assertSucceeds(
    setDoc(
      doc(dbCust, 'orderRequests', reqId),
      makeCustomer04O29CreatePayload(reqId, custUid, 5, { idempotencyKey: 'five_direct' })
    )
  );

  // Move to verified first
  const store = createFirestoreOrderRequestStore(dbDir);
  const actor = { uid: DIRECTORY_ADMIN_UID, email: DIRECTORY_ADMIN_EMAIL };
  const verified = await assertSucceeds(
    verifyOrderRequest({ store, requestId: reqId, actor, note: 'Pre-verified' })
  );
  const reqSnap = await getDoc(doc(dbDir, 'orderRequests', reqId));
  const prevTrail = (reqSnap.data()?.auditTrail || []) as Record<string, unknown>[];

  // Atomic batch with FULL 3-entry append + ALL optional fields on /orders + /orderNumbers + 5 verifiedItems
  const batch = writeBatch(dbDir);
  const newAuditEntries = ['price_verified', 'approve', 'order_promoted'].map((action, idx) => ({
    id: `audit_max_${idx + 1}`,
    requestId: reqId,
    requestReference: 'REQ-300005',
    action,
    actorUid: DIRECTORY_ADMIN_UID,
    actorEmail: DIRECTORY_ADMIN_EMAIL,
    actorRole: 'admin',
    fromStatus: 'verified',
    toStatus: 'order_created',
    note: 'A'.repeat(100),
    approvedOrderId: ordId,
    approvedOrderNumber: orderNumber,
    verifiedTotalSar: verified.verification.breakdown.totalSar,
    createdAtIso: '2026-12-19T08:55:00.000Z',
  }));
  batch.update(doc(dbDir, 'orderRequests', reqId), {
    status: 'order_created',
    reviewStatus: 'approved',
    approvedOrderId: ordId,
    approvedOrderNumber: orderNumber,
    approvedBy: DIRECTORY_ADMIN_UID,
    approvedByEmail: DIRECTORY_ADMIN_EMAIL,
    approvedAt: serverTimestamp(),
    verifiedTotalSar: verified.verification.breakdown.totalSar,
    verifiedPricing: {
      ...verified.verification.breakdown,
      verifiedAtIso: '2026-12-19T08:55:00.000Z',
    },
    verifiedItems: verified.verification.verifiedItems,
    auditTrail: [...prevTrail, ...newAuditEntries],
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(dbDir, 'orders', ordId), {
    orderNumber,
    customerUid: custUid,
    customerName: 'Customer QA 04O.30',
    customerContact: '0501234567',
    items: verified.verification.verifiedItems.map((vi) => ({
      itemId: vi.itemId,
      name: vi.name,
      nameAr: vi.nameAr,
      price: vi.price,
      basePrice: vi.basePrice,
      customizationTotal: vi.customizationTotal,
      quantity: vi.quantity,
      selectedSizeId: vi.selectedSizeId,
      ...(vi.milkOption ? { milkOption: vi.milkOption } : {}),
      ...(vi.milkExtraPrice !== undefined ? { milkExtraPrice: vi.milkExtraPrice } : {}),
      ...(vi.temperature ? { temperature: vi.temperature } : {}),
      selectedCustomizations: vi.selectedCustomizations,
      specialInstructions: vi.specialInstructions,
      note: vi.note,
      imageUrl: vi.imageUrl,
    })),
    subtotal: verified.verification.breakdown.subtotalSar,
    discountTotal: verified.verification.breakdown.discountSar,
    taxTotal: verified.verification.breakdown.taxSar,
    totalBill: verified.verification.breakdown.totalSar,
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
    requestReference: 'REQ-300005',
    approvedBy: DIRECTORY_ADMIN_UID,
    approvedByEmail: DIRECTORY_ADMIN_EMAIL,
    approvedAt: serverTimestamp(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(dbDir, 'orderNumbers', orderNumber), {
    orderNumber,
    orderId: ordId,
    requestId: reqId,
    customerUid: custUid,
    createdAt: serverTimestamp(),
  });
  for (const entry of newAuditEntries) {
    batch.set(doc(dbDir, 'orderRequests', reqId, 'auditLogs', entry.id), {
      ...entry,
      createdAt: serverTimestamp(),
    });
  }
  await assertSucceeds(batch.commit());
});

test('04. Concurrent duplicate promotion, Customer A/B isolation, idempotency replay/altered payload', async () => {
  await seedCatalogAndDirectoryAdmin(2);
  const custA = 'cust_30_a';
  const custB = 'cust_30_b';
  const dbCustA = customerDb(custA);
  const dbCustB = customerDb(custB);
  const dbAdmin = directoryAdminDb();
  const store = createFirestoreOrderRequestStore(dbAdmin);
  const actor = { uid: DIRECTORY_ADMIN_UID, email: DIRECTORY_ADMIN_EMAIL };

  const reqInput = {
    customerUid: custA,
    customerName: 'Cust A',
    customerContact: '0500000001',
    items: [
      { itemId: 'item_1', name: 'Specialty Drink 1', quantity: 2, selectedCustomizations: buildMaxCustomizations(8) },
      { itemId: 'item_2', name: 'Specialty Drink 2', quantity: 1, selectedCustomizations: buildMaxCustomizations(8) },
    ],
    notes: 'Pickup soon',
    clientEstimatedTotal: 60,
    lang: 'en' as const,
    idempotencyKey: 'key_conc_30',
  };

  const [r1, r2] = await Promise.all([
    createCustomerOrderRequest(dbCustA, reqInput),
    createCustomerOrderRequest(dbCustA, reqInput),
  ]);
  assert.equal(r1.requestId, r2.requestId);
  assert.equal(Number(r1.idempotentReplay) + Number(r2.idempotentReplay), 1);

  // Altered payload with same key rejected
  await assert.rejects(
    () => createCustomerOrderRequest(dbCustA, { ...reqInput, notes: 'Altered note' }),
    (err) => err instanceof OrderWorkflowError && err.code === 'IDEMPOTENCY_PAYLOAD_MISMATCH'
  );

  // Customer B cannot read or overwrite Customer A's request
  const errRead = await assertFails(getDoc(doc(dbCustB, 'orderRequests', r1.requestId)));
  assertNotCelLimitError(errRead, 'Customer B read');
  const errOverwrite = await assertFails(
    setDoc(
      doc(dbCustB, 'orderRequests', r1.requestId),
      makeCustomer04O29CreatePayload(r1.requestId, custB, 1)
    )
  );
  assertNotCelLimitError(errOverwrite, 'Customer B overwrite');

  // Verify -> concurrent duplicate promotion attempts: stock deducted strictly ONCE
  await assertSucceeds(verifyOrderRequest({ store, requestId: r1.requestId, actor }));
  const settled = await Promise.allSettled([
    approveAndPromoteOrderRequest({ store, requestId: r1.requestId, actor }),
    approveAndPromoteOrderRequest({ store, requestId: r1.requestId, actor }),
  ]);
  const fulfilled = settled.filter(
    (s): s is PromiseFulfilledResult<Awaited<ReturnType<typeof approveAndPromoteOrderRequest>>> =>
      s.status === 'fulfilled'
  );
  assert.ok(fulfilled.length >= 1);
  // Sequential replay returns idempotentReplay: true
  const replay = await assertSucceeds(
    approveAndPromoteOrderRequest({ store, requestId: r1.requestId, actor })
  );
  assert.equal(replay.idempotentReplay, true);

  const m1 = await getDoc(doc(dbAdmin, 'menu', 'item_1'));
  const m2 = await getDoc(doc(dbAdmin, 'menu', 'item_2'));
  assert.equal(m1.data()?.stockQuantity, 98);
  assert.equal(m2.data()?.stockQuantity, 99);

  // Customer B cannot read Customer A's promoted order
  const errOrdRead = await assertFails(getDoc(doc(dbCustB, 'orders', `ord_${r1.requestId}`)));
  assertNotCelLimitError(errOrdRead, 'Customer B order read');
});

test('05. Security denials: invalid status transitions, forged financials, audit log mutation/delete, altered promotion payload, cancellation restoration', async () => {
  await seedCatalogAndDirectoryAdmin(2);
  const custUid = 'cust_30_sec';
  const dbCust = customerDb(custUid);
  const dbAdmin = allowlistAdminDb();
  const store = createFirestoreOrderRequestStore(dbAdmin);
  const actor = { uid: ALLOWLIST_ADMIN_UID, email: ALLOWLIST_ADMIN_EMAIL };

  const reqId = deriveDeterministicRequestId(custUid, 'sec_key_1');
  await assertSucceeds(
    setDoc(
      doc(dbCust, 'orderRequests', reqId),
      makeCustomer04O29CreatePayload(reqId, custUid, 2, { idempotencyKey: 'sec_key_1' })
    )
  );
  await assertSucceeds(startOrderRequestReview({ store, requestId: reqId, actor }));
  const verified = await assertSucceeds(
    verifyOrderRequest({ store, requestId: reqId, actor })
  );

  // Forged financial total (verifiedTotalSar != verifiedPricing.totalSar) MUST fail for non-CEL reason
  const errForgedTotal = await assertFails(
    updateDoc(doc(dbAdmin, 'orderRequests', reqId), {
      verifiedTotalSar: 0.01,
      updatedAt: serverTimestamp(),
    })
  );
  assertNotCelLimitError(errForgedTotal, 'Forged verifiedTotalSar');

  // Invalid status transition (verified -> reviewing) MUST fail for non-CEL reason
  const errInvalidStatus = await assertFails(
    updateDoc(doc(dbAdmin, 'orderRequests', reqId), {
      status: 'reviewing',
      reviewStatus: 'in_review',
      updatedAt: serverTimestamp(),
    })
  );
  assertNotCelLimitError(errInvalidStatus, 'Invalid status verified->reviewing');

  // Customer cannot self-promote or create /orders or write /orderNumbers
  const errCustOrd = await assertFails(
    setDoc(doc(dbCust, 'orders', `ord_${reqId}`), {
      orderNumber: 'PM-999111',
      customerUid: custUid,
      status: 'Pending',
      totalBill: 1,
      items: [{ itemId: 'item_1', price: 1, quantity: 1 }],
      sourceRequestId: reqId,
      approvedBy: custUid,
      approvedAt: serverTimestamp(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  assertNotCelLimitError(errCustOrd, 'Customer create /orders');

  // Embedded auditTrail deleteField MUST fail for non-CEL reason
  const errTrailDelete = await assertFails(
    updateDoc(doc(dbAdmin, 'orderRequests', reqId), {
      auditTrail: deleteField(),
      updatedAt: serverTimestamp(),
    })
  );
  assertNotCelLimitError(errTrailDelete, 'auditTrail deleteField');

  // Embedded auditTrail prefix rewrite MUST fail for non-CEL reason
  const reqSnap = await getDoc(doc(dbAdmin, 'orderRequests', reqId));
  const existingTrail = (reqSnap.data()?.auditTrail || []) as Record<string, unknown>[];
  assert.ok(existingTrail.length >= 1);
  const errTrailMutate = await assertFails(
    updateDoc(doc(dbAdmin, 'orderRequests', reqId), {
      auditTrail: [{ ...existingTrail[0], note: 'TAMPERED' }, ...existingTrail.slice(1)],
      updatedAt: serverTimestamp(),
    })
  );
  assertNotCelLimitError(errTrailMutate, 'auditTrail prefix mutation');

  // Subcollection /orderRequests/{reqId}/auditLogs update & delete MUST fail
  const subLogs = await getDocs(collection(dbAdmin, 'orderRequests', reqId, 'auditLogs'));
  const firstLogId = subLogs.docs[0].id;
  await assertFails(
    updateDoc(doc(dbAdmin, 'orderRequests', reqId, 'auditLogs', firstLogId), { note: 'TAMPERED' })
  );
  await assertFails(deleteDoc(doc(dbAdmin, 'orderRequests', reqId, 'auditLogs', firstLogId)));

  // Promotion with mismatched totalBill (/orders vs /orderRequests verifiedPricing.totalSar) MUST fail
  const forgedOrdId = `ord_${reqId}`;
  const forgedBatch = writeBatch(dbAdmin);
  forgedBatch.update(doc(dbAdmin, 'orderRequests', reqId), {
    status: 'order_created',
    reviewStatus: 'approved',
    approvedOrderId: forgedOrdId,
    approvedOrderNumber: 'PM-888888',
    approvedBy: ALLOWLIST_ADMIN_UID,
    approvedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  forgedBatch.set(doc(dbAdmin, 'orders', forgedOrdId), {
    orderNumber: 'PM-888888',
    customerUid: custUid,
    customerName: 'Tampered',
    customerContact: '0500000000',
    items: verified.verification.verifiedItems.map((vi) => ({
      itemId: vi.itemId,
      name: vi.name,
      price: vi.price,
      basePrice: vi.basePrice,
      customizationTotal: vi.customizationTotal,
      quantity: vi.quantity,
    })),
    totalBill: 1, // forged!
    status: 'Pending',
    sourceRequestId: reqId,
    approvedBy: ALLOWLIST_ADMIN_UID,
    approvedAt: serverTimestamp(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  forgedBatch.set(doc(dbAdmin, 'orderNumbers', 'PM-888888'), {
    orderNumber: 'PM-888888',
    orderId: forgedOrdId,
    requestId: reqId,
    customerUid: custUid,
    createdAt: serverTimestamp(),
  });
  const errForgedPromo = await assertFails(forgedBatch.commit());
  assertNotCelLimitError(errForgedPromo, 'Forged promotion totalBill mismatch');

  // Legitimate promotion succeeds -> then cancelOfficialOrder restores stock cleanly
  const promoted = await assertSucceeds(
    approveAndPromoteOrderRequest({ store, requestId: reqId, actor })
  );
  assert.equal((await getDoc(doc(dbAdmin, 'menu', 'item_1'))).data()?.stockQuantity, 98);
  assert.equal((await getDoc(doc(dbAdmin, 'menu', 'item_2'))).data()?.stockQuantity, 99);

  await assertSucceeds(
    cancelOfficialOrder({
      store,
      orderId: promoted.order.id,
      actor,
      reason: 'QA cancellation restoration',
    })
  );
  assert.equal((await getDoc(doc(dbAdmin, 'menu', 'item_1'))).data()?.stockQuantity, 100);
  assert.equal((await getDoc(doc(dbAdmin, 'menu', 'item_2'))).data()?.stockQuantity, 100);

  // Order auditLogs update & delete MUST fail
  const ordLogs = await getDocs(collection(dbAdmin, 'orders', promoted.order.id, 'auditLogs'));
  assert.equal(ordLogs.size, 1);
  await assertFails(
    updateDoc(doc(dbAdmin, 'orders', promoted.order.id, 'auditLogs', ordLogs.docs[0].id), {
      note: 'TAMPERED',
    })
  );
  await assertFails(
    deleteDoc(doc(dbAdmin, 'orders', promoted.order.id, 'auditLogs', ordLogs.docs[0].id))
  );
});
