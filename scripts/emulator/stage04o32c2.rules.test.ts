import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
  createCustomerOrderRequest,
  createFirestoreOrderRequestStore,
  deriveDeterministicRequestId,
  getDeterministicOrderId,
  getOfficialOrderNumber,
  normalizeOrderRequest,
  OrderWorkflowError,
  rejectOrderRequest,
  startOrderRequestReview,
  verifyOrderRequest,
} from '../../src/lib/orderRequests';
import {
  verifyAndPriceOrderRequest,
  type AuthoritativeCatalogContext,
} from '../../src/lib/authoritativePricing';
import {
  DEFAULT_COFFEE_OPTIONS,
  type MenuItem,
  type MilkOption,
  type OrderRequest,
  type OrderRequestItemInput,
  type ProductCustomization,
  type TemperatureOption,
} from '../../src/types';

const QA_PROJECT_ID = 'demo-palm-metric-qa';
const EMULATOR_HOST = '127.0.0.1';
const EMULATOR_PORT = 8089;
const CANDIDATE_RULES_PATH = path.resolve(process.cwd(), 'firestore.unified.candidate.rules');
const EXPECTED_RULES_BYTES = 54920;
const EXPECTED_RULES_SHA256 = 'fa9170a3a012b54874881b4ef3d7cc81ff637fc5b9eb420b4104f6c3f36d26b2';

const ALLOWLIST_ADMIN_UID = 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2';
const ALLOWLIST_ADMIN_EMAIL = 'tashflow26@gmail.com';
const DIRECTORY_ADMIN_UID = 'dir_admin_stage04o32c2';
const DIRECTORY_ADMIN_EMAIL = 'dir.admin32c2@palmmetric-qa.test';
const DISABLED_ADMIN_UID = 'dir_admin_disabled_32c2';
const NON_ADMIN_FLAG_UID = 'dir_admin_nonflag_32c2';

interface CelAuditRecord {
  operation: string;
  role: string;
  payloadSize: string;
  hitCelLimit: boolean;
  explicitRuleDenial: boolean;
  message: string;
}

const celAuditLog: CelAuditRecord[] = [];
let testEnv: RulesTestEnvironment;

function asDb(fsInstance: unknown): Firestore {
  return fsInstance as Firestore;
}

function unauthDb(): Firestore {
  return asDb(testEnv.unauthenticatedContext().firestore());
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

function directoryAdminDb(uid = DIRECTORY_ADMIN_UID, email = DIRECTORY_ADMIN_EMAIL): Firestore {
  return asDb(
    testEnv
      .authenticatedContext(uid, {
        email,
        email_verified: true,
        firebase: { sign_in_provider: 'google.com' },
      })
      .firestore()
  );
}

function unverifiedAllowlistAdminDb(): Firestore {
  return asDb(
    testEnv
      .authenticatedContext(ALLOWLIST_ADMIN_UID, {
        email: ALLOWLIST_ADMIN_EMAIL,
        email_verified: false,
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

function auditRejection(
  err: unknown,
  operation: string,
  role: string,
  payloadSize: string
): void {
  const message = err instanceof Error ? err.message : String(err);
  const hasCelMsg = /1000 expressions|maximum of 1000|expression limit/i.test(message);
  // Match target rule false (exclude L12 global match /{document=**} catch-all)
  const targetLineFalse =
    /false for '(?:create|update|get|list|delete)' @ L(?!12\b)\d+/i.test(message) ||
    /Null value error\. for '(?:create|update|get|list|delete)' @ L(?!12\b)\d+/i.test(message);
  const hitCelLimit = hasCelMsg && !targetLineFalse;
  celAuditLog.push({
    operation,
    role,
    payloadSize,
    hitCelLimit,
    explicitRuleDenial: targetLineFalse || (!hasCelMsg && /PERMISSION_DENIED/i.test(message)),
    message: (hasCelMsg ? '[CEL_MSG_PRESENT] ' : '') + message.slice(0, 400),
  });
  assert.equal(
    hitCelLimit,
    false,
    `Unexpected 1,000-expression CEL limit exhaustion on [${operation}] (${role}, ${payloadSize}): ${message}`
  );
}

async function assertDeniedNoCel(
  promise: Promise<unknown>,
  operation: string,
  role: string,
  payloadSize: string
): Promise<unknown> {
  const err = await assertFails(promise);
  auditRejection(err, operation, role, payloadSize);
  return err;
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

function makeCustomerCreatePayload(
  reqId: string,
  customerUid: string,
  itemCount = 5,
  overrides: Record<string, unknown> = {}
) {
  const items: OrderRequestItemInput[] = Array.from({ length: itemCount }, (_, idx) => {
    const i = idx + 1;
    const milkOption: MilkOption = i === 1 ? 'coconut' : 'regular';
    const temperature: TemperatureOption = i % 2 === 0 ? 'Hot' : 'Cold';
    return {
      itemId: `item_${i}`,
      productId: `item_${i}`,
      name: `Customer Forged Name ${i}`,
      nameAr: `اسم عميل ${i}`,
      quantity: i === 1 ? 2 : 1,
      selectedSizeId: 'large',
      milkOption,
      temperature,
      selectedCustomizations: buildMaxCustomizations(8),
      specialInstructions: `Special note item ${i}`.padEnd(40, '.'),
      submittedUnitPrice: 1, // forged low price
      price: 1,
    };
  });
  return {
    requestId: reqId,
    requestReference: `REQ-${reqId.slice(-6).toUpperCase()}`,
    customerUid,
    customerName: 'QA Paired Customer',
    customerContact: '0501234567',
    orderType: 'pickup',
    pickupWindow: '15-20 min',
    currency: 'SAR',
    lang: 'en',
    notes: 'Please keep cups covered',
    orderNote: 'Extra napkins',
    items,
    status: 'pending_review',
    reviewStatus: 'unreviewed',
    requestSource: 'customer-app-spark',
    sourceApp: 'customer-app-spark',
    clientEstimatedTotal: 5, // forged total
    idempotencyKey: `idem_${reqId}`,
    payloadHash: '0123456789abcdef',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    ...overrides,
  };
}

async function seedCatalogAndAdmins(options?: {
  itemCount?: number;
  stockQuantity?: number;
  pricing?: Record<string, unknown>;
}) {
  const itemCount = options?.itemCount ?? 5;
  const stockQuantity = options?.stockQuantity ?? 100;
  const pricing = options?.pricing ?? {
    taxEnabled: true,
    taxRatePercent: 15,
    discountEnabled: true,
    discountType: 'fixed',
    discountValue: 5,
    discountLabel: 'QA5',
  };

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const rootDb = asDb(ctx.firestore());

    await setDoc(doc(rootDb, 'admins', DIRECTORY_ADMIN_UID), {
      email: DIRECTORY_ADMIN_EMAIL,
      displayName: 'QA Directory Admin',
      enabled: true,
      isAdmin: true,
      createdAt: serverTimestamp(),
    });
    await setDoc(doc(rootDb, 'admins', DISABLED_ADMIN_UID), {
      email: 'disabled@palmmetric-qa.test',
      displayName: 'Disabled Admin',
      enabled: false,
      isAdmin: true,
      createdAt: serverTimestamp(),
    });
    await setDoc(doc(rootDb, 'admins', NON_ADMIN_FLAG_UID), {
      email: 'nonflag@palmmetric-qa.test',
      displayName: 'Non-Admin Flag',
      enabled: true,
      isAdmin: false,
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
      ...pricing,
      updatedAt: serverTimestamp(),
    });

    for (let i = 1; i <= itemCount; i += 1) {
      const id = `item_${i}`;
      await setDoc(doc(rootDb, 'menu', id), {
        name: `Catalog Drink ${i}`,
        nameAr: `مشروب الكتالوج ${i}`,
        category: 'espresso',
        price: 15 + i, // 16, 17, 18, 19, 20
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
                {
                  id: 'xl_disabled',
                  name: 'XL Disabled',
                  nameAr: 'حجم معطل',
                  additionalPrice: 7,
                  enabled: false,
                  isDefault: false,
                  displayOrder: 3,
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
              {
                id: `opt_disabled_${num}`,
                name: `Disabled Option ${num}`,
                nameAr: `خيار معطل ${num}`,
                additionalPrice: 9,
                enabled: false,
                isDefault: false,
                displayOrder: 2,
              },
            ],
          };
        }),
      });
    }
  });
}

before(async () => {
  const bytes = fs.readFileSync(CANDIDATE_RULES_PATH);
  const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  assert.equal(
    bytes.length,
    EXPECTED_RULES_BYTES,
    `Candidate Rules size mismatch: expected ${EXPECTED_RULES_BYTES}, got ${bytes.length}`
  );
  assert.equal(
    actualSha256,
    EXPECTED_RULES_SHA256,
    `Candidate Rules SHA-256 mismatch: expected ${EXPECTED_RULES_SHA256}, got ${actualSha256}`
  );

  testEnv = await initializeTestEnvironment({
    projectId: QA_PROJECT_ID,
    firestore: {
      host: EMULATOR_HOST,
      port: EMULATOR_PORT,
      rules: bytes.toString('utf8'),
    },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

after(async () => {
  await testEnv?.cleanup();
  const celHits = celAuditLog.filter((r) => r.hitCelLimit);
  const auxCelMsgs = celAuditLog.filter((r) => !r.hitCelLimit && r.message.includes('[CEL_MSG_PRESENT]'));
  console.log(
    '[STAGE 04O.32C-2 CEL AUDIT]',
    JSON.stringify({
      auditedDenials: celAuditLog.length,
      pureCelLimitHits: celHits.length,
      auxCelWarningsWithExplicitDenial: auxCelMsgs.length,
      pureHits: celHits,
      auxWarnings: auxCelMsgs.map((a) => ({ operation: a.operation, role: a.role, payloadSize: a.payloadSize })),
    })
  );
});

// ============================================================================
// A. CUSTOMER REQUEST COMPATIBILITY
// ============================================================================

test('A1: Admin loads and normalizes 1-item and 5-item Customer-created /orderRequests fixtures (with & without selectedByGroup/auditTrail)', async () => {
  await seedCatalogAndAdmins({ itemCount: 5 });
  const custUid = 'cust_32c2_a1';
  const dbCust = customerDb(custUid);
  const dbDir = directoryAdminDb();

  // Fixture 1: Stage 04O.29 slim Customer payload (no selectedByGroup, no initial auditTrail) - 1 item
  const req1Id = deriveDeterministicRequestId(custUid, 'a1_one_item');
  await assertSucceeds(
    setDoc(
      doc(dbCust, 'orderRequests', req1Id),
      makeCustomerCreatePayload(req1Id, custUid, 1, { idempotencyKey: 'a1_one_item' })
    )
  );

  // Fixture 2: Customer SDK createCustomerOrderRequest() - 5 items max payload
  const req5Res = await assertSucceeds(
    createCustomerOrderRequest(dbCust, {
      customerUid: custUid,
      customerName: 'Customer Five',
      customerContact: '0555555555',
      items: makeCustomerCreatePayload('tmp', custUid, 5).items,
      notes: 'Call on arrival',
      pickupWindow: '10-15 min',
      clientEstimatedTotal: 10,
      lang: 'ar',
      sourceApp: 'customer-app-spark',
      idempotencyKey: 'a1_five_items',
    })
  );
  assert.equal(req5Res.idempotentReplay, false);

  const listSnap = await assertSucceeds(getDocs(collection(dbDir, 'orderRequests')));
  assert.equal(listSnap.size, 2);

  const raw5 = (await assertSucceeds(getDoc(doc(dbDir, 'orderRequests', req5Res.requestId)))).data()!;
  const norm5 = normalizeOrderRequest(req5Res.requestId, raw5 as Record<string, unknown>);
  assert.equal(norm5.items.length, 5);
  assert.equal(norm5.items[0].selectedCustomizations?.length, 8);
  assert.equal(norm5.items[0].selectedSizeId, 'large');
  assert.equal(norm5.items[0].milkOption, 'coconut');
  assert.equal(norm5.items[0].temperature, 'Cold');
  assert.ok(norm5.items[0].specialInstructions?.includes('Special note item 1'));
  assert.equal(norm5.pickupWindow, '10-15 min');
  assert.equal(norm5.notes, 'Call on arrival');

  const raw1 = (await assertSucceeds(getDoc(doc(dbDir, 'orderRequests', req1Id)))).data()!;
  const norm1 = normalizeOrderRequest(req1Id, raw1 as Record<string, unknown>);
  assert.equal(norm1.notes, 'Please keep cups covered · Extra napkins');
  assert.equal(norm1.orderNote, 'Extra napkins');
});

test('A2: Authoritative verification rejects invalid, unknown, disabled, and incompatible customization selections', async () => {
  await seedCatalogAndAdmins({ itemCount: 2 });
  const dbAdmin = directoryAdminDb();
  const store = createFirestoreOrderRequestStore(dbAdmin);
  const custUid = 'cust_32c2_a2';
  const dbCust = customerDb(custUid);
  const actor = { uid: DIRECTORY_ADMIN_UID, email: DIRECTORY_ADMIN_EMAIL };

  // Seed item_no_cust with customizations disabled & coffee modifiers disabled
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const rootDb = asDb(ctx.firestore());
    await setDoc(doc(rootDb, 'menu', 'item_food_plain'), {
      name: 'Plain Croissant',
      nameAr: 'كرواسون',
      category: 'Food',
      price: 6,
      description: 'Plain butter croissant',
      inStock: true,
      stockQuantity: 20,
      stockCount: 20,
      imageUrl: 'https://cdn.example.com/croissant.webp',
      storagePath: 'menu/croissant.webp',
      allowMilkOption: false,
      allowTemperature: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(rootDb, 'productCustomizations', 'item_food_plain'), {
      productId: 'item_food_plain',
      enabled: false,
      schemaVersion: 1,
      allowSpecialInstructions: false,
      updatedBy: ALLOWLIST_ADMIN_UID,
      updatedAt: serverTimestamp(),
      groups: [],
    });
  });

  // Case 1: Disabled option ('xl_disabled')
  const rDisabledOpt = 'req_a2_disabled_opt';
  await assertSucceeds(
    setDoc(
      doc(dbCust, 'orderRequests', rDisabledOpt),
      makeCustomerCreatePayload(rDisabledOpt, custUid, 1, {
        items: [
          {
            itemId: 'item_1',
            quantity: 1,
            selectedCustomizations: [
              { groupId: 'size', optionId: 'xl_disabled', additionalPrice: 0 },
            ],
          },
        ],
      })
    )
  );
  await assert.rejects(
    () => verifyOrderRequest({ store, requestId: rDisabledOpt, actor }),
    (err) => err instanceof OrderWorkflowError && err.code === 'VERIFICATION_FAILED' && err.issues.some((i) => i.code === 'INVALID_OR_DISABLED_OPTION')
  );

  // Case 2: Unknown customization group ('fake_grp')
  const rUnknownGrp = 'req_a2_unknown_grp';
  await assertSucceeds(
    setDoc(
      doc(dbCust, 'orderRequests', rUnknownGrp),
      makeCustomerCreatePayload(rUnknownGrp, custUid, 1, {
        items: [
          {
            itemId: 'item_1',
            quantity: 1,
            selectedCustomizations: [
              { groupId: 'size', optionId: 'regular', additionalPrice: 0 },
              { groupId: 'fake_grp', optionId: 'opt_1', additionalPrice: 0 },
            ],
          },
        ],
      })
    )
  );
  await assert.rejects(
    () => verifyOrderRequest({ store, requestId: rUnknownGrp, actor }),
    (err) => err instanceof OrderWorkflowError && err.code === 'VERIFICATION_FAILED' && err.issues.some((i) => i.code === 'INVALID_OR_DISABLED_GROUP')
  );

  // Case 3: Incompatible customization on item with customizations disabled
  const rIncompat = 'req_a2_incompat';
  await assertSucceeds(
    setDoc(
      doc(dbCust, 'orderRequests', rIncompat),
      makeCustomerCreatePayload(rIncompat, custUid, 1, {
        items: [
          {
            itemId: 'item_food_plain',
            quantity: 1,
            selectedCustomizations: [
              { groupId: 'size', optionId: 'large', additionalPrice: 4 },
            ],
          },
        ],
      })
    )
  );
  await assert.rejects(
    () => verifyOrderRequest({ store, requestId: rIncompat, actor }),
    (err) => err instanceof OrderWorkflowError && err.code === 'VERIFICATION_FAILED' && err.issues.some((i) => i.code === 'CUSTOMIZATIONS_DISABLED')
  );
});

// ============================================================================
// B. AUTHORITATIVE PRICING (verifyAndPriceOrderRequest)
// ============================================================================

test('B1: verifyAndPriceOrderRequest derives totals strictly from Admin catalog, ignores forged Customer prices, handles size/modifiers/discount/tax', async () => {
  await seedCatalogAndAdmins({
    itemCount: 2,
    pricing: {
      taxEnabled: true,
      taxRatePercent: 15,
      discountEnabled: true,
      discountType: 'percent',
      discountValue: 10,
      discountLabel: 'VIP10',
    },
  });
  const dbAdmin = allowlistAdminDb();
  const store = createFirestoreOrderRequestStore(dbAdmin);
  const custUid = 'cust_32c2_b1';
  const reqId = 'req_b1_pricing';

  await assertSucceeds(
    setDoc(
      doc(customerDb(custUid), 'orderRequests', reqId),
      makeCustomerCreatePayload(reqId, custUid, 2, {
        clientEstimatedTotal: 0.5, // forged total
      })
    )
  );

  // Verify using real transactional Admin verifyOrderRequest -> verifyAndPriceOrderRequest()
  const { request: verifiedReq, verification } = await assertSucceeds(
    verifyOrderRequest({ store, requestId: reqId, actor: { uid: ALLOWLIST_ADMIN_UID, email: ALLOWLIST_ADMIN_EMAIL } })
  );

  // item_1: base=16 + size(large=4) + 7*grp(1)=7 => unit=27 * qty=2 => 54
  // item_2: base=17 + size(large=4) + 7*grp(1)=7 => unit=28 * qty=1 => 28
  // subtotal = 82 SAR (8200 halalas)
  // 10% percent discount = 8.20 SAR (820 halalas) => taxable = 73.80 SAR (7380 halalas)
  // 15% tax = Math.round(7380 * 15 / 100) = 1107 halalas = 11.07 SAR
  // total = 7380 + 1107 = 8487 halalas = 84.87 SAR
  assert.equal(verification.ok, true);
  assert.equal(verification.breakdown.subtotalSar, 82);
  assert.equal(verification.breakdown.discountSar, 8.2);
  assert.equal(verification.breakdown.taxSar, 11.07);
  assert.equal(verification.breakdown.totalSar, 84.87);
  assert.equal(verification.breakdown.clientPriceMismatch, true);
  assert.equal(verification.breakdown.appliedDiscountLabel, 'VIP10');
  assert.equal(verification.breakdown.appliedTaxRatePercent, 15);
  assert.ok(verification.warnings.some((w) => w.code === 'CLIENT_PRICE_MISMATCH'));

  // Line items come from Admin catalog names & prices, not Customer forged fields
  assert.equal(verifiedReq.verifiedItems?.[0].name, 'Catalog Drink 1');
  assert.equal(verifiedReq.verifiedItems?.[0].price, 27);
  assert.equal(verifiedReq.verifiedItems?.[0].basePrice, 16);
  assert.equal(verifiedReq.verifiedItems?.[0].customizationTotal, 11);
  assert.equal(verifiedReq.verifiedItems?.[0].selectedSizeId, 'large');
  assert.equal(verifiedReq.verifiedItems?.[0].priceAdjustedFromSubmitted, true);
  assert.equal(verifiedReq.verifiedItems?.[1].name, 'Catalog Drink 2');
  assert.equal(verifiedReq.verifiedItems?.[1].price, 28);
});

test('B2: verifyAndPriceOrderRequest enforces unknown/unavailable products, required/min/max groups, disabled groups, legacy milk, and imageUrl sanitization', () => {
  const menuById = new Map<string, MenuItem>([
    [
      'coffee-cust',
      {
        id: 'coffee-cust',
        name: 'Auth Espresso',
        nameAr: 'إسبريسو',
        category: 'espresso',
        price: 14,
        description: 'Rich espresso',
        inStock: true,
        stockQuantity: 10,
        imageUrl: 'data:image/png;base64,INLINE_SHOULD_BE_STRIPPED',
        storagePath: 'menu/esp.webp',
        allowMilkOption: true,
        coconutMilkPrice: 3,
        allowTemperature: true,
        createdAt: null,
        updatedAt: null,
      },
    ],
    [
      'coffee-legacy',
      {
        id: 'coffee-legacy',
        name: 'Legacy Latte',
        nameAr: 'لاتيه تقليدي',
        category: 'espresso',
        price: 18,
        description: 'Legacy milk path',
        inStock: true,
        stockQuantity: 10,
        imageUrl: 'https://cdn.example.com/legacy.webp',
        storagePath: 'menu/legacy.webp',
        allowMilkOption: true,
        coconutMilkPrice: 3.5,
        allowTemperature: true,
        createdAt: null,
        updatedAt: null,
      },
    ],
    [
      'out-of-stock',
      {
        id: 'out-of-stock',
        name: 'Sold Out',
        category: 'Food',
        price: 10,
        description: 'Gone',
        inStock: false,
        stockQuantity: 0,
        imageUrl: '',
        storagePath: '',
        createdAt: null,
        updatedAt: null,
      },
    ],
  ]);

  const customizationsByProductId = new Map<string, ProductCustomization>([
    [
      'coffee-cust',
      {
        productId: 'coffee-cust',
        enabled: true,
        schemaVersion: 1,
        allowSpecialInstructions: true,
        updatedBy: ALLOWLIST_ADMIN_UID,
        updatedAt: null,
        groups: [
          {
            id: 'size',
            name: 'Size',
            nameAr: 'الحجم',
            type: 'single',
            required: true,
            minSelections: 1,
            maxSelections: 1,
            displayOrder: 1,
            enabled: true,
            options: [
              { id: 'regular', name: 'Regular', nameAr: 'عادي', additionalPrice: 0, enabled: true, isDefault: true, displayOrder: 1 },
              { id: 'large', name: 'Large', nameAr: 'كبير', additionalPrice: 5, enabled: true, isDefault: false, displayOrder: 2 },
            ],
          },
          {
            id: 'addons',
            name: 'Addons',
            nameAr: 'إضافات',
            type: 'multiple',
            required: false,
            minSelections: 1,
            maxSelections: 2,
            displayOrder: 2,
            enabled: true,
            options: [
              { id: 'shot', name: 'Shot', nameAr: 'شوت', additionalPrice: 4, enabled: true, isDefault: false, displayOrder: 1 },
              { id: 'syrup', name: 'Syrup', nameAr: 'سيروب', additionalPrice: 2, enabled: true, isDefault: false, displayOrder: 2 },
              { id: 'ice', name: 'Extra Ice', nameAr: 'ثلج', additionalPrice: 0, enabled: true, isDefault: false, displayOrder: 3 },
            ],
          },
          {
            id: 'disabled-grp',
            name: 'Disabled Group',
            nameAr: 'مجموعة معطلة',
            type: 'single',
            required: false,
            minSelections: 0,
            maxSelections: 1,
            displayOrder: 3,
            enabled: false,
            options: [
              { id: 'd1', name: 'D1', nameAr: 'د1', additionalPrice: 1, enabled: true, isDefault: false, displayOrder: 1 },
            ],
          },
        ],
      },
    ],
  ]);

  const catalog: AuthoritativeCatalogContext = {
    menuById,
    customizationsByProductId,
    categories: [],
    coffeeOptions: DEFAULT_COFFEE_OPTIONS,
    pricingConfig: {
      discountEnabled: true,
      discountType: 'fixed',
      discountValue: 4,
      discountLabel: 'PROMO4',
      taxEnabled: true,
      taxRatePercent: 15,
    },
  };

  // Unknown product rejected
  const unk = verifyAndPriceOrderRequest(
    { items: [{ itemId: 'nonexistent', quantity: 1 }] } as Pick<OrderRequest, 'items'>,
    catalog
  );
  assert.equal(unk.ok, false);
  assert.ok(unk.blockingIssues.some((i) => i.code === 'UNKNOWN_PRODUCT'));

  // Out of stock rejected
  const oos = verifyAndPriceOrderRequest(
    { items: [{ itemId: 'out-of-stock', quantity: 1 }] } as Pick<OrderRequest, 'items'>,
    catalog
  );
  assert.equal(oos.ok, false);
  assert.ok(oos.blockingIssues.some((i) => i.code === 'OUT_OF_STOCK'));

  // Required group missing + minSelections violated
  const reqMiss = verifyAndPriceOrderRequest(
    { items: [{ itemId: 'coffee-cust', quantity: 1, selectedCustomizations: [] }] } as Pick<OrderRequest, 'items'>,
    catalog
  );
  assert.equal(reqMiss.ok, false);
  assert.ok(reqMiss.blockingIssues.some((i) => i.code === 'REQUIRED_GROUP_MISSING'));

  // Max selections exceeded (3 chosen when maxSelections = 2)
  const maxEx = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'coffee-cust',
          quantity: 1,
          selectedCustomizations: [
            { groupId: 'size', optionId: 'regular', additionalPrice: 0 },
            { groupId: 'addons', optionId: 'shot', additionalPrice: 0 },
            { groupId: 'addons', optionId: 'syrup', additionalPrice: 0 },
            { groupId: 'addons', optionId: 'ice', additionalPrice: 0 },
          ],
        },
      ],
    } as Pick<OrderRequest, 'items'>,
    catalog
  );
  assert.equal(maxEx.ok, false);
  assert.ok(maxEx.blockingIssues.some((i) => i.code === 'MAX_SELECTIONS_EXCEEDED'));

  // Disabled customization group rejected
  const disGrp = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'coffee-cust',
          quantity: 1,
          selectedCustomizations: [
            { groupId: 'size', optionId: 'regular', additionalPrice: 0 },
            { groupId: 'addons', optionId: 'shot', additionalPrice: 0 },
            { groupId: 'disabled-grp', optionId: 'd1', additionalPrice: 0 },
          ],
        },
      ],
    } as Pick<OrderRequest, 'items'>,
    catalog
  );
  assert.equal(disGrp.ok, false);
  assert.ok(disGrp.blockingIssues.some((i) => i.code === 'INVALID_OR_DISABLED_GROUP'));

  // Conflicting legacy-milk vs milkOption rejected
  const legConflict = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'coffee-legacy',
          quantity: 1,
          milkOption: 'regular',
          selectedCustomizations: [{ groupId: 'legacy-milk', optionId: 'coconut', additionalPrice: 0 }],
        },
      ],
    } as Pick<OrderRequest, 'items'>,
    catalog
  );
  assert.equal(legConflict.ok, false);
  assert.ok(legConflict.blockingIssues.some((i) => i.code === 'INVALID_MODIFIER'));

  // Valid combined request: coffee-cust (14 + 5 + 4 = 23) + coffee-legacy with legacy coconut (18 + 3.5 = 21.5)
  // Also verifies standalone selectedSizeId passthrough does NOT invent unconfigured surcharge on coffee-legacy
  // subtotal = 44.50 -> fixed discount 4 -> 40.50 -> 15% tax (6.08) -> total = 46.58; data: imageUrl stripped
  const valid = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'coffee-cust',
          quantity: 1,
          selectedSizeId: 'large',
          selectedCustomizations: [
            { groupId: 'size', optionId: 'large', additionalPrice: 0 },
            { groupId: 'addons', optionId: 'shot', additionalPrice: 0 },
          ],
        },
        {
          itemId: 'coffee-legacy',
          quantity: 1,
          selectedSizeId: 'large', // no productCustomizations size group on coffee-legacy -> passthrough only, 0 surcharge
          milkOption: 'coconut',
          temperature: 'Hot',
        },
      ],
    } as Pick<OrderRequest, 'items'>,
    catalog
  );
  assert.equal(valid.ok, true);
  assert.equal(valid.verifiedItems[0].imageUrl, undefined); // data: URI sanitized
  assert.equal(valid.verifiedItems[0].price, 23);
  assert.equal(valid.verifiedItems[1].price, 21.5);
  assert.equal(valid.verifiedItems[1].milkOption, 'coconut');
  assert.equal(valid.verifiedItems[1].milkExtraPrice, 3.5);
  assert.equal(valid.verifiedItems[1].selectedSizeId, 'large');
  assert.equal(valid.breakdown.subtotalSar, 44.5);
  assert.equal(valid.breakdown.discountSar, 4);
  assert.equal(valid.breakdown.taxSar, 6.08);
  assert.equal(valid.breakdown.totalSar, 46.58);
});

// ============================================================================
// C. REVIEW AND PROMOTION LIFECYCLE
// ============================================================================

test('C1: Full 2-step lifecycle (pending_review -> reviewing -> verified -> order_created) for Allowlist & Directory Admin on 1-item and 5-item requests', async () => {
  await seedCatalogAndAdmins({ itemCount: 5, stockQuantity: 10 });

  const variants = [
    { name: 'allowlist_1', itemCount: 1, db: allowlistAdminDb(), uid: ALLOWLIST_ADMIN_UID, email: ALLOWLIST_ADMIN_EMAIL },
    { name: 'directory_5', itemCount: 5, db: directoryAdminDb(), uid: DIRECTORY_ADMIN_UID, email: DIRECTORY_ADMIN_EMAIL },
    { name: 'allowlist_5', itemCount: 5, db: allowlistAdminDb(), uid: ALLOWLIST_ADMIN_UID, email: ALLOWLIST_ADMIN_EMAIL },
  ];

  // Track cumulative stock across variants
  const expectedStock = [10, 10, 10, 10, 10];

  for (const v of variants) {
    const custUid = `cust_c1_${v.name}`;
    const dbCust = customerDb(custUid);
    const store = createFirestoreOrderRequestStore(v.db);
    const actor = { uid: v.uid, email: v.email };
    const reqId = deriveDeterministicRequestId(custUid, `c1_${v.name}`);

    await assertSucceeds(
      setDoc(
        doc(dbCust, 'orderRequests', reqId),
        makeCustomerCreatePayload(reqId, custUid, v.itemCount, { idempotencyKey: `c1_${v.name}` })
      )
    );

    const reviewed = await assertSucceeds(
      startOrderRequestReview({ store, requestId: reqId, actor, note: 'QA reviewing' })
    );
    assert.equal(reviewed.status, 'reviewing');

    const verified = await assertSucceeds(
      verifyOrderRequest({ store, requestId: reqId, actor, note: 'QA verified' })
    );
    assert.equal(verified.request.status, 'verified');
    assert.equal(verified.request.verifiedItems?.length, v.itemCount);

    const promoted = await assertSucceeds(
      approveAndPromoteOrderRequest({ store, requestId: reqId, actor, note: 'Approved for pickup' })
    );
    assert.equal(promoted.idempotentReplay, false);
    assert.equal(promoted.order.id, getDeterministicOrderId(reqId));
    assert.match(promoted.order.orderNumber, /^PM-\d{6}$/);
    assert.equal(promoted.order.status, 'Pending');
    assert.equal(promoted.order.items.length, v.itemCount);
    assert.equal(promoted.order.totalBill, verified.verification.breakdown.totalSar);
    assert.equal(promoted.request.status, 'order_created');
    assert.equal(promoted.request.approvedOrderId, promoted.order.id);
    assert.equal(promoted.request.approvedOrderNumber, promoted.order.orderNumber);
    assert.equal(promoted.request.auditTrail?.length, 5); // start_review, verify, price_verified, approve, order_promoted

    // Confirm /orders & /orderNumbers & /orderRequests/{id}/auditLogs persisted
    const ordSnap = await assertSucceeds(getDoc(doc(v.db, 'orders', promoted.order.id)));
    assert.equal(ordSnap.exists(), true);
    assert.equal(ordSnap.data()?.orderNumber, promoted.order.orderNumber);

    const numSnap = await assertSucceeds(getDoc(doc(v.db, 'orderNumbers', promoted.order.orderNumber)));
    assert.equal(numSnap.exists(), true);
    assert.equal(numSnap.data()?.orderId, promoted.order.id);
    assert.equal(numSnap.data()?.requestId, reqId);

    const auditSnap = await assertSucceeds(getDocs(collection(v.db, 'orderRequests', reqId, 'auditLogs')));
    assert.equal(auditSnap.size, 5);

    // Check atomic menu stock deduction
    for (let i = 0; i < v.itemCount; i += 1) {
      const qty = i === 0 ? 2 : 1;
      expectedStock[i] -= qty;
      const mSnap = await assertSucceeds(getDoc(doc(v.db, 'menu', `item_${i + 1}`)));
      assert.equal(mSnap.data()?.stockQuantity, expectedStock[i]);
      assert.equal(mSnap.data()?.stockCount, expectedStock[i]);
    }
  }
});

test('C2: Stock depletion to zero marks menu item out of stock atomically on promotion; rejectOrderRequest enforces reason and blocks subsequent promotion', async () => {
  await seedCatalogAndAdmins({ itemCount: 1, stockQuantity: 2 });
  const dbAdmin = directoryAdminDb();
  const store = createFirestoreOrderRequestStore(dbAdmin);
  const actor = { uid: DIRECTORY_ADMIN_UID, email: DIRECTORY_ADMIN_EMAIL };

  // Request 1 buys exact remaining stock (qty = 2)
  const reqDeplete = 'req_c2_deplete';
  await assertSucceeds(
    setDoc(
      doc(customerDb('cust_c2_a'), 'orderRequests', reqDeplete),
      makeCustomerCreatePayload(reqDeplete, 'cust_c2_a', 1)
    )
  );
  await assertSucceeds(startOrderRequestReview({ store, requestId: reqDeplete, actor }));
  await assertSucceeds(verifyOrderRequest({ store, requestId: reqDeplete, actor }));
  await assertSucceeds(approveAndPromoteOrderRequest({ store, requestId: reqDeplete, actor }));

  const menuAfter = await getDoc(doc(dbAdmin, 'menu', 'item_1'));
  assert.equal(menuAfter.data()?.stockQuantity, 0);
  assert.equal(menuAfter.data()?.stockCount, 0);
  assert.equal(menuAfter.data()?.inStock, false);
  assert.equal(menuAfter.data()?.outOfStock, true);
  assert.equal(menuAfter.data()?.stockStatus, 'out_of_stock');

  // Request 2 rejected with audit trail; short reason blocked; post-rejection promotion blocked
  const reqRej = 'req_c2_reject';
  await assertSucceeds(
    setDoc(
      doc(customerDb('cust_c2_b'), 'orderRequests', reqRej),
      makeCustomerCreatePayload(reqRej, 'cust_c2_b', 1)
    )
  );
  await assert.rejects(
    () => rejectOrderRequest({ store, requestId: reqRej, actor, rejectionReason: 'no' }),
    (err) => err instanceof OrderWorkflowError && err.code === 'REJECTION_REASON_REQUIRED'
  );
  const rejected = await assertSucceeds(
    rejectOrderRequest({ store, requestId: reqRej, actor, rejectionReason: 'Sold out for today' })
  );
  assert.equal(rejected.status, 'rejected');
  await assert.rejects(
    () => approveAndPromoteOrderRequest({ store, requestId: reqRej, actor }),
    (err) => err instanceof OrderWorkflowError && err.code === 'ALREADY_REJECTED'
  );
});

// ============================================================================
// D. IDEMPOTENCY AND CONCURRENCY
// ============================================================================

test('D1: Sequential replay, concurrent duplicate promotion, createCustomerOrderRequest idempotency/conflict, and orderNumber collision retry', async () => {
  await seedCatalogAndAdmins({ itemCount: 2, stockQuantity: 50 });
  const dbAdmin = directoryAdminDb();
  const store = createFirestoreOrderRequestStore(dbAdmin);
  const actor = { uid: DIRECTORY_ADMIN_UID, email: DIRECTORY_ADMIN_EMAIL };

  const custA = 'cust_d1_a';
  const custB = 'cust_d1_b';
  const dbCustA = customerDb(custA);
  const dbCustB = customerDb(custB);

  const createParams = {
    customerUid: custA,
    customerName: 'Idem Cust',
    customerContact: '0509998887',
    items: makeCustomerCreatePayload('tmp', custA, 2).items,
    notes: 'Idempotent order',
    pickupWindow: '15 min',
    clientEstimatedTotal: 50,
    lang: 'en' as const,
    sourceApp: 'customer-app-spark',
    idempotencyKey: 'idem_d1_key',
  };

  // Same customer replay returns same requestId
  const firstCreate = await assertSucceeds(createCustomerOrderRequest(dbCustA, createParams));
  const secondCreate = await assertSucceeds(createCustomerOrderRequest(dbCustA, createParams));
  assert.equal(firstCreate.idempotentReplay, false);
  assert.equal(secondCreate.idempotentReplay, true);
  assert.equal(firstCreate.requestId, secondCreate.requestId);

  // Reusing idempotencyKey with altered payload rejected
  await assert.rejects(
    () => createCustomerOrderRequest(dbCustA, { ...createParams, notes: 'Changed!' }),
    (err) => err instanceof OrderWorkflowError && err.code === 'IDEMPOTENCY_PAYLOAD_MISMATCH'
  );

  // Cross-customer requestId collision rejected
  await assert.rejects(
    () =>
      createCustomerOrderRequest(dbCustB, {
        ...createParams,
        customerUid: custB,
        requestId: firstCreate.requestId,
      }),
    (err) => err instanceof OrderWorkflowError && err.code === 'REQUEST_ID_CONFLICT'
  );

  // Verify request then run concurrent duplicate promotion
  await assertSucceeds(startOrderRequestReview({ store, requestId: firstCreate.requestId, actor }));
  await assertSucceeds(verifyOrderRequest({ store, requestId: firstCreate.requestId, actor }));

  const [p1, p2] = await Promise.allSettled([
    approveAndPromoteOrderRequest({ store, requestId: firstCreate.requestId, actor }),
    approveAndPromoteOrderRequest({ store, requestId: firstCreate.requestId, actor }),
  ]);
  const succeeded = [p1, p2].filter(
    (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof approveAndPromoteOrderRequest>>> =>
      r.status === 'fulfilled'
  );
  assert.ok(succeeded.length >= 1);

  // Sequential replay returns idempotentReplay: true and creates no extra order or deduction
  const seqReplay = await assertSucceeds(
    approveAndPromoteOrderRequest({ store, requestId: firstCreate.requestId, actor })
  );
  assert.equal(seqReplay.idempotentReplay, true);
  assert.equal(seqReplay.order.id, getDeterministicOrderId(firstCreate.requestId));

  const ordersSnap = await getDocs(collection(dbAdmin, 'orders'));
  assert.equal(ordersSnap.size, 1);
  assert.equal((await getDoc(doc(dbAdmin, 'menu', 'item_1'))).data()?.stockQuantity, 48);
  assert.equal((await getDoc(doc(dbAdmin, 'menu', 'item_2'))).data()?.stockQuantity, 49);
  const auditLogsBefore = (await getDocs(collection(dbAdmin, 'orderRequests', firstCreate.requestId, 'auditLogs'))).size;
  assert.equal(auditLogsBefore, 5);

  // Order number collision retry test: pre-claim primary orderNumber by a different request
  const collisionReqId = 'req_d1_collision';
  const reqRef = 'REQ-COLLIDE';
  await assertSucceeds(
    setDoc(
      doc(dbCustB, 'orderRequests', collisionReqId),
      makeCustomerCreatePayload(collisionReqId, custB, 1, { requestReference: reqRef })
    )
  );
  const primaryOrderNum = getOfficialOrderNumber(collisionReqId, reqRef);
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const rootDb = asDb(ctx.firestore());
    await setDoc(doc(rootDb, 'orders', 'ord_other_existing'), {
      orderNumber: primaryOrderNum,
      customerUid: custA,
      customerName: 'Other',
      customerContact: '0500000000',
      items: [{ itemId: 'item_1', name: 'x', price: 1, quantity: 1 }],
      totalBill: 1,
      status: 'Pending',
      sourceRequestId: 'req_other_existing',
      approvedBy: DIRECTORY_ADMIN_UID,
      approvedAt: serverTimestamp(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(rootDb, 'orderNumbers', primaryOrderNum), {
      orderNumber: primaryOrderNum,
      orderId: 'ord_other_existing',
      requestId: 'req_other_existing',
      customerUid: custA,
      createdAt: serverTimestamp(),
    });
  });

  await assertSucceeds(verifyOrderRequest({ store, requestId: collisionReqId, actor }));
  const collisionPromoted = await assertSucceeds(
    approveAndPromoteOrderRequest({ store, requestId: collisionReqId, actor })
  );
  assert.notEqual(collisionPromoted.order.orderNumber, primaryOrderNum);
  assert.equal(
    collisionPromoted.order.orderNumber,
    getOfficialOrderNumber(collisionReqId, `${reqRef}:retry:1`)
  );
});

// ============================================================================
// E. AUTHORIZATION AND ISOLATION
// ============================================================================

test('E1: Role enforcement (Allowlist, Directory Admin, disabled/non-isAdmin, unverified, unauthenticated, Customer isolation, Admin-only collections)', async () => {
  await seedCatalogAndAdmins({ itemCount: 1, stockQuantity: 30 });
  const custA = 'cust_e1_a';
  const custB = 'cust_e1_b';
  const dbCustA = customerDb(custA);
  const dbCustB = customerDb(custB);
  const dbUnauth = unauthDb();
  const dbDir = directoryAdminDb();
  const dbDisabled = directoryAdminDb(DISABLED_ADMIN_UID, 'disabled@palmmetric-qa.test');
  const dbNonFlag = directoryAdminDb(NON_ADMIN_FLAG_UID, 'nonflag@palmmetric-qa.test');
  const dbUnverified = unverifiedAllowlistAdminDb();

  const reqId = 'req_e1_iso';
  await assertSucceeds(
    setDoc(doc(dbCustA, 'orderRequests', reqId), makeCustomerCreatePayload(reqId, custA, 1))
  );

  // Unauthenticated denied across collections
  await assertDeniedNoCel(getDoc(doc(dbUnauth, 'orderRequests', reqId)), 'unauth read orderRequest', 'unauth', 'read');
  await assertDeniedNoCel(getDoc(doc(dbUnauth, 'admins', DIRECTORY_ADMIN_UID)), 'unauth read admins', 'unauth', 'read');
  await assertDeniedNoCel(getDoc(doc(dbUnauth, 'settings', 'pricing')), 'unauth read pricing', 'unauth', 'read');

  // Disabled admin, non-isAdmin directory doc, unverified email admin, and Customer denied admin review/update
  for (const [role, badDb] of [
    ['disabled_dir_admin', dbDisabled],
    ['non_isAdmin_dir_doc', dbNonFlag],
    ['unverified_email_admin', dbUnverified],
    ['customer_a', dbCustA],
    ['customer_b', dbCustB],
  ] as const) {
    await assertDeniedNoCel(
      startOrderRequestReview({
        store: createFirestoreOrderRequestStore(badDb),
        requestId: reqId,
        actor: { uid: role },
      }),
      'unauthorized startOrderRequestReview',
      role,
      '1-item'
    );
  }

  // Customer B isolation on orderRequests
  await assertDeniedNoCel(getDoc(doc(dbCustB, 'orderRequests', reqId)), 'customer B read request A', 'customer_b', 'read');
  await assertDeniedNoCel(
    setDoc(doc(dbCustB, 'orderRequests', reqId), makeCustomerCreatePayload(reqId, custB, 1)),
    'customer B overwrite request A',
    'customer_b',
    'create'
  );

  // Customer cannot spoof Admin status / verifiedPricing on create
  await assertDeniedNoCel(
    setDoc(
      doc(dbCustA, 'orderRequests', 'req_e1_spoof'),
      makeCustomerCreatePayload('req_e1_spoof', custA, 1, { status: 'order_created' })
    ),
    'customer spoof status order_created on create',
    'customer_a',
    'create'
  );

  // Customer cannot write /orders or privileged Admin collections
  await assertDeniedNoCel(
    setDoc(doc(dbCustA, 'orders', 'ord_spoof_cust'), {
      orderNumber: 'PM-000111',
      customerUid: custA,
      status: 'Pending',
      totalBill: 1,
      items: [{ itemId: 'item_1', price: 1, quantity: 1 }],
      sourceRequestId: reqId,
      approvedBy: custA,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }),
    'customer write /orders',
    'customer_a',
    'create'
  );

  for (const [colName, docId, payload] of [
    ['admins', 'evil_admin', { email: 'x@y.com', displayName: 'x', enabled: true, isAdmin: true, createdAt: serverTimestamp() }],
    ['reports', 'rep_1', { title: 'r', createdAt: serverTimestamp() }],
    ['orderNumbers', 'PM-111111', { orderNumber: 'PM-111111', orderId: 'o1', requestId: 'r1', customerUid: custA, createdAt: serverTimestamp() }],
    ['inventoryReconciliations', 'ord_fake', { orderId: 'ord_fake', orderNumber: 'PM-111111', status: 'reconciliation_completed', items: [], createdBy: custA, createdAt: serverTimestamp(), updatedBy: custA, updatedAt: serverTimestamp() }],
    ['settings', 'pricing', { taxEnabled: false, updatedAt: serverTimestamp() }],
    ['productCustomizations', 'item_1', { productId: 'item_1', enabled: false, schemaVersion: 1, allowSpecialInstructions: false, updatedBy: custA, updatedAt: serverTimestamp(), groups: [] }],
    ['menu', 'item_evil', { name: 'Evil', category: 'Food', price: 0, description: '', inStock: true, imageUrl: '', storagePath: '', createdAt: serverTimestamp(), updatedAt: serverTimestamp() }],
  ] as const) {
    await assertDeniedNoCel(
      setDoc(doc(dbCustA, colName, docId), payload),
      `customer unauthorized write /${colName}`,
      'customer_a',
      'create'
    );
  }

  // Promote legitimately as Directory Admin -> verify Customer B cannot read Customer A's order, Customer A can read own order
  const store = createFirestoreOrderRequestStore(dbDir);
  const actor = { uid: DIRECTORY_ADMIN_UID, email: DIRECTORY_ADMIN_EMAIL };
  await assertSucceeds(verifyOrderRequest({ store, requestId: reqId, actor }));
  const promoted = await assertSucceeds(approveAndPromoteOrderRequest({ store, requestId: reqId, actor }));

  await assertSucceeds(getDoc(doc(dbCustA, 'orders', promoted.order.id)));
  await assertDeniedNoCel(getDoc(doc(dbCustB, 'orders', promoted.order.id)), 'customer B read order A', 'customer_b', 'read');

  // Even Admin cannot mutate /admins or create/update /reports
  await assertDeniedNoCel(
    setDoc(doc(dbDir, 'admins', 'new_admin'), { email: 'a@b.com', displayName: 'A', enabled: true, isAdmin: true, createdAt: serverTimestamp() }),
    'admin client write /admins denied',
    'directory_admin',
    'create'
  );
  await assertDeniedNoCel(
    setDoc(doc(dbDir, 'reports', 'rep_admin'), { data: 1 }),
    'admin client create /reports denied',
    'directory_admin',
    'create'
  );
});

// ============================================================================
// F. CANCELLATION AND INVENTORY RECONCILIATION
// ============================================================================

test('F1: 5-item atomic cancellation restores stock, creates /inventoryReconciliations & auditLogs, blocks replay & double concurrent restoration', async () => {
  await seedCatalogAndAdmins({ itemCount: 5, stockQuantity: 40 });
  const dbAdmin = directoryAdminDb();
  const store = createFirestoreOrderRequestStore(dbAdmin);
  const actor = { uid: DIRECTORY_ADMIN_UID, email: DIRECTORY_ADMIN_EMAIL };
  const custUid = 'cust_f1_cancel';
  const reqId = deriveDeterministicRequestId(custUid, 'f1_cancel_5');

  await assertSucceeds(
    setDoc(doc(customerDb(custUid), 'orderRequests', reqId), makeCustomerCreatePayload(reqId, custUid, 5))
  );
  await assertSucceeds(startOrderRequestReview({ store, requestId: reqId, actor }));
  await assertSucceeds(verifyOrderRequest({ store, requestId: reqId, actor }));
  const promoted = await assertSucceeds(approveAndPromoteOrderRequest({ store, requestId: reqId, actor }));

  // item_1 deducted 2 -> 38; item_2..5 deducted 1 -> 39
  assert.equal((await getDoc(doc(dbAdmin, 'menu', 'item_1'))).data()?.stockQuantity, 38);
  assert.equal((await getDoc(doc(dbAdmin, 'menu', 'item_5'))).data()?.stockQuantity, 39);

  // Unauthorized customer cancellation attempt denied cleanly
  await assertDeniedNoCel(
    cancelOfficialOrder({
      store: createFirestoreOrderRequestStore(customerDb(custUid)),
      orderId: promoted.order.id,
      actor: { uid: custUid },
      reason: 'Customer cannot cancel directly',
    }),
    'customer cancelOfficialOrder',
    'customer',
    '5-item'
  );

  // Concurrent Admin cancellation attempts: stock restored strictly ONCE
  const cancelResults = await Promise.allSettled([
    cancelOfficialOrder({ store, orderId: promoted.order.id, actor, reason: 'Concurrent cancel 1' }),
    cancelOfficialOrder({ store, orderId: promoted.order.id, actor, reason: 'Concurrent cancel 2' }),
  ]);
  const fulfilledCancels = cancelResults.filter(
    (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof cancelOfficialOrder>>> =>
      r.status === 'fulfilled'
  );
  assert.equal(fulfilledCancels.length, 1);
  assert.equal(fulfilledCancels[0].value.order.status, 'Cancelled');
  assert.equal(fulfilledCancels[0].value.order.stockRestored, true);
  assert.equal(fulfilledCancels[0].value.order.reconciliationStatus, 'reconciliation_completed');

  // Verify stock restored exactly once (item_1 back to 40, item_2..5 back to 40)
  assert.equal((await getDoc(doc(dbAdmin, 'menu', 'item_1'))).data()?.stockQuantity, 40);
  for (let i = 2; i <= 5; i += 1) {
    assert.equal((await getDoc(doc(dbAdmin, 'menu', `item_${i}`))).data()?.stockQuantity, 40);
  }

  // Verify /inventoryReconciliations/{orderId} and /orders/{orderId}/auditLogs
  const reconSnap = await assertSucceeds(getDoc(doc(dbAdmin, 'inventoryReconciliations', promoted.order.id)));
  assert.equal(reconSnap.exists(), true);
  assert.equal(reconSnap.data()?.status, 'reconciliation_completed');
  assert.equal(reconSnap.data()?.items.length, 5);

  const ordAuditSnap = await assertSucceeds(getDocs(collection(dbAdmin, 'orders', promoted.order.id, 'auditLogs')));
  assert.equal(ordAuditSnap.size, 1);
  assert.equal(ordAuditSnap.docs[0].data()?.action, 'order_cancelled');

  // Second sequential cancellation replay throws ALREADY_CANCELLED
  await assert.rejects(
    () => cancelOfficialOrder({ store, orderId: promoted.order.id, actor, reason: 'Replay' }),
    (err) => err instanceof OrderWorkflowError && err.code === 'ALREADY_CANCELLED'
  );
});

test('F2: Cancellation with missing or invalid /menu doc records inventory_reconciliation_pending without failing order cancellation', async () => {
  await seedCatalogAndAdmins({ itemCount: 2, stockQuantity: 25 });
  const dbAdmin = allowlistAdminDb();
  const store = createFirestoreOrderRequestStore(dbAdmin);
  const actor = { uid: ALLOWLIST_ADMIN_UID, email: ALLOWLIST_ADMIN_EMAIL };
  const custUid = 'cust_f2_missing';
  const reqId = 'req_f2_missing_menu';

  await assertSucceeds(
    setDoc(doc(customerDb(custUid), 'orderRequests', reqId), makeCustomerCreatePayload(reqId, custUid, 2))
  );
  await assertSucceeds(startOrderRequestReview({ store, requestId: reqId, actor }));
  await assertSucceeds(verifyOrderRequest({ store, requestId: reqId, actor }));
  const promoted = await assertSucceeds(approveAndPromoteOrderRequest({ store, requestId: reqId, actor }));

  // Delete item_2 and corrupt item_1 stock before cancellation (via admin rules-disabled setup)
  await assertSucceeds(deleteDoc(doc(dbAdmin, 'menu', 'item_2')));
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await updateDoc(doc(asDb(ctx.firestore()), 'menu', 'item_1'), { stockQuantity: 'bad' });
  });

  const cancelled = await assertSucceeds(
    cancelOfficialOrder({ store, orderId: promoted.order.id, actor, reason: 'Menu deleted & corrupted' })
  );
  assert.equal(cancelled.order.status, 'Cancelled');
  assert.equal(cancelled.order.stockRestored, false);
  assert.equal(cancelled.order.reconciliationStatus, 'inventory_reconciliation_pending');
  assert.deepEqual(cancelled.unresolvedItemIds.sort(), ['item_1', 'item_2']);

  const reconSnap = await assertSucceeds(getDoc(doc(dbAdmin, 'inventoryReconciliations', promoted.order.id)));
  assert.equal(reconSnap.data()?.status, 'inventory_reconciliation_pending');
  assert.deepEqual((reconSnap.data()?.unresolvedItemIds as string[]).sort(), ['item_1', 'item_2']);
});
