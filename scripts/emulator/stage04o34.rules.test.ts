import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  doc,
  getDoc,
  getDocs,
  collection,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Firestore,
} from 'firebase/firestore';
import {
  OrderWorkflowError,
  approveAndPromoteOrderRequest,
  createCustomerOrderRequest,
  createFirestoreOrderRequestStore,
  deriveDeterministicRequestId,
  getDeterministicOrderId,
  getOfficialOrderNumber,
  rejectOrderRequest,
  startOrderRequestReview,
  verifyOrderRequest,
} from '../../src/lib/orderRequests';
import {
  type MilkOption,
  type OrderRequestItemInput,
  type TemperatureOption,
} from '../../src/types';

const QA_PROJECT_ID = 'demo-palm-metric-qa';
const EMULATOR_HOST = '127.0.0.1';
const EMULATOR_PORT = 8089;
const CANDIDATE_RULES_PATH = path.resolve(process.cwd(), 'firestore.unified.candidate.rules');
const EXPECTED_RULES_BYTES = 54920;
const EXPECTED_RULES_SHA256 = 'fa9170a3a012b54874881b4ef3d7cc81ff637fc5b9eb420b4104f6c3f36d26b2';

const ALLOWLIST_ADMIN_UID = 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2';
const DIRECTORY_ADMIN_UID = 'dir_admin_stage04o34';
const DIRECTORY_ADMIN_EMAIL = 'dir.admin34@palmmetric-qa.test';

let testEnv: RulesTestEnvironment;

function asDb(fsInstance: unknown): Firestore {
  return fsInstance as Firestore;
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
  return Array.from({ length: count }, (_, idx) => {
    const num = idx + 1;
    if (idx === 0) {
      return {
        groupId: 'size',
        groupName: 'Cup Size',
        groupNameAr: 'حجم الكوب',
        optionId: 'large',
        optionName: 'Large',
        optionNameAr: 'كبير',
        additionalPrice: 4,
      };
    }
    return {
      groupId: `grp_${num}`,
      groupName: `Group ${num}`,
      groupNameAr: `مجموعة ${num}`,
      optionId: `opt_${num}`,
      optionName: `Option ${num}`,
      optionNameAr: `خيار ${num}`,
      additionalPrice: 1,
    };
  });
}

function makeFiveCustomerItems(itemCount = 5): OrderRequestItemInput[] {
  return Array.from({ length: itemCount }, (_, idx) => {
    const i = idx + 1;
    const milkOption: MilkOption = i === 1 ? 'coconut' : 'regular';
    const temperature: TemperatureOption = i % 2 === 0 ? 'Hot' : 'Cold';
    return {
      itemId: `item_${i}`,
      productId: `item_${i}`,
      name: `Customer Item ${i}`,
      nameAr: `صنف عميل ${i}`,
      quantity: i === 1 ? 2 : 1,
      selectedSizeId: 'large',
      milkOption,
      temperature,
      selectedCustomizations: buildMaxCustomizations(8),
      specialInstructions: `QA note ${i}`.padEnd(32, '.'),
      submittedUnitPrice: 1,
      price: 1,
    };
  });
}

async function seedCatalogAndDirectoryAdmin(stockQuantity = 100) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const rootDb = asDb(ctx.firestore());

    await setDoc(doc(rootDb, 'admins', DIRECTORY_ADMIN_UID), {
      email: DIRECTORY_ADMIN_EMAIL,
      displayName: 'Stage 04O.34 Directory Admin',
      enabled: true,
      isAdmin: true,
      createdAt: serverTimestamp(),
    });

    await setDoc(doc(rootDb, 'categories', 'cat-espresso'), {
      key: 'espresso',
      nameEn: 'Espresso',
      nameAr: 'إسبريسو',
      sortOrder: 1,
      isActive: true,
      allowMilkOption: true,
      allowTemperature: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    await setDoc(doc(rootDb, 'settings', 'coffeeOptions'), {
      milkSelectionEnabled: true,
      coconutMilkExtraPrice: 3,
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

    for (let i = 1; i <= 5; i += 1) {
      const id = `item_${i}`;
      await setDoc(doc(rootDb, 'menu', id), {
        name: `Catalog Drink ${i}`,
        nameAr: `مشروب الكتالوج ${i}`,
        category: 'espresso',
        price: 15 + i,
        description: `Authoritative drink ${i}`,
        descriptionAr: `وصف الكتالوج ${i}`,
        inStock: stockQuantity > 0,
        isAvailable: stockQuantity > 0,
        available: stockQuantity > 0,
        outOfStock: stockQuantity === 0,
        stockStatus: stockQuantity > 0 ? 'in_stock' : 'out_of_stock',
        stockQuantity,
        stockCount: stockQuantity,
        imageUrl: `https://cdn.example.com/menu/${id}.webp`,
        storagePath: `menu/${id}.webp`,
        allowMilkOption: true,
        coconutMilkPrice: 3,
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
        groups: Array.from({ length: 8 }, (_, gIdx) => {
          const num = gIdx + 1;
          if (gIdx === 0) {
            return {
              id: 'size',
              name: 'Cup Size',
              nameAr: 'حجم الكوب',
              type: 'single',
              required: true,
              minSelections: 1,
              maxSelections: 1,
              displayOrder: 1,
              enabled: true,
              options: [
                {
                  id: 'regular',
                  name: 'Regular',
                  nameAr: 'عادي',
                  additionalPrice: 0,
                  enabled: true,
                  isDefault: true,
                  displayOrder: 1,
                },
                {
                  id: 'large',
                  name: 'Large',
                  nameAr: 'كبير',
                  additionalPrice: 4,
                  enabled: true,
                  isDefault: false,
                  displayOrder: 2,
                },
              ],
            };
          }
          return {
            id: `grp_${num}`,
            name: `Group ${num}`,
            nameAr: `مجموعة ${num}`,
            type: 'single',
            required: false,
            minSelections: 0,
            maxSelections: 1,
            displayOrder: num,
            enabled: true,
            options: [
              {
                id: `opt_${num}`,
                name: `Option ${num}`,
                nameAr: `خيار ${num}`,
                additionalPrice: 1,
                enabled: true,
                isDefault: false,
                displayOrder: 1,
              },
            ],
          };
        }),
      });
    }
  });
}

async function createCustomerFiveItemRequest(uid: string, keySuffix: string) {
  const db = customerDb(uid);
  const idempotencyKey = `idem_34_${keySuffix}`;
  const reqId = deriveDeterministicRequestId(uid, idempotencyKey);
  const created = await createCustomerOrderRequest(db, {
    customerUid: uid,
    customerName: 'Stage 04O34 Customer',
    customerContact: '0501234567',
    pickupWindow: '15-20 min',
    lang: 'en',
    idempotencyKey,
    sourceApp: 'customer-app-spark',
    items: makeFiveCustomerItems(5),
  });
  assert.equal(created.requestId, reqId);
  return {
    id: created.requestId,
    requestReference: created.requestReference,
  };
}

before(async () => {
  const bytes = fs.readFileSync(CANDIDATE_RULES_PATH);
  assert.equal(bytes.byteLength, EXPECTED_RULES_BYTES);
  const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
  assert.equal(actualSha, EXPECTED_RULES_SHA256);

  testEnv = await initializeTestEnvironment({
    projectId: QA_PROJECT_ID,
    firestore: {
      host: EMULATOR_HOST,
      port: EMULATOR_PORT,
      rules: bytes.toString('utf8'),
    },
  });
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await seedCatalogAndDirectoryAdmin(100);
});

async function getStockSnapshot(db: Firestore): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  for (let i = 1; i <= 5; i += 1) {
    const snap = await getDoc(doc(db, 'menu', `item_${i}`));
    result[`item_${i}`] = Number(snap.data()?.stockQuantity ?? -1);
  }
  return result;
}

test('Emulator Stage 04O.34: pending_review, unverified reviewing, and failed verification cannot promote', async () => {
  const custUid = 'cust_guard_34';
  const req = await createCustomerFiveItemRequest(custUid, 'guard');
  const adminDb = directoryAdminDb();
  const store = createFirestoreOrderRequestStore(adminDb, []);
  const actor = { uid: DIRECTORY_ADMIN_UID, email: DIRECTORY_ADMIN_EMAIL };

  // 1a. verifyOrderRequest({ requireReviewingStatus: true }) blocked on pending_review
  await assert.rejects(
    () =>
      verifyOrderRequest({
        store,
        requestId: req.id,
        actor,
        requireReviewingStatus: true,
      }),
    (err: unknown) =>
      err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );

  // 1b. Direct approve on pending_review must be blocked
  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: req.id,
        actor,
        requireVerifiedStatus: true,
      }),
    (err: unknown) =>
      err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );

  // Move to reviewing
  const reviewingReq = await startOrderRequestReview({ store, requestId: req.id, actor });
  assert.equal(reviewingReq.status, 'reviewing');

  // 2. Direct approve on reviewing before verification must be blocked
  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: req.id,
        actor,
        requireVerifiedStatus: true,
      }),
    (err: unknown) =>
      err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );

  // 3. Failed verification (item_5 OOS) fails verifyOrderRequest & keeps status 'reviewing' so approve stays blocked
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await updateDoc(doc(asDb(ctx.firestore()), 'menu', 'item_5'), {
      inStock: false,
      stockQuantity: 0,
      stockCount: 0,
    });
  });

  await assert.rejects(
    () =>
      verifyOrderRequest({
        store,
        requestId: req.id,
        actor,
        requireReviewingStatus: true,
      }),
    (err: unknown) =>
      err instanceof OrderWorkflowError && err.code === 'VERIFICATION_FAILED'
  );

  const afterFailedVerifySnap = await getDoc(doc(adminDb, 'orderRequests', req.id));
  assert.equal(afterFailedVerifySnap.data()?.status, 'reviewing');
  assert.deepEqual(
    (afterFailedVerifySnap.data()?.auditTrail as Array<{ action: string }>).map((e) => e.action),
    ['submitted', 'start_review']
  );

  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: req.id,
        actor,
        requireVerifiedStatus: true,
      }),
    (err: unknown) =>
      err instanceof OrderWorkflowError && err.code === 'INVALID_STATE_TRANSITION'
  );

  const ordersSnap = await getDocs(collection(adminDb, 'orders'));
  assert.equal(ordersSnap.size, 0);
  const stockAfter = await getStockSnapshot(adminDb);
  assert.deepEqual(stockAfter, { item_1: 100, item_2: 100, item_3: 100, item_4: 100, item_5: 0 });
  const auditLogsSnap = await getDocs(collection(adminDb, 'orderRequests', req.id, 'auditLogs'));
  assert.equal(auditLogsSnap.size, 1);
});

test('Emulator Stage 04O.34: Directory Admin 5-item two-step promotion succeeds with append=2 and duplicate/concurrent calls stay strictly idempotent', async () => {
  const custUid = 'cust_five_item_34';
  const req = await createCustomerFiveItemRequest(custUid, 'five_item');
  const adminDb = directoryAdminDb();
  const store = createFirestoreOrderRequestStore(adminDb, []);
  const actor = { uid: DIRECTORY_ADMIN_UID, email: DIRECTORY_ADMIN_EMAIL };

  const beforeReqSnap = await getDoc(doc(adminDb, 'orderRequests', req.id));
  const beforeActions = (beforeReqSnap.data()?.auditTrail as Array<{ action: string }>).map(
    (e) => e.action
  );
  const beforeAuditLogsSnap = await getDocs(
    collection(adminDb, 'orderRequests', req.id, 'auditLogs')
  );
  const beforeOrdersSnap = await getDocs(collection(adminDb, 'orders'));
  const beforeStock = await getStockSnapshot(adminDb);

  assert.equal(beforeReqSnap.data()?.status, 'pending_review');
  assert.deepEqual(beforeActions, ['submitted']);
  assert.equal(beforeAuditLogsSnap.size, 0);
  assert.equal(beforeOrdersSnap.size, 0);
  assert.deepEqual(beforeStock, { item_1: 100, item_2: 100, item_3: 100, item_4: 100, item_5: 100 });

  // Step 1: Start Review (append=1 -> total 2)
  const step1 = await startOrderRequestReview({ store, requestId: req.id, actor });
  assert.equal(step1.status, 'reviewing');
  const step1Snap = await getDoc(doc(adminDb, 'orderRequests', req.id));
  const step1Actions = (step1Snap.data()?.auditTrail as Array<{ action: string }>).map(
    (e) => e.action
  );
  assert.deepEqual(step1Actions, ['submitted', 'start_review']);

  // Step 2: Verify Request (append=2 -> total 4)
  const step2 = await verifyOrderRequest({
    store,
    requestId: req.id,
    actor,
    requireReviewingStatus: true,
  });
  assert.equal(step2.request.status, 'verified');
  const step2Snap = await getDoc(doc(adminDb, 'orderRequests', req.id));
  const step2Actions = (step2Snap.data()?.auditTrail as Array<{ action: string }>).map(
    (e) => e.action
  );
  assert.deepEqual(step2Actions, ['submitted', 'start_review', 'verify', 'price_verified']);

  // Step 3: Approve & Create Order (append=2 -> total 6, never append=3)
  const created = await approveAndPromoteOrderRequest({
    store,
    requestId: req.id,
    actor,
    note: 'Two-step QA verified promotion',
    requireVerifiedStatus: true,
    expectedVerifiedTotalSar: step2.verification.breakdown.totalSar,
  });
  assert.equal(created.idempotentReplay, false);

  // Sequential duplicate click replay must return idempotentReplay: true with zero extra writes
  const seqReplay = await approveAndPromoteOrderRequest({
    store,
    requestId: req.id,
    actor,
    note: 'Duplicate sequential click replay',
    requireVerifiedStatus: true,
    expectedVerifiedTotalSar: step2.verification.breakdown.totalSar,
  });
  assert.equal(seqReplay.idempotentReplay, true);

  const deterministicOrderId = getDeterministicOrderId(req.id);
  const expectedOrderNumber = getOfficialOrderNumber(req.id, req.requestReference);
  assert.equal(created.order.id, deterministicOrderId);
  assert.equal(seqReplay.order.id, deterministicOrderId);
  assert.equal(created.order.orderNumber, expectedOrderNumber);
  assert.equal(created.order.items.length, 5);

  const afterReqSnap = await getDoc(doc(adminDb, 'orderRequests', req.id));
  const afterActions = (afterReqSnap.data()?.auditTrail as Array<{ action: string }>).map(
    (e) => e.action
  );
  const afterAuditLogsSnap = await getDocs(
    collection(adminDb, 'orderRequests', req.id, 'auditLogs')
  );
  const afterOrdersSnap = await getDocs(collection(adminDb, 'orders'));
  const persistedOrder = await getDoc(doc(adminDb, 'orders', deterministicOrderId));
  const afterStock = await getStockSnapshot(adminDb);

  assert.equal(afterReqSnap.data()?.status, 'order_created');
  assert.equal(afterReqSnap.data()?.approvedOrderId, deterministicOrderId);
  assert.equal(afterReqSnap.data()?.approvedOrderNumber, expectedOrderNumber);
  assert.deepEqual(afterActions, [
    'submitted',
    'start_review',
    'verify',
    'price_verified',
    'approve',
    'order_promoted',
  ]);
  assert.equal(afterAuditLogsSnap.size, 5);
  assert.equal(afterOrdersSnap.size, 1);
  assert.equal(persistedOrder.exists(), true);
  assert.equal(persistedOrder.data()?.totalBill, step2.verification.breakdown.totalSar);
  assert.deepEqual(afterStock, { item_1: 98, item_2: 99, item_3: 99, item_4: 99, item_5: 99 });

  // Concurrent duplicate promotion race on a second verified 5-item request
  const reqConc = await createCustomerFiveItemRequest('cust_conc_item_34', 'conc_five_item');
  await startOrderRequestReview({ store, requestId: reqConc.id, actor });
  const concVerified = await verifyOrderRequest({
    store,
    requestId: reqConc.id,
    actor,
    requireReviewingStatus: true,
  });

  const [c1, c2] = await Promise.allSettled([
    approveAndPromoteOrderRequest({
      store,
      requestId: reqConc.id,
      actor,
      note: 'Concurrent click 1',
      requireVerifiedStatus: true,
      expectedVerifiedTotalSar: concVerified.verification.breakdown.totalSar,
    }),
    approveAndPromoteOrderRequest({
      store,
      requestId: reqConc.id,
      actor,
      note: 'Concurrent click 2',
      requireVerifiedStatus: true,
      expectedVerifiedTotalSar: concVerified.verification.breakdown.totalSar,
    }),
  ]);
  const fulfilledConc = [c1, c2].filter(
    (
      r
    ): r is PromiseFulfilledResult<
      Awaited<ReturnType<typeof approveAndPromoteOrderRequest>>
    > => r.status === 'fulfilled'
  );
  assert.ok(fulfilledConc.length >= 1);

  const concReplay = await approveAndPromoteOrderRequest({
    store,
    requestId: reqConc.id,
    actor,
    requireVerifiedStatus: true,
    expectedVerifiedTotalSar: concVerified.verification.breakdown.totalSar,
  });
  assert.equal(concReplay.idempotentReplay, true);

  const concReqSnap = await getDoc(doc(adminDb, 'orderRequests', reqConc.id));
  const concAuditLogsSnap = await getDocs(
    collection(adminDb, 'orderRequests', reqConc.id, 'auditLogs')
  );
  const finalOrdersSnap = await getDocs(collection(adminDb, 'orders'));
  const finalStock = await getStockSnapshot(adminDb);

  assert.equal(concReqSnap.data()?.status, 'order_created');
  assert.equal((concReqSnap.data()?.auditTrail as unknown[]).length, 6);
  assert.equal(concAuditLogsSnap.size, 5);
  assert.equal(finalOrdersSnap.size, 2); // strictly 1 per request, never 3+
  assert.deepEqual(finalStock, { item_1: 96, item_2: 98, item_3: 98, item_4: 98, item_5: 98 });

  console.log(
    JSON.stringify({
      stage: '04O.35',
      scenario: 'five_item_directory_admin_two_step_promotion',
      requestId: req.id,
      requestReference: req.requestReference,
      before: {
        status: beforeReqSnap.data()?.status,
        auditTrailCount: beforeActions.length,
        auditActions: beforeActions,
        auditLogsCount: beforeAuditLogsSnap.size,
        ordersCount: beforeOrdersSnap.size,
        stock: beforeStock,
      },
      afterStep1: { status: step1.status, auditActions: step1Actions },
      afterStep2: {
        status: step2.request.status,
        verifiedTotalSar: step2.verification.breakdown.totalSar,
        auditActions: step2Actions,
      },
      afterStep3AndReplay: {
        status: afterReqSnap.data()?.status,
        approvedOrderId: deterministicOrderId,
        approvedOrderNumber: expectedOrderNumber,
        ordersCount: afterOrdersSnap.size,
        orderItemsCount: created.order.items.length,
        auditTrailCount: afterActions.length,
        auditActions: afterActions,
        auditLogsCount: afterAuditLogsSnap.size,
        stock: afterStock,
      },
      concurrentRaceRequest: {
        requestId: reqConc.id,
        fulfilledCount: fulfilledConc.length,
        rejectedCount: 2 - fulfilledConc.length,
        finalOrdersCount: finalOrdersSnap.size,
        finalAuditTrailCount: (concReqSnap.data()?.auditTrail as unknown[]).length,
        finalAuditLogsCount: concAuditLogsSnap.size,
        finalStock,
      },
    })
  );
});

test('Emulator Stage 04O.34: Stale/changed request (concurrent reject, price drift, OOS) rejects promotion safely and Rejection works across statuses', async () => {
  const adminDb = directoryAdminDb();
  const store = createFirestoreOrderRequestStore(adminDb, []);
  const actor = { uid: DIRECTORY_ADMIN_UID, email: DIRECTORY_ADMIN_EMAIL };

  // Request 1: verified -> concurrently rejected -> promotion must reject with ALREADY_REJECTED
  const req1 = await createCustomerFiveItemRequest('cust_stale_1', 'stale_rej');
  await startOrderRequestReview({ store, requestId: req1.id, actor });
  const v1 = await verifyOrderRequest({
    store,
    requestId: req1.id,
    actor,
    requireReviewingStatus: true,
  });
  await rejectOrderRequest({
    store,
    requestId: req1.id,
    actor,
    rejectionReason: 'Counter closed for maintenance',
  });
  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: req1.id,
        actor,
        requireVerifiedStatus: true,
        expectedVerifiedTotalSar: v1.verification.breakdown.totalSar,
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'ALREADY_REJECTED'
  );
  const req1Snap = await getDoc(doc(adminDb, 'orderRequests', req1.id));
  assert.equal(req1Snap.data()?.status, 'rejected');

  // Request 2: catalog price drifts after verify -> expectedVerifiedTotalSar blocks stale promotion
  const req2 = await createCustomerFiveItemRequest('cust_stale_2', 'stale_price');
  await startOrderRequestReview({ store, requestId: req2.id, actor });
  const v2 = await verifyOrderRequest({
    store,
    requestId: req2.id,
    actor,
    requireReviewingStatus: true,
  });
  await updateDoc(doc(adminDb, 'menu', 'item_1'), {
    price: 30,
    updatedAt: serverTimestamp(),
  });
  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: req2.id,
        actor,
        requireVerifiedStatus: true,
        expectedVerifiedTotalSar: v2.verification.breakdown.totalSar,
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'VERIFICATION_FAILED'
  );
  const req2AfterPriceDrift = await getDoc(doc(adminDb, 'orderRequests', req2.id));
  assert.equal(req2AfterPriceDrift.data()?.status, 'verified');

  // Request 2 OOS -> blocks promotion even without expectedVerifiedTotalSar & Rejection remains available
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await updateDoc(doc(asDb(ctx.firestore()), 'menu', 'item_2'), {
      inStock: false,
      stockQuantity: 0,
      stockCount: 0,
    });
  });
  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: req2.id,
        actor,
        requireVerifiedStatus: true,
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'VERIFICATION_FAILED'
  );
  const rej2 = await rejectOrderRequest({
    store,
    requestId: req2.id,
    actor,
    rejectionReason: 'Item 2 went out of stock',
  });
  assert.equal(rej2.status, 'rejected');

  // Pending request rejection + reviewing request rejection remain functional & blocked from promotion
  const reqPending = await createCustomerFiveItemRequest('cust_rej_p', 'rej_pending');
  const rejP = await rejectOrderRequest({
    store,
    requestId: reqPending.id,
    actor,
    rejectionReason: 'Pending request rejected',
  });
  assert.equal(rejP.status, 'rejected');
  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: reqPending.id,
        actor,
        requireVerifiedStatus: true,
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'ALREADY_REJECTED'
  );

  const reqReviewing = await createCustomerFiveItemRequest('cust_rej_r', 'rej_reviewing');
  await startOrderRequestReview({ store, requestId: reqReviewing.id, actor });
  const rejR = await rejectOrderRequest({
    store,
    requestId: reqReviewing.id,
    actor,
    rejectionReason: 'Reviewing request rejected',
  });
  assert.equal(rejR.status, 'rejected');
  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: reqReviewing.id,
        actor,
        requireVerifiedStatus: true,
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'ALREADY_REJECTED'
  );

  const ordersSnap = await getDocs(collection(adminDb, 'orders'));
  assert.equal(ordersSnap.size, 0);
});
