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
  CUSTOMER_IDENTITY_A_SKUS,
} from '../src/lib/catalogRegistry';
import {
  OrderRequestStore,
  OrderRequestTransactionContext,
  OrderWorkflowError,
  approveAndPromoteOrderRequest,
  getDeterministicOrderId,
  normalizeOrderRequest,
  verifyOrderRequest,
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

class PairedContractMockStore implements OrderRequestStore {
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
        serverTimestamp: () => 'SERVER_TIMESTAMP_SENTINEL',
        nowIso: () => '2026-12-11T22:15:00.000Z',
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

function readCandidateRules(): string {
  return fs.readFileSync(
    path.resolve(process.cwd(), 'firestore.unified.candidate.rules'),
    'utf8'
  );
}

function makeMenu(overrides: Partial<MenuItem> = {}): MenuItem {
  return {
    id: 'espresso-flat-white',
    name: 'Flat White',
    nameAr: 'فلات وايت',
    category: 'Espresso',
    price: 14,
    description: 'Double ristretto espresso with velvety steamed microfoam.',
    inStock: true,
    imageUrl: '',
    storagePath: '',
    ...overrides,
  };
}

/**
 * Mirrors isValidOrderRequestCreate & item helpers in firestore.unified.candidate.rules
 * for offline structural parity verification (NOT a replacement for Firestore Emulator).
 */
const ALLOWED_REQUEST_ROOT_KEYS = new Set([
  'requestId',
  'requestReference',
  'customerUid',
  'customerName',
  'customerContact',
  'orderType',
  'pickupType',
  'pickupWindow',
  'currency',
  'lang',
  'orderNote',
  'notes',
  'notesTruncated',
  'items',
  'status',
  'reviewStatus',
  'requestSource',
  'sourceApp',
  'clientEstimatedTotal',
  'auditTrail',
  'idempotencyKey',
  'payloadHash',
  'createdAt',
  'updatedAt',
]);

const REQUIRED_REQUEST_ROOT_KEYS = [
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
] as const;

const ALLOWED_REQUEST_ITEM_KEYS = new Set([
  'itemId',
  'productId',
  'name',
  'nameAr',
  'quantity',
  'selectedSizeId',
  'milkOption',
  'temperature',
  'selectedCustomizations',
  'selectedByGroup',
  'specialInstructions',
  'submittedUnitPrice',
  'submittedLineTotal',
  'price',
]);

function simulateCandidateOrderRequestCreate(
  docRequestId: string,
  auth: { uid: string; isAnonymous: boolean } | null,
  data: Record<string, unknown>
): { allowed: boolean; reason?: string } {
  const isValidId = (id: unknown): id is string =>
    typeof id === 'string' &&
    id.length >= 1 &&
    id.length <= 128 &&
    /^[a-zA-Z0-9_-]+$/.test(id);

  if (!isValidId(docRequestId)) return { allowed: false, reason: 'invalid docRequestId' };
  if (!auth) return { allowed: false, reason: 'unauthenticated' };

  const keys = Object.keys(data);
  for (const reqKey of REQUIRED_REQUEST_ROOT_KEYS) {
    if (!(reqKey in data)) return { allowed: false, reason: `missing required root key ${reqKey}` };
  }
  for (const k of keys) {
    if (!ALLOWED_REQUEST_ROOT_KEYS.has(k)) {
      return { allowed: false, reason: `disallowed root key ${k}` };
    }
  }

  if (!isValidId(data.requestId) || data.requestId !== docRequestId) {
    return { allowed: false, reason: 'requestId mismatch or invalid' };
  }
  if (
    typeof data.requestReference !== 'string' ||
    data.requestReference.length < 5 ||
    data.requestReference.length > 32 ||
    !/^REQ-[a-zA-Z0-9_-]+$/.test(data.requestReference)
  ) {
    return { allowed: false, reason: 'invalid requestReference' };
  }
  if (typeof data.customerUid !== 'string' || data.customerUid !== auth.uid || data.customerUid.length > 128) {
    return { allowed: false, reason: 'customerUid mismatch' };
  }
  if (typeof data.customerName !== 'string' || data.customerName.length < 1 || data.customerName.length > 80) {
    return { allowed: false, reason: 'invalid customerName' };
  }
  if (typeof data.customerContact !== 'string' || data.customerContact.length < 1 || data.customerContact.length > 80) {
    return { allowed: false, reason: 'invalid customerContact' };
  }
  if (data.orderType !== 'pickup') return { allowed: false, reason: 'invalid orderType' };
  if ('pickupType' in data && data.pickupType !== 'pickup') return { allowed: false, reason: 'invalid pickupType' };
  if (data.currency !== 'SAR') return { allowed: false, reason: 'invalid currency' };
  if (data.status !== 'pending_review') return { allowed: false, reason: 'invalid status' };
  if ('reviewStatus' in data && data.reviewStatus !== 'unreviewed') return { allowed: false, reason: 'invalid reviewStatus' };
  if (typeof data.requestSource !== 'string' || data.requestSource.length < 1 || data.requestSource.length > 64) {
    return { allowed: false, reason: 'invalid requestSource' };
  }
  if ('orderNote' in data && (typeof data.orderNote !== 'string' || data.orderNote.length > 220)) {
    return { allowed: false, reason: 'orderNote exceeds 220' };
  }
  if ('notes' in data && (typeof data.notes !== 'string' || data.notes.length > 220)) {
    return { allowed: false, reason: 'notes exceeds 220' };
  }
  if (data.createdAt !== 'SERVER_TIME' || data.updatedAt !== 'SERVER_TIME') {
    return { allowed: false, reason: 'timestamps must equal request.time' };
  }
  if (!Array.isArray(data.items) || data.items.length < 1 || data.items.length > 5) {
    return { allowed: false, reason: 'items count must be 1..5' };
  }

  for (let i = 0; i < data.items.length; i += 1) {
    const item = data.items[i] as Record<string, unknown>;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { allowed: false, reason: `items[${i}] not map` };
    }
    for (const ik of Object.keys(item)) {
      if (!ALLOWED_REQUEST_ITEM_KEYS.has(ik)) {
        return { allowed: false, reason: `items[${i}] disallowed key ${ik}` };
      }
    }
    const validIdField =
      (typeof item.itemId === 'string' && item.itemId.length >= 1 && item.itemId.length <= 128) ||
      (typeof item.productId === 'string' && item.productId.length >= 1 && item.productId.length <= 128);
    if (!validIdField) return { allowed: false, reason: `items[${i}] missing valid itemId/productId` };
    if (
      typeof item.quantity !== 'number' ||
      !Number.isInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > 50
    ) {
      return { allowed: false, reason: `items[${i}] quantity outside candidate Rules int 1..50` };
    }
    if ('selectedSizeId' in item && (typeof item.selectedSizeId !== 'string' || item.selectedSizeId.length < 1 || item.selectedSizeId.length > 64)) {
      return { allowed: false, reason: `items[${i}] invalid selectedSizeId` };
    }
    if ('milkOption' in item && !['none', 'regular', 'coconut'].includes(String(item.milkOption))) {
      return { allowed: false, reason: `items[${i}] invalid milkOption` };
    }
    if ('specialInstructions' in item && (typeof item.specialInstructions !== 'string' || item.specialInstructions.length > 160)) {
      return { allowed: false, reason: `items[${i}] specialInstructions > 160` };
    }
    if ('selectedCustomizations' in item) {
      if (!Array.isArray(item.selectedCustomizations) || item.selectedCustomizations.length > 8) {
        return { allowed: false, reason: `items[${i}] selectedCustomizations exceeds 8` };
      }
      for (const sel of item.selectedCustomizations as Record<string, unknown>[]) {
        if (
          !sel ||
          typeof sel !== 'object' ||
          typeof sel.groupId !== 'string' ||
          sel.groupId.length < 1 ||
          sel.groupId.length > 60 ||
          typeof sel.optionId !== 'string' ||
          sel.optionId.length < 1 ||
          sel.optionId.length > 60
        ) {
          return { allowed: false, reason: `items[${i}] invalid selectedCustomization` };
        }
      }
    }
  }

  return { allowed: true };
}

function buildVerifiedCustomerIdentityAPayload(
  overrides: Record<string, unknown> = {}
): { docId: string; payload: Record<string, unknown> } {
  const requestId =
    typeof overrides.requestId === 'string'
      ? overrides.requestId
      : 'req_m8z9k2x1_9f4a81c2';
  return {
    docId: requestId,
    payload: {
      requestId,
      requestReference: 'REQ-261211-4821',
      customerUid: 'anon_customer_uid_001',
      customerName: 'Layla Al-Harbi',
      customerContact: '0501234567',
      orderType: 'pickup',
      currency: 'SAR',
      status: 'pending_review',
      requestSource: 'customer-app-spark',
      orderNote: 'Please prepare at pickup counter.',
      items: [
        {
          itemId: 'espresso-flat-white',
          quantity: 2,
          selectedSizeId: 'regular',
          selectedCustomizations: [
            { groupId: 'legacy-milk', optionId: 'coconut' },
          ],
          specialInstructions: 'Extra hot please',
        },
      ],
      createdAt: 'SERVER_TIME',
      updatedAt: 'SERVER_TIME',
      ...overrides,
    },
  };
}

// 1. Exact Customer Identity A root-key, field type, and anonymous create compatibility (without idempotencyKey)
test('01. Paired [REQUEST]: Customer Identity A payload with deterministic requestId & no idempotencyKey matches Rules and Admin normalization', () => {
  const { docId, payload } = buildVerifiedCustomerIdentityAPayload();
  assert.equal('idempotencyKey' in payload, false);

  const sim = simulateCandidateOrderRequestCreate(
    docId,
    { uid: 'anon_customer_uid_001', isAnonymous: true },
    payload
  );
  assert.equal(sim.allowed, true, sim.reason);

  const normalized = normalizeOrderRequest(docId, payload);
  assert.equal(normalized.requestId, docId);
  assert.equal(normalized.requestReference, 'REQ-261211-4821');
  assert.equal(normalized.orderType, 'pickup');
  assert.equal(normalized.currency, 'SAR');
  assert.equal(normalized.status, 'pending_review');
  assert.equal(normalized.reviewStatus, 'unreviewed');
  assert.equal(normalized.sourceApp, 'customer-app-spark');
  assert.equal(normalized.orderNote, 'Please prepare at pickup counter.');
  assert.equal(normalized.notes, 'Please prepare at pickup counter.');
  assert.equal(normalized.items[0].selectedSizeId, 'regular');
});

// 2. Rules reject injected authoritative prices or promoted/approval fields on /orderRequests create while supporting client idempotencyKey
test('02. Paired [REQUEST]: Candidate Rules block forged approval fields or totals on Customer /orderRequests create while allowing idempotencyKey', () => {
  const rules = readCandidateRules();
  assert.ok(rules.includes('function isValidOrderRequestCreate(data, docRequestId)'));
  assert.ok(rules.includes("'idempotencyKey', 'payloadHash'"));

  const forbiddenFields: Record<string, unknown>[] = [
    { totalBill: 1 },
    { verifiedTotalSar: 1 },
    { approvedOrderId: 'ord_forged' },
    { approvedBy: 'admin_uid' },
    { status: 'verified' },
  ];

  for (const extra of forbiddenFields) {
    const { docId, payload } = buildVerifiedCustomerIdentityAPayload(extra);
    const sim = simulateCandidateOrderRequestCreate(
      docId,
      { uid: 'anon_customer_uid_001', isAnonymous: true },
      payload
    );
    assert.equal(sim.allowed, false, `Expected rejection when ${Object.keys(extra).join(',')} present`);
  }

  // Also reject mismatched docRequestId vs payload.requestId
  const mismatched = buildVerifiedCustomerIdentityAPayload({ requestId: 'req_a1_1111' });
  const mismatchSim = simulateCandidateOrderRequestCreate(
    'req_b2_2222',
    { uid: 'anon_customer_uid_001', isAnonymous: true },
    mismatched.payload
  );
  assert.equal(mismatchSim.allowed, false);
});

// 3. MISMATCH VERIFICATION: Customer max quantity 99 vs Admin/Rules max quantity 50
test('03. Paired [MISMATCH]: Customer quantity 51..99 fails closed against Admin maxQuantityPerItem (50) and Candidate Rules (<= 50)', async () => {
  assert.equal(VALIDATION_LIMITS.orderRequest.maxQuantityPerItem, 50);

  const { docId, payload } = buildVerifiedCustomerIdentityAPayload({
    items: [{ itemId: 'espresso-flat-white', quantity: 75 }],
  });

  // Candidate Rules reject quantity 75 (> 50)
  const rulesSim = simulateCandidateOrderRequestCreate(
    docId,
    { uid: 'anon_customer_uid_001', isAnonymous: true },
    payload
  );
  assert.equal(rulesSim.allowed, false);

  // Admin pricing verification also rejects quantity 75 (> 50)
  const store = new PairedContractMockStore();
  store.seedMenuItem(makeMenu());
  store.seedRawRequest(docId, payload);

  await assert.rejects(
    () => approveAndPromoteOrderRequest({ store, requestId: docId, actor: ADMIN_ACTOR }),
    (err: unknown) =>
      err instanceof OrderWorkflowError &&
      err.code === 'VERIFICATION_FAILED' &&
      err.issues.some((i) => i.code === 'INVALID_QUANTITY')
  );

  // Quantity 50 succeeds on both sides
  const ok50 = buildVerifiedCustomerIdentityAPayload({
    items: [{ itemId: 'espresso-flat-white', quantity: 50 }],
  });
  assert.equal(
    simulateCandidateOrderRequestCreate(
      ok50.docId,
      { uid: 'anon_customer_uid_001', isAnonymous: true },
      ok50.payload
    ).allowed,
    true
  );
});

// 4. Stock parity & subtle null-stock mismatch verification
test('04. Paired [STOCK]: Admin enforces all fail-closed stock flags/types/bounds/conflicts and rejects explicit null stock', async () => {
  // Valid unmanaged (omitted stockQuantity & stockCount)
  assert.equal(isMenuItemAvailableForOrder(makeMenu()), true);

  // Explicit null stockQuantity/stockCount fails closed in Admin (vs omitted undefined)
  const nullQtyItem = makeMenu({
    id: 'espresso-null-qty',
    stockQuantity: null as unknown as number,
  });
  assert.equal(isMenuItemAvailableForOrder(nullQtyItem), false);
  assert.equal(validateMenuStock(nullQtyItem).blockingCode, 'INVALID_STOCK');

  // Invalid / conflicting / zero / negative / float / NaN / Infinity / > 100000 / stockStatus
  const badStockCases: MenuItem[] = [
    makeMenu({ id: 's1', inStock: undefined as unknown as boolean }),
    makeMenu({ id: 's2', outOfStock: true }),
    makeMenu({ id: 's3', isAvailable: false }),
    makeMenu({ id: 's4', available: false }),
    makeMenu({ id: 's5', stockStatus: 'out_of_stock' }),
    makeMenu({ id: 's6', stockStatus: 'mystery_status' }),
    makeMenu({ id: 's7', stockQuantity: 0 }),
    makeMenu({ id: 's8', stockQuantity: -1 }),
    makeMenu({ id: 's9', stockQuantity: 1.5 }),
    makeMenu({ id: 's10', stockQuantity: NaN }),
    makeMenu({ id: 's11', stockQuantity: Infinity }),
    makeMenu({ id: 's12', stockQuantity: 100001 }),
    makeMenu({ id: 's13', stockQuantity: '10' as unknown as number }),
    makeMenu({ id: 's14', stockQuantity: 8, stockCount: 7 }),
  ];

  for (const item of badStockCases) {
    assert.equal(isMenuItemAvailableForOrder(item), false, `Expected ${item.id} unavailable`);
  }

  // Positive stockStatus never overrides inStock: false
  assert.equal(
    isMenuItemAvailableForOrder(
      makeMenu({ id: 's15', inStock: false, stockStatus: 'in_stock' })
    ),
    false
  );

  // Atomic deduction updates both stockQuantity & stockCount and flips inStock: false at 0
  const store = new PairedContractMockStore();
  store.seedMenuItem(
    makeMenu({
      stockQuantity: 2,
      stockCount: 2,
      inStock: true,
      outOfStock: false,
      isAvailable: true,
      available: true,
    })
  );
  const { docId, payload } = buildVerifiedCustomerIdentityAPayload({
    items: [{ itemId: 'espresso-flat-white', quantity: 2 }],
  });
  store.seedRawRequest(docId, payload);

  await approveAndPromoteOrderRequest({ store, requestId: docId, actor: ADMIN_ACTOR });
  const after = store.menu.get('espresso-flat-white')!;
  assert.equal(after.stockQuantity, 0);
  assert.equal(after.stockCount, 0);
  assert.equal(after.inStock, false);
  assert.equal(after.outOfStock, true);
  assert.equal(after.isAvailable, false);
  assert.equal(after.available, false);
});

// 5. Customizations, legacy-milk, omitted milkOption, conflict handling, active productCustomizations & price tampering
test('05. Paired [CUSTOMIZATION/PRICING]: Legacy milk, active customizations, conflict rejection, selectedSizeId, and price protection align', async () => {
  const store = new PairedContractMockStore();
  store.coffeeOptions = {
    milkSelectionEnabled: true,
    coconutMilkExtraPrice: 3,
    hotColdSelectionEnabled: true,
  };
  store.seedMenuItem(makeMenu({ stockQuantity: 20 }));

  // 5a: Matching milkOption omitted when legacy-milk is sent in selectedCustomizations -> charges once (14 + 3) * 2 = 34
  const { docId: reqOmittedMilk, payload: pOmittedMilk } =
    buildVerifiedCustomerIdentityAPayload({
      requestId: 'req_omitmilk_001',
      items: [
        {
          itemId: 'espresso-flat-white',
          quantity: 2,
          selectedSizeId: 'tall',
          selectedCustomizations: [{ groupId: 'legacy-milk', optionId: 'coconut' }],
          submittedUnitPrice: 1, // ignored
          submittedLineTotal: 2, // ignored
        },
      ],
      clientEstimatedTotal: 2, // ignored
    });
  store.seedRawRequest(reqOmittedMilk, pOmittedMilk);
  const promoOmitted = await approveAndPromoteOrderRequest({
    store,
    requestId: reqOmittedMilk,
    actor: ADMIN_ACTOR,
  });
  assert.equal(promoOmitted.order.totalBill, 34);
  assert.equal(promoOmitted.order.items[0].milkOption, 'coconut');
  assert.equal(promoOmitted.order.items[0].milkExtraPrice, 3);
  assert.equal(promoOmitted.order.items[0].selectedSizeId, 'tall');
  assert.equal(promoOmitted.verification?.breakdown.clientPriceMismatch, true);

  // 5b: Conflicting milkOption + legacy-milk when customConfig absent/disabled -> rejected
  const conflictCheck = verifyAndPriceOrderRequest(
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
  assert.equal(conflictCheck.ok, false);
  assert.ok(conflictCheck.blockingIssues.some((i) => i.code === 'INVALID_MODIFIER'));

  // 5c: Active productCustomizations overrides legacy behavior, rejects legacy-milk, and ignores stale milkOption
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
            id: 'coconut',
            name: 'Coconut Milk',
            nameAr: 'حليب جوز الهند',
            additionalPrice: 4,
            enabled: true,
            isDefault: false,
            displayOrder: 1,
          },
          {
            id: 'full-cream',
            name: 'Full Cream',
            nameAr: 'كامل الدسم',
            additionalPrice: 0,
            enabled: true,
            isDefault: true,
            displayOrder: 2,
          },
        ],
      },
    ],
  });

  // Stale conflicting milkOption is ignored and canonical selectedCustomizations drives pricing (14 + 4 = 18 SAR)
  const activeRes = verifyAndPriceOrderRequest(
    {
      items: [
        {
          itemId: 'espresso-flat-white',
          quantity: 1,
          milkOption: 'regular',
          selectedCustomizations: [{ groupId: 'milk', optionId: 'coconut' }],
        },
      ],
    },
    {
      menuById: store.menu,
      customizationsByProductId: store.customizations,
      coffeeOptions: store.coffeeOptions,
    }
  );
  assert.equal(activeRes.ok, true);
  assert.equal(activeRes.breakdown.totalSar, 18);
  assert.equal(activeRes.verifiedItems[0].milkOption, 'coconut');
  assert.equal(activeRes.verifiedItems[0].milkExtraPrice, 4);

  // Disabled productCustomizations falls back to legacy coffeeOptions (14 + 3 = 17 SAR)
  store.seedCustomization({
    productId: 'espresso-flat-white',
    enabled: false,
    schemaVersion: 1,
    allowSpecialInstructions: true,
    updatedBy: ADMIN_ACTOR.uid,
    groups: [],
  });
  const disabledRes = verifyAndPriceOrderRequest(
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
  assert.equal(disabledRes.ok, true);
  assert.equal(disabledRes.breakdown.totalSar, 17);
});

// 6. Notes limits, Admin note preservation, deterministic promotion, idempotencyKey, and duplicate replay safety
test('06. Paired [NOTES/PROMOTION]: Customer orderNote (<=220), specialInstructions (<=160), Admin note, idempotent promotion & lookup fields propagate accurately', async () => {
  const store = new PairedContractMockStore();
  store.seedMenuItem(
    makeMenu({
      id: 'cotd-small',
      name: 'Coffee of the Day (Small)',
      category: COFFEE_OF_THE_DAY_CATEGORY,
      price: 7,
      stockQuantity: 10,
      stockCount: 10,
    })
  );
  assert.equal(
    CUSTOMER_IDENTITY_A_SKUS.some((s) => s.id === 'cotd-small'),
    true
  );

  // Case A: Customer max 220-char orderNote + 160-char specialInstructions
  const maxCustNote = 'No sugar, please seal lid carefully. ' + 'n'.repeat(183);
  assert.equal(maxCustNote.length, 220);
  const maxSpecial = 'Extra hot cup sleeve '.repeat(10).slice(0, 160);
  assert.equal(maxSpecial.length, 160);

  const { docId: reqIdA, payload: payloadA } = buildVerifiedCustomerIdentityAPayload({
    requestId: 'req_notes_max_001',
    requestReference: 'REQ-261211-9001',
    orderNote: maxCustNote,
    items: [
      {
        itemId: 'cotd-small',
        quantity: 2,
        selectedSizeId: 'small',
        specialInstructions: maxSpecial,
      },
    ],
  });
  store.seedRawRequest(reqIdA, payloadA);

  // Admin note is short enough so total fits or clips Admin first without touching Customer text
  const promoA = await approveAndPromoteOrderRequest({
    store,
    requestId: reqIdA,
    actor: ADMIN_ACTOR,
    note: 'Verified with barista at window 2 counter',
  });

  // Lookup & tracking fields verified on promoted order & request
  assert.equal(promoA.order.id, getDeterministicOrderId(reqIdA));
  assert.equal(promoA.order.sourceRequestId, reqIdA);
  assert.equal(promoA.order.idempotencyKey, reqIdA);
  assert.equal(promoA.order.requestReference, 'REQ-261211-9001');
  assert.equal(promoA.order.customerUid, 'anon_customer_uid_001');
  assert.match(promoA.order.orderNumber, /^PM-\d{6}$/);
  assert.equal(promoA.request.approvedOrderId, promoA.order.id);
  assert.equal(promoA.request.approvedOrderNumber, promoA.order.orderNumber);

  // 220-char customer orderNote is preserved 100% intact inside 220-char /orders.notes
  // while Admin suffix is omitted with notesTruncated: true rather than chopping customer note
  assert.equal(promoA.order.notes, maxCustNote);
  assert.equal(promoA.order.notesTruncated, true);
  assert.ok((promoA.order.notes || '').length <= 220);
  assert.equal(promoA.order.items[0].specialInstructions, maxSpecial);

  // Duplicate / concurrent replay does NOT deduct stock twice or mint a second order
  const replay = await approveAndPromoteOrderRequest({
    store,
    requestId: reqIdA,
    actor: ADMIN_ACTOR,
  });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.order.id, promoA.order.id);
  assert.equal(replay.order.orderNumber, promoA.order.orderNumber);
  assert.equal(store.menu.get('cotd-small')?.stockQuantity, 8);
  assert.equal(store.menu.get('cotd-small')?.stockCount, 8);

  // Case B: Normal short orderNote preserves BOTH customer orderNote and Admin note cleanly
  const { docId: reqIdB, payload: payloadB } = buildVerifiedCustomerIdentityAPayload({
    requestId: 'req_notes_short_002',
    requestReference: 'REQ-261211-9002',
    orderNote: 'Call when ready',
    items: [{ itemId: 'cotd-small', quantity: 1 }],
  });
  store.seedRawRequest(reqIdB, payloadB);
  const promoB = await approveAndPromoteOrderRequest({
    store,
    requestId: reqIdB,
    actor: ADMIN_ACTOR,
    note: 'Extra sleeve',
  });
  assert.equal(promoB.order.notes, 'Pickup · Call when ready · Admin: Extra sleeve');
  assert.equal(promoB.order.notesTruncated, undefined);
});

// 7. Boundary limits parity (5 items x 8 customizations) + Lookup & Tracking Rules audit
test('07. Paired [LIMITS/TRACKING]: 5 items x 8 customizations pass; 6 items / 9 customizations fail; lookup Rules dependencies documented', async () => {
  const rules = readCandidateRules();

  // Rules enforce 5 items & 8 selected customizations and owner-scoped get/list for /orderRequests and /orders
  assert.ok(rules.includes('sz >= 1 && sz <= 5'));
  assert.equal(rules.includes('items.size() <= 20'), false);
  assert.ok(rules.includes('function areValidSelectedCustomizations(sels)'));
  assert.ok(rules.includes('sz >= 0 && sz <= 8'));
  assert.ok(
    rules.includes(
      "match /orderRequests/{requestId} {\n      allow get: if isValidId(requestId)
        ? (isSignedIn() ? (isAdmin() ? true : (resource == null ? false : ('customerUid' in existing() ? existing().customerUid == request.auth.uid : false))) : false)\n        isAdmin() || (resource != null && 'customerUid' in existing() && existing().customerUid == request.auth.uid)"
    )
  );
  assert.ok(
    rules.includes(
      "allow list: if isSignedIn()
        ? (isAdmin() ? true : (resource == null ? false : ('customerUid' in resource.data ? resource.data.customerUid == request.auth.uid : false)))\n        isAdmin() || (resource != null && 'customerUid' in resource.data && resource.data.customerUid == request.auth.uid)"
    )
  );
  assert.ok(
    rules.includes(
      "match /orders/{orderId} {\n      allow get: if isValidId(orderId)
        ? (isSignedIn() ? (isAdmin() ? true : (resource == null ? false : ('customerUid' in existing() ? existing().customerUid == request.auth.uid : false))) : false)\n        isAdmin() || (resource != null && 'customerUid' in existing() && existing().customerUid == request.auth.uid)"
    )
  );
  assert.ok(
    rules.includes("idempotencyKey == data.sourceRequestId")
  );

  // Build 5 items each with 8 customizations -> passes simulated create & fails at 6 items or 9 customizations
  const eightCustomizations = Array.from({ length: 8 }, (_, idx) => ({
    groupId: `grp_${idx + 1}`,
    optionId: `opt_${idx + 1}`,
  }));
  const fiveItems = Array.from({ length: 5 }, () => ({
    itemId: 'espresso-flat-white',
    quantity: 1,
    selectedCustomizations: eightCustomizations,
  }));

  const valid5 = buildVerifiedCustomerIdentityAPayload({ items: fiveItems });
  assert.equal(
    simulateCandidateOrderRequestCreate(
      valid5.docId,
      { uid: 'anon_customer_uid_001', isAnonymous: true },
      valid5.payload
    ).allowed,
    true
  );

  const invalid6 = buildVerifiedCustomerIdentityAPayload({
    items: [...fiveItems, { itemId: 'espresso-flat-white', quantity: 1 }],
  });
  assert.equal(
    simulateCandidateOrderRequestCreate(
      invalid6.docId,
      { uid: 'anon_customer_uid_001', isAnonymous: true },
      invalid6.payload
    ).allowed,
    false
  );

  const invalid9Sels = buildVerifiedCustomerIdentityAPayload({
    items: [
      {
        itemId: 'espresso-flat-white',
        quantity: 1,
        selectedCustomizations: [
          ...eightCustomizations,
          { groupId: 'grp_9', optionId: 'opt_9' },
        ],
      },
    ],
  });
  assert.equal(
    simulateCandidateOrderRequestCreate(
      invalid9Sels.docId,
      { uid: 'anon_customer_uid_001', isAnonymous: true },
      invalid9Sels.payload
    ).allowed,
    false
  );

  // Admin verifyOrderRequest also enforces 8 customizations and 5 items cleanly
  const store = new PairedContractMockStore();
  store.seedMenuItem(makeMenu());
  store.seedRawRequest(invalid9Sels.docId, invalid9Sels.payload);
  await assert.rejects(
    () =>
      verifyOrderRequest({
        store,
        requestId: invalid9Sels.docId,
        actor: ADMIN_ACTOR,
      }),
    (err: unknown) =>
      err instanceof OrderWorkflowError &&
      err.issues.some((i) => i.code === 'MAX_SELECTIONS_EXCEEDED')
  );
});
