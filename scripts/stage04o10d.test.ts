import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  CANONICAL_STOCK_STATUS_IN_STOCK,
  CANONICAL_STOCK_STATUS_OUT_OF_STOCK,
  MenuStockSyncError,
  buildAdminStockSyncPatch,
  isMenuItemAvailableForOrder,
  validateMenuStock,
  verifyAndPriceOrderRequest,
} from '../src/lib/authoritativePricing';
import {
  OrderRequestStore,
  OrderRequestTransactionContext,
  OrderWorkflowError,
  approveAndPromoteOrderRequest,
  normalizeOrderRequest,
} from '../src/lib/orderRequests';
import {
  CategoryItem,
  CoffeeOptionsSettings,
  DEFAULT_COFFEE_OPTIONS,
  MenuItem,
  Order,
  OrderRequestAuditEntry,
  PricingConfigSettings,
  ProductCustomization,
  VALIDATION_LIMITS,
} from '../src/types';

class Stage04O10DMockStore implements OrderRequestStore {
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
        serverTimestamp: () => 'SERVER_TIMESTAMP',
        nowIso: () => '2026-12-12T00:25:00.000Z',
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

function makeItem(overrides: Partial<MenuItem> = {}): MenuItem {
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

function readBlueprint(): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'firebase-blueprint.json'), 'utf8')
  ) as Record<string, unknown>;
}

// 1-5: Quantity limits (1 accepted, 50 accepted, 51 rejected, 99 rejected, fractional rejected)
test('01. Stage 04O.10D: Quantity 1 & 50 accepted; 51, 99, and fractional quantities rejected', () => {
  const menuById = new Map([['espresso-flat-white', makeItem()]]);

  const qty1 = verifyAndPriceOrderRequest(
    { items: [{ itemId: 'espresso-flat-white', quantity: 1 }] },
    { menuById }
  );
  assert.equal(qty1.ok, true);
  assert.equal(qty1.breakdown.totalSar, 14);

  const qty50 = verifyAndPriceOrderRequest(
    { items: [{ itemId: 'espresso-flat-white', quantity: 50 }] },
    { menuById }
  );
  assert.equal(qty50.ok, true);
  assert.equal(qty50.breakdown.totalSar, 700);

  for (const invalidQty of [51, 99, 1.5, 0, -1]) {
    const res = verifyAndPriceOrderRequest(
      { items: [{ itemId: 'espresso-flat-white', quantity: invalidQty }] },
      { menuById }
    );
    assert.equal(res.ok, false, `Expected quantity=${invalidQty} to be rejected`);
    assert.ok(res.blockingIssues.some((i) => i.code === 'INVALID_QUANTITY'));
  }
});

// 6-8: Explicit null stock rejected, omitted stock remains unmanaged, conflicting stockQuantity/stockCount rejected
test('02. Stage 04O.10D: Explicit null stock fails closed, omitted stock stays unmanaged, conflicting dual fields rejected', () => {
  const explicitNullQty = makeItem({
    id: 'null-qty',
    stockQuantity: null as unknown as number,
  });
  const explicitNullCount = makeItem({
    id: 'null-count',
    stockCount: null as unknown as number,
  });

  for (const nullItem of [explicitNullQty, explicitNullCount]) {
    assert.equal(isMenuItemAvailableForOrder(nullItem), false);
    const check = validateMenuStock(nullItem);
    assert.equal(check.available, false);
    assert.equal(check.blockingCode, 'INVALID_STOCK');
  }

  assert.throws(
    () =>
      buildAdminStockSyncPatch({
        existingItem: makeItem(),
        nextStockQuantity: null,
        authorizedInStock: true,
      }),
    (err: unknown) => err instanceof MenuStockSyncError && err.code === 'INVALID_STOCK'
  );

  // Omitted stock remains unmanaged
  const unmanaged = makeItem({ id: 'unmanaged' });
  assert.equal(isMenuItemAvailableForOrder(unmanaged), true);
  assert.equal(validateMenuStock(unmanaged).managedStock, null);

  // Conflicting dual stock fields fail closed
  const conflict = makeItem({ id: 'conflict', stockQuantity: 10, stockCount: 9 });
  assert.equal(isMenuItemAvailableForOrder(conflict), false);
  assert.equal(validateMenuStock(conflict).blockingCode, 'INVALID_STOCK');
});

// 9. Stock deduction to zero synchronizes stockStatus and availability flags
test('03. Stage 04O.10D: Stock deduction to zero synchronizes stockStatus=out_of_stock and all availability flags', async () => {
  const store = new Stage04O10DMockStore();
  store.seedMenuItem(
    makeItem({
      id: 'espresso-flat-white',
      stockQuantity: 3,
      stockCount: 3,
      inStock: true,
      outOfStock: false,
      isAvailable: true,
      available: true,
      stockStatus: CANONICAL_STOCK_STATUS_IN_STOCK,
    })
  );
  store.seedRawRequest('req_zero_sync_10d', {
    requestReference: 'REQ-261212-1001',
    customerUid: 'anon_10d_1',
    customerName: 'Hana',
    customerContact: '0501112233',
    orderType: 'pickup',
    currency: 'SAR',
    requestSource: 'customer-app-spark',
    items: [{ itemId: 'espresso-flat-white', quantity: 3 }],
    status: 'pending_review',
  });

  const promo = await approveAndPromoteOrderRequest({
    store,
    requestId: 'req_zero_sync_10d',
    actor: ADMIN_ACTOR,
  });
  assert.equal(promo.idempotentReplay, false);

  const after = store.menu.get('espresso-flat-white')!;
  assert.equal(after.stockQuantity, 0);
  assert.equal(after.stockCount, 0);
  assert.equal(after.inStock, false);
  assert.equal(after.outOfStock, true);
  assert.equal(after.isAvailable, false);
  assert.equal(after.available, false);
  assert.equal(after.stockStatus, CANONICAL_STOCK_STATUS_OUT_OF_STOCK);
  assert.notEqual(after.stockStatus, CANONICAL_STOCK_STATUS_IN_STOCK);
  assert.equal(isMenuItemAvailableForOrder(after), false);

  // Follow-up order must now fail closed
  store.seedRawRequest('req_zero_sync_10d_next', {
    requestReference: 'REQ-261212-1002',
    customerUid: 'anon_10d_1',
    customerName: 'Hana',
    customerContact: '0501112233',
    orderType: 'pickup',
    currency: 'SAR',
    requestSource: 'customer-app-spark',
    items: [{ itemId: 'espresso-flat-white', quantity: 1 }],
    status: 'pending_review',
  });
  await assert.rejects(
    () =>
      approveAndPromoteOrderRequest({
        store,
        requestId: 'req_zero_sync_10d_next',
        actor: ADMIN_ACTOR,
      }),
    (err: unknown) => err instanceof OrderWorkflowError && err.code === 'VERIFICATION_FAILED'
  );
});

// 10-12: Replenishment synchronization, manual-disabled preservation, and unmanaged stock preservation
test('04. Stage 04O.10D: Replenishment syncs fields when authorized, preserves manual disable when unauthorized, and keeps unmanaged items unmanaged', () => {
  const zeroedExisting = makeItem({
    stockQuantity: 0,
    stockCount: 0,
    inStock: false,
    outOfStock: true,
    isAvailable: false,
    available: false,
    stockStatus: CANONICAL_STOCK_STATUS_OUT_OF_STOCK,
  });

  // Case 10: Admin replenishes to 15 AND explicitly authorizes availability
  const replenished = buildAdminStockSyncPatch({
    existingItem: zeroedExisting as unknown as Record<string, unknown>,
    nextStockQuantity: 15,
    authorizedInStock: true,
    updatedAt: 'TS',
  });
  assert.equal(replenished.effectiveInStock, true);
  assert.equal(replenished.patch.stockQuantity, 15);
  assert.equal(replenished.patch.stockCount, 15);
  assert.equal(replenished.patch.inStock, true);
  assert.equal(replenished.patch.outOfStock, false);
  assert.equal(replenished.patch.isAvailable, true);
  assert.equal(replenished.patch.available, true);
  assert.equal(replenished.patch.stockStatus, CANONICAL_STOCK_STATUS_IN_STOCK);

  // Case 11: Admin replenishes manually disabled product to 15 WITHOUT authorizing inStock=true
  const replenishedStillDisabled = buildAdminStockSyncPatch({
    existingItem: zeroedExisting as unknown as Record<string, unknown>,
    nextStockQuantity: 15,
    authorizedInStock: false,
    updatedAt: 'TS',
  });
  assert.equal(replenishedStillDisabled.effectiveInStock, false);
  assert.equal(replenishedStillDisabled.patch.stockQuantity, 15);
  assert.equal(replenishedStillDisabled.patch.stockCount, 15);
  assert.equal(replenishedStillDisabled.patch.inStock, false);
  assert.equal(replenishedStillDisabled.patch.outOfStock, true);
  assert.equal(replenishedStillDisabled.patch.isAvailable, false);
  assert.equal(replenishedStillDisabled.patch.available, false);
  assert.equal(
    replenishedStillDisabled.patch.stockStatus,
    CANONICAL_STOCK_STATUS_OUT_OF_STOCK
  );

  // Case 12a: Unmanaged item stays unmanaged (does NOT invent stockQuantity, stockCount, or stockStatus)
  const unmanagedExisting = makeItem({ inStock: true });
  const unmanagedToggleOff = buildAdminStockSyncPatch({
    existingItem: unmanagedExisting as unknown as Record<string, unknown>,
    nextStockQuantity: undefined,
    authorizedInStock: false,
  });
  assert.equal('stockQuantity' in unmanagedToggleOff.patch, false);
  assert.equal('stockCount' in unmanagedToggleOff.patch, false);
  assert.equal('stockStatus' in unmanagedToggleOff.patch, false);
  assert.equal(unmanagedToggleOff.patch.inStock, false);

  // Case 12b: Clearing managed stock back to unmanaged flags cleared fields cleanly without creating stockStatus
  const clearedToUnmanaged = buildAdminStockSyncPatch({
    existingItem: { ...makeItem(), stockQuantity: 5, stockCount: 5 },
    nextStockQuantity: undefined,
    authorizedInStock: true,
    deleteSentinel: 'DELETE_FIELD',
  });
  assert.deepEqual(clearedToUnmanaged.clearedFields, ['stockQuantity', 'stockCount']);
  assert.equal(clearedToUnmanaged.patch.stockQuantity, 'DELETE_FIELD');
  assert.equal(clearedToUnmanaged.patch.stockCount, 'DELETE_FIELD');
  assert.equal('stockStatus' in clearedToUnmanaged.patch, false);
});

// 13. Candidate Rules and TypeScript limits agree (quantity 1..50, maxItems 5, maxCustomizations 8)
test('05. Stage 04O.10D [STATIC]: Candidate Rules and TypeScript contract enforce quantity 1..50, 5 items, and 8 customizations', () => {
  const rules = readCandidateRules();

  assert.equal(VALIDATION_LIMITS.orderRequest.maxQuantityPerItem, 50);
  assert.equal(VALIDATION_LIMITS.orderRequest.maxItems, 5);
  assert.equal(VALIDATION_LIMITS.orderRequest.maxSelectedCustomizationsPerItem, 8);
  assert.equal(VALIDATION_LIMITS.orderRequest.notesMaxLength, 220);
  assert.equal(VALIDATION_LIMITS.orderRequest.specialInstructionsMaxLength, 160);
  assert.equal(VALIDATION_LIMITS.order.maxItems, 5);
  assert.equal(VALIDATION_LIMITS.order.notesMaxLength, 220);
  assert.equal(VALIDATION_LIMITS.order.maxSelectedCustomizationsPerItem, 8);
  assert.equal(VALIDATION_LIMITS.menuItem.stockQuantityMax, 100000);

  // Rules static parity assertions
  assert.ok(rules.includes('item.quantity is int && item.quantity >= 1 && item.quantity <= 50'));
  assert.equal(rules.includes('item.quantity <= 99'), false);
  assert.ok(rules.includes('sz >= 1 && sz <= 5'));
  assert.equal(rules.includes('items.size() <= 20'), false);
  assert.ok(rules.includes('function areValidSelectedCustomizations(sels)'));
  assert.ok(rules.includes('sz >= 0 && sz <= 8'));
  assert.ok(rules.includes("'in_stock', 'instock', 'available', 'out_of_stock'"));
});

// 14. Blueprint required/optional fields and documented semantics match actual source contract
test('06. Stage 04O.10D: firebase-blueprint.json aligns with Candidate Rules and TypeScript schema', () => {
  const blueprint = readBlueprint() as {
    entities: {
      MenuItem: {
        properties: Record<string, Record<string, unknown>>;
      };
      Order: {
        properties: Record<string, Record<string, unknown>>;
      };
      OrderRequest: {
        properties: Record<string, Record<string, unknown>>;
        required: string[];
      };
    };
  };

  const menuProps = blueprint.entities.MenuItem.properties;
  assert.equal(menuProps.stockQuantity.type, 'integer');
  assert.equal(menuProps.stockQuantity.minimum, 0);
  assert.equal(menuProps.stockQuantity.maximum, 100000);
  assert.equal(menuProps.stockCount.type, 'integer');
  assert.equal(menuProps.stockCount.minimum, 0);
  assert.equal(menuProps.stockCount.maximum, 100000);

  const reqEntity = blueprint.entities.OrderRequest;
  // Required fields match isValidOrderRequestCreate hasAll exact set
  assert.deepEqual(reqEntity.required, [
    'requestId',
    'requestReference',
    'customerUid',
    'customerName',
    'customerContact',
    'orderType',
    'currency',
    'items',
    'status',
    'requestSource',
    'createdAt',
    'updatedAt',
  ]);
  // pickupType & reviewStatus are optional (not in required)
  assert.equal(reqEntity.required.includes('pickupType'), false);
  assert.equal(reqEntity.required.includes('reviewStatus'), false);
  assert.equal('pickupType' in reqEntity.properties, true);
  assert.equal('reviewStatus' in reqEntity.properties, true);
  assert.equal('idempotencyKey' in reqEntity.properties, false);
  assert.equal(reqEntity.properties.items.minItems, 1);
  assert.equal(reqEntity.properties.items.maxItems, 5);
  assert.equal(reqEntity.properties.notes.maxLength, 220);
  assert.equal(reqEntity.properties.orderNote.maxLength, 220);
  assert.equal(reqEntity.properties.notesTruncated.type, 'boolean');

  const orderProps = blueprint.entities.Order.properties;
  assert.equal(orderProps.items.minItems, 1);
  assert.equal(orderProps.items.maxItems, 5);
  assert.equal(orderProps.notes.maxLength, 220);
  assert.equal(orderProps.notesTruncated.type, 'boolean');
  assert.equal('sourceRequestId' in orderProps, true);
  assert.equal('idempotencyKey' in orderProps, true);
});

// 15. Existing idempotency and single atomic deduction continue passing alongside stockStatus sync
test('07. Stage 04O.10D: Concurrent promotion idempotency deducts stock and syncs stockStatus once only', async () => {
  const store = new Stage04O10DMockStore();
  store.seedMenuItem(
    makeItem({
      stockQuantity: 2,
      stockCount: 2,
      inStock: true,
      outOfStock: false,
      stockStatus: CANONICAL_STOCK_STATUS_IN_STOCK,
    })
  );
  store.seedRawRequest('req_conc_sync_10d', {
    requestReference: 'REQ-261212-1003',
    customerUid: 'anon_10d_2',
    customerName: 'Ziyad',
    customerContact: '0502223344',
    orderType: 'pickup',
    currency: 'SAR',
    requestSource: 'customer-app-spark',
    items: [{ itemId: 'espresso-flat-white', quantity: 2 }],
    status: 'pending_review',
  });

  const [first, second] = await Promise.all([
    approveAndPromoteOrderRequest({
      store,
      requestId: 'req_conc_sync_10d',
      actor: ADMIN_ACTOR,
    }),
    approveAndPromoteOrderRequest({
      store,
      requestId: 'req_conc_sync_10d',
      actor: ADMIN_ACTOR,
    }),
  ]);

  assert.equal(store.orders.size, 1);
  assert.equal(first.order.id, second.order.id);
  assert.equal(first.order.orderNumber, second.order.orderNumber);
  assert.equal(Number(first.idempotentReplay) + Number(second.idempotentReplay), 1);

  const after = store.menu.get('espresso-flat-white')!;
  assert.equal(after.stockQuantity, 0);
  assert.equal(after.stockCount, 0);
  assert.equal(after.inStock, false);
  assert.equal(after.outOfStock, true);
  assert.equal(after.stockStatus, CANONICAL_STOCK_STATUS_OUT_OF_STOCK);
});
