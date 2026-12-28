import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { verifyAndPriceOrderRequest } from '../src/lib/authoritativePricing';
import {
  COFFEE_OF_THE_DAY_CATEGORY,
  CUSTOMER_IDENTITY_A_SKUS,
  DEFAULT_CATEGORIES,
  PALM_METRIC_MENU,
  buildNonDestructiveMenuSeedPlan,
  getCustomerIdentityASkuEntry,
  isRecognizedCustomerIdentityASku,
} from '../src/lib/catalogRegistry';
import {
  OrderRequestStore,
  OrderRequestTransactionContext,
  OrderWorkflowError,
  approveAndPromoteOrderRequest,
  normalizeOrderRequest,
  rejectOrderRequest,
  startOrderRequestReview,
  verifyOrderRequest,
} from '../src/lib/orderRequests';
import { CATEGORY_LABELS } from '../src/i18n/translations';
import {
  CategoryItem,
  CoffeeOptionsSettings,
  DEFAULT_COFFEE_OPTIONS,
  DEFAULT_MENU_CATEGORIES,
  MenuItem,
  Order,
  OrderRequest,
  OrderRequestAuditEntry,
  PricingConfigSettings,
  ProductCustomization,
  VALIDATION_LIMITS,
} from '../src/types';

class Stage04O5MockStore implements OrderRequestStore {
  requests = new Map<string, Record<string, unknown>>();
  orders = new Map<string, Order>();
  orderNumbers = new Map<string, Record<string, unknown>>();
  menu = new Map<string, MenuItem>();
  customizations = new Map<string, ProductCustomization>();
  auditLogs = new Map<string, OrderRequestAuditEntry[]>();
  categories: CategoryItem[] = [];
  coffeeOptions: CoffeeOptionsSettings = DEFAULT_COFFEE_OPTIONS;
  pricingConfig: PricingConfigSettings | null = null;
  private txMutex: Promise<void> = Promise.resolve();

  seedRequest(req: OrderRequest) {
    this.requests.set(req.id, structuredClone(req) as unknown as Record<string, unknown>);
  }

  seedRawRequest(id: string, raw: Record<string, unknown>) {
    this.requests.set(id, structuredClone(raw));
  }

  seedMenuItem(item: MenuItem) {
    this.menu.set(item.id, structuredClone(item));
  }

  seedCustomization(cfg: ProductCustomization) {
    this.customizations.set(cfg.productId, structuredClone(cfg));
  }

  async runTransaction<T>(
    fn: (tx: OrderRequestTransactionContext) => Promise<T>
  ): Promise<T> {
    let release!: () => void;
    const prev = this.txMutex;
    this.txMutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;

    try {
      const stagedRequests = new Map(this.requests);
      const stagedOrders = new Map(this.orders);
      const stagedOrderNumbers = new Map(this.orderNumbers);
      const menuSnapshot = this.menu;
      const customSnapshot = this.customizations;
      const categoriesCopy = this.categories;
      const coffeeOptionsCopy = this.coffeeOptions;
      const pricingConfigCopy = this.pricingConfig;
      const pendingMutations: (() => void)[] = [];

      const ctx: OrderRequestTransactionContext = {
        async getOrderRequest(requestId) {
          const raw = stagedRequests.get(requestId);
          return raw ? normalizeOrderRequest(requestId, structuredClone(raw)) : null;
        },
        async getOrder(orderId) {
          const existing = stagedOrders.get(orderId);
          return existing ? structuredClone(existing) : null;
        },
        async getOrderNumberClaim(orderNumber) {
          const existing = stagedOrderNumbers.get(orderNumber);
          return existing ? structuredClone(existing) : null;
        },
        async getCatalogContext(itemIds) {
          const menuById = new Map<string, MenuItem>();
          const customizationsByProductId = new Map<string, ProductCustomization>();
          for (const id of itemIds) {
            const m = menuSnapshot.get(id);
            if (m) menuById.set(id, structuredClone(m));
            const c = customSnapshot.get(id);
            if (c) customizationsByProductId.set(id, structuredClone(c));
          }
          return {
            menuById,
            customizationsByProductId,
            categories: structuredClone(categoriesCopy),
            coffeeOptions: structuredClone(coffeeOptionsCopy),
            pricingConfig: pricingConfigCopy ? structuredClone(pricingConfigCopy) : null,
          };
        },
        updateOrderRequest: (requestId, patch) => {
          pendingMutations.push(() => {
            const current = this.requests.get(requestId) || {};
            this.requests.set(requestId, { ...current, ...patch });
          });
        },
        updateMenuDoc: (itemId, patch) => {
          pendingMutations.push(() => {
            const current = this.menu.get(itemId);
            if (current) {
              this.menu.set(itemId, { ...current, ...(patch as Partial<MenuItem>) });
            }
          });
        },
        setOrder: (orderId, orderData) => {
          pendingMutations.push(() => {
            this.orders.set(orderId, {
              id: orderId,
              ...(orderData as Omit<Order, 'id'>),
            });
          });
        },
        setOrderNumberClaim: (orderNumber, claimData) => {
          pendingMutations.push(() => {
            this.orderNumbers.set(orderNumber, structuredClone(claimData));
          });
        },
        addAuditLog: (requestId, entry) => {
          pendingMutations.push(() => {
            const list = this.auditLogs.get(requestId) || [];
            list.push(structuredClone(entry));
            this.auditLogs.set(requestId, list);
          });
        },
        serverTimestamp: () => null,
        nowIso: () => new Date().toISOString(),
      };

      const result = await fn(ctx);
      for (const apply of pendingMutations) {
        apply();
      }
      return result;
    } finally {
      release();
    }
  }
}

const ADMIN_ACTOR = {
  uid: 'jPgFPc8KbsXaPrdkyrbCQSFDMOP2',
  email: 'tashflow26@gmail.com',
};

function makeEspressoStore(): Stage04O5MockStore {
  const store = new Stage04O5MockStore();
  store.seedMenuItem({
    id: 'espresso-flat-white',
    name: 'Flat White',
    nameAr: 'فلات وايت',
    category: 'Espresso',
    price: 14,
    description: 'Double ristretto espresso with steamed milk.',
    inStock: true,
    stockQuantity: 10,
    imageUrl: '',
    storagePath: '',
  });
  return store;
}

function readCandidateRules(): string {
  return fs.readFileSync(
    path.resolve(process.cwd(), 'firestore.unified.candidate.rules'),
    'utf8'
  );
}

// 1. "legacy-milk" = "regular" normalization and approval without productCustomizations
test('01. Stage 04O.5: "legacy-milk" = "regular" normalizes and approves without productCustomizations', async () => {
  const store = makeEspressoStore();
  store.seedRawRequest('req_legacy_reg', {
    requestReference: 'REQ-04O5-001',
    customerUid: 'anon_cust_1',
    customerName: 'Nora',
    customerContact: '0501234567',
    orderType: 'pickup',
    currency: 'SAR',
    items: [
      {
        itemId: 'espresso-flat-white',
        quantity: 2,
        selectedCustomizations: [{ groupId: 'legacy-milk', optionId: 'regular' }],
      },
    ],
    status: 'pending_review',
  });

  const promo = await approveAndPromoteOrderRequest({
    store,
    requestId: 'req_legacy_reg',
    actor: ADMIN_ACTOR,
  });

  assert.equal(promo.idempotentReplay, false);
  assert.equal(promo.order.totalBill, 28); // 14 * 2, regular milk adds 0 SAR
  assert.equal(promo.order.items[0].milkOption, 'regular');
  assert.equal(promo.order.items[0].milkExtraPrice, undefined);
  assert.equal(promo.order.items[0].selectedCustomizations, undefined);
});

// 2. "legacy-milk" = "coconut" normalization, authoritative coconut charge, and approval
test('02. Stage 04O.5: "legacy-milk" = "coconut" applies authoritative coconut charge and approves', async () => {
  const store = makeEspressoStore();
  store.coffeeOptions = {
    milkSelectionEnabled: true,
    coconutMilkExtraPrice: 3.5,
    hotColdSelectionEnabled: true,
  };
  store.seedRawRequest('req_legacy_coco', {
    requestReference: 'REQ-04O5-002',
    customerUid: 'anon_cust_2',
    customerName: 'Tariq',
    customerContact: '0502223333',
    orderType: 'pickup',
    currency: 'SAR',
    items: [
      {
        itemId: 'espresso-flat-white',
        quantity: 2,
        selectedCustomizations: [{ groupId: 'legacy-milk', optionId: 'coconut', additionalPrice: 0 }],
      },
    ],
    status: 'pending_review',
  });

  const promo = await approveAndPromoteOrderRequest({
    store,
    requestId: 'req_legacy_coco',
    actor: ADMIN_ACTOR,
  });

  // (14.00 + 3.50) * 2 = 35.00 SAR
  assert.equal(promo.order.totalBill, 35);
  assert.equal(promo.order.items[0].milkOption, 'coconut');
  assert.equal(promo.order.items[0].milkExtraPrice, 3.5);
  assert.equal(promo.order.items[0].customizationTotal, 3.5);
});

// 3. Both milkOption and legacy-milk provided without double-charging
test('03. Stage 04O.5: Both milkOption and legacy-milk provided does not double-charge coconut milk', async () => {
  const store = makeEspressoStore();
  store.coffeeOptions = {
    milkSelectionEnabled: true,
    coconutMilkExtraPrice: 3,
    hotColdSelectionEnabled: true,
  };
  store.seedRawRequest('req_legacy_both', {
    requestReference: 'REQ-04O5-003',
    customerUid: 'anon_cust_3',
    customerName: 'Huda',
    customerContact: '0503334444',
    orderType: 'pickup',
    currency: 'SAR',
    items: [
      {
        itemId: 'espresso-flat-white',
        quantity: 1,
        milkOption: 'coconut',
        selectedCustomizations: [{ groupId: 'legacy-milk', optionId: 'coconut' }],
      },
    ],
    status: 'pending_review',
  });

  const res = await verifyOrderRequest({
    store,
    requestId: 'req_legacy_both',
    actor: ADMIN_ACTOR,
  });

  // 14 + 3 = 17 SAR (NOT 20 SAR)
  assert.equal(res.verification.breakdown.totalSar, 17);
  assert.equal(res.verification.verifiedItems[0].customizationTotal, 3);
  assert.equal(res.verification.verifiedItems[0].milkOption, 'coconut');
  assert.equal(res.verification.verifiedItems[0].milkExtraPrice, 3);
});

// 4. Conflicting or malformed legacy-milk values rejected cleanly
test('04. Stage 04O.5: Conflicting or malformed legacy-milk values are rejected cleanly', () => {
  const store = makeEspressoStore();

  const conflictingWithMilkOption = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'espresso-flat-white',
          quantity: 1,
          milkOption: 'regular',
          selectedCustomizations: [{ groupId: 'legacy-milk', optionId: 'coconut' }],
        },
      ],
    },
    { menuById: store.menu, coffeeOptions: store.coffeeOptions }
  );
  assert.equal(conflictingWithMilkOption.ok, false);
  assert.ok(conflictingWithMilkOption.blockingIssues.some((i) => i.code === 'INVALID_MODIFIER'));

  const unsupportedValue = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'espresso-flat-white',
          quantity: 1,
          selectedCustomizations: [{ groupId: 'legacy-milk', optionId: 'oat' }],
        },
      ],
    },
    { menuById: store.menu, coffeeOptions: store.coffeeOptions }
  );
  assert.equal(unsupportedValue.ok, false);
  assert.ok(unsupportedValue.blockingIssues.some((i) => i.code === 'INVALID_MODIFIER'));

  const emptyOptionId = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'espresso-flat-white',
          quantity: 1,
          selectedCustomizations: [{ groupId: 'legacy-milk', optionId: '   ' }],
        },
      ],
    },
    { menuById: store.menu, coffeeOptions: store.coffeeOptions }
  );
  assert.equal(emptyOptionId.ok, false);
  assert.ok(emptyOptionId.blockingIssues.some((i) => i.code === 'INVALID_MODIFIER'));

  const multipleConflictingLegacy = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'espresso-flat-white',
          quantity: 1,
          selectedCustomizations: [
            { groupId: 'legacy-milk', optionId: 'regular' },
            { groupId: 'legacy-milk', optionId: 'coconut' },
          ],
        },
      ],
    },
    { menuById: store.menu, coffeeOptions: store.coffeeOptions }
  );
  assert.equal(multipleConflictingLegacy.ok, false);
  assert.ok(multipleConflictingLegacy.blockingIssues.some((i) => i.code === 'INVALID_MODIFIER'));
});

// 5. Active productCustomizations validation still enforced when enabled
test('05. Stage 04O.5: Active productCustomizations enforcement is not bypassed by legacy-milk', () => {
  const store = makeEspressoStore();
  store.seedCustomization({
    productId: 'espresso-flat-white',
    enabled: true,
    schemaVersion: 1,
    allowSpecialInstructions: true,
    updatedBy: ADMIN_ACTOR.uid,
    groups: [
      {
        id: 'milk',
        name: 'Milk',
        nameAr: 'الحليب',
        type: 'single',
        required: true,
        minSelections: 1,
        maxSelections: 1,
        displayOrder: 1,
        enabled: true,
        options: [
          {
            id: 'full-cream',
            name: 'Full Cream',
            nameAr: 'كامل الدسم',
            additionalPrice: 0,
            enabled: true,
            isDefault: true,
            displayOrder: 1,
          },
        ],
      },
    ],
  });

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
      menuById: store.menu,
      customizationsByProductId: store.customizations,
      coffeeOptions: store.coffeeOptions,
    }
  );
  assert.equal(res.ok, false);
  const codes = new Set(res.blockingIssues.map((i) => i.code));
  assert.ok(codes.has('INVALID_OR_DISABLED_GROUP'));
  assert.ok(codes.has('REQUIRED_GROUP_MISSING'));
});

// 6. "cotd-small" and "cotd-large" catalog recognition without inventing prices or silent Specialty remap
test('06. Stage 04O.5: "cotd-small" & "cotd-large" recognized under Coffee of the Day without invented prices', () => {
  assert.equal(CUSTOMER_IDENTITY_A_SKUS.length, 20);
  assert.equal(isRecognizedCustomerIdentityASku('cotd-small'), true);
  assert.equal(isRecognizedCustomerIdentityASku('cotd-large'), true);

  const smallEntry = getCustomerIdentityASkuEntry('cotd-small');
  const largeEntry = getCustomerIdentityASkuEntry('cotd-large');
  assert.equal(smallEntry?.category, COFFEE_OF_THE_DAY_CATEGORY);
  assert.equal(largeEntry?.category, COFFEE_OF_THE_DAY_CATEGORY);
  assert.notEqual(smallEntry?.category, 'Specialty');
  assert.notEqual(largeEntry?.category, 'Specialty');
  assert.equal(smallEntry?.seededByDefault, false);
  assert.equal(largeEntry?.seededByDefault, false);
  assert.ok(smallEntry?.unreconciledFields.includes('price'));

  assert.ok(DEFAULT_MENU_CATEGORIES.includes(COFFEE_OF_THE_DAY_CATEGORY));
  assert.ok(DEFAULT_CATEGORIES.some((c) => c.key === COFFEE_OF_THE_DAY_CATEGORY));
  assert.equal(CATEGORY_LABELS.en[COFFEE_OF_THE_DAY_CATEGORY], 'Coffee of the Day');
  assert.equal(CATEGORY_LABELS.ar[COFFEE_OF_THE_DAY_CATEGORY], 'قهوة اليوم');

  // If Admin explicitly adds /menu/cotd-small with real store price, verification succeeds
  const store = new Stage04O5MockStore();
  store.seedMenuItem({
    id: 'cotd-small',
    name: 'Coffee of the Day (Small)',
    category: COFFEE_OF_THE_DAY_CATEGORY,
    price: 9,
    description: 'Daily brew',
    inStock: true,
    imageUrl: '',
    storagePath: '',
  });
  const okRes = verifyAndPriceOrderRequest(
    { items: [{ itemId: 'cotd-small', quantity: 1, selectedSizeId: 'small' }] },
    { menuById: store.menu }
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.breakdown.totalSar, 9);
});

// 7. Non-destructive menu seeding does not overwrite existing docs
test('07. Stage 04O.5: Non-destructive seeding preserves existing /menu docs and never invents cotd docs', () => {
  const existingIds = new Set<string>([
    'espresso-flat-white',
    'v60-ethiopia-hot-cold',
    'cotd-small',
  ]);
  const plan = buildNonDestructiveMenuSeedPlan(existingIds);

  assert.equal(
    plan.some((item) => item.id === 'espresso-flat-white'),
    false,
    'Existing espresso-flat-white must not be overwritten'
  );
  assert.equal(
    plan.some((item) => item.id === 'v60-ethiopia-hot-cold'),
    false,
    'Existing v60-ethiopia-hot-cold must not be overwritten'
  );
  assert.equal(plan.length, PALM_METRIC_MENU.length - 2);
  assert.equal(
    plan.some((item) => item.id === 'cotd-small' || item.id === 'cotd-large'),
    false,
    'Unreconciled cotd-small/cotd-large must not be seeded with invented prices'
  );
});

// 8. Category create vs update rule behavior [STATIC/MOCK EVALUATION]
test('08. Stage 04O.5 [STATIC/MOCK]: /categories rules separate create (createdAt == request.time) from update (immutable createdAt)', () => {
  const rules = readCandidateRules();
  const catBlockMatch = rules.match(/match \/categories\/\{categoryId\} \{[\s\S]*?\n    \}/);
  assert.ok(catBlockMatch, '/categories/{categoryId} match block exists');
  const catBlock = catBlockMatch[0];

  assert.equal(catBlock.includes('allow create, update:'), false);
  assert.ok(
    catBlock.includes(
      'allow create: if isValidId(categoryId) && isAdmin() && isValidCategory(incoming()) && incoming().createdAt == request.time && incoming().updatedAt == request.time;'
    )
  );
  assert.ok(
    catBlock.includes(
      'allow update: if isValidId(categoryId) && isAdmin() && isValidCategory(incoming()) && incoming().createdAt == existing().createdAt && incoming().updatedAt == request.time;'
    )
  );
});

// 9. Menu seeding with imageUrl: "" passes rule validation while data: URLs remain blocked [STATIC/MOCK EVALUATION]
test('09. Stage 04O.5 [STATIC/MOCK]: isValidMenuItem permits imageUrl == "" and stock updates while rejecting data: URIs', () => {
  const rules = readCandidateRules();
  const fnMatch = rules.match(/function isValidMenuItem\(data\) \{[\s\S]*?\n    \}/);
  assert.ok(fnMatch, 'isValidMenuItem helper exists');
  const fnBody = fnMatch[0];

  assert.equal(fnBody.includes('data.imageUrl.size() >= 1'), false);
  assert.ok(
    fnBody.includes(
      "data.imageUrl is string && data.imageUrl.size() <= 2048 && !data.imageUrl.matches('^data:.*')"
    )
  );

  // Simulate isValidMenuItem imageUrl check matching CEL logic
  const isValidImageUrlRule = (imageUrl: unknown) =>
    typeof imageUrl === 'string' &&
    imageUrl.length <= 2048 &&
    !/^data:.*/.test(imageUrl);

  assert.equal(isValidImageUrlRule(''), true, 'Empty imageUrl passes for seeded menu & stock updates');
  assert.equal(isValidImageUrlRule('https://cdn.example.com/latte.webp'), true);
  assert.equal(isValidImageUrlRule('data:image/png;base64,AAA'), false, 'data: URL rejected');
  assert.equal(isValidImageUrlRule('https://example.com/' + 'a'.repeat(2040)), false, 'Over 2048 chars rejected');
});

// 10. /fcmTokens create and update rule behavior [STATIC/MOCK EVALUATION]
test('10. Stage 04O.5 [STATIC/MOCK]: /fcmTokens separates create and update ownership invariants cleanly', () => {
  const rules = readCandidateRules();
  const fcmBlockMatch = rules.match(/match \/fcmTokens\/\{tokenId\} \{[\s\S]*?\n    \}/);
  assert.ok(fcmBlockMatch, '/fcmTokens/{tokenId} block exists');
  const fcmBlock = fcmBlockMatch[0];

  assert.equal(fcmBlock.includes('allow create, update:'), false);
  assert.ok(
    fcmBlock.includes('isValidFcmToken(incoming(), tokenId)') &&
      fcmBlock.includes("incoming().keys().hasOnly(['uid', 'token', 'updatedAt', 'userAgent'])")
  );
  assert.ok(
    fcmBlock.includes("resource != null && 'uid' in existing() && existing().uid == request.auth.uid") &&
      fcmBlock.includes('incoming().uid == existing().uid') &&
      fcmBlock.includes(
        "incoming().diff(existing()).affectedKeys().hasOnly(['uid', 'token', 'updatedAt', 'userAgent'])"
      )
  );
});

// 11. rejectionReason < 3 chars rejected
test('11. Stage 04O.5: rejectionReason shorter than 3 trimmed chars is rejected', async () => {
  const store = makeEspressoStore();
  store.seedRawRequest('req_short_rej', {
    requestReference: 'REQ-04O5-011',
    customerUid: 'anon_cust_11',
    customerName: 'Maha',
    customerContact: '0505556666',
    items: [{ itemId: 'espresso-flat-white', quantity: 1 }],
    status: 'pending_review',
  });

  assert.equal(VALIDATION_LIMITS.orderRequest.rejectionReasonMinLength, 3);

  for (const badReason of ['', '  ', 'a', 'ab', ' x ']) {
    await assert.rejects(
      () =>
        rejectOrderRequest({
          store,
          requestId: 'req_short_rej',
          actor: ADMIN_ACTOR,
          rejectionReason: badReason,
        }),
      (err: unknown) =>
        err instanceof OrderWorkflowError && err.code === 'REJECTION_REASON_REQUIRED'
    );
  }
  assert.equal(store.requests.get('req_short_rej')?.status, 'pending_review');
});

// 12. rejectionReason >= 3 chars succeeds
test('12. Stage 04O.5: rejectionReason with >= 3 chars succeeds and blocks later promotion', async () => {
  const store = makeEspressoStore();
  store.seedRawRequest('req_valid_rej', {
    requestReference: 'REQ-04O5-012',
    customerUid: 'anon_cust_12',
    customerName: 'Rami',
    customerContact: '0507778888',
    items: [{ itemId: 'espresso-flat-white', quantity: 1 }],
    status: 'pending_review',
  });

  const rejected = await rejectOrderRequest({
    store,
    requestId: 'req_valid_rej',
    actor: ADMIN_ACTOR,
    rejectionReason: 'OOS',
  });

  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.rejectionReason, 'OOS');
  assert.equal(store.orders.size, 0);

  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: 'req_valid_rej',
        actor: ADMIN_ACTOR,
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'ALREADY_REJECTED'
  );
});

// 13. selectedSizeId preservation during normalization and promotion without inventing size pricing
test('13. Stage 04O.5: selectedSizeId is preserved in normalization, verification, and /orders without invented pricing', async () => {
  const store = makeEspressoStore();
  store.seedRawRequest('req_size_id', {
    requestReference: 'REQ-04O5-013',
    customerUid: 'anon_cust_13',
    customerName: 'Salma',
    customerContact: '0508889999',
    items: [
      {
        itemId: 'espresso-flat-white',
        quantity: 1,
        selectedSizeId: 'large',
        milkOption: 'regular',
      },
    ],
    status: 'pending_review',
  });

  const normalized = normalizeOrderRequest(
    'req_size_id',
    store.requests.get('req_size_id')!
  );
  assert.equal(normalized.items[0].selectedSizeId, 'large');

  const promo = await approveAndPromoteOrderRequest({
    store,
    requestId: 'req_size_id',
    actor: ADMIN_ACTOR,
  });

  assert.equal(promo.order.totalBill, 14); // base price preserved, no invented size surcharge
  assert.equal(promo.order.items[0].selectedSizeId, 'large');
  assert.equal(promo.request.verifiedItems?.[0].selectedSizeId, 'large');
});

// 14. notes and orderNote alias reconciliation
test('14. Stage 04O.5: notes and orderNote aliases reconcile deterministically without dropping notes', async () => {
  const onlyOrderNote = normalizeOrderRequest('req_n1', {
    items: [{ itemId: 'espresso-flat-white', quantity: 1 }],
    orderNote: 'Serve extra hot',
  });
  assert.equal(onlyOrderNote.notes, 'Serve extra hot');

  const identicalBoth = normalizeOrderRequest('req_n2', {
    items: [{ itemId: 'espresso-flat-white', quantity: 1 }],
    notes: 'Light ice',
    orderNote: 'Light ice',
  });
  assert.equal(identicalBoth.notes, 'Light ice');

  const distinctBoth = normalizeOrderRequest('req_n3', {
    items: [{ itemId: 'espresso-flat-white', quantity: 1 }],
    notes: 'Counter pickup',
    orderNote: 'Extra napkins',
  });
  assert.equal(distinctBoth.notes, 'Counter pickup · Extra napkins');

  const store = makeEspressoStore();
  store.seedRawRequest('req_n3_live', {
    requestReference: 'REQ-04O5-014',
    customerUid: 'anon_cust_14',
    customerName: 'Zain',
    customerContact: '0509990000',
    notes: 'Counter pickup',
    orderNote: 'Extra napkins',
    items: [{ itemId: 'espresso-flat-white', quantity: 1 }],
    status: 'pending_review',
  });
  const promo = await approveAndPromoteOrderRequest({
    store,
    requestId: 'req_n3_live',
    actor: ADMIN_ACTOR,
  });
  assert.ok(promo.order.notes?.includes('Counter pickup'));
  assert.ok(promo.order.notes?.includes('Extra napkins'));
});

// 15. Client-submitted price tampering ignored on approval
test('15. Stage 04O.5: Client-submitted price tampering is ignored and authoritative catalog total wins', async () => {
  const store = makeEspressoStore();
  store.coffeeOptions = {
    milkSelectionEnabled: true,
    coconutMilkExtraPrice: 3,
    hotColdSelectionEnabled: true,
  };
  store.seedRawRequest('req_tamper', {
    requestReference: 'REQ-04O5-015',
    customerUid: 'anon_cust_15',
    customerName: 'Tamper Tester',
    customerContact: '0500001234',
    items: [
      {
        itemId: 'espresso-flat-white',
        quantity: 2,
        milkOption: 'coconut',
        selectedCustomizations: [{ groupId: 'legacy-milk', optionId: 'coconut', additionalPrice: 0 }],
        submittedUnitPrice: 0.01,
        submittedLineTotal: 0.02,
      },
    ],
    clientEstimatedTotal: 0.02,
    status: 'pending_review',
  });

  const promo = await approveAndPromoteOrderRequest({
    store,
    requestId: 'req_tamper',
    actor: ADMIN_ACTOR,
  });

  // Authoritative: (14 + 3) * 2 = 34 SAR
  assert.equal(promo.order.totalBill, 34);
  assert.equal(promo.request.verifiedTotalSar, 34);
  assert.equal(promo.verification?.breakdown.clientPriceMismatch, true);
});

// 16. Repeated/concurrent approval idempotency and single inventory deduction
test('16. Stage 04O.5: Concurrent/repeated approval is idempotent and deducts inventory once', async () => {
  const store = makeEspressoStore(); // stockQuantity = 10
  store.seedRawRequest('req_conc', {
    requestReference: 'REQ-04O5-016',
    customerUid: 'anon_cust_16',
    customerName: 'Concurrency Check',
    customerContact: '0501112233',
    items: [
      {
        itemId: 'espresso-flat-white',
        quantity: 3,
        selectedCustomizations: [{ groupId: 'legacy-milk', optionId: 'regular' }],
      },
    ],
    status: 'pending_review',
  });

  const [a, b] = await Promise.all([
    approveAndPromoteOrderRequest({ store, requestId: 'req_conc', actor: ADMIN_ACTOR }),
    approveAndPromoteOrderRequest({ store, requestId: 'req_conc', actor: ADMIN_ACTOR }),
  ]);

  assert.equal(store.orders.size, 1);
  assert.equal(a.order.id, b.order.id);
  assert.equal(Number(a.idempotentReplay) + Number(b.idempotentReplay), 1);
  assert.equal(store.menu.get('espresso-flat-white')?.stockQuantity, 7);
});

// 17. Non-admin access denial on admin collections and actions [STATIC + RUNTIME]
test('17. Stage 04O.5 [STATIC/RUNTIME]: Non-admin access denied on admin collections and order actions', async () => {
  const store = makeEspressoStore();
  store.seedRawRequest('req_nonadmin', {
    requestReference: 'REQ-04O5-017',
    customerUid: 'anon_cust_17',
    customerName: 'Guest',
    customerContact: '0503335555',
    items: [{ itemId: 'espresso-flat-white', quantity: 1 }],
    status: 'pending_review',
  });

  await assert.rejects(
    () =>
      startOrderRequestReview({
        store,
        requestId: 'req_nonadmin',
        actor: { uid: '' },
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'UNAUTHORIZED_ADMIN'
  );

  const rules = readCandidateRules();
  assert.ok(rules.includes('match /admins/{adminUid}'));
  assert.ok(rules.includes('allow create, update, delete: if false;'));
  assert.ok(rules.includes('allow create: if resource == null\n        ? (isValidId(orderId) ? (isAdmin() ? isValidPromotedOrderCreate(orderId, incoming()) : false) : false)\n        : false;'));
  assert.ok(rules.includes('allow update: if isValidId(requestId)\n        ? (resource != null ? (isAdmin() ? isValidOrderRequestAdminUpdate(requestId, incoming(), existing()) : false) : false)\n        : false;'));
  assert.ok(rules.includes('allow create: if isValidId(categoryId) && isAdmin()'));
  assert.ok(rules.includes('allow get: if isValidId(productId)\n        ? (isAdmin() ? true : (resource == null ? true : (\'enabled\' in existing() ? existing().enabled == true : false)))\n        : false;'));
});
