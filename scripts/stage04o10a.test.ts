import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  isMenuItemAvailableForOrder,
  validateMenuStock,
  verifyAndPriceOrderRequest,
} from '../src/lib/authoritativePricing';
import {
  COFFEE_OF_THE_DAY_CATEGORY,
  MenuCreateValidationError,
  getUnseededRecognizedSkus,
  prepareMenuItemCreatePayload,
} from '../src/lib/catalogRegistry';
import {
  OrderRequestStore,
  OrderRequestTransactionContext,
  OrderWorkflowError,
  approveAndPromoteOrderRequest,
  composePromotedOrderNotes,
  mergeCustomerOrderNotes,
  normalizeOrderRequest,
  verifyOrderRequest,
} from '../src/lib/orderRequests';
import {
  CategoryItem,
  CoffeeOptionsSettings,
  DEFAULT_COFFEE_OPTIONS,
  MenuItem,
  Order,
  OrderRequest,
  OrderRequestAuditEntry,
  PricingConfigSettings,
  ProductCustomization,
  VALIDATION_LIMITS,
} from '../src/types';

class Stage04O10AMockStore implements OrderRequestStore {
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
        nowIso: () => '2026-12-11T19:00:00.000Z',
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

function makeBaseItem(overrides: Partial<MenuItem> = {}): MenuItem {
  return {
    id: 'espresso-flat-white',
    name: 'Flat White',
    nameAr: 'فلات وايت',
    category: 'Espresso',
    price: 14,
    description: 'Double ristretto espresso with steamed milk.',
    inStock: true,
    imageUrl: '',
    storagePath: '',
    ...overrides,
  };
}

function readCandidateRules(): string {
  return fs.readFileSync(
    path.resolve(process.cwd(), 'firestore.unified.candidate.rules'),
    'utf8'
  );
}

function readLegacyRules(): string {
  return fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
}

// 1. inStock missing or non-boolean fails closed
test('01. Stage 04O.10A: Missing or non-boolean inStock fails closed', () => {
  const missingInStock = {
    id: 'item-missing-instock',
    name: 'Flat White',
    category: 'Espresso',
    price: 14,
    description: 'Test',
    imageUrl: '',
    storagePath: '',
  } as unknown as MenuItem;

  const stringInStock = {
    ...makeBaseItem(),
    inStock: 'true',
  } as unknown as MenuItem;

  for (const item of [missingInStock, stringInStock]) {
    assert.equal(isMenuItemAvailableForOrder(item), false);
    const check = validateMenuStock(item);
    assert.equal(check.available, false);
    assert.equal(check.blockingCode, 'INVALID_STOCK');

    const res = verifyAndPriceOrderRequest(
      { items: [{ itemId: item.id, quantity: 1 }] },
      { menuById: new Map([[item.id, item]]) }
    );
    assert.equal(res.ok, false);
    assert.ok(res.blockingIssues.some((i) => i.code === 'INVALID_STOCK'));
  }
});

// 2. Non-integer, string, NaN, Infinity, or negative stockQuantity/stockCount fails closed
test('02. Stage 04O.10A: Non-integer, string, NaN, Infinity, or negative stockQuantity/stockCount fails closed', () => {
  const invalidStocks: unknown[] = ['5', NaN, Infinity, -1, 2.5, null, true, 100001];

  for (const badQty of invalidStocks) {
    const withBadQty = makeBaseItem({
      id: 'item-bad-qty',
      stockQuantity: badQty as number,
    });
    assert.equal(isMenuItemAvailableForOrder(withBadQty), false);
    const checkQty = validateMenuStock(withBadQty);
    assert.equal(checkQty.available, false);
    assert.equal(checkQty.blockingCode, 'INVALID_STOCK');

    const withBadCount = makeBaseItem({
      id: 'item-bad-count',
      stockCount: badQty as number,
    });
    assert.equal(isMenuItemAvailableForOrder(withBadCount), false);
    const checkCount = validateMenuStock(withBadCount);
    assert.equal(checkCount.available, false);
    assert.equal(checkCount.blockingCode, 'INVALID_STOCK');

    const verification = verifyAndPriceOrderRequest(
      { items: [{ itemId: withBadQty.id, quantity: 1 }] },
      { menuById: new Map([[withBadQty.id, withBadQty]]) }
    );
    assert.equal(verification.ok, false);
    assert.ok(verification.blockingIssues.some((i) => i.code === 'INVALID_STOCK'));
  }
});

// 3. stockQuantity == 0 fails closed (blocks ordering and marks item unavailable)
test('03. Stage 04O.10A: stockQuantity == 0 marks item unavailable and blocks verification/promotion', async () => {
  const zeroItem = makeBaseItem({ id: 'espresso-zero', stockQuantity: 0, inStock: true });
  assert.equal(isMenuItemAvailableForOrder(zeroItem), false);

  const store = new Stage04O10AMockStore();
  store.seedMenuItem(zeroItem);
  store.seedRawRequest('req_zero_stock', {
    requestReference: 'REQ-04O10A-003',
    customerUid: 'anon_003',
    customerName: 'Lina',
    customerContact: '0501230003',
    items: [{ itemId: 'espresso-zero', quantity: 1 }],
    status: 'pending_review',
  });

  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: 'req_zero_stock',
        actor: ADMIN_ACTOR,
      }),
    (err: unknown) =>
      err instanceof OrderWorkflowError &&
      err.code === 'VERIFICATION_FAILED' &&
      err.issues.some((i) => i.code === 'INSUFFICIENT_STOCK')
  );
  assert.equal(store.orders.size, 0);
});

// 4. Non-canonical stockStatus cannot grant availability and invalid/disallowed values fail closed
test('04. Stage 04O.10A: Non-canonical stockStatus cannot bypass inStock/stockQuantity and fails closed on invalid status', () => {
  const outStatusWithInStockTrue = makeBaseItem({
    id: 'item-status-out',
    inStock: true,
    stockStatus: 'out_of_stock',
  });
  assert.equal(isMenuItemAvailableForOrder(outStatusWithInStockTrue), false);
  assert.equal(validateMenuStock(outStatusWithInStockTrue).blockingCode, 'OUT_OF_STOCK');

  const bogusStatus = makeBaseItem({
    id: 'item-status-bogus',
    inStock: true,
    stockStatus: 'coming_soon',
  });
  assert.equal(isMenuItemAvailableForOrder(bogusStatus), false);
  assert.equal(validateMenuStock(bogusStatus).blockingCode, 'INVALID_STOCK');

  const positiveStatusCannotOverrideFalseInStock = makeBaseItem({
    id: 'item-status-in-vs-false',
    inStock: false,
    stockStatus: 'in_stock',
  });
  assert.equal(isMenuItemAvailableForOrder(positiveStatusCannotOverrideFalseInStock), false);
  assert.equal(
    validateMenuStock(positiveStatusCannotOverrideFalseInStock).blockingCode,
    'OUT_OF_STOCK'
  );

  const positiveStatusCannotOverrideZeroQty = makeBaseItem({
    id: 'item-status-in-vs-zero',
    inStock: true,
    stockQuantity: 0,
    stockStatus: 'available',
  });
  assert.equal(isMenuItemAvailableForOrder(positiveStatusCannotOverrideZeroQty), false);
});

// 5. Managed stock deducts atomically keeping stockQuantity and stockCount synchronized and flips inStock at 0; conflicting fields fail closed
test('05. Stage 04O.10A: Atomic deduction keeps stockQuantity & stockCount synchronized, flips inStock at 0, and rejects conflicts', async () => {
  const conflictItem = makeBaseItem({
    id: 'espresso-conflict',
    stockQuantity: 5,
    stockCount: 3,
    inStock: true,
  });
  assert.equal(isMenuItemAvailableForOrder(conflictItem), false);
  assert.equal(validateMenuStock(conflictItem).blockingCode, 'INVALID_STOCK');

  const store = new Stage04O10AMockStore();
  store.seedMenuItem(
    makeBaseItem({
      id: 'espresso-flat-white',
      stockQuantity: 4,
      stockCount: 4,
      inStock: true,
      outOfStock: false,
    })
  );
  store.seedRawRequest('req_stock_sync_1', {
    requestReference: 'REQ-04O10A-005A',
    customerUid: 'anon_005',
    customerName: 'Omar',
    customerContact: '0505550005',
    items: [{ itemId: 'espresso-flat-white', quantity: 4 }],
    status: 'pending_review',
  });

  const promo = await approveAndPromoteOrderRequest({
    store,
    requestId: 'req_stock_sync_1',
    actor: ADMIN_ACTOR,
  });
  assert.equal(promo.idempotentReplay, false);

  const updatedMenu = store.menu.get('espresso-flat-white')!;
  assert.equal(updatedMenu.stockQuantity, 0);
  assert.equal(updatedMenu.stockCount, 0);
  assert.equal(updatedMenu.inStock, false);
  assert.equal(updatedMenu.outOfStock, true);
  assert.equal(isMenuItemAvailableForOrder(updatedMenu), false);

  store.seedRawRequest('req_stock_sync_2', {
    requestReference: 'REQ-04O10A-005B',
    customerUid: 'anon_005b',
    customerName: 'Omar',
    customerContact: '0505550005',
    items: [{ itemId: 'espresso-flat-white', quantity: 1 }],
    status: 'pending_review',
  });
  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: 'req_stock_sync_2',
        actor: ADMIN_ACTOR,
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'VERIFICATION_FAILED'
  );
});

// 6. Unmanaged inventory succeeds without inventing a stock count
test('06. Stage 04O.10A: Unmanaged inventory succeeds without inventing stock counts', async () => {
  const store = new Stage04O10AMockStore();
  store.seedMenuItem(makeBaseItem({ id: 'v60-colombia-hot-cold', name: 'Colombia', category: 'V60', price: 12 }));
  store.seedRawRequest('req_unmanaged', {
    requestReference: 'REQ-04O10A-006',
    customerUid: 'anon_006',
    customerName: 'Reem',
    customerContact: '0506660006',
    items: [{ itemId: 'v60-colombia-hot-cold', quantity: 3 }],
    status: 'pending_review',
  });

  const promo = await approveAndPromoteOrderRequest({
    store,
    requestId: 'req_unmanaged',
    actor: ADMIN_ACTOR,
  });
  assert.equal(promo.order.totalBill, 36);
  const afterMenu = store.menu.get('v60-colombia-hot-cold')!;
  assert.equal(afterMenu.stockQuantity, undefined);
  assert.equal(afterMenu.stockCount, undefined);
  assert.equal(afterMenu.inStock, true);
});

// 7. Concurrent / repeated approval creates one /orders document, reuses deterministic PM-XXXXXX, deducts inventory once
test('07. Stage 04O.10A: Concurrent/repeated approval creates one /orders doc, reuses PM-XXXXXX, deducts once', async () => {
  const store = new Stage04O10AMockStore();
  store.seedMenuItem(makeBaseItem({ stockQuantity: 8 }));
  store.seedRawRequest('req_conc_10a', {
    requestReference: 'REQ-04O10A-007',
    customerUid: 'anon_007',
    customerName: 'Faisal',
    customerContact: '0507770007',
    items: [{ itemId: 'espresso-flat-white', quantity: 3 }],
    status: 'pending_review',
  });

  const [first, second] = await Promise.all([
    approveAndPromoteOrderRequest({ store, requestId: 'req_conc_10a', actor: ADMIN_ACTOR }),
    approveAndPromoteOrderRequest({ store, requestId: 'req_conc_10a', actor: ADMIN_ACTOR }),
  ]);

  assert.equal(store.orders.size, 1);
  assert.equal(store.orderNumbers.size, 1);
  assert.equal(first.order.id, second.order.id);
  assert.equal(first.order.orderNumber, second.order.orderNumber);
  assert.match(first.order.orderNumber, /^PM-\d{6}$/);
  assert.equal(Number(first.idempotentReplay) + Number(second.idempotentReplay), 1);
  assert.equal(store.menu.get('espresso-flat-white')?.stockQuantity, 5);
});

// 8. Explicit cotd-small & cotd-large authoring without invented prices or defaults
test('08. Stage 04O.10A: Explicit cotd-small and cotd-large authoring preserves ID, Coffee of the Day category, and explicit prices', () => {
  const existing = new Set<string>(['espresso-flat-white']);
  const unseeded = getUnseededRecognizedSkus(existing);
  assert.deepEqual(
    unseeded.map((s) => s.id),
    ['cotd-small', 'cotd-large']
  );
  assert.equal(unseeded.every((s) => s.seededByDefault === false), true);
  assert.equal(unseeded.every((s) => s.category === COFFEE_OF_THE_DAY_CATEGORY), true);

  const smallCreated = prepareMenuItemCreatePayload({
    customDocumentId: 'cotd-small',
    existingDocumentIds: existing,
    name: 'Coffee of the Day (Small)',
    nameAr: 'قهوة اليوم (صغير)',
    category: COFFEE_OF_THE_DAY_CATEGORY,
    price: 7.5,
    description: 'Single-origin Ethiopian batch brew served hot.',
    descriptionAr: 'قهوة مقطرة اليوم من إثيوبيا بحجم صغير.',
    inStock: true,
    stockQuantity: 15,
  });
  assert.equal(smallCreated.documentId, 'cotd-small');
  assert.equal(smallCreated.payload.category, 'Coffee of the Day');
  assert.equal(smallCreated.payload.price, 7.5);
  assert.equal(smallCreated.payload.stockQuantity, 15);

  existing.add('cotd-small');
  assert.deepEqual(
    getUnseededRecognizedSkus(existing).map((s) => s.id),
    ['cotd-large']
  );

  const largeCreated = prepareMenuItemCreatePayload({
    customDocumentId: 'cotd-large',
    existingDocumentIds: existing,
    name: 'Coffee of the Day (Large)',
    nameAr: 'قهوة اليوم (كبير)',
    category: COFFEE_OF_THE_DAY_CATEGORY,
    price: 11,
    description: 'Single-origin Ethiopian batch brew served in a large cup.',
    inStock: true,
    stockQuantity: 12,
  });
  assert.equal(largeCreated.documentId, 'cotd-large');
  assert.equal(largeCreated.payload.price, 11);
});

// 9. Duplicate SKU creation, wrong COTD category, missing COTD description, or stockQuantity: 0 + inStock: true rejected
test('09. Stage 04O.10A: Duplicate SKU overwrite is rejected, and invalid COTD metadata or zero+inStock fails cleanly', () => {
  assert.throws(
    () =>
      prepareMenuItemCreatePayload({
        customDocumentId: 'cotd-small',
        existingDocumentIds: new Set(['cotd-small']),
        name: 'Coffee of the Day (Small)',
        category: COFFEE_OF_THE_DAY_CATEGORY,
        price: 7,
        description: 'Daily brew',
        inStock: true,
      }),
    (err: unknown) =>
      err instanceof MenuCreateValidationError && err.code === 'DUPLICATE_DOCUMENT_ID'
  );

  assert.throws(
    () =>
      prepareMenuItemCreatePayload({
        customDocumentId: 'cotd-large',
        existingDocumentIds: new Set(),
        name: 'Coffee of the Day (Large)',
        category: 'Specialty',
        price: 9,
        description: 'Wrong category',
        inStock: true,
      }),
    (err: unknown) =>
      err instanceof MenuCreateValidationError && err.code === 'CATEGORY_MISMATCH'
  );

  assert.throws(
    () =>
      prepareMenuItemCreatePayload({
        customDocumentId: 'cotd-small',
        existingDocumentIds: new Set(),
        name: 'Coffee of the Day (Small)',
        category: COFFEE_OF_THE_DAY_CATEGORY,
        price: 9,
        description: '   ',
        inStock: true,
      }),
    (err: unknown) =>
      err instanceof MenuCreateValidationError && err.code === 'MISSING_AUTHORITATIVE_METADATA'
  );

  assert.throws(
    () =>
      prepareMenuItemCreatePayload({
        customDocumentId: 'custom/invalid id',
        existingDocumentIds: new Set(),
        name: 'Invalid ID',
        category: 'Espresso',
        price: 10,
        description: 'Desc',
        inStock: true,
      }),
    (err: unknown) =>
      err instanceof MenuCreateValidationError && err.code === 'INVALID_DOCUMENT_ID'
  );

  assert.throws(
    () =>
      prepareMenuItemCreatePayload({
        customDocumentId: 'cotd-small',
        existingDocumentIds: new Set(),
        name: 'Coffee of the Day (Small)',
        category: COFFEE_OF_THE_DAY_CATEGORY,
        price: 7,
        description: 'Daily brew',
        inStock: true,
        stockQuantity: 0,
      }),
    (err: unknown) =>
      err instanceof MenuCreateValidationError && err.code === 'INVALID_STOCK'
  );
});

// 10. selectedSizeId preserved end-to-end without inventing size surcharges
test('10. Stage 04O.10A: selectedSizeId preserved end-to-end without invented surcharges', async () => {
  const store = new Stage04O10AMockStore();
  store.seedMenuItem(
    makeBaseItem({
      id: 'cotd-large',
      name: 'Coffee of the Day (Large)',
      category: COFFEE_OF_THE_DAY_CATEGORY,
      price: 11,
    })
  );
  store.seedRawRequest('req_size_10a', {
    requestReference: 'REQ-04O10A-010',
    customerUid: 'anon_010',
    customerName: 'Noura',
    customerContact: '0500100010',
    items: [
      {
        itemId: 'cotd-large',
        quantity: 2,
        selectedSizeId: 'large',
      },
    ],
    status: 'pending_review',
  });

  const normalized = normalizeOrderRequest('req_size_10a', store.requests.get('req_size_10a')!);
  assert.equal(normalized.items[0].selectedSizeId, 'large');

  const verified = await verifyOrderRequest({
    store,
    requestId: 'req_size_10a',
    actor: ADMIN_ACTOR,
  });
  assert.equal(verified.request.verifiedItems?.[0].selectedSizeId, 'large');
  assert.equal(verified.verification.breakdown.totalSar, 22);

  const promo = await approveAndPromoteOrderRequest({
    store,
    requestId: 'req_size_10a',
    actor: ADMIN_ACTOR,
  });
  assert.equal(promo.order.items[0].selectedSizeId, 'large');
  assert.equal(promo.order.totalBill, 22);
});

// 11. milkOption + legacy-milk deduplicated; active productCustomizations enforced; disabled config isolates cleanly
test('11. Stage 04O.10A: milkOption + legacy-milk deduplicated without double charge, and active vs disabled productCustomizations behave strictly', async () => {
  const store = new Stage04O10AMockStore();
  store.coffeeOptions = {
    milkSelectionEnabled: true,
    coconutMilkExtraPrice: 3,
    hotColdSelectionEnabled: true,
  };
  store.seedMenuItem(makeBaseItem());
  // Explicitly seed productCustomizations with enabled: false -> must fall back to legacy milk
  store.seedCustomization({
    productId: 'espresso-flat-white',
    enabled: false,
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
  store.seedRawRequest('req_milk_dedup', {
    requestReference: 'REQ-04O10A-011A',
    customerUid: 'anon_011',
    customerName: 'Salman',
    customerContact: '0500110011',
    items: [
      {
        itemId: 'espresso-flat-white',
        quantity: 2,
        milkOption: 'coconut',
        selectedCustomizations: [{ groupId: 'legacy-milk', optionId: 'coconut' }],
      },
    ],
    status: 'pending_review',
  });

  const promoDisabled = await approveAndPromoteOrderRequest({
    store,
    requestId: 'req_milk_dedup',
    actor: ADMIN_ACTOR,
  });
  // (14 + 3) * 2 = 34 (not 40!)
  assert.equal(promoDisabled.order.totalBill, 34);
  assert.equal(promoDisabled.order.items[0].milkOption, 'coconut');
  assert.equal(promoDisabled.order.items[0].milkExtraPrice, 3);

  // Now enable productCustomizations with a size group (no milk group) -> legacy milkOption must NOT leak or bypass required group
  store.seedCustomization({
    productId: 'espresso-flat-white',
    enabled: true,
    schemaVersion: 1,
    allowSpecialInstructions: true,
    updatedBy: ADMIN_ACTOR.uid,
    groups: [
      {
        id: 'cup-size',
        name: 'Size',
        nameAr: 'الحجم',
        type: 'single',
        required: true,
        minSelections: 1,
        maxSelections: 1,
        displayOrder: 1,
        enabled: true,
        options: [
          {
            id: 'double',
            name: 'Double Shot',
            nameAr: 'دبل شوت',
            additionalPrice: 4,
            enabled: true,
            isDefault: true,
            displayOrder: 1,
          },
        ],
      },
    ],
  });

  const enabledCheck = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'espresso-flat-white',
          quantity: 1,
          milkOption: 'coconut',
          selectedCustomizations: [{ groupId: 'cup-size', optionId: 'double' }],
        },
      ],
    },
    {
      menuById: store.menu,
      customizationsByProductId: store.customizations,
      coffeeOptions: store.coffeeOptions,
    }
  );
  assert.equal(enabledCheck.ok, true);
  assert.equal(enabledCheck.breakdown.totalSar, 18); // 14 + 4 only
  assert.equal(enabledCheck.verifiedItems[0].milkOption, undefined);
});

// 12. specialInstructions (<= 160), orderNote (<= 220), and notes reconcile safely without silent customer truncation; oversized notes are preserved for inspection and blocked from promotion
test('12. Stage 04O.10A: Notes and specialInstructions preserve customer text without silent truncation and reject over-limit notes from promotion', async () => {
  const longSpecial = 'Extra foam and light ice please - '.repeat(6); // > 160
  const store = new Stage04O10AMockStore();
  store.seedMenuItem(makeBaseItem());

  // mergeCustomerOrderNotes preserves over-limit customer text without silently chopping
  const customerText = 'Customer allergies: please keep cup sealed and warm, ' + 'detail '.repeat(30);
  const normalizedNote = mergeCustomerOrderNotes(customerText, 'Doorbell broken');
  assert.equal(normalizedNote.truncated, false);
  assert.ok(normalizedNote.notes!.includes('Doorbell broken'));
  assert.ok(normalizedNote.notes!.length > VALIDATION_LIMITS.orderRequest.notesMaxLength);

  // composePromotedOrderNotes preserves customer text (<= 220) and omits/trims Admin suffix first
  const customer180 = 'Leave cup on counter and include stirrers ' + 'x'.repeat(138);
  const composed = composePromotedOrderNotes({
    pickupWindow: '18:30',
    customerNotes: customer180,
    adminNote: 'Barista verified packaging and extra sleeve requested at pickup',
  });
  assert.equal(composed.truncated, true);
  assert.equal(composed.adminNoteTruncatedOrOmitted, true);
  assert.ok(composed.notes!.length <= VALIDATION_LIMITS.order.notesMaxLength);
  assert.ok(composed.notes!.includes(customer180));

  // Historical over-limit request (> 220 order note / > 160 specialInstructions) is preserved intact for inspection
  // and BLOCKED from unsafe promotion rather than silently truncated
  store.seedRawRequest('req_long_notes', {
    requestReference: 'REQ-04O10A-012',
    customerUid: 'anon_012',
    customerName: 'Amal',
    customerContact: '0500120012',
    pickupWindow: '19:00',
    notes: 'Allergy warning: no nuts anywhere near the pastry bag. '.repeat(5),
    orderNote: 'Call upon arrival',
    items: [
      {
        itemId: 'espresso-flat-white',
        quantity: 1,
        specialInstructions: longSpecial,
      },
    ],
    status: 'pending_review',
  });

  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: 'req_long_notes',
        actor: ADMIN_ACTOR,
        note: 'Counter pickup lane A',
      }),
    (err: unknown) =>
      err instanceof OrderWorkflowError &&
      err.issues.some((i) => i.code === 'ORDER_NOTES_TOO_LONG') &&
      err.issues.some((i) => i.code === 'SPECIAL_INSTRUCTIONS_TOO_LONG')
  );

  // Valid within-contract notes (<= 220 order note, <= 160 specialInstructions) promote cleanly intact
  const okSpecial = 'Less ice, extra hot cup sleeve please';
  store.seedRawRequest('req_ok_notes', {
    requestReference: 'REQ-04O10A-012B',
    customerUid: 'anon_012b',
    customerName: 'Nora',
    customerContact: '0500120013',
    pickupWindow: '19:15',
    orderNote: 'Call upon arrival',
    items: [
      {
        itemId: 'espresso-flat-white',
        quantity: 1,
        specialInstructions: okSpecial,
      },
    ],
    status: 'pending_review',
  });
  const promo = await approveAndPromoteOrderRequest({
    store,
    requestId: 'req_ok_notes',
    actor: ADMIN_ACTOR,
    note: 'Extra wooden stirrers',
  });
  assert.ok((promo.order.notes || '').includes('Call upon arrival'));
  assert.ok((promo.order.notes || '').length <= VALIDATION_LIMITS.order.notesMaxLength);
  assert.equal(promo.order.items[0].specialInstructions, okSpecial);
});

// 13. Candidate Rules static & simulated CEL checks (all items [0..19] & all customizations [0..7], anonymous boundary, stock int/conflict, legacy untouched)
test('13. Stage 04O.10A [STATIC/CEL-SIM]: Candidate rules enforce all-item & all-customization bounds, strict stock types, anonymous boundaries, and leave legacy firestore.rules untouched', () => {
  const candidateRules = readCandidateRules();
  const legacyRules = readLegacyRules();

  // Legacy firestore.rules must remain untouched
  assert.equal(legacyRules.includes('areValidOrderRequestItems'), false);
  assert.equal(legacyRules.includes('areValidOrderLineItems'), false);
  assert.equal(legacyRules.includes('stockStatus'), false);

  // Anonymous customer create + owner read, Admin-only write, no anonymous admin
  assert.ok(
    candidateRules.includes(
      "request.auth.token.firebase.sign_in_provider != 'anonymous'"
    )
  );
  assert.ok(
    candidateRules.includes(
      'allow create: if isValidId(requestId) && isSignedIn() && isValidOrderRequestCreate(incoming(), requestId);'
    )
  );
  assert.ok(
    candidateRules.includes(
      "allow get: if isValidId(requestId)
        ? (isSignedIn() ? (isAdmin() ? true : (resource == null ? false : ('customerUid' in existing() ? existing().customerUid == request.auth.uid : false))) : false)\n        isAdmin() || (resource != null && 'customerUid' in existing() && existing().customerUid == request.auth.uid)"
    )
  );
  assert.ok(
    candidateRules.includes(
      'allow create: if resource == null
        ? (isValidId(orderId) ? (isAdmin() ? isValidPromotedOrderCreate(orderId, incoming()) : false) : false)
        : false;'
    )
  );
  assert.ok(
    candidateRules.includes(
      "allow get: if isValidId(productId)
        ? (isAdmin() ? true : (resource == null ? true : ('enabled' in existing() ? existing().enabled == true : false)))
        : false;"
    )
  );

  // Strict stock invariants in isValidMenuItem
  assert.ok(candidateRules.includes('data.stockQuantity is int'));
  assert.ok(candidateRules.includes('data.stockCount is int'));
  assert.ok(
    candidateRules.includes(
      "(!('stockQuantity' in data) || !('stockCount' in data) || data.stockQuantity == data.stockCount)"
    )
  );
  assert.ok(
    candidateRules.includes(
      "(!('stockQuantity' in data) || data.stockQuantity > 0 || data.inStock == false)"
    )
  );

  // Verify unrolled [0..4] item & [0..7] customization helpers exist and >5 helpers were removed (Stage 04O.30 passes allowedKeys/verItems once for CEL budget)
  for (let i = 0; i < 5; i += 1) {
    assert.ok(candidateRules.includes(`isValidOrderRequestItem(items[${i}], allowedKeys)`));
    assert.ok(candidateRules.includes(`isValidVerifiedOrderItem(items[${i}], allowedKeys)`));
    assert.ok(candidateRules.includes(`isValidOrderLineItem(items[${i}], verItems[${i}], allowedKeys)`));
  }
  assert.equal(candidateRules.includes('areValidVerifiedOrderItems5_9'), false);
  assert.equal(candidateRules.includes('areValidOrderLineItems5_9'), false);
  for (let j = 0; j < 8; j += 1) {
    assert.ok(candidateRules.includes(`isValidSelectedCustomization(sels[${j}])`));
  }
  assert.ok(candidateRules.includes('areValidOrderRequestItems(data.items)'));
  assert.ok(candidateRules.includes('areValidOrderLineItems(data.items, reqAfterData.verifiedItems)'));
  assert.equal(candidateRules.includes('isValidOrderLineItem(data.items[0])\n'), false);

  const reqItemBlock =
    candidateRules.match(/function isValidOrderRequestItem\(item, allowedKeys\) \{[\s\S]*?\n    \}/)?.[0] || '';
  assert.ok(reqItemBlock.includes('item.keys().hasOnly(allowedKeys)'));
  assert.ok(reqItemBlock.includes("item.get('specialInstructions', '') is string"));
  assert.ok(reqItemBlock.includes("item.get('specialInstructions', '').size() <= 160"));

  // Simulate the exact candidate CEL predicates for OrderRequest items + selectedCustomizations
  const ALLOWED_ITEM_KEYS = new Set([
    'itemId', 'productId', 'name', 'nameAr', 'quantity', 'selectedSizeId',
    'milkOption', 'temperature', 'selectedCustomizations', 'selectedByGroup',
    'specialInstructions', 'submittedUnitPrice', 'submittedLineTotal', 'price',
  ]);
  const simValidCustomization = (sel: Record<string, unknown>) =>
    typeof sel.groupId === 'string' &&
    sel.groupId.length >= 1 &&
    sel.groupId.length <= 60 &&
    typeof sel.optionId === 'string' &&
    sel.optionId.length >= 1 &&
    sel.optionId.length <= 60;

  const simValidRequestItem = (item: Record<string, unknown>) => {
    if (!Object.keys(item).every((k) => ALLOWED_ITEM_KEYS.has(k))) return false;
    const hasId =
      (typeof item.itemId === 'string' && item.itemId.length >= 1 && item.itemId.length <= 128) ||
      (typeof item.productId === 'string' && item.productId.length >= 1 && item.productId.length <= 128);
    const validQty =
      typeof item.quantity === 'number' &&
      Number.isInteger(item.quantity) &&
      item.quantity >= 1 &&
      item.quantity <= 50;
    const validInstr =
      item.specialInstructions === undefined ||
      (typeof item.specialInstructions === 'string' && item.specialInstructions.length <= 160);
    const sels = item.selectedCustomizations;
    const validSels =
      sels === undefined ||
      (Array.isArray(sels) &&
        sels.length <= 8 &&
        sels.every((s) => Boolean(s && typeof s === 'object' && simValidCustomization(s as Record<string, unknown>))));
    return hasId && validQty && validInstr && validSels;
  };

  const simAreValidRequestItems = (items: unknown[]) =>
    Array.isArray(items) &&
    items.length >= 1 &&
    items.length <= 5 &&
    items.every((it) => Boolean(it && typeof it === 'object' && simValidRequestItem(it as Record<string, unknown>)));

  // Second item invalid (quantity: 0 or malformed second customization) must fail
  assert.equal(
    simAreValidRequestItems([
      { itemId: 'espresso-flat-white', quantity: 1 },
      { itemId: 'cotd-small', quantity: 0 },
    ]),
    false
  );
  assert.equal(
    simAreValidRequestItems([
      { itemId: 'espresso-flat-white', quantity: 1 },
      {
        itemId: 'cotd-small',
        quantity: 1,
        selectedCustomizations: [
          { groupId: 'size', optionId: 'small' },
          { groupId: '', optionId: 'bad' },
        ],
      },
    ]),
    false
  );
  // Disallowed nested item key fails closed
  assert.equal(
    simAreValidRequestItems([{ itemId: 'cotd-small', quantity: 1, injectedField: true }]),
    false
  );
  // Over 5 items fails closed
  assert.equal(
    simAreValidRequestItems(
      Array.from({ length: 6 }, () => ({ itemId: 'cotd-small', quantity: 1 }))
    ),
    false
  );
  // 5 valid items pass
  assert.equal(
    simAreValidRequestItems(
      Array.from({ length: 5 }, () => ({ itemId: 'cotd-small', quantity: 1 }))
    ),
    true
  );
});

// 14. Tampered client totals & line prices ignored cleanly by Admin authoritative pricing
test('14. Stage 04O.10A: Tampered client totals and submitted line prices are overridden by Admin catalog prices', async () => {
  const store = new Stage04O10AMockStore();
  store.coffeeOptions = {
    milkSelectionEnabled: true,
    coconutMilkExtraPrice: 3,
    hotColdSelectionEnabled: true,
  };
  store.seedMenuItem(makeBaseItem({ id: 'espresso-flat-white', price: 14, stockQuantity: 10 }));
  store.seedMenuItem(
    makeBaseItem({
      id: 'cotd-small',
      name: 'Coffee of the Day (Small)',
      category: COFFEE_OF_THE_DAY_CATEGORY,
      price: 7,
      stockQuantity: 10,
    })
  );
  store.seedRawRequest('req_tampered_10a', {
    requestReference: 'REQ-04O10A-014',
    customerUid: 'anon_014',
    customerName: 'PriceTamper',
    customerContact: '0500140014',
    clientEstimatedTotal: 1.5,
    items: [
      {
        itemId: 'espresso-flat-white',
        quantity: 2,
        milkOption: 'coconut',
        submittedUnitPrice: 0.5,
        submittedLineTotal: 1.0,
      },
      {
        itemId: 'cotd-small',
        quantity: 1,
        submittedUnitPrice: 0.5,
        submittedLineTotal: 0.5,
      },
    ],
    status: 'pending_review',
  });

  const promo = await approveAndPromoteOrderRequest({
    store,
    requestId: 'req_tampered_10a',
    actor: ADMIN_ACTOR,
  });

  // Authoritative: (14 + 3) * 2 + 7 * 1 = 41 SAR
  assert.equal(promo.order.totalBill, 41);
  assert.equal(promo.request.verifiedTotalSar, 41);
  assert.equal(promo.verification?.breakdown.clientPriceMismatch, true);
  assert.equal(promo.verification?.verifiedItems[0].priceAdjustedFromSubmitted, true);
  assert.equal(promo.verification?.verifiedItems[1].priceAdjustedFromSubmitted, true);
});
